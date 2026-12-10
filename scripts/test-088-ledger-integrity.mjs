/**
 * Replays the ledger and rent defects that the proposed migration 088 fixes, on an isolated PGlite replica, before and
 * after 088, and proves its rollback restores the schema exactly and that it can be applied again.
 *
 *   node scripts/test-088-ledger-integrity.mjs
 *
 * Baseline = repository migrations + 078, 080, 081, 082, 083, 084, 085, 086, 087 (what production runs).
 * The scenarios live in docs/proposed-migrations/088_ledger_and_rent_integrity.VERIFY.sql (so the same file can be run on
 * production inside BEGIN … ROLLBACK); here it runs in report-only mode inside a rolled-back transaction:
 *   on the baseline every "defect" check must FAIL (otherwise the scenario proves nothing) and every "kept" check pass;
 *   on baseline + 088 every check must pass.
 * On top of that: API-role checks (grants, policies), the guarded UNIQUE on transfer references, rollback = baseline
 * (functions, grants, settings, policies, constraints, indexes, tables, view options), and re-apply.
 * Nothing here connects to Supabase. Exit code 1 on any failed check.
 */
import { readFileSync } from 'node:fs';
import { createReplica, actAs } from './lib/pglite-replica.mjs';

const DIR = 'docs/proposed-migrations';
const read = (f) => readFileSync(`${DIR}/${f}`, 'utf8');
const BASE = [
  '078_security_and_ledger_fixes.sql', '080_payroll.sql', '081_rent_safety.sql', '082_role_and_voucher_guards.sql',
  '083_employee_leave.sql', '084_rent_summary_respects_claim_start.sql', '085_function_hardening.sql',
  '086_least_privilege.sql', '087_rent_charge_integrity.sql',
];
const M088 = '088_ledger_and_rent_integrity.sql';
const RB088 = '088_ledger_and_rent_integrity.ROLLBACK.sql';
const VERIFY = read('088_ledger_and_rent_integrity.VERIFY.sql');
const OWNER = '11111111-1111-4111-8111-111111111111';
const CASHIER = '33333333-3333-4333-8333-333333333333';
const results = [];
const check = (area, name, ok, detail = '') => results.push({ area, name, ok: Boolean(ok), detail: String(detail) });
const attempt = async (fn, db = null) => {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    // a failed multi-statement file leaves its transaction open and aborted
    if (db) await db.exec('ROLLBACK').catch(() => {});
    return { ok: false, error: error.message };
  }
};

async function replica() {
  const { db, migrations } = await createReplica();
  const failed = migrations.filter((m) => !m.ok).map((m) => m.file);
  for (const f of BASE) await db.exec(read(f));
  await actAs(db, 'superuser');
  await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'owner@test.local'), ($2, 'cashier@test.local')`, [OWNER, CASHIER]);
  await db.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false)`);
  await db.query(`INSERT INTO profiles (id, role, approved_at) VALUES ($1, 'owner', now()), ($2, 'cashier', now())
                  ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, approved_at = now()`, [OWNER, CASHIER]);
  await actAs(db, 'superuser');
  // a legacy duplicate policy as production has it (auth_select_policy next to rbac_select_*), to exercise 14d
  await db.exec(`CREATE POLICY auth_select_policy ON public.mall_units AS PERMISSIVE FOR SELECT TO authenticated USING (true)`);
  return { db, failedMigrations: failed };
}

async function runVerify(db) {
  await actAs(db, 'superuser');
  await db.exec('BEGIN');
  try {
    await db.query(`SELECT set_config('m088.verify_report_only', 'on', true)`);
    await db.exec(VERIFY);
    return (await db.query(`SELECT kind, item, check_name, ok, detail FROM pg_temp.m088_verify ORDER BY n`)).rows;
  } finally {
    await db.exec('ROLLBACK');
  }
}

/** Everything 088 or its rollback could touch, in a comparable form. */
async function snapshot(db) {
  await actAs(db, 'superuser');
  const q = async (sql) => (await db.query(sql)).rows;
  return {
    functions: await q(`SELECT p.oid::regprocedure::text AS sig, md5(pg_get_functiondef(p.oid)) AS def, p.proacl::text AS acl,
                          p.proconfig::text AS config
                        FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' ORDER BY 1`),
    policies: await q(`SELECT tablename, policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies
                       WHERE schemaname = 'public' ORDER BY 1, 2`),
    constraints: await q(`SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS d FROM pg_constraint
                          WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`),
    indexes: await q(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`),
    tables: await q(`SELECT relname, relkind, reloptions::text AS opts, relacl::text AS acl FROM pg_class
                     WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'v', 'm') ORDER BY 1`),
    views: await q(`SELECT relname, md5(pg_get_viewdef(oid)) AS def FROM pg_class
                    WHERE relnamespace = 'public'::regnamespace AND relkind IN ('v', 'm') ORDER BY 1`),
  };
}
const diff = (a, b) => {
  const out = [];
  for (const k of Object.keys(a)) {
    const sa = new Set(a[k].map((r) => JSON.stringify(r)));
    const sb = new Set(b[k].map((r) => JSON.stringify(r)));
    for (const r of sa) if (!sb.has(r)) out.push(`${k} only before: ${r.slice(0, 160)}`);
    for (const r of sb) if (!sa.has(r)) out.push(`${k} only after: ${r.slice(0, 160)}`);
  }
  return out;
};

function judge(label, rows, with088) {
  for (const r of rows) {
    const area = `item ${r.item}`;
    if (with088) {
      check(area, `${label}: ${r.check_name}`, r.ok, r.detail ?? '');
    } else if (r.kind === 'defect') {
      check(area, `${label}: defect reproduces — ${r.check_name}`, !r.ok, `the check already passes before 088: ${r.detail ?? ''}`);
    } else {
      check(area, `${label}: ${r.check_name}`, r.ok, r.detail ?? '');
    }
  }
}

// ── baseline ──────────────────────────────────────────────────────────────────
const base = await replica();
check('setup', 'repository migrations replay on an empty database (006/035 replay guards)', base.failedMigrations.length === 0,
  base.failedMigrations.join(', '));
const baseSnap = await snapshot(base.db);
const baseRows = await runVerify(base.db);
judge('before 088', baseRows, false);
check('setup', 'the VERIFY file ran on the baseline (report-only)', baseRows.length >= 40, `checks=${baseRows.length}`);

// ── baseline + 088 ────────────────────────────────────────────────────────────
const fixed = await replica();
const apply1 = await attempt(() => fixed.db.exec(read(M088)), fixed.db);
check('apply', '088 applies after 078–087', apply1.ok, apply1.error ?? '');
const apply2 = await attempt(() => fixed.db.exec(read(M088)), fixed.db);
check('apply', '088 applies again over itself (idempotent)', apply2.ok, apply2.error ?? '');
const fixedRows = await runVerify(fixed.db);
judge('after 088', fixedRows, true);
check('apply', 'VERIFY runs the same checks before and after', fixedRows.length === baseRows.length, `${baseRows.length} vs ${fixedRows.length}`);

// ── API roles after 088 ───────────────────────────────────────────────────────
{
  const db = fixed.db;
  const as = (role, uid) => actAs(db, role, uid);
  await as('superuser');
  const cash = (await db.query(`SELECT id FROM cashboxes WHERE active AND kind = 'CASH' ORDER BY created_at LIMIT 1`)).rows[0].id;
  const tenant = (await db.query(`INSERT INTO contacts (kind, name, monthly_rent, shop_number) VALUES ('TENANT', 'API test', 700, 'A1') RETURNING id`)).rows[0].id;
  const unit = (await db.query(`INSERT INTO mall_units (unit_number, floor, area_sqm) VALUES ('API-1', '1', 10) RETURNING id`)).rows[0].id;
  const today = (await db.query(`SELECT public.libya_today() AS d`)).rows[0].d;
  await db.query(`INSERT INTO lease_contracts (tenant_id, unit_id, start_date, end_date, monthly_rent, status) VALUES ($1, $2, date_trunc('year', $3::date), date_trunc('year', $3::date) + interval '2 years', 700, 'ACTIVE')`,
    [tenant, unit, today]);
  const month = (await db.query(`SELECT to_char(public.libya_today(), 'YYYY-MM') AS m`)).rows[0].m;

  await as('authenticated', CASHIER);
  const pay = await attempt(() => db.query(`SELECT record_rent_payment($1, 700, cashbox_id => $2, rent_months => $3::text[])`, [tenant, cash, `{${month}}`]));
  check('api', 'a cashier records a rent payment without a date (the libya_today() default runs with his rights)', pay.ok, pay.error ?? '');
  await as('superuser');
  const txDate = (await db.query(`SELECT tx_date::text AS d FROM transactions WHERE contact_id = $1 ORDER BY created_at DESC LIMIT 1`, [tenant])).rows[0]?.d;
  check('api', 'the payment is dated Libya\'s today', txDate === (await db.query(`SELECT public.libya_today()::text AS d`)).rows[0].d, txDate);

  // 7: a payment larger than the selected months owe is refused and leaves nothing behind; the exact amount still passes
  const nextMonth = (await db.query(`SELECT to_char(public.libya_today() + interval '1 month', 'YYYY-MM') AS m`)).rows[0].m;
  const txCount = async () => (await db.query(`SELECT count(*)::int AS n FROM transactions WHERE contact_id = $1`, [tenant])).rows[0].n;
  const txBefore = await txCount();
  await as('authenticated', CASHIER);
  const over = await attempt(() => db.query(`SELECT record_rent_payment($1, 900, cashbox_id => $2, rent_months => $3::text[])`, [tenant, cash, `{${nextMonth}}`]));
  await as('superuser');
  check('api', 'a payment above what the selected months owe is refused (900 for a 700 month)', !over.ok && /أكبر من المستحق/.test(over.error ?? ''), over.error ?? 'accepted');
  check('api', 'the refused overpayment leaves no transaction behind', (await txCount()) === txBefore, `${txBefore} -> ${await txCount()}`);
  await as('authenticated', CASHIER);
  const exact = await attempt(() => db.query(`SELECT record_rent_payment($1, 700, cashbox_id => $2, rent_months => $3::text[])`, [tenant, cash, `{${nextMonth}}`]));
  await as('superuser');
  check('api', 'the exact amount for that month is still accepted', exact.ok, exact.error ?? '');

  await as('authenticated', OWNER);
  for (const [label, sql] of [
    ['move_rent_links_to_journal', `SELECT public.move_rent_links_to_journal(gen_random_uuid(), gen_random_uuid(), 1)`],
    ['trim_transaction_allocations', `SELECT public.trim_transaction_allocations(gen_random_uuid(), 1)`],
    ['year_close_lines', `SELECT * FROM public.year_close_lines(2031)`],
    ['the transfer counter table', `SELECT * FROM public.cash_transfer_reference_sequences`],
  ]) {
    const r = await attempt(() => db.query(sql));
    check('api', `the owner's API session cannot reach ${label} (internal)`, !r.ok && /permission denied/.test(r.error), r.error ?? 'allowed');
  }
  const preview = await attempt(() => db.query(`SELECT preview_fiscal_year_close(2031) AS p`));
  check('api', 'preview_fiscal_year_close still works through the API (keeps its keys, adds lines)', preview.ok
    && ['year', 'already_closed', 'total_revenue', 'total_expense', 'net_income', 'open_periods', 'closed_periods', 'can_close', 'lines']
      .every((k) => k in preview.value.rows[0].p), preview.error ?? JSON.stringify(preview.value?.rows[0].p).slice(0, 200));

  // policies 14c/14d keep their meaning: owner/admin update any profile; a cashier only his own; members read units
  const upd = async (uid, target) => (await db.query(`UPDATE profiles SET full_name = 'x' WHERE id = $1 RETURNING id`, [target])).rows.length;
  await as('authenticated', OWNER);
  check('api', 'the owner still updates another profile after "admin update any profile" is dropped', (await upd(OWNER, CASHIER)) === 1);
  await as('authenticated', CASHIER);
  check('api', 'a cashier still updates his own profile', (await upd(CASHIER, CASHIER)) === 1);
  check('api', 'a cashier cannot update another profile', (await upd(CASHIER, OWNER)) === 0);
  check('api', 'members still read mall units after the duplicate auth_select_policy is dropped',
    (await db.query(`SELECT count(*)::int AS n FROM mall_units`)).rows[0].n >= 1);
  const drafts = await attempt(async () => {
    await db.query(`INSERT INTO transaction_form_drafts (user_id, kind, payload) VALUES ($1, 'REVENUE', '{}'::jsonb)`, [CASHIER]);
    return (await db.query(`SELECT count(*)::int AS n FROM transaction_form_drafts`)).rows[0].n;
  });
  check('api', 'a user still writes and reads his own form draft (policy rewritten with a sub-select)', drafts.ok && drafts.value === 1,
    drafts.error ?? drafts.value);
  await as('authenticated', OWNER);
  const others = (await db.query(`SELECT count(*)::int AS n FROM transaction_form_drafts`)).rows[0].n;
  check('api', 'another user does not see that draft', others === 0, `rows=${others}`);
  await as('superuser');
  const policies = (await db.query(`SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mall_units'`)).rows.map((r) => r.policyname);
  check('api', 'auth_select_policy is dropped next to rbac_select_mall_units', !policies.includes('auth_select_policy') && policies.includes('rbac_select_mall_units'), policies.join(', '));
  // 18: monthly_summary counts RECONCILED rows like every report does (bank reconciliation itself only stamps reconciled_at)
  const monthRevenue = async () => Number((await db.query(`SELECT COALESCE(sum(revenue_total), 0) AS t FROM monthly_summary
    WHERE month_label = to_char(public.libya_today(), 'YYYY-MM')`)).rows[0].t);
  const chartBefore = await monthRevenue();
  const lastPay = (await db.query(`SELECT id, amount FROM transactions WHERE contact_id = $1 AND status = 'POSTED' ORDER BY created_at LIMIT 1`, [tenant])).rows[0];
  const rec = await attempt(async () => {
    await db.exec(`SET session_replication_role = replica`);
    try { await db.query(`UPDATE transactions SET status = 'RECONCILED' WHERE id = $1`, [lastPay.id]); }
    finally { await db.exec(`SET session_replication_role = origin`); }
  });
  check('api', 'a RECONCILED transaction stays in the dashboard\'s monthly chart', rec.ok && chartBefore >= Number(lastPay.amount)
    && Math.abs((await monthRevenue()) - chartBefore) < 0.0005, rec.error ?? `${chartBefore} -> ${await monthRevenue()}`);
  await db.query(`UPDATE transactions SET status = 'POSTED' WHERE id = $1`, [lastPay.id]).catch(() => {});
  const restrict = await attempt(() => db.query(`DELETE FROM lease_contracts WHERE tenant_id = $1`, [tenant]));
  check('api', 'deleting a lease that has charges is refused (RESTRICT) instead of erasing them', !restrict.ok && /foreign key|violates/.test(restrict.error), restrict.error ?? 'deleted');
}

// ── rollback = baseline, then re-apply ────────────────────────────────────────
{
  const db = fixed.db;
  await actAs(db, 'superuser');
  const rb = await attempt(() => db.exec(read(RB088)), db);
  check('rollback', 'the ROLLBACK runs', rb.ok, rb.error ?? '');
  const d = diff(baseSnap, await snapshot(db));
  check('rollback', 'after the rollback functions, grants, settings, policies, constraints, indexes and tables equal the baseline', d.length === 0, d.slice(0, 8).join(' | '));
  const rb2 = await attempt(() => db.exec(read(RB088)), db);
  check('rollback', 'a second ROLLBACK refuses cleanly (nothing to roll back)', !rb2.ok && /not applied/.test(rb2.error), rb2.error ?? 'ran');
  const again = await attempt(() => db.exec(read(M088)), db);
  check('rollback', '088 applies again after the rollback', again.ok, again.error ?? '');
  const againRows = await runVerify(db);
  const bad = againRows.filter((r) => !r.ok);
  check('rollback', 'every VERIFY check passes after rollback + re-apply', bad.length === 0, bad.map((r) => r.check_name).join(' | '));
  const rb3 = await attempt(() => db.exec(read(RB088)), db);
  const d3 = rb3.ok ? diff(baseSnap, await snapshot(db)) : ['rollback failed'];
  check('rollback', 'and rolls back to the baseline again', rb3.ok && d3.length === 0, rb3.error ?? d3.slice(0, 5).join(' | '));
}

// ── guarded UNIQUE on transfer references ─────────────────────────────────────
{
  const db = base.db;
  await actAs(db, 'superuser');
  const boxes = (await db.query(`SELECT id FROM cashboxes WHERE active ORDER BY created_at LIMIT 2`)).rows;
  if (boxes.length < 2) await db.query(`INSERT INTO cashboxes (code, name, name_ar, kind) VALUES ('DUP2', 'dup', 'dup', 'CASH')`);
  const [a, b] = (await db.query(`SELECT id FROM cashboxes WHERE active ORDER BY created_at LIMIT 2`)).rows.map((r) => r.id);
  await db.query(`INSERT INTO cash_transfers (reference, from_cashbox_id, to_cashbox_id, amount, transfer_date)
                  VALUES ('TR-2031-00007', $1, $2, 1, '2031-01-01'), ('TR-2031-00007', $1, $2, 1, '2031-01-02')`, [a, b]);
  const notices = [];
  const r = await attempt(() => db.exec(read(M088), { onNotice: (n) => notices.push(n.message) }), db);
  check('unique', '088 still applies when duplicate transfer references exist', r.ok, r.error ?? '');
  const has = (await db.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'cash_transfers_reference_key'`)).rows[0].n;
  check('unique', 'the UNIQUE constraint is skipped (and reported) instead of failing', has === 0, `constraints=${has} notices=${notices.join(' / ')}`);
  const ref = (await db.query(`SELECT generate_cash_transfer_reference('2031-05-01'::date) AS r`)).rows[0].r;
  check('unique', 'the counter continues after the highest number already used (TR-2031-00008)', ref === 'TR-2031-00008', ref);
}

const areas = [...new Set(results.map((r) => r.area))];
for (const area of areas) {
  console.log(`\n${area}`);
  for (const r of results.filter((x) => x.area === area)) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `\n        ${r.detail}`}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} checks passed${failed.length ? `, ${failed.length} FAILED` : ''}`);
process.exit(failed.length ? 1 : 0);
