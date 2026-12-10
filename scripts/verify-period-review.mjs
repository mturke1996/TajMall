/**
 * The pre-close review flags what an accountant must fix before closing a period.
 *   npx tsx scripts/verify-period-review.mjs
 */
import assert from 'node:assert/strict';

const { buildPeriodReview, rentReceiptLinkGaps } = await import('../src/lib/period-review.ts');

const tx = (id, extra = {}) => ({
  id, number: Number(id.slice(1)), kind: 'REVENUE', status: 'POSTED', amount: 100, method: 'CASH', reference: null,
  description: 'إيجار', contact_id: 'c1', category_id: 'cat-rent', tx_date: '2026-09-10', category: { code: 'REV-RNT' }, ...extra,
});
const byKey = (checks) => Object.fromEntries(checks.map((c) => [c.key, c]));

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`PASS  ${name}`);
};

const clean = byKey(
  buildPeriodReview({
    transactions: [tx('t1'), tx('t2', { amount: 200 }), tx('t3', { kind: 'EXPENSE', category_id: 'cat-x', contact_id: 'v1' })],
    unlinkedReceipts: [],
    draftJournalCount: 0,
    pendingVoucherCount: 0,
    cashboxCountRuns: 1,
  }),
);
check('a clean period has no warnings', () => assert.ok(Object.values(clean).every((c) => c.status === 'ok')));

const messy = byKey(
  buildPeriodReview({
    transactions: [
      tx('t10', { description: '  ' }),
      tx('t11', { method: 'CHEQUE' }),
      tx('t12', { method: 'TRANSFER', reference: 'TRX-1' }),
      tx('t13', { kind: 'EXPENSE', contact_id: null, amount: 250.5, category_id: 'cat-x' }),
      tx('t14', { amount: 300 }),
      tx('t15', { amount: 300 }),
      tx('t16', { amount: 300, status: 'VOIDED' }),
      tx('t17', { description: null, status: 'DRAFT' }),
    ],
    unlinkedReceipts: [{ transactionId: 't14', free: 300 }],
    draftJournalCount: 2,
    pendingVoucherCount: 1,
    cashboxCountRuns: 0,
  }),
);
check('missing description (posted only)', () => {
  assert.equal(messy.description.status, 'warn');
  assert.match(messy.description.detail, /رقم 10/);
  assert.doesNotMatch(messy.description.detail, /17/);
});
check('cheque without number; transfer with number is fine', () => {
  assert.equal(messy.reference.status, 'warn');
  assert.match(messy.reference.detail, /رقم 11/);
  assert.doesNotMatch(messy.reference.detail, /12/);
});
check('expense without party, with its total', () => assert.match(messy.party.detail, /250\.5/));
check('same-day duplicates, voided rows ignored', () => {
  assert.equal(messy.duplicates.status, 'warn');
  assert.match(messy.duplicates.detail, /أرقام 14، 15/);
  assert.doesNotMatch(messy.duplicates.detail, /16/);
});
check('unlinked rent receipts', () => assert.match(messy['rent-links'].detail, /300/));
check('draft journals, pending vouchers, missing cash count', () => {
  assert.equal(messy['draft-journals'].status, 'warn');
  assert.equal(messy.vouchers.status, 'warn');
  assert.equal(messy['cash-count'].status, 'warn');
  assert.equal(messy['cash-count'].href, '/settings/cashbox-count');
});

check('a cheque keeps its number in cheque_number (as the entry form stores it): not flagged', () => {
  const review = byKey(
    buildPeriodReview({
      transactions: [
        tx('t20', { method: 'CHEQUE', cheque_number: '000123' }),
        tx('t21', { method: 'CHEQUE', reference: 'CHQ-9' }),
        tx('t22', { method: 'TRANSFER', cheque_number: 'TRX-7' }),
        tx('t23', { method: 'CHEQUE', cheque_number: '   ' }),
      ],
      unlinkedReceipts: [], draftJournalCount: 0, pendingVoucherCount: 0, cashboxCountRuns: 1,
    }),
  );
  assert.equal(review.reference.status, 'warn');
  assert.match(review.reference.detail, /رقم 23/);
  assert.doesNotMatch(review.reference.detail, /20|21|22/);
});

check('rent links: the same rule as the tenant account; a receipt with no journal entry is listed apart', () => {
  const gaps = rentReceiptLinkGaps({
    receipts: [tx('t30', { amount: 300.3 }), tx('t31', { amount: 500 }), tx('t32', { amount: 200 }), tx('t33', { amount: 90, status: 'VOIDED' }), tx('t34', { amount: 70, category: { code: 'REV-OTH' } })],
    entries: [{ id: 'j30', source_id: 't30' }, { id: 'j31', source_id: 't31' }],
    links: [{ journal_entry_id: 'j30', amount: 100.1 }, { journal_entry_id: 'j30', amount: 100.1 }, { journal_entry_id: 'j30', amount: 100.1 }, { journal_entry_id: 'j31', amount: 200 }],
  });
  assert.deepEqual(gaps.unlinkedReceipts, [{ transactionId: 't31', free: 300 }], '300.3 fully linked in thirds is not a gap');
  assert.deepEqual(gaps.receiptsWithoutJournal, [{ transactionId: 't32', amount: 200 }]);
  const review = byKey(buildPeriodReview({ transactions: [], ...gaps, draftJournalCount: 0, pendingVoucherCount: 0, cashboxCountRuns: 1 }));
  assert.equal(review['rent-no-journal'].status, 'warn');
  assert.match(review['rent-no-journal'].detail, /200/);
  assert.equal(byKey(buildPeriodReview({ transactions: [], unlinkedReceipts: [], draftJournalCount: 0, pendingVoucherCount: 0, cashboxCountRuns: 1 }))['rent-no-journal'], undefined);
});

console.log(`\n${passed} checks passed`);
