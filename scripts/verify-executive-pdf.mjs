/**
 * The period journal PDF (PeriodJournalExecutivePDF) and the cash collections PDF (PeriodCashCollectionsReportPDF):
 *  - both render, in the summary and the detailed layout;
 *  - the rent-month split the KPI strip prints: a month with no entry for itself shows its own 0 (never the grand
 *    total), and the GENERAL bucket (a description that names no month) is printed, given or as the remainder,
 *    so prior + current + future + general is the grand total;
 *  - when pdftotext is installed, the figures printed under those KPI labels.
 *   npx tsx scripts/verify-executive-pdf.mjs
 */
import React from 'react';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderPdfBlob } from '../src/features/pdf/pdf-blob-utils.ts';
import { PeriodJournalExecutivePDF, executiveRentMonthSplit } from '../src/features/pdf/PeriodJournalExecutivePDF.tsx';
import { PeriodCashCollectionsReportPDF } from '../src/features/pdf/PeriodCashCollectionsReportPDF.tsx';
import { buildJournalData } from '../src/lib/period-journal-options.ts';
import { buildPeriodCashCollectionsSummary } from '../src/lib/period-journal-entry.ts';

/** The lines pdftotext reads off a PDF, without the direction marks it puts around Arabic words; null without pdftotext. */
async function pdfLines(blob) {
  if (spawnSync('pdftotext', ['-v']).error) return null;
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'executive-pdf-')), 'report.pdf');
  writeFileSync(file, Buffer.from(await blob.arrayBuffer()));
  return execFileSync('pdftotext', ['-raw', file, '-'], { encoding: 'utf8' })
    .split('\n')
    .map((l) => l.replace(/[\u200E\u200F\u202A-\u202E]/g, '').trim())
    .filter(Boolean);
}

/**
 * pdftotext writes the words of an Arabic line in visual order, and the lam-alef ligature (لا) as «ال»: a line is
 * compared as its set of words, with that ligature read the same way on both sides.
 */
const wordSet = (s) => s.replace(/لا/g, 'ال').split(/\s+/).sort().join(' ');
const sameWords = (line, label) => wordSet(line) === wordSet(label);
/** the figure printed right under a KPI label */
const figureUnder = (lines, label) => lines[lines.findIndex((l) => sameWords(l, label)) + 1];


const mockBankGroups = [
  {
    cashboxId: 'cash-1',
    name: 'الخزينة النقدية الرئيسية',
    kind: 'CASH',
    totalDebit: 15400,
    totalCredit: 15400,
    entryCount: 4,
    focusLineName: 'إيراد إيجار المحلات التجارية',
    focusLineCode: 'REV-RNT',
    focusAmount: 15400,
    contraLineName: 'الخزينة النقدية الرئيسية',
    contraAmount: 15400,
    isCredit: true,
    items: [
      { id: '1', number: 101, date: '2026-07-05', description: 'إيجار شهر مايو المتأخر', tenantName: 'مستأجر محل العطور', shopNumber: '12', targetRentMonth: 'مايو 2026', targetMonthStatus: 'PRIOR', debit: 0, credit: 3500, amount: 3500 },
      { id: '2', number: 102, date: '2026-07-10', description: 'إيجار شهر يوليو الحالي', tenantName: 'مستأجر محل الساعات', shopNumber: '15', targetRentMonth: 'يوليو 2026', targetMonthStatus: 'CURRENT', debit: 0, credit: 4200, amount: 4200 },
      { id: '3', number: 103, date: '2026-07-15', description: 'إيجار شهر يوليو الحالي', tenantName: 'مستأجر كافيه النخبة', shopNumber: '02', targetRentMonth: 'يوليو 2026', targetMonthStatus: 'CURRENT', debit: 0, credit: 5000, amount: 5000 },
      { id: '4', number: 104, date: '2026-07-22', description: 'دفعة إيجار مقدم شهر أغسطس', tenantName: 'مستأجر الصيدلية', shopNumber: '01', targetRentMonth: 'أغسطس 2026', targetMonthStatus: 'FUTURE', debit: 0, credit: 2700, amount: 2700 }
    ]
  },
  {
    cashboxId: 'bank-1',
    name: 'مصرف الجمهورية — حساب المول (LYD)',
    kind: 'BANK',
    totalDebit: 28000,
    totalCredit: 28000,
    entryCount: 2,
    focusLineName: 'إيراد إيجار المحلات التجارية',
    focusLineCode: 'REV-RNT',
    focusAmount: 28000,
    contraLineName: 'مصرف الجمهورية',
    contraAmount: 28000,
    isCredit: true,
    items: [
      { id: '5', number: 105, date: '2026-07-02', description: 'حوالة إيجار شهر يوليو', tenantName: 'مستأجر الهايبر ماركت', shopNumber: '00', targetRentMonth: 'يوليو 2026', targetMonthStatus: 'CURRENT', debit: 0, credit: 20000, amount: 20000 },
      { id: '6', number: 106, date: '2026-07-18', description: 'حوالة إيجار شهر مايو المتأخر', tenantName: 'مستأجر معرض المفروشات', shopNumber: '25', targetRentMonth: 'مايو 2026', targetMonthStatus: 'PRIOR', debit: 0, credit: 8000, amount: 8000 }
    ]
  }
];

async function run() {
  const blob1 = await renderPdfBlob(async () =>
    React.createElement(PeriodJournalExecutivePDF, {
      titleAr: 'قيد الفترة المحاسبي المعتمد',
      periodLabel: 'شهر يوليو 2026',
      categoryLabel: 'REV-RNT إيراد إيجار المحلات التجارية',
      basisLabel: 'التحصيل الفعلي بالدفاتر (شهر يوليو)',
      viewLevel: 'SUMMARY_ONLY',
      grandTotal: 43400,
      totalEntries: 6,
      priorPeriodTotal: 11500,
      priorPeriodCount: 2,
      currentPeriodTotal: 29200,
      currentPeriodCount: 3,
      futurePeriodTotal: 2700,
      futurePeriodCount: 1,
      bankGroups: mockBankGroups,
    }),
  );
  console.log('✓ Summary PDF generated successfully, size:', blob1.size, 'bytes');

  const blob2 = await renderPdfBlob(async () =>
    React.createElement(PeriodJournalExecutivePDF, {
      titleAr: 'قيد الفترة المحاسبي المعتمد',
      periodLabel: 'شهر يوليو 2026',
      categoryLabel: 'REV-RNT إيراد إيجار المحلات التجارية',
      basisLabel: 'التحصيل الفعلي بالدفاتر (شهر يوليو)',
      viewLevel: 'DETAILED',
      grandTotal: 43400,
      totalEntries: 6,
      priorPeriodTotal: 11500,
      priorPeriodCount: 2,
      currentPeriodTotal: 29200,
      currentPeriodCount: 3,
      futurePeriodTotal: 2700,
      futurePeriodCount: 1,
      bankGroups: mockBankGroups,
    }),
  );
  console.log('✓ Detailed PDF generated successfully, size:', blob2.size, 'bytes');

  // ── the rent-month split ──────────────────────────────────────────────────
  // a month with no entry for itself shows its own 0, not the grand total
  const noCurrent = executiveRentMonthSplit({
    grandTotal: 1000, totalEntries: 3,
    priorPeriodTotal: 400, priorPeriodCount: 1, currentPeriodTotal: 0, currentPeriodCount: 0, futurePeriodTotal: 600, futurePeriodCount: 2,
  });
  assert.deepEqual(noCurrent.current, { total: 0, count: 0 });
  assert.deepEqual(noCurrent.general, { total: 0, count: 0 });
  // GENERAL left out: the remainder, counted in thousandths (0.6 − 0.1 − 0.2 is 0.3, not 0.29999…)
  const remainder = executiveRentMonthSplit({
    grandTotal: 0.6, totalEntries: 4, priorPeriodTotal: 0.1, priorPeriodCount: 1, currentPeriodTotal: 0.2, currentPeriodCount: 1,
  });
  assert.deepEqual(remainder.general, { total: 0.3, count: 2 });
  // GENERAL given: used as given
  assert.deepEqual(
    executiveRentMonthSplit({ grandTotal: 500, totalEntries: 2, generalPeriodTotal: 500, generalPeriodCount: 2 }).general,
    { total: 500, count: 2 },
  );
  // what the options dialog passes (the journal data without its GENERAL bucket): the remainder is that bucket
  const journalTx = (id, description, amount) => ({
    id, number: Number(id), kind: 'REVENUE', status: 'POSTED', method: 'CASH', tx_date: '2026-07-10', amount, description,
    category_id: 'rent', category: { id: 'rent', name_ar: 'إيجارات', code: 'REV-RNT' },
    cashbox_id: 'cash-1', cashbox: { id: 'cash-1', name_ar: 'الخزينة النقدية الرئيسية', kind: 'CASH' },
    contact: { id: `p${id}`, name: `مستأجر ${id}`, shop_number: id },
  });
  const data = buildJournalData(
    [
      journalTx('1', 'إيجار شهر مايو', '350.125'),
      journalTx('2', 'رسوم خدمات وصيانة', '0.1'),
      journalTx('3', 'دفعة من المستأجر', '0.2'),
      journalTx('4', 'إيجار مقدم شهر أغسطس', '1200.5'),
    ],
    null,
  );
  const split = executiveRentMonthSplit({
    grandTotal: data.grandTotal, totalEntries: data.filteredCount,
    priorPeriodTotal: data.priorPeriodTotal, priorPeriodCount: data.priorPeriodCount,
    currentPeriodTotal: data.currentPeriodTotal, currentPeriodCount: data.currentPeriodCount,
    futurePeriodTotal: data.futurePeriodTotal, futurePeriodCount: data.futurePeriodCount,
  });
  assert.deepEqual(split.general, { total: data.generalPeriodTotal, count: data.generalPeriodCount });
  assert.deepEqual(split.general, { total: 0.3, count: 2 });
  assert.deepEqual(split.current, { total: 0, count: 0 });
  console.log('✓ Rent-month split: a month without entries shows 0, and GENERAL completes the grand total');

  // ── the printed KPI strip: no entry for July itself, two that name no month ──
  const generalGroups = [
    {
      ...mockBankGroups[0],
      totalDebit: 9200, totalCredit: 9200, focusAmount: 9200, contraAmount: 9200, entryCount: 3,
      items: [
        { ...mockBankGroups[0].items[0], id: 'g1' },
        { ...mockBankGroups[0].items[3], id: 'g2' },
        { id: 'g3', number: 107, date: '2026-07-25', description: 'دفعة من المستأجر', tenantName: 'مستأجر محل الساعات', shopNumber: '15', targetRentMonth: null, targetMonthStatus: 'GENERAL', debit: 0, credit: 3000, amount: 3000 },
      ],
    },
  ];
  const blob3 = await renderPdfBlob(async () =>
    React.createElement(PeriodJournalExecutivePDF, {
      periodLabel: 'شهر يوليو 2026',
      viewLevel: 'DETAILED',
      grandTotal: 9200,
      totalEntries: 3,
      priorPeriodTotal: 3500,
      priorPeriodCount: 1,
      currentPeriodTotal: 0,
      currentPeriodCount: 0,
      futurePeriodTotal: 2700,
      futurePeriodCount: 1,
      bankGroups: generalGroups,
    }),
  );
  const lines = await pdfLines(blob3);
  if (lines) {
    assert.equal(figureUnder(lines, 'حركات الشهر الحالي'), '0', 'the current month prints its own 0, not the grand total');
    assert.equal(figureUnder(lines, 'حركات بدون شهر محدد'), '3,000', 'the entries that name no month');
    assert.equal(figureUnder(lines, 'مقدم عن شهور لاحقة'), '2,700');
    assert.equal(figureUnder(lines, 'متأخرات شهور سابقة'), '3,500');
    console.log('✓ Detailed PDF with no entry for the month prints 0 for it and the remainder without a month, size:', blob3.size, 'bytes');
  } else {
    console.log('✓ Detailed PDF with no entry for the month rendered, size:', blob3.size, 'bytes (pdftotext not installed: printed figures not read)');
  }

  // ── the cash collections PDF: a receipt that names no month is its own bucket ──
  const cashbox = { id: 'cash-1', name_ar: 'الخزينة النقدية الرئيسية', kind: 'CASH' };
  const receipt = (id, tx_date, amount, description) => ({
    id, number: Number(id), reference: null, tx_date, amount, method: 'CASH', status: 'POSTED', description,
    category: { id: 'rent', code: 'REV-RNT', name_ar: 'إيجارات' }, cashbox, contact: { name: `مستأجر ${id}`, shop_number: id },
  });
  const summary = buildPeriodCashCollectionsSummary(
    [
      receipt('1', '2026-07-05', 3500, 'إيجار شهر مايو'),
      receipt('2', '2026-07-10', 4200, 'إيجار شهر يوليو'),
      receipt('3', '2026-07-22', 2700, 'دفعة إيجار مقدم شهر أغسطس'),
      receipt('4', '2026-07-25', 3000, 'دفعة من المستأجر'),
    ],
    { startDate: '2026-07-01', endDate: '2026-07-31', periodLabel: 'يوليو 2026' },
  );
  assert.deepEqual([summary.generalAmount, summary.generalCount], [3000, 1]);
  const blob4 = await renderPdfBlob(async () => React.createElement(PeriodCashCollectionsReportPDF, { summary }));
  const collectionLines = await pdfLines(blob4);
  if (collectionLines) {
    // the receipt's badge and the grand total's caption both name the bucket
    const naming = collectionLines.filter((l) => ['بدون', 'شهر', 'محدد'].every((w) => l.split(/\s+/).includes(w)));
    assert.ok(naming.length >= 2, `«بدون شهر محدد» printed ${naming.length} time(s)`);
  }
  console.log('✓ Cash collections PDF with a receipt that names no month rendered, size:', blob4.size, 'bytes');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});

