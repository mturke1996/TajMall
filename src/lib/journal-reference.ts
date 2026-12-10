import { libyaDateParts } from '@/lib/utils';

/** Matches server format JY-YYYY-NNNNN */
export function formatJournalReference(year: number, sequence: number): string {
  return `JY-${year}-${String(sequence).padStart(5, '0')}`;
}

/** The year of a "YYYY-MM-DD" date (or a timestamp starting with one), read from its text; NaN when there is none. */
function yearOfDateText(value: string | null | undefined): number {
  const m = /^(\d{4})-\d{2}-\d{2}/.exec(String(value ?? '').trim());
  return m ? Number(m[1]) : NaN;
}

/**
 * Client-side preview when RPC is not deployed yet. Years are read from the date text, never through
 * `new Date("YYYY-MM-DD")` (UTC midnight) and the device's local getters, which put 1 January in the previous
 * year on a device west of UTC.
 */
export function previewJournalReference(
  entryDate: string,
  entries: Array<{ entry_date: string; reference: string | null }>,
): string {
  const year = Number.isFinite(yearOfDateText(entryDate)) ? yearOfDateText(entryDate) : libyaDateParts().year;
  const pattern = new RegExp(`^JY-${year}-(\\d+)$`);
  let maxSeq = 0;
  let yearCount = 0;

  for (const e of entries) {
    const entryYear = yearOfDateText(e.entry_date);
    if (entryYear === year) {
      yearCount += 1;
      const m = e.reference?.match(pattern);
      if (m) maxSeq = Math.max(maxSeq, parseInt(m[1], 10));
    }
  }

  const nextSeq = Math.max(maxSeq, yearCount) + 1;
  return formatJournalReference(year, nextSeq);
}
