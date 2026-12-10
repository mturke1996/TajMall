'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import type { ColumnDef } from '@tanstack/react-table';
import { BookCheck, ClipboardCheck, FileSpreadsheet, HandCoins, RefreshCw, Undo2, Users } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DataTable } from '@/components/data/data-table';
import { EmptyState } from '@/components/data/empty-state';
import { TajMallPdfToolbar } from '@/features/pdf/taj-mall-pdf-toolbar';
import { cn, formatDate, formatMonthKeyAr, arabicCount } from '@/lib/utils';
import {
  RUN_STATUS_LABEL,
  FinishMonthError,
  payrollErrorMessage,
  shiftMonth,
  useFinishPayrollMonth,
  usePayrollRunDifferences,
  usePayrollRunLines,
  usePreparePayrollRun,
  useReversePayrollRun,
  type PayrollRun,
  type PayrollRunLine,
} from '@/lib/db/payroll-queries';
import { Amount, PayrollLoadError, PHONE_TAP, RunSteps, SectionHeading, StatStrip } from './payroll-ui';
import { PayAllDialog, PayLineDialog, ReasonDialog } from './payroll-dialogs';

const num = (v: string | number | null | undefined) => Number(v) || 0;
/** Keeps null (a figure this role may not see) instead of turning it into 0. */
const opt = (v: string | null | undefined) => (v === null || v === undefined ? null : Number(v) || 0);
const additions = (l: PayrollRunLine) => (l.bonuses === null ? null : num(l.bonuses) + num(l.overtime));
const deductions = (l: PayrollRunLine) =>
  l.absence_deduction === null ? null : num(l.absence_deduction) + num(l.penalties) + num(l.other_deductions);
/** The salary breakdown is hidden from roles that only pay (cashier). */
const hasBreakdown = (lines: PayrollRunLine[]) => lines.length > 0 && lines[0].base_salary !== null;

function sum(lines: PayrollRunLine[], pick: (l: PayrollRunLine) => number) {
  return lines.reduce((s, l) => s + pick(l), 0);
}

export function PayrollRunPanel({
  month,
  runs,
  canManage,
  canApprove,
  canPay,
  employeeCount,
  employeesWithoutStructure,
}: {
  month: string;
  runs: PayrollRun[];
  canManage: boolean;
  canApprove: boolean;
  canPay: boolean;
  employeeCount: number;
  employeesWithoutStructure: number;
}) {
  const run = runs.find((r) => r.period_month === month) ?? null;
  const previousRun = runs.find((r) => r.period_month === shiftMonth(month, -1)) ?? null;
  const { data: lines = [], isLoading, error } = usePayrollRunLines(run?.id ?? null);
  const { data: previousLines = [] } = usePayrollRunLines(previousRun?.id ?? null);

  const prepare = usePreparePayrollRun();
  const finish = useFinishPayrollMonth();
  const reverse = useReversePayrollRun();

  const [confirm, setConfirm] = useState<null | 'prepare' | 'approvePost' | 'post'>(null);
  const [reverseOpen, setReverseOpen] = useState(false);
  const [payLine, setPayLine] = useState<PayrollRunLine | null>(null);
  const [payAllOpen, setPayAllOpen] = useState(false);

  const { data: staleCount = 0 } = usePayrollRunDifferences(
    run?.id ?? null,
    canManage && (run?.status === 'DRAFT' || run?.status === 'APPROVED'),
  );
  const stale = staleCount > 0;

  const previousNet = useMemo(() => new Map(previousLines.map((l) => [l.employee_id, num(l.net)])), [previousLines]);

  const totals = useMemo(
    () => ({
      gross: sum(lines, (l) => num(l.gross)),
      deductions: sum(lines, (l) => num(l.penalties) + num(l.other_deductions)),
      advances: sum(lines, (l) => num(l.advance_repayment)),
      net: sum(lines, (l) => num(l.net)),
      paid: sum(lines, (l) => num(l.paid)),
      outstanding: sum(lines, (l) => num(l.outstanding)),
    }),
    [lines],
  );
  const previousTotalNet = sum(previousLines, (l) => num(l.net));
  const fullyPaid = run?.status === 'POSTED' && lines.length > 0 && totals.outstanding < 0.0005;
  const partlyPaid = run?.status === 'POSTED' && !fullyPaid && totals.paid >= 0.0005;
  const status = run?.status ?? null;

  const columns = useMemo<ColumnDef<PayrollRunLine, any>[]>(
    () => [
      {
        id: 'employee',
        accessorFn: (l) => l.employee_name,
        header: 'الموظف',
        meta: { label: 'الموظف', alwaysVisible: true },
        cell: ({ row }) => (
          <div className="flex min-w-0 flex-col">
            {canManage ? (
              <Link
                href={`/payroll/employees/${row.original.employee_id}`}
                className="truncate font-medium hover:underline"
              >
                {row.original.employee_name}
              </Link>
            ) : (
              <span className="truncate font-medium">{row.original.employee_name}</span>
            )}
            {(row.original.job_title || row.original.department) && (
              <span className="truncate text-[11.5px] text-muted-foreground">
                {[row.original.job_title, row.original.department].filter(Boolean).join(' · ')}
              </span>
            )}
          </div>
        ),
        footer: () => <span className="font-semibold">الإجمالي</span>,
      },
      {
        id: 'base',
        accessorFn: (l) => opt(l.base_salary),
        header: 'الأساسي',
        meta: { label: 'الأساسي', numeric: true },
        cell: ({ getValue }) => <Amount value={getValue()} />,
        footer: () => <Amount value={hasBreakdown(lines) ? sum(lines, (l) => num(l.base_salary)) : null} />,
      },
      {
        id: 'allowances',
        accessorFn: (l) => opt(l.allowances),
        header: 'البدلات',
        meta: { label: 'البدلات', numeric: true },
        cell: ({ getValue }) => <Amount value={getValue()} hideZero />,
        footer: () => <Amount value={hasBreakdown(lines) ? sum(lines, (l) => num(l.allowances)) : null} hideZero />,
      },
      {
        id: 'additions',
        accessorFn: additions,
        header: 'مكافآت وإضافي',
        meta: { label: 'مكافآت وإضافي', numeric: true },
        cell: ({ getValue }) => <Amount value={getValue()} tone="positive" hideZero />,
        footer: () => <Amount value={hasBreakdown(lines) ? sum(lines, (l) => additions(l) ?? 0) : null} tone="positive" hideZero />,
      },
      {
        id: 'deductions',
        accessorFn: deductions,
        header: 'خصومات وغياب',
        meta: { label: 'خصومات وغياب', numeric: true },
        cell: ({ getValue }) => <Amount value={getValue()} tone="negative" hideZero />,
        footer: () => <Amount value={hasBreakdown(lines) ? sum(lines, (l) => deductions(l) ?? 0) : null} tone="negative" hideZero />,
      },
      {
        id: 'advance',
        accessorFn: (l) => opt(l.advance_repayment),
        header: 'قسط سلفة',
        meta: { label: 'قسط سلفة', numeric: true },
        cell: ({ getValue }) => <Amount value={getValue()} tone="negative" hideZero />,
        footer: () => <Amount value={hasBreakdown(lines) ? totals.advances : null} tone="negative" hideZero />,
      },
      {
        id: 'net',
        accessorFn: (l) => num(l.net),
        header: 'الصافي',
        meta: { label: 'الصافي', numeric: true, alwaysVisible: true },
        cell: ({ row, getValue }) => {
          const prev = previousNet.get(row.original.employee_id);
          const delta = prev === undefined ? null : getValue() - prev;
          return (
            <div className="flex flex-col items-end">
              <Amount value={getValue()} className="font-semibold" />
              {delta !== null && Math.abs(delta) >= 0.0005 && (
                <span
                  dir="ltr"
                  className={cn('text-[11px] tabular-nums', delta > 0 ? 'text-pastel-greenInk' : 'text-pastel-redInk')}
                  title="الفرق عن الشهر السابق"
                >
                  {delta > 0 ? '+' : '−'}
                  {Math.abs(delta).toLocaleString('en-US', { maximumFractionDigits: 3 })}
                </span>
              )}
            </div>
          );
        },
        footer: () => <Amount value={totals.net} className="font-semibold" />,
      },
      {
        id: 'outstanding',
        accessorFn: (l) => num(l.outstanding),
        header: 'المتبقي للصرف',
        meta: { label: 'المتبقي للصرف', numeric: true },
        cell: ({ row, getValue }) =>
          row.original.run_status !== 'POSTED' ? (
            <span className="text-[12px] text-muted-foreground">بعد الترحيل</span>
          ) : getValue() < 0.0005 ? (
            <Badge variant="success">صُرف</Badge>
          ) : (
            <Amount value={getValue()} />
          ),
        footer: () => (status === 'POSTED' ? <Amount value={totals.outstanding} /> : null),
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">إجراءات</span>,
        enableSorting: false,
        meta: { alwaysVisible: true, align: 'end' },
        cell: ({ row }) =>
          canPay && row.original.run_status === 'POSTED' && num(row.original.outstanding) >= 0.0005 ? (
            <Button size="sm" variant="outline" onClick={() => setPayLine(row.original)}>
              <HandCoins />
              صرف
            </Button>
          ) : null,
      },
    ],
    [lines, previousNet, totals, status, canPay, canManage],
  );

  async function runConfirmed() {
    try {
      if (confirm === 'prepare') {
        const res = await prepare.mutateAsync({ month });
        toast.success(`جُهّزت رواتب ${formatMonthKeyAr(month)}`, { description: `${arabicCount(res?.employees ?? 0, ['موظف واحد', 'موظفان', 'موظفين', 'موظفاً'])}. راجعها ثم اعتمدها.` });
      } else if ((confirm === 'approvePost' || confirm === 'post') && run) {
        // read the status now: after an approval that went through and a posting that did not, a retry only posts
        await finish.mutateAsync({ month, runId: run.id, steps: status === 'DRAFT' ? ['approve', 'post'] : ['post'] });
        toast.success(`اعتُمدت رواتب ${formatMonthKeyAr(month)} ورُحّلت`, { description: 'سُجّلت الرواتب مستحقة للموظفين، ويمكن الآن صرفها' });
      }
    } catch (e) {
      toast.error('لم تكتمل العملية', { description: e instanceof FinishMonthError ? e.describe() : payrollErrorMessage(e) });
      throw e; // keeps the confirmation open
    }
  }

  const confirmCopy = {
    prepare: {
      title: run ? `إعادة تجهيز رواتب ${formatMonthKeyAr(month)}` : `تجهيز رواتب ${formatMonthKeyAr(month)}`,
      description: run
        ? 'يُعاد حساب راتب كل موظف من راتبه المحدد والمكافآت والخصومات المعتمدة والسلف. تعود الرواتب للمراجعة وتحتاج اعتماداً جديداً.'
        : 'يُحسب راتب كل موظف نشط من راتبه المحدد، وتُضاف المكافآت والخصومات المعتمدة لهذا الشهر وتُستقطع أقساط السلف.',
      label: run ? 'أعد التجهيز' : 'جهّز الرواتب',
    },
    approvePost: {
      title: `اعتماد وترحيل رواتب ${formatMonthKeyAr(month)}`,
      description:
        'تُعتمد الرواتب وتُسجَّل في الدفاتر مستحقة للموظفين، ثم تُصرف من هنا أو من ملف كل موظف. لا تتغيّر رواتب الشهر بعد الترحيل إلا بعكسه.',
      label: 'اعتمد ورحّل',
    },
    post: {
      title: `ترحيل رواتب ${formatMonthKeyAr(month)} إلى الدفاتر`,
      description: 'تُسجَّل الرواتب المعتمدة في الدفاتر مستحقة للموظفين، ثم تُصرف. لا تتغيّر رواتب الشهر بعد الترحيل إلا بعكسه.',
      label: 'رحّل الرواتب',
    },
  } as const;

  const nextAction = (() => {
    if (!canManage) return null;
    if (!run)
      return (
        <Button className={PHONE_TAP} onClick={() => setConfirm('prepare')} disabled={employeeCount === 0}>
          <FileSpreadsheet />
          جهّز رواتب الشهر
        </Button>
      );
    if (status === 'DRAFT')
      return (
        <>
          <Button variant="outline" className={PHONE_TAP} onClick={() => setConfirm('prepare')}>
            <RefreshCw />
            أعد التجهيز
          </Button>
          {canApprove ? (
            <Button className={PHONE_TAP} onClick={() => setConfirm('approvePost')} disabled={lines.length === 0 || stale}>
              <ClipboardCheck />
              اعتمد ورحّل
            </Button>
          ) : (
            <span className="text-[12.5px] text-muted-foreground">بانتظار اعتماد المالك أو المدير</span>
          )}
        </>
      );
    if (status === 'APPROVED')
      return (
        <>
          <Button variant="outline" className={PHONE_TAP} onClick={() => setConfirm('prepare')}>
            <RefreshCw />
            أعد التجهيز
          </Button>
          <Button className={PHONE_TAP} onClick={() => setConfirm('post')} disabled={stale}>
            <BookCheck />
            رحّل الرواتب
          </Button>
        </>
      );
    return null;
  })();

  // Paying is a cashier's job too, so it sits outside the manager-only actions above.
  const payAllAction =
    canPay && status === 'POSTED' && totals.outstanding >= 0.0005 ? (
      <Button className={PHONE_TAP} onClick={() => setPayAllOpen(true)}>
        <HandCoins />
        اصرف كل المتبقي
      </Button>
    ) : null;
  const reverseAction =
    canManage && canApprove && status === 'POSTED' && totals.paid < 0.0005 ? (
      <Button variant="ghost" className={PHONE_TAP} onClick={() => setReverseOpen(true)}>
        <Undo2 />
        اعكس الترحيل
      </Button>
    ) : null;

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4 sm:p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-semibold">كشف رواتب {formatMonthKeyAr(month)}</h2>
              {status && (
                <Badge variant={status === 'POSTED' ? (fullyPaid ? 'success' : 'info') : status === 'APPROVED' ? 'warning' : 'neutral'}>
                  {fullyPaid ? 'مُرحَّل ومصروف' : partlyPaid ? 'مصروف جزئياً' : RUN_STATUS_LABEL[status]}
                </Badge>
              )}
            </div>
            <RunSteps status={status} fullyPaid={fullyPaid} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {hasBreakdown(lines) && (
              <TajMallPdfToolbar
                fileName={`كشف-رواتب-${month}`}
                shareTitle={`كشف رواتب ${formatMonthKeyAr(month)}`}
                cacheKey={`payroll-${run?.id}-${status}-${totals.net}-${totals.paid}`}
                openLabel="الكشف PDF"
                render={async () => {
                  const { PayrollRegisterPDF } = await import('@/features/pdf/PayrollRegisterPDF');
                  return <PayrollRegisterPDF month={month} status={status} lines={lines} />;
                }}
              />
            )}
            {nextAction}
            {reverseAction}
            {payAllAction}
          </div>
        </div>
        {stale && (
          <div className="flex flex-col gap-2 rounded-lg border border-warning-line bg-warning-soft px-3 py-2.5 text-[12.5px] text-warning-ink sm:flex-row sm:items-center sm:justify-between">
            <p>
              تغيّرت بيانات {arabicCount(staleCount, ['موظف واحد', 'موظفين', 'موظفين', 'موظفاً'])} بعد تجهيز الرواتب (حركة اعتُمدت أو أُلغيت،
              سلفة، أو تعديل راتب). أعد التجهيز ليعكس البيانات الحالية قبل الاعتماد والترحيل.
            </p>
            <Button size="sm" variant="outline" className={cn('shrink-0', PHONE_TAP)} onClick={() => setConfirm('prepare')}>
              <RefreshCw />
              أعد التجهيز
            </Button>
          </div>
        )}
        {employeesWithoutStructure > 0 && canManage && (!run || status === 'DRAFT') && (
          <p className="rounded-lg border border-warning-line bg-warning-soft px-3 py-2 text-[12.5px] text-warning-ink">
            {arabicCount(employeesWithoutStructure, ['موظف نشط واحد', 'موظفان نشطان', 'موظفين نشطين', 'موظفاً نشطاً'])} بلا راتب محدد لن{' '}
            {employeesWithoutStructure === 1 ? 'يدخل' : employeesWithoutStructure === 2 ? 'يدخلا' : 'يدخلوا'} الرواتب. حدّد{' '}
            {employeesWithoutStructure === 1 ? 'راتبه' : 'رواتبهم'} من تبويب «رواتب الموظفين».
          </p>
        )}
        {run?.posted_at && run.journal_entry_id && (
          <p className="text-[12.5px] text-muted-foreground">
            رُحّل في {formatDate(run.posted_at)} ·{' '}
            <Link href={`/journals?highlight=${run.journal_entry_id}`} className="underline underline-offset-2 hover:text-foreground">
              عرض القيد
            </Link>
          </p>
        )}
      </section>

      {lines.length > 0 && (
        <StatStrip
          items={[
            { label: 'الموظفون في الكشف', value: <span className="tabular-nums">{lines.length}</span> },
            // gross here is after the absence deduction; the payslip lists absence among the deductions
            { label: 'المستحق بعد خصم الغياب', value: <Amount value={hasBreakdown(lines) ? totals.gross : null} /> },
            { label: 'جزاءات وأقساط', value: <Amount value={hasBreakdown(lines) ? totals.deductions + totals.advances : null} tone="negative" /> },
            {
              label: 'صافي الرواتب',
              value: <Amount value={totals.net} />,
              emphasis: true,
              hint:
                previousLines.length > 0 ? (
                  <>
                    الشهر السابق <Amount value={previousTotalNet} muted className="text-[11.5px]" />
                  </>
                ) : undefined,
            },
            {
              label: status === 'POSTED' ? 'المتبقي للصرف' : 'المصروف',
              value: status === 'POSTED' ? <Amount value={totals.outstanding} /> : <span className="text-muted-foreground">بعد الترحيل</span>,
              hint: status === 'POSTED' ? <>صُرف <Amount value={totals.paid} muted className="text-[11.5px]" /></> : undefined,
            },
          ]}
        />
      )}

      {error ? (
        <PayrollLoadError message={payrollErrorMessage(error)} />
      ) : !run ? (
        <EmptyState
          icon={Users}
          title={`لم تُجهَّز رواتب ${formatMonthKeyAr(month)} بعد`}
          description={
            employeeCount === 0
              ? 'لا يوجد موظف براتب محدد. حدّد رواتب الموظفين أولاً.'
              : `${arabicCount(employeeCount, ['موظف واحد جاهز', 'موظفان جاهزان', 'موظفين جاهزين', 'موظفاً جاهزاً'])}. سجّل المكافآت والخصومات أولاً إن وُجدت، ثم جهّز الرواتب.`
          }
          action={canManage && employeeCount > 0 ? { label: 'جهّز رواتب الشهر', onClick: () => setConfirm('prepare') } : undefined}
        />
      ) : (
        <>
          <SectionHeading title="رواتب الموظفين" description="الفرق الصغير تحت الصافي مقارنة بالشهر السابق." />
          <DataTable
            tableId="payroll-run-lines"
            caption={`كشف رواتب ${formatMonthKeyAr(month)} بحسب الموظف`}
            data={lines}
            resetKey={month}
            columns={columns}
            getRowId={(l) => l.id}
            loading={isLoading}
            initialSorting={[{ id: 'employee', desc: false }]}
            empty={<EmptyState icon={Users} title="لا رواتب في هذا الشهر" description="لا يوجد موظف نشط براتب محدد لهذا الشهر." />}
            renderMobileRow={(l) => (
              <div className="flex flex-col gap-2 p-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate font-medium">{l.employee_name}</span>
                    <span className="truncate text-[11.5px] text-muted-foreground">{l.job_title ?? '—'}</span>
                  </div>
                  <Amount value={l.net} className="font-semibold" />
                </div>
                {l.base_salary !== null && (
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted-foreground">
                    <span>أساسي وبدلات <Amount value={num(l.base_salary) + num(l.allowances)} muted /></span>
                    {(additions(l) ?? 0) > 0 && <span>إضافات <Amount value={additions(l)} tone="positive" /></span>}
                    {(deductions(l) ?? 0) + num(l.advance_repayment) > 0 && (
                      <span>استقطاعات <Amount value={(deductions(l) ?? 0) + num(l.advance_repayment)} tone="negative" /></span>
                    )}
                  </div>
                )}
                {canPay && l.run_status === 'POSTED' && num(l.outstanding) >= 0.0005 && (
                  <Button size="sm" variant="outline" className="self-start" onClick={() => setPayLine(l)}>
                    <HandCoins />
                    صرف <Amount value={l.outstanding} />
                  </Button>
                )}
              </div>
            )}
          />
        </>
      )}

      {confirm && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setConfirm(null)}
          title={confirmCopy[confirm].title}
          description={confirmCopy[confirm].description}
          details={
            confirm !== 'prepare' && lines.length > 0
              ? [
                  { label: 'عدد الموظفين', value: lines.length },
                  { label: 'صافي الرواتب', value: <Amount value={totals.net} /> },
                  { label: 'أقساط السلف', value: <Amount value={totals.advances} /> },
                ]
              : undefined
          }
          confirmLabel={confirmCopy[confirm].label}
          tone="default"
          onConfirm={runConfirmed}
        />
      )}

      <ReasonDialog
        open={reverseOpen}
        onOpenChange={setReverseOpen}
        title={`عكس ترحيل ${formatMonthKeyAr(month)}`}
        description="يُعكس قيد الرواتب، وتعود أقساط السلف والحركات إلى حالتها، وترجع الرواتب للمراجعة. لا يُسمح بالعكس بعد صرف أي راتب من الشهر."
        confirmLabel="اعكس الترحيل"
        onConfirm={async (reason) => {
          if (!run) return;
          await reverse.mutateAsync({ runId: run.id, reason });
          toast.success('عُكس الترحيل', { description: 'عادت رواتب الشهر للمراجعة' });
        }}
      />

      <PayLineDialog line={payLine} open={Boolean(payLine)} onOpenChange={(o) => !o && setPayLine(null)} />
      <PayAllDialog lines={lines} month={month} open={payAllOpen} onOpenChange={setPayAllOpen} />
    </div>
  );
}
