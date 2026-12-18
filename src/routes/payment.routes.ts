import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { createPaymentChargeExpense, syncPaymentChargeExpenses } from '../utils/paymentChargeExpense';

const router = Router();
const prisma = new PrismaClient();

// GET all payments
router.get('/', async (req: Request, res: Response) => {
  try {
    const payments = await prisma.payment.findMany({
      orderBy: { updatedAt: 'desc' },
      include: {
        customer: true,
        supplier: true,
        invoice: true,
      },
    });
    res.json(payments);
  } catch (error) {
    console.error('Error fetching payments:', error);
    res.status(500).json({ error: 'Failed to fetch payments' });
  }
});

// POST new payment
router.post('/', async (req: Request, res: Response) => {
  try {
    const {
      date,
      paymentType,
      paymentAccountId,
      direction,
      amount,
      description,
      customerId,
      supplierId,
      invoiceId,
      companyId,
      transactionCharge,
    } = req.body;

    if (!paymentType || !direction || amount === undefined || amount === null) {
      return res.status(400).json({ error: 'paymentType, direction, and amount are required' });
    }

    const pType = paymentType; // CASH or BANK or MOBILE_MONEY
    const pAmount = Number(amount);
    const paymentDate = date ? new Date(date) : new Date();
    const amountChange = direction === 'IN' ? pAmount : -pAmount;
    const numCharge = (pType === 'BANK' || pType === 'MOBILE_MONEY')
      ? Math.max(0, Number(transactionCharge || 0))
      : 0;

    const result = await prisma.$transaction(async (tx) => {
      // 1. Create Payment record
      const payment = await tx.payment.create({
        data: {
          date: paymentDate,
          paymentType: pType,
          paymentAccountId: paymentAccountId || null,
          direction,
          amount: pAmount,
          transactionCharge: numCharge,
          description: description || null,
          customerId: customerId || null,
          supplierId: supplierId || null,
          invoiceId: invoiceId || null,
          companyId: companyId || null,
        },
      });

      // 2. Update Cash Ledger
      const currentBalanceResult: any = await tx.$queryRaw`
        SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
        FROM "CashLedger"
        WHERE CAST("paymentType" AS TEXT) = ${pType}
          AND date < ${paymentDate}::TIMESTAMP
      `;
      const balanceBefore = currentBalanceResult[0]?.balance_before ? Number(currentBalanceResult[0].balance_before) : 0;
      const newRunningBalance = balanceBefore + amountChange;

      await tx.cashLedger.create({
        data: {
          date: paymentDate,
          paymentType: pType,
          paymentAccountId: paymentAccountId || null,
          sourceType: 'PAYMENT',
          amountChange: amountChange,
          runningBalance: newRunningBalance,
          paymentId: payment.id,
        }
      });

      // Update future balances if backdated
      await tx.$queryRaw`
          UPDATE "CashLedger"
          SET "runningBalance" = "runningBalance" + ${amountChange}
          WHERE CAST("paymentType" AS TEXT) = ${pType}
            AND date > ${paymentDate}::TIMESTAMP
      `;

      if (numCharge > 0) {
        await createPaymentChargeExpense(tx, {
          date: paymentDate,
          paymentType: pType,
          chargeAmount: numCharge,
          companyId: companyId || null,
          paymentId: payment.id,
          notesLabel: `Payment${description ? `: ${description}` : ''}`,
        });
      }

      return payment;
    });

    res.status(201).json(result);
  } catch (error) {
    console.error('Error creating payment:', error);
    res.status(500).json({ error: 'Failed to create payment' });
  }
});

// DELETE payment
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const payment = await prisma.payment.findUnique({
      where: { id },
    });

    if (!payment) {
      return res.status(404).json({ error: 'Payment not found' });
    }

    await prisma.$transaction(async (tx) => {
      // 1. Delete associated fee Expenses & CashLedger entries if any
      await syncPaymentChargeExpenses(tx, id, 'delete');
      await tx.cashLedger.deleteMany({
        where: { paymentId: id },
      });

      // 2. Delete the payment
      await tx.payment.delete({
        where: { id },
      });
    });

    res.json({ success: true, message: 'Payment deleted successfully' });
  } catch (error) {
    console.error('Error deleting payment:', error);
    res.status(500).json({ error: 'Failed to delete payment' });
  }
});

export default router;
