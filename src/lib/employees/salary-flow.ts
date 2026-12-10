/**
 * The one way a salary is paid, worked out with no database and no React (tested by scripts/verify-employee-profile.mjs).
 *
 * A salary is paid from the month's payroll: the month is prepared (every active employee with a salary), reviewed,
 * approved and posted (the salary becomes a debt to the employee in the books), then each employee's line is paid
 * from a cash box. Paying from the line is what keeps a salary from being paid twice and makes it appear in the
 * employee's statement, the payroll register, the cash box and the journal at once.
 *
 * Months are "YYYY-MM".
 */
import { MONEY_EPSILON, preferredCashboxId, roundMoney } from '../utils';
import { monthKeyOf, shiftMonthKey } from './employee-profile';
import type { PayrollAdvance, PayrollRunLine, PayrollRunStatus } from '../db/payroll-queries';

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

type RunLike = { id: string; period_month: string; status: PayrollRunStatus };
type LineLike = Pick<PayrollRunLine, 'id' | 'period_month' | 'run_status' | 'net' | 'paid' | 'outstanding'>;

// ── Which month to pay ──────────────────────────────────────────────────────

/**
 * The month a «صرف راتب» starts on for one employee:
 *  1. the oldest posted month that still owes them something;
 *  2. else the oldest month that was started and not finished (prepared or approved, not posted);
 *  3. else the month after the last posted one, when that is not in the future;
 *  4. else this month.
 */
export function suggestedPayMonth(input: { runs: readonly RunLike[]; lines: readonly LineLike[]; today: string }): string {
  const current = monthKeyOf(input.today);
  const owed = input.lines
    .filter((l) => l.run_status === 'POSTED' && num(l.outstanding) > MONEY_EPSILON)
    .map((l) => monthKeyOf(l.period_month))
    .sort();
  if (owed[0]) return owed[0];
  const unfinished = input.runs
    .filter((r) => r.status !== 'POSTED' && monthKeyOf(r.period_month) <= current)
    .map((r) => monthKeyOf(r.period_month))
    .sort();
  if (unfinished[0]) return unfinished[0];
  const posted = input.runs
    .filter((r) => r.status === 'POSTED')
    .map((r) => monthKeyOf(r.period_month))
    .sort();
  const last = posted[posted.length - 1];
  if (last && last < current) return shiftMonthKey(last, 1);
  return current;
}

/** The months offered in the dialog: the two before this one, this one, and any month that still owes money; oldest first. */
export function payMonthChoices(input: { runs: readonly RunLike[]; lines: readonly LineLike[]; today: string }): string[] {
  const current = monthKeyOf(input.today);
  const keys = new Set<string>([shiftMonthKey(current, -2), shiftMonthKey(current, -1), current, suggestedPayMonth(input)]);
  for (const l of input.lines) if (l.run_status === 'POSTED' && num(l.outstanding) > MONEY_EPSILON) keys.add(monthKeyOf(l.period_month));
  return [...keys].filter(Boolean).sort();
}

// ── Where that month stands for the employee ────────────────────────────────

export type SalaryPayState<L extends LineLike = LineLike> =
  /** the month is posted and something is left to pay on the employee's line */
  | { kind: 'pay'; month: string; line: L }
  /** the month is posted and the employee's line is paid in full */
  | { kind: 'paid'; month: string; line: L }
  /** the month is posted without this employee (added later, no salary then, or inactive) */
  | { kind: 'not_in_run'; month: string }
  /** the month is not posted yet: it has to be prepared (or prepared again), approved and posted first */
  | { kind: 'finish'; month: string; status: PayrollRunStatus | null; inRun: boolean };

export function salaryPayState<L extends LineLike>(input: { month: string; runs: readonly RunLike[]; lines: readonly L[] }): SalaryPayState<L> {
  const month = monthKeyOf(input.month);
  const run = input.runs.find((r) => monthKeyOf(r.period_month) === month) ?? null;
  const line = input.lines.find((l) => monthKeyOf(l.period_month) === month) ?? null;
  if (run?.status === 'POSTED') {
    if (!line) return { kind: 'not_in_run', month };
    return num(line.outstanding) > MONEY_EPSILON ? { kind: 'pay', month, line } : { kind: 'paid', month, line };
  }
  return { kind: 'finish', month, status: run?.status ?? null, inRun: Boolean(line) };
}

/**
 * The database steps that finish a month before its salaries can be paid, in order. A draft that is out of date,
 * or a month never prepared, is prepared again first; an approved month that is still current only needs posting.
 */
export function finishSteps(status: PayrollRunStatus | null, stale: boolean): Array<'prepare' | 'approve' | 'post'> {
  if (status === 'POSTED') return [];
  if (status === 'APPROVED' && !stale) return ['post'];
  if (status === 'DRAFT' && !stale) return ['approve', 'post'];
  return ['prepare', 'approve', 'post'];
}

// ── Last salary paid: see lastPaidOf in employee-profile (the directory and the profile share it) ──

export { lastPaidOf, type LastPaid } from './employee-profile';

// ── How the salary is paid ──────────────────────────────────────────────────

export type PayMethodKind = 'CASH' | 'TRANSFER' | 'CHEQUE' | 'CARD';

/** An employee is paid by bank when their file holds an account number or an IBAN. */
export function paysByBank(details: { bank_account?: string | null; iban?: string | null } | null | undefined): boolean {
  return Boolean(details && ((details.bank_account ?? '').trim() || (details.iban ?? '').trim()));
}

/**
 * The cash box and method a payment starts with: a bank account of the mall and a transfer for an employee paid by
 * bank, the cash box and cash otherwise. The person can change both.
 */
export function paymentDefaults<B extends { id: string; kind: string; code?: string | null }>(
  boxes: readonly B[],
  byBank: boolean,
): { cashboxId: string; method: PayMethodKind } {
  if (byBank) {
    const bank = boxes.find((b) => b.kind === 'BANK');
    if (bank) return { cashboxId: bank.id, method: 'TRANSFER' };
  }
  // the same cash box every other payment starts on
  const cashboxId = preferredCashboxId(boxes);
  return { cashboxId, method: methodForCashbox(boxes.find((b) => b.id === cashboxId)?.kind) };
}

/** A payment from a bank account is a transfer, from a card account a card payment, from a cash box cash. */
export function methodForCashbox(kind: string | null | undefined): PayMethodKind {
  return kind === 'BANK' ? 'TRANSFER' : kind === 'CARD' ? 'CARD' : 'CASH';
}

// ── The employee's statement ────────────────────────────────────────────────

export type StatementEntry = {
  key: string;
  /** a calendar day, YYYY-MM-DD */
  day: string;
  type: 'salary' | 'payment' | 'advance';
  /** the payroll month the entry belongs to (salary and payment), else null */
  month: string | null;
  /** owed to the employee (a posted salary, after deductions and before the advance instalment) */
  credit: number;
  /** what the employee received (a salary payment or an advance) */
  debit: number;
  /** after this entry: positive = the mall owes the employee, negative = the employee owes the mall */
  balance: number;
  /** the advance instalment taken from this salary (shown under it) */
  instalment: number;
};

type StatementLine = Pick<PayrollRunLine, 'id' | 'period_month' | 'run_status' | 'net' | 'advance_repayment'>;
type StatementPayment = { id: string; run_line_id: string; amount: string | number; paid_on: string };
type StatementAdvance = Pick<PayrollAdvance, 'id' | 'issued_on' | 'amount' | 'status'>;

/** The last day of a month "YYYY-MM": the day a posted salary is owed in the books. */
export function monthEndDay(month: string): string {
  const key = monthKeyOf(month);
  if (!key) return '';
  const [y, m] = key.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${key}-${String(last).padStart(2, '0')}`;
}

/**
 * Every money movement between the mall and one employee, oldest first, with a running balance: each posted salary
 * (what was earned after deductions), each salary payment, each advance. The advance instalment is not a separate
 * movement: it is the part of a salary that was kept back to repay the advance, so the balance always equals what is
 * still owed on salaries less what is still owed on advances.
 */
export function buildEmployeeStatement(input: {
  lines: readonly StatementLine[];
  payments: readonly StatementPayment[];
  advances: readonly StatementAdvance[];
}): { entries: StatementEntry[]; balance: number; earned: number; received: number } {
  const monthOfLine = new Map(input.lines.map((l) => [l.id, monthKeyOf(l.period_month)]));
  const rows: Array<Omit<StatementEntry, 'balance'> & { order: number }> = [];
  for (const l of input.lines) {
    if (l.run_status !== 'POSTED') continue;
    const instalment = num(l.advance_repayment);
    const month = monthKeyOf(l.period_month);
    rows.push({ key: `salary-${l.id}`, day: monthEndDay(month), type: 'salary', month, credit: roundMoney(num(l.net) + instalment), debit: 0, instalment, order: 0 });
  }
  for (const p of input.payments) {
    rows.push({ key: `payment-${p.id}`, day: p.paid_on.slice(0, 10), type: 'payment', month: monthOfLine.get(p.run_line_id) ?? null, credit: 0, debit: roundMoney(num(p.amount)), instalment: 0, order: 1 });
  }
  for (const a of input.advances) {
    if (a.status === 'CANCELLED') continue;
    rows.push({ key: `advance-${a.id}`, day: a.issued_on.slice(0, 10), type: 'advance', month: null, credit: 0, debit: roundMoney(num(a.amount)), instalment: 0, order: 2 });
  }
  rows.sort((a, b) => a.day.localeCompare(b.day) || a.order - b.order || a.key.localeCompare(b.key));
  let balance = 0;
  let earned = 0;
  let received = 0;
  const entries = rows.map(({ order: _order, ...r }) => {
    balance = roundMoney(balance + r.credit - r.debit);
    earned += r.credit;
    received += r.debit;
    return { ...r, balance };
  });
  return { entries, balance, earned: roundMoney(earned), received: roundMoney(received) };
}
