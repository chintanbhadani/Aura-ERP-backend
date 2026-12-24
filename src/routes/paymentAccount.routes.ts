import { Router } from 'express';
import { PrismaClient, PaymentType } from '@prisma/client';

const router = Router();
const prisma = new PrismaClient();

// GET /api/payment-accounts
router.get('/', async (req, res) => {
  try {
    const { type, activeOnly, companyId } = req.query;
    const where: any = {};
    if (type === 'BANK' || type === 'MOBILE_MONEY') {
      where.type = type as PaymentType;
    }
    if (activeOnly === 'true') {
      where.disabled = false;
    }
    if (companyId) {
      where.OR = [{ companyId: String(companyId) }, { companyId: null }];
    }

    const accounts = await prisma.paymentAccount.findMany({
      where,
      orderBy: [{ isDefault: 'desc' }, { accountName: 'asc' }],
    });
    res.json(accounts);
  } catch (error) {
    console.error('Error fetching payment accounts:', error);
    res.status(500).json({ error: 'Failed to fetch payment accounts' });
  }
});

// GET /api/payment-accounts/balances
router.get('/balances', async (_req, res) => {
  try {
    const accounts = await prisma.paymentAccount.findMany({
      orderBy: [{ type: 'asc' }, { isDefault: 'desc' }, { accountName: 'asc' }],
    });

    const [invoices, expenses, payments] = await Promise.all([
      prisma.invoice.findMany({
        where: {
          status: 'Submitted',
          paymentType: { in: ['BANK', 'MOBILE_MONEY'] },
        },
        select: {
          type: true,
          paymentType: true,
          paymentAccountId: true,
          totalAmount: true,
          bankAmount: true,
          mobileMoneyAmount: true,
        },
      }),
      prisma.expense.findMany({
        where: {
          paymentType: { in: ['BANK', 'MOBILE_MONEY'] },
          NOT: [
            { description: { startsWith: 'Shipping Charge' } },
            { description: { startsWith: 'Labor Cost' } },
          ],
        },
        select: { paymentType: true, paymentAccountId: true, amount: true },
      }),
      prisma.payment.findMany({
        where: { paymentType: { in: ['BANK', 'MOBILE_MONEY'] } },
        select: { paymentType: true, paymentAccountId: true, direction: true, amount: true },
      }),
    ]);

    const netByKey = new Map<string, number>();
    const addNet = (key: string, delta: number) => {
      netByKey.set(key, (netByKey.get(key) || 0) + delta);
    };

    for (const inv of invoices) {
      const accKey = inv.paymentAccountId || `LEGACY_${inv.paymentType}`;
      const amt =
        inv.paymentType === 'BANK'
          ? Number(inv.bankAmount || inv.totalAmount || 0)
          : Number(inv.mobileMoneyAmount || inv.totalAmount || 0);
      if (inv.type === 'SALES') {
        addNet(accKey, amt);
      } else {
        addNet(accKey, -amt);
      }
    }

    for (const exp of expenses) {
      const accKey = exp.paymentAccountId || `LEGACY_${exp.paymentType}`;
      addNet(accKey, -Number(exp.amount || 0));
    }

    for (const pay of payments) {
      const accKey = pay.paymentAccountId || `LEGACY_${pay.paymentType}`;
      const amt = Number(pay.amount || 0);
      addNet(accKey, pay.direction === 'IN' ? amt : -amt);
    }

    const accountBalances = accounts.map((acc) => {
      const net = netByKey.get(acc.id) || 0;
      const opening = Number(acc.openingBalance || 0);
      return {
        ...acc,
        openingBalance: opening,
        netMovement: net,
        currentBalance: opening + net,
      };
    });

    res.json({
      accounts: accountBalances,
      legacy: {
        BANK: netByKey.get('LEGACY_BANK') || 0,
        MOBILE_MONEY: netByKey.get('LEGACY_MOBILE_MONEY') || 0,
      },
    });
  } catch (error) {
    console.error('Error computing payment account balances:', error);
    res.status(500).json({ error: 'Failed to compute payment account balances' });
  }
});

// GET /api/payment-accounts/history?type=CASH|BANK|MOBILE_MONEY&accountId=<id|legacy|store>
router.get('/history', async (req, res) => {
  try {
    const rawType = String(req.query.type || 'BANK');
    const type: 'CASH' | 'BANK' | 'MOBILE_MONEY' =
      rawType === 'MOBILE_MONEY' ? 'MOBILE_MONEY' : rawType === 'CASH' ? 'CASH' : 'BANK';
    const accountId = String(req.query.accountId || 'legacy');
    const isCash = type === 'CASH';
    const isLegacy = accountId === 'legacy';

    const account = isCash || isLegacy
      ? null
      : await prisma.paymentAccount.findUnique({ where: { id: accountId } });

    if (!isCash && !isLegacy && !account) {
      return res.status(404).json({ error: 'Payment account not found' });
    }

    const cashConfig = isCash ? await prisma.cashBookConfig.findFirst() : null;
    const accountFilter = isCash ? undefined : (isLegacy ? null : accountId);

    const [invoices, expenses, payments] = await Promise.all([
      prisma.invoice.findMany({
        where: {
          status: 'Submitted',
          paymentType: type,
          paymentAccountId: accountFilter,
        },
        select: {
          id: true,
          invoiceNumber: true,
          date: true,
          type: true,
          totalAmount: true,
          bankAmount: true,
          mobileMoneyAmount: true,
          customer: { select: { name: true } },
          supplier: { select: { name: true } },
        },
      }),
      prisma.expense.findMany({
        where: {
          paymentType: type,
          paymentAccountId: accountFilter,
          NOT: [
            { description: { startsWith: 'Shipping Charge' } },
            { description: { startsWith: 'Labor Cost' } },
          ],
        },
        select: { id: true, date: true, description: true, amount: true },
      }),
      prisma.payment.findMany({
        where: {
          paymentType: type,
          paymentAccountId: accountFilter,
        },
        select: { id: true, date: true, direction: true, amount: true, description: true },
      }),
    ]);

    const dailyMap = new Map<string, { inflows: number; outflows: number; count: number; transactions: any[] }>();
    const addEntry = (d: Date, delta: number, tx: any) => {
      const key = new Date(d).toISOString().split('T')[0];
      const cur = dailyMap.get(key) || { inflows: 0, outflows: 0, count: 0, transactions: [] };
      if (delta >= 0) cur.inflows += delta;
      else cur.outflows += Math.abs(delta);
      cur.count += 1;
      cur.transactions.push(tx);
      dailyMap.set(key, cur);
    };

    for (const inv of invoices) {
      const amt =
        type === 'CASH'
          ? Number(inv.totalAmount || 0)
          : type === 'BANK'
          ? Number(inv.bankAmount || inv.totalAmount || 0)
          : Number(inv.mobileMoneyAmount || inv.totalAmount || 0);
      addEntry(inv.date, inv.type === 'SALES' ? amt : -amt, {
        id: inv.id,
        kind: inv.type === 'SALES' ? 'SALE' : 'PURCHASE',
        reference: inv.invoiceNumber,
        party: inv.type === 'SALES' ? inv.customer?.name : inv.supplier?.name,
        amount: amt,
        direction: inv.type === 'SALES' ? 'IN' : 'OUT',
      });
    }

    for (const exp of expenses) {
      const amt = Number(exp.amount || 0);
      addEntry(exp.date, -amt, {
        id: exp.id,
        kind: 'EXPENSE',
        reference: exp.description,
        party: 'Expense',
        amount: amt,
        direction: 'OUT',
      });
    }

    for (const pay of payments) {
      const amt = Number(pay.amount || 0);
      addEntry(pay.date, pay.direction === 'IN' ? amt : -amt, {
        id: pay.id,
        kind: pay.direction === 'IN' ? 'PAYMENT_IN' : 'PAYMENT_OUT',
        reference: pay.description || 'Payment',
        party: pay.direction === 'IN' ? 'Receipt' : 'Payment',
        amount: amt,
        direction: pay.direction === 'IN' ? 'IN' : 'OUT',
      });
    }

    const sortedDates = Array.from(dailyMap.keys()).sort((a, b) => a.localeCompare(b));
    let running = isCash
      ? Number(cashConfig?.initialOpeningCash || 0)
      : account
      ? Number(account.openingBalance || 0)
      : 0;

    const days = sortedDates.map((date) => {
      const entry = dailyMap.get(date)!;
      const openingBalance = running;
      const closingBalance = openingBalance + entry.inflows - entry.outflows;
      running = closingBalance;
      return {
        date,
        openingBalance,
        inflows: entry.inflows,
        outflows: entry.outflows,
        closingBalance,
        transactionCount: entry.count,
        transactions: entry.transactions,
      };
    });

    res.json({
      account: isCash
        ? {
            id: 'store',
            type: 'CASH',
            accountName: 'Cash at Store',
            accountNumber: 'Physical counter cash vault',
            openingBalance: Number(cashConfig?.initialOpeningCash || 0),
          }
        : account
        ? { ...account, openingBalance: Number(account.openingBalance || 0) }
        : {
            id: 'legacy',
            type,
            accountName: 'Legacy / Unassigned',
            accountNumber: 'Historical entries before account selection',
            openingBalance: 0,
          },
      currentBalance: running,
      days: days.reverse(), // newest first
    });
  } catch (error) {
    console.error('Error fetching payment account history:', error);
    res.status(500).json({ error: 'Failed to fetch payment account history' });
  }
});

// GET /api/payment-accounts/:id
router.get('/:id', async (req, res) => {
  try {
    const account = await prisma.paymentAccount.findUnique({
      where: { id: req.params.id },
    });
    if (!account) {
      return res.status(404).json({ error: 'Payment account not found' });
    }
    res.json(account);
  } catch (error) {
    console.error('Error fetching payment account:', error);
    res.status(500).json({ error: 'Failed to fetch payment account' });
  }
});

// POST /api/payment-accounts
router.post('/', async (req, res) => {
  try {
    const { type, accountName, accountNumber, provider, openingBalance, isDefault, disabled, companyId } = req.body;
    if (!type || !['BANK', 'MOBILE_MONEY'].includes(type)) {
      return res.status(400).json({ error: 'Valid account type (BANK or MOBILE_MONEY) is required' });
    }
    if (!accountName || !accountNumber) {
      return res.status(400).json({ error: 'Account name and account/phone number are required' });
    }

    if (isDefault) {
      await prisma.paymentAccount.updateMany({
        where: { type: type as PaymentType, isDefault: true },
        data: { isDefault: false },
      });
    }

    const created = await prisma.paymentAccount.create({
      data: {
        type: type as PaymentType,
        accountName: String(accountName).trim(),
        accountNumber: String(accountNumber).trim(),
        provider: provider ? String(provider).trim() : null,
        openingBalance: Number(openingBalance) || 0,
        isDefault: Boolean(isDefault),
        disabled: Boolean(disabled),
        companyId: companyId || null,
      },
    });
    res.status(201).json(created);
  } catch (error) {
    console.error('Error creating payment account:', error);
    res.status(500).json({ error: 'Failed to create payment account' });
  }
});

// PUT /api/payment-accounts/:id
router.put('/:id', async (req, res) => {
  try {
    const { type, accountName, accountNumber, provider, openingBalance, isDefault, disabled, companyId } = req.body;
    const existing = await prisma.paymentAccount.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ error: 'Payment account not found' });
    }

    const nextType = (type === 'BANK' || type === 'MOBILE_MONEY') ? (type as PaymentType) : existing.type;
    if (isDefault) {
      await prisma.paymentAccount.updateMany({
        where: { type: nextType, isDefault: true, id: { not: req.params.id } },
        data: { isDefault: false },
      });
    }

    const updated = await prisma.paymentAccount.update({
      where: { id: req.params.id },
      data: {
        type: nextType,
        accountName: accountName !== undefined ? String(accountName).trim() : existing.accountName,
        accountNumber: accountNumber !== undefined ? String(accountNumber).trim() : existing.accountNumber,
        provider: provider !== undefined ? (provider ? String(provider).trim() : null) : existing.provider,
        openingBalance: openingBalance !== undefined ? Number(openingBalance) || 0 : existing.openingBalance,
        isDefault: isDefault !== undefined ? Boolean(isDefault) : existing.isDefault,
        disabled: disabled !== undefined ? Boolean(disabled) : existing.disabled,
        companyId: companyId !== undefined ? (companyId || null) : existing.companyId,
      },
    });
    res.json(updated);
  } catch (error) {
    console.error('Error updating payment account:', error);
    res.status(500).json({ error: 'Failed to update payment account' });
  }
});

// DELETE /api/payment-accounts/:id
router.delete('/:id', async (req, res) => {
  try {
    await prisma.paymentAccount.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting payment account:', error);
    res.status(500).json({ error: 'Failed to delete payment account' });
  }
});

export default router;
