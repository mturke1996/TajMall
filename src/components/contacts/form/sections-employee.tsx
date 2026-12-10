'use client';

import { ExternalLink } from 'lucide-react';
import { Amount } from '@/components/payroll/payroll-ui';
import { Callout } from '@/components/people/callout';
import { ActiveToggle } from '@/components/contacts/form/sections-common';
import { ChipRadios, Disclosure, GRID, MoneyField, NotesField, PhoneField, Section, TextField, type ChipOption } from '@/components/contacts/form/fields';
import type { FormContext } from '@/components/contacts/form/context';
import { planSalaryStructure } from '@/lib/contacts/form-rules';
import { allowancesOf, salaryTotal, type EmployeePayMethod } from '@/lib/contacts/form-utils';
import { EMPLOYMENT_TYPES, employmentTypeLabel, formatIban, isValidIban, MAX_ANNUAL_LEAVE_DAYS, type EmploymentType } from '@/lib/leave';
import { formatMonthKeyAr, roundMoney, todayISODate } from '@/lib/utils';
import { NEEDS_DB_UPDATE } from '@/lib/user-messages';

const EMPLOYMENT_OPTIONS: ChipOption<EmploymentType>[] = EMPLOYMENT_TYPES.map((t) => ({ value: t, label: employmentTypeLabel(t) }));
const PAY_METHOD_OPTIONS: ChipOption<EmployeePayMethod>[] = [
  { value: 'CASH', label: 'نقداً' },
  { value: 'BANK', label: 'تحويل مصرفي' },
];

/**
 * An employee's own part of the form. Adding one asks for the job title, the hire date, one monthly salary and how
 * it is paid; everything else (allowances, identity, department, emergency contact, leave days, notes) is folded
 * under «تفاصيل إضافية» and never required. Editing keeps the job facts here and sends the pay to the employee's file.
 */
export function EmployeeSections({ ctx }: { ctx: FormContext }) {
  const { form, patch, errorOf, touch, editing } = ctx;
  return (
    <>
      <Section title="الوظيفة والراتب">
        <div className={GRID}>
          <TextField
            id="cf-job_title"
            label="المسمى الوظيفي"
            required={!editing}
            value={form.job_title}
            onChange={(job_title) => patch({ job_title })}
            onBlur={() => touch('job_title')}
            error={errorOf('job_title')}
            placeholder="مثال: محاسب"
          />
          <TextField
            id="cf-hire_date"
            label="تاريخ التعيين"
            type="date"
            required={!editing}
            value={form.hire_date}
            onChange={(hire_date) => patch({ hire_date })}
            onBlur={() => touch('hire_date')}
            error={errorOf('hire_date')}
          />
        </div>
        {editing ? <EditingPay ctx={ctx} /> : <NewEmployeePay ctx={ctx} />}
      </Section>
      {!editing && <PayMethodSection ctx={ctx} />}
      <EmployeeExtras ctx={ctx} />
    </>
  );
}

/** The monthly salary of a new employee: one figure, with the allowances inside it folded away. */
function NewEmployeePay({ ctx }: { ctx: FormContext }) {
  const { form, patchEmployee, patch, errorOf, touch, employeeSupport, canManage } = ctx;
  const e = form.employee;
  const plan = planSalaryStructure(form, todayISODate());
  const allowances = allowancesOf(form);
  const base = roundMoney(Math.max(0, salaryTotal(form) - allowances));

  let note: string | null = null;
  if (!canManage) note = 'يُحفظ الراتب في ملف الموظف، ويُكمل المحاسب تفاصيله.';
  else if (!employeeSupport.payroll) {
    // when the file is missing too, its note says why: once is enough
    note = `يُحفظ الراتب في ملف الجهة ولا يدخل كشوف الرواتب الآن.${employeeSupport.file ? ` ${NEEDS_DB_UPDATE}` : ''}`;
  } else if (plan) {
    const month = formatMonthKeyAr(plan.effectiveFrom.slice(0, 7));
    note = plan.fromHireDate ? `يدخل رواتب ${month}، شهر التعيين، وما بعده.` : `يدخل رواتب ${month} وما بعده.`;
  }

  return (
    <>
      <MoneyField
        id="cf-salary"
        className="sm:max-w-[50%]"
        label="الراتب الشهري (د.ل)"
        required
        value={form.salary}
        onChange={(salary) => patch({ salary })}
        onBlur={() => touch('salary')}
        error={errorOf('salary')}
        hint={note ?? 'المبلغ كاملاً كما يُصرف كل شهر.'}
      />
      {canManage && employeeSupport.payroll && (
        <Disclosure title="منه بدلات" hint="اختياري" open={Boolean(e.housing || e.transport)}>
          <p className="text-[12.5px] leading-snug text-ink-mute">البدلات جزء من الراتب الشهري أعلاه، والباقي هو الراتب الأساسي.</p>
          <div className="grid grid-cols-2 gap-3.5">
            <MoneyField id="cf-housing" label="بدل السكن (د.ل)" value={e.housing} onChange={(housing) => patchEmployee({ housing })} onBlur={() => touch('housing')} error={errorOf('housing')} />
            <MoneyField id="cf-transport" label="بدل النقل (د.ل)" value={e.transport} onChange={(transport) => patchEmployee({ transport })} onBlur={() => touch('transport')} error={errorOf('transport')} />
          </div>
          {allowances > 0 && !errorOf('housing') && (
            <div role="status" className="flex items-center justify-between gap-3 rounded-lg bg-canvas-sunken px-3.5 py-2.5 text-[13px]">
              <span className="text-ink-soft">الراتب الأساسي</span>
              <Amount value={base} className="text-[14px] font-semibold" />
            </div>
          )}
        </Disclosure>
      )}
    </>
  );
}

/** Cash or bank; the bank and the account are asked for only when the salary goes to a bank account. */
function PayMethodSection({ ctx }: { ctx: FormContext }) {
  const { form, patchEmployee, errorOf, touch, employeeSupport, canManage } = ctx;
  const e = form.employee;
  if (!canManage) return null;
  if (!employeeSupport.file) {
    return (
      <Section title="طريقة صرف الراتب">
        <Callout tone="info">يُصرف الراتب نقداً إلى أن تُحدَّث قاعدة البيانات. {NEEDS_DB_UPDATE}</Callout>
      </Section>
    );
  }
  return (
    <Section title="طريقة صرف الراتب">
      <ChipRadios
        name="cf-pay-method"
        label="طريقة صرف الراتب"
        value={e.payMethod}
        onChange={(payMethod) => patchEmployee({ payMethod })}
        options={PAY_METHOD_OPTIONS}
      />
      {e.payMethod === 'BANK' && (
        <div className={GRID}>
          <TextField
            id="cf-bankName"
            label="المصرف"
            required
            value={e.bankName}
            onChange={(bankName) => patchEmployee({ bankName })}
            onBlur={() => touch('bankName')}
            error={errorOf('bankName')}
            placeholder="مثال: مصرف الجمهورية"
          />
          <TextField
            id="cf-bankAccount"
            label="رقم الحساب أو الآيبان"
            required
            ltr
            value={e.bankAccount}
            onChange={(bankAccount) => patchEmployee({ bankAccount })}
            onBlur={() => {
              touch('bankAccount');
              if (isValidIban(e.bankAccount) && formatIban(e.bankAccount) !== e.bankAccount) patchEmployee({ bankAccount: formatIban(e.bankAccount) });
            }}
            error={errorOf('bankAccount')}
          />
        </div>
      )}
    </Section>
  );
}

/** Everything optional about an employee, in one folded group: never needed to save, open when it already holds something. */
function EmployeeExtras({ ctx }: { ctx: FormContext }) {
  const { form, patch, patchEmployee, errorOf, touch, editing, employeeSupport, canManage, submit } = ctx;
  const e = form.employee;
  const timeBound = e.employmentType === 'CONTRACT' || e.employmentType === 'TEMPORARY';
  const fileShown = !editing && canManage && employeeSupport.file;
  const holdsSomething = Boolean(form.id_number || form.department || form.phone2 || form.address || form.notes || (editing && !form.is_active));
  return (
    <Disclosure title="تفاصيل إضافية" hint="اختياري" open={holdsSomething}>
      <div className={GRID}>
        <TextField id="cf-id_number" label="رقم الهوية الوطنية" ltr value={form.id_number} onChange={(id_number) => patch({ id_number })} />
        <TextField id="cf-department" label="القسم" value={form.department} onChange={(department) => patch({ department })} placeholder="مثال: الأمن" />
        <PhoneField id="cf-phone2" label="هاتف آخر" value={form.phone2} onChange={(phone2) => patch({ phone2 })} onBlur={() => touch('phone2')} error={errorOf('phone2')} />
        <TextField id="cf-address" label="العنوان" value={form.address} onChange={(address) => patch({ address })} />
      </div>
      {fileShown && (
        <>
          <div className="flex flex-col gap-1.5">
            <p className="text-[12.5px] font-medium text-ink-soft">نوع التوظيف</p>
            <ChipRadios name="cf-employment" label="نوع التوظيف" value={e.employmentType} onChange={(employmentType) => patchEmployee({ employmentType })} options={EMPLOYMENT_OPTIONS} />
          </div>
          {timeBound && (
            <TextField
              id="cf-employeeContractEnd"
              label="نهاية العقد"
              type="date"
              className="sm:max-w-[50%]"
              value={e.contractEnd}
              onChange={(contractEnd) => patchEmployee({ contractEnd })}
              onBlur={() => touch('employeeContractEnd')}
              error={errorOf('employeeContractEnd')}
            />
          )}
          <div className={GRID}>
            <TextField id="cf-emergencyName" label="جهة الطوارئ" value={e.emergencyName} onChange={(emergencyName) => patchEmployee({ emergencyName })} placeholder="مثال: سالم أحمد (الأخ)" />
            <PhoneField id="cf-emergencyPhone" label="هاتف الطوارئ" value={e.emergencyPhone} onChange={(emergencyPhone) => patchEmployee({ emergencyPhone })} onBlur={() => touch('emergencyPhone')} error={errorOf('emergencyPhone')} />
          </div>
          <TextField
            id="cf-annualLeaveDays"
            label="أيام الإجازة السنوية"
            inputMode="decimal"
            ltr
            className="sm:max-w-[50%]"
            value={e.annualLeaveDays}
            onChange={(annualLeaveDays) => patchEmployee({ annualLeaveDays })}
            onBlur={() => touch('annualLeaveDays')}
            error={errorOf('annualLeaveDays')}
            hint={`30 يوم عمل في السنة إن لم تغيّرها (الحد ${MAX_ANNUAL_LEAVE_DAYS}).`}
          />
        </>
      )}
      <NotesField id="cf-notes" label="ملاحظات" value={form.notes} onChange={(notes) => patch({ notes })} onSubmitShortcut={submit} rows={2} />
      {editing && <ActiveToggle ctx={ctx} />}
    </Disclosure>
  );
}

/**
 * Editing an employee. The pay has an effective date and a history, and the file (bank, emergency contact,
 * leave) its own form, so both are changed from the employee's file, which opens in a new tab and keeps this
 * form as it is. Where the database has no payroll yet, the salary on the card can still be changed here.
 */
function EditingPay({ ctx }: { ctx: FormContext }) {
  const { form, patch, errorOf, touch, employeeSupport, editingId } = ctx;
  if (!employeeSupport.payroll) {
    return (
      <MoneyField
        id="cf-salary"
        className="sm:max-w-[50%]"
        label="الراتب الشهري (د.ل)"
        value={form.salary}
        onChange={(salary) => patch({ salary })}
        onBlur={() => touch('salary')}
        error={errorOf('salary')}
        hint={`${NEEDS_DB_UPDATE} إلى أن يتم ذلك يُحفظ الراتب في ملف الجهة.`}
      />
    );
  }
  const total = salaryTotal(form);
  return (
    <>
      <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-canvas-sunken/60 p-3.5">
        <div className="min-w-0">
          <p className="text-[12.5px] text-ink-mute">الراتب الشهري الحالي</p>
          <p className="mt-0.5 text-[15px] font-semibold text-foreground">{total > 0 ? <Amount value={total} /> : 'لم يُحدَّد بعد'}</p>
        </div>
        {editingId && (
          <a
            href={`/payroll/employees/${editingId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-[13px] font-medium text-foreground hover:bg-canvas-sunken focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:min-h-9"
          >
            فتح ملف الموظف
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
            <span className="sr-only">(في صفحة جديدة)</span>
          </a>
        )}
      </div>
      <p className="text-[12.5px] leading-snug text-ink-mute">الراتب وطريقة صرفه والإجازات وإنهاء الخدمة تُعدَّل من ملف الموظف.</p>
    </>
  );
}
