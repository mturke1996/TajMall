'use client';

import Link from 'next/link';
import { Card } from '@/components/ui/card';
import { CHIP, EmptyBlock, ErrorBlock, LoadingBlock } from '@/components/people';
import { DbUpdateNotice, Lead } from '@/components/employees/profile-shell';
import type { EmployeeProfileData } from '@/components/employees/use-employee-profile';
import { Amount } from '@/components/payroll/payroll-ui';
import type { StatementEntry } from '@/lib/employees/salary-flow';
import { cn, formatDate, formatMonthKeyAr, MONEY_EPSILON } from '@/lib/utils';

function describe(e: StatementEntry): string {
  if (e.type === 'salary') return `راتب ${formatMonthKeyAr(e.month ?? '')}`;
  if (e.type === 'payment') return e.month ? `صرف راتب ${formatMonthKeyAr(e.month)}` : 'صرف راتب';
  return 'سلفة';
}

/** «للموظف» when the mall owes, «على الموظف» when the employee owes (an advance not yet repaid). */
function BalanceText({ value, className }: { value: number; className?: string }) {
  if (Math.abs(value) < MONEY_EPSILON) return <span className={cn('text-ink-mute', className)}>لا شيء</span>;
  return (
    <span className={cn('inline-flex flex-wrap items-baseline gap-1', className)}>
      <Amount value={Math.abs(value)} />
      <span className="text-[12px] text-ink-mute">{value > 0 ? 'للموظف' : 'على الموظف'}</span>
    </span>
  );
}

/**
 * Every money movement between the mall and the employee in one list, oldest first, with what stands between them
 * after each: a salary once its month is posted, each payment of it, each advance. The advance instalment is shown
 * under the salary it was taken from; it is not money that moved.
 */
export function StatementTab({ data, contactId }: { data: EmployeeProfileData; contactId: string }) {
  const { statement, parts, kpis } = data;
  if (parts.lines.missing || parts.advances.missing) return <DbUpdateNotice what="payroll" />;
  const loading = parts.lines.loading || parts.advances.loading || parts.payments.loading;
  const failed = parts.lines.error ? parts.lines : parts.advances.error ? parts.advances : parts.payments.error ? parts.payments : null;
  const rows = [...statement.entries].reverse();

  return (
    <>
      <div className="min-w-0">
        <h2 className="text-[15px] font-semibold">كشف الحساب</h2>
        <Lead>الرواتب بعد ترحيل شهرها، وكل ما صُرف للموظف من رواتب وسلف. الأحدث أولاً.</Lead>
      </div>

      {loading ? (
        <Card>
          <LoadingBlock rows={4} />
        </Card>
      ) : failed ? (
        <Card>
          <ErrorBlock message="تعذّر تحميل كشف الحساب. أعد المحاولة." onRetry={failed.retry} />
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <EmptyBlock>لا حركات مالية بعد. يظهر الراتب هنا بعد ترحيل رواتب شهره.</EmptyBlock>
        </Card>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3">
            <div className={cn('min-w-0 rounded-xl border p-3 sm:p-4', CHIP.neutral)}>
              <dt className="text-[12px]">الرواتب المستحقة</dt>
              <dd className="mt-1 text-[15px] font-bold sm:text-[17px]">
                <Amount value={statement.earned} />
              </dd>
            </div>
            <div className={cn('min-w-0 rounded-xl border p-3 sm:p-4', CHIP.neutral)}>
              <dt className="text-[12px]">ما صُرف له</dt>
              <dd className="mt-1 text-[15px] font-bold sm:text-[17px]">
                <Amount value={statement.received} />
              </dd>
            </div>
            <div className={cn('min-w-0 rounded-xl border p-3 sm:p-4', kpis.due.total > 0 ? CHIP.danger : CHIP.neutral)}>
              <dt className="text-[12px]">رواتب لم تُصرف</dt>
              <dd className="mt-1 text-[15px] font-bold sm:text-[17px]">
                <Amount value={kpis.due.total} />
              </dd>
            </div>
            <div className={cn('min-w-0 rounded-xl border p-3 sm:p-4', kpis.advance.balance > 0 ? CHIP.warning : CHIP.neutral)}>
              <dt className="text-[12px]">سلف لم تُسدَّد</dt>
              <dd className="mt-1 text-[15px] font-bold sm:text-[17px]">
                <Amount value={kpis.advance.balance} />
              </dd>
            </div>
          </dl>

          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3 text-[13.5px] sm:px-5">
              <span className="text-ink-soft">الرصيد الآن</span>
              <BalanceText value={statement.balance} className="font-semibold" />
            </div>
            {/* a table from 640px; on a phone each movement is one block */}
            <div className="hidden sm:block">
              <table className="w-full text-[13px]">
                <caption className="sr-only">كشف حساب الموظف</caption>
                <thead className="bg-canvas-sunken text-[12px] text-ink-mute">
                  <tr>
                    <th scope="col" className="px-4 py-2 text-start font-medium">التاريخ</th>
                    <th scope="col" className="px-4 py-2 text-start font-medium">البيان</th>
                    <th scope="col" className="px-4 py-2 text-end font-medium">له</th>
                    <th scope="col" className="px-4 py-2 text-end font-medium">صُرف له</th>
                    <th scope="col" className="px-4 py-2 text-end font-medium">الرصيد</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {rows.map((e) => (
                    <tr key={e.key}>
                      <td className="whitespace-nowrap px-4 py-2.5 text-ink-soft">{formatDate(e.day)}</td>
                      <td className="px-4 py-2.5">
                        <span className="font-medium">{describe(e)}</span>
                        {e.instalment > 0 && (
                          <span className="mt-0.5 block text-[12px] text-ink-mute">
                            منه قسط سلفة <Amount value={e.instalment} muted className="text-[12px]" />
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-end">{e.credit > 0 ? <Amount value={e.credit} tone="positive" /> : null}</td>
                      <td className="px-4 py-2.5 text-end">{e.debit > 0 ? <Amount value={e.debit} /> : null}</td>
                      <td className="px-4 py-2.5 text-end">
                        <BalanceText value={e.balance} className="justify-end" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="divide-y divide-border sm:hidden" aria-label="كشف حساب الموظف">
              {rows.map((e) => (
                <li key={e.key} className="flex items-start justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-[13.5px] font-medium">{describe(e)}</p>
                    <p className="mt-0.5 text-[12px] text-ink-mute">{formatDate(e.day)}</p>
                    {e.instalment > 0 && (
                      <p className="mt-0.5 text-[12px] text-ink-mute">
                        منه قسط سلفة <Amount value={e.instalment} muted className="text-[12px]" />
                      </p>
                    )}
                  </div>
                  <div className="shrink-0 text-end">
                    {e.credit > 0 ? <Amount value={e.credit} tone="positive" className="font-semibold" signed /> : <Amount value={-e.debit} className="font-semibold" />}
                    <BalanceText value={e.balance} className="mt-0.5 justify-end text-[12px]" />
                  </div>
                </li>
              ))}
            </ul>
          </Card>
          <p className="text-[12.5px] text-ink-mute">
            كل الحركات المالية للموظف في الدفاتر في{' '}
            <Link href={`/contacts/${contactId}`} className="font-medium text-foreground underline underline-offset-2">
              ملف الجهة
            </Link>
            .
          </p>
        </>
      )}
    </>
  );
}
