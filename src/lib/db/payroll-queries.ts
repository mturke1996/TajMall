"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { qk } from "@/lib/db/queries";
import { invalidateMoneyQueries } from "@/lib/db/invalidate";
import { fetchAllPages } from "@/lib/db/fetch-all";
import { NEEDS_DB_UPDATE, friendlyError } from "@/lib/user-messages";
import { libyaDateParts } from "@/lib/utils";

/**
 * Payroll read models and actions (migration 080).
 * Every write goes through a SECURITY DEFINER function, so the screens never insert rows directly:
 * the database checks the role, the period and the amounts, and writes the audit log.
 */

export type PayrollRunStatus = "DRAFT" | "APPROVED" | "POSTED";
export type PayrollAdjustmentKind = "BONUS" | "OVERTIME" | "ABSENCE" | "PENALTY" | "OTHER_DEDUCTION";
export type PayrollAdjustmentStatus = "DRAFT" | "APPROVED" | "CANCELLED";
export type PayrollAdvanceStatus = "OPEN" | "SETTLED" | "CANCELLED";

export type PayrollSalaryStructure = {
  id: string;
  employee_id: string;
  effective_from: string;
  base_salary: string;
  housing_allowance: string;
  transport_allowance: string;
  other_allowance: string;
  notes: string | null;
  created_at: string;
};

export type PayrollRun = {
  id: string;
  period_month: string;
  status: PayrollRunStatus;
  prepared_at: string | null;
  approved_at: string | null;
  posted_at: string | null;
  journal_entry_id: string | null;
  notes: string | null;
};

/**
 * A run line as the status view returns it. The salary breakdown (and the plan and adjustment ids)
 * is null for roles that may pay but not manage payroll (cashier); net, paid and outstanding are
 * always present.
 */
export type PayrollRunLine = {
  id: string;
  run_id: string;
  employee_id: string;
  employee_name: string;
  job_title: string | null;
  department: string | null;
  period_month: string;
  run_status: PayrollRunStatus;
  base_salary: string | null;
  allowances: string | null;
  bonuses: string | null;
  overtime: string | null;
  absence_deduction: string | null;
  penalties: string | null;
  other_deductions: string | null;
  advance_repayment: string | null;
  /** The approved adjustments this line counted. */
  adjustment_ids: string[] | null;
  gross: string | null;
  net: string;
  paid: string;
  outstanding: string;
};

export type PayrollAdjustment = {
  id: string;
  employee_id: string;
  period_month: string;
  kind: PayrollAdjustmentKind;
  amount: string;
  days: string | null;
  reason: string;
  status: PayrollAdjustmentStatus;
  decided_at: string | null;
  decision_note: string | null;
  run_id: string | null;
  created_at: string;
};

export type PayrollAdvance = {
  id: string;
  employee_id: string;
  employee_name: string;
  issued_on: string;
  amount: string;
  installments: number;
  installment_amount: string;
  reason: string;
  cashbox_id: string;
  status: PayrollAdvanceStatus;
  cancel_reason: string | null;
  repaid: string;
  remaining: string;
  created_at: string;
};

export const ADJUSTMENT_KIND_LABEL: Record<PayrollAdjustmentKind, string> = {
  BONUS: "مكافأة",
  OVERTIME: "عمل إضافي",
  ABSENCE: "خصم غياب",
  PENALTY: "جزاء",
  OTHER_DEDUCTION: "خصم آخر",
};

/** Bonuses and overtime add to the salary; everything else reduces it. */
export const ADJUSTMENT_IS_ADDITION: Record<PayrollAdjustmentKind, boolean> = {
  BONUS: true,
  OVERTIME: true,
  ABSENCE: false,
  PENALTY: false,
  OTHER_DEDUCTION: false,
};

/** Where a month's payroll stands, in the words of its steps: prepared and under review, approved, posted. */
export const RUN_STATUS_LABEL: Record<PayrollRunStatus, string> = {
  DRAFT: "قيد المراجعة",
  APPROVED: "معتمد، لم يُرحَّل",
  POSTED: "مُرحَّل",
};

export const ADJUSTMENT_STATUS_LABEL: Record<PayrollAdjustmentStatus, string> = {
  DRAFT: "بانتظار الاعتماد",
  APPROVED: "معتمدة",
  CANCELLED: "ملغاة",
};

export const ADVANCE_STATUS_LABEL: Record<PayrollAdvanceStatus, string> = {
  OPEN: "قائمة",
  SETTLED: "مسدّدة",
  CANCELLED: "ملغاة",
};

export const pqk = {
  all: ["payroll"] as const,
  structures: ["payroll", "structures"] as const,
  runs: ["payroll", "runs"] as const,
  runLines: (runId: string | null) => ["payroll", "run_lines", runId ?? "none"] as const,
  employeeLines: (employeeId: string) => ["payroll", "employee_lines", employeeId] as const,
  adjustments: (month: string | null) => ["payroll", "adjustments", month ?? "ALL"] as const,
  employeeAdjustments: (employeeId: string) => ["payroll", "adjustments", "employee", employeeId] as const,
  employeeStructures: (employeeId: string) => ["payroll", "structures", "employee", employeeId] as const,
  employeeAdvances: (employeeId: string) => ["payroll", "advances", "employee", employeeId] as const,
  advances: ["payroll", "advances"] as const,
  runDifferences: (runId: string | null) => ["payroll", "run_differences", runId ?? "none"] as const,
  postedLines: ["payroll", "posted_lines"] as const,
  employeePayments: (employeeId: string) => ["payroll", "payments", "employee", employeeId] as const,
  pendingAdjustments: ["payroll", "adjustments", "pending"] as const,
};

type PgError = { code?: string; message?: string };

/**
 * True when the payroll tables or functions are not in the database yet (migration 080 not applied).
 * PostgREST answers PGRST205 for an unknown table/view and PGRST202 for an unknown function.
 */
export function isPayrollSchemaMissing(error: unknown): boolean {
  const code = (error as PgError | null)?.code;
  return code === "PGRST205" || code === "PGRST202" || code === "42P01" || code === "42883";
}

/**
 * One plain Arabic sentence for a failed read or write. The database's own rules already speak Arabic and are kept
 * as they are; a missing table says the database needs an update (never a migration number).
 */
export function payrollErrorMessage(error: unknown): string {
  if (isPayrollSchemaMissing(error)) return NEEDS_DB_UPDATE;
  return friendlyError(error, "تعذّر تنفيذ العملية. حاول مرة أخرى.");
}

/** Retrying a missing table only delays the notice. */
const noRetryWhenMissing = (count: number, error: unknown) => !isPayrollSchemaMissing(error) && count < 2;

export function usePayrollStructures() {
  return useQuery<PayrollSalaryStructure[]>({
    queryKey: pqk.structures,
    retry: noRetryWhenMissing,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from("payroll_salary_structures")
        .select("*")
        .order("effective_from", { ascending: false });
      if (error) throw error;
      return (data as PayrollSalaryStructure[]) ?? [];
    },
  });
}

export function usePayrollRuns() {
  return useQuery<PayrollRun[]>({
    queryKey: pqk.runs,
    retry: noRetryWhenMissing,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from("payroll_runs")
        .select("*")
        .order("period_month", { ascending: false });
      if (error) throw error;
      return (data as PayrollRun[]) ?? [];
    },
  });
}

export function usePayrollRunLines(runId: string | null) {
  return useQuery<PayrollRunLine[]>({
    queryKey: pqk.runLines(runId),
    enabled: Boolean(runId),
    retry: noRetryWhenMissing,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from("payroll_run_lines_status")
        .select("*")
        .eq("run_id", runId!)
        .order("employee_name", { ascending: true });
      if (error) throw error;
      return (data as PayrollRunLine[]) ?? [];
    },
  });
}

/** Every payroll line of one employee, newest month first — the employee's pay history. */
export function useEmployeePayrollLines(employeeId: string | null) {
  return useQuery<PayrollRunLine[]>({
    queryKey: pqk.employeeLines(employeeId ?? "none"),
    enabled: Boolean(employeeId),
    retry: noRetryWhenMissing,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from("payroll_run_lines_status")
        .select("*")
        .eq("employee_id", employeeId!)
        .order("period_month", { ascending: false });
      if (error) throw error;
      return (data as PayrollRunLine[]) ?? [];
    },
  });
}

export function usePayrollAdjustments(month: string | null) {
  return useQuery<PayrollAdjustment[]>({
    queryKey: pqk.adjustments(month),
    retry: noRetryWhenMissing,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      // page by page: PostgREST stops at 1000 rows, and every adjustment counts in the month's totals
      return fetchAllPages<PayrollAdjustment>((from, to) => {
        let q = supabase
          .from("payroll_adjustments")
          .select("*")
          .order("created_at", { ascending: false })
          .order("id", { ascending: true });
        if (month) q = q.eq("period_month", month);
        return q.range(from, to);
      });
    },
  });
}

export function usePayrollAdvances(enabled = true) {
  return useQuery<PayrollAdvance[]>({
    queryKey: pqk.advances,
    enabled,
    retry: noRetryWhenMissing,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      return fetchAllPages<PayrollAdvance>((from, to) =>
        supabase
          .from("payroll_advances_status")
          .select("*")
          .order("issued_on", { ascending: false })
          .order("id", { ascending: true })
          .range(from, to),
      );
    },
  });
}

/** One employee's rows only — the pay file never downloads the whole company's payroll. */
function useEmployeeRows<T>(table: string, employeeId: string | null, key: readonly unknown[], order: string) {
  return useQuery<T[]>({
    queryKey: key,
    enabled: Boolean(employeeId),
    retry: noRetryWhenMissing,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from(table)
        .select("*")
        .eq("employee_id", employeeId!)
        .order(order, { ascending: false });
      if (error) throw error;
      return (data as T[]) ?? [];
    },
  });
}

export function useEmployeeSalaryStructures(employeeId: string | null) {
  return useEmployeeRows<PayrollSalaryStructure>(
    "payroll_salary_structures", employeeId, pqk.employeeStructures(employeeId ?? "none"), "effective_from");
}

export function useEmployeeAdjustments(employeeId: string | null) {
  return useEmployeeRows<PayrollAdjustment>(
    "payroll_adjustments", employeeId, pqk.employeeAdjustments(employeeId ?? "none"), "created_at");
}

export function useEmployeeAdvances(employeeId: string | null) {
  return useEmployeeRows<PayrollAdvance>(
    "payroll_advances_status", employeeId, pqk.employeeAdvances(employeeId ?? "none"), "issued_on");
}

/**
 * Every posted payroll line of every employee, oldest month first: what the employees directory reads for «المستحق
 * الآن» (lines with something left to pay) and «آخر راتب صُرف». A small business has a few lines a month, so all of
 * them are read. Managers and cashiers only (the view returns nothing to other roles), so pass `enabled: false` for
 * them rather than showing an empty answer.
 */
export function usePostedPayrollLines(enabled = true) {
  return useQuery<PayrollRunLine[]>({
    queryKey: pqk.postedLines,
    enabled,
    retry: noRetryWhenMissing,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      return fetchAllPages<PayrollRunLine>((from, to) =>
        supabase
          .from("payroll_run_lines_status")
          .select("*")
          .eq("run_status", "POSTED")
          .order("period_month", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to),
      );
    },
  });
}

export type PayrollPayment = {
  id: string;
  run_line_id: string;
  transaction_id: string | null;
  amount: string;
  paid_on: string;
  cashbox_id: string | null;
  created_at: string;
};

/** The salary payments of one employee (one row per payment of a payroll line), for the employee's statement. */
export function useEmployeePayrollPayments(employeeId: string | null, lineIds: readonly string[]) {
  const ids = [...lineIds].sort();
  return useQuery<PayrollPayment[]>({
    queryKey: [...pqk.employeePayments(employeeId ?? "none"), ids.join(",")],
    enabled: Boolean(employeeId),
    retry: noRetryWhenMissing,
    queryFn: async () => {
      if (ids.length === 0) return [];
      const supabase = createSupabaseBrowserClient();
      return fetchAllPages<PayrollPayment>((from, to) =>
        supabase
          .from("payroll_payments")
          .select("id, run_line_id, transaction_id, amount, paid_on, cashbox_id, created_at")
          .in("run_line_id", ids)
          .order("paid_on", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to),
      );
    },
  });
}

/** Bonuses and deductions still waiting for approval, for all employees (the directory's «بانتظار الاعتماد» chip). */
export function usePendingPayrollAdjustments(enabled = true) {
  return useQuery<PayrollAdjustment[]>({
    queryKey: pqk.pendingAdjustments,
    enabled,
    retry: noRetryWhenMissing,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      return fetchAllPages<PayrollAdjustment>((from, to) =>
        supabase
          .from("payroll_adjustments")
          .select("*")
          .eq("status", "DRAFT")
          .order("created_at", { ascending: false })
          .order("id", { ascending: true })
          .range(from, to),
      );
    },
  });
}

/**
 * How many employees' lines no longer match the data (0 = current). The database refuses to approve
 * or post a run that is not current; this lets the screen say so before anyone clicks.
 */
export function usePayrollRunDifferences(runId: string | null, enabled: boolean) {
  return useQuery<number>({
    queryKey: pqk.runDifferences(runId),
    enabled: Boolean(runId) && enabled,
    retry: noRetryWhenMissing,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc("payroll_run_differences", { p_run_id: runId });
      if (error) throw error;
      return Number(data) || 0;
    },
  });
}

/**
 * One mutation hook per database function. Payroll actions touch cash, the ledger and the
 * employee summary, so a success refreshes all of them.
 */
function usePayrollRpc<TArgs, TResult = unknown>(fn: string, toParams: (args: TArgs) => Record<string, unknown>) {
  const qc = useQueryClient();
  return useMutation<TResult, unknown, TArgs>({
    mutationFn: async (args) => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc(fn, toParams(args));
      if (error) throw error;
      return data as TResult;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: pqk.all });
      qc.invalidateQueries({ queryKey: qk.employees });
      // posting and paying payroll write journal entries and cash movements
      invalidateMoneyQueries(qc);
    },
  });
}

export type SetSalaryInput = {
  employeeId: string;
  effectiveFrom: string;
  base: number;
  housing: number;
  transport: number;
  other: number;
  notes?: string;
};

export function useSetSalaryStructure() {
  return usePayrollRpc<SetSalaryInput, string>("payroll_set_salary", (a) => ({
    p_employee_id: a.employeeId,
    p_effective_from: a.effectiveFrom,
    p_base: a.base,
    p_housing: a.housing,
    p_transport: a.transport,
    p_other: a.other,
    p_notes: a.notes ?? null,
  }));
}

export type AddAdjustmentInput = {
  employeeId: string;
  month: string;
  kind: PayrollAdjustmentKind;
  amount: number;
  reason: string;
  days?: number | null;
};

export function useAddPayrollAdjustment() {
  return usePayrollRpc<AddAdjustmentInput, string>("payroll_add_adjustment", (a) => ({
    p_employee_id: a.employeeId,
    p_month: a.month,
    p_kind: a.kind,
    p_amount: a.amount,
    p_reason: a.reason,
    p_days: a.days ?? null,
  }));
}

export function useDecidePayrollAdjustment() {
  return usePayrollRpc<{ id: string; approve: boolean; note?: string }>("payroll_decide_adjustment", (a) => ({
    p_adjustment_id: a.id,
    p_approve: a.approve,
    p_note: a.note ?? null,
  }));
}

export type IssueAdvanceInput = {
  employeeId: string;
  amount: number;
  installments: number;
  cashboxId: string;
  issuedOn: string;
  reason: string;
};

export function useIssuePayrollAdvance() {
  return usePayrollRpc<IssueAdvanceInput, string>("payroll_issue_advance", (a) => ({
    p_employee_id: a.employeeId,
    p_amount: a.amount,
    p_installments: a.installments,
    p_cashbox_id: a.cashboxId,
    p_issued_on: a.issuedOn,
    p_reason: a.reason,
  }));
}

export function useCancelPayrollAdvance() {
  return usePayrollRpc<{ id: string; reason: string }>("payroll_cancel_advance", (a) => ({
    p_advance_id: a.id,
    p_reason: a.reason,
  }));
}

export type PreparedRunSummary = {
  run_id: string;
  month: string;
  employees: number;
  gross: number;
  net: number;
  advance_repayment: number;
};

export function usePreparePayrollRun() {
  return usePayrollRpc<{ month: string }, PreparedRunSummary>("payroll_prepare_run", (a) => ({ p_month: a.month }));
}

export function useReversePayrollRun() {
  return usePayrollRpc<{ runId: string; reason: string }>("payroll_reverse_run", (a) => ({
    p_run_id: a.runId,
    p_reason: a.reason,
  }));
}

export type PayLineInput = {
  lineId: string;
  amount: number;
  cashboxId: string;
  paidOn: string;
  method: "CASH" | "TRANSFER" | "CHEQUE" | "CARD";
};

export function usePayPayrollLine() {
  return usePayrollRpc<PayLineInput, string>("payroll_pay_line", (a) => ({
    p_line_id: a.lineId,
    p_amount: a.amount,
    p_cashbox_id: a.cashboxId,
    p_paid_on: a.paidOn,
    p_method: a.method,
  }));
}

export type PayManyResult = { lineId: string; ok: boolean; message?: string };

/**
 * Pays several lines one after another (each through payroll_pay_line, with all its checks) and
 * refreshes the cached data once at the end instead of after every employee.
 */
export function usePayPayrollLines() {
  const qc = useQueryClient();
  return useMutation<
    PayManyResult[],
    unknown,
    { lines: Array<{ lineId: string; amount: number }>; cashboxId: string; paidOn: string; method: PayLineInput["method"]; onProgress?: (done: number) => void }
  >({
    mutationFn: async ({ lines, cashboxId, paidOn, method, onProgress }) => {
      const supabase = createSupabaseBrowserClient();
      const results: PayManyResult[] = [];
      for (const line of lines) {
        const { error } = await supabase.rpc("payroll_pay_line", {
          p_line_id: line.lineId,
          p_amount: line.amount,
          p_cashbox_id: cashboxId,
          p_paid_on: paidOn,
          p_method: method,
        });
        results.push(error ? { lineId: line.lineId, ok: false, message: payrollErrorMessage(error) } : { lineId: line.lineId, ok: true });
        onProgress?.(results.length);
      }
      return results;
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: pqk.all });
      invalidateMoneyQueries(qc);
    },
  });
}

export type FinishMonthStep = "prepare" | "approve" | "post";

/**
 * Finishes a payroll month so its salaries can be paid: prepares it (again), approves it and posts it, in that
 * order, each step through its own database function with all its checks. `steps` says where to start (see
 * `finishSteps`); `runId` is needed when it does not start by preparing. Stops at the first refusal and says which
 * step it was, so the screen can tell the person what was done and what was not.
 */
export function useFinishPayrollMonth() {
  const qc = useQueryClient();
  return useMutation<{ runId: string; done: FinishMonthStep[] }, FinishMonthError, { month: string; runId: string | null; steps: FinishMonthStep[] }>({
    mutationFn: async ({ month, runId, steps }) => {
      const supabase = createSupabaseBrowserClient();
      let id = runId;
      const done: FinishMonthStep[] = [];
      for (const step of steps) {
        if (step === "prepare") {
          const { data, error } = await supabase.rpc("payroll_prepare_run", { p_month: month });
          if (error) throw new FinishMonthError(step, done, error);
          id = (data as PreparedRunSummary | null)?.run_id ?? id;
        } else {
          if (!id) throw new FinishMonthError(step, done, new Error("كشف الشهر غير موجود. جهّز رواتب الشهر أولاً."));
          const fn = step === "approve" ? "payroll_approve_run" : "payroll_post_run";
          const { error } = await supabase.rpc(fn, { p_run_id: id });
          if (error) throw new FinishMonthError(step, done, error);
        }
        done.push(step);
      }
      if (!id) throw new FinishMonthError("prepare", done, new Error("كشف الشهر غير موجود."));
      return { runId: id, done };
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: pqk.all });
      qc.invalidateQueries({ queryKey: qk.employees });
      invalidateMoneyQueries(qc);
    },
  });
}

const STEP_LABEL: Record<FinishMonthStep, string> = { prepare: "تجهيز الرواتب", approve: "الاعتماد", post: "الترحيل" };

/** A step of finishing a month that the database refused, with the steps already done before it. */
export class FinishMonthError extends Error {
  readonly step: FinishMonthStep;
  readonly done: readonly FinishMonthStep[];
  readonly reason: unknown;

  constructor(step: FinishMonthStep, done: readonly FinishMonthStep[], reason: unknown) {
    super(payrollErrorMessage(reason));
    this.name = "FinishMonthError";
    this.step = step;
    this.done = [...done];
    this.reason = reason;
  }

  /** «توقف عند الاعتماد: …» plus what was already done, in one sentence. */
  describe(): string {
    const before = this.done.length ? ` تمّ قبل ذلك: ${this.done.map((d) => STEP_LABEL[d]).join(" ثم ")}.` : "";
    return `توقف عند ${STEP_LABEL[this.step]}: ${this.message}${before}`;
  }
}

/** The structure in force for a month: the latest one that starts on or before the month's end. */
export function structureForMonth(
  structures: PayrollSalaryStructure[],
  employeeId: string,
  month: string,
): PayrollSalaryStructure | null {
  const monthStart = `${month}-01`;
  return (
    structures
      .filter((s) => s.employee_id === employeeId && s.effective_from <= monthStart)
      .sort((a, b) => b.effective_from.localeCompare(a.effective_from))[0] ?? null
  );
}

export function structureTotal(s: PayrollSalaryStructure | null): number {
  if (!s) return 0;
  return (
    Number(s.base_salary) + Number(s.housing_allowance) + Number(s.transport_allowance) + Number(s.other_allowance)
  );
}

/** The month it is now in Libya ("YYYY-MM"), whatever time zone the device is set to. */
export function currentMonthKey(d = new Date()): string {
  const { year, month } = libyaDateParts(d);
  return `${year}-${String(month).padStart(2, "0")}`;
}

export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
