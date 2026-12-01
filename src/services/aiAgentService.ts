import fs from 'fs';
import path from 'path';
import { PrismaClient, Prisma } from '@prisma/client';

const prisma = new PrismaClient();

const AI_CONFIG_PATH = path.resolve(__dirname, '../../ai-config.json');

export interface AiConfig {
  provider: 'gemini' | 'groq' | 'openrouter';
  apiKey?: string;
  model: string;
}

export const FREE_GEMINI_MODELS = [
  {
    id: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash (Recommended Free)',
    description: 'Best balance of speed, tool-calling accuracy & data analysis',
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite (High Quota Free)',
    description: 'Fastest lightweight model with generous free-tier limits',
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash-Lite (Free Fallback)',
    description: 'Reliable free lightweight fallback model',
  },
];

const DEFAULT_MODEL = 'gemini-3.8-flash';

function readStoredConfig(): Partial<AiConfig> {
  try {
    if (fs.existsSync(AI_CONFIG_PATH)) {
      const raw = fs.readFileSync(AI_CONFIG_PATH, 'utf-8');
      return JSON.parse(raw);
    }
  } catch (err) {
    console.error('Failed to read ai-config.json:', err);
  }
  return {};
}

export function getAiConfig(): AiConfig {
  const stored = readStoredConfig();
  const envKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_API_KEY || '';
  const apiKey = (stored.apiKey && stored.apiKey.trim()) || envKey.trim() || '';
  const model = (stored.model && stored.model.trim()) || process.env.GEMINI_MODEL || DEFAULT_MODEL;
  const provider = stored.provider || 'gemini';

  return { provider, apiKey, model };
}

export function saveAiConfig(update: Partial<AiConfig>): AiConfig {
  const current = readStoredConfig();
  const next: Partial<AiConfig> = {
    provider: update.provider || current.provider || 'gemini',
    model: update.model !== undefined ? update.model.trim() : (current.model || DEFAULT_MODEL),
    apiKey: update.apiKey !== undefined ? update.apiKey.trim() : current.apiKey,
  };
  fs.writeFileSync(AI_CONFIG_PATH, JSON.stringify(next, null, 2), 'utf-8');
  return getAiConfig();
}

export function maskApiKey(key?: string): string {
  if (!key || key.length < 8) return key ? '****' : '';
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

// ==================== ERP DATA HELPERS FOR AI TOOLS ====================

const toDateStr = (d: Date | string) => {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) {
    return d.substring(0, 10);
  }
  const dt = new Date(d);
  const year = dt.getFullYear();
  const month = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

async function getCompanyFilter(companyNameOrId?: string) {
  if (!companyNameOrId || companyNameOrId.toUpperCase() === 'ALL') return undefined;
  const byId = await prisma.company.findUnique({ where: { id: companyNameOrId } }).catch(() => null);
  if (byId) return byId.id;
  const byMatch = await prisma.company.findFirst({
    where: {
      OR: [
        { name: { contains: companyNameOrId, mode: 'insensitive' } },
        { code: { equals: companyNameOrId, mode: 'insensitive' } },
      ],
    },
  });
  return byMatch?.id;
}

async function computePeriodAnalytics(startDateStr: string, endDateStr: string, companyId?: string) {
  const start = new Date(`${startDateStr}T00:00:00.000Z`);
  const end = new Date(`${endDateStr}T23:59:59.999Z`);

  const invoiceWhere: any = {
    status: { notIn: ['Cancelled', 'Draft'] },
    date: { gte: start, lte: end },
  };
  if (companyId) invoiceWhere.companyId = companyId;

  const expenseWhere: any = {
    date: { gte: start, lte: end },
  };
  if (companyId) expenseWhere.companyId = companyId;

  const paymentWhere: any = {
    date: { gte: start, lte: end },
    OR: [
      { invoiceId: null },
      { invoice: { status: { notIn: ['Cancelled', 'Draft'] } } },
    ],
  };
  if (companyId) {
    paymentWhere.AND = [
      {
        OR: [
          { invoice: { companyId } },
          { companyId },
          { companyId: null, invoiceId: null },
        ],
      },
    ];
  }

  const [invoices, expenses, payments] = await Promise.all([
    prisma.invoice.findMany({
      where: invoiceWhere,
      include: {
        customer: { select: { id: true, name: true } },
        supplier: { select: { id: true, name: true } },
        items: {
          include: {
            product: { select: { id: true, name: true, sku: true, cost_price: true } },
          },
        },
      },
      orderBy: { date: 'asc' },
    }),
    prisma.expense.findMany({
      where: expenseWhere,
      orderBy: { date: 'asc' },
    }),
    prisma.payment.findMany({
      where: paymentWhere,
      include: {
        customer: { select: { id: true, name: true } },
        supplier: { select: { id: true, name: true } },
      },
      orderBy: { date: 'asc' },
    }),
  ]);

  let totalSales = 0;
  let cashSales = 0;
  let bankSales = 0;
  let mobileMoneySales = 0;
  let creditSales = 0;
  let salesInvoiceCount = 0;
  let estimatedCogs = 0;

  let totalPurchases = 0;
  let cashPurchases = 0;
  let bankPurchases = 0;
  let mobileMoneyPurchases = 0;
  let creditPurchases = 0;
  let purchaseInvoiceCount = 0;

  const productSalesMap = new Map<string, { name: string; sku: string; qty: number; revenue: number; profit: number }>();
  const customerSalesMap = new Map<string, { name: string; invoices: number; total: number }>();

  for (const inv of invoices) {
    const total = Number(inv.totalAmount || 0);
    const cash = Number(inv.cashAmount || 0);
    const bank = Number(inv.bankAmount || 0);
    const momo = Number(inv.mobileMoneyAmount || 0);
    const credit = Number(inv.creditAmount || 0);
    const pType = inv.paymentType;

    if (inv.type === 'SALES') {
      salesInvoiceCount++;
      totalSales += total;
      if (pType === 'CASH') cashSales += cash > 0 ? cash : total;
      else if (pType === 'BANK') bankSales += bank > 0 ? bank : total;
      else if (pType === 'MOBILE_MONEY') mobileMoneySales += momo > 0 ? momo : total;
      else if (pType === 'CREDIT') creditSales += credit > 0 ? credit : total;
      else if (pType === 'PARTIAL') {
        cashSales += cash;
        bankSales += bank;
        mobileMoneySales += momo;
        creditSales += credit;
      }

      const custName = inv.customer?.name || 'Walk-in Customer';
      const cEntry = customerSalesMap.get(custName) || { name: custName, invoices: 0, total: 0 };
      cEntry.invoices += 1;
      cEntry.total += total;
      customerSalesMap.set(custName, cEntry);

      for (const it of inv.items) {
        const qty = Number(it.quantity || 0);
        const rev = Number(it.totalPrice || qty * Number(it.unitPrice || 0));
        let itemCost = 0;
        if (Array.isArray(it.poAllocations) && (it.poAllocations as any[]).length > 0) {
          for (const alloc of it.poAllocations as any[]) {
            itemCost += Number(alloc.quantity || 0) * Number(alloc.unitCost || 0);
          }
        } else {
          const unitCost = Number(it.costPrice || it.product?.cost_price || 0);
          itemCost = qty * unitCost;
        }
        estimatedCogs += itemCost;

        const key = it.product?.sku || it.productId;
        const pEntry = productSalesMap.get(key) || {
          name: it.product?.name || 'Unknown Item',
          sku: it.product?.sku || '',
          qty: 0,
          revenue: 0,
          profit: 0,
        };
        pEntry.qty += qty;
        pEntry.revenue += rev;
        pEntry.profit += rev - itemCost;
        productSalesMap.set(key, pEntry);
      }
    } else if (inv.type === 'PURCHASE') {
      purchaseInvoiceCount++;
      totalPurchases += total;
      if (pType === 'CASH') cashPurchases += cash > 0 ? cash : total;
      else if (pType === 'BANK') bankPurchases += bank > 0 ? bank : total;
      else if (pType === 'MOBILE_MONEY') mobileMoneyPurchases += momo > 0 ? momo : total;
      else if (pType === 'CREDIT') creditPurchases += credit > 0 ? credit : total;
      else if (pType === 'PARTIAL') {
        cashPurchases += cash;
        bankPurchases += bank;
        mobileMoneyPurchases += momo;
        creditPurchases += credit;
      }
    }
  }

  let totalExpenses = 0;
  let cashExpenses = 0;
  let bankExpenses = 0;
  let mobileMoneyExpenses = 0;
  const expenseByCategory = new Map<string, number>();

  for (const exp of expenses) {
    const desc = exp.description || '';
    const notes = exp.notes || '';
    if (desc.includes('[CANCELLED]') || notes.includes('[CANCELLED]')) continue;
    const amt = Number(exp.amount || 0);
    totalExpenses += amt;
    if (exp.paymentType === 'BANK') bankExpenses += amt;
    else if (exp.paymentType === 'MOBILE_MONEY') mobileMoneyExpenses += amt;
    else cashExpenses += amt;

    const cleanCat = desc.trim().toUpperCase() || 'OTHER';
    expenseByCategory.set(cleanCat, (expenseByCategory.get(cleanCat) || 0) + amt);
  }

  let customerCollections = 0;
  let supplierPayouts = 0;
  let bankDeposits = 0;
  let bankWithdrawals = 0;

  for (const pay of payments) {
    const rawDesc = (pay.description || '').trim();
    if (rawDesc.includes('[CANCELLED]')) continue;
    const desc = rawDesc.toLowerCase();
    const amt = Number(pay.amount || 0);
    const pType = pay.paymentType;
    const dir = pay.direction;

    const isCustomer = Boolean(pay.customerId) || desc.includes('[customer_receipt]') || desc.includes('customer');
    const isSupplier = Boolean(pay.supplierId) || desc.includes('[supplier_payout]') || desc.includes('supplier');
    const isDeposit = desc.includes('[bank_deposit]') || desc.includes('deposit store cash') || desc.includes('vadharo') ||
      (pType === 'CASH' && dir === 'OUT' && !isSupplier && !isCustomer && !desc.includes('expense'));
    const isWithdraw = desc.includes('[bank_withdrawal]') || desc.includes('withdraw');

    if (dir === 'IN' && isCustomer) customerCollections += amt;
    else if (dir === 'OUT' && isSupplier) supplierPayouts += amt;
    else if (isDeposit) bankDeposits += amt;
    else if (isWithdraw) bankWithdrawals += amt;
  }

  const grossProfit = totalSales - estimatedCogs;
  const netOperatingProfit = grossProfit - totalExpenses;

  const topProducts = Array.from(productSalesMap.values())
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 8);

  const topCustomers = Array.from(customerSalesMap.values())
    .sort((a, b) => b.total - a.total)
    .slice(0, 8);

  const topExpenseCategories = Array.from(expenseByCategory.entries())
    .map(([category, amount]) => ({ category, amount }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 10);

  return {
    period: { startDate: startDateStr, endDate: endDateStr },
    sales: {
      invoiceCount: salesInvoiceCount,
      totalSales,
      cashSales,
      bankSales,
      mobileMoneySales,
      creditSales,
      estimatedCogs,
      grossProfit,
      grossMarginPercent: totalSales > 0 ? Number(((grossProfit / totalSales) * 100).toFixed(2)) : 0,
    },
    purchases: {
      invoiceCount: purchaseInvoiceCount,
      totalPurchases,
      cashPurchases,
      bankPurchases,
      mobileMoneyPurchases,
      creditPurchases,
    },
    expenses: {
      totalExpenses,
      cashExpenses,
      bankExpenses,
      mobileMoneyExpenses,
      byCategory: topExpenseCategories,
    },
    cashMovements: {
      customerCollections,
      supplierPayouts,
      bankDeposits,
      bankWithdrawals,
    },
    netOperatingProfit,
    topProducts,
    topCustomers,
  };
}

// ==================== GEMINI FUNCTION DECLARATIONS ====================

const TOOL_DECLARATIONS = [
  {
    name: 'get_invoice_overview',
    description: 'Fast lookup for invoice counts (Submitted, Draft, Cancelled, Total) and recent invoices for SALES or PURCHASE, optionally filtered by date range or invoice number.',
    parameters: {
      type: 'OBJECT',
      properties: {
        type: {
          type: 'STRING',
          description: 'SALES, PURCHASE, or ALL (defaults to ALL).',
        },
        startDate: {
          type: 'STRING',
          description: 'Optional start date YYYY-MM-DD.',
        },
        endDate: {
          type: 'STRING',
          description: 'Optional end date YYYY-MM-DD.',
        },
        companyNameOrId: {
          type: 'STRING',
          description: 'Optional company name, code, or ID.',
        },
      },
    },
  },
  {
    name: 'get_daily_summary',
    description: 'Get complete sales, purchases, expenses, cash movements, gross profit, and top items for a single specific date (YYYY-MM-DD). Use today if user asks for today.',
    parameters: {
      type: 'OBJECT',
      properties: {
        date: {
          type: 'STRING',
          description: 'Date in YYYY-MM-DD format (e.g. 2026-12-01).',
        },
        companyNameOrId: {
          type: 'STRING',
          description: 'Optional company name, code, or ID to filter by.',
        },
      },
      required: ['date'],
    },
  },
  {
    name: 'get_period_summary',
    description: 'Get monthly or custom date-range financial & business summary report including total sales, purchases, expenses breakdown, gross profit, net profit, top products, and top customers.',
    parameters: {
      type: 'OBJECT',
      properties: {
        startDate: {
          type: 'STRING',
          description: 'Start date in YYYY-MM-DD format.',
        },
        endDate: {
          type: 'STRING',
          description: 'End date in YYYY-MM-DD format.',
        },
        companyNameOrId: {
          type: 'STRING',
          description: 'Optional company name, code, or ID to filter by.',
        },
      },
      required: ['startDate', 'endDate'],
    },
  },
  {
    name: 'get_stock_summary',
    description: 'Get live inventory stock balance, total stock valuation, low stock alerts, or search specific products in stock.',
    parameters: {
      type: 'OBJECT',
      properties: {
        search: {
          type: 'STRING',
          description: 'Optional product name or SKU search term.',
        },
        lowStockOnly: {
          type: 'BOOLEAN',
          description: 'If true, returns items where quantity <= min_stock or out of stock.',
        },
      },
    },
  },
  {
    name: 'search_parties',
    description: 'Search customers and/or suppliers by name or phone number to find their IDs before creating invoices or payments.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Name or partial name of customer or supplier.',
        },
        type: {
          type: 'STRING',
          description: 'Filter type: customer, supplier, or both.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_products',
    description: 'Search products in inventory by name or SKU to check prices, unit, and available stock quantity.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Product name or SKU.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_companies',
    description: 'List all active operating companies in the ERP.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
  {
    name: 'prepare_sales_invoice',
    description: 'Prepare and validate a Draft Sales Invoice proposal for user confirmation. Always call search_parties and search_products first if IDs are unknown.',
    parameters: {
      type: 'OBJECT',
      properties: {
        customerNameOrId: {
          type: 'STRING',
          description: 'Customer ID or exact name.',
        },
        items: {
          type: 'ARRAY',
          description: 'Line items to sell.',
          items: {
            type: 'OBJECT',
            properties: {
              productNameOrSku: { type: 'STRING', description: 'Product ID, SKU, or name' },
              quantity: { type: 'NUMBER', description: 'Quantity to sell' },
              unitPrice: { type: 'NUMBER', description: 'Optional override selling price per unit; uses product default if omitted' },
            },
            required: ['productNameOrSku', 'quantity'],
          },
        },
        paymentType: {
          type: 'STRING',
          description: 'One of CASH, BANK, MOBILE_MONEY, CREDIT. Defaults to CASH.',
        },
        date: {
          type: 'STRING',
          description: 'Invoice date in YYYY-MM-DD format. Defaults to today.',
        },
        shippingCharge: { type: 'NUMBER', description: 'Optional shipping charge.' },
        laborCost: { type: 'NUMBER', description: 'Optional labor cost.' },
        notes: { type: 'STRING', description: 'Optional notes.' },
        companyNameOrId: { type: 'STRING', description: 'Optional company name or ID.' },
      },
      required: ['customerNameOrId', 'items'],
    },
  },
  {
    name: 'prepare_purchase_invoice',
    description: 'Prepare and validate a Draft Purchase Invoice proposal for user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        supplierNameOrId: {
          type: 'STRING',
          description: 'Supplier ID or exact name.',
        },
        items: {
          type: 'ARRAY',
          description: 'Line items purchased.',
          items: {
            type: 'OBJECT',
            properties: {
              productNameOrSku: { type: 'STRING', description: 'Product ID, SKU, or name' },
              quantity: { type: 'NUMBER', description: 'Quantity purchased' },
              unitPrice: { type: 'NUMBER', description: 'Purchase price per unit; uses product cost_price if omitted' },
            },
            required: ['productNameOrSku', 'quantity'],
          },
        },
        paymentType: {
          type: 'STRING',
          description: 'One of CASH, BANK, MOBILE_MONEY, CREDIT. Defaults to CASH.',
        },
        date: {
          type: 'STRING',
          description: 'Invoice date in YYYY-MM-DD format. Defaults to today.',
        },
        shippingCharge: { type: 'NUMBER', description: 'Optional shipping charge.' },
        laborCost: { type: 'NUMBER', description: 'Optional labor cost.' },
        notes: { type: 'STRING', description: 'Optional notes.' },
        companyNameOrId: { type: 'STRING', description: 'Optional company name or ID.' },
      },
      required: ['supplierNameOrId', 'items'],
    },
  },
  {
    name: 'prepare_expense',
    description: 'Prepare a new Expense entry proposal for user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        description: {
          type: 'STRING',
          description: 'Expense description/category (e.g. FUEL, BODA, TRANSPORT, LUNCH, OFFLOADING).',
        },
        amount: {
          type: 'NUMBER',
          description: 'Expense amount (positive number).',
        },
        paymentType: {
          type: 'STRING',
          description: 'One of CASH, BANK, MOBILE_MONEY. Defaults to CASH.',
        },
        date: {
          type: 'STRING',
          description: 'Date in YYYY-MM-DD format. Defaults to today.',
        },
        notes: {
          type: 'STRING',
          description: 'Optional remarks or notes.',
        },
        companyNameOrId: {
          type: 'STRING',
          description: 'Optional company name or ID.',
        },
      },
      required: ['description', 'amount'],
    },
  },
  {
    name: 'prepare_cash_movement',
    description: 'Prepare a Quick Cash Movement entry (BANK_DEPOSIT, BANK_WITHDRAWAL, CREDIT_COLLECTION, CREDIT_PAYMENT, OPENING_BALANCE) for user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        type: {
          type: 'STRING',
          description: 'One of BANK_DEPOSIT, BANK_WITHDRAWAL, CREDIT_COLLECTION, CREDIT_PAYMENT, OPENING_BALANCE.',
        },
        amount: {
          type: 'NUMBER',
          description: 'Positive transaction amount.',
        },
        paymentType: {
          type: 'STRING',
          description: 'CASH, BANK, or MOBILE_MONEY. Defaults to CASH.',
        },
        date: {
          type: 'STRING',
          description: 'Date in YYYY-MM-DD format. Defaults to today.',
        },
        description: {
          type: 'STRING',
          description: 'Narration or note.',
        },
        customerNameOrId: {
          type: 'STRING',
          description: 'Customer name or ID (for CREDIT_COLLECTION).',
        },
        supplierNameOrId: {
          type: 'STRING',
          description: 'Supplier name or ID (for CREDIT_PAYMENT).',
        },
      },
      required: ['type', 'amount'],
    },
  },
];

// ==================== TOOL EXECUTORS ====================

export interface PendingActionProposal {
  kind: 'CREATE_DRAFT_INVOICE' | 'CREATE_EXPENSE' | 'CREATE_CASH_MOVEMENT';
  title: string;
  subtitle: string;
  badge: string;
  totalAmount?: number;
  warnings?: string[];
  summaryLines: Array<{ label: string; value: string }>;
  itemsPreview?: Array<{ name: string; sku: string; qty: number; unitPrice: number; total: number }>;
  payload: any;
}

async function resolveCompany(companyNameOrId?: string) {
  if (companyNameOrId) {
    const found = await prisma.company.findFirst({
      where: {
        OR: [
          { id: companyNameOrId },
          { name: { contains: companyNameOrId, mode: 'insensitive' } },
          { code: { equals: companyNameOrId, mode: 'insensitive' } },
        ],
      },
    });
    if (found) return found;
  }
  return prisma.company.findFirst({
    where: { OR: [{ isDefault: true }, { status: 'Active' }] },
    orderBy: { isDefault: 'desc' },
  });
}

async function resolveProduct(query: string) {
  return prisma.product.findFirst({
    where: {
      OR: [
        { id: query },
        { sku: { equals: query, mode: 'insensitive' } },
        { name: { equals: query, mode: 'insensitive' } },
        { name: { contains: query, mode: 'insensitive' } },
        { sku: { contains: query, mode: 'insensitive' } },
      ],
    },
    include: { unit: true },
  });
}

async function executeTool(
  name: string,
  args: any,
  contextCompanyId?: string
): Promise<{ result: any; pendingAction?: PendingActionProposal }> {
  const todayStr = toDateStr(new Date());

  switch (name) {
    case 'get_invoice_overview': {
      const typeFilter = String(args?.type || 'ALL').toUpperCase();
      const compId = (await getCompanyFilter(args?.companyNameOrId)) || (contextCompanyId && contextCompanyId !== 'ALL' ? contextCompanyId : undefined);
      const where: any = {};
      if (typeFilter === 'SALES' || typeFilter === 'PURCHASE') {
        where.type = typeFilter;
      }
      if (compId) where.companyId = compId;
      if (args?.startDate || args?.endDate) {
        where.date = {};
        if (args.startDate) where.date.gte = new Date(`${toDateStr(args.startDate)}T00:00:00.000Z`);
        if (args.endDate) where.date.lte = new Date(`${toDateStr(args.endDate)}T23:59:59.999Z`);
      }

      const [grouped, recentInvoices] = await Promise.all([
        prisma.invoice.groupBy({
          by: ['type', 'status'],
          where,
          _count: { id: true },
          _sum: { totalAmount: true },
        }),
        prisma.invoice.findMany({
          where,
          take: 10,
          orderBy: { date: 'desc' },
          select: {
            invoiceNumber: true,
            type: true,
            status: true,
            date: true,
            totalAmount: true,
            paymentType: true,
            customer: { select: { name: true } },
            supplier: { select: { name: true } },
          },
        }),
      ]);

      return {
        result: {
          breakdownByTypeAndStatus: grouped.map((g) => ({
            type: g.type,
            status: g.status || 'Draft',
            count: g._count.id,
            totalAmount: Number(g._sum.totalAmount || 0),
          })),
          recentInvoices: recentInvoices.map((inv) => ({
            invoiceNumber: inv.invoiceNumber,
            type: inv.type,
            status: inv.status || 'Draft',
            date: toDateStr(inv.date),
            party: inv.customer?.name || inv.supplier?.name || 'Walk-in',
            totalAmount: Number(inv.totalAmount || 0),
            paymentType: inv.paymentType,
          })),
        },
      };
    }

    case 'get_daily_summary': {
      const targetDate = args?.date ? toDateStr(args.date) : todayStr;
      const compId = (await getCompanyFilter(args?.companyNameOrId)) || (contextCompanyId && contextCompanyId !== 'ALL' ? contextCompanyId : undefined);
      const data = await computePeriodAnalytics(targetDate, targetDate, compId);
      return { result: data };
    }

    case 'get_period_summary': {
      const startDate = args?.startDate ? toDateStr(args.startDate) : `${todayStr.slice(0, 7)}-01`;
      const endDate = args?.endDate ? toDateStr(args.endDate) : todayStr;
      const compId = (await getCompanyFilter(args?.companyNameOrId)) || (contextCompanyId && contextCompanyId !== 'ALL' ? contextCompanyId : undefined);
      const data = await computePeriodAnalytics(startDate, endDate, compId);
      return { result: data };
    }

    case 'get_stock_summary': {
      const search = args?.search ? String(args.search).trim() : '';
      const lowStockOnly = Boolean(args?.lowStockOnly);

      const where: any = {};
      if (search) {
        where.OR = [
          { name: { contains: search, mode: 'insensitive' } },
          { sku: { contains: search, mode: 'insensitive' } },
        ];
      }

      const products = await prisma.product.findMany({
        where,
        include: { unit: true, category: true },
        orderBy: { name: 'asc' },
      });

      const pIds = products.map((p) => p.id);
      const qtyMap = new Map<string, number>();
      if (pIds.length > 0) {
        const ledgerSums: any[] = await prisma.$queryRaw`
          SELECT sl."productId", SUM(sl."quantityChange") AS "ledgerSum"
          FROM "StockLedger" sl
          WHERE sl."productId" IN (${Prisma.join(pIds)})
          GROUP BY sl."productId"
        `;
        for (const row of ledgerSums) {
          qtyMap.set(row.productId, Number(row.ledgerSum) || 0);
        }
      }

      let totalUnits = 0;
      let totalCostValue = 0;
      let totalSellingValue = 0;
      const lowStockItems: any[] = [];
      const matchedItems: any[] = [];

      for (const p of products) {
        const qty = qtyMap.has(p.id) ? qtyMap.get(p.id)! : Number(p.quantity || 0);
        const cost = Number(p.cost_price || 0);
        const sell = Number(p.selling_price || 0);
        const minStock = Number(p.min_stock || 0);

        if (qty > 0) {
          totalUnits += qty;
          totalCostValue += qty * cost;
          totalSellingValue += qty * sell;
        }

        const entry = {
          id: p.id,
          sku: p.sku,
          name: p.name,
          quantity: qty,
          unit: p.unit?.name || 'Pcs',
          minStock,
          costPrice: cost,
          sellingPrice: sell,
          stockValue: Math.max(0, qty) * cost,
        };

        if (qty <= minStock) {
          lowStockItems.push(entry);
        }
        matchedItems.push(entry);
      }

      return {
        result: {
          totalProductsChecked: products.length,
          totalPositiveUnits: totalUnits,
          totalCostValuation: totalCostValue,
          totalPotentialSalesValue: totalSellingValue,
          lowStockCount: lowStockItems.length,
          items: lowStockOnly ? lowStockItems.slice(0, 25) : matchedItems.slice(0, 25),
        },
      };
    }

    case 'search_parties': {
      const q = String(args?.query || '').trim();
      const type = String(args?.type || 'both').toLowerCase();
      const res: any = {};
      if (type === 'customer' || type === 'both') {
        res.customers = await prisma.customer.findMany({
          where: q ? { name: { contains: q, mode: 'insensitive' } } : undefined,
          take: 10,
          select: { id: true, name: true, contact: true, email: true, status: true },
        });
      }
      if (type === 'supplier' || type === 'both') {
        res.suppliers = await prisma.supplier.findMany({
          where: q ? { name: { contains: q, mode: 'insensitive' } } : undefined,
          take: 10,
          select: { id: true, name: true, contact: true, email: true, status: true },
        });
      }
      return { result: res };
    }

    case 'search_products': {
      const q = String(args?.query || '').trim();
      const products = await prisma.product.findMany({
        where: q
          ? {
              OR: [
                { name: { contains: q, mode: 'insensitive' } },
                { sku: { contains: q, mode: 'insensitive' } },
              ],
            }
          : undefined,
        take: 12,
        include: { unit: true },
      });
      return {
        result: products.map((p) => ({
          id: p.id,
          sku: p.sku,
          name: p.name,
          quantity: p.quantity,
          unit: p.unit?.name || 'Pcs',
          sellingPrice: Number(p.selling_price || 0),
          costPrice: Number(p.cost_price || 0),
        })),
      };
    }

    case 'list_companies': {
      const companies = await prisma.company.findMany({
        orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
        select: { id: true, name: true, code: true, isDefault: true, currency: true },
      });
      return { result: companies };
    }

    case 'prepare_sales_invoice': {
      const custQuery = String(args?.customerNameOrId || '').trim();
      const customer = await prisma.customer.findFirst({
        where: {
          OR: [
            { id: custQuery },
            { name: { equals: custQuery, mode: 'insensitive' } },
            { name: { contains: custQuery, mode: 'insensitive' } },
          ],
        },
      });
      if (!customer) {
        return { result: { error: `Customer "${custQuery}" not found. Ask the user or check search_parties.` } };
      }

      const rawItems = Array.isArray(args?.items) ? args.items : [];
      if (rawItems.length === 0) {
        return { result: { error: 'At least one item is required.' } };
      }

      const resolvedItems: any[] = [];
      const itemsPreview: any[] = [];
      const warnings: string[] = [];

      for (const item of rawItems) {
        const prod = await resolveProduct(String(item.productNameOrSku || ''));
        if (!prod) {
          return { result: { error: `Product "${item.productNameOrSku}" not found in inventory.` } };
        }
        const qty = Number(item.quantity || 0);
        if (qty <= 0) {
          return { result: { error: `Invalid quantity for "${prod.name}".` } };
        }
        const price = item.unitPrice !== undefined && item.unitPrice !== null ? Number(item.unitPrice) : Number(prod.selling_price || 0);
        if (qty > prod.quantity) {
          warnings.push(`Requested ${qty} of ${prod.name}, but live stock shows ${prod.quantity}.`);
        }

        resolvedItems.push({
          productId: prod.id,
          quantity: qty,
          unitPrice: price,
          costPrice: Number(prod.cost_price || 0),
        });
        itemsPreview.push({
          name: prod.name,
          sku: prod.sku,
          qty,
          unitPrice: price,
          total: qty * price,
        });
      }

      const company = await resolveCompany(args?.companyNameOrId || (contextCompanyId !== 'ALL' ? contextCompanyId : undefined));
      const pType = ['CASH', 'BANK', 'MOBILE_MONEY', 'CREDIT'].includes(String(args?.paymentType || '').toUpperCase())
        ? String(args.paymentType).toUpperCase()
        : 'CASH';
      const shippingCharge = Number(args?.shippingCharge || 0);
      const laborCost = Number(args?.laborCost || 0);
      const itemsSubtotal = itemsPreview.reduce((s, i) => s + i.total, 0);
      const totalAmount = itemsSubtotal + shippingCharge + laborCost;
      const dateStr = args?.date ? toDateStr(args.date) : todayStr;

      const payload = {
        type: 'SALES',
        customerId: customer.id,
        companyId: company?.id,
        date: dateStr,
        paymentType: pType,
        shippingCharge,
        laborCost,
        notes: args?.notes || '',
        status: 'Draft',
        items: resolvedItems,
      };

      const summaryLines = [
        { label: 'Customer', value: customer.name },
        { label: 'Company', value: company?.name || 'Default' },
        { label: 'Date', value: dateStr },
        { label: 'Payment Method', value: pType },
      ];
      if (shippingCharge > 0) summaryLines.push({ label: 'Shipping Charge', value: `USh ${shippingCharge.toLocaleString('en-US')}` });
      if (laborCost > 0) summaryLines.push({ label: 'Labor Cost', value: `USh ${laborCost.toLocaleString('en-US')}` });

      const pendingAction: PendingActionProposal = {
        kind: 'CREATE_DRAFT_INVOICE',
        title: 'Create Draft Sales Invoice',
        subtitle: `Draft invoice for ${customer.name}`,
        badge: 'DRAFT SALES',
        totalAmount,
        warnings: warnings.length > 0 ? warnings : undefined,
        summaryLines,
        itemsPreview,
        payload,
      };

      return {
        result: {
          status: 'READY_FOR_USER_CONFIRMATION',
          message: 'Draft Sales Invoice prepared. Present the summary clearly and tell the user to click "Confirm & Create Draft" on the card below.',
          preview: pendingAction,
        },
        pendingAction,
      };
    }

    case 'prepare_purchase_invoice': {
      const supQuery = String(args?.supplierNameOrId || '').trim();
      const supplier = await prisma.supplier.findFirst({
        where: {
          OR: [
            { id: supQuery },
            { name: { equals: supQuery, mode: 'insensitive' } },
            { name: { contains: supQuery, mode: 'insensitive' } },
          ],
        },
      });
      if (!supplier) {
        return { result: { error: `Supplier "${supQuery}" not found.` } };
      }

      const rawItems = Array.isArray(args?.items) ? args.items : [];
      if (rawItems.length === 0) {
        return { result: { error: 'At least one item is required.' } };
      }

      const resolvedItems: any[] = [];
      const itemsPreview: any[] = [];

      for (const item of rawItems) {
        const prod = await resolveProduct(String(item.productNameOrSku || ''));
        if (!prod) {
          return { result: { error: `Product "${item.productNameOrSku}" not found in inventory.` } };
        }
        const qty = Number(item.quantity || 0);
        const price = item.unitPrice !== undefined && item.unitPrice !== null ? Number(item.unitPrice) : Number(prod.cost_price || 0);
        resolvedItems.push({
          productId: prod.id,
          quantity: qty,
          unitPrice: price,
        });
        itemsPreview.push({
          name: prod.name,
          sku: prod.sku,
          qty,
          unitPrice: price,
          total: qty * price,
        });
      }

      const company = await resolveCompany(args?.companyNameOrId || (contextCompanyId !== 'ALL' ? contextCompanyId : undefined));
      const pType = ['CASH', 'BANK', 'MOBILE_MONEY', 'CREDIT'].includes(String(args?.paymentType || '').toUpperCase())
        ? String(args.paymentType).toUpperCase()
        : 'CASH';
      const shippingCharge = Number(args?.shippingCharge || 0);
      const laborCost = Number(args?.laborCost || 0);
      const totalAmount = itemsPreview.reduce((s, i) => s + i.total, 0) + shippingCharge + laborCost;
      const dateStr = args?.date ? toDateStr(args.date) : todayStr;

      const payload = {
        type: 'PURCHASE',
        supplierId: supplier.id,
        companyId: company?.id,
        date: dateStr,
        paymentType: pType,
        shippingCharge,
        laborCost,
        notes: args?.notes || '',
        status: 'Draft',
        items: resolvedItems,
      };

      const pendingAction: PendingActionProposal = {
        kind: 'CREATE_DRAFT_INVOICE',
        title: 'Create Draft Purchase Invoice',
        subtitle: `Draft purchase from ${supplier.name}`,
        badge: 'DRAFT PURCHASE',
        totalAmount,
        summaryLines: [
          { label: 'Supplier', value: supplier.name },
          { label: 'Company', value: company?.name || 'Default' },
          { label: 'Date', value: dateStr },
          { label: 'Payment Method', value: pType },
        ],
        itemsPreview,
        payload,
      };

      return {
        result: {
          status: 'READY_FOR_USER_CONFIRMATION',
          message: 'Draft Purchase Invoice prepared. Tell the user to click Confirm on the card.',
          preview: pendingAction,
        },
        pendingAction,
      };
    }

    case 'prepare_expense': {
      const description = String(args?.description || '').trim().toUpperCase();
      const amount = Number(args?.amount || 0);
      if (!description || amount <= 0) {
        return { result: { error: 'Valid description and positive amount are required.' } };
      }

      const company = await resolveCompany(args?.companyNameOrId || (contextCompanyId !== 'ALL' ? contextCompanyId : undefined));
      const pType = ['CASH', 'BANK', 'MOBILE_MONEY'].includes(String(args?.paymentType || '').toUpperCase())
        ? String(args.paymentType).toUpperCase()
        : 'CASH';
      const dateStr = args?.date ? toDateStr(args.date) : todayStr;

      const payload = {
        date: dateStr,
        description,
        amount,
        paymentType: pType,
        notes: args?.notes || '',
        companyId: company?.id,
      };

      const pendingAction: PendingActionProposal = {
        kind: 'CREATE_EXPENSE',
        title: `Record Expense: ${description}`,
        subtitle: `Deducted via ${pType}`,
        badge: pType,
        totalAmount: amount,
        summaryLines: [
          { label: 'Description', value: description },
          { label: 'Payment Mode', value: pType },
          { label: 'Date', value: dateStr },
          { label: 'Company', value: company?.name || 'Default' },
          ...(args?.notes ? [{ label: 'Notes', value: String(args.notes) }] : []),
        ],
        payload,
      };

      return {
        result: { status: 'READY_FOR_USER_CONFIRMATION', preview: pendingAction },
        pendingAction,
      };
    }

    case 'prepare_cash_movement': {
      const mType = String(args?.type || '').toUpperCase();
      const amount = Number(args?.amount || 0);
      if (!mType || amount <= 0) {
        return { result: { error: 'Valid movement type and positive amount are required.' } };
      }

      const pType = ['CASH', 'BANK', 'MOBILE_MONEY'].includes(String(args?.paymentType || '').toUpperCase())
        ? String(args.paymentType).toUpperCase()
        : 'CASH';
      const dateStr = args?.date ? toDateStr(args.date) : todayStr;

      let customerId: string | undefined;
      let customerName: string | undefined;
      if (args?.customerNameOrId) {
        const c = await prisma.customer.findFirst({
          where: {
            OR: [
              { id: String(args.customerNameOrId) },
              { name: { contains: String(args.customerNameOrId), mode: 'insensitive' } },
            ],
          },
        });
        customerId = c?.id;
        customerName = c?.name;
      }

      let supplierId: string | undefined;
      let supplierName: string | undefined;
      if (args?.supplierNameOrId) {
        const s = await prisma.supplier.findFirst({
          where: {
            OR: [
              { id: String(args.supplierNameOrId) },
              { name: { contains: String(args.supplierNameOrId), mode: 'insensitive' } },
            ],
          },
        });
        supplierId = s?.id;
        supplierName = s?.name;
      }

      const titleMap: Record<string, string> = {
        BANK_DEPOSIT: 'Deposit Store Cash into Bank',
        BANK_WITHDRAWAL: 'Withdraw Cash from Bank to Store',
        CREDIT_COLLECTION: 'Customer Credit Receipt',
        CREDIT_PAYMENT: 'Supplier Credit Payout',
        OPENING_BALANCE: 'Capital Inflow / Starting Cash',
      };

      const payload = {
        type: mType,
        amount,
        date: dateStr,
        description: args?.description || '',
        paymentType: pType,
        customerId,
        supplierId,
      };

      const pendingAction: PendingActionProposal = {
        kind: 'CREATE_CASH_MOVEMENT',
        title: titleMap[mType] || mType,
        subtitle: args?.description ? String(args.description) : 'Cash Book Quick Movement',
        badge: mType,
        totalAmount: amount,
        summaryLines: [
          { label: 'Movement Type', value: titleMap[mType] || mType },
          { label: 'Mode', value: pType },
          { label: 'Date', value: dateStr },
          ...(customerName ? [{ label: 'Customer', value: customerName }] : []),
          ...(supplierName ? [{ label: 'Supplier', value: supplierName }] : []),
          ...(args?.description ? [{ label: 'Note', value: String(args.description) }] : []),
        ],
        payload,
      };

      return {
        result: { status: 'READY_FOR_USER_CONFIRMATION', preview: pendingAction },
        pendingAction,
      };
    }

    default:
      return { result: { error: `Unknown tool: ${name}` } };
  }
}

// ==================== GEMINI REST CALLER WITH FALLBACK ====================

async function callGeminiWithFallback(
  apiKey: string,
  preferredModel: string,
  contents: any[],
  systemInstruction: string
): Promise<{ responseData: any; modelUsed: string }> {
  const candidateModels = Array.from(
    new Set([
      preferredModel,
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-2.5-flash',
    ].filter(Boolean))
  );

  let lastError: any = null;

  for (const model of candidateModels) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000); // 15s timeout per model attempt

    try {
      const startMs = Date.now();
      const generationConfig: any = {
        temperature: 0.15,
        maxOutputTokens: 1536,
      };
      // Reduce thinking depth on Gemini 3.x models so ERP tool calls respond in 1-3 seconds instead of 20-40s
      if (model.startsWith('gemini-3')) {
        generationConfig.thinkingConfig = {
          thinkingLevel: model.includes('lite') ? 'minimal' : 'low',
        };
      }

      const resp = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemInstruction }],
          },
          contents,
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          toolConfig: {
            functionCallingConfig: {
              mode: 'AUTO',
            },
          },
          generationConfig,
        }),
      });
      clearTimeout(timer);

      if (resp.ok) {
        const data = await resp.json();
        console.log(`[Aura AI] ${model} responded in ${Date.now() - startMs}ms`);
        return { responseData: data, modelUsed: model };
      }

      const errBody = await resp.json().catch(() => ({}));
      const errMsg = errBody?.error?.message || `HTTP ${resp.status}`;
      console.warn(`[Aura AI] ${model} failed (${resp.status}): ${errMsg}`);

      // If API key itself is invalid, stop immediately instead of retrying other models
      if (resp.status === 400 && errMsg.toLowerCase().includes('api key')) {
        throw new Error(`Invalid Gemini API key: ${errMsg}`);
      }
      if (resp.status === 401 || resp.status === 403) {
        throw new Error(`Gemini API authorization error: ${errMsg}`);
      }

      lastError = new Error(`[${model}] ${errMsg}`);
    } catch (err: any) {
      clearTimeout(timer);
      const isAbort = err?.name === 'AbortError';
      if (isAbort) {
        console.warn(`[Aura AI] ${model} timed out after 15s, trying fallback...`);
        lastError = new Error(`[${model}] Request timed out after 15s`);
      } else if (err.message?.includes('Invalid Gemini API key') || err.message?.includes('authorization')) {
        throw err;
      } else {
        console.warn(`[Aura AI] ${model} error:`, err?.message || err);
        lastError = err;
      }
    }
  }

  throw lastError || new Error('Failed to get response from Gemini API');
}

// ==================== MAIN CHAT ORCHESTRATOR ====================

export interface ChatTurnMessage {
  role: 'user' | 'assistant';
  text: string;
}

export async function runErpAiChat(params: {
  messages: ChatTurnMessage[];
  companyId?: string;
  currencySymbol?: string;
}) {
  const config = getAiConfig();
  if (!config.apiKey) {
    throw new Error('GEMINI_API_KEY_MISSING');
  }

  const todayStr = toDateStr(new Date());
  const currency = params.currencySymbol || 'USh';

  const systemInstruction = `You are Aura ERP AI Assistant — an intelligent, accurate business analyst and assistant embedded inside Aura ERP.
Today's date is ${todayStr}. The default currency is ${currency}.

Rules:
1. ALWAYS use the provided tools to look up real numbers from the database before answering any question about sales, purchases, expenses, cash book, profits, stock, customers, or suppliers. Never invent or guess figures.
2. When summarizing financial reports, format numbers cleanly with ${currency} and commas (e.g., ${currency} 1,250,000), use concise bullet points or clean Markdown tables, and highlight key insights (gross profit, margin %, top items, top customers, cash vs bank vs mobile money split).
3. For data entry requests (creating sales/purchase invoices, recording expenses, or cash movements):
   - First resolve the customer/supplier and products via search_parties / search_products if you don't already have their exact IDs/prices.
   - Then call the appropriate prepare_* tool (prepare_sales_invoice, prepare_purchase_invoice, prepare_expense, prepare_cash_movement).
   - Never pretend a record was already saved — explain that you prepared the preview card below and ask the user to click Confirm to create it.
4. If the user's request is ambiguous (e.g., missing quantity, unknown item, or multiple matching customers), ask a brief, clear clarifying question.`;

  // Convert conversation history to Gemini contents format
  const contents: any[] = params.messages.slice(-12).map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.text }],
  }));

  const toolsUsed: string[] = [];
  let latestPendingAction: PendingActionProposal | undefined;
  let modelUsed = config.model;

  // Multi-turn function calling loop (max 6 steps)
  for (let step = 0; step < 6; step++) {
    const { responseData, modelUsed: used } = await callGeminiWithFallback(
      config.apiKey,
      config.model,
      contents,
      systemInstruction
    );
    modelUsed = used;

    const candidate = responseData?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const functionCalls = parts.filter((p: any) => p.functionCall);

    if (functionCalls.length === 0) {
      const replyText = parts
        .filter((p: any) => typeof p.text === 'string')
        .map((p: any) => p.text)
        .join('\n')
        .trim();

      return {
        reply: replyText || 'I processed your request, but no summary text was returned.',
        modelUsed,
        toolsUsed,
        pendingAction: latestPendingAction,
      };
    }

    // Append model's tool call message
    contents.push({
      role: 'model',
      parts,
    });

    // Execute every function call requested in this turn
    const functionResponseParts: any[] = [];
    for (const part of functionCalls) {
      const fc = part.functionCall;
      toolsUsed.push(fc.name);
      const exec = await executeTool(fc.name, fc.args || {}, params.companyId);
      if (exec.pendingAction) {
        latestPendingAction = exec.pendingAction;
      }
      functionResponseParts.push({
        functionResponse: {
          name: fc.name,
          response: Array.isArray(exec.result)
            ? { items: exec.result }
            : (typeof exec.result === 'object' && exec.result !== null ? exec.result : { value: exec.result }),
        },
      });
    }

    contents.push({
      role: 'user',
      parts: functionResponseParts,
    });
  }

  return {
    reply: 'Reached maximum reasoning steps. Please try breaking your request into a simpler step.',
    modelUsed,
    toolsUsed,
    pendingAction: latestPendingAction,
  };
}
