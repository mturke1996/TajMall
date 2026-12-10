'use client';

import { useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import Link from 'next/link';
import { Check, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Callout } from '@/components/people';
import { FIELD_HEIGHT, NativeSelect, SummaryBox } from '@/components/employees/form-parts';
import { SheetDialog } from '@/components/employees/sheet-dialog';
import { Amount, FormField } from '@/components/payroll/payroll-ui';
import { PaymentFields, usePaymentValues } from '@/components/payroll/payroll-dialogs';
import { useEmployeeDetails } from '@/lib/db/leave-queries';
import {
  isPayrollSchemaMissing,
  payrollErrorMessage,
  useEmployeePayrollLines,
  useEmployeeSalaryStructures,
  useFinishPayrollMonth,
  usePayPayrollLine,
  usePayrollRunDifferences,
  usePayrollRuns,
  FinishMonthError,
  type PayrollRun,
  type PayrollRunLine,
} from '@/lib/db/payroll-queries';
import { structureInForce, structureTotalOf } from '@/lib/employees/employee-profile';
import { finishSteps, monthEndDay, payMonthChoices, paysByBank, salaryPayState, suggestedPayMonth } from '@/lib/employees/salary-flow';
import { leavePowers } from '@/lib/leave';
import { usePermission } from '@/lib/supabase/use-permission';
import { NEEDS_DB_UPDATE } from '@/lib/user-messages';
import { MONEY_EPSILON, formatMonthKeyAr, parseAmountInput, roundMoney, todayISODate } from '@/lib/utils';

export type PaySalaryEmployee = {
  id: string;
  name: string;
  job_title: string | null;
  hire_date: string | null;
  /** false: the employee left; the dialog still pays what is owed from posted months */
  is_active?: boolean;
};

const num = (v: string | number | null | undefined) => Number(v) || 0;
const NO_LINES: PayrollRunLine[] = [];
const NO_RUNS: PayrollRun[] = [];

const STEP_TEXT = {
  prepare: 'تجهيز رواتب الشهر لكل الموظفين النشطين',
  approve: 'اعتماد الرواتب',
  post: 'ترحيل الرواتب إلى الدفاتر (تُسجَّل مستحقة للموظفين)',
} as const;

/**
 * «صرف راتب» for one employee, the only way a salary is paid from a profile or the list. It pays the employee's line
 * of the month's payroll, so the same salary can never be paid twice and every payment shows in the employee's
 * statement, the payroll register, the cash box and the journal.
 *
 * When the month is not posted yet, the dialog says so and finishes it first in plain steps (prepare, approve,
 * post) for whoever may; the payment form follows on the same screen. A role that may not finish the month is told
 * who does it.
 */
export function PaySalaryDialog({
  employee,
  open,
  onOpenChange,
  initialLine,
  returnFocusTo,
}: {
  employee: PaySalaryEmployee | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** a posted line to start on (the oldest one still owed, from the list) */
  initialLine?: PayrollRunLine | null;
  returnFocusTo?: RefObject<HTMLElement | null>;
}) {
  const { role, can, loading: roleLoading } = usePermission();
  const powers = leavePowers(role);
  const canManage = !roleLoading && powers.canManage;
  const canApprove = !roleLoading && powers.canApprove;
  const canPay = !roleLoading && can('expense.create');
  const today = useMemo(() => todayISODate(), []);
  const id = open && employee ? employee.id : null;

  const runs = usePayrollRuns();
  const lines = useEmployeePayrollLines(id);
  const details = useEmployeeDetails(id, canManage);
  const structures = useEmployeeSalaryStructures(canManage ? id : null);
  const finish = useFinishPayrollMonth();
  const pay = usePayPayrollLine();

  const runRows = runs.data ?? NO_RUNS;
  const lineRows = lines.data ?? NO_LINES;
  const choices = useMemo(() => payMonthChoices({ runs: runRows, lines: lineRows, today }), [runRows, lineRows, today]);
  const suggested = useMemo(() => suggestedPayMonth({ runs: runRows, lines: lineRows, today }), [runRows, lineRows, today]);

  // a fresh dialog every time it opens, on the line the caller asked for or the month that is due
  const [picked, setPicked] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setPicked(initialLine ? initialLine.period_month.slice(0, 7) : null);
      setError(null);
    }
  }
  const month = picked ?? suggested;
  const state = salaryPayState({ month, runs: runRows, lines: lineRows });
  const run = runRows.find((r) => r.period_month.slice(0, 7) === month) ?? null;
  const staleQuery = usePayrollRunDifferences(run?.id ?? null, open && canManage && state.kind === 'finish' && run !== null);
  const stale = (staleQuery.data ?? 0) > 0;
  const steps = state.kind === 'finish' ? finishSteps(state.status, stale) : [];

  const { cashboxes, values, setValues } = usePaymentValues(open, paysByBank(details.data));

  // the amount starts at what is left on the line, each time a new line is shown
  const payLine = state.kind === 'pay' ? state.line : null;
  const [shownLine, setShownLine] = useState<string | null>(null);
  const lineKey = open && payLine ? payLine.id : null;
  if (lineKey !== shownLine) {
    setShownLine(lineKey);
    if (payLine) setAmount(String(roundMoney(num(payLine.outstanding))));
  }

  // can this employee be in the month at all: a salary in force and hired by its end
  const inForce = structureInForce(structures.data ?? [], month);
  const hiredLater = Boolean(employee?.hire_date && employee.hire_date.slice(0, 10) > monthEndDay(month));
  const inactive = employee?.is_active === false;
  const knowsSalary = canManage && structures.isSuccess;
  const blockedReason =
    state.kind !== 'finish'
      ? null
      : inactive
        ? 'الموظف غير نشط، فلا يدخل رواتب الأشهر التي لم تُرحَّل بعد.'
        : hiredLater
          ? `تاريخ تعيين الموظف بعد ${formatMonthKeyAr(month)}، فلا راتب له في هذا الشهر.`
          : knowsSalary && !inForce
            ? 'لم يُحدَّد راتب لهذا الموظف في هذا الشهر. حدّده من ملف الموظف أولاً.'
            : null;

  const missing = isPayrollSchemaMissing(runs.error) || isPayrollSchemaMissing(lines.error);
  const loading = roleLoading || runs.isLoading || lines.isLoading;
  const loadError = !missing && (runs.error || lines.error);

  // who may finish the month from here: an owner or admin all the way; an accountant prepares and posts, not approves
  const canFinish = steps.length > 0 && (canApprove || (canManage && !steps.includes('approve')));
  const canPrepareOnly = !canFinish && canManage && steps[0] === 'prepare';

  const amountValue = parseAmountInput(amount);
  const outstanding = num(payLine?.outstanding);
  const amountOk = Number.isFinite(amountValue) && amountValue > 0 && amountValue <= outstanding + MONEY_EPSILON;

  async function finishMonth(only?: 'prepare') {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await finish.mutateAsync({ month, runId: run?.id ?? null, steps: only ? ['prepare'] : steps });
      toast.success(only ? `جُهّزت رواتب ${formatMonthKeyAr(month)}` : `رُحّلت رواتب ${formatMonthKeyAr(month)}`, {
        description: only ? 'بانتظار اعتماد المالك أو المدير' : 'يمكن الآن صرف الراتب',
      });
    } catch (e) {
      setError(e instanceof FinishMonthError ? e.describe() : payrollErrorMessage(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function paySalary() {
    if (!payLine || sending.current || !amountOk || !values.cashboxId) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await pay.mutateAsync({ lineId: payLine.id, amount: roundMoney(amountValue), ...values });
      toast.success(`صُرف راتب ${payLine.employee_name}`, { description: formatMonthKeyAr(month) });
      onOpenChange(false);
    } catch (e) {
      setError(payrollErrorMessage(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const description = employee ? `${employee.name}${employee.job_title ? ` · ${employee.job_title}` : ''}` : undefined;
  const closeOnly = (
    <Button type="button" variant="outline" className="min-h-11 w-full sm:min-h-9" onClick={() => onOpenChange(false)}>
      إغلاق
    </Button>
  );

  let body: ReactNode;
  // what the main button does: plain data, so the handler below reads it when it is pressed
  let submit: { label: string; action: 'pay' | 'finish' | 'prepare'; disabled: boolean } | null = null;

  if (missing) {
    body = <Callout tone="warning" title="الرواتب غير مفعّلة بعد">{NEEDS_DB_UPDATE}</Callout>;
  } else if (loading) {
    body = (
      <p role="status" className="flex items-center gap-2 py-6 text-[13px] text-ink-mute">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        جارٍ تحميل رواتب الموظف
      </p>
    );
  } else if (loadError) {
    body = <Callout tone="danger">{payrollErrorMessage(loadError)}</Callout>;
  } else {
    const monthPicker = (
      <FormField label="راتب شهر" htmlFor="pay-month">
        <NativeSelect id="pay-month" value={month} onChange={(e) => setPicked(e.target.value)} disabled={busy}>
          {choices.map((m) => (
            <option key={m} value={m}>
              {formatMonthKeyAr(m)}
            </option>
          ))}
        </NativeSelect>
      </FormField>
    );

    if (state.kind === 'pay') {
      const l = state.line;
      const breakdown = l.base_salary !== null;
      body = (
        <>
          {monthPicker}
          <SummaryBox
            rows={[
              ...(breakdown
                ? [
                    { label: 'الراتب', value: <Amount value={num(l.base_salary) + num(l.allowances)} muted /> },
                    ...(num(l.bonuses) + num(l.overtime) > 0 ? [{ label: 'مكافآت وإضافي', value: <Amount value={num(l.bonuses) + num(l.overtime)} tone="positive" /> }] : []),
                    ...(num(l.absence_deduction) + num(l.penalties) + num(l.other_deductions) > 0
                      ? [{ label: 'خصومات', value: <Amount value={num(l.absence_deduction) + num(l.penalties) + num(l.other_deductions)} tone="negative" /> }]
                      : []),
                    ...(num(l.advance_repayment) > 0 ? [{ label: 'قسط سلفة', value: <Amount value={num(l.advance_repayment)} tone="negative" /> }] : []),
                  ]
                : []),
              { label: 'صافي الراتب', value: <Amount value={l.net} /> },
              ...(num(l.paid) > 0 ? [{ label: 'صُرف سابقاً', value: <Amount value={l.paid} muted /> }] : []),
              { label: 'المتبقي للصرف', value: <Amount value={outstanding} />, strong: true },
            ]}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="المبلغ" htmlFor="pay-salary-amount" hint={amountValue > outstanding + MONEY_EPSILON ? 'المبلغ أكبر من المتبقي' : 'يمكن الصرف على دفعات'}>
              <Input
                id="pay-salary-amount"
                inputMode="decimal"
                dir="ltr"
                className={`${FIELD_HEIGHT} text-end tabular-nums`}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                autoFocus
              />
            </FormField>
            <PaymentFields idPrefix="pay-salary" cashboxes={cashboxes} values={values} onChange={setValues} />
          </div>
        </>
      );
      submit = canPay ? { label: 'اصرف الراتب', action: 'pay', disabled: !amountOk || !values.cashboxId } : null;
    } else if (state.kind === 'paid') {
      body = (
        <>
          {monthPicker}
          <Callout tone="success" title={`صُرف راتب ${formatMonthKeyAr(month)} بالكامل`}>
            صافي الراتب <Amount value={state.line.net} /> صُرف كله، فلا شيء متبقٍ لهذا الشهر.
          </Callout>
        </>
      );
    } else if (state.kind === 'not_in_run') {
      body = (
        <>
          {monthPicker}
          <Callout tone="info" title={`لم يدخل ${employee?.name ?? 'الموظف'} في رواتب ${formatMonthKeyAr(month)}`}>
            رُحّلت رواتب هذا الشهر من دونه (لم يكن له راتب محدد أو كان غير نشط). يدخل رواتب الشهر التالي، أو أضف له مكافأة فيه.
          </Callout>
        </>
      );
    } else {
      const expected = structureTotalOf(inForce);
      body = (
        <>
          {monthPicker}
          {blockedReason ? (
            <Callout tone="warning">{blockedReason}</Callout>
          ) : (
            <>
              <Callout tone="info" title={`رواتب ${formatMonthKeyAr(month)} لم تُرحَّل بعد`}>
                {stale && state.status ? 'تغيّرت بيانات بعد تجهيز الرواتب، فتُجهَّز من جديد. ' : ''}
                يُصرف الراتب بعد ترحيل رواتب الشهر، حتى يظهر في كشف الموظف والدفاتر ولا يُصرف مرتين.
              </Callout>
              {canFinish ? (
                <ol className="flex flex-col gap-2 rounded-lg border border-border bg-canvas-sunken px-4 py-3 text-[13px]" aria-label="ما سيتم">
                  {steps.map((s, i) => (
                    <li key={s} className="flex items-start gap-2.5">
                      <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full border border-border bg-card text-[11px] font-semibold tabular-nums" aria-hidden>
                        {i + 1}
                      </span>
                      <span>{STEP_TEXT[s]}</span>
                    </li>
                  ))}
                  <li className="flex items-start gap-2.5 text-ink-mute">
                    <Check className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                    <span>ثم تصرف راتب {employee?.name ?? 'الموظف'} من هنا{expected > 0 ? <> (الراتب الشهري <Amount value={expected} />)</> : null}.</span>
                  </li>
                </ol>
              ) : (
                <p className="text-[13px] leading-relaxed text-ink-soft">
                  {canPrepareOnly
                    ? 'جهّز رواتب الشهر الآن، ثم يعتمدها المالك أو المدير، وبعدها يُصرف الراتب من هنا.'
                    : canManage
                      ? 'الرواتب بانتظار اعتماد المالك أو المدير. بعد الاعتماد والترحيل يُصرف الراتب من هنا.'
                      : 'يجهّز المحاسب رواتب الشهر ويعتمدها المالك أو المدير، ثم يُصرف الراتب من هنا.'}
                </p>
              )}
              {canManage && (
                <Link href={`/payroll?month=${month}`} className="self-start text-[13px] font-medium text-foreground underline underline-offset-2 hover:text-ink-soft">
                  مراجعة رواتب {formatMonthKeyAr(month)} لكل الموظفين
                </Link>
              )}
            </>
          )}
        </>
      );
      if (!blockedReason && canFinish) {
        const label = steps.length === 1 ? 'رحّل رواتب الشهر' : steps[0] === 'prepare' ? 'جهّز واعتمد ورحّل' : 'اعتمد ورحّل';
        submit = { label, action: 'finish', disabled: false };
      } else if (!blockedReason && canPrepareOnly) {
        submit = { label: 'جهّز رواتب الشهر', action: 'prepare', disabled: false };
      }
    }
  }

  const action = submit?.action ?? null;
  function onSubmit() {
    if (action === 'pay') void paySalary();
    else if (action === 'finish') void finishMonth();
    else if (action === 'prepare') void finishMonth('prepare');
  }

  return (
    <SheetDialog
      open={open}
      onOpenChange={onOpenChange}
      busy={busy}
      dirty={state.kind === 'pay' && amount.trim() !== ''}
      title="صرف راتب"
      description={description}
      onSubmit={action ? onSubmit : undefined}
      submitLabel={submit?.label}
      submitDisabled={submit?.disabled}
      cancelLabel="تراجع"
      footer={submit ? undefined : closeOnly}
      error={error}
      returnFocusTo={returnFocusTo}
    >
      {body}
    </SheetDialog>
  );
}
