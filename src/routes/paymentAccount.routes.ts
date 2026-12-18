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
