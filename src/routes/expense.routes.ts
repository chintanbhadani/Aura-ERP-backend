import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';

const router = Router();
const prisma = new PrismaClient();

const DEFAULT_DESCRIPTIONS = [
  'BODA',
  'VISITING CARD',
  'OFFLOADING',
  'INTERNET RECHARGE',
  'CEMENT OFFLOADING',
  'UNBS WEING SCAL',
  'YAKA',
  'LUNCH',
  'TIN NUMBER',
  'TRANSPORT',
  'CEMENT TRANSPORT',
  'CEMENT LOADING',
  'FUEL',
  'KAVERA',
  'BANER PRINTING',
  'DELEVARY NOTE',
  'AIRTIME',
  'SHIPPING CHARGE',
  'LABOR COST',
  'BANK TRANSFER CHARGE',
  'MOBILE MONEY CHARGE'
];

// GET all expenses
router.get('/', async (req: Request, res: Response) => {
  try {
    const { search, startDate, endDate, companyId } = req.query;

    const where: any = {};

    if (companyId && companyId !== 'ALL') {
      where.companyId = String(companyId);
    }

    if (search) {
      where.description = {
        contains: String(search),
        mode: 'insensitive',
      };
    }

    if (startDate || endDate) {
      where.date = {};
      if (startDate) where.date.gte = new Date(String(startDate));
      if (endDate) where.date.lte = new Date(String(endDate));
    }

    const expenses = await prisma.expense.findMany({
      where,
      include: {
        company: true,
      },
      orderBy: { updatedAt: 'desc' },
    });

    res.json(expenses);
  } catch (error) {
    console.error('Error fetching expenses:', error);
    res.status(500).json({ error: 'Failed to fetch expenses' });
  }
});

// GET single expense by id
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const expense = await prisma.expense.findUnique({
      where: { id },
      include: {
        company: true,
      },
    });

    if (!expense) {
      return res.status(404).json({ error: 'Expense not found' });
    }

    res.json(expense);
  } catch (error) {
    console.error('Error fetching expense by id:', error);
    res.status(500).json({ error: 'Failed to fetch expense' });
  }
});

// GET expense descriptions autocomplete options
router.get('/descriptions', async (req: Request, res: Response) => {
  try {
    const masterItems = await prisma.expenseMaster.findMany({
      orderBy: { description: 'asc' },
    });

    const distinctExpenses = await prisma.expense.findMany({
      select: { description: true },
      distinct: ['description'],
    });

    const set = new Set<string>();
    DEFAULT_DESCRIPTIONS.forEach(d => set.add(d.trim()));
    masterItems.forEach(m => set.add(m.description.trim()));
    distinctExpenses.forEach(e => {
      if (e.description) set.add(e.description.trim());
    });

    const result = Array.from(set).sort().map(desc => ({
      id: desc,
      description: desc,
      name: desc,
    }));

    res.json(result);
  } catch (error) {
    console.error('Error fetching expense descriptions:', error);
    res.status(500).json({ error: 'Failed to fetch expense descriptions' });
  }
});

// POST add new description to ExpenseMaster
router.post('/descriptions', async (req: Request, res: Response) => {
  try {
    const { description } = req.body;
    if (!description || !description.trim()) {
      return res.status(400).json({ error: 'Description is required' });
    }

    const cleanDesc = description.trim();
    const existing = await prisma.expenseMaster.findUnique({
      where: { description: cleanDesc },
    });

    if (existing) {
      return res.json({ id: existing.description, description: existing.description, name: existing.description });
    }

    const created = await prisma.expenseMaster.create({
      data: { description: cleanDesc },
    });

    res.status(201).json({ id: created.description, description: created.description, name: created.description });
  } catch (error) {
    console.error('Error creating expense description:', error);
    res.status(500).json({ error: 'Failed to create expense description' });
  }
});

// POST new expense
router.post('/', async (req: Request, res: Response) => {
  try {
    const { date, description, amount, notes, paymentType, companyId } = req.body;

    if (!description || !description.trim()) {
      return res.status(400).json({ error: 'Description is required' });
    }

    if (amount === undefined || amount === null || isNaN(Number(amount))) {
      return res.status(400).json({ error: 'Valid amount is required' });
    }

    const cleanDesc = description.trim();

    // Auto add description to ExpenseMaster if not existing
    try {
      await prisma.expenseMaster.upsert({
        where: { description: cleanDesc },
        update: {},
        create: { description: cleanDesc },
      });
    } catch (e) {
      // Ignore unique constraint error
    }

    const result = await prisma.$transaction(async (tx) => {
      const expense = await tx.expense.create({
        data: {
          date: date ? new Date(date) : new Date(),
          description: cleanDesc,
          amount: Number(amount),
          notes: notes ? notes.trim() : null,
          paymentType: paymentType || 'CASH',
          companyId: companyId || null,
        },
      });

      const expenseDate = expense.date;
      const expenseAmount = Number(amount);
      const pType = expense.paymentType; // CASH or BANK

      const currentBalanceResult: any = await tx.$queryRaw`
        SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
        FROM "CashLedger"
        WHERE CAST("paymentType" AS TEXT) = ${pType}
          AND date < ${expenseDate}::TIMESTAMP
      `;
      const balanceBefore = currentBalanceResult[0]?.balance_before ? Number(currentBalanceResult[0].balance_before) : 0;
      const newRunningBalance = balanceBefore - expenseAmount;

      await tx.cashLedger.create({
        data: {
          date: expenseDate,
          paymentType: pType,
          sourceType: 'EXPENSE',
          amountChange: -expenseAmount,
          runningBalance: newRunningBalance,
          expenseId: expense.id,
        }
      });

      await tx.$queryRaw`
          UPDATE "CashLedger"
          SET "runningBalance" = "runningBalance" - ${expenseAmount}
          WHERE CAST("paymentType" AS TEXT) = ${pType}
            AND date > ${expenseDate}::TIMESTAMP
      `;

      return expense;
    });

    res.status(201).json(result);
  } catch (error) {
    console.error('Error creating expense:', error);
    res.status(500).json({ error: 'Failed to create expense' });
  }
});

// PUT update expense
router.put('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { date, description, amount, notes, paymentType, companyId } = req.body;

    if (!description || !description.trim()) {
      return res.status(400).json({ error: 'Description is required' });
    }

    if (amount === undefined || amount === null || isNaN(Number(amount))) {
      return res.status(400).json({ error: 'Valid amount is required' });
    }

    const cleanDesc = description.trim();

    try {
      await prisma.expenseMaster.upsert({
        where: { description: cleanDesc },
        update: {},
        create: { description: cleanDesc },
      });
    } catch (e) {
      // Ignore
    }

    const updatedExpense = await prisma.expense.update({
      where: { id },
      data: {
        date: date ? new Date(date) : undefined,
        description: cleanDesc,
        amount: Number(amount),
        notes: notes !== undefined ? (notes ? notes.trim() : null) : undefined,
        paymentType: paymentType || undefined,
        companyId: companyId !== undefined ? (companyId || null) : undefined,
      },
    });

    res.json(updatedExpense);
  } catch (error) {
    console.error('Error updating expense:', error);
    res.status(500).json({ error: 'Failed to update expense' });
  }
});

// DELETE expense
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await prisma.$transaction(async (tx) => {
      await tx.cashLedger.deleteMany({
        where: { expenseId: id },
      });
      await tx.expense.delete({
        where: { id },
      });
    });
    res.status(204).send();
  } catch (error) {
    console.error('Error deleting expense:', error);
    res.status(500).json({ error: 'Failed to delete expense' });
  }
});

export default router;
