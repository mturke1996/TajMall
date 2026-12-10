import { currentYear } from '@/lib/rent-months';
import type { TenantChargeWithRelations } from '@/lib/db/types';

/** A year the rent calendar can sensibly show: a typo such as 0202 or 9999 must not open thousands of years. */
const plausibleYear = (y: number) => Number.isInteger(y) && y > 1990 && y <= 2200;

/**
 * Every year from the earliest of `years` to the latest of them and the current year, newest first. A year with
 * no charge between two that have one (charges in 2024 and 2026, none in 2025) is still a year the tenant was
 * there: leaving it out would hide its unpaid months from the account.
 */
export function contiguousRentYears(years: Iterable<number>): number[] {
  const now = currentYear();
  let first = now;
  let last = now;
  for (const y of years) {
    if (!plausibleYear(y)) continue;
    if (y < first) first = y;
    if (y > last) last = y;
  }
  const out: number[] = [];
  for (let y = last; y >= first; y--) out.push(y);
  return out;
}

/**
 * سنوات تقويم الإيجار من مطالبات RENT فقط (وليس من تاريخ المعاملات): from the earliest charge or lease start up
 * to the current year (or a later charge), with no year missing in between. Newest first.
 */
export function deriveTenantRentYears(
  charges: TenantChargeWithRelations[],
  contractStartYear?: number | null,
): number[] {
  const years: number[] = [];
  if (contractStartYear != null) years.push(contractStartYear);
  for (const c of charges) {
    if (c.type === 'RENT' && c.due_date?.length >= 4) years.push(Number(c.due_date.slice(0, 4)));
  }
  return contiguousRentYears(years);
}
