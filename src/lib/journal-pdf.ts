import { createSupabaseBrowserClient } from '@/lib/supabase/client';
import type { JournalEntryPdfModel } from '@/features/pdf/JournalPDF';
import type { JournalEntryRow } from '@/lib/db/journal-queries';
import { fetchAllPages } from '@/lib/db/fetch-all';

type LineRow = {
  id: string;
  journal_id: string;
  debit: string;
  credit: string;
  description: string | null;
  category_name: string | null;
  category_code: string | null;
  sort_order: number;
};

/** Entries per `in (…)` request: keeps the request URL short. */
const ID_CHUNK = 80;

/**
 * يجهّز نماذج PDF للقيود مع بنودها — دفعة واحدة (بدون N+1).
 *
 * The lines of many entries are read together (ID_CHUNK ids per request) instead of one request
 * per entry; a chunk can hold more than one PostgREST page (1,000 rows), so each chunk is read
 * page by page with a stable order (journal, sort_order, id) — no line is ever dropped.
 */
export async function buildJournalEntriesForPdf(
  entriesForPdf: JournalEntryRow[],
): Promise<JournalEntryPdfModel[]> {
  if (entriesForPdf.length === 0) return [];

  const supabase = createSupabaseBrowserClient();
  const ids = entriesForPdf.map((e) => e.id);
  const linesByJournal = new Map<string, LineRow[]>();

  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK);
    const lineRows = await fetchAllPages<LineRow>(
      (from, to) =>
        supabase
          .from('journal_lines_with_categories')
          .select('id, journal_id, debit, credit, description, category_name, category_code, sort_order')
          .in('journal_id', chunk)
          .order('journal_id')
          .order('sort_order')
          .order('id')
          .range(from, to) as unknown as PromiseLike<{ data: LineRow[] | null; error: unknown }>,
    );

    for (const row of lineRows) {
      const list = linesByJournal.get(row.journal_id) ?? [];
      list.push(row);
      linesByJournal.set(row.journal_id, list);
    }
  }

  return entriesForPdf.map((e) => {
    const lines = (linesByJournal.get(e.id) ?? []).map((l) => ({
      category_name: l.category_name ?? '—',
      category_code: l.category_code ?? '',
      debit: Number(l.debit),
      credit: Number(l.credit),
      description: l.description,
    }));

    return {
      id: e.id,
      number: e.number,
      reference: e.reference,
      status: e.status,
      entry_date: e.entry_date,
      description: e.description,
      lines,
      total_debit: Number(e.total_debit),
      total_credit: Number(e.total_credit),
    };
  });
}
