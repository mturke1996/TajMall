'use client';

import { useRef, useState, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Callout } from '@/components/people';
import { FIELD_HEIGHT } from '@/components/employees/form-parts';
import { SheetDialog } from '@/components/employees/sheet-dialog';
import { Amount, FormField } from '@/components/payroll/payroll-ui';
import { leaveErrorMessage, useUpsertEmployeeDetails } from '@/lib/db/leave-queries';
import { pqk, usePayrollRuns } from '@/lib/db/payroll-queries';
import { qk, useUpdateContact } from '@/lib/db/queries';
import { formatContactSaveError } from '@/lib/contacts/form-utils';
import { fileInputFromDetails, type EmployeeDetails } from '@/lib/leave';
import { formatDate, formatMonthKeyAr, todayISODate } from '@/lib/utils';

/** What the database keeps when no reason is written: it asks for one, and «انتهاء الخدمة» says what happened. */
const DEFAULT_REASON = 'انتهاء الخدمة';

/**
 * Ending an employee's service, or bringing them back. Ending records the last day (and a reason when one is
 * given) in the employee's file and closes the file, so the employee leaves every payroll month that is prepared
 * from now on. What is already owed on posted months can still be paid. Bringing back clears the date and opens the
 * file again.
 *
 * The last day is today or earlier: closing the file is what takes the employee out of the payroll, so a day still
 * to come would drop the days in between. The screen says when the month of the last day is not posted yet.
 *
 * Two writes, in this order: the file, then the contact. When the second fails the dialog says what was saved.
 */
export function EndServiceDialog({
  employee,
  details,
  mode,
  open,
  onOpenChange,
  dueNow,
  advanceBalance,
  returnFocusTo,
}: {
  employee: { id: string; name: string; hire_date: string | null };
  details: EmployeeDetails | null;
  mode: 'end' | 'return';
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** salaries of posted months still unpaid */
  dueNow: { total: number; oldestMonth: string | null };
  /** what is still owed on advances (no longer taken from a salary once the file is closed) */
  advanceBalance: number;
  returnFocusTo?: RefObject<HTMLElement | null>;
}) {
  const qc = useQueryClient();
  const upsert = useUpsertEmployeeDetails();
  const updateContact = useUpdateContact();
  const [date, setDate] = useState(todayISODate());
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const runs = usePayrollRuns();
  const today = todayISODate();

  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setDate(todayISODate());
      setReason('');
      setError(null);
    }
  }

  const hire = employee.hire_date?.slice(0, 10) ?? '';
  const dateProblem =
    mode === 'end' &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(date)
      ? 'اختر آخر يوم في الخدمة'
      : hire && date < hire
        ? 'آخر يوم قبل تاريخ التعيين'
        : date > today
          ? 'سجّل إنهاء الخدمة في آخر يوم أو بعده، لا قبله.'
          : null);
  // the month of the last day: if its salaries are not posted yet, the employee will not be in them
  const lastMonth = /^\d{4}-\d{2}/.test(date) ? date.slice(0, 7) : null;
  const lastMonthOpen = Boolean(lastMonth && runs.isSuccess && !runs.data.some((r) => r.period_month.slice(0, 7) === lastMonth && r.status === 'POSTED'));

  async function submit() {
    if (sending.current || dateProblem) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    let fileSaved = false;
    try {
      try {
        await upsert.mutateAsync({
          // a save sends the whole file: start from what is stored so nothing else is cleared
          ...fileInputFromDetails(details),
          employeeId: employee.id,
          terminationDate: mode === 'end' ? date : null,
          terminationReason: mode === 'end' ? reason.trim() || DEFAULT_REASON : null,
        });
        fileSaved = true;
      } catch (e) {
        setError(leaveErrorMessage(e));
        return;
      }
      try {
        await updateContact.mutateAsync({ id: employee.id, is_active: mode === 'return' });
      } catch (e) {
        const message = formatContactSaveError(e);
        setError(
          fileSaved && mode === 'end'
            ? `سُجّل آخر يوم في الخدمة، ولم يُغلق الملف: ${message} أعد المحاولة.`
            : `أُزيل تاريخ انتهاء الخدمة، ولم يُفتح الملف: ${message} أعد المحاولة.`,
        );
        return;
      }
      // the payroll of the coming months and the lists of active employees change with the file
      void qc.invalidateQueries({ queryKey: pqk.all });
      void qc.invalidateQueries({ queryKey: qk.employees });
      toast.success(mode === 'end' ? `انتهت خدمة ${employee.name}` : `عاد ${employee.name} إلى العمل`, {
        description: mode === 'end' ? `آخر يوم ${formatDate(date)}. لا يدخل كشوف الرواتب القادمة.` : 'يدخل كشوف الرواتب القادمة.',
      });
      onOpenChange(false);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (mode === 'return') {
    return (
      <SheetDialog
        open={open}
        onOpenChange={onOpenChange}
        busy={busy}
        title="إعادة إلى العمل"
        description={employee.name}
        onSubmit={() => void submit()}
        submitLabel="أعده إلى العمل"
        cancelLabel="تراجع"
        error={error}
        returnFocusTo={returnFocusTo}
      >
        <p className="text-[13.5px] leading-relaxed">
          يُزال تاريخ انتهاء الخدمة{details?.termination_date ? ` (${formatDate(details.termination_date)})` : ''} ويعود الملف نشطاً، فيدخل كشوف الرواتب القادمة.
        </p>
      </SheetDialog>
    );
  }

  return (
    <SheetDialog
      open={open}
      onOpenChange={onOpenChange}
      busy={busy}
      dirty={reason.trim() !== ''}
      title="إنهاء الخدمة"
      description={employee.name}
      onSubmit={() => void submit()}
      submitLabel="أنهِ الخدمة"
      submitDisabled={Boolean(dateProblem)}
      submitTone="danger"
      cancelLabel="تراجع"
      error={error}
      returnFocusTo={returnFocusTo}
    >
      <FormField label="آخر يوم في الخدمة" htmlFor="end-date" hint={dateProblem || undefined}>
        <Input id="end-date" type="date" dir="ltr" max={today} className={FIELD_HEIGHT} value={date} onChange={(e) => setDate(e.target.value)} aria-invalid={Boolean(dateProblem)} />
      </FormField>
      <FormField label="السبب (اختياري)" htmlFor="end-reason" hint="مثال: استقالة، انتهاء العقد">
        <Textarea id="end-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
      </FormField>
      <p className="text-[12.5px] leading-relaxed text-ink-mute">يُغلق ملف الموظف فلا يدخل رواتب الأشهر التي لم تُرحَّل بعد. ما رُحّل له يبقى قابلاً للصرف.</p>
      {lastMonthOpen && lastMonth && !dateProblem && (
        <Callout tone="warning">
          رواتب {formatMonthKeyAr(lastMonth)} لم تُرحَّل بعد، فلن يدخلها بعد إنهاء الخدمة. إن كان له راتب عن هذا الشهر فرحّله أولاً من «صرف راتب»، ثم أنهِ الخدمة.
        </Callout>
      )}
      {dueNow.total > 0 && (
        <Callout tone="info">
          له رواتب مستحقة <Amount value={dueNow.total} />
          {dueNow.oldestMonth ? ` أقدمها ${formatMonthKeyAr(dueNow.oldestMonth)}` : ''}. تبقى قابلة للصرف من ملفه بعد إنهاء الخدمة.
        </Callout>
      )}
      {advanceBalance > 0 && (
        <Callout tone="warning">
          عليه سلف متبقية <Amount value={advanceBalance} />. لا تُستقطع أقساطها بعد إنهاء الخدمة، فاخصمها من آخر راتب أو سوّها قبل الإنهاء.
        </Callout>
      )}
    </SheetDialog>
  );
}
