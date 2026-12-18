import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { syncExpenseCashLedger } from '../utils/paymentChargeExpense';

const router = Router();
const prisma = new PrismaClient();

let expenseColumnsEnsured = false;

async function ensureExpenseColumns() {
  if (expenseColumnsEnsured) return;
  try {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Expense" ADD COLUMN IF NOT EXISTS "imageUrl" TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Expense" ADD COLUMN IF NOT EXISTS "attachments" JSONB;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Expense" ADD COLUMN IF NOT EXISTS "tags" TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "ExpenseMaster" ADD COLUMN IF NOT EXISTS "imageUrl" TEXT;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "ExpenseMaster" ADD COLUMN IF NOT EXISTS "attachments" JSONB;`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "ExpenseMaster" ADD COLUMN IF NOT EXISTS "tags" TEXT;`);
    expenseColumnsEnsured = true;
  } catch (err) {
    console.error('Error ensuring Expense columns:', err);
  }
}

void ensureExpenseColumns();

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

// GET expense descriptions autocomplete options (must be defined BEFORE /:id)
router.get('/descriptions', async (req: Request, res: Response) => {
  try {
    const masterItems = await prisma.expenseMaster.findMany({
      orderBy: { description: 'asc' },
    });

    const distinctExpenses = await prisma.expense.findMany({
      select: { description: true },
      distinct: ['description'],
    });

    const seenLower = new Set<string>();
    const combined: string[] = [];

    const addOption = (raw?: string | null) => {
      const clean = (raw || '').trim();
      if (!clean || clean.startsWith('[CANCELLED]')) return;
      const lower = clean.toLowerCase();
      if (seenLower.has(lower)) return;
      seenLower.add(lower);
      combined.push(clean);
    };

    masterItems.forEach(m => addOption(m.description));
    distinctExpenses.forEach(e => addOption(e.description));

    const result = combined
      .sort((a, b) => a.localeCompare(b))
      .map(desc => ({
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

// ==================== EXPENSE MASTER CRUD (must be defined BEFORE /:id) ====================
router.get('/master', async (req: Request, res: Response) => {
  try {
    await ensureExpenseColumns();
    const { search } = req.query;
    const masterItems = await prisma.expenseMaster.findMany({
      where: search
        ? {
            description: {
              contains: String(search),
              mode: 'insensitive',
            },
          }
        : undefined,
      orderBy: { description: 'asc' },
    });

    const expenseCounts = await prisma.expense.groupBy({
      by: ['description'],
      _count: { id: true },
    });
    const countMap = new Map<string, number>();
    expenseCounts.forEach((row) => {
      if (row.description) {
        countMap.set(row.description.trim().toLowerCase(), row._count.id);
      }
    });

    const enriched = masterItems.map((item) => ({
      ...item,
      usageCount: countMap.get(item.description.trim().toLowerCase()) || 0,
    }));

    res.json(enriched);
  } catch (error) {
    console.error('Error fetching expense master list:', error);
    res.status(500).json({ error: 'Failed to fetch expense master list' });
  }
});

router.get('/master/:id', async (req: Request, res: Response) => {
  try {
    await ensureExpenseColumns();
    const { id } = req.params;
    const item = await prisma.expenseMaster.findUnique({ where: { id } });
    if (!item) {
      return res.status(404).json({ error: 'Expense master item not found' });
    }
    const usageCount = await prisma.expense.count({
      where: {
        description: {
          equals: item.description,
          mode: 'insensitive',
        },
      },
    });
    res.json({ ...item, usageCount });
  } catch (error) {
    console.error('Error fetching expense master item:', error);
    res.status(500).json({ error: 'Failed to fetch expense master item' });
  }
});

router.post('/master', async (req: Request, res: Response) => {
  try {
    await ensureExpenseColumns();
    const { description, imageUrl, attachments, tags } = req.body;
    if (!description || !String(description).trim()) {
      return res.status(400).json({ error: 'Expense type description is required' });
    }

    const cleanDesc = String(description).trim();
    const existing = await prisma.expenseMaster.findFirst({
      where: {
        description: {
          equals: cleanDesc,
          mode: 'insensitive',
        },
      },
    });

    if (existing) {
      return res.status(409).json({ error: `"${existing.description}" already exists in Expense Master` });
    }

    const created = await prisma.expenseMaster.create({
      data: {
        description: cleanDesc,
      },
    });

    res.status(201).json({ ...created, usageCount: 0 });
  } catch (error) {
    console.error('Error creating expense master item:', error);
    res.status(500).json({ error: 'Failed to create expense master item' });
  }
});

router.put('/master/:id', async (req: Request, res: Response) => {
  try {
    await ensureExpenseColumns();
    const { id } = req.params;
    const { description, imageUrl, attachments, tags } = req.body;
    if (!description || !String(description).trim()) {
      return res.status(400).json({ error: 'Expense type description is required' });
    }

    const existing = await prisma.expenseMaster.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Expense master item not found' });
    }

    const cleanDesc = String(description).trim();
    const duplicate = await prisma.expenseMaster.findFirst({
      where: {
        id: { not: id },
        description: {
          equals: cleanDesc,
          mode: 'insensitive',
        },
      },
    });
    if (duplicate) {
      return res.status(409).json({ error: `"${duplicate.description}" already exists in Expense Master` });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const master = await tx.expenseMaster.update({
        where: { id },
        data: {
          description: cleanDesc,
          imageUrl: imageUrl !== undefined ? (imageUrl || null) : undefined,
          attachments: attachments !== undefined ? attachments : undefined,
          tags: tags !== undefined ? (tags || null) : undefined,
        },
      });

      if (existing.description !== cleanDesc) {
        await tx.expense.updateMany({
          where: { description: existing.description },
          data: { description: cleanDesc },
        });
      }

      return master;
    });

    res.json(updated);
  } catch (error) {
    console.error('Error updating expense master item:', error);
    res.status(500).json({ error: 'Failed to update expense master item' });
  }
});

router.delete('/master/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await prisma.expenseMaster.delete({ where: { id } });
    res.status(204).send();
  } catch (error) {
    console.error('Error deleting expense master item:', error);
    res.status(500).json({ error: 'Failed to delete expense master item' });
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
      data: {
        description: cleanDesc,
      },
    });

    res.status(201).json({ id: created.description, description: created.description, name: created.description });
  } catch (error) {
    console.error('Error creating expense description:', error);
    res.status(500).json({ error: 'Failed to create expense description' });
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

// POST new expense
router.post('/', async (req: Request, res: Response) => {
  try {
    await ensureExpenseColumns();
    const { date, description, amount, notes, paymentType, companyId, paymentAccountId, imageUrl, attachments, tags } = req.body;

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
          paymentAccountId: paymentAccountId || null,
          companyId: companyId || null,
          imageUrl: imageUrl || null,
          attachments: attachments ?? null,
          tags: tags ?? null,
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
    await ensureExpenseColumns();
    const { id } = req.params;
    const { date, description, amount, notes, paymentType, companyId, paymentAccountId, imageUrl, attachments, tags } = req.body;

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

    const updatedExpense = await prisma.$transaction(async (tx) => {
      const exp = await tx.expense.update({
        where: { id },
        data: {
          date: date ? new Date(date) : undefined,
          description: cleanDesc,
          amount: Number(amount),
          notes: notes !== undefined ? (notes ? notes.trim() : null) : undefined,
          paymentType: paymentType || undefined,
          paymentAccountId: paymentAccountId !== undefined ? (paymentAccountId || null) : undefined,
          companyId: companyId !== undefined ? (companyId || null) : undefined,
          imageUrl: imageUrl !== undefined ? (imageUrl || null) : undefined,
          attachments: attachments !== undefined ? attachments : undefined,
          tags: tags !== undefined ? (tags || null) : undefined,
        },
      });
      await syncExpenseCashLedger(tx, exp);
      return exp;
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
