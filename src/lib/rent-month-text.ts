/**
 * Reading which rent month a payment's description names ("إيجار شهر ديسمبر", "سداد إيجار ديسمبر 2025 ويناير").
 * One set of rules shared by the period journal (extractTargetRentMonth), the landlord schedule
 * (landlordPaymentMonthKey) and the obligation months (namedMonthKeys), so they can never disagree.
 *
 * The rules:
 *   - months are taken in the order they are written, not in calendar order ("إيجار ديسمبر ويناير" is December
 *     first);
 *   - a year belongs to a month only when it is written right after it ("ديسمبر 2025", "ديسمبر لعام 2025",
 *     "ديسمبر/2025"); a year elsewhere in the text ("إيصال 2025/123") says nothing about the month;
 *   - a month written without a year is the occurrence nearest the payment date: December's rent paid on the
 *     5th of January is last year's December, January's rent paid in November is next year's January.
 *
 * Dates are read from their text ("YYYY-MM-DD"), never through `new Date(...)` and the machine's local getters,
 * so the answer does not move with the device time zone.
 */
import { libyaDateParts } from '@/lib/utils';

/** Every spelling a month is written with, in Arabic. */
export const AR_MONTH_NAMES: ReadonlyArray<readonly [name: string, month: number]> = [
  ['يناير', 1],
  ['فبراير', 2],
  ['مارس', 3],
  ['أبريل', 4],
  ['ابريل', 4],
  ['إبريل', 4],
  ['مايو', 5],
  ['يونيو', 6],
  ['يوليو', 7],
  ['أغسطس', 8],
  ['اغسطس', 8],
  ['سبتمبر', 9],
  ['أكتوبر', 10],
  ['اكتوبر', 10],
  ['نوفمبر', 11],
  ['ديسمبر', 12],
];

/** The canonical name of a month (1-12) as the reports print it. */
export function arMonthName(month: number): string {
  return AR_MONTH_NAMES.find(([, m]) => m === month)?.[0] ?? `شهر ${month}`;
}

/** "2026-01-05" (or a timestamp starting with it) → its parts; null for anything else. */
export function parseISODateParts(value: string | null | undefined): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? '').trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

/** The year and month a payment was made in, from its date text; today in Libya when the date is unusable. */
export function paymentMonthOf(txDate: string | null | undefined): { year: number; month: number } {
  const parts = parseISODateParts(txDate) ?? libyaDateParts();
  return { year: parts.year, month: parts.month };
}

/**
 * The year of the occurrence of `month` nearest to `paid`: more than six months ahead is last year's, more than
 * six months behind is next year's.
 */
export function nearestYearOfMonth(month: number, paid: { year: number; month: number }): number {
  const ahead = month - paid.month;
  return ahead > 6 ? paid.year - 1 : ahead < -6 ? paid.year + 1 : paid.year;
}

export const monthKey = (year: number, month: number) => `${year}-${String(month).padStart(2, '0')}`;

/** A month name found in a text: where it is, which month, the spelling used and the year written next to it. */
export type MonthMention = { at: number; end: number; month: number; name: string; year: number | null };

/** A year written right after a month name: «ديسمبر 2025», «ديسمبر لعام 2025», «ديسمبر/2025», «ديسمبر، 2025». */
const ADJACENT_YEAR = /^\s*(?:[/\-،,]\s*)?(?:(?:لعام|لسنة|عام|سنة)\s*)?(20\d\d)(?![\d/])/;

/** Every month name in `text`, in the order written, each with the year written right after it (or null). */
export function monthMentions(text: string | null | undefined): MonthMention[] {
  const lower = String(text ?? '').toLowerCase();
  if (!lower) return [];
  const hits: MonthMention[] = [];
  for (const [name, month] of AR_MONTH_NAMES) {
    let from = 0;
    for (;;) {
      const at = lower.indexOf(name, from);
      if (at < 0) break;
      const end = at + name.length;
      const y = ADJACENT_YEAR.exec(lower.slice(end));
      hits.push({ at, end, month, name, year: y ? Number(y[1]) : null });
      from = end;
    }
  }
  return hits.sort((a, b) => a.at - b.at);
}

/** "YYYY-MM" of a mention: its own year, otherwise the occurrence nearest the payment month. */
export function mentionMonthKey(mention: Pick<MonthMention, 'month' | 'year'>, paid: { year: number; month: number }): string {
  return monthKey(mention.year ?? nearestYearOfMonth(mention.month, paid), mention.month);
}
