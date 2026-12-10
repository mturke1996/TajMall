import type { TenantRentSummary } from '@/lib/db/queries';
import type { TenantRentStatusKey } from '@/components/tenants/tenant-status-config';
import {
  currentMonthNameAr,
  formatRentMonthPartialProgress,
} from '@/lib/rent-months';
import { MONEY_EPSILON, formatMoney, roundMoney } from '@/lib/utils';

/**
 * The share of a month's rent paid, as a whole percent for a badge. Rounded down and never 100 until the month
 * is fully paid (99.6% must not read as 100% on a "partial" badge), and at least 1 once anything is paid
 * (0.2% must not read as nothing paid).
 */
export function rentPercentPaid(paid: number, amount: number): number {
  if (!(amount > 0)) return paid > MONEY_EPSILON ? 100 : 0;
  if (paid + MONEY_EPSILON >= amount) return 100;
  if (!(paid > MONEY_EPSILON)) return 0;
  return Math.min(99, Math.max(1, Math.floor((paid / amount) * 100)));
}

export type TenantMonthTone = 'emerald' | 'amber' | 'rose' | 'neutral';

export type TenantCurrentMonthPresentation = {
  status: TenantRentStatusKey;
  monthName: string;
  amount: number;
  paid: number;
  remaining: number;
  percentPaid: number;
  headline: string;
  subtitle: string;
  badgeLabel: string;
  badgeDetail: string;
  tone: TenantMonthTone;
  progressLabel: string;
};

export function getTenantCurrentMonthPresentation(
  rent: Pick<
    TenantRentSummary,
    | 'current_month_status'
    | 'current_month_paid'
    | 'current_month_amount'
    | 'monthly_rent'
  >,
  monthlyRentFallback = 0,
): TenantCurrentMonthPresentation {
  const status = (rent.current_month_status ??
    'no_rent_set') as TenantRentStatusKey;
  const amount =
    Number(rent.current_month_amount) ||
    Number(rent.monthly_rent) ||
    monthlyRentFallback ||
    0;
  const paid = Number(rent.current_month_paid) || 0;
  const remaining = Math.max(0, roundMoney(amount - paid));
  const percentPaid = rentPercentPaid(paid, amount);
  const monthName = currentMonthNameAr();
  const progressLabel = formatRentMonthPartialProgress(paid, amount);

  const base = {
    status,
    monthName,
    amount,
    paid,
    remaining,
    percentPaid,
    progressLabel,
  };

  switch (status) {
    case 'paid_full':
      return {
        ...base,
        headline: 'مدفوع بالكامل',
        subtitle:
          amount > 0
            ? `${monthName} · ${formatMoney(paid, 'LYD', { compact: true })} من ${formatMoney(amount, 'LYD', { compact: true })}`
            : `${monthName} · تم تسديد الإيجار`,
        badgeLabel: 'مدفوع بالكامل',
        badgeDetail:
          amount > 0 ? formatMoney(amount, 'LYD', { compact: true }) : monthName,
        tone: 'emerald',
      };
    case 'paid_partial': {
      const halfMonth = percentPaid >= 45 && percentPaid <= 55;
      const headline = halfMonth
        ? 'نصف إيجار الشهر'
        : percentPaid > 0
          ? `دُفع ${percentPaid}% من الإيجار`
          : 'دفع جزئي';
      const badgeLabel = halfMonth ? 'نصف الإيجار' : `دفع جزئي (${percentPaid}%)`;
      return {
        ...base,
        headline,
        subtitle:
          remaining > 0
            ? `مسدّد ${formatMoney(paid, 'LYD', { compact: true })} · متبقي ${formatMoney(remaining, 'LYD', { compact: true })}`
            : progressLabel || `مسدّد ${formatMoney(paid, 'LYD', { compact: true })}`,
        badgeLabel,
        badgeDetail:
          remaining > 0
            ? `متبقي ${formatMoney(remaining, 'LYD', { compact: true })}`
            : progressLabel,
        tone: 'amber',
      };
    }
    case 'unpaid':
      return {
        ...base,
        headline: 'غير مدفوع',
        subtitle:
          amount > 0
            ? `${monthName} · مستحق ${formatMoney(amount, 'LYD', { compact: true })}`
            : monthName,
        badgeLabel: 'غير مدفوع',
        badgeDetail:
          amount > 0
            ? `مستحق ${formatMoney(amount, 'LYD', { compact: true })}`
            : '',
        tone: 'rose',
      };
    case 'exempt':
      return {
        ...base,
        amount: 0,
        paid: 0,
        remaining: 0,
        percentPaid: 0,
        headline: 'مستبعد من المطالبة',
        subtitle: `${monthName} · مستبعد من الإيجار المستحق`,
        badgeLabel: 'مستبعد',
        badgeDetail: '',
        tone: 'neutral',
      };
    default:
      return {
        ...base,
        headline: 'بلا إيجار',
        subtitle: 'لم يُحدد إيجار شهري للشهر الحالي',
        badgeLabel: 'بلا إيجار',
        badgeDetail: '',
        tone: 'neutral',
      };
  }
}
