'use client';

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';
import { chargeBelongsToTenant } from '@/lib/rent-calendar-from-charges';
import { toast } from 'sonner';
import type {
  FiscalPeriodRow,
  MallUnitRow,
  LeaseContractRow,
  LeaseContractWithRelations,
  TenantChargeRow,
  TenantChargeWithRelations,
  AccountMappingRow
} from './types';
import { formatMoney, preferredCashboxId, todayISODate } from '@/lib/utils';
import { invalidateMoneyQueries } from '@/lib/db/invalidate';
import { friendlyError } from '@/lib/user-messages';
import { fetchAllPages } from '@/lib/db/fetch-all';

export const mqk = {
  fiscalPeriods: ['fiscal_periods'] as const,
  mallUnits: ['mall_units'] as const,
  leaseContracts: ['lease_contracts'] as const,
  tenantCharges: (contractId?: string) => ['tenant_charges', contractId ?? 'ALL'] as const,
  tenantChargesForTenant: (tenantId: string) =>
    ['tenant_charges', 'tenant', tenantId] as const,
  trialBalance: (year: number) => ['trial_balance', year] as const,
  profitLoss: (year: number, period: string, quarter?: number | null, month?: number | null) => 
    ['profit_loss', year, period, quarter ?? 'none', month ?? 'none'] as const,
  cashFlow: (year: number) => ['cash_flow', year] as const,
  ledger: (categoryId: string, start?: string, end?: string) => ['ledger', categoryId, start ?? '', end ?? ''] as const,
  balanceSheet: (asOf: string) => ['balance_sheet', asOf] as const,
  tenantArAging: (asOf: string) => ['tenant_ar_aging', asOf] as const,
};

// ── Fiscal Periods ────────────────────────────────────────────────
export function useFiscalPeriods() {
  return useQuery<FiscalPeriodRow[]>({
    queryKey: mqk.fiscalPeriods,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from('fiscal_periods')
        .select('*')
        .order('start_date', { ascending: false });
      if (error) throw error;
      return (data as FiscalPeriodRow[]) ?? [];
    },
  });
}

export function useCreateFiscalPeriod() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: Omit<FiscalPeriodRow, 'id' | 'created_at' | 'updated_at' | 'closed_at' | 'closed_by'>) => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from('fiscal_periods')
        .insert(input)
        .select()
        .single();
      if (error) throw error;
      return data as FiscalPeriodRow;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: mqk.fiscalPeriods });
      toast.success('تم إنشاء الفترة المالية بنجاح');
    },
    onError: (err: any) => {
      toast.error(friendlyError(err, 'فشل إنشاء الفترة المالية'));
    }
  });
}

export function useCloseFiscalPeriod() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { id: string; closed: boolean }) => {
      const supabase = createSupabaseBrowserClient();
      const { data: auth } = await supabase.auth.getUser();
      const patch = vars.closed ? {
        is_closed: true,
        closed_at: new Date().toISOString(),
        closed_by: auth?.user?.id ?? null
      } : {
        is_closed: false,
        closed_at: null,
        closed_by: null
      };

      const { error } = await supabase
        .from('fiscal_periods')
        .update(patch)
        .eq('id', vars.id);
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: mqk.fiscalPeriods });
      invalidateMoneyQueries(qc);
      toast.success('تم تحديث حالة إغلاق الفترة المالية');
    },
    onError: (err: any) => {
      toast.error(friendlyError(err, 'فشل تحديث حالة الإغلاق'));
    }
  });
}

export type YearClosePreview = {
  year: number;
  already_closed: boolean;
  existing_journal_id: string | null;
  total_revenue: number;
  total_expense: number;
  net_income: number;
  open_periods: number;
  closed_periods: number;
  can_close: boolean;
};

/** معاينة إقفال السنة — قراءة فقط، بلا أي تعديل */
export function usePreviewFiscalYearClose() {
  return useMutation({
    mutationFn: async (year: number) => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc('preview_fiscal_year_close', {
        p_year: year,
      });
      if (error) throw error;
      const d = data as Record<string, unknown>;
      return {
        year: Number(d.year),
        already_closed: Boolean(d.already_closed),
        existing_journal_id: (d.existing_journal_id as string) ?? null,
        total_revenue: Number(d.total_revenue ?? 0),
        total_expense: Number(d.total_expense ?? 0),
        net_income: Number(d.net_income ?? 0),
        open_periods: Number(d.open_periods ?? 0),
        closed_periods: Number(d.closed_periods ?? 0),
        can_close: Boolean(d.can_close),
      } satisfies YearClosePreview;
    },
    onError: (err: Error) => {
      toast.error(friendlyError(err, 'تعذّرت معاينة إقفال السنة'));
    },
  });
}

/** إقفال سنوي يدوي بعد المعاينة — لا يُغلق الفترات إلا إذا طُلب */
export function useCloseFiscalYear() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { year: number; closePeriods?: boolean }) => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc('close_fiscal_year', {
        p_year: vars.year,
        p_close_periods: vars.closePeriods ?? false,
      });
      if (error) throw error;
      return data as {
        year: number;
        journal_id: string;
        total_revenue: number;
        total_expense: number;
        net_income: number;
        periods_closed: number;
        periods_auto_closed: boolean;
      };
    },
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: mqk.fiscalPeriods });
      qc.invalidateQueries({ queryKey: ['categories'] });
      invalidateMoneyQueries(qc);
      toast.success(`تم إنشاء قيد إقفال سنة ${data.year}`, {
        description: `صافي النتيجة: ${formatMoney(data.net_income)}${
          data.periods_auto_closed ? ' · أُغلقت فترات السنة' : ' · أغلق الفترات يدوياً إن رغبت'
        }`,
      });
    },
    onError: (err: Error) => {
      toast.error(friendlyError(err, 'فشل إقفال السنة المالية'));
    },
  });
}

// ── Mall Units ────────────────────────────────────────────────────
export function useMallUnits() {
  return useQuery<MallUnitRow[]>({
    queryKey: mqk.mallUnits,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from('mall_units')
        .select('*')
        .order('unit_number', { ascending: true });
      if (error) throw error;
      return (data as MallUnitRow[]) ?? [];
    },
  });
}

export function useCreateMallUnit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: Omit<MallUnitRow, 'id' | 'created_at' | 'updated_at'>) => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from('mall_units')
        .insert(input)
        .select()
        .single();
      if (error) throw error;
      return data as MallUnitRow;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: mqk.mallUnits });
      toast.success('تمت إضافة المحل بنجاح');
    },
    onError: (err: any) => {
      toast.error(friendlyError(err, 'فشل إضافة المحل'));
    }
  });
}

export function useUpdateMallUnit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { id: string } & Partial<MallUnitRow>) => {
      const supabase = createSupabaseBrowserClient();
      const { id, ...patch } = vars;
      const { data, error } = await supabase
        .from('mall_units')
        .update(patch)
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      return data as MallUnitRow;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: mqk.mallUnits });
      toast.success('تم تحديث بيانات المحل بنجاح');
    },
    onError: (err: any) => {
      toast.error(friendlyError(err, 'فشل تحديث بيانات المحل'));
    }
  });
}

export function useDeleteMallUnit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const supabase = createSupabaseBrowserClient();
      const { error } = await supabase.from('mall_units').delete().eq('id', id);
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: mqk.mallUnits });
      toast.success('تم حذف المحل بنجاح');
    },
    onError: (err: any) => {
      toast.error(friendlyError(err, 'لا يمكن حذف المحل لوجود عقود مرتبطة به'));
    }
  });
}

// ── Lease Contracts ───────────────────────────────────────────────
export function useLeaseContracts() {
  return useQuery<LeaseContractWithRelations[]>({
    queryKey: mqk.leaseContracts,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from('lease_contracts')
        .select(`
          *,
          unit:mall_units(id, unit_number, floor, area_sqm),
          tenant:contacts(id, name, phone)
        `)
        .order('start_date', { ascending: false });
      if (error) throw error;
      return (data as any[]) ?? [];
    },
  });
}

export function useTenantLeaseContracts(tenantId: string | undefined) {
  return useQuery<LeaseContractWithRelations[]>({
    queryKey: [...mqk.leaseContracts, 'tenant', tenantId ?? ''],
    enabled: !!tenantId,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from('lease_contracts')
        .select(`
          *,
          unit:mall_units(id, unit_number, floor, area_sqm),
          tenant:contacts(id, name, phone)
        `)
        .eq('tenant_id', tenantId!)
        .order('start_date', { ascending: false });
      if (error) throw error;
      return (data as LeaseContractWithRelations[]) ?? [];
    },
  });
}

/** The method a receipt into this cash box is recorded with: a bank account takes a transfer, a card terminal a card. */
function methodForCashboxKind(kind: string | null | undefined): 'CASH' | 'TRANSFER' | 'CARD' {
  if (kind === 'BANK') return 'TRANSFER';
  if (kind === 'CARD') return 'CARD';
  return 'CASH';
}

export type CreateLeaseContractInput = Omit<LeaseContractRow, 'id' | 'created_at' | 'updated_at'> & {
  /** where a deposit above zero is received; the preferred cash box when left out */
  deposit_cashbox_id?: string | null;
};

/** An error whose rollback did not finish: its message already says what is left to clean up by hand. */
class LeaseRollbackError extends Error {
  readonly rollbackIncomplete = true;
}

export function useCreateLeaseContract() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ deposit_cashbox_id, ...input }: CreateLeaseContractInput) => {
      const supabase = createSupabaseBrowserClient();
      const depositAmount = Number(input.deposit_amount) || 0;

      // ── Reads first: nothing is written until every check has passed ──
      const { data: unit, error: unitSelErr } = await supabase
        .from('mall_units')
        .select('unit_number, floor, status')
        .eq('id', input.unit_id)
        .maybeSingle();
      if (unitSelErr) throw unitSelErr;
      if (!unit) throw new Error('المحل المختار لم يعد موجوداً. حدّث الصفحة واختر محلاً آخر.');
      if (unit.status !== 'AVAILABLE') {
        throw new Error(`المحل ${unit.unit_number} لم يعد متاحاً (ربما وُثّق له عقد للتو). حدّث الصفحة واختر محلاً متاحاً.`);
      }

      const { data: contactBefore, error: contactSelErr } = await supabase
        .from('contacts')
        .select('monthly_rent, shop_number, floor')
        .eq('id', input.tenant_id)
        .maybeSingle();
      if (contactSelErr) throw contactSelErr;
      if (!contactBefore) throw new Error('المستأجر المختار لم يعد موجوداً. حدّث الصفحة ثم أعد المحاولة.');

      let deposit: { categoryId: string; cashboxId: string; method: 'CASH' | 'TRANSFER' | 'CARD' } | null = null;
      if (depositAmount > 0) {
        const { data: cat, error: catErr } = await supabase
          .from('categories')
          .select('id')
          .eq('code', 'LIA-DEP')
          .maybeSingle();
        if (catErr) throw catErr;
        const { data: boxes, error: cashErr } = await supabase
          .from('cashboxes')
          .select('id, kind, code')
          .eq('active', true)
          .order('code');
        if (cashErr) throw cashErr;
        const list = (boxes ?? []) as Array<{ id: string; kind: string; code: string | null }>;
        const box = deposit_cashbox_id
          ? list.find((b) => b.id === deposit_cashbox_id)
          : list.find((b) => b.id === preferredCashboxId(list));
        if (!cat) throw new Error('لا يمكن تسجيل تأمين العقد: بند LIA-DEP غير موجود في دليل البنود.');
        if (!box) {
          throw new Error(
            deposit_cashbox_id
              ? 'الخزينة المختارة لاستلام التأمين لم تعد نشطة. اختر خزينة أخرى.'
              : 'لا يمكن تسجيل تأمين العقد: لا توجد خزينة نشطة.',
          );
        }
        deposit = { categoryId: cat.id, cashboxId: box.id, method: methodForCashboxKind(box.kind) };
      }

      // ── Writes, each one undone in reverse order if a later one fails ──
      let contractId: string | null = null;
      let unitMarked = false;
      let contactSynced = false;

      const rollbackLease = async (): Promise<{ failed: string[]; remaining: string[] }> => {
        const failed: string[] = [];
        const remaining: string[] = [];
        if (contactSynced) {
          const { error } = await supabase
            .from('contacts')
            .update({
              monthly_rent: contactBefore.monthly_rent ?? null,
              shop_number: contactBefore.shop_number ?? null,
              floor: contactBefore.floor ?? null,
            })
            .eq('id', input.tenant_id);
          if (error) {
            failed.push('إرجاع بيانات المستأجر');
            remaining.push(
              `أعد الإيجار الشهري ورقم المحل والدور في ملف المستأجر إلى ما كانت عليه (${contactBefore.monthly_rent ?? '—'} · ${contactBefore.shop_number ?? '—'} · ${contactBefore.floor ?? '—'})`,
            );
          }
        }
        if (unitMarked) {
          const { data, error } = await supabase
            .from('mall_units')
            .update({ status: 'AVAILABLE' })
            .eq('id', input.unit_id)
            .select('id');
          if (error || !data?.length) {
            failed.push('إرجاع المحل إلى «متاح»');
            remaining.push(`أعد حالة المحل ${unit.unit_number} إلى «متاح»`);
          }
        }
        if (contractId) {
          const { data, error } = await supabase
            .from('lease_contracts')
            .delete()
            .eq('id', contractId)
            .select('id');
          if (error || !data?.length) {
            failed.push('حذف العقد');
            remaining.push(`احذف العقد غير المكتمل رقم ${contractId.slice(0, 8)} للمحل ${unit.unit_number}`);
          }
        }
        return { failed, remaining };
      };

      const failWith = async (cause: unknown, step: string): Promise<never> => {
        const { failed, remaining } = await rollbackLease();
        if (!failed.length) throw cause;
        throw new LeaseRollbackError(
          `فشلت خطوة «${step}»: ${friendlyError(cause, 'خطأ غير معروف')} ` +
            `ثم تعذّر التراجع عن: ${failed.join('، ')}. ` +
            `ما يلزم تنظيفه يدوياً: ${remaining.join('؛ ')}.`,
        );
      };

      // 1. the contract
      const { data: contract, error: err } = await supabase
        .from('lease_contracts')
        .insert(input)
        .select()
        .single();
      if (err) throw err;
      contractId = contract.id as string;

      // 2. the unit becomes occupied only if it is still available (another person may have leased it meanwhile)
      const { data: marked, error: unitErr } = await supabase
        .from('mall_units')
        .update({ status: 'OCCUPIED' })
        .eq('id', input.unit_id)
        .eq('status', 'AVAILABLE')
        .select('id');
      if (unitErr) return failWith(unitErr, 'تعليم المحل مشغولاً');
      if (!marked?.length) {
        return failWith(
          new Error(`المحل ${unit.unit_number} لم يعد متاحاً (ربما وُثّق له عقد للتو). حدّث الصفحة واختر محلاً متاحاً.`),
          'تعليم المحل مشغولاً',
        );
      }
      unitMarked = true;

      // 3. the tenant's file carries the rent and the shop
      const { error: contactErr } = await supabase
        .from('contacts')
        .update({
          monthly_rent: input.monthly_rent,
          shop_number: unit.unit_number ?? null,
          floor: unit.floor ?? null,
        })
        .eq('id', input.tenant_id);
      if (contactErr) return failWith(contactErr, 'تحديث بيانات المستأجر');
      contactSynced = true;

      // 4. the deposit last: once it is posted there is nothing after it that could fail
      if (deposit) {
        const { data: auth } = await supabase.auth.getUser();
        const { error: depErr } = await supabase.from('transactions').insert({
          kind: 'REVENUE',
          status: 'POSTED',
          method: deposit.method,
          amount: depositAmount,
          currency: 'LYD',
          tx_date: input.start_date,
          description: `تأمين مستحق العقد رقم ${contractId.slice(0, 8)} للمستأجر`,
          category_id: deposit.categoryId,
          cashbox_id: deposit.cashboxId,
          contact_id: input.tenant_id,
          contact_type: 'PAYER',
          created_by: auth?.user?.id ?? null,
          posted_at: new Date().toISOString(),
        });
        if (depErr) return failWith(depErr, 'تسجيل تأمين العقد');
      }

      return contract as LeaseContractRow;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: mqk.leaseContracts });
      qc.invalidateQueries({ queryKey: mqk.mallUnits });
      invalidateMoneyQueries(qc);
      toast.success('تم توثيق عقد الإيجار بنجاح وتأمين المحل');
    },
    onError: (err: any) => {
      // whatever happened, the unit list and contracts may have changed underneath the form
      qc.invalidateQueries({ queryKey: mqk.leaseContracts });
      qc.invalidateQueries({ queryKey: mqk.mallUnits });
      if (err instanceof LeaseRollbackError) {
        qc.invalidateQueries({ queryKey: ['contacts'] });
        toast.error(err.message, { duration: Infinity, closeButton: true });
        return;
      }
      toast.error(friendlyError(err, 'فشل إنشاء عقد الإيجار'));
    }
  });
}

export function useTerminateLeaseContract() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { id: string; unitId: string }) => {
      const supabase = createSupabaseBrowserClient();

      // select the row back: an update the database filters out (no permission) returns no error and no rows
      const { data: ended, error } = await supabase
        .from('lease_contracts')
        .update({ status: 'TERMINATED', end_date: todayISODate() })
        .eq('id', vars.id)
        .select('id');
      if (error) throw error;
      if (!ended || ended.length === 0) throw new Error('لم يُنهَ العقد: ليست لديك صلاحية تعديله أو لم يعد موجوداً');

      const { error: unitErr } = await supabase
        .from('mall_units')
        .update({ status: 'AVAILABLE' })
        .eq('id', vars.unitId);
      if (unitErr) throw unitErr;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: mqk.leaseContracts });
      qc.invalidateQueries({ queryKey: mqk.mallUnits });
      // the tenant's later months stop being claimed
      invalidateMoneyQueries(qc);
      toast.success('تم إنهاء عقد الإيجار وتفريغ المحل');
    },
    onError: (err: any) => {
      toast.error(friendlyError(err, 'فشل إنهاء العقد'));
    }
  });
}

/**
 * Moves a running lease's end date later: the renewal. The rent, the deposit and the charges already
 * made stay as they are; the database refuses a date that overlaps another active lease on the unit.
 */
export function useExtendLeaseContract() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { id: string; endDate: string }) => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from('lease_contracts')
        .update({ end_date: vars.endDate })
        .eq('id', vars.id)
        .eq('status', 'ACTIVE')
        .select('id')
        .maybeSingle();
      if (error) throw error;
      if (!data) throw new Error('العقد غير موجود أو لم يعد نشطاً.');
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: mqk.leaseContracts });
      invalidateMoneyQueries(qc);
      toast.success('تم تمديد العقد');
    },
    onError: (err: any) => {
      toast.error(friendlyError(err, 'تعذّر تمديد العقد'));
    },
  });
}

// ── Tenant Charges ────────────────────────────────────────────────
const TENANT_CHARGE_SELECT = `
  *,
  contract:lease_contracts(
    id,
    tenant_id,
    start_date,
    end_date,
    monthly_rent,
    unit:mall_units(id, unit_number, floor),
    tenant:contacts(id, name, phone)
  ),
  journal:journal_entries(id, number, entry_date, description, status),
  rent_journal_links:tenant_rent_journal_links(
    id,
    amount,
    journal_entry_id,
    journal:journal_entries(id, number, entry_date, description, status, source_type, source_id)
  )
`;

/** Every charge (or one contract's), newest first, with its lease and month links. */
export function fetchTenantCharges(
  supabase: ReturnType<typeof createSupabaseBrowserClient>,
  contractId?: string,
): Promise<TenantChargeWithRelations[]> {
  // every charge, not the first 1,000: 68 tenants × two years already pass that
  return fetchAllPages<TenantChargeWithRelations>((from, to) => {
    let q = supabase
      .from('tenant_charges')
      .select(TENANT_CHARGE_SELECT)
      .order('due_date', { ascending: false })
      .order('id')
      .range(from, to);
    if (contractId) q = q.eq('contract_id', contractId);
    return q as unknown as PromiseLike<{ data: TenantChargeWithRelations[] | null; error: unknown }>;
  });
}

export function useTenantCharges(contractId?: string) {
  return useQuery<TenantChargeWithRelations[]>({
    queryKey: mqk.tenantCharges(contractId),
    queryFn: () => fetchTenantCharges(createSupabaseBrowserClient(), contractId),
  });
}

export function useTenantChargesForTenant(tenantId: string) {
  return useQuery<TenantChargeWithRelations[]>({
    queryKey: mqk.tenantChargesForTenant(tenantId),
    enabled: !!tenantId,
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data: contracts, error: contractsErr } = await supabase
        .from('lease_contracts')
        .select('id')
        .eq('tenant_id', tenantId);
      if (contractsErr) throw contractsErr;
      const contractIds = (contracts ?? []).map((c) => c.id).filter(Boolean);
      if (contractIds.length === 0) return [];

      const { data, error } = await supabase
        .from('tenant_charges')
        .select(TENANT_CHARGE_SELECT)
        .in('contract_id', contractIds)
        .order('due_date', { ascending: false });
      if (error) throw error;
      return ((data as TenantChargeWithRelations[]) ?? []).filter((c) =>
        chargeBelongsToTenant(c, tenantId),
      );
    },
  });
}

export function useCreateTenantCharge() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: Omit<TenantChargeRow, 'id' | 'created_at' | 'updated_at' | 'status' | 'total_paid' | 'journal_entry_id'>) => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase
        .from('tenant_charges')
        .insert(input)
        .select()
        .single();
      if (error) throw error;
      return data as TenantChargeRow;
    },
    onSuccess: () => {
      invalidateMoneyQueries(qc);
      toast.success('تم تسجيل المطالبة وقيدها في دفتر اليومية');
    },
    onError: (err: any) => {
      toast.error(friendlyError(err, 'فشل تسجيل المطالبة'));
    }
  });
}

export function useGenerateMonthlyCharges() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (targetMonth: string) => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc('generate_monthly_charges', {
        p_month: targetMonth,
      });
      if (error) throw error;
      const payload = (data ?? {}) as {
        created?: number;
        rent_created?: number;
        service_created?: number;
      };
      return Number(payload.created ?? 0);
    },
    onSuccess: (count) => {
      invalidateMoneyQueries(qc);
      toast.success(
        count > 0
          ? `تم توليد ${count} مطالبة إيجار وخدمات`
          : 'لا مطالبات جديدة — الشهر مولَّد مسبقاً أو معفى',
      );
    },
    onError: (err: unknown) => {
      toast.error(friendlyError(err, 'تعذّر توليد المطالبات الشهرية'));
    },
  });
}

// ── Financial Reports Hooks ───────────────────────────────────────
export function useTrialBalance(year: number) {
  return useQuery({
    queryKey: mqk.trialBalance(year),
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc('get_trial_balance', { p_year: year });
      if (error) throw error;
      return data;
    },
  });
}

export function useProfitLoss(year: number, period: string, quarter?: number | null, month?: number | null) {
  return useQuery({
    queryKey: mqk.profitLoss(year, period, quarter, month),
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc('get_profit_loss', {
        p_year: year,
        p_period: period,
        p_quarter: quarter || null,
        p_month: month !== undefined && month !== null ? month : null
      });
      if (error) throw error;
      return data;
    },
  });
}

export function useCashFlow(year: number) {
  return useQuery({
    queryKey: mqk.cashFlow(year),
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc('get_cash_flow', { p_year: year });
      if (error) throw error;
      return data;
    },
  });
}

export type GeneralLedgerLineRow = {
  debit: number;
  credit: number;
  description: string | null;
  entry_date: string;
  journal_number: number;
  journal_reference: string | null;
  journal_id: string;
};

export type GeneralLedgerResult = {
  openingDebit: number;
  openingCredit: number;
  lines: GeneralLedgerLineRow[];
};

export function useGeneralLedger(categoryId: string, startDate?: string, endDate?: string) {
  return useQuery<GeneralLedgerResult>({
    queryKey: mqk.ledger(categoryId, startDate, endDate),
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();

      const { data, error } = await supabase.rpc('get_general_ledger_lines', {
        p_category_id: categoryId,
        p_start_date: startDate || null,
        p_end_date: endDate || null,
      });

      if (!error && data) {
        const obj = data as Record<string, unknown>;
        const lines = ((obj.lines as Array<Record<string, unknown>>) ?? []).map((row) => ({
          debit: Number(row.debit ?? 0),
          credit: Number(row.credit ?? 0),
          description: (row.line_description as string) ?? null,
          entry_date: row.entry_date as string,
          journal_number: Number(row.journal_number ?? 0),
          journal_reference: (row.journal_reference as string) ?? null,
          journal_id: row.journal_id as string,
        }));
        return {
          openingDebit: Number(obj.opening_debit ?? 0),
          openingCredit: Number(obj.opening_credit ?? 0),
          lines,
        };
      }

      if (error) {
        const msg = error.message ?? '';
        const rpcMissing =
          msg.includes('get_general_ledger_lines') ||
          msg.includes('schema cache') ||
          error.code === 'PGRST202';

        if (!rpcMissing) throw error;

        // Fallback: manual join via two queries
        const { data: lines, error: linesErr } = await supabase
          .from('journal_lines')
          .select('debit, credit, description, journal_id')
          .eq('category_id', categoryId);

        if (linesErr) throw linesErr;
        if (!lines?.length) return { openingDebit: 0, openingCredit: 0, lines: [] };

        const journalIds = [...new Set(lines.map((l) => l.journal_id as string))];
        let jq = supabase
          .from('journal_entries')
          .select('id, number, reference, entry_date, status')
          .in('id', journalIds)
          .eq('status', 'POSTED');

        if (startDate) jq = jq.gte('entry_date', startDate);
        if (endDate) jq = jq.lte('entry_date', endDate);

        const { data: journals, error: jErr } = await jq;
        if (jErr) throw jErr;

        const jMap = new Map((journals ?? []).map((j) => [j.id as string, j]));

        const merged: GeneralLedgerLineRow[] = [];
        for (const l of lines) {
          const j = jMap.get(l.journal_id as string);
          if (!j) continue;
          merged.push({
            debit: Number(l.debit ?? 0),
            credit: Number(l.credit ?? 0),
            description: l.description as string | null,
            entry_date: j.entry_date as string,
            journal_number: Number(j.number ?? 0),
            journal_reference: (j.reference as string) ?? null,
            journal_id: j.id as string,
          });
        }

        merged.sort((a, b) => {
          const da = new Date(a.entry_date).getTime();
          const db = new Date(b.entry_date).getTime();
          if (da !== db) return da - db;
          return a.journal_number - b.journal_number;
        });

        return { openingDebit: 0, openingCredit: 0, lines: merged };
      }

      // No error and no data — return an empty ledger.
      return { openingDebit: 0, openingCredit: 0, lines: [] };
    },
    enabled: !!categoryId,
  });
}

export function useBalanceSheet(asOf: string) {
  return useQuery({
    queryKey: mqk.balanceSheet(asOf),
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc('get_balance_sheet', { p_as_of: asOf });
      if (error) throw error;
      return data;
    },
    enabled: !!asOf,
  });
}

export function useTenantArAging(asOf: string) {
  return useQuery({
    queryKey: mqk.tenantArAging(asOf),
    queryFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc('get_tenant_ar_aging', { p_as_of: asOf });
      if (error) throw error;
      return data;
    },
    enabled: !!asOf,
  });
}

export function useBackfillTransactions() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const supabase = createSupabaseBrowserClient();
      const { data, error } = await supabase.rpc('backfill_existing_transactions_to_ledger');
      if (error) throw error;
      return data as string;
    },
    onSuccess: (res) => {
      toast.success(res);
      invalidateMoneyQueries(qc);
    },
    onError: (err: { message?: string }) => {
      toast.error(friendlyError(err, 'فشل الترحيل التراكمي'));
    },
  });
}
