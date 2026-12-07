import { PaymentType } from '@prisma/client';

export const getChargeDescriptionForPaymentType = (paymentType: string): string => {
  return paymentType === 'MOBILE_MONEY' ? 'Mobile Money Charge' : 'Bank Transfer Charge';
};

/**
 * Keeps CashLedger aligned with an Expense record (creating or replacing its OUT ledger entry).
 */
export async function syncExpenseCashLedger(
  tx: any,
  expense: {
    id: string;
    date: Date;
    amount: any;
    paymentType: PaymentType;
    description?: string | null;
    notes?: string | null;
  }
): Promise<void> {
  if (!expense?.id) return;

  const existingEntries = await tx.cashLedger.findMany({ where: { expenseId: expense.id } });
  for (const entry of existingEntries) {
    await tx.$queryRaw`
      UPDATE "CashLedger"
      SET "runningBalance" = "runningBalance" - ${Number(entry.amountChange)}
      WHERE CAST("paymentType" AS TEXT) = ${String(entry.paymentType)}
        AND date > ${entry.date}::TIMESTAMP
    `;
  }
  await tx.cashLedger.deleteMany({ where: { expenseId: expense.id } });

  const isCancelled =
    (expense.description || '').includes('[CANCELLED]') ||
    (expense.notes || '').includes('[CANCELLED]');
  const expAmount = Math.round((Number(expense.amount) || 0) * 100) / 100;
  if (isCancelled || expAmount <= 0) return;

  const pType = String(expense.paymentType || 'CASH');
  const currentBalanceResult: any = await tx.$queryRaw`
    SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
    FROM "CashLedger"
    WHERE CAST("paymentType" AS TEXT) = ${pType}
      AND date < ${expense.date}::TIMESTAMP
  `;
  const balanceBefore = currentBalanceResult[0]?.balance_before
    ? Number(currentBalanceResult[0].balance_before)
    : 0;
  const newRunningBalance = balanceBefore - expAmount;

  await tx.cashLedger.create({
    data: {
      date: expense.date,
      paymentType: expense.paymentType,
      sourceType: 'EXPENSE',
      amountChange: -expAmount,
      runningBalance: newRunningBalance,
      expenseId: expense.id,
    },
  });

  await tx.$queryRaw`
    UPDATE "CashLedger"
    SET "runningBalance" = "runningBalance" - ${expAmount}
    WHERE CAST("paymentType" AS TEXT) = ${pType}
      AND date > ${expense.date}::TIMESTAMP
  `;
}

export const resolveFeePaymentType = (paymentType?: string | null): 'BANK' | 'MOBILE_MONEY' | null => {
  if (paymentType === 'MOBILE_MONEY') return 'MOBILE_MONEY';
  if (paymentType === 'BANK') return 'BANK';
  return null;
};

/**
 * Ensures an expense description exists in ExpenseMaster for autocomplete.
 */
export async function ensureExpenseMasterDescription(tx: any, description: string): Promise<void> {
  try {
    await tx.expenseMaster.upsert({
      where: { description },
      update: {},
      create: { description },
    });
  } catch {
    // Ignore duplicate race errors
  }
}

/**
 * Creates a Bank Transfer Charge or Mobile Money Charge Expense linked to a Payment
 * and posts the corresponding CashLedger deduction so Cash Book & Expenses stay aligned.
 */
export async function createPaymentChargeExpense(
  tx: any,
  params: {
    date: Date;
    paymentType: string;
    chargeAmount: number;
    companyId?: string | null;
    paymentId: string;
    notesLabel: string;
  }
) {
  const feeAmount = Math.round((Number(params.chargeAmount) || 0) * 100) / 100;
  const feeType = resolveFeePaymentType(params.paymentType);
  if (feeAmount <= 0 || !feeType) return null;

  const description = getChargeDescriptionForPaymentType(feeType);
  await ensureExpenseMasterDescription(tx, description);

  const notes = `[PAY_REF:${params.paymentId}] ${params.notesLabel}`;

  const expense = await tx.expense.create({
    data: {
      date: params.date,
      description,
      amount: feeAmount,
      paymentType: feeType as PaymentType,
      companyId: params.companyId || null,
      notes,
    },
  });

  const currentBalanceResult: any = await tx.$queryRaw`
    SELECT COALESCE(SUM("amountChange"), 0) AS balance_before
    FROM "CashLedger"
    WHERE CAST("paymentType" AS TEXT) = ${feeType}
      AND date < ${params.date}::TIMESTAMP
  `;
  const balanceBefore = currentBalanceResult[0]?.balance_before
    ? Number(currentBalanceResult[0].balance_before)
    : 0;
  const newRunningBalance = balanceBefore - feeAmount;

  await tx.cashLedger.create({
    data: {
      date: params.date,
      paymentType: feeType as PaymentType,
      sourceType: 'EXPENSE',
      amountChange: -feeAmount,
      runningBalance: newRunningBalance,
      expenseId: expense.id,
    },
  });

  await tx.$queryRaw`
    UPDATE "CashLedger"
    SET "runningBalance" = "runningBalance" - ${feeAmount}
    WHERE CAST("paymentType" AS TEXT) = ${feeType}
      AND date > ${params.date}::TIMESTAMP
  `;

  return expense;
}

/**
 * Deletes, soft-cancels, or restores any auto-generated fee Expenses linked to a Payment.
 */
export async function syncPaymentChargeExpenses(
  tx: any,
  paymentId: string,
  action: 'delete' | 'cancel' | 'restore'
): Promise<void> {
  if (!paymentId) return;
  const refTag = `[PAY_REF:${paymentId}]`;
  const linkedExpenses = await tx.expense.findMany({
    where: {
      notes: { contains: refTag },
    },
  });

  for (const exp of linkedExpenses) {
    if (action === 'delete') {
      await tx.cashLedger.deleteMany({ where: { expenseId: exp.id } });
      await tx.expense.delete({ where: { id: exp.id } });
    } else if (action === 'cancel') {
      await tx.cashLedger.deleteMany({ where: { expenseId: exp.id } });
      const desc = exp.description || '';
      if (!desc.startsWith('[CANCELLED]')) {
        await tx.expense.update({
          where: { id: exp.id },
          data: { description: `[CANCELLED] ${desc}`.trim() },
        });
      }
    } else if (action === 'restore') {
      const desc = exp.description || '';
      const restoredDesc = desc.replace(/^\[CANCELLED\]\s*/, '').trim();
      if (restoredDesc !== desc) {
        await tx.expense.update({
          where: { id: exp.id },
          data: { description: restoredDesc },
        });
      }
    }
  }
}
