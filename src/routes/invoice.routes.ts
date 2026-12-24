import { Router, Request, Response } from 'express';
import { PrismaClient, InvoiceType, PaymentType, Prisma } from '@prisma/client';
import multer from 'multer';
import * as xlsx from 'xlsx';
import path from 'path';
import fs from 'fs';
import logger from '../utils/logger';
import { syncProductQuantitiesWithLedger } from './inventory.routes';
import { createPaymentChargeExpense, ensureExpenseMasterDescription, getChargeDescriptionForPaymentType, syncExpenseCashLedger } from '../utils/paymentChargeExpense';

const upload = multer({ storage: multer.memoryStorage() });

const router = Router();
const prisma = new PrismaClient();

const roundQty = (val: any): number => Math.round((Number(val) || 0) * 10000) / 10000;

async function ensureFloatColumn(tableName: string, columnName: string) {
  try {
    const colInfo: any[] = await prisma.$queryRawUnsafe(
      `SELECT data_type FROM information_schema.columns WHERE table_name = $1 AND column_name = $2 LIMIT 1`,
      tableName,
      columnName
    );
    if (colInfo?.[0]?.data_type === 'integer') {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "${tableName}" ALTER COLUMN "${columnName}" TYPE DOUBLE PRECISION USING "${columnName}"::DOUBLE PRECISION;`
      );
      logger.info(`[Schema Upgrade] Converted "${tableName}"."${columnName}" to DOUBLE PRECISION for decimal quantities.`);
    }
  } catch (err: any) {
    logger.warn(`[Schema Upgrade] Could not convert "${tableName}"."${columnName}":`, err?.message || err);
  }
}

let invoiceColumnsChecked = false;
async function ensureInvoiceColumns() {
  if (invoiceColumnsChecked) return;
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "shippingCharge" DECIMAL(10, 2) DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "laborCost" DECIMAL(10, 2) DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "transactionCharge" DECIMAL(10, 2) DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "transactionCharge" DECIMAL(10, 2) DEFAULT 0;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "status" TEXT DEFAULT 'Draft';`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "amendedFrom" TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "companyId" TEXT;`);
    await prisma.$executeRawUnsafe(`UPDATE "Invoice" SET "status" = 'Draft' WHERE "status" IS NULL;`);

    // Upgrade integer quantity columns to DOUBLE PRECISION so decimal quantities (e.g. 0.5 KG) never round to integers
    await prisma.$executeRawUnsafe(`ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "allowDecimal" BOOLEAN NOT NULL DEFAULT false;`);
    await ensureFloatColumn('Product', 'quantity');
    await ensureFloatColumn('Product', 'min_stock');
    await ensureFloatColumn('InvoiceItem', 'quantity');
    await ensureFloatColumn('StockLedger', 'quantityChange');
    await ensureFloatColumn('StockLedger', 'runningBalance');
    await ensureFloatColumn('StockCountSession', 'netVarianceQty');
    await ensureFloatColumn('StockCountItem', 'systemQty');
    await ensureFloatColumn('StockCountItem', 'countedQty');
    await ensureFloatColumn('StockCountItem', 'varianceQty');

    invoiceColumnsChecked = true;
    await syncExistingInvoiceExpenses();
  } catch (err: any) {
    logger.error('Error ensuring Invoice columns:', { error: err?.message || err, stack: err?.stack });
  }
}
ensureInvoiceColumns();

// Synchronize Shipping Charge and Labor Cost as Expenses linked to this Invoice
export async function syncInvoiceExpenses(tx: any, invoice: any) {
  if (!invoice || !invoice.invoiceNumber) return;
  const invoiceNumber = String(invoice.invoiceNumber).trim();
  const invoiceType = invoice.type; // 'SALES' or 'PURCHASE'
  const isDraft = !invoice.status || String(invoice.status).trim().toLowerCase() === 'draft';
  const isCancelled = String(invoice.status).trim().toLowerCase() === 'cancelled';
  const typeLabel = invoiceType === 'SALES' ? 'Sales Invoice' : 'Purchase Invoice';
  const refTag = `[INV_REF:${invoiceNumber}]`;

  // If invoice is Draft or Cancelled:
  if (isDraft || isCancelled) {
    if (isCancelled) {
      // Soft-cancel existing linked expenses so audit trail is preserved
      const existingExpenses = await tx.expense.findMany({
        where: {
          notes: { contains: refTag }
        }
      });
      for (const exp of existingExpenses) {
        if (!exp.description.includes('[CANCELLED]')) {
          const updatedExp = await tx.expense.update({
            where: { id: exp.id },
            data: { description: `[CANCELLED] ${exp.description}` }
          });
          await syncExpenseCashLedger(tx, updatedExp);
        }
      }
    } else {
      // Draft: remove any previously generated expenses & their ledger entries
      const draftExpenses = await tx.expense.findMany({
        where: { notes: { contains: refTag } },
        select: { id: true }
      });
      if (draftExpenses.length > 0) {
        const draftIds = draftExpenses.map((e: any) => e.id);
        for (const dExp of draftExpenses) {
          await syncExpenseCashLedger(tx, { id: dExp.id, date: new Date(), amount: 0, paymentType: 'CASH', description: '[CANCELLED]' });
        }
        await tx.expense.deleteMany({
          where: { id: { in: draftIds } }
        });
      }
    }
    return;
  }

  // Invoice is SUBMITTED
  const shippingCharge = Number(invoice.shippingCharge || 0);
  const laborCost = Number(invoice.laborCost || 0);
  const pType = invoice.paymentType === 'BANK' ? 'BANK' : (invoice.paymentType === 'MOBILE_MONEY' ? 'MOBILE_MONEY' : 'CASH');

  // Find existing expenses for this invoice
  const existingExpenses = await tx.expense.findMany({
    where: {
      notes: { contains: refTag }
    }
  });

  const existingShipping = existingExpenses.find((e: any) => 
    e.description.toLowerCase().includes('shipping') || e.notes?.toLowerCase().includes('shipping')
  );
  const existingLabor = existingExpenses.find((e: any) => 
    e.description.toLowerCase().includes('labor') || e.notes?.toLowerCase().includes('labor')
  );
  const existingTxFee = existingExpenses.find((e: any) => {
    const desc = (e.description || '').toLowerCase();
    const notes = (e.notes || '').toLowerCase();
    return (
      desc.includes('bank transfer charge') ||
      desc.includes('mobile money charge') ||
      desc.includes('airtel money charge') ||
      notes.includes('bank transfer charge') ||
      notes.includes('mobile money charge') ||
      notes.includes('airtel money charge')
    );
  });

  // 1. Shipping Charge
  if (shippingCharge > 0) {
    const shippingDesc = 'Shipping Charge';
    const shippingNotes = `${refTag} Reference: ${invoiceNumber} (${typeLabel}) - Shipping Charge`;
    if (existingShipping) {
      const saved = await tx.expense.update({
        where: { id: existingShipping.id },
        data: {
          date: invoice.date,
          description: shippingDesc,
          amount: shippingCharge,
          paymentType: pType,
          companyId: invoice.companyId || null,
          notes: shippingNotes
        }
      });
      await syncExpenseCashLedger(tx, saved);
    } else {
      const saved = await tx.expense.create({
        data: {
          date: invoice.date,
          description: shippingDesc,
          amount: shippingCharge,
          paymentType: pType,
          companyId: invoice.companyId || null,
          notes: shippingNotes
        }
      });
      await syncExpenseCashLedger(tx, saved);
    }
  } else if (existingShipping) {
    await syncExpenseCashLedger(tx, { ...existingShipping, amount: 0 });
    await tx.expense.delete({ where: { id: existingShipping.id } });
  }

  // 2. Labor Cost
  if (laborCost > 0) {
    const laborDesc = 'Labor Cost';
    const laborNotes = `${refTag} Reference: ${invoiceNumber} (${typeLabel}) - Labor Cost`;
    if (existingLabor) {
      const saved = await tx.expense.update({
        where: { id: existingLabor.id },
        data: {
          date: invoice.date,
          description: laborDesc,
          amount: laborCost,
          paymentType: pType,
          companyId: invoice.companyId || null,
          notes: laborNotes
        }
      });
      await syncExpenseCashLedger(tx, saved);
    } else {
      const saved = await tx.expense.create({
        data: {
          date: invoice.date,
          description: laborDesc,
          amount: laborCost,
          paymentType: pType,
          companyId: invoice.companyId || null,
          notes: laborNotes
        }
      });
      await syncExpenseCashLedger(tx, saved);
    }
  } else if (existingLabor) {
    await syncExpenseCashLedger(tx, { ...existingLabor, amount: 0 });
    await tx.expense.delete({ where: { id: existingLabor.id } });
  }

  // 3. Bank Transfer / Mobile Money Transaction Charge (always paid from Bank/MoMo as an Expense)
  const transactionCharge = Math.max(0, Number(invoice.transactionCharge || 0));
  let feePaymentType: 'BANK' | 'MOBILE_MONEY' | null = null;
  if (invoice.paymentType === 'MOBILE_MONEY') {
    feePaymentType = 'MOBILE_MONEY';
  } else if (invoice.paymentType === 'BANK') {
    feePaymentType = 'BANK';
  } else if (invoice.paymentType === 'PARTIAL') {
    const bankAmt = Number(invoice.bankAmount || 0);
    const mmAmt = Number(invoice.mobileMoneyAmount || 0);
    if (mmAmt > 0 && bankAmt <= 0) feePaymentType = 'MOBILE_MONEY';
    else if (bankAmt > 0) feePaymentType = 'BANK';
  }

  if (transactionCharge > 0 && feePaymentType) {
    const feeDesc = getChargeDescriptionForPaymentType(feePaymentType);
    const feeNotes = `${refTag} Reference: ${invoiceNumber} (${typeLabel}) - ${feeDesc}`;
    await ensureExpenseMasterDescription(tx, feeDesc);
    if (existingTxFee) {
      const saved = await tx.expense.update({
        where: { id: existingTxFee.id },
        data: {
          date: invoice.date,
          description: feeDesc,
          amount: transactionCharge,
          paymentType: feeTypeOrNull(feePaymentType),
          companyId: invoice.companyId || null,
          paymentAccountId: (invoice as any).paymentAccountId || null,
          notes: feeNotes,
        },
      });
      await syncExpenseCashLedger(tx, saved);
    } else {
      const saved = await tx.expense.create({
        data: {
          date: invoice.date,
          description: feeDesc,
          amount: transactionCharge,
          paymentType: feeTypeOrNull(feePaymentType),
          companyId: invoice.companyId || null,
          paymentAccountId: (invoice as any).paymentAccountId || null,
          notes: feeNotes,
        },
      });
      await syncExpenseCashLedger(tx, saved);
    }
  } else if (existingTxFee) {
    await syncExpenseCashLedger(tx, { ...existingTxFee, amount: 0 });
    await tx.expense.delete({ where: { id: existingTxFee.id } });
  }
}

const feeTypeOrNull = (t: 'BANK' | 'MOBILE_MONEY'): PaymentType => t as PaymentType;

// Background sync for historical submitted invoices with shipping/labor/transaction charges
async function syncExistingInvoiceExpenses() {
  try {
    const submittedInvoices = await prisma.invoice.findMany({
      where: {
        status: { in: ['Submitted', 'Paid', 'Partially Paid'] },
        OR: [
          { shippingCharge: { gt: 0 } },
          { laborCost: { gt: 0 } },
          { transactionCharge: { gt: 0 } }
        ]
      }
    });

    for (const inv of submittedInvoices) {
      await syncInvoiceExpenses(prisma, inv);
    }
  } catch (err: any) {
    logger.error('Error syncing existing invoice expenses:', { error: err?.message || err });
  }
}

// Utility to generate invoice number (ignoring amended suffixes)
const generateInvoiceNumber = async (type: InvoiceType) => {
  const year = new Date().getFullYear();
  const typeChar = type === 'PURCHASE' ? 'P' : 'S';
  const prefix = `INV-${year}-${typeChar}`;

  const invoices = await prisma.invoice.findMany({
    where: {
      invoiceNumber: {
        startsWith: prefix,
      },
    },
    select: { invoiceNumber: true },
  });

  let maxNum = 0;
  for (const inv of invoices) {
    const sub = inv.invoiceNumber.replace(prefix, '');
    if (/^\d+$/.test(sub)) {
      const n = parseInt(sub, 10);
      if (!isNaN(n) && n > maxNum) maxNum = n;
    }
  }

  const nextNumber = maxNum + 1;
  const paddedNumber = nextNumber.toString().padStart(4, '0');
  return `${prefix}${paddedNumber}`;
};

// GET all invoices
router.get('/', async (req: Request, res: Response) => {
  try {
    const { search, type } = req.query;

    const invoices = await prisma.invoice.findMany({
      where: {
        AND: [
          search ? { invoiceNumber: { contains: search as string, mode: 'insensitive' } } : {},
          type && type !== 'ALL' ? { type: type as any } : {}
        ]
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        customer: true,
        supplier: true,
        company: true,
        items: {
          include: {
            product: true,
          }
        }
      },
    });
    const formatted = invoices.map((inv) => ({
      ...inv,
      status: inv.status || 'Draft',
      client: inv.customer ? { ...inv.customer, companyName: inv.customer.name } : null,
    }));
    res.json(formatted);
  } catch (error: any) {
    logger.error('Failed to fetch invoices:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: 'Failed to fetch invoices' });
  }
});

// GET available purchase batches / PO lots for a specific product
router.get('/available-batches/:productId', async (req: Request, res: Response) => {
  try {
    const { productId } = req.params;
    const { invoiceDate } = req.query;
    const invoiceDateObj = invoiceDate ? new Date(String(invoiceDate)) : null;
    if (invoiceDateObj) {
      invoiceDateObj.setHours(23, 59, 59, 999);
    }

    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { unit: true },
    });

    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    // 1. Fetch all purchase items for this product (excluding Cancelled & Draft)
    const purchaseItems = await prisma.invoiceItem.findMany({
      where: {
        productId,
        invoice: {
          type: 'PURCHASE',
          status: { notIn: ['Cancelled', 'Draft'] },
        },
      },
      include: {
        invoice: {
          include: {
            supplier: true,
          },
        },
      },
      orderBy: {
        invoice: {
          date: 'asc',
        },
      },
    });

    // 2. Fetch all active (non-cancelled, non-draft) sales items linked to any purchase item of this product
    const salesItems = await prisma.invoiceItem.findMany({
      where: {
        productId,
        invoice: {
          type: 'SALES',
          status: { notIn: ['Cancelled', 'Draft'] },
        },
        OR: [
          { purchaseItemId: { not: null } },
          { poAllocations: { not: Prisma.JsonNull } },
        ],
      },
      select: {
        purchaseItemId: true,
        quantity: true,
        poAllocations: true,
      },
    });

    const soldQtyByPurchaseItem = new Map<string, number>();
    for (const s of salesItems) {
      if (Array.isArray(s.poAllocations) && s.poAllocations.length > 0) {
        for (const alloc of s.poAllocations as any[]) {
          if (alloc.purchaseItemId && alloc.quantity) {
            soldQtyByPurchaseItem.set(
              alloc.purchaseItemId,
              (soldQtyByPurchaseItem.get(alloc.purchaseItemId) || 0) + Number(alloc.quantity)
            );
          }
        }
      } else if (s.purchaseItemId) {
        soldQtyByPurchaseItem.set(
          s.purchaseItemId,
          (soldQtyByPurchaseItem.get(s.purchaseItemId) || 0) + s.quantity
        );
      }
    }

    // Also deduct quantities consumed by repacking from this purchase batch
    try {
      const repacks = await prisma.repackEntry.findMany({
        where: {
          sourceProductId: productId,
          purchaseItemId: { not: null },
          status: 'Submitted',
        },
        select: {
          purchaseItemId: true,
          sourceQuantity: true,
        },
      });

      for (const r of repacks) {
        if (r.purchaseItemId) {
          soldQtyByPurchaseItem.set(
            r.purchaseItemId,
            (soldQtyByPurchaseItem.get(r.purchaseItemId) || 0) + Number(r.sourceQuantity)
          );
        }
      }
    } catch (repackErr) {
      // ignore if RepackEntry table not yet loaded
    }

    const batches = [];
    let futureBatchCount = 0;
    let nextAvailableBatchDate: Date | null = null;

    // Add batches from purchase invoices
    for (const pi of purchaseItems) {
      const sold = soldQtyByPurchaseItem.get(pi.id) || 0;
      const available = pi.quantity - sold;

      if (available > 0) {
        const batchDate = new Date(pi.invoice.date);
        const isFutureBatch = Boolean(invoiceDateObj && batchDate > invoiceDateObj);
        if (isFutureBatch) {
          futureBatchCount++;
          if (!nextAvailableBatchDate || batchDate < nextAvailableBatchDate) {
            nextAvailableBatchDate = batchDate;
          }
        }

        batches.push({
          purchaseItemId: pi.id,
          poNumber: pi.invoice.invoiceNumber,
          date: pi.invoice.date,
          supplierName: pi.invoice.supplier?.name || 'Direct Purchase',
          unitCost: Number(pi.unitPrice),
          initialQuantity: pi.quantity,
          availableQuantity: isFutureBatch ? 0 : available,
          totalBatchQuantity: available,
          isFutureBatch,
          futureArrivalDate: isFutureBatch ? batchDate.toISOString() : null,
          batchWarning: isFutureBatch 
            ? `Arrives on ${batchDate.toLocaleDateString('en-GB')}. Not available on invoice date.` 
            : undefined,
        });
      }
    }

    // Add batches from Repack entries (where this product was produced as targetProduct)
    let repackBatches: any[] = [];
    try {
      repackBatches = await prisma.repackEntry.findMany({
        where: {
          targetProductId: productId,
          status: { notIn: ['Cancelled', 'Draft'] },
        },
        include: {
          sourceProduct: true,
        },
        orderBy: {
          date: 'asc',
        },
      });

      for (const r of repackBatches) {
        const targetQty = Number(r.targetQuantity);
        const sold = soldQtyByPurchaseItem.get(r.id) || 0;
        const available = targetQty - sold;

        if (available > 0) {
          const batchDate = new Date(r.date);
          const isFutureBatch = Boolean(invoiceDateObj && batchDate > invoiceDateObj);
          if (isFutureBatch) {
            futureBatchCount++;
            if (!nextAvailableBatchDate || batchDate < nextAvailableBatchDate) {
              nextAvailableBatchDate = batchDate;
            }
          }

          batches.push({
            purchaseItemId: r.id,
            poNumber: r.repackNumber,
            date: r.date,
            supplierName: `Repack (${r.sourceProduct?.name || 'Bulk Conversion'})`,
            unitCost: Number(r.calculatedCost || r.packagingCost || product.cost_price || 0),
            initialQuantity: targetQty,
            availableQuantity: isFutureBatch ? 0 : available,
            totalBatchQuantity: available,
            isFutureBatch,
            futureArrivalDate: isFutureBatch ? batchDate.toISOString() : null,
            batchWarning: isFutureBatch
              ? `Produced on ${batchDate.toLocaleDateString('en-GB')}. Not available on invoice date.`
              : undefined,
          });
        }
      }
    } catch (repackErr) {
      // ignore if RepackEntry table not yet loaded
    }

    // Only fallback to INITIAL-STOCK if NO purchase invoice/PO and NO repack has ever been created for this product
    if (purchaseItems.length === 0 && repackBatches.length === 0 && product.quantity > 0) {
      const initDate = product.createdAt ? new Date(product.createdAt) : new Date('2020-01-01');
      const isFutureInitial = Boolean(invoiceDateObj && initDate > invoiceDateObj);
      if (isFutureInitial) {
        if (!nextAvailableBatchDate || initDate < nextAvailableBatchDate) {
          nextAvailableBatchDate = initDate;
        }
      }

      batches.unshift({
        purchaseItemId: 'INITIAL',
        poNumber: 'INITIAL-STOCK',
        date: product.createdAt,
        supplierName: 'Opening Stock',
        unitCost: Number(product.cost_price),
        initialQuantity: product.quantity,
        availableQuantity: isFutureInitial ? 0 : product.quantity,
        totalBatchQuantity: product.quantity,
        isFutureBatch: isFutureInitial,
        futureArrivalDate: isFutureInitial ? initDate.toISOString() : null,
      });
    }

    const hasAvailableBatchesOnDate = batches.some(b => !b.isFutureBatch && b.availableQuantity > 0);
    const targetDateFormatted = invoiceDateObj ? new Date(String(invoiceDate)).toLocaleDateString('en-GB') : null;
    const formattedNextBatchDate = nextAvailableBatchDate ? nextAvailableBatchDate.toLocaleDateString('en-GB') : null;

    let statusMessage = '';
    if (hasAvailableBatchesOnDate) {
      statusMessage = 'Batches available for allocation';
    } else if (targetDateFormatted && formattedNextBatchDate) {
      statusMessage = `Stock not available on ${targetDateFormatted}. Stock will be available on ${formattedNextBatchDate}.`;
    } else if (targetDateFormatted) {
      statusMessage = `Stock not available on ${targetDateFormatted}.`;
    } else {
      statusMessage = 'Stock not available';
    }

    res.json({
      productId: product.id,
      productName: product.name,
      sku: product.sku,
      uom: (product as any).unit?.name || 'Pcs',
      allowDecimal: Boolean((product as any).allowDecimal),
      totalStock: product.quantity,
      defaultSellingPrice: Number(product.selling_price),
      batches,
      hasAvailableBatchesOnDate,
      nextAvailableBatchDate: nextAvailableBatchDate ? nextAvailableBatchDate.toISOString() : null,
      formattedNextBatchDate,
      statusMessage
    });
  } catch (error: any) {
    logger.error('Error fetching available batches:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: error.message || 'Failed to fetch available batches' });
  }
});

// GET single invoice by id
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: {
        customer: true,
        supplier: true,
        company: true,
        items: {
          include: {
            product: {
              include: {
                unit: true,
              },
            },
          },
        },
      },
    });
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

    // Look up if another invoice was created amending this one
    const amendedRecord = await prisma.invoice.findFirst({
      where: {
        amendedFrom: invoice.invoiceNumber,
      },
      select: { id: true, invoiceNumber: true, status: true, type: true },
    });

    // Look up original invoice if this is an amended one
    let originalRecord: any = null;
    if ((invoice as any).amendedFrom) {
      originalRecord = await prisma.invoice.findFirst({
        where: { invoiceNumber: (invoice as any).amendedFrom },
        select: { id: true, invoiceNumber: true, status: true, type: true },
      });
    }

    const formatted = {
      ...invoice,
      status: invoice.status || 'Draft',
      amendedAs: amendedRecord || null,
      amendedFromId: originalRecord?.id || null,
      client: invoice.customer ? { ...invoice.customer, companyName: invoice.customer.name } : null,
    };
    res.json(formatted);
  } catch (error: any) {
    logger.error('Failed to fetch invoice:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: 'Failed to fetch invoice' });
  }
});

const validateItemDecimalRules = async (items: any[]): Promise<string | null> => {
  const productIds = Array.from(new Set(items.map((item: any) => item.productId).filter(Boolean)));
  if (productIds.length === 0) return null;

  const products = await prisma.product.findMany({
    where: { id: { in: productIds } },
    select: { id: true, name: true, allowDecimal: true },
  });
  const productMap = new Map(products.map((p: any) => [p.id, p]));

  for (const item of items) {
    const qty = roundQty(item.quantity);
    if (!Number.isFinite(qty) || qty <= 0) continue;

    const prod: any = productMap.get(item.productId);
    if (prod && !prod.allowDecimal && Math.abs(qty - Math.round(qty)) > 1e-6) {
      return `Decimal quantities are not allowed for "${prod.name}". Enable "Allow Decimal Quantities" on the item to use fractional quantities.`;
    }
    if (Array.isArray(item.poAllocations)) {
      for (const alloc of item.poAllocations) {
        const allocQty = roundQty(alloc.quantity);
        if (prod && !prod.allowDecimal && Math.abs(allocQty - Math.round(allocQty)) > 1e-6) {
          return `Decimal batch quantities are not allowed for "${prod.name}". Enable "Allow Decimal Quantities" on the item to use fractional quantities.`;
        }
      }
    }
  }
  return null;
};

// POST create new invoice
router.post('/', async (req: Request, res: Response) => {
  try {
    await ensureInvoiceColumns();
    const { 
      type, 
      date, 
      dueDate, 
      notes, 
      paymentTerms, 
      customerId, 
      supplierId, 
      companyId,
      items, 
      paymentType, 
      paymentAccountId,
      cashAmount, 
      bankAmount, 
      creditAmount, 
      mobileMoneyAmount, 
      imageUrl, 
      attachments,
      shippingCharge,
      laborCost,
      transactionCharge,
      status,
      invoiceNumber: requestedInvoiceNumber,
      amendedFrom,
    } = req.body;

    if (!type || !items || !items.length) {
      return res.status(400).json({ error: 'Type and items are required' });
    }

    const effectiveCustomerId = customerId || req.body.clientId;
    const effectiveSupplierId = supplierId;

    if (type === 'SALES' && !effectiveCustomerId) {
      return res.status(400).json({ error: 'Customer is required for sales invoice' });
    }

    if (type === 'PURCHASE' && !effectiveSupplierId) {
      return res.status(400).json({ error: 'Supplier is required for purchase invoice' });
    }

    const decimalError = await validateItemDecimalRules(items);
    if (decimalError) {
      return res.status(400).json({ error: decimalError });
    }

    let effectiveCompanyId = companyId;
    if (!effectiveCompanyId) {
      const defaultCompany = await prisma.company.findFirst({
        where: { OR: [{ isDefault: true }, { status: 'Active' }] },
        orderBy: { isDefault: 'desc' }
      });
      if (defaultCompany) {
        effectiveCompanyId = defaultCompany.id;
      } else {
        return res.status(400).json({ error: 'Company is required' });
      }
    }

    const numShippingCharge = Number(shippingCharge || 0);
    const numLaborCost = Number(laborCost || 0);
    const numTransactionCharge = (paymentType === 'BANK' || paymentType === 'MOBILE_MONEY' || paymentType === 'PARTIAL')
      ? Math.max(0, Number(transactionCharge || 0))
      : 0;
    const itemsTotal = items.reduce(
      (sum: number, item: any) => sum + Number(item.quantity) * Number(item.unitPrice),
      0
    );
    const totalAmount = itemsTotal + numShippingCharge + numLaborCost;

    let invoiceNumber: string;
    if (requestedInvoiceNumber && String(requestedInvoiceNumber).trim()) {
      invoiceNumber = String(requestedInvoiceNumber).trim().toUpperCase();
      const existing = await prisma.invoice.findUnique({ where: { invoiceNumber } });
      if (existing) {
        return res.status(400).json({ error: `Invoice number "${invoiceNumber}" already exists.` });
      }
    } else {
      invoiceNumber = await generateInvoiceNumber(type as InvoiceType);
    }

    const invoiceDate = new Date(date || Date.now());
    const isDraft = !status || String(status).trim().toLowerCase() === 'draft';

    // Use a transaction to ensure all operations succeed or fail together
    const result = await prisma.$transaction(async (tx) => {
      // 1. Verify chronological stock (The "Future-Dip" check) ONLY if submitting (not draft)
      if (!isDraft) {
        for (const item of items) {
          const quantityChange = type === 'PURCHASE' ? Number(item.quantity) : -Number(item.quantity);
          
          // Ensure opening/initial stock is recorded in StockLedger if product has positive quantity but missing ledger entries
          const currentProduct = await tx.product.findUnique({ where: { id: item.productId } });
          if (currentProduct && currentProduct.quantity > 0) {
            const ledgerAgg = await tx.stockLedger.aggregate({
              where: { productId: item.productId },
              _sum: { quantityChange: true },
            });
            const ledgerSum = ledgerAgg._sum.quantityChange || 0;
            const diff = currentProduct.quantity - ledgerSum;
            if (diff > 0) {
              const initialDate = currentProduct.createdAt || new Date('2020-01-01');
              await tx.stockLedger.create({
                data: {
                  productId: item.productId,
                  date: initialDate,
                  type: 'INITIAL',
                  quantityChange: diff,
                  runningBalance: diff,
                  createdAt: initialDate,
                },
              });
              await tx.$executeRaw`
                UPDATE "StockLedger"
                SET "runningBalance" = "runningBalance" + ${diff}
                WHERE "productId" = ${item.productId}
                  AND date > ${initialDate}::TIMESTAMP
              `;
            }
          }

          if (type === 'SALES') {
            const totalRequestedQty = items
              .filter((i: any) => i.productId === item.productId)
              .reduce((sum: number, i: any) => sum + Number(i.quantity), 0);

            const ledgerSumRes: any = await tx.$queryRaw`
              SELECT COALESCE(SUM("quantityChange"), 0) AS total_ledger_qty,
                     COUNT(*)::INTEGER AS ledger_count
              FROM "StockLedger"
              WHERE "productId" = ${item.productId}
            `;
            const ledgerCount = Number(ledgerSumRes[0]?.ledger_count || 0);
            const totalLedgerQty = Number(ledgerSumRes[0]?.total_ledger_qty || 0);
            const effectiveStock = ledgerCount > 0 ? totalLedgerQty : (currentProduct?.quantity || 0);

            // Keep currentProduct.quantity in sync if it diverged
            if (currentProduct && ledgerCount > 0 && currentProduct.quantity !== totalLedgerQty) {
              await tx.product.update({
                where: { id: item.productId },
                data: { quantity: totalLedgerQty }
              });
              currentProduct.quantity = totalLedgerQty;
            }

            if (!currentProduct || effectiveStock < totalRequestedQty) {
              throw new Error(`Insufficient current stock for "${currentProduct?.name || item.productId}". Available today: ${effectiveStock}, requested: ${totalRequestedQty}`);
            }

            // 1. Strict Point-in-Time Check: Verify stock was actually available on the invoice date
            const balanceAtDateResult: any = await tx.$queryRaw`
              SELECT COALESCE(SUM("quantityChange"), 0) AS balance_at_date
              FROM "StockLedger"
              WHERE "productId" = ${item.productId}
                AND date <= ${invoiceDate}::TIMESTAMP
            `;
            const balanceAtDate = balanceAtDateResult[0]?.balance_at_date !== undefined
              ? Number(balanceAtDateResult[0].balance_at_date)
              : 0;

            if (balanceAtDate < totalRequestedQty) {
              const firstArrivalResult: any = await tx.$queryRaw`
                SELECT MIN(date) AS first_date
                FROM "StockLedger"
                WHERE "productId" = ${item.productId}
                  AND "quantityChange" > 0
              `;
              const firstDateStr = firstArrivalResult[0]?.first_date
                ? new Date(firstArrivalResult[0].first_date).toLocaleDateString('en-GB')
                : (currentProduct.createdAt ? new Date(currentProduct.createdAt).toLocaleDateString('en-GB') : 'a later date');
              const invDateStr = invoiceDate.toLocaleDateString('en-GB');

              throw new Error(
                `Strict Audit Check Failed: Item "${currentProduct.name}" had only ${balanceAtDate} in stock on ${invDateStr} (requested: ${totalRequestedQty}). Stock first became available on ${firstDateStr}. To sell this item, change the invoice date to ${firstDateStr} or later, or backdate the purchase receipt.`
              );
            }

            // 2. Strict Chronological Future-Dip Check
            const minBalanceResult: any = await tx.$queryRaw`
              WITH proposed_ledger AS (
                  SELECT date, "quantityChange"
                  FROM "StockLedger"
                  WHERE "productId" = ${item.productId}
                  
                  UNION ALL
                  
                  SELECT ${invoiceDate}::TIMESTAMP, ${quantityChange}::DOUBLE PRECISION
              ),
              cumulative_calculation AS (
                  SELECT 
                      date,
                      SUM("quantityChange") OVER (ORDER BY date ASC) AS cumulative_balance
                  FROM proposed_ledger
              )
              SELECT MIN(cumulative_balance) AS min_future_balance
              FROM cumulative_calculation
              WHERE date >= ${invoiceDate}::TIMESTAMP;
            `;
            
            const rawMin = minBalanceResult[0]?.min_future_balance;
            const minFutureBalance =
              rawMin !== undefined && rawMin !== null ? Number(rawMin) : quantityChange;
            
            if (minFutureBalance < 0) {
              const dipRowResult: any = await tx.$queryRaw`
                WITH proposed_ledger AS (
                    SELECT date, "quantityChange"
                    FROM "StockLedger"
                    WHERE "productId" = ${item.productId}
                    
                    UNION ALL
                    
                    SELECT ${invoiceDate}::TIMESTAMP, ${quantityChange}::DOUBLE PRECISION
                ),
                cumulative_calculation AS (
                    SELECT 
                        date,
                        SUM("quantityChange") OVER (ORDER BY date ASC) AS cumulative_balance
                    FROM proposed_ledger
                )
                SELECT date, cumulative_balance
                FROM cumulative_calculation
                WHERE date >= ${invoiceDate}::TIMESTAMP AND cumulative_balance < 0
                ORDER BY date ASC
                LIMIT 1;
              `;
              const dipDateStr = dipRowResult[0]?.date
                ? new Date(dipRowResult[0].date).toLocaleDateString('en-GB')
                : invoiceDate.toLocaleDateString('en-GB');

              throw new Error(
                `Strict Audit Check Failed: Selling on ${invoiceDate.toLocaleDateString('en-GB')} causes inventory for "${currentProduct.name}" to drop below zero (deficit of ${Math.abs(minFutureBalance)}) on subsequent date ${dipDateStr}.`
              );
            }
          }
        }
      }

      const finalCashAmount = cashAmount !== undefined ? Number(cashAmount) : (paymentType === 'CASH' ? totalAmount : 0);
      const finalBankAmount = bankAmount !== undefined ? Number(bankAmount) : (paymentType === 'BANK' ? totalAmount : 0);
      const finalCreditAmount = creditAmount !== undefined ? Number(creditAmount) : (paymentType === 'CREDIT' ? totalAmount : 0);
      const finalMobileMoneyAmount = mobileMoneyAmount !== undefined ? Number(mobileMoneyAmount) : (paymentType === 'MOBILE_MONEY' ? totalAmount : 0);

      // 2. Create Invoice and Items
      const invoice = await tx.invoice.create({
        data: {
          invoiceNumber,
          amendedFrom: amendedFrom ? String(amendedFrom).trim().toUpperCase() : null,
          type,
          date: invoiceDate,
          dueDate: dueDate ? new Date(dueDate) : null,
          notes: notes || null,
          paymentTerms: paymentTerms || null,
          totalAmount,
          shippingCharge: numShippingCharge,
          laborCost: numLaborCost,
          transactionCharge: numTransactionCharge,
          customerId: type === 'SALES' ? effectiveCustomerId : null,
          supplierId: type === 'PURCHASE' ? effectiveSupplierId : null,
          companyId: effectiveCompanyId || null,
          paymentType: paymentType || 'CASH',
          cashAmount: finalCashAmount,
          bankAmount: finalBankAmount,
          creditAmount: finalCreditAmount,
          mobileMoneyAmount: finalMobileMoneyAmount,
          paymentAccountId: paymentAccountId || null,
          imageUrl: imageUrl || null,
          attachments: attachments || null,
          status: isDraft ? 'Draft' : (status || 'Submitted'),
          items: {
            create: items.map((item: any) => ({
              productId: item.productId,
              quantity: Number(item.quantity),
              unitPrice: Number(item.unitPrice),
              totalPrice: Number(item.quantity) * Number(item.unitPrice),
              costPrice: item.costPrice !== undefined && item.costPrice !== null ? Number(item.costPrice) : null,
              purchaseInvoiceNo: item.purchaseInvoiceNo || null,
              purchaseItemId: item.purchaseItemId || null,
              poAllocations: item.poAllocations || null,
            })),
          },
        },
        include: {
          items: true,
          company: true,
        },
      });

      // 3. Update Inventory and Ledger ONLY if submitting (not draft)
      if (!isDraft) {
        for (const item of items) {
          const product = await tx.product.findUnique({
            where: { id: item.productId },
          });

          if (!product) {
            throw new Error(`Product with ID ${item.productId} not found`);
          }

          const quantityChange = type === 'PURCHASE' ? Number(item.quantity) : -Number(item.quantity);
          
          // Calculate the specific running balance for THIS new row based on past ledger entries
          const currentBalanceResult: any = await tx.$queryRaw`
            SELECT COALESCE(SUM("quantityChange"), 0) AS balance_before
            FROM "StockLedger"
            WHERE "productId" = ${item.productId}
              AND date < ${invoiceDate}::TIMESTAMP
          `;
          
          const balanceBefore = currentBalanceResult[0]?.balance_before ? Number(currentBalanceResult[0].balance_before) : 0;
          const newRunningBalance = balanceBefore + quantityChange;

          // Insert into ledger
          await tx.stockLedger.create({
            data: {
              productId: item.productId,
              date: invoiceDate,
              type: type,
              quantityChange: quantityChange,
              runningBalance: newRunningBalance,
              invoiceId: invoice.id,
            }
          });

          // Forward Recalculation for future ledger entries if this was backdated
          await tx.$queryRaw`
              UPDATE "StockLedger"
              SET "runningBalance" = "runningBalance" + ${quantityChange}
              WHERE "productId" = ${item.productId}
                AND date > ${invoiceDate}::TIMESTAMP
          `;

          // Update the cached quantity on the product to exactly match StockLedger sum
          await tx.$executeRaw`
            UPDATE "Product"
            SET quantity = COALESCE((
              SELECT SUM(sl."quantityChange")
              FROM "StockLedger" sl
              WHERE sl."productId" = ${item.productId}
            ), 0)
            WHERE id = ${item.productId}
          `;
        }

        // 4. Update Cash Ledger
        if (finalCashAmount > 0) {
          const cashQuantityChange = type === 'SALES' ? finalCashAmount : -finalCashAmount;
          
          const currentCashBalanceResult: any = await tx.$queryRaw`
            SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
            FROM "CashLedger"
            WHERE "paymentType" = 'CASH'
              AND date < ${invoiceDate}::TIMESTAMP
          `;
          const cashBalanceBefore = currentCashBalanceResult[0]?.balance_before ? Number(currentCashBalanceResult[0].balance_before) : 0;
          const newCashRunningBalance = cashBalanceBefore + cashQuantityChange;

          await tx.cashLedger.create({
            data: {
              date: invoiceDate,
              paymentType: 'CASH',
              sourceType: type === 'SALES' ? 'SALE' : 'PURCHASE',
              amountChange: cashQuantityChange,
              runningBalance: newCashRunningBalance,
              invoiceId: invoice.id,
            }
          });

          await tx.$queryRaw`
              UPDATE "CashLedger"
              SET "runningBalance" = "runningBalance" + ${cashQuantityChange}
              WHERE "paymentType" = 'CASH'
                AND date > ${invoiceDate}::TIMESTAMP
          `;
        }

        if (finalBankAmount > 0) {
          const bankQuantityChange = type === 'SALES' ? finalBankAmount : -finalBankAmount;
          
          const currentBankBalanceResult: any = await tx.$queryRaw`
            SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
            FROM "CashLedger"
            WHERE "paymentType" = 'BANK'
              AND date < ${invoiceDate}::TIMESTAMP
          `;
          const bankBalanceBefore = currentBankBalanceResult[0]?.balance_before ? Number(currentBankBalanceResult[0].balance_before) : 0;
          const newBankRunningBalance = bankBalanceBefore + bankQuantityChange;

          await tx.cashLedger.create({
            data: {
              date: invoiceDate,
              paymentType: 'BANK',
              sourceType: type === 'SALES' ? 'SALE' : 'PURCHASE',
              amountChange: bankQuantityChange,
              runningBalance: newBankRunningBalance,
              invoiceId: invoice.id,
            }
          });

          await tx.$queryRaw`
              UPDATE "CashLedger"
              SET "runningBalance" = "runningBalance" + ${bankQuantityChange}
              WHERE "paymentType" = 'BANK'
                AND date > ${invoiceDate}::TIMESTAMP
          `;
        }

        if (finalMobileMoneyAmount > 0) {
          const mmQuantityChange = type === 'SALES' ? finalMobileMoneyAmount : -finalMobileMoneyAmount;
          
          const currentMMBalanceResult: any = await tx.$queryRaw`
            SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
            FROM "CashLedger"
            WHERE "paymentType" = 'MOBILE_MONEY'
              AND date < ${invoiceDate}::TIMESTAMP
          `;
          const mmBalanceBefore = currentMMBalanceResult[0]?.balance_before ? Number(currentMMBalanceResult[0].balance_before) : 0;
          const newMMRunningBalance = mmBalanceBefore + mmQuantityChange;

          await tx.cashLedger.create({
            data: {
              date: invoiceDate,
              paymentType: 'MOBILE_MONEY',
              sourceType: type === 'SALES' ? 'SALE' : 'PURCHASE',
              amountChange: mmQuantityChange,
              runningBalance: newMMRunningBalance,
              invoiceId: invoice.id,
            }
          });

          await tx.$queryRaw`
              UPDATE "CashLedger"
              SET "runningBalance" = "runningBalance" + ${mmQuantityChange}
              WHERE "paymentType" = 'MOBILE_MONEY'
                AND date > ${invoiceDate}::TIMESTAMP
          `;
        }
      }

      // Synchronize Shipping Charge and Labor Cost as Expenses
      await syncInvoiceExpenses(tx, invoice);

      return invoice;
    });

    res.status(201).json(result);
  } catch (error: any) {
    logger.error('Failed to create invoice:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: error.message || 'Failed to create invoice' });
  }
});

// PUT update invoice by id
router.put('/:id', async (req: Request, res: Response) => {
  try {
    await ensureInvoiceColumns();
    const { id } = req.params;
    const {
      type,
      date,
      dueDate,
      notes,
      paymentTerms,
      customerId,
      supplierId,
      companyId,
      items,
      paymentType,
      paymentAccountId,
      cashAmount,
      bankAmount,
      creditAmount,
      mobileMoneyAmount,
      imageUrl,
      attachments,
      shippingCharge,
      laborCost,
      transactionCharge,
      status
    } = req.body;

    const existingInvoice = await prisma.invoice.findUnique({
      where: { id },
      include: {
        items: true,
      }
    });

    if (!existingInvoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    if (existingInvoice.status === 'Cancelled') {
      return res.status(400).json({ error: 'Cannot edit a cancelled invoice' });
    }

    if (existingInvoice.status === 'Submitted') {
      return res.status(400).json({
        error: 'Cannot edit submitted invoice: Modifying date or stock quantities on a submitted invoice causes stock ledger inconsistencies. Please cancel the invoice and create a new invoice instead.'
      });
    }

    if (!type || !items || !items.length) {
      return res.status(400).json({ error: 'Type and items are required' });
    }

    const effectiveCustomerId = customerId || req.body.clientId;
    const effectiveSupplierId = supplierId;

    if (type === 'SALES' && !effectiveCustomerId) {
      return res.status(400).json({ error: 'Customer is required for sales invoice' });
    }

    if (type === 'PURCHASE' && !effectiveSupplierId) {
      return res.status(400).json({ error: 'Supplier is required for purchase invoice' });
    }

    const decimalError = await validateItemDecimalRules(items);
    if (decimalError) {
      return res.status(400).json({ error: decimalError });
    }

    const numShippingCharge = shippingCharge !== undefined
      ? Number(shippingCharge || 0)
      : Number((existingInvoice as any).shippingCharge || 0);
    const numLaborCost = laborCost !== undefined
      ? Number(laborCost || 0)
      : Number((existingInvoice as any).laborCost || 0);
    const effectivePaymentType = paymentType || existingInvoice.paymentType;
    const rawTxCharge = transactionCharge !== undefined
      ? Number(transactionCharge || 0)
      : Number((existingInvoice as any).transactionCharge || 0);
    const numTransactionCharge = (effectivePaymentType === 'BANK' || effectivePaymentType === 'MOBILE_MONEY' || effectivePaymentType === 'PARTIAL')
      ? Math.max(0, rawTxCharge)
      : 0;
    const itemsTotal = items.reduce(
      (sum: number, item: any) => sum + Number(item.quantity) * Number(item.unitPrice),
      0
    );
    const totalAmount = itemsTotal + numShippingCharge + numLaborCost;

    const invoiceDate = new Date(date || existingInvoice.date);
    const oldIsDraft = !existingInvoice.status || String(existingInvoice.status).trim().toLowerCase() === 'draft';
    const newIsDraft = status !== undefined 
      ? (!status || String(status).trim().toLowerCase() === 'draft')
      : oldIsDraft;

    const result = await prisma.$transaction(async (tx) => {
      // 1. REVERT PREVIOUS STOCK ONLY IF PREVIOUS INVOICE WAS NOT DRAFT
      if (!oldIsDraft) {
        for (const oldItem of existingInvoice.items) {
          if (!oldItem.productId) continue;
          const oldQty = roundQty(oldItem.quantity);
          const revertQty = existingInvoice.type === 'PURCHASE' ? -oldQty : oldQty;

          await tx.$queryRaw`
            UPDATE "StockLedger"
            SET "runningBalance" = "runningBalance" + ${revertQty}
            WHERE "productId" = ${oldItem.productId}
              AND date > ${existingInvoice.date}::TIMESTAMP
          `;

          await tx.$executeRaw`
            UPDATE "Product"
            SET quantity = COALESCE((
              SELECT SUM(sl."quantityChange")
              FROM "StockLedger" sl
              WHERE sl."productId" = ${oldItem.productId}
            ), 0)
            WHERE id = ${oldItem.productId}
          `;
        }

        // 2. REVERT PREVIOUS CASH LEDGER
        const oldCashLedgers = await tx.cashLedger.findMany({ where: { invoiceId: id } });
        for (const cl of oldCashLedgers) {
          const revertCash = -Number(cl.amountChange);
          await tx.$queryRaw`
            UPDATE "CashLedger"
            SET "runningBalance" = "runningBalance" + ${revertCash}
            WHERE "paymentType" = ${cl.paymentType}::"PaymentType"
              AND date > ${cl.date}::TIMESTAMP
          `;
        }

        // Delete old ledger entries for this invoice
        await tx.stockLedger.deleteMany({ where: { invoiceId: id } });
        await tx.cashLedger.deleteMany({ where: { invoiceId: id } });
      }

      // Delete old line items for this invoice
      await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });

      // 3. CHECK POINT-IN-TIME STOCK IF SALES INVOICE AND NOT DRAFT
      if (!newIsDraft && type === 'SALES') {
        for (const item of items) {
          const currentProduct = await tx.product.findUnique({ where: { id: item.productId } });
          const totalRequestedQty = items
            .filter((i: any) => i.productId === item.productId)
            .reduce((sum: number, i: any) => sum + Number(i.quantity), 0);

          if (!currentProduct || currentProduct.quantity < totalRequestedQty) {
            throw new Error(`Insufficient current stock for "${currentProduct?.name || item.productId}". Available today: ${currentProduct?.quantity || 0}, requested: ${totalRequestedQty}`);
          }

          // 1. Strict Point-in-Time Check on update
          const balanceAtDateResult: any = await tx.$queryRaw`
            SELECT COALESCE(SUM("quantityChange"), 0) AS balance_at_date
            FROM "StockLedger"
            WHERE "productId" = ${item.productId}
              AND date <= ${invoiceDate}::TIMESTAMP
          `;
          const balanceAtDate = balanceAtDateResult[0]?.balance_at_date !== undefined
            ? Number(balanceAtDateResult[0].balance_at_date)
            : 0;

          if (balanceAtDate < totalRequestedQty) {
            const firstArrivalResult: any = await tx.$queryRaw`
              SELECT MIN(date) AS first_date
              FROM "StockLedger"
              WHERE "productId" = ${item.productId}
                AND "quantityChange" > 0
            `;
            const firstDateStr = firstArrivalResult[0]?.first_date
              ? new Date(firstArrivalResult[0].first_date).toLocaleDateString('en-GB')
              : (currentProduct.createdAt ? new Date(currentProduct.createdAt).toLocaleDateString('en-GB') : 'a later date');
            const invDateStr = invoiceDate.toLocaleDateString('en-GB');

            throw new Error(
              `Strict Audit Check Failed: Item "${currentProduct.name}" had only ${balanceAtDate} in stock on ${invDateStr} (requested: ${totalRequestedQty}). Stock first became available on ${firstDateStr}. To sell this item, change the invoice date to ${firstDateStr} or later, or backdate the purchase receipt.`
            );
          }

          // 2. Strict Chronological Future-Dip Check on update
          const quantityChange = -Number(item.quantity);
          const minBalanceResult: any = await tx.$queryRaw`
            WITH proposed_ledger AS (
                SELECT date, "quantityChange"
                FROM "StockLedger"
                WHERE "productId" = ${item.productId}
                
                UNION ALL
                
                SELECT ${invoiceDate}::TIMESTAMP, ${quantityChange}::DOUBLE PRECISION
            ),
            cumulative_calculation AS (
                SELECT 
                    date,
                    SUM("quantityChange") OVER (ORDER BY date ASC) AS cumulative_balance
                FROM proposed_ledger
            )
            SELECT MIN(cumulative_balance) AS min_future_balance
            FROM cumulative_calculation
            WHERE date >= ${invoiceDate}::TIMESTAMP;
          `;
          
          const rawMin = minBalanceResult[0]?.min_future_balance;
          const minFutureBalance =
            rawMin !== undefined && rawMin !== null ? Number(rawMin) : quantityChange;
          
          if (minFutureBalance < 0) {
            const dipRowResult: any = await tx.$queryRaw`
              WITH proposed_ledger AS (
                  SELECT date, "quantityChange"
                  FROM "StockLedger"
                  WHERE "productId" = ${item.productId}
                  
                  UNION ALL
                  
                  SELECT ${invoiceDate}::TIMESTAMP, ${quantityChange}::DOUBLE PRECISION
              ),
              cumulative_calculation AS (
                  SELECT 
                      date,
                      SUM("quantityChange") OVER (ORDER BY date ASC) AS cumulative_balance
                  FROM proposed_ledger
              )
              SELECT date, cumulative_balance
              FROM cumulative_calculation
              WHERE date >= ${invoiceDate}::TIMESTAMP AND cumulative_balance < 0
              ORDER BY date ASC
              LIMIT 1;
            `;
            const dipDateStr = dipRowResult[0]?.date
              ? new Date(dipRowResult[0].date).toLocaleDateString('en-GB')
              : invoiceDate.toLocaleDateString('en-GB');

            throw new Error(
              `Strict Audit Check Failed: Selling on ${invoiceDate.toLocaleDateString('en-GB')} causes inventory for "${currentProduct.name}" to drop below zero (deficit of ${Math.abs(minFutureBalance)}) on subsequent date ${dipDateStr}.`
            );
          }
        }
      }

      const finalCashAmount = cashAmount !== undefined ? Number(cashAmount) : (paymentType === 'CASH' ? totalAmount : 0);
      const finalBankAmount = bankAmount !== undefined ? Number(bankAmount) : (paymentType === 'BANK' ? totalAmount : 0);
      const finalCreditAmount = creditAmount !== undefined ? Number(creditAmount) : (paymentType === 'CREDIT' ? totalAmount : 0);
      const finalMobileMoneyAmount = mobileMoneyAmount !== undefined ? Number(mobileMoneyAmount) : (paymentType === 'MOBILE_MONEY' ? totalAmount : 0);

      // 4. UPDATE INVOICE RECORD
      const updatedInvoice = await tx.invoice.update({
        where: { id },
        data: {
          type,
          date: invoiceDate,
          dueDate: dueDate ? new Date(dueDate) : null,
          notes: notes || null,
          paymentTerms: paymentTerms || null,
          totalAmount,
          shippingCharge: numShippingCharge,
          laborCost: numLaborCost,
          transactionCharge: numTransactionCharge,
          customerId: type === 'SALES' ? effectiveCustomerId : null,
          supplierId: type === 'PURCHASE' ? effectiveSupplierId : null,
          companyId: companyId !== undefined ? (companyId || null) : undefined,
          paymentType: paymentType || 'CASH',
          cashAmount: finalCashAmount,
          bankAmount: finalBankAmount,
          creditAmount: finalCreditAmount,
          mobileMoneyAmount: finalMobileMoneyAmount,
          paymentAccountId: paymentAccountId || null,
          imageUrl: imageUrl !== undefined ? (imageUrl || null) : existingInvoice.imageUrl,
          attachments: attachments !== undefined ? (attachments || null) : (existingInvoice.attachments as any),
          status: newIsDraft ? 'Draft' : (status || 'Submitted'),
          items: {
            create: items.map((item: any) => ({
              productId: item.productId,
              quantity: roundQty(item.quantity),
              unitPrice: Number(item.unitPrice),
              totalPrice: Number(item.quantity) * Number(item.unitPrice),
              costPrice: item.costPrice !== undefined && item.costPrice !== null ? Number(item.costPrice) : null,
              purchaseInvoiceNo: item.purchaseInvoiceNo || null,
              purchaseItemId: item.purchaseItemId || null,
              poAllocations: item.poAllocations || null,
            })),
          },
        },
        include: {
          items: true,
          company: true,
        },
      });

      // 5. APPLY NEW INVENTORY & STOCK LEDGER ONLY IF SUBMITTING (NOT DRAFT)
      if (!newIsDraft) {
        for (const item of items) {
        const product = await tx.product.findUnique({ where: { id: item.productId } });
        if (!product) throw new Error(`Product with ID ${item.productId} not found`);

        const itemQty = roundQty(item.quantity);
        const quantityChange = type === 'PURCHASE' ? itemQty : -itemQty;

        const currentBalanceResult: any = await tx.$queryRaw`
          SELECT COALESCE(SUM("quantityChange"), 0) AS balance_before
          FROM "StockLedger"
          WHERE "productId" = ${item.productId}
            AND date < ${invoiceDate}::TIMESTAMP
        `;
        const balanceBefore = currentBalanceResult[0]?.balance_before ? Number(currentBalanceResult[0].balance_before) : 0;
        const newRunningBalance = balanceBefore + quantityChange;

        await tx.stockLedger.create({
          data: {
            productId: item.productId,
            date: invoiceDate,
            type: type,
            quantityChange,
            runningBalance: newRunningBalance,
            invoiceId: id,
          }
        });

        await tx.$queryRaw`
          UPDATE "StockLedger"
          SET "runningBalance" = "runningBalance" + ${quantityChange}
          WHERE "productId" = ${item.productId}
            AND date > ${invoiceDate}::TIMESTAMP
        `;

        await tx.$executeRaw`
          UPDATE "Product"
          SET quantity = COALESCE((
            SELECT SUM(sl."quantityChange")
            FROM "StockLedger" sl
            WHERE sl."productId" = ${item.productId}
          ), 0)
          WHERE id = ${item.productId}
        `;
      }

      // 6. APPLY NEW CASH LEDGER
      if (finalCashAmount > 0) {
        const cashQuantityChange = type === 'SALES' ? finalCashAmount : -finalCashAmount;
        const currentCashBalanceResult: any = await tx.$queryRaw`
          SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
          FROM "CashLedger"
          WHERE "paymentType" = 'CASH'
            AND date < ${invoiceDate}::TIMESTAMP
        `;
        const cashBalanceBefore = currentCashBalanceResult[0]?.balance_before ? Number(currentCashBalanceResult[0].balance_before) : 0;
        const newCashRunningBalance = cashBalanceBefore + cashQuantityChange;

        await tx.cashLedger.create({
          data: {
            date: invoiceDate,
            paymentType: 'CASH',
            sourceType: type === 'SALES' ? 'SALE' : 'PURCHASE',
            amountChange: cashQuantityChange,
            runningBalance: newCashRunningBalance,
            invoiceId: id,
          }
        });

        await tx.$queryRaw`
          UPDATE "CashLedger"
          SET "runningBalance" = "runningBalance" + ${cashQuantityChange}
          WHERE "paymentType" = 'CASH'
            AND date > ${invoiceDate}::TIMESTAMP
        `;
      }

      if (finalBankAmount > 0) {
        const bankQuantityChange = type === 'SALES' ? finalBankAmount : -finalBankAmount;
        const currentBankBalanceResult: any = await tx.$queryRaw`
          SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
          FROM "CashLedger"
          WHERE "paymentType" = 'BANK'
            AND date < ${invoiceDate}::TIMESTAMP
        `;
        const bankBalanceBefore = currentBankBalanceResult[0]?.balance_before ? Number(currentBankBalanceResult[0].balance_before) : 0;
        const newBankRunningBalance = bankBalanceBefore + bankQuantityChange;

        await tx.cashLedger.create({
          data: {
            date: invoiceDate,
            paymentType: 'BANK',
            sourceType: type === 'SALES' ? 'SALE' : 'PURCHASE',
            amountChange: bankQuantityChange,
            runningBalance: newBankRunningBalance,
            invoiceId: id,
          }
        });

        await tx.$queryRaw`
          UPDATE "CashLedger"
          SET "runningBalance" = "runningBalance" + ${bankQuantityChange}
          WHERE "paymentType" = 'BANK'
            AND date > ${invoiceDate}::TIMESTAMP
        `;
      }

      if (finalMobileMoneyAmount > 0) {
        const mmQuantityChange = type === 'SALES' ? finalMobileMoneyAmount : -finalMobileMoneyAmount;
        const currentMMBalanceResult: any = await tx.$queryRaw`
          SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
          FROM "CashLedger"
          WHERE "paymentType" = 'MOBILE_MONEY'
            AND date < ${invoiceDate}::TIMESTAMP
        `;
        const mmBalanceBefore = currentMMBalanceResult[0]?.balance_before ? Number(currentMMBalanceResult[0].balance_before) : 0;
        const newMMRunningBalance = mmBalanceBefore + mmQuantityChange;

        await tx.cashLedger.create({
          data: {
            date: invoiceDate,
            paymentType: 'MOBILE_MONEY',
            sourceType: type === 'SALES' ? 'SALE' : 'PURCHASE',
            amountChange: mmQuantityChange,
            runningBalance: newMMRunningBalance,
            invoiceId: id,
          }
        });

        await tx.$queryRaw`
          UPDATE "CashLedger"
          SET "runningBalance" = "runningBalance" + ${mmQuantityChange}
          WHERE "paymentType" = 'MOBILE_MONEY'
            AND date > ${invoiceDate}::TIMESTAMP
        `;
      }
      }

      // Synchronize Shipping Charge and Labor Cost as Expenses
      await syncInvoiceExpenses(tx, updatedInvoice);

      return updatedInvoice;
    });

    res.json(result);
  } catch (error: any) {
    logger.error('Invoice update error:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: error.message || 'Failed to update invoice' });
  }
});

// Helper to parse dates from various formats (string, serial, Date)
const parseInvoiceDate = (val: any): Date => {
  if (!val) return new Date();
  if (val instanceof Date && !isNaN(val.getTime())) return val;
  if (typeof val === 'number') {
    const excelEpoch = new Date(Date.UTC(1899, 11, 30));
    return new Date(excelEpoch.getTime() + val * 86400 * 1000);
  }
  const str = String(val).trim();
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10) - 1;
    const year = parseInt(dmyMatch[3], 10);
    const d = new Date(year, month, day);
    if (!isNaN(d.getTime())) return d;
  }
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) return parsed;
  return new Date();
};

const parsePaymentType = (val: any): PaymentType => {
  const str = String(val || 'CASH').toUpperCase().trim();
  if (str.includes('BANK') || str.includes('ONLINE') || str.includes('WIRE')) return PaymentType.BANK;
  if (str.includes('CREDIT') || str.includes('PENDING')) return PaymentType.CREDIT;
  if (str.includes('MOBILE') || str.includes('AIRTEL') || str.includes('MTN') || str.includes('MOMO')) return PaymentType.MOBILE_MONEY;
  return PaymentType.CASH;
};

const parseNumber = (val: any): number => {
  if (typeof val === 'number') return isNaN(val) ? 0 : val;
  if (!val) return 0;
  const cleaned = String(val).replace(/[^0-9.-]/g, '');
  const num = parseFloat(cleaned);
  return isNaN(num) ? 0 : num;
};

async function processBulkInvoiceRows(rawRows: any[], defaultType: InvoiceType = 'PURCHASE', fileMeta?: any) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    return { successCount: 0, createdCount: 0, errors: ['No items provided for import'] };
  }

  const errors: string[] = [];
  const groups = new Map<string, {
    invoiceNumber?: string;
    type: InvoiceType;
    date: Date;
    dueDate?: Date | null;
    partyName: string;
    paymentType: PaymentType;
    cashAmount?: number;
    bankAmount?: number;
    notes?: string;
    status: string;
    items: Array<{
      sku?: string;
      itemName: string;
      categoryName?: string;
      unitName?: string;
      quantity: number;
      unitPrice: number;
      costPrice?: number;
      rowNumber: number;
    }>;
  }>();

  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i];
    const rowNum = i + 1;

    const rowTypeStr = (row.type || defaultType).toString().toUpperCase().trim();
    const type: InvoiceType = rowTypeStr === 'SALES' ? 'SALES' : 'PURCHASE';

    const invoiceNumber = (row.invoiceNumber || row.invoiceNo || row.billNo || row['Invoice Number'] || row['Bill No'] || '').toString().trim();
    const partyName = (
      row.partyName || row.supplier || row.supplierName || row.customer || row.customerName || 
      row.vendor || row.client || row['Supplier'] || row['Customer'] || row['Party Name'] || 
      row['Supplier Name'] || row['Customer Name'] || ''
    ).toString().trim();
    const sku = (
      row.sku || row.itemCode || row.item_code || row.code || row['Item Code'] || 
      row['Item SKU'] || row['Item Code (SKU)'] || row['SKU'] || ''
    ).toString().trim();
    const itemName = (
      row.itemName || row.item_name || row.item || row.name || row.productName || 
      row['Item Name'] || row['Product'] || row['Product Name'] || ''
    ).toString().trim();
    const categoryName = (
      row.category || row.categoryName || row.itemGroup || row.item_group || 
      row['Item Group'] || row['Category'] || row['Category (Item Group)'] || 'General'
    ).toString().trim();
    const unitName = (
      row.unit || row.uom || row.unitName || row['Unit of Measure'] || 
      row['UOM'] || row['Unit'] || 'Pcs'
    ).toString().trim();
    const quantity = parseNumber(row.quantity ?? row.qty ?? row['Quantity'] ?? row['Qty']);
    const unitPrice = parseNumber(
      row.unitPrice ?? row.rate ?? row.price ?? row.costPrice ?? 
      row['Unit Price'] ?? row['Rate'] ?? row['Selling Rate / Unit Price'] ?? row['Purchase Rate / Unit Price']
    );
    const costPrice = row.costPrice !== undefined ? parseNumber(row.costPrice) : undefined;
    const date = parseInvoiceDate(row.date || row.invoiceDate || row.billDate || row['Date'] || row['Invoice Date']);
    const dueDateRaw = row.dueDate || row.due_date || row['Due Date'];
    const dueDate = dueDateRaw ? parseInvoiceDate(dueDateRaw) : null;
    const paymentType = parsePaymentType(row.paymentType || row.mode || row.paymentMode || row['Payment Mode'] || row['Payment Type']);
    const cashAmount = row.cashAmount !== undefined ? parseNumber(row.cashAmount) : undefined;
    const bankAmount = row.bankAmount !== undefined ? parseNumber(row.bankAmount) : undefined;
    const notes = (row.notes || row.remarks || row.comment || row['Notes'] || row['Remarks'] || '').toString().trim();
    const statusRaw = (row.status || row.Status || row['Status'] || 'Draft').toString().trim();
    const isRowDraft = !statusRaw || statusRaw.toLowerCase() === 'draft';
    const rowStatus = isRowDraft ? 'Draft' : statusRaw;

    if (!partyName) {
      errors.push(`Row ${rowNum}: Party Name (${type === 'PURCHASE' ? 'Supplier' : 'Customer'}) is required.`);
      continue;
    }
    if (!itemName && !sku) {
      errors.push(`Row ${rowNum}: Item Name or SKU is required.`);
      continue;
    }
    if (quantity <= 0) {
      errors.push(`Row ${rowNum}: Quantity must be greater than 0.`);
      continue;
    }

    let groupKey: string;
    if (invoiceNumber) {
      groupKey = `NUM_${type}_${invoiceNumber.toUpperCase()}`;
    } else {
      const dStr = date.toISOString().split('T')[0];
      groupKey = `AUTO_${type}_${partyName.toUpperCase()}_${dStr}_${paymentType}_${rowStatus}`;
    }

    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        invoiceNumber: invoiceNumber || undefined,
        type,
        date,
        dueDate,
        partyName,
        paymentType,
        cashAmount,
        bankAmount,
        notes: notes || undefined,
        status: rowStatus,
        items: []
      });
    }

    const group = groups.get(groupKey)!;
    group.items.push({
      sku: sku || undefined,
      itemName: itemName || sku,
      categoryName: categoryName || 'General',
      unitName: unitName || 'Pcs',
      quantity,
      unitPrice,
      costPrice,
      rowNumber: rowNum
    });
  }

  let createdInvoicesCount = 0;
  let successCount = 0;

  for (const [, group] of groups) {
    try {
      let invNumber = group.invoiceNumber;
      if (invNumber) {
        const existing = await prisma.invoice.findUnique({ where: { invoiceNumber: invNumber } });
        if (existing) {
          errors.push(`Invoice "${invNumber}" already exists in the system. Skipped.`);
          continue;
        }
      } else {
        invNumber = await generateInvoiceNumber(group.type);
      }

      // 1. Resolve Supplier / Customer Master Data
      let customerId: string | null = null;
      let supplierId: string | null = null;

      if (group.type === 'PURCHASE') {
        let supplier = await prisma.supplier.findFirst({
          where: { name: { equals: group.partyName, mode: 'insensitive' } }
        });
        if (!supplier) {
          supplier = await prisma.supplier.create({
            data: { name: group.partyName, status: 'Active' }
          });
        }
        supplierId = supplier.id;
      } else {
        let customer = await prisma.customer.findFirst({
          where: { name: { equals: group.partyName, mode: 'insensitive' } }
        });
        if (!customer) {
          customer = await prisma.customer.create({
            data: { name: group.partyName, status: 'Active' }
          });
        }
        customerId = customer.id;
      }

      // 2. Resolve Master Data: Category, Unit, SkuMaster & Product (Item Master)
      const resolvedItems: Array<{
        productId: string;
        productName: string;
        quantity: number;
        unitPrice: number;
        costPrice?: number;
      }> = [];

      for (const item of group.items) {
        // A. Resolve or Create Category Master
        let categoryId: string | null = null;
        const catName = (item.categoryName || 'General').trim();
        if (catName) {
          let category = await prisma.category.findFirst({
            where: { name: { equals: catName, mode: 'insensitive' } }
          });
          if (!category) {
            category = await prisma.category.create({
              data: { name: catName, status: 'Active' }
            });
          }
          categoryId = category.id;
        }

        // B. Resolve or Create Unit Master
        let unitId: string | null = null;
        const uName = (item.unitName || 'Pcs').trim();
        if (uName) {
          let unit = await prisma.unit.findFirst({
            where: { name: { equals: uName, mode: 'insensitive' } }
          });
          if (!unit) {
            unit = await prisma.unit.create({
              data: { name: uName, status: 'Active' }
            });
          }
          unitId = unit.id;
        }

        // C. Resolve or Create Item in SkuMaster & Product Master
        const cleanSku = (item.sku || '').trim();
        const cleanName = (item.itemName || cleanSku || 'Unnamed Product').trim();
        const finalSku = cleanSku || (cleanName.toUpperCase().replace(/[^A-Z0-9]/g, '-').slice(0, 12) + '-' + Math.floor(100 + Math.random() * 900));

        let product = cleanSku 
          ? await prisma.product.findUnique({ where: { sku: cleanSku } }) 
          : null;

        if (!product) {
          product = await prisma.product.findFirst({
            where: { name: { equals: cleanName, mode: 'insensitive' } }
          });
        }

        // If Item / SKU ID not found, FIRST ADD TO MASTER:
        if (!product) {
          // 1. Ensure SkuMaster entry exists
          const existingSkuMaster = await prisma.skuMaster.findUnique({ where: { sku: finalSku } });
          if (!existingSkuMaster) {
            await prisma.skuMaster.create({
              data: {
                name: cleanName,
                sku: finalSku,
                categoryId: categoryId,
                status: 'Active',
              }
            });
          }

          // 2. Add Item to Product Master table
          product = await prisma.product.create({
            data: {
              name: cleanName,
              sku: finalSku,
              quantity: 0, // starts at 0, will be updated by Stock Ledger entry
              cost_price: group.type === 'PURCHASE' ? item.unitPrice : 0,
              selling_price: group.type === 'SALES' ? item.unitPrice : (item.unitPrice * 1.25),
              categoryId: categoryId,
              unitId: unitId,
              supplierId: supplierId,
              status: 'Active',
            }
          });
        } else {
          // If product exists in Product Master, ensure SkuMaster also has it
          const existingSkuMaster = await prisma.skuMaster.findUnique({ where: { sku: product.sku } });
          if (!existingSkuMaster) {
            await prisma.skuMaster.create({
              data: {
                name: product.name,
                sku: product.sku,
                categoryId: product.categoryId || categoryId,
                status: 'Active',
              }
            });
          }
          // If category or unit were missing on existing product, update them
          if ((!product.categoryId && categoryId) || (!product.unitId && unitId)) {
            await prisma.product.update({
              where: { id: product.id },
              data: {
                ...((!product.categoryId && categoryId) ? { categoryId } : {}),
                ...((!product.unitId && unitId) ? { unitId } : {}),
              }
            });
          }
        }

        resolvedItems.push({
          productId: product.id,
          productName: product.name,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          costPrice: item.costPrice
        });
      }

      const totalAmount = resolvedItems.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0);
      const invoiceDate = group.date;

      let finalCashAmount = 0;
      let finalBankAmount = 0;
      let finalCreditAmount = 0;
      let finalMobileMoneyAmount = 0;

      if (group.paymentType === PaymentType.CASH) {
        finalCashAmount = group.cashAmount !== undefined ? group.cashAmount : totalAmount;
      } else if (group.paymentType === PaymentType.BANK) {
        finalBankAmount = group.bankAmount !== undefined ? group.bankAmount : totalAmount;
      } else if (group.paymentType === PaymentType.CREDIT) {
        finalCreditAmount = totalAmount;
      } else if (group.paymentType === PaymentType.MOBILE_MONEY) {
        finalMobileMoneyAmount = totalAmount;
      } else {
        finalCashAmount = totalAmount;
      }

      const isDraft = !group.status || String(group.status).trim().toLowerCase() === 'draft';

      // 3. Database Transaction (Invoice + Stock Ledger + Cashflow)
      await prisma.$transaction(async (tx) => {
        // A. Create Invoice & InvoiceItems
        const invoice = await tx.invoice.create({
          data: {
            invoiceNumber: invNumber!,
            type: group.type,
            date: invoiceDate,
            dueDate: group.dueDate || null,
            notes: group.notes || 'Bulk Imported Invoice',
            totalAmount,
            customerId,
            supplierId,
            paymentType: group.paymentType,
            cashAmount: finalCashAmount,
            bankAmount: finalBankAmount,
            creditAmount: finalCreditAmount,
            mobileMoneyAmount: finalMobileMoneyAmount,
            status: isDraft ? 'Draft' : (group.status || 'Submitted'),
            attachments: fileMeta ? [fileMeta] : undefined,
            items: {
              create: resolvedItems.map(item => ({
                productId: item.productId,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                totalPrice: item.quantity * item.unitPrice,
                costPrice: group.type === 'PURCHASE' ? item.unitPrice : (item.costPrice || null),
              }))
            }
          }
        });

        // ONLY record StockLedger, Product quantity update, and Cashflow if invoice is NOT Draft
        if (!isDraft) {
        // B. Add Ledger Entry: Add or Reduce Stock for each SKU
        for (const item of resolvedItems) {
          const product = await tx.product.findUnique({ where: { id: item.productId } });
          if (!product) continue;

          // PURCHASE adds stock (+), SALES reduces stock (-)
          const quantityChange = group.type === 'PURCHASE' ? Number(item.quantity) : -Number(item.quantity);

          const currentBalanceResult: any = await tx.$queryRaw`
            SELECT COALESCE(SUM("quantityChange"), 0) AS balance_before
            FROM "StockLedger"
            WHERE "productId" = ${item.productId}
              AND date < ${invoiceDate}::TIMESTAMP
          `;
          const balanceBefore = currentBalanceResult[0]?.balance_before ? Number(currentBalanceResult[0].balance_before) : 0;
          const newRunningBalance = balanceBefore + quantityChange;

          // Insert into Stock Ledger
          await tx.stockLedger.create({
            data: {
              productId: item.productId,
              date: invoiceDate,
              type: group.type,
              quantityChange,
              runningBalance: newRunningBalance,
              invoiceId: invoice.id,
            }
          });

          // Forward recalculate running balance if backdated
          await tx.$queryRaw`
            UPDATE "StockLedger"
            SET "runningBalance" = "runningBalance" + ${quantityChange}
            WHERE "productId" = ${item.productId}
              AND date > ${invoiceDate}::TIMESTAMP
          `;

          // Update Product quantity in Master
          await tx.product.update({
            where: { id: item.productId },
            data: {
              quantity: product.quantity + quantityChange,
              ...(group.type === 'PURCHASE' ? { cost_price: item.unitPrice } : {})
            }
          });
        }

        // C. Add Entry in Cash Flow (Cash Ledger & Payments)
        if (finalCashAmount > 0) {
          const cashQuantityChange = group.type === 'SALES' ? finalCashAmount : -finalCashAmount;

          const currentCashBalanceResult: any = await tx.$queryRaw`
            SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
            FROM "CashLedger"
            WHERE "paymentType" = 'CASH'
              AND date < ${invoiceDate}::TIMESTAMP
          `;
          const cashBalanceBefore = currentCashBalanceResult[0]?.balance_before ? Number(currentCashBalanceResult[0].balance_before) : 0;
          const newCashRunningBalance = cashBalanceBefore + cashQuantityChange;

          await tx.cashLedger.create({
            data: {
              date: invoiceDate,
              paymentType: 'CASH',
              sourceType: group.type === 'SALES' ? 'SALE' : 'PURCHASE',
              amountChange: cashQuantityChange,
              runningBalance: newCashRunningBalance,
              invoiceId: invoice.id,
            }
          });

          await tx.$queryRaw`
            UPDATE "CashLedger"
            SET "runningBalance" = "runningBalance" + ${cashQuantityChange}
            WHERE "paymentType" = 'CASH'
              AND date > ${invoiceDate}::TIMESTAMP
          `;

          await tx.payment.create({
            data: {
              date: invoiceDate,
              paymentType: 'CASH',
              direction: group.type === 'SALES' ? 'IN' : 'OUT',
              amount: finalCashAmount,
              description: `Bulk Import ${group.type === 'SALES' ? 'Sale' : 'Purchase'} Invoice ${invoice.invoiceNumber}`,
              customerId,
              supplierId,
              invoiceId: invoice.id,
            }
          });
        }

        if (finalBankAmount > 0) {
          const bankQuantityChange = group.type === 'SALES' ? finalBankAmount : -finalBankAmount;

          const currentBankBalanceResult: any = await tx.$queryRaw`
            SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
            FROM "CashLedger"
            WHERE "paymentType" = 'BANK'
              AND date < ${invoiceDate}::TIMESTAMP
          `;
          const bankBalanceBefore = currentBankBalanceResult[0]?.balance_before ? Number(currentBankBalanceResult[0].balance_before) : 0;
          const newBankRunningBalance = bankBalanceBefore + bankQuantityChange;

          await tx.cashLedger.create({
            data: {
              date: invoiceDate,
              paymentType: 'BANK',
              sourceType: group.type === 'SALES' ? 'SALE' : 'PURCHASE',
              amountChange: bankQuantityChange,
              runningBalance: newBankRunningBalance,
              invoiceId: invoice.id,
            }
          });

          await tx.$queryRaw`
            UPDATE "CashLedger"
            SET "runningBalance" = "runningBalance" + ${bankQuantityChange}
            WHERE "paymentType" = 'BANK'
              AND date > ${invoiceDate}::TIMESTAMP
          `;

          await tx.payment.create({
            data: {
              date: invoiceDate,
              paymentType: 'BANK',
              direction: group.type === 'SALES' ? 'IN' : 'OUT',
              amount: finalBankAmount,
              description: `Bulk Import ${group.type === 'SALES' ? 'Sale' : 'Purchase'} Invoice ${invoice.invoiceNumber}`,
              customerId,
              supplierId,
              invoiceId: invoice.id,
            }
          });
        }

        if (finalMobileMoneyAmount > 0) {
          const mmQuantityChange = group.type === 'SALES' ? finalMobileMoneyAmount : -finalMobileMoneyAmount;

          const currentMMBalanceResult: any = await tx.$queryRaw`
            SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
            FROM "CashLedger"
            WHERE "paymentType" = 'MOBILE_MONEY'
              AND date < ${invoiceDate}::TIMESTAMP
          `;
          const mmBalanceBefore = currentMMBalanceResult[0]?.balance_before ? Number(currentMMBalanceResult[0].balance_before) : 0;
          const newMMRunningBalance = mmBalanceBefore + mmQuantityChange;

          await tx.cashLedger.create({
            data: {
              date: invoiceDate,
              paymentType: 'MOBILE_MONEY',
              sourceType: group.type === 'SALES' ? 'SALE' : 'PURCHASE',
              amountChange: mmQuantityChange,
              runningBalance: newMMRunningBalance,
              invoiceId: invoice.id,
            }
          });

          await tx.$queryRaw`
            UPDATE "CashLedger"
            SET "runningBalance" = "runningBalance" + ${mmQuantityChange}
            WHERE "paymentType" = 'MOBILE_MONEY'
              AND date > ${invoiceDate}::TIMESTAMP
          `;

          await tx.payment.create({
            data: {
              date: invoiceDate,
              paymentType: 'MOBILE_MONEY',
              direction: group.type === 'SALES' ? 'IN' : 'OUT',
              amount: finalMobileMoneyAmount,
              description: `Bulk Import ${group.type === 'SALES' ? 'Sale' : 'Purchase'} Invoice ${invoice.invoiceNumber}`,
              customerId,
              supplierId,
              invoiceId: invoice.id,
            }
          });
        }
        } // end if (!isDraft)
      });

      createdInvoicesCount++;
      successCount += group.items.length;
    } catch (err: any) {
      errors.push(`Invoice "${group.invoiceNumber || group.partyName}": ${err.message}`);
    }
  }

  await syncProductQuantitiesWithLedger();

  return { successCount, createdCount: createdInvoicesCount, errors };
}

// POST bulk submit draft invoices
router.post('/bulk-submit', async (req: Request, res: Response) => {
  try {
    await ensureInvoiceColumns();
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'No invoice IDs provided' });
    }

    const targetInvoices = await prisma.invoice.findMany({
      where: { id: { in: ids } },
      include: { items: true },
    });

    if (targetInvoices.length === 0) {
      return res.status(400).json({ error: 'No matching invoices found.' });
    }

    const draftInvoices = targetInvoices.filter(inv => {
      const st = String(inv.status || 'Draft').trim().toLowerCase();
      return st === 'draft';
    });

    if (draftInvoices.length === 0) {
      return res.status(400).json({ error: 'None of the selected invoices are in Draft status.' });
    }

    let submittedCount = 0;
    const errors: string[] = [];

    for (const inv of draftInvoices) {
      try {
        await prisma.$transaction(async (tx) => {
          const invoiceDate = inv.date;

          // 1. Verify and update Stock Ledger & Product quantities
          for (const item of inv.items) {
            const product = await tx.product.findUnique({ where: { id: item.productId } });
            if (!product) continue;

            const quantityChange = inv.type === 'PURCHASE' ? Number(item.quantity) : -Number(item.quantity);

            // Point-in-time check for sales
            if (inv.type === 'SALES') {
              if (product.quantity < Number(item.quantity)) {
                throw new Error(`Insufficient stock for "${product.name}". Available: ${product.quantity}, requested: ${item.quantity}`);
              }
            }

            const currentBalanceResult: any = await tx.$queryRaw`
              SELECT COALESCE(SUM("quantityChange"), 0) AS balance_before
              FROM "StockLedger"
              WHERE "productId" = ${item.productId}
                AND date < ${invoiceDate}::TIMESTAMP
            `;
            const balanceBefore = currentBalanceResult[0]?.balance_before ? Number(currentBalanceResult[0].balance_before) : 0;
            const newRunningBalance = balanceBefore + quantityChange;

            await tx.stockLedger.create({
              data: {
                productId: item.productId,
                date: invoiceDate,
                type: inv.type,
                quantityChange,
                runningBalance: newRunningBalance,
                invoiceId: inv.id,
              }
            });

            await tx.$queryRaw`
              UPDATE "StockLedger"
              SET "runningBalance" = "runningBalance" + ${quantityChange}
              WHERE "productId" = ${item.productId}
                AND date > ${invoiceDate}::TIMESTAMP
            `;

            await tx.product.update({
              where: { id: item.productId },
              data: {
                quantity: product.quantity + quantityChange,
                ...(inv.type === 'PURCHASE' ? { cost_price: item.unitPrice } : {})
              }
            });
          }

          // 2. Cashflow entries
          const finalCash = Number(inv.cashAmount) || 0;
          const finalBank = Number(inv.bankAmount) || 0;
          const finalMM = Number(inv.mobileMoneyAmount) || 0;

          if (finalCash > 0) {
            const cashChange = inv.type === 'SALES' ? finalCash : -finalCash;
            const cashBalRes: any = await tx.$queryRaw`
              SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
              FROM "CashLedger"
              WHERE "paymentType" = 'CASH'
                AND date < ${invoiceDate}::TIMESTAMP
            `;
            const cashBal = cashBalRes[0]?.balance_before ? Number(cashBalRes[0].balance_before) : 0;

            await tx.cashLedger.create({
              data: {
                date: invoiceDate,
                paymentType: 'CASH',
                sourceType: inv.type === 'SALES' ? 'SALE' : 'PURCHASE',
                amountChange: cashChange,
                runningBalance: cashBal + cashChange,
                invoiceId: inv.id,
              }
            });

            await tx.$queryRaw`
              UPDATE "CashLedger"
              SET "runningBalance" = "runningBalance" + ${cashChange}
              WHERE "paymentType" = 'CASH'
                AND date > ${invoiceDate}::TIMESTAMP
            `;

            await tx.payment.create({
              data: {
                date: invoiceDate,
                paymentType: 'CASH',
                direction: inv.type === 'SALES' ? 'IN' : 'OUT',
                amount: finalCash,
                description: `${inv.type === 'SALES' ? 'Sale' : 'Purchase'} Invoice ${inv.invoiceNumber}`,
                customerId: inv.customerId,
                supplierId: inv.supplierId,
                invoiceId: inv.id,
              }
            });
          }

          if (finalBank > 0) {
            const bankChange = inv.type === 'SALES' ? finalBank : -finalBank;
            const bankBalRes: any = await tx.$queryRaw`
              SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
              FROM "CashLedger"
              WHERE "paymentType" = 'BANK'
                AND date < ${invoiceDate}::TIMESTAMP
            `;
            const bankBal = bankBalRes[0]?.balance_before ? Number(bankBalRes[0].balance_before) : 0;

            await tx.cashLedger.create({
              data: {
                date: invoiceDate,
                paymentType: 'BANK',
                sourceType: inv.type === 'SALES' ? 'SALE' : 'PURCHASE',
                amountChange: bankChange,
                runningBalance: bankBal + bankChange,
                invoiceId: inv.id,
              }
            });

            await tx.$queryRaw`
              UPDATE "CashLedger"
              SET "runningBalance" = "runningBalance" + ${bankChange}
              WHERE "paymentType" = 'BANK'
                AND date > ${invoiceDate}::TIMESTAMP
            `;

            await tx.payment.create({
              data: {
                date: invoiceDate,
                paymentType: 'BANK',
                direction: inv.type === 'SALES' ? 'IN' : 'OUT',
                amount: finalBank,
                description: `${inv.type === 'SALES' ? 'Sale' : 'Purchase'} Invoice ${inv.invoiceNumber}`,
                customerId: inv.customerId,
                supplierId: inv.supplierId,
                invoiceId: inv.id,
              }
            });
          }

          if (finalMM > 0) {
            const mmChange = inv.type === 'SALES' ? finalMM : -finalMM;
            const mmBalRes: any = await tx.$queryRaw`
              SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
              FROM "CashLedger"
              WHERE "paymentType" = 'MOBILE_MONEY'
                AND date < ${invoiceDate}::TIMESTAMP
            `;
            const mmBal = mmBalRes[0]?.balance_before ? Number(mmBalRes[0].balance_before) : 0;

            await tx.cashLedger.create({
              data: {
                date: invoiceDate,
                paymentType: 'MOBILE_MONEY',
                sourceType: inv.type === 'SALES' ? 'SALE' : 'PURCHASE',
                amountChange: mmChange,
                runningBalance: mmBal + mmChange,
                invoiceId: inv.id,
              }
            });

            await tx.$queryRaw`
              UPDATE "CashLedger"
              SET "runningBalance" = "runningBalance" + ${mmChange}
              WHERE "paymentType" = 'MOBILE_MONEY'
                AND date > ${invoiceDate}::TIMESTAMP
            `;

            await tx.payment.create({
              data: {
                date: invoiceDate,
                paymentType: 'MOBILE_MONEY',
                direction: inv.type === 'SALES' ? 'IN' : 'OUT',
                amount: finalMM,
                description: `${inv.type === 'SALES' ? 'Sale' : 'Purchase'} Invoice ${inv.invoiceNumber}`,
                customerId: inv.customerId,
                supplierId: inv.supplierId,
                invoiceId: inv.id,
              }
            });
          }

          // 3. Mark invoice as Submitted
          await tx.invoice.update({
            where: { id: inv.id },
            data: { status: 'Submitted' }
          });

          // Synchronize Shipping Charge and Labor Cost as Expenses
          await syncInvoiceExpenses(tx, { ...inv, status: 'Submitted' });
        });

        submittedCount++;
      } catch (err: any) {
        errors.push(`Invoice ${inv.invoiceNumber}: ${err.message}`);
      }
    }

    await syncProductQuantitiesWithLedger();

    res.json({
      message: `Successfully submitted ${submittedCount} invoice(s).`,
      submittedCount,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error: any) {
    logger.error('Bulk submit invoices error:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: error.message || 'Failed to submit invoices' });
  }
});

// POST bulk cancel invoices (must be defined BEFORE /:id/cancel)
router.post('/bulk-cancel', async (req: Request, res: Response) => {
  try {
    await ensureInvoiceColumns();
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'No invoice IDs provided' });
    }

    let cancelledCount = 0;
    const errors: string[] = [];

    for (const id of ids) {
      try {
        const existingInvoice = await prisma.invoice.findUnique({
          where: { id },
          include: { items: true },
        });

        if (!existingInvoice) {
          errors.push(`Invoice ${id} not found.`);
          continue;
        }

        if (existingInvoice.status === 'Cancelled') {
          continue; // already cancelled, skip
        }

        const isDraft = !existingInvoice.status || String(existingInvoice.status).trim().toLowerCase() === 'draft';

        if (existingInvoice.type === 'SALES') {
          await prisma.$transaction(async (tx) => {
            if (!isDraft) {
              const cancelDate = new Date();
              for (const item of existingInvoice.items) {
                if (!item.productId) continue;
                const qty = roundQty(item.quantity);
                const revertQty = qty;

                const currentBalanceResult: any = await tx.$queryRaw`
                  SELECT COALESCE(SUM("quantityChange"), 0) AS balance_before
                  FROM "StockLedger"
                  WHERE "productId" = ${item.productId}
                    AND date < ${cancelDate}::TIMESTAMP
                `;
                const balanceBefore = currentBalanceResult[0]?.balance_before ? Number(currentBalanceResult[0].balance_before) : 0;

                await tx.stockLedger.create({
                  data: {
                    productId: item.productId,
                    date: cancelDate,
                    type: 'SALES_CANCEL',
                    quantityChange: revertQty,
                    runningBalance: balanceBefore + revertQty,
                    invoiceId: id,
                  }
                });

                await tx.$queryRaw`
                  UPDATE "StockLedger"
                  SET "runningBalance" = "runningBalance" + ${revertQty}
                  WHERE "productId" = ${item.productId}
                    AND date > ${cancelDate}::TIMESTAMP
                `;

                await tx.$executeRaw`
                  UPDATE "Product"
                  SET quantity = COALESCE((
                    SELECT SUM(sl."quantityChange")
                    FROM "StockLedger" sl
                    WHERE sl."productId" = ${item.productId}
                  ), 0)
                  WHERE id = ${item.productId}
                `;
              }

              const oldCashLedgers = await tx.cashLedger.findMany({ where: { invoiceId: id } });
              for (const cl of oldCashLedgers) {
                const revertCash = -Number(cl.amountChange);
                await tx.$queryRaw`
                  UPDATE "CashLedger"
                  SET "runningBalance" = "runningBalance" + ${revertCash}
                  WHERE "paymentType" = ${cl.paymentType}::"PaymentType"
                    AND date > ${cl.date}::TIMESTAMP
                `;
              }
              await tx.cashLedger.deleteMany({ where: { invoiceId: id } });
              await tx.payment.deleteMany({ where: { invoiceId: id } });
            }

            await tx.invoice.update({
              where: { id },
              data: { status: 'Cancelled' },
            });
            await syncInvoiceExpenses(tx, { ...existingInvoice, status: 'Cancelled' });
          });
          cancelledCount++;
        } else if (existingInvoice.type === 'PURCHASE') {
          const purchaseItemIds = existingInvoice.items.map((i: any) => i.id);

          const directSalesItems = await prisma.invoiceItem.findMany({
            where: {
              invoice: {
                type: 'SALES',
                status: { not: 'Cancelled' },
              },
              OR: [
                { purchaseItemId: { in: purchaseItemIds } },
                { purchaseInvoiceNo: existingInvoice.invoiceNumber },
              ],
            },
            include: { invoice: { select: { invoiceNumber: true } } }
          });

          if (directSalesItems.length > 0) {
            errors.push(`Invoice ${existingInvoice.invoiceNumber}: Items have already been used in sales invoices.`);
            continue;
          }

          if (!isDraft) {
            let hasStockIssue = false;
            for (const item of existingInvoice.items) {
              if (!item.productId) continue;
              const currentProd = await prisma.product.findUnique({ where: { id: item.productId } });
              const purchaseQty = roundQty(item.quantity);
              if (currentProd && currentProd.quantity < purchaseQty) {
                errors.push(`Invoice ${existingInvoice.invoiceNumber}: Stock for "${currentProd.name}" is already reduced below purchased quantity.`);
                hasStockIssue = true;
                break;
              }
            }
            if (hasStockIssue) continue;
          }

          await prisma.$transaction(async (tx) => {
            if (!isDraft) {
              const cancelDate = new Date();
              for (const item of existingInvoice.items) {
                if (!item.productId) continue;
                const qty = roundQty(item.quantity);
                const revertQty = -qty;

                const currentBalanceResult: any = await tx.$queryRaw`
                  SELECT COALESCE(SUM("quantityChange"), 0) AS balance_before
                  FROM "StockLedger"
                  WHERE "productId" = ${item.productId}
                    AND date < ${cancelDate}::TIMESTAMP
                `;
                const balanceBefore = currentBalanceResult[0]?.balance_before ? Number(currentBalanceResult[0].balance_before) : 0;

                await tx.stockLedger.create({
                  data: {
                    productId: item.productId,
                    date: cancelDate,
                    type: 'PURCHASE_CANCEL',
                    quantityChange: revertQty,
                    runningBalance: balanceBefore + revertQty,
                    invoiceId: id,
                  }
                });

                await tx.$queryRaw`
                  UPDATE "StockLedger"
                  SET "runningBalance" = "runningBalance" + ${revertQty}
                  WHERE "productId" = ${item.productId}
                    AND date > ${cancelDate}::TIMESTAMP
                `;

                await tx.$executeRaw`
                  UPDATE "Product"
                  SET quantity = COALESCE((
                    SELECT SUM(sl."quantityChange")
                    FROM "StockLedger" sl
                    WHERE sl."productId" = ${item.productId}
                  ), 0)
                  WHERE id = ${item.productId}
                `;
              }

              const oldCashLedgers = await tx.cashLedger.findMany({ where: { invoiceId: id } });
              for (const cl of oldCashLedgers) {
                const revertCash = -Number(cl.amountChange);
                await tx.$queryRaw`
                  UPDATE "CashLedger"
                  SET "runningBalance" = "runningBalance" + ${revertCash}
                  WHERE "paymentType" = ${cl.paymentType}::"PaymentType"
                    AND date > ${cl.date}::TIMESTAMP
                `;
              }
              await tx.cashLedger.deleteMany({ where: { invoiceId: id } });
              await tx.payment.deleteMany({ where: { invoiceId: id } });
            }

            await tx.invoice.update({
              where: { id },
              data: { status: 'Cancelled' },
            });
            await syncInvoiceExpenses(tx, { ...existingInvoice, status: 'Cancelled' });
          });
          cancelledCount++;
        }
      } catch (err: any) {
        errors.push(`Invoice ${id}: ${err.message}`);
      }
    }

    await syncProductQuantitiesWithLedger();

    res.json({
      message: `Successfully cancelled ${cancelledCount} invoice(s).`,
      cancelledCount,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error: any) {
    logger.error('Bulk cancel invoices error:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: error.message || 'Failed to bulk cancel invoices' });
  }
});

// POST bulk import invoices (JSON array)
router.post('/bulk-import', async (req: Request, res: Response) => {
  try {
    const rawItems = Array.isArray(req.body) ? req.body : (req.body.items || []);
    const defaultType: InvoiceType = (req.body.type === 'SALES' ? 'SALES' : 'PURCHASE');
    const result = await processBulkInvoiceRows(rawItems, defaultType);
    res.json({
      message: `Successfully processed ${result.successCount} item(s) across ${result.createdCount} invoice(s).`,
      ...result
    });
  } catch (error: any) {
    logger.error('Bulk import invoices error:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: error.message || 'Failed to process bulk import' });
  }
});

// POST bulk upload invoices (Excel/CSV File)
router.post('/bulk-upload', upload.single('file'), async (req: Request, res: Response) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // Save uploaded Excel file to disk for audit & permanent record
    const uploadDir = path.join(process.cwd(), 'uploads', 'bulk_imports', 'invoices');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    const safeName = req.file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    const savedFileName = `${Date.now()}_${safeName}`;
    const savedFilePath = path.join(uploadDir, savedFileName);
    await fs.promises.writeFile(savedFilePath, req.file.buffer);
    const fileUrl = `/uploads/bulk_imports/invoices/${savedFileName}`;

    logger.info('Bulk upload invoices Excel file saved successfully', { originalName: req.file.originalname, fileUrl, size: req.file.size });

    const fileMeta = {
      name: req.file.originalname,
      url: fileUrl,
      size: req.file.size,
      uploadedAt: new Date().toISOString()
    };

    const defaultType: InvoiceType = (req.body.type === 'SALES' ? 'SALES' : 'PURCHASE');
    const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const rawRows = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName]);

    const result = await processBulkInvoiceRows(rawRows, defaultType, fileMeta);
    res.json({
      message: `Successfully processed ${result.successCount} item(s) across ${result.createdCount} invoice(s).`,
      fileUrl,
      fileName: savedFileName,
      ...result
    });
  } catch (error: any) {
    logger.error('Bulk upload invoices error:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: error.message || 'Failed to process bulk upload' });
  }
});

// POST cancel invoice by id
router.post('/:id/cancel', async (req: Request, res: Response) => {
  try {
    await ensureInvoiceColumns();
    const { id } = req.params;
    const existingInvoice = await prisma.invoice.findUnique({
      where: { id },
      include: { items: true },
    });

    if (!existingInvoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    if (existingInvoice.status === 'Cancelled') {
      return res.status(400).json({ error: 'Invoice is already cancelled' });
    }

    const isDraft = !existingInvoice.status || String(existingInvoice.status).trim().toLowerCase() === 'draft';

    // 1. SALES INVOICE CANCELLATION:
    if (existingInvoice.type === 'SALES') {
      const updated = await prisma.$transaction(async (tx) => {
        if (!isDraft) {
          const cancelDate = new Date();

          // Settle stock and maintain complete StockLedger audit trail
          for (const item of existingInvoice.items) {
            if (!item.productId) continue;
            const qty = roundQty(item.quantity);
            const revertQty = qty; // Sales deducted stock (-qty), so cancel adds it back (+qty)

            // Determine running balance before cancellation entry
            const currentBalanceResult: any = await tx.$queryRaw`
              SELECT COALESCE(SUM("quantityChange"), 0) AS balance_before
              FROM "StockLedger"
              WHERE "productId" = ${item.productId}
                AND date < ${cancelDate}::TIMESTAMP
            `;
            const balanceBefore = currentBalanceResult[0]?.balance_before ? Number(currentBalanceResult[0].balance_before) : 0;
            const newRunningBalance = balanceBefore + revertQty;

            // Record cancellation entry in StockLedger to plus the stock and maintain audit history
            await tx.stockLedger.create({
              data: {
                productId: item.productId,
                date: cancelDate,
                type: 'SALES_CANCEL',
                quantityChange: revertQty,
                runningBalance: newRunningBalance,
                invoiceId: id,
              }
            });

            // Forward update running balances for any later backdated entries
            await tx.$queryRaw`
              UPDATE "StockLedger"
              SET "runningBalance" = "runningBalance" + ${revertQty}
              WHERE "productId" = ${item.productId}
                AND date > ${cancelDate}::TIMESTAMP
            `;

            // Keep Product.quantity 100% synchronized with the StockLedger audit trail
            await tx.$executeRaw`
              UPDATE "Product"
              SET quantity = COALESCE((
                SELECT SUM(sl."quantityChange")
                FROM "StockLedger" sl
                WHERE sl."productId" = ${item.productId}
              ), 0)
              WHERE id = ${item.productId}
            `;
          }

          // Revert CashLedger
          const oldCashLedgers = await tx.cashLedger.findMany({ where: { invoiceId: id } });
          for (const cl of oldCashLedgers) {
            const revertCash = -Number(cl.amountChange);
            await tx.$queryRaw`
              UPDATE "CashLedger"
              SET "runningBalance" = "runningBalance" + ${revertCash}
              WHERE "paymentType" = ${cl.paymentType}::"PaymentType"
                AND date > ${cl.date}::TIMESTAMP
            `;
          }

          await tx.cashLedger.deleteMany({ where: { invoiceId: id } });
          await tx.payment.deleteMany({ where: { invoiceId: id } });
        }

        const updated = await tx.invoice.update({
          where: { id },
          data: { status: 'Cancelled' },
        });
        await syncInvoiceExpenses(tx, { ...existingInvoice, status: 'Cancelled' });
        return updated;
      });

      return res.json({
        message: 'Sales invoice cancelled successfully. Stock has been safely restored. You can now amend or create a new invoice.',
        invoice: updated,
      });
    }

    // 2. PURCHASE INVOICE CANCELLATION RULE:
    // Purchase invoice only cancel if this item not use in sales invoice
    if (existingInvoice.type === 'PURCHASE') {
      const purchaseItemIds = existingInvoice.items.map((i: any) => i.id);

      // Check if any item from this purchase invoice has been used in sales invoices
      const directSalesItems = await prisma.invoiceItem.findMany({
        where: {
          invoice: {
            type: 'SALES',
            status: { not: 'Cancelled' },
          },
          OR: [
            { purchaseItemId: { in: purchaseItemIds } },
            { purchaseInvoiceNo: existingInvoice.invoiceNumber },
          ],
        },
        include: {
          invoice: { select: { invoiceNumber: true } },
          product: { select: { name: true } },
        },
      });

      // Check poAllocations in active sales invoices
      const salesWithAllocations = await prisma.invoiceItem.findMany({
        where: {
          invoice: {
            type: 'SALES',
            status: { not: 'Cancelled' },
          },
          poAllocations: { not: Prisma.JsonNull },
        },
        include: {
          invoice: { select: { invoiceNumber: true } },
          product: { select: { name: true } },
        },
      });

      const usedSalesInvoices = new Set<string>();
      const usedProducts = new Set<string>();

      for (const item of directSalesItems) {
        usedSalesInvoices.add(item.invoice.invoiceNumber);
        if (item.product?.name) usedProducts.add(item.product.name);
      }

      for (const item of salesWithAllocations) {
        if (Array.isArray(item.poAllocations)) {
          for (const alloc of item.poAllocations as any[]) {
            if (
              purchaseItemIds.includes(alloc.purchaseItemId) ||
              alloc.poNumber === existingInvoice.invoiceNumber
            ) {
              usedSalesInvoices.add(item.invoice.invoiceNumber);
              if (item.product?.name) usedProducts.add(item.product.name);
            }
          }
        }
      }

      // Check Repack entries
      const repacks = await prisma.repackEntry.findMany({
        where: {
          purchaseItemId: { in: purchaseItemIds },
        },
      });

      if (usedSalesInvoices.size > 0) {
        const invList = Array.from(usedSalesInvoices).join(', ');
        const prodList = Array.from(usedProducts).join(', ');
        return res.status(400).json({
          error: `Cannot cancel Purchase Invoice: Item(s) (${prodList || 'items'}) from this purchase invoice have already been used in Sales Invoice (${invList}). You cannot cancel a purchase invoice whose stock has already been sold.`
        });
      }

      if (repacks.length > 0) {
        return res.status(400).json({
          error: 'Cannot cancel Purchase Invoice: Items from this purchase invoice have already been consumed in Repack operations.'
        });
      }

      // Check if reversing stock would cause product quantity to become negative
      if (!isDraft) {
        for (const item of existingInvoice.items) {
          if (!item.productId) continue;
          const currentProd = await prisma.product.findUnique({ where: { id: item.productId } });
          const purchaseQty = roundQty(item.quantity);
          if (currentProd && currentProd.quantity < purchaseQty) {
            return res.status(400).json({
              error: `Cannot cancel Purchase Invoice: Stock for "${currentProd.name}" is already reduced to ${currentProd.quantity} (purchased: ${purchaseQty}). Items have already been consumed.`
            });
          }
        }
      }

      // Execute cancellation in transaction
      const updated = await prisma.$transaction(async (tx) => {
        if (!isDraft) {
          const cancelDate = new Date();

          // Settle stock and maintain complete StockLedger audit trail
          for (const item of existingInvoice.items) {
            if (!item.productId) continue;
            const qty = roundQty(item.quantity);
            const revertQty = -qty; // Purchase added stock (+qty), so cancel subtracts it (-qty)

            // Determine running balance before cancellation entry
            const currentBalanceResult: any = await tx.$queryRaw`
              SELECT COALESCE(SUM("quantityChange"), 0) AS balance_before
              FROM "StockLedger"
              WHERE "productId" = ${item.productId}
                AND date < ${cancelDate}::TIMESTAMP
            `;
            const balanceBefore = currentBalanceResult[0]?.balance_before ? Number(currentBalanceResult[0].balance_before) : 0;
            const newRunningBalance = balanceBefore + revertQty;

            // Record cancellation entry in StockLedger to deduct stock and maintain audit history
            await tx.stockLedger.create({
              data: {
                productId: item.productId,
                date: cancelDate,
                type: 'PURCHASE_CANCEL',
                quantityChange: revertQty,
                runningBalance: newRunningBalance,
                invoiceId: id,
              }
            });

            // Forward update running balances for any later backdated entries
            await tx.$queryRaw`
              UPDATE "StockLedger"
              SET "runningBalance" = "runningBalance" + ${revertQty}
              WHERE "productId" = ${item.productId}
                AND date > ${cancelDate}::TIMESTAMP
            `;

            // Keep Product.quantity 100% synchronized with the StockLedger audit trail
            await tx.$executeRaw`
              UPDATE "Product"
              SET quantity = COALESCE((
                SELECT SUM(sl."quantityChange")
                FROM "StockLedger" sl
                WHERE sl."productId" = ${item.productId}
              ), 0)
              WHERE id = ${item.productId}
            `;
          }

          // Revert CashLedger
          const oldCashLedgers = await tx.cashLedger.findMany({ where: { invoiceId: id } });
          for (const cl of oldCashLedgers) {
            const revertCash = -Number(cl.amountChange);
            await tx.$queryRaw`
              UPDATE "CashLedger"
              SET "runningBalance" = "runningBalance" + ${revertCash}
              WHERE "paymentType" = ${cl.paymentType}::"PaymentType"
                AND date > ${cl.date}::TIMESTAMP
            `;
          }

          // Delete cashLedgers for this purchase invoice
          await tx.cashLedger.deleteMany({ where: { invoiceId: id } });
          await tx.payment.deleteMany({ where: { invoiceId: id } });
        }

        const updated = await tx.invoice.update({
          where: { id },
          data: { status: 'Cancelled' },
        });
        await syncInvoiceExpenses(tx, { ...existingInvoice, status: 'Cancelled' });
        return updated;
      });

      return res.json({
        message: 'Purchase invoice cancelled successfully. Stock has been safely reverted. You can now create a new invoice.',
        invoice: updated,
      });
    }

    return res.status(400).json({ error: 'Unsupported invoice type' });
  } catch (error: any) {
    logger.error('Error cancelling invoice:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: error.message || 'Failed to cancel invoice' });
  }
});

// DELETE invoice by id
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existingInvoice = await prisma.invoice.findUnique({
      where: { id },
      include: { items: true },
    });

    if (!existingInvoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    const wasDraft = !existingInvoice.status || String(existingInvoice.status).trim().toLowerCase() === 'draft';

    await prisma.$transaction(async (tx) => {
      // Revert stock and cash ledger only if it was NOT a draft
      if (!wasDraft) {
        for (const item of existingInvoice.items) {
          if (!item.productId) continue;
          const qty = roundQty(item.quantity);
          const revertQty = existingInvoice.type === 'PURCHASE' ? -qty : qty;

          await tx.product.update({
            where: { id: item.productId },
            data: { quantity: { increment: revertQty } }
          });

          await tx.$queryRaw`
            UPDATE "StockLedger"
            SET "runningBalance" = "runningBalance" + ${revertQty}
            WHERE "productId" = ${item.productId}
              AND date > ${existingInvoice.date}::TIMESTAMP
          `;
        }

        const oldCashLedgers = await tx.cashLedger.findMany({ where: { invoiceId: id } });
        for (const cl of oldCashLedgers) {
          const revertCash = -Number(cl.amountChange);
          await tx.$queryRaw`
            UPDATE "CashLedger"
            SET "runningBalance" = "runningBalance" + ${revertCash}
            WHERE "paymentType" = ${cl.paymentType}::"PaymentType"
              AND date > ${cl.date}::TIMESTAMP
          `;
        }
      }

      await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
      await tx.stockLedger.deleteMany({ where: { invoiceId: id } });
      await tx.cashLedger.deleteMany({ where: { invoiceId: id } });
      await tx.invoice.delete({ where: { id } });
    });
    res.json({ message: 'Invoice deleted successfully' });
  } catch (error: any) {
    logger.error('Failed to delete invoice:', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: error.message || 'Failed to delete invoice' });
  }
});

export default router;
