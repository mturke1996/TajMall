'use client';

import { useState, useMemo } from 'react';
import {
  FileText,
  Plus,
  Scale,
  Loader2,
} from 'lucide-react';
import { MallPanelToolbar } from '@/components/mall/panel-toolbar';
import { WriteGuard } from '@/components/auth/write-guard';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import Link from 'next/link';
import { toast } from 'sonner';
import { ContractExpiryAlerts, whenText } from '@/components/mall/contract-expiry-alerts';
import { LeaseSettlementDialog, type SettlementRequest } from '@/components/mall/lease-settlement-dialog';
import { daysBetween } from '@/lib/mall-dates';
import { cn, formatMoney, formatDate, parseAmountInput, preferredCashboxId, todayISODate } from '@/lib/utils';
import { useCashboxes, useContacts } from '@/lib/db/queries';
import { MoneyField } from '@/components/contacts/form/fields';
import { friendlyError } from '@/lib/user-messages';
import {
  useLeaseContracts,
  useCreateLeaseContract,
  useMallUnits
} from '@/lib/db/mall-queries';

export function MallContractsPanel() {
  const { data: contracts = [], isLoading, isError, error, refetch } = useLeaseContracts();
  const { data: contacts = [] } = useContacts();
  const { data: units = [] } = useMallUnits();
  const { data: cashboxes = [] } = useCashboxes();

  const createContract = useCreateLeaseContract();

  const [isOpen, setIsOpen] = useState(false);

  // Form State
  const [tenantId, setTenantId] = useState('');
  const [unitId, setUnitId] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [monthlyRent, setMonthlyRent] = useState('');
  const [servicesAmount, setServicesAmount] = useState('0');
  const [depositAmount, setDepositAmount] = useState('0');
  const [depositCashboxChoice, setDepositCashboxChoice] = useState('');
  const [showErrors, setShowErrors] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // amounts as typed (Arabic digits and separators included); NaN when unreadable
  const rentValue = parseAmountInput(monthlyRent);
  const servicesValue = parseAmountInput(servicesAmount);
  const depositValue = parseAmountInput(depositAmount);
  const amountErrors = {
    rent:
      monthlyRent.trim() === ''
        ? 'أدخل قيمة الإيجار الشهري'
        : !Number.isFinite(rentValue)
          ? 'مبلغ غير صالح: أرقام فقط، وثلاث خانات عشرية على الأكثر'
          : rentValue <= 0
            ? 'الإيجار الشهري يجب أن يكون أكبر من صفر'
            : null,
    services: !Number.isFinite(servicesValue) ? 'مبلغ غير صالح: صفر أو أكثر، وثلاث خانات عشرية على الأكثر' : null,
    deposit: !Number.isFinite(depositValue) ? 'مبلغ غير صالح: صفر أو أكثر، وثلاث خانات عشرية على الأكثر' : null,
  };
  const hasDeposit = Number.isFinite(depositValue) && depositValue > 0;
  const depositCashboxId =
    (depositCashboxChoice && cashboxes.some((c) => c.id === depositCashboxChoice) ? depositCashboxChoice : '') ||
    preferredCashboxId(cashboxes);
  const depositCashbox = cashboxes.find((c) => c.id === depositCashboxId);

  // Filter available tenants (kind = 'TENANT')
  const tenants = useMemo(() => {
    return contacts.filter((c) => c.kind === 'TENANT' && c.is_active !== false);
  }, [contacts]);

  // Filter available units
  const availableUnits = useMemo(() => {
    return units.filter((u) => u.status === 'AVAILABLE');
  }, [units]);
  // a unit leased meanwhile (the list refetches after a failed attempt) is no longer a choice
  const selectedUnitId = availableUnits.some((u) => u.id === unitId) ? unitId : '';

  const handleOpenCreate = () => {
    setTenantId('');
    setUnitId('');
    setStartDate('');
    setEndDate('');
    setMonthlyRent('');
    setServicesAmount('0');
    setDepositAmount('0');
    setDepositCashboxChoice('');
    setShowErrors(false);
    setIsOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tenantId) {
      toast.error('اختر المستأجر');
      return;
    }
    if (!selectedUnitId) {
      toast.error(availableUnits.length === 0 ? 'لا توجد محلات متاحة' : 'اختر المحل');
      return;
    }
    if (!startDate || !endDate) return;
    if (amountErrors.rent || amountErrors.services || amountErrors.deposit) {
      setShowErrors(true);
      return;
    }
    if (hasDeposit && !depositCashboxId) {
      toast.error('لا توجد خزينة نشطة لاستلام التأمين');
      return;
    }
    // ISO dates compare correctly as text; an end before the start would never generate a charge
    if (endDate < startDate) {
      toast.error('تاريخ انتهاء العقد قبل تاريخ بدئه');
      return;
    }

    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      await createContract.mutateAsync({
        tenant_id: tenantId,
        unit_id: selectedUnitId,
        start_date: startDate,
        end_date: endDate,
        monthly_rent: String(rentValue),
        services_amount: String(servicesValue),
        deposit_amount: String(depositValue),
        status: 'ACTIVE',
        deposit_cashbox_id: hasDeposit ? depositCashboxId : null,
      });
      setIsOpen(false);
    } catch {
      // already handled by hook toast
    } finally {
      setIsSubmitting(false);
    }
  };

  // the day the panel opened: stable across re-renders
  const [today] = useState(() => todayISODate());
  // ending a lease goes through its closing statement: arrears, deposit and net are read before it is ended
  const [settling, setSettling] = useState<SettlementRequest | null>(null);

  const getStatusBadge = (s: string) => {
    const configs: Record<string, { label: string; className: string }> = {
      ACTIVE: { label: 'نشط', className: 'border-success-line bg-success-soft text-success-ink' },
      EXPIRED: { label: 'منتهٍ', className: 'border-border bg-canvas-sunken text-ink-soft' },
      TERMINATED: { label: 'مُنهى', className: 'border-danger-line bg-danger-soft text-danger-ink' },
    };
    const c = configs[s] || { label: s, className: 'border-border bg-canvas-sunken text-ink-soft' };
    return (
      <Badge variant="outline" className={`${c.className} font-semibold`}>
        {c.label}
      </Badge>
    );
  };

  return (
    <div className="space-y-4">
      <MallPanelToolbar>
        <WriteGuard permission="document.create">
          <Button
            onClick={handleOpenCreate}
            className="h-11 gap-2 bg-foreground hover:bg-foreground text-background touch-manipulation md:h-9"
          >
            <Plus className="h-4 w-4" />
            توثيق عقد جديد
          </Button>
        </WriteGuard>
      </MallPanelToolbar>

      <ContractExpiryAlerts contracts={contracts} />

      {/* Contracts Table */}
      <Card>
        <CardContent className="pt-6">
          {isLoading ? (
            <div className="divide-y divide-border overflow-hidden rounded-xl border border-border" aria-busy="true">
              <span className="sr-only">جارٍ تحميل عقود الإيجار</span>
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="flex items-center justify-between gap-4 px-3 py-4">
                  <div className="flex flex-col gap-2">
                    <Skeleton className="h-4 w-36" />
                    <Skeleton className="h-3 w-20" />
                  </div>
                  <Skeleton className="h-4 w-24" />
                </div>
              ))}
            </div>
          ) : isError ? (
            <div role="alert" className="flex flex-col items-center justify-center gap-3 rounded-lg border border-danger-line bg-danger-soft p-6 text-center text-danger-ink">
              <p className="font-semibold">تعذّر تحميل عقود الإيجار</p>
              <p className="text-sm">{friendlyError(error)}</p>
              <Button variant="outline" className="h-11 md:h-9" onClick={() => void refetch()}>
                إعادة المحاولة
              </Button>
            </div>
          ) : contracts.length === 0 ? (
            <div className="flex h-64 flex-col items-center justify-center text-muted-foreground">
              <FileText className="h-12 w-12 mb-2 opacity-50 text-muted-foreground" />
              <p className="font-medium text-ink-soft">لا توجد عقود إيجار موثقة بعد</p>
              <WriteGuard permission="document.create">
                <Button onClick={handleOpenCreate} variant="link" className="text-success-ink font-bold">
                  توثيق أول عقد
                </Button>
              </WriteGuard>
            </div>
          ) : (
            <>
            <ul className="divide-y divide-border rounded-xl border border-border overflow-hidden sm:hidden">
              {contracts.map((contract) => (
                <li key={contract.id} className="px-3 py-3.5 bg-card">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      {contract.tenant_id ? (
                        <Link
                          href={`/contacts/${contract.tenant_id}`}
                          className="font-semibold text-[15px] hover:text-foreground"
                        >
                          {contract.tenant?.name || 'مستأجر'}
                        </Link>
                      ) : (
                        <p className="font-semibold">{contract.tenant?.name || '—'}</p>
                      )}
                      <p className="text-[13px] text-ink-mute mt-0.5">
                        محل {contract.unit?.unit_number || '—'}
                      </p>
                    </div>
                    {getStatusBadge(contract.status)}
                  </div>
                  <p className="text-[12px] text-ink-mute mt-2">
                    {formatDate(contract.start_date)} — {formatDate(contract.end_date)}
                  </p>
                  {(() => {
                    const left = contract.status === 'ACTIVE' ? daysBetween(today, contract.end_date) : null;
                    if (left == null || left > 60) return null;
                    return (
                      <p className={cn('text-[12px]', left < 0 ? 'text-danger-ink' : 'text-warning-ink')}>
                        {whenText({ daysLeft: left })}
                        {left < 0 && ' وما زال نشطاً'}
                      </p>
                    );
                  })()}
                  <p className="mt-1 font-bold tabular-nums text-foreground">
                    {formatMoney(Number(contract.monthly_rent), 'LYD')} / شهر
                  </p>
                  {contract.status === 'ACTIVE' && (
                    <WriteGuard permission="document.create">
                      <Button
                        variant="outline"
                        className="mt-3 h-11 w-full touch-manipulation text-ink-soft"
                        aria-label={`تصفية عقد ${contract.tenant?.name || 'المستأجر'}${contract.unit?.unit_number ? ` محل ${contract.unit.unit_number}` : ''}`}
                        onClick={(e) => setSettling({ contract, opener: e.currentTarget })}
                      >
                        <Scale className="stroke-[1.6]" aria-hidden />
                        تصفية
                      </Button>
                    </WriteGuard>
                  )}
                </li>
              ))}
            </ul>
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="border-b border-border text-[12.5px] text-ink-mute">
                    <th scope="col" className="px-3 pb-2.5 text-start font-medium">المستأجر</th>
                    <th scope="col" className="px-3 pb-2.5 text-start font-medium">المدة</th>
                    <th scope="col" className="px-3 pb-2.5 text-end font-medium">الإيجار الشهري</th>
                    <th scope="col" className="px-3 pb-2.5 text-end font-medium">الخدمات</th>
                    <th scope="col" className="px-3 pb-2.5 text-end font-medium">التأمين</th>
                    <th scope="col" className="px-3 pb-2.5 text-start font-medium">الحالة</th>
                    <th scope="col" className="px-3 pb-2.5 text-end font-medium">
                      <span className="sr-only">إجراءات</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {contracts.map((contract) => {
                    const daysLeft = contract.status === 'ACTIVE' ? daysBetween(today, contract.end_date) : null;
                    const pastEnd = daysLeft != null && daysLeft < 0;
                    const endingSoon = daysLeft != null && daysLeft >= 0 && daysLeft <= 60;
                    return (
                      <tr key={contract.id} className="hover:bg-canvas-sunken/50">
                        <td className="px-3 py-2.5">
                          {contract.tenant_id ? (
                            <Link href={`/contacts/${contract.tenant_id}`} className="font-medium text-foreground hover:underline">
                              {contract.tenant?.name || 'مستأجر'}
                            </Link>
                          ) : (
                            <span className="font-medium text-foreground">{contract.tenant?.name || 'مستأجر غير معروف'}</span>
                          )}
                          <span className="block text-[12px] text-ink-mute">
                            {contract.unit?.unit_number ? `محل ${contract.unit.unit_number}` : 'بلا وحدة'}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-ink-soft">
                          {formatDate(contract.start_date)} — {formatDate(contract.end_date)}
                          {(pastEnd || endingSoon) && daysLeft != null && (
                            <span className={cn('block text-[12px]', pastEnd ? 'text-danger-ink' : 'text-warning-ink')}>
                              {whenText({ daysLeft })}
                              {pastEnd && ' وما زال نشطاً'}
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-end font-medium tabular-nums">
                          {formatMoney(Number(contract.monthly_rent), 'LYD')}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-end tabular-nums text-ink-soft">
                          {Number(contract.services_amount) > 0 ? formatMoney(Number(contract.services_amount), 'LYD') : '—'}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-end tabular-nums text-ink-soft">
                          {Number(contract.deposit_amount) > 0 ? formatMoney(Number(contract.deposit_amount), 'LYD') : '—'}
                        </td>
                        <td className="px-3 py-2.5">{getStatusBadge(contract.status)}</td>
                        <td className="px-3 py-2.5 text-end">
                          {contract.status === 'ACTIVE' && (
                            <WriteGuard permission="document.create">
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-9 gap-1.5 text-[12.5px] text-ink-soft"
                                aria-label={`تصفية عقد ${contract.tenant?.name || 'المستأجر'}${contract.unit?.unit_number ? ` محل ${contract.unit.unit_number}` : ''}`}
                                onClick={(e) => setSettling({ contract, opener: e.currentTarget })}
                              >
                                <Scale className="stroke-[1.6]" aria-hidden />
                                تصفية
                              </Button>
                            </WriteGuard>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            </>
          )}
        </CardContent>
      </Card>

      <LeaseSettlementDialog request={settling} onOpenChange={(open) => !open && setSettling(null)} />

      {/* Document New Contract Dialog */}
      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle>توثيق عقد إيجار تجاري جديد</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="tenant">المستأجر</Label>
              <Select value={tenantId} onValueChange={setTenantId}>
                <SelectTrigger id="tenant">
                  <SelectValue placeholder="اختر مستأجراً من القائمة" />
                </SelectTrigger>
                <SelectContent>
                  {tenants.map((tenant) => (
                    <SelectItem key={tenant.id} value={tenant.id}>
                      {tenant.name} {tenant.shop_number ? `(${tenant.shop_number})` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="unit">المحل التجاري</Label>
              <Select value={selectedUnitId} onValueChange={setUnitId}>
                <SelectTrigger id="unit">
                  <SelectValue placeholder="اختر محلاً تجارياً متاحاً" />
                </SelectTrigger>
                <SelectContent>
                  {availableUnits.map((unit) => (
                    <SelectItem key={unit.id} value={unit.id}>
                      محل {unit.unit_number} (الدور {unit.floor} - {unit.area_sqm} م²)
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="start-date">تاريخ بدء العقد</Label>
                <Input
                  id="start-date"
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="end-date">تاريخ انتهاء العقد</Label>
                <Input
                  id="end-date"
                  type="date"
                  value={endDate}
                  min={startDate || undefined}
                  onChange={(e) => setEndDate(e.target.value)}
                  required
                />
              </div>
            </div>

            <MoneyField
              id="rent"
              label="قيمة الإيجار الشهري (د.ل)"
              placeholder="0.000"
              required
              value={monthlyRent}
              onChange={setMonthlyRent}
              error={showErrors ? amountErrors.rent : null}
            />

            <div className="grid grid-cols-2 gap-4">
              <MoneyField
                id="services"
                label="رسوم الصيانة والخدمات الشهرية (د.ل)"
                placeholder="0.000"
                value={servicesAmount}
                onChange={setServicesAmount}
                error={showErrors ? amountErrors.services : null}
              />
              <MoneyField
                id="deposit"
                label="مبلغ التأمين (د.ل)، مسترد عند الإخلاء"
                placeholder="0.000"
                value={depositAmount}
                onChange={setDepositAmount}
                error={showErrors ? amountErrors.deposit : null}
              />
            </div>
            {hasDeposit && (
              <div className="space-y-2">
                <Label htmlFor="deposit-cashbox">خزينة استلام التأمين</Label>
                <Select value={depositCashboxId} onValueChange={setDepositCashboxChoice}>
                  <SelectTrigger id="deposit-cashbox">
                    <SelectValue placeholder={cashboxes.length ? 'اختر الخزينة' : 'لا توجد خزينة نشطة'} />
                  </SelectTrigger>
                  <SelectContent>
                    {cashboxes.map((cb) => (
                      <SelectItem key={cb.id} value={cb.id}>
                        {cb.name_ar}
                        {cb.bank_name ? ` · ${cb.bank_name}` : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[12px] text-ink-mute">
                  يُسجَّل التأمين قبضاً مرحَّلاً في {depositCashbox?.name_ar ?? 'الخزينة المختارة'} بتاريخ بدء العقد
                  {depositCashbox?.kind === 'BANK' ? ' (تحويل مصرفي)' : ''}. إن كان مسجّلاً في الدفاتر من قبل فاتركه صفراً.
                </p>
              </div>
            )}

            <DialogFooter className="gap-2 pt-4">
              <Button type="submit" disabled={isSubmitting}>
                {isSubmitting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  'توثيق العقد وتأمين المحل'
                )}
              </Button>
              <Button type="button" variant="outline" onClick={() => setIsOpen(false)}>
                إلغاء
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
