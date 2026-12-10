'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowDownToLine,
  ArrowUpFromLine,
  BookOpen,
  Loader2,
  Wallet,
  Landmark,
  CheckSquare,
  Square,
  ScanLine,
} from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { EmptyState } from '@/components/data/empty-state';
import { CashboxTransferDialog } from '@/components/cashboxes/cashbox-transfer-dialog';
import {
  LEDGER_KIND_LABELS,
  useCashboxLedger,
  LEDGER_ROW_CAP,
  useSetLedgerEventReconciled,
  type CashboxLedgerRow,
} from '@/lib/db/cashbox-queries';
import { useCashboxBalances } from '@/lib/db/queries';
import { usePermission } from '@/lib/supabase/use-permission';
import { arabicCount, cn, formatMoney, formatDate, formatShortDate } from '@/lib/utils';
import { toast } from 'sonner';

type FilterKind = 'all' | 'in' | 'out' | 'transfer';

function ledgerLink(row: CashboxLedgerRow): string | null {
  if (row.source_type === 'transaction') {
    if (row.event_kind === 'REVENUE') return `/revenues?highlight=${row.event_id}`;
    if (row.event_kind === 'EXPENSE') return `/expenses?highlight=${row.event_id}`;
    return `/transactions?highlight=${row.event_id}`;
  }
  if (row.source_type === 'cash_transfer' && row.counter_cashbox_id) {
    return `/cashboxes/${row.counter_cashbox_id}`;
  }
  if (row.event_kind === 'VOUCHER') return '/vouchers';
  if (row.journal_id) return `/journals?highlight=${row.journal_id}`;
  return null;
}

export default function CashboxLedgerPage() {
  const params = useParams<{ id: string }>();
  const cashboxId = params.id;
  const { can } = usePermission();
  const canManage = can('cashbox.manage');

  const { data: ledger, isLoading, isError } = useCashboxLedger(cashboxId);
  const { data: balances = [] } = useCashboxBalances();
  const balanceRow = balances.find((b) => b.id === cashboxId);
  const setReconciled = useSetLedgerEventReconciled(cashboxId);

  const [filter, setFilter] = useState<FilterKind>('all');
  const [transferOpen, setTransferOpen] = useState(false);
  const [reconcileMode, setReconcileMode] = useState(false);
  const [statementBalance, setStatementBalance] = useState('');
  // the main cash box holds thousands of movements; mounting them all (twice: cards + table) freezes phones
  const [visible, setVisible] = useState(100);

  const filteredRows = useMemo(() => {
    const rows = ledger?.rows ?? [];
    if (filter === 'all') return rows;
    if (filter === 'in') return rows.filter((r) => r.direction === 'in');
    if (filter === 'out') return rows.filter((r) => r.direction === 'out');
    return rows.filter((r) => r.source_type === 'cash_transfer');
  }, [ledger?.rows, filter]);
  const shownRows = filteredRows.slice(0, visible);

  const Icon = ledger?.kind === 'BANK' || ledger?.kind === 'CARD' ? Landmark : Wallet;

  if (isLoading) {
    return (
      <div className="flex justify-center py-24">
        <Loader2 className="h-8 w-8 animate-spin text-ink-soft" />
      </div>
    );
  }

  if (isError || !ledger) {
    return (
      <div className="px-6 py-16 text-center">
        <p className="text-[15px] font-semibold">تعذّر تحميل سجل الخزينة</p>
        <Button variant="outline" className="mt-4" asChild>
          <Link href="/cashboxes">العودة للخزائن</Link>
        </Button>
      </div>
    );
  }

  const currency = ledger.currency || 'LYD';
  const totalIn = ledger.rows.filter((r) => r.direction === 'in').reduce((s, r) => s + Math.abs(r.signed_amount), 0);
  const totalOut = ledger.rows.filter((r) => r.direction === 'out').reduce((s, r) => s + Math.abs(r.signed_amount), 0);

  const canReconcile = ledger.kind === 'BANK' || ledger.kind === 'CARD';
  const reconciledBalance =
    ledger.opening_balance + ledger.rows.filter((r) => r.reconciled_at).reduce((s, r) => s + r.signed_amount, 0);
  const statementBalanceNum = statementBalance.trim() === '' ? null : Number(statementBalance);
  const reconcileDiff =
    statementBalanceNum !== null && !Number.isNaN(statementBalanceNum)
      ? statementBalanceNum - reconciledBalance
      : null;

  function toggleReconciled(row: CashboxLedgerRow) {
    setReconciled.mutate(
      {
        sourceType: row.source_type,
        eventId: row.event_id,
        reconciled: !row.reconciled_at,
      },
      {
        onError: (e) => {
          toast.error('تعذّر تحديث حالة المطابقة', {
            description: e instanceof Error ? e.message : undefined,
          });
        },
      },
    );
  }

  const filterChips: { key: FilterKind; label: string }[] = [
    { key: 'all', label: 'الكل' },
    { key: 'in', label: 'وارد' },
    { key: 'out', label: 'صادر' },
    { key: 'transfer', label: 'تحويلات' },
  ];

  return (
    <>
      <PageHeader
        eyebrow="الخزائن والمصارف"
        title={ledger.name_ar}
        description={`سجل حركات ${ledger.kind === 'CASH' ? 'الخزينة النقدية' : 'الحساب المصرفي'} — ${ledger.code}`}
        actions={
          <div className="flex w-full flex-wrap gap-2 sm:w-auto">
            <Button variant="outline" size="sm" asChild>
              <Link href="/cashboxes">
                <ArrowLeft className="h-4 w-4" />
                كل الخزائن
              </Link>
            </Button>
            {canManage && canReconcile ? (
              <Button
                variant={reconcileMode ? 'default' : 'outline'}
                size="sm"
                className={cn('gap-1.5', reconcileMode && 'bg-foreground hover:bg-foreground')}
                onClick={() => setReconcileMode((v) => !v)}
              >
                <ScanLine className="h-4 w-4" />
                {reconcileMode ? 'إنهاء التسوية البنكية' : 'تسوية بنكية'}
              </Button>
            ) : null}
            {canManage ? (
              <Button size="sm" className="gap-1.5" onClick={() => setTransferOpen(true)}>
                <ArrowLeftRight className="h-4 w-4" />
                تحويل من هذه الخزينة
              </Button>
            ) : null}
          </div>
        }
      />

      <div className="flex flex-col gap-6 px-4 py-5 sm:px-5 sm:py-7 md:px-8 md:py-10">
        {ledger.truncated ? (
          <div role="alert" className="rounded-lg border border-warning-line bg-warning-soft px-4 py-3 text-[13px] text-warning-ink">
            <p className="font-semibold">السجل أطول من أن يُعرض كاملاً</p>
            <p className="mt-0.5">
              عُرضت أحدث {LEDGER_ROW_CAP.toLocaleString('en-US')} حركة فقط. إجمالي الوارد والصادر والرصيد المطابق أدناه
              يشمل الحركات المعروضة وحدها؛ الرصيد الحالي والافتتاحي صحيحان. استخدم التقارير المحاسبية لفترة محددة.
            </p>
          </div>
        ) : null}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="surface p-4 col-span-2 lg:col-span-1">
            <div className="flex items-center gap-3">
              <span
                className="grid h-10 w-10 place-items-center rounded-md border"
                style={{
                  background: `${balanceRow?.color ?? '#6E7470'}1f`,
                  borderColor: `${balanceRow?.color ?? '#6E7470'}55`,
                }}
              >
                <Icon className="h-4 w-4" style={{ color: balanceRow?.color ?? undefined }} />
              </span>
              <div>
                <p className="text-[11px] text-ink-mute">الرصيد الحالي</p>
                <p className="num text-[22px] font-bold tabular-nums">
                  {formatMoney(ledger.current_balance, currency)}
                </p>
              </div>
            </div>
          </div>
          <div className="surface p-4">
            <p className="text-[11px] text-ink-mute">افتتاحي</p>
            <p className="num mt-1 text-[16px] font-semibold">{formatMoney(ledger.opening_balance, currency)}</p>
          </div>
          <div className="surface p-4">
            <p className="flex items-center gap-1 text-[11px] text-pastel-greenInk">
              <ArrowDownToLine className="h-3 w-3" /> وارد
            </p>
            <p className="num mt-1 text-[16px] font-semibold text-pastel-greenInk">
              {formatMoney(Math.abs(totalIn), currency, { signed: true })}
            </p>
          </div>
          <div className="surface p-4">
            <p className="flex items-center gap-1 text-[11px] text-pastel-redInk">
              <ArrowUpFromLine className="h-3 w-3" /> صادر
            </p>
            <p className="num mt-1 text-[16px] font-semibold text-pastel-redInk">
              {formatMoney(-Math.abs(totalOut), currency, { signed: true })}
            </p>
          </div>
        </div>

        {reconcileMode && (
          <div className="surface flex flex-col gap-4 p-4 sm:p-5">
            <div className="flex items-center gap-2">
              <ScanLine className="h-4 w-4 text-foreground" />
              <h2 className="text-[14px] font-semibold">تسوية بنكية</h2>
            </div>
            <p className="text-[12.5px] leading-relaxed text-ink-mute">
              ضع علامة على كل حركة ظاهرة في كشف الحساب البنكي الوارد من المصرف، ثم أدخل الرصيد
              النهائي في كشف الحساب لمقارنته بالرصيد المطابَق أدناه. الفارق يجب أن يكون صفراً عند
              اكتمال التسوية.
            </p>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div>
                <p className="text-[11px] text-ink-mute">الرصيد المطابَق</p>
                <p className="num mt-1 text-[16px] font-semibold">
                  {formatMoney(reconciledBalance, currency)}
                </p>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="stmt-balance" className="text-[11px] text-ink-mute">
                  رصيد كشف الحساب البنكي
                </Label>
                <Input
                  id="stmt-balance"
                  type="number"
                  inputMode="decimal"
                  dir="ltr"
                  value={statementBalance}
                  onChange={(e) => setStatementBalance(e.target.value)}
                  placeholder="0.000"
                  className="h-9"
                />
              </div>
              {reconcileDiff !== null && (
                <div className="col-span-2 sm:col-span-2">
                  <p className="text-[11px] text-ink-mute">الفارق</p>
                  <p
                    className={cn(
                      'num mt-1 text-[16px] font-bold',
                      Math.abs(reconcileDiff) < 0.0005 ? 'text-success-ink' : 'text-danger-ink',
                    )}
                  >
                    {formatMoney(reconcileDiff, currency)}
                    {Math.abs(reconcileDiff) < 0.0005 ? ' — متطابق' : ''}
                  </p>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="surface overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <div className="flex items-center gap-2">
              <BookOpen className="h-4 w-4 text-foreground" />
              <div>
                <h2 className="text-[14px] font-semibold">سجل الحركات</h2>
                <p className="text-[11.5px] text-ink-mute">{filteredRows.length} حركة</p>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {filterChips.map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  onClick={() => {
                    setFilter(chip.key);
                    setVisible(100);
                  }}
                  className={cn(
                    'rounded-full px-3 py-1.5 text-[11.5px] font-semibold transition-colors',
                    filter === chip.key
                      ? 'bg-foreground text-background'
                      : 'bg-canvas-sunken text-ink-mute hover:text-foreground',
                  )}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>

          {filteredRows.length === 0 ? (
            <EmptyState
              icon={BookOpen}
              title="لا توجد حركات"
              description="ستظهر الإيرادات والمصروفات والتحويلات هنا فور تسجيلها على هذه الخزينة."
              className="border-0 bg-transparent"
            />
          ) : (
            <>
              <div className="divide-y divide-border md:hidden">
                {shownRows.map((row) => (
                  <LedgerMobileRow
                    key={`${row.source_type}-${row.event_id}-${row.event_kind}`}
                    row={row}
                    currency={currency}
                    reconcileMode={reconcileMode}
                    onToggleReconciled={() => toggleReconciled(row)}
                  />
                ))}
              </div>
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full text-[12.5px]">
                  <thead>
                    <tr className="border-b border-border bg-canvas-sunken/50 text-[11px] text-ink-mute">
                      {reconcileMode && <th className="px-4 py-2.5 text-start font-semibold">مطابَق</th>}
                      <th className="px-4 py-2.5 text-start font-semibold">التاريخ</th>
                      <th className="px-4 py-2.5 text-start font-semibold">المرجع</th>
                      <th className="px-4 py-2.5 text-start font-semibold">النوع</th>
                      <th className="px-4 py-2.5 text-start font-semibold">البيان</th>
                      <th className="px-4 py-2.5 text-end font-semibold">المبلغ</th>
                      <th className="px-4 py-2.5 text-end font-semibold">الرصيد</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownRows.map((row) => {
                      const href = ledgerLink(row);
                      const kindLabel = LEDGER_KIND_LABELS[row.event_kind] ?? row.event_kind;
                      const isIn = row.direction === 'in';
                      return (
                        <tr
                          key={`${row.source_type}-${row.event_id}-${row.event_kind}`}
                          className={cn(
                            'border-b border-border/70 hover:bg-canvas-sunken/30',
                            reconcileMode && row.reconciled_at && 'bg-success-soft/40',
                          )}
                        >
                          {reconcileMode && (
                            <td className="px-4 py-3">
                              {/* journal-line movements (vouchers, counts, manual entries) cannot be marked yet */}
                              {row.source_type === 'journal' ? (
                                <span className="text-[11px] text-ink-mute" title="المطابقة متاحة للإيراد والمصروف والتحويلات">—</span>
                              ) : (
                              <button
                                type="button"
                                onClick={() => toggleReconciled(row)}
                                disabled={setReconciled.isPending}
                                className="text-foreground disabled:opacity-40"
                                aria-label={row.reconciled_at ? 'إلغاء المطابقة' : 'تعليم كمطابَق'}
                              >
                                {row.reconciled_at ? (
                                  <CheckSquare className="h-4 w-4" />
                                ) : (
                                  <Square className="h-4 w-4 text-ink-mute" />
                                )}
                              </button>
                              )}
                            </td>
                          )}
                          <td className="px-4 py-3 whitespace-nowrap" dir="ltr">
                            {formatShortDate(row.event_date)}
                          </td>
                          <td className="px-4 py-3 font-mono text-[11px] text-ink-mute" dir="ltr">
                            {row.reference ?? row.seq_label ?? '—'}
                          </td>
                          <td className="px-4 py-3">
                            <Badge variant={isIn ? 'success' : row.event_kind.startsWith('TRANSFER') ? 'info' : 'danger'}>
                              {kindLabel}
                            </Badge>
                          </td>
                          <td className="px-4 py-3 max-w-[280px]">
                            <p className="truncate">{row.description ?? '—'}</p>
                            {row.counter_name_ar ? (
                              <p className="mt-0.5 text-[11px] text-ink-mute">
                                {isIn ? 'من' : 'إلى'}:{' '}
                                {href ? (
                                  <Link href={href} className="font-medium text-foreground hover:underline">
                                    {row.counter_name_ar}
                                  </Link>
                                ) : (
                                  row.counter_name_ar
                                )}
                              </p>
                            ) : null}
                          </td>
                          <td className={cn('num px-4 py-3 text-end font-bold tabular-nums', isIn ? 'text-pastel-greenInk' : 'text-pastel-redInk')}>
                            {formatMoney(isIn ? Math.abs(row.signed_amount) : -Math.abs(row.signed_amount), currency, { signed: true })}
                          </td>
                          <td className="num px-4 py-3 text-end font-semibold tabular-nums text-ink-mute">
                            {formatMoney(row.balance_after, currency)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {filteredRows.length > visible && (
                <div className="flex justify-center border-t border-border p-3">
                  <Button variant="outline" size="sm" onClick={() => setVisible((n) => n + 100)}>
                    عرض المزيد (المتبقي: {arabicCount(filteredRows.length - visible, ['حركة واحدة', 'حركتان', 'حركات', 'حركة'])})
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <CashboxTransferDialog
        open={transferOpen}
        onOpenChange={setTransferOpen}
        defaultFromId={cashboxId}
      />
    </>
  );
}

function LedgerMobileRow({
  row,
  currency,
  reconcileMode,
  onToggleReconciled,
}: {
  row: CashboxLedgerRow;
  currency: string;
  reconcileMode?: boolean;
  onToggleReconciled?: () => void;
}) {
  const href = ledgerLink(row);
  const kindLabel = LEDGER_KIND_LABELS[row.event_kind] ?? row.event_kind;
  const isIn = row.direction === 'in';

  return (
    <article className={cn('px-4 py-3.5', reconcileMode && row.reconciled_at && 'bg-success-soft/40')}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          {reconcileMode && row.source_type !== 'journal' && (
            <button
              type="button"
              onClick={onToggleReconciled}
              className="text-foreground"
              aria-label={row.reconciled_at ? 'إلغاء المطابقة' : 'تعليم كمطابَق'}
            >
              {row.reconciled_at ? (
                <CheckSquare className="h-4 w-4" />
              ) : (
                <Square className="h-4 w-4 text-ink-mute" />
              )}
            </button>
          )}
          <Badge variant={isIn ? 'success' : row.event_kind.startsWith('TRANSFER') ? 'info' : 'danger'}>
            {kindLabel}
          </Badge>
        </div>
        <span className={cn('num text-[15px] font-bold tabular-nums', isIn ? 'text-pastel-greenInk' : 'text-pastel-redInk')}>
          {formatMoney(isIn ? Math.abs(row.signed_amount) : -Math.abs(row.signed_amount), currency, { signed: true })}
        </span>
      </div>
      <p className="mt-2 text-[13px] font-medium leading-snug">{row.description ?? '—'}</p>
      {row.counter_name_ar ? (
        <p className="mt-1 text-[12px] text-ink-mute">
          {isIn ? 'من' : 'إلى'}:{' '}
          {href ? (
            <Link href={href} className="font-semibold text-foreground">
              {row.counter_name_ar}
            </Link>
          ) : (
            row.counter_name_ar
          )}
        </p>
      ) : null}
      <div className="mt-2.5 flex items-center justify-between text-[11px] text-ink-mute">
        <span className="font-mono" dir="ltr">
          {row.reference ?? row.seq_label ?? '—'}
        </span>
        <span dir="ltr">{formatDate(row.event_date)}</span>
      </div>
      <p className="mt-1 text-[11px] text-ink-mute">
        الرصيد بعد الحركة:{' '}
        <span className="num font-semibold text-foreground">{formatMoney(row.balance_after, currency)}</span>
      </p>
    </article>
  );
}
