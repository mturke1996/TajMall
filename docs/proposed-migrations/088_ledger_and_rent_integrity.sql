-- ============================================================================
-- 088 (PROPOSED — NOT APPLIED) — ledger and rent integrity: edited payments keep their months, allocations survive,
-- closed years report and close correctly, concurrent clicks cannot double-collect, plus the advisor findings that are
-- safe to fix in place. Applies AFTER 078–087 (production = repository migrations + 078, 080–087).
-- Found by the audit on the isolated replica; replayed by
--   node scripts/test-088-ledger-integrity.mjs    (before: each defect reproduces; after: gone; rollback; re-apply)
-- and, on any database where 088 is applied (production inside BEGIN … ROLLBACK, for example), by
--   docs/proposed-migrations/088_ledger_and_rent_integrity.VERIFY.sql   (raises if any check fails)
--
-- What was found (each item is reproduced on the replica before this file and gone after it)
--   1. Editing a rent payment (amount, date, cashbox) re-posts it; the reversal purged its rent-month links,
--      so the months went back to UNPAID and the new journal had none. (078 already made reconcile a no-op.)
--   3. get_profit_loss counted the YEAR_CLOSE entry, so a closed year showed 0 revenue and 0 expense.
--   4. A PARTIAL allocation (apply_charge_allocations) re-posted the charge accrual, and the purge that followed reset
--      total_paid from journal links only: the allocation was wiped (charge back to UNPAID, allocation row left behind).
--   6. close_fiscal_year closed ACTIVE accounts only but put ALL accounts in retained earnings (unbalanced → refused);
--      a revenue account with a net debit or an expense with a net credit produced negative, rejected amounts.
--   7. record_rent_payment accepted more than the selected months owe: the surplus sat on no month and no tenant credit
--      (the payment dialog refuses it; the database now does too, so an API call cannot bypass it).
--   8. No lock in record_rent_payment / set_tenant_rent_month_status (a double click collected a month twice) nor in
--      record_cashbox_transfer (two transfers spent the same balance); transfers between boxes of different currencies
--      were booked 1 = 1; generate_cash_transfer_reference was COUNT(*)+1 (the same TR- number after a delete).
--   9. apply_cashbox_inventory compared a count dated in the past with TODAY's book balance, and accepted the same box
--      twice in one count (two adjustments).
--  10. generate_monthly_charges kept billing an ACTIVE lease past its end date (087 added the start-date filter only).
--  11. Lowering the price of a PAID month erased the overpayment (amount 800, paid 800 after 1,000 was collected).
--  12. Exempting a month that holds a payment deleted the charge and its links (PARTIAL) or hid the payment (PAID).
--  13. tenant_charges.contract_id was ON DELETE CASCADE.
--  14. Editing an APPROVED voucher to a NULL category re-posted it to the first expense account (082 guards only the
--      move into APPROVED); a NULL cashbox credited cash without a box.
--  15. get_tenant_ar_aging(p_as_of) counted charges due after p_as_of.
--  17. "Today" defaults were CURRENT_DATE, i.e. the UTC day (yesterday in Tripoli between 00:00 and 02:00).
--  18. monthly_summary (the dashboard's monthly chart) counted POSTED transactions only, while the dashboard totals and
--      every report count POSTED and RECONCILED (bank reconciliation stamps reconciled_at today, but a RECONCILED row
--      would have dropped out of the chart alone); its year started on the UTC date.
--  Advisor (production): seven 083 leave helpers without search_path; unindexed foreign keys; auth.uid() evaluated per
--      row in the draft and profile policies; duplicate permissive SELECT/UPDATE policies.
--
-- What this changes
--   Functions (same names and signatures; the previous definitions are copied to migration_backup.m088_functions):
--     process_transaction_posting, trg_journal_rent_links_on_status, recalc_tenant_charge_rent_paid,
--     process_tenant_charge_posting, get_profit_loss, close_fiscal_year(int,bool), preview_fiscal_year_close,
--     record_rent_payment, set_tenant_rent_month_status, record_cashbox_transfer, generate_cash_transfer_reference,
--     apply_cashbox_inventory, generate_monthly_charges, sync_rent_charges_to_schedule, set_tenant_rent_exempt_months,
--     process_disbursement_voucher_posting, get_tenant_ar_aging.
--   New: libya_today() (API roles may run it: it is a parameter default), and internal helpers (service_role only)
--     move_rent_links_to_journal, trim_transaction_allocations, year_close_lines; table cash_transfer_reference_sequences
--     (RLS on, no API access); UNIQUE (cash_transfers.reference) when no duplicate exists (otherwise a NOTICE lists them).
--   tenant_charges → lease_contracts: ON DELETE RESTRICT. Indexes on unindexed foreign keys (idx_m088_*).
--   Policies: auth.uid() wrapped in a sub-select on transaction_form_drafts, journal_form_drafts and profiles (same
--     expression); duplicate permissive policies dropped where an rbac_* policy covers the command.
--   preview_fiscal_year_close returns two more keys (lines, inactive_accounts); the existing keys are unchanged.
--   Rent payments: POSTED ⇄ RECONCILED is no longer a re-post; a RECONCILED payment keeps its journal.
--
-- Already fixed by 078–087, verified on the replica and NOT repeated here (the test re-checks them):
--   2  get_balance_sheet (078: POSTED + entry_date <= as_of; contra balances shown on the other side).
--   5  deleting an auto-allocated payment (085: release_charge_on_allocation_delete).
--   7  post_to_ledger / reverse_ledger_entry not executable by anon/authenticated (078 §7), so the uid-null branch is
--      reachable only from SECURITY DEFINER code and service_role; apply_charge_allocations role check + search_path
--      (078/085); search_path on sync_overdue_charge_notifications, get_trial_balance, get_tenant_rent_status (078 §6).
--   16 "auth full access journal_*" dropped (078); views security_invoker + no anon (078/086); handle_new_user → viewer
--      (085) with first-user bootstrap through the invite path; role changes: nobody changes their own role, only the
--      owner grants/removes owner (082); voucher APPROVED/REJECTED only owner/admin/accountant (082); correspondence /
--      receipt write policies rbac_* (078); app_notifications UPDATE = is_read only (086); refresh_contacts_api_grants
--      revoked (078/086).
--
-- What this does NOT do (on purpose — see the test report)
--   * No row is rewritten. Months already unpaid by an earlier edit, allocations already wiped, an already-erased
--     overpayment stay as they are: the DRY-RUN queries below list them for a manual repair.
--   * payroll_run_lines_status stays SECURITY DEFINER (086 §1b): cashiers pay salaries through it and have no SELECT on
--     payroll_run_lines; under security_invoker they would see no line at all. The advisor warning is expected.
--   * backfill_existing_transactions_to_ledger keeps EXECUTE for authenticated: the "re-post missing entries" button
--     calls it, and it checks the role itself (accountant or above, 085).
--   * Only the "today" defaults of the functions rewritten here use libya_today(); other CURRENT_DATE sites remain.
--   * Item 10 reverses 087's choice to keep billing a lease that is still ACTIVE after its end date: the owner asked for
--     billing to stop at the end date. A tenant who stays on is billed again once the lease's end date is extended.
--   * PGlite is single-connection: the new locks are verified by reading the function bodies, not by a race.
--
-- Before applying, see what exists today (read-only; run in the SQL editor):
-- DRY-RUN-BEGIN
-- -- 1. rent payments whose posted journal has fewer linked months than its amount (links lost by an edit)
-- SELECT c.name, t.tx_date, t.amount, COALESCE(sum(l.amount), 0) AS linked
-- FROM public.transactions t
-- JOIN public.categories cat ON cat.id = t.category_id AND cat.code = 'REV-RNT'
-- JOIN public.contacts c ON c.id = t.contact_id
-- JOIN public.journal_entries je ON je.source_type = 'TRANSACTION' AND je.source_id = t.id AND je.status = 'POSTED'
-- LEFT JOIN public.tenant_rent_journal_links l ON l.journal_entry_id = je.id
-- WHERE t.kind = 'REVENUE' AND t.status IN ('POSTED', 'RECONCILED') AND je.posting_version > 1
-- GROUP BY c.name, t.id, t.tx_date, t.amount HAVING COALESCE(sum(l.amount), 0) < t.amount ORDER BY 2;
-- -- 2. charges whose total_paid is below their allocations + links (wiped allocations)
-- SELECT tc.id, tc.due_date, tc.amount, tc.total_paid,
--        COALESCE((SELECT sum(a.amount) FROM public.tenant_charge_allocations a WHERE a.charge_id = tc.id), 0)
--        + COALESCE((SELECT sum(l.amount) FROM public.tenant_rent_journal_links l JOIN public.journal_entries je
--                    ON je.id = l.journal_entry_id AND je.status = 'POSTED' WHERE l.charge_id = tc.id), 0) AS money_on_it
-- FROM public.tenant_charges tc
-- WHERE tc.total_paid + 0.0005 < LEAST(tc.amount,
--        COALESCE((SELECT sum(a.amount) FROM public.tenant_charge_allocations a WHERE a.charge_id = tc.id), 0)
--        + COALESCE((SELECT sum(l.amount) FROM public.tenant_rent_journal_links l JOIN public.journal_entries je
--                    ON je.id = l.journal_entry_id AND je.status = 'POSTED' WHERE l.charge_id = tc.id), 0));
-- -- 3. duplicate transfer references (088 adds UNIQUE only when this is empty)
-- SELECT reference, count(*) FROM public.cash_transfers GROUP BY reference HAVING count(*) > 1;
-- -- 4. ACTIVE leases past their end date (no longer billed by the monthly run after 088)
-- SELECT c.name, lc.start_date, lc.end_date FROM public.lease_contracts lc JOIN public.contacts c ON c.id = lc.tenant_id
-- WHERE lc.status = 'ACTIVE' AND lc.end_date < public.libya_today() ORDER BY 3;
-- -- 5. exempt months that hold a payment
-- SELECT em.tenant_id, em.month_key, tc.total_paid FROM public.tenant_rent_exempt_months em
-- JOIN public.lease_contracts lc ON lc.tenant_id = em.tenant_id
-- JOIN public.tenant_charges tc ON tc.contract_id = lc.id AND tc.type = 'RENT' AND to_char(tc.due_date, 'YYYY-MM') = em.month_key
-- WHERE tc.total_paid > 0;
-- DRY-RUN-END
-- (query 4 uses libya_today(), which 088 creates; before applying use (now() AT TIME ZONE 'Africa/Tripoli')::date.)
-- Rollback: 088_ledger_and_rent_integrity.ROLLBACK.sql (re-executes the saved definitions; restores the FK, policies,
-- function settings; drops what 088 created). Re-running this file over itself is harmless.
-- DRY RUN: this file has its own BEGIN; … COMMIT;. To try it inside an outer transaction that is rolled back, delete
-- those two lines first — a COMMIT inside an open transaction commits it.
-- ============================================================================
BEGIN;

-- ── 0. Prerequisites and the rollback copy ──────────────────────────────────
-- 088 replaces bodies that 078, 081, 082, 085 and 087 wrote; it refuses to run on a database without them.
DO $m088$
BEGIN
  IF to_regprocedure('public.auth_is_trusted_backend()') IS NULL
     OR to_regprocedure('public.release_charge_on_allocation_delete()') IS NULL
     OR to_regprocedure('public.post_missing_charge_accrual(uuid)') IS NULL THEN
    RAISE EXCEPTION '088 needs 078, 082, 085 and 087 applied first';
  END IF;
END $m088$;

-- Every definition this file replaces is copied once, before the first apply (ON CONFLICT DO NOTHING keeps the
-- original on a re-apply). The ROLLBACK re-executes these copies verbatim, so it restores what the database had,
-- even where production differs from the repository.
CREATE SCHEMA IF NOT EXISTS migration_backup;
REVOKE ALL ON SCHEMA migration_backup FROM PUBLIC;
CREATE TABLE IF NOT EXISTS migration_backup.m088_functions (
  signature text PRIMARY KEY,
  definition text NOT NULL,
  saved_at timestamptz NOT NULL DEFAULT now()
);
-- Non-function state changed by this file: kind = fk | unique | table | index | proconfig
CREATE TABLE IF NOT EXISTS migration_backup.m088_state (
  kind text NOT NULL,
  object text NOT NULL,
  detail jsonb,
  saved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, object)
);
CREATE TABLE IF NOT EXISTS migration_backup.m088_policies (
  table_name text NOT NULL,
  policy_name text NOT NULL,
  action text NOT NULL,          -- altered | dropped
  cmd text,
  permissive text,
  roles text[],
  qual text,
  with_check text,
  PRIMARY KEY (table_name, policy_name)
);
REVOKE ALL ON migration_backup.m088_functions, migration_backup.m088_state, migration_backup.m088_policies
  FROM PUBLIC, anon, authenticated;

INSERT INTO migration_backup.m088_functions (signature, definition)
SELECT s.sig, pg_get_functiondef(to_regprocedure(s.sig))
FROM unnest(ARRAY[
  'public.process_transaction_posting()',
  'public.trg_journal_rent_links_on_status()',
  'public.recalc_tenant_charge_rent_paid(uuid)',
  'public.process_tenant_charge_posting()',
  'public.get_profit_loss(integer,text,integer,integer)',
  'public.close_fiscal_year(integer,boolean)',
  'public.preview_fiscal_year_close(integer)',
  'public.record_rent_payment(uuid,numeric,date,uuid,text,text[],text)',
  'public.set_tenant_rent_month_status(uuid,text[],boolean,uuid,numeric)',
  'public.record_cashbox_transfer(uuid,uuid,numeric,date,text,text)',
  'public.generate_cash_transfer_reference(date)',
  'public.apply_cashbox_inventory(text,jsonb,text,date)',
  'public.generate_monthly_charges(text)',
  'public.sync_rent_charges_to_schedule(uuid)',
  'public.set_tenant_rent_exempt_months(uuid,text[],boolean,date)',
  'public.process_disbursement_voucher_posting()',
  'public.get_tenant_ar_aging(date)'
]) AS s(sig)
WHERE to_regprocedure(s.sig) IS NOT NULL
ON CONFLICT (signature) DO NOTHING;

-- ── 1. Libya's calendar day (item 17) ───────────────────────────────────────
-- The database runs in UTC: between 00:00 and 02:00 Tripoli time CURRENT_DATE is still yesterday, so a payment
-- recorded just after midnight without a date was booked on the previous day (the previous month on the 1st).
-- Only the "today" defaults of the functions this file already rewrites use it; the other CURRENT_DATE call sites
-- are left for a later pass (see the header).
CREATE OR REPLACE FUNCTION public.libya_today()
 RETURNS date
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT (now() AT TIME ZONE 'Africa/Tripoli')::date;
$function$;
COMMENT ON FUNCTION public.libya_today() IS '088: today''s date in Africa/Tripoli (the database clock is UTC).';
REVOKE ALL ON FUNCTION public.libya_today() FROM PUBLIC, anon;
-- a parameter default is evaluated with the caller's rights, so the API roles must be able to run it
GRANT EXECUTE ON FUNCTION public.libya_today() TO authenticated, service_role;

-- ── 2. A rent payment that is edited keeps the months it paid (item 1) ──────
-- An edit of the amount, the date or the cashbox re-posts the payment: process_transaction_posting
-- marks the old journal REVERSED and posts a new one. The REVERSED status fired journal_rent_links_on_status, which
-- purged every tenant_rent_journal_links row of the old journal, so the months went back to UNPAID and the new journal
-- had no links at all (the tenant suddenly owed months he had paid). 078 already made a reconcile toggle a no-op.
-- Now the links move to the new journal: in month order, capped at the new amount (an amount cut releases the latest
-- months first; a raise leaves the extra unallocated, to be linked from the rent-months dialog). A payment that is
-- voided, deleted, moved to another tenant or out of the rent category still releases its months, as before.
CREATE OR REPLACE FUNCTION public.move_rent_links_to_journal(p_old_journal uuid, p_new_journal uuid, p_cap numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  r record;
  v_left numeric := GREATEST(COALESCE(p_cap, 0), 0);
  v_keep numeric;
  v_charges uuid[] := ARRAY[]::uuid[];
BEGIN
  FOR r IN
    SELECT l.id, l.charge_id, l.amount
    FROM public.tenant_rent_journal_links l
    JOIN public.tenant_charges tc ON tc.id = l.charge_id
    WHERE l.journal_entry_id = p_old_journal
    ORDER BY tc.due_date, tc.created_at, l.created_at
    FOR UPDATE OF l
  LOOP
    v_keep := LEAST(r.amount, v_left);
    v_left := v_left - v_keep;
    v_charges := v_charges || r.charge_id;
    IF v_keep > 0 THEN
      UPDATE public.tenant_rent_journal_links
      SET journal_entry_id = p_new_journal, amount = v_keep
      WHERE id = r.id;
    ELSE
      DELETE FROM public.tenant_rent_journal_links WHERE id = r.id;
    END IF;
  END LOOP;

  PERFORM public.recalc_tenant_charge_rent_paid(c)
  FROM (SELECT DISTINCT unnest(v_charges) AS c) d;
END;
$function$;
COMMENT ON FUNCTION public.move_rent_links_to_journal(uuid, uuid, numeric) IS
  '088: internal. Moves the rent-month links of a re-posted payment to its new journal, capped at the new amount.';

-- Auto-allocated payments (tenant_charge_allocations) follow the same rule: an amount cut trims the latest
-- allocations; a void releases them all (085 already releases them when the payment is deleted).
CREATE OR REPLACE FUNCTION public.trim_transaction_allocations(p_transaction_id uuid, p_cap numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  r record;
  v_left numeric := GREATEST(COALESCE(p_cap, 0), 0);
  v_keep numeric;
BEGIN
  FOR r IN
    SELECT a.id, a.charge_id, a.amount
    FROM public.tenant_charge_allocations a
    JOIN public.tenant_charges tc ON tc.id = a.charge_id
    WHERE a.transaction_id = p_transaction_id
    ORDER BY tc.due_date, tc.created_at, a.allocated_at
    FOR UPDATE OF a
  LOOP
    v_keep := LEAST(r.amount, v_left);
    v_left := v_left - v_keep;
    IF v_keep <= 0 THEN
      -- 085's release_charge_on_allocation_delete gives the amount back to the charge
      DELETE FROM public.tenant_charge_allocations WHERE id = r.id;
    ELSIF v_keep < r.amount THEN
      UPDATE public.tenant_charge_allocations SET amount = v_keep WHERE id = r.id;
      UPDATE public.tenant_charges tc
      SET total_paid = GREATEST(tc.total_paid - (r.amount - v_keep), 0),
          status = CASE
            WHEN GREATEST(tc.total_paid - (r.amount - v_keep), 0) >= tc.amount THEN 'PAID'
            WHEN GREATEST(tc.total_paid - (r.amount - v_keep), 0) > 0 THEN 'PARTIAL'
            ELSE 'UNPAID'
          END,
          updated_at = now()
      WHERE tc.id = r.charge_id;
    END IF;
  END LOOP;
END;
$function$;
COMMENT ON FUNCTION public.trim_transaction_allocations(uuid, numeric) IS
  '088: internal. Caps the charge allocations of a payment at a new amount (0 releases them all).';

REVOKE ALL ON FUNCTION public.move_rent_links_to_journal(uuid, uuid, numeric),
  public.trim_transaction_allocations(uuid, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.move_rent_links_to_journal(uuid, uuid, numeric),
  public.trim_transaction_allocations(uuid, numeric) TO service_role;

CREATE OR REPLACE FUNCTION public.trg_journal_rent_links_on_status()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.status = 'REVERSED' AND OLD.status IS DISTINCT FROM 'REVERSED' THEN
    -- 088: process_transaction_posting is re-posting this payment and moves its links to the new journal itself
    IF current_setting('fluxen.keep_rent_links', true) IS NOT DISTINCT FROM NEW.id::text THEN
      RETURN NEW;
    END IF;
    PERFORM public.purge_rent_links_for_journal(NEW.id);
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.process_transaction_posting()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_lines jsonb := '[]'::jsonb;
  v_cash_cat_id uuid;
  v_rec_cat_id uuid;
  v_dep_cat_id uuid;
  v_rent_cat_id uuid;
  v_is_rent boolean := false;
  v_is_deposit boolean := false;
  -- 088
  v_old_counted boolean := false;
  v_new_counted boolean := false;
  v_old_journal uuid;
  v_new_journal uuid;
  v_move_links boolean := false;
BEGIN
  -- 088: POSTED and RECONCILED both count in the books (the screens and reports treat them alike). Moving between
  -- the two is not an accounting change, and a RECONCILED payment keeps its journal instead of losing it.
  IF TG_OP <> 'INSERT' THEN
    v_old_counted := OLD.status::text IN ('POSTED', 'RECONCILED');
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_new_counted := NEW.status::text IN ('POSTED', 'RECONCILED');
  END IF;

  -- Only accounting fields require a new posting; reconciliation flags, notes and timestamps do not.
  IF TG_OP = 'UPDATE'
     AND (NEW.status IS NOT DISTINCT FROM OLD.status OR (v_old_counted AND v_new_counted))
     AND NEW.kind IS NOT DISTINCT FROM OLD.kind
     AND NEW.amount IS NOT DISTINCT FROM OLD.amount
     AND NEW.tx_date IS NOT DISTINCT FROM OLD.tx_date
     AND NEW.category_id IS NOT DISTINCT FROM OLD.category_id
     AND NEW.cashbox_id IS NOT DISTINCT FROM OLD.cashbox_id
     AND NEW.contact_id IS NOT DISTINCT FROM OLD.contact_id THEN
    RETURN NEW;
  END IF;

  -- Get standard categories
  SELECT category_id INTO v_cash_cat_id FROM public.account_mappings WHERE source_type = 'REVENUE_CASH_ASSET' LIMIT 1;

  -- Fallback: إذا كان الربط ناقصاً أو NULL، استخدم بند AST-CSH مباشرة
  IF v_cash_cat_id IS NULL THEN
    SELECT id INTO v_cash_cat_id FROM public.categories WHERE code = 'AST-CSH' LIMIT 1;
  END IF;
  IF v_cash_cat_id IS NULL THEN
    RAISE EXCEPTION 'تعذّر الترحيل: حساب الخزينة/النقد (AST-CSH) غير معرّف ولا يوجد رابط في account_mappings. شغّل هجرة 013 لتعريف البند وربطه.';
  END IF;

  SELECT category_id INTO v_rec_cat_id FROM public.account_mappings WHERE source_type = 'AST-REC' OR source_type = 'RENT_REVENUE' LIMIT 1; -- Fallback
  SELECT category_id INTO v_dep_cat_id FROM public.account_mappings WHERE source_type = 'DEPOSIT_LIABILITY' LIMIT 1;

  -- Rent revenue category
  SELECT id INTO v_rent_cat_id FROM public.categories WHERE code = 'REV-RNT' LIMIT 1;

  IF NEW.category_id = v_rent_cat_id THEN
    v_is_rent := true;
  END IF;

  SELECT category_id INTO v_rec_cat_id FROM public.account_mappings WHERE source_type = 'RENT_REVENUE' LIMIT 1;

  -- Check if it is deposit (using category code LIA-DEP)
  IF EXISTS (SELECT 1 FROM public.categories WHERE id = NEW.category_id AND code = 'LIA-DEP') THEN
    v_is_deposit := true;
  END IF;

  -- 088: a rent payment that stays a counted rent payment of the same tenant keeps its months: the purge that the
  -- reversal below would fire is skipped for its journal, and the links move to the new journal once it is posted.
  IF TG_OP = 'UPDATE' AND v_old_counted AND v_new_counted
     AND NEW.kind = 'REVENUE' AND v_is_rent
     AND NEW.contact_id IS NOT NULL
     AND NEW.contact_id IS NOT DISTINCT FROM OLD.contact_id THEN
    SELECT je.id INTO v_old_journal
    FROM public.journal_entries je
    WHERE je.source_type = 'TRANSACTION' AND je.source_id = OLD.id AND je.status = 'POSTED'
    ORDER BY je.posting_version DESC
    LIMIT 1;
    v_move_links := v_old_journal IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.tenant_rent_journal_links l WHERE l.journal_entry_id = v_old_journal);
    IF v_move_links THEN
      PERFORM set_config('fluxen.keep_rent_links', v_old_journal::text, true);
    END IF;
  END IF;

  -- 088: auto-allocated charges follow the payment: released when it stops counting or changes tenant or kind,
  -- trimmed when its amount is cut. (A delete is handled by 085's trigger through the cascade.)
  IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM public.tenant_charge_allocations a WHERE a.transaction_id = OLD.id) THEN
    IF NOT v_new_counted OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.contact_id IS DISTINCT FROM OLD.contact_id THEN
      PERFORM public.trim_transaction_allocations(OLD.id, 0);
    ELSIF NEW.amount < OLD.amount THEN
      PERFORM public.trim_transaction_allocations(OLD.id, NEW.amount);
    END IF;
  END IF;

  -- Check if transaction is updated or deleted
  IF (TG_OP = 'UPDATE' OR TG_OP = 'DELETE') THEN
    -- Reverse the old entry first
    PERFORM public.reverse_ledger_entry('TRANSACTION', OLD.id, OLD.created_by);
  END IF;

  -- If it's a delete or voided status, stop here after reversing
  IF (TG_OP = 'DELETE' OR NOT v_new_counted) THEN
    RETURN OLD;
  END IF;

  -- Build Journal Lines based on transaction kind
  IF NEW.kind = 'REVENUE' THEN
    -- Deposit to Cashbox (Debit Cashbox Asset)
    v_lines := v_lines || jsonb_build_object(
      'category_id', v_cash_cat_id,
      'debit', NEW.amount,
      'credit', 0,
      'description', NEW.description,
      'cashbox_id', NEW.cashbox_id
    );

    IF v_is_deposit = true THEN
      -- Deposit received (Credit Deposit Liability)
      v_lines := v_lines || jsonb_build_object(
        'category_id', v_dep_cat_id,
        'debit', 0,
        'credit', NEW.amount,
        'description', 'تأمين مستأجر مستلم: ' || COALESCE(NEW.description, ''),
        'contact_id', NEW.contact_id
      );
    ELSIF v_is_rent = true AND NEW.contact_id IS NOT NULL THEN
      -- Rent payment (Credit Tenants Receivables - reducing customer's outstanding balance)
      -- Find rec category AST-REC
      SELECT id INTO v_rec_cat_id FROM public.categories WHERE code = 'AST-REC' LIMIT 1;
      v_lines := v_lines || jsonb_build_object(
        'category_id', COALESCE(v_rec_cat_id, NEW.category_id),
        'debit', 0,
        'credit', NEW.amount,
        'description', 'سداد إيجار مستحق: ' || COALESCE(NEW.description, ''),
        'contact_id', NEW.contact_id
      );
    ELSE
      -- Generic Revenue (Credit Revenue Category)
      v_lines := v_lines || jsonb_build_object(
        'category_id', NEW.category_id,
        'debit', 0,
        'credit', NEW.amount,
        'description', NEW.description,
        'contact_id', NEW.contact_id
      );
    END IF;

  ELSIF NEW.kind = 'EXPENSE' THEN
    -- Debit Expense Category
    v_lines := v_lines || jsonb_build_object(
      'category_id', NEW.category_id,
      'debit', NEW.amount,
      'credit', 0,
      'description', NEW.description,
      'contact_id', NEW.contact_id
    );

    -- Credit Cashbox Asset
    v_lines := v_lines || jsonb_build_object(
      'category_id', v_cash_cat_id,
      'debit', 0,
      'credit', NEW.amount,
      'description', NEW.description,
      'cashbox_id', NEW.cashbox_id
    );

  ELSIF NEW.kind = 'OPENING' THEN
    -- Debit Cashbox Asset
    v_lines := v_lines || jsonb_build_object(
      'category_id', v_cash_cat_id,
      'debit', NEW.amount,
      'credit', 0,
      'description', 'رصيد افتتاحي: ' || COALESCE(NEW.description, ''),
      'cashbox_id', NEW.cashbox_id
    );

    -- Credit Opening Balance Equity
    SELECT id INTO v_dep_cat_id FROM public.categories WHERE code = 'EQ-OPB' LIMIT 1;
    v_lines := v_lines || jsonb_build_object(
      'category_id', v_dep_cat_id,
      'debit', 0,
      'credit', NEW.amount,
      'description', 'رصيد افتتاحي رأس المال',
      'contact_id', NEW.contact_id
    );
  END IF;

  -- Post the Journal Entry
  v_new_journal := public.post_to_ledger(
    'TRANSACTION',
    NEW.id,
    NEW.tx_date,
    NEW.description,
    NEW.notes,
    NEW.created_by,
    v_lines
  );

  -- 088: hand the paid months over to the new journal (capped at the new amount)
  IF v_move_links THEN
    PERFORM set_config('fluxen.keep_rent_links', '', true);
    PERFORM public.move_rent_links_to_journal(v_old_journal, v_new_journal, NEW.amount);
  END IF;

  RETURN NEW;
END;
$function$;

-- ── 3. A payment recorded on a charge does not re-post (and wipe) it (item 4) ─
-- apply_charge_allocations (and the auto-allocation of a payment) writes total_paid/status on the charge. The posting
-- trigger re-posted the charge accrual for any update that did not end in PAID: the reversal of the accrual fired the
-- link purge, whose recalc rebuilt total_paid from journal links only, so a PARTIAL allocation was reset to UNPAID
-- with the allocation row still in place. Now the accrual is re-posted only when an accounting field of the charge
-- changes (amount, due date, contract, type) or the posted accrual does not match the amount; and the recalc counts the
-- allocations of counted payments next to the links, so no path can drop them again.
CREATE OR REPLACE FUNCTION public.process_tenant_charge_posting()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_lines jsonb := '[]'::jsonb;
  v_rec_cat_id uuid;
  v_rev_cat_id uuid;
  v_tenant_id uuid;
  v_journal_id uuid;
  v_has_charge_accrual boolean := false;
  v_keep_existing_link boolean := false;
  v_accrual_credit numeric := 0;
BEGIN
  IF current_setting('fluxen.skip_charge_posting', true) = '1' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF pg_trigger_depth() > 1 THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  SELECT id INTO v_rec_cat_id FROM public.categories WHERE code = 'AST-REC' LIMIT 1;

  IF NEW.type = 'SERVICE' THEN
    SELECT id INTO v_rev_cat_id FROM public.categories WHERE code = 'REV-SRV' LIMIT 1;
  ELSE
    SELECT id INTO v_rev_cat_id FROM public.categories WHERE code = 'REV-RNT' LIMIT 1;
  END IF;

  SELECT tenant_id INTO v_tenant_id
  FROM public.lease_contracts
  WHERE id = NEW.contract_id;

  IF TG_OP = 'UPDATE' THEN
    -- 088: a change of total_paid, status, description or journal pointer is not an accounting change. Only re-post
    -- when the amount, the due date, the contract or the type changed, or when the posted accrual does not match.
    IF OLD.amount IS NOT DISTINCT FROM NEW.amount
      AND OLD.due_date IS NOT DISTINCT FROM NEW.due_date
      AND OLD.contract_id IS NOT DISTINCT FROM NEW.contract_id
      AND OLD.type IS NOT DISTINCT FROM NEW.type
    THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.journal_entries je
        WHERE je.source_type = 'CHARGE'
          AND je.source_id = NEW.id
          AND je.status = 'POSTED'
      ) INTO v_has_charge_accrual;

      IF v_has_charge_accrual THEN
        SELECT COALESCE(SUM(jl.credit), 0)
        INTO v_accrual_credit
        FROM public.journal_entries je
        JOIN public.journal_lines jl ON jl.journal_id = je.id
        JOIN public.categories cat ON cat.id = jl.category_id
        WHERE je.source_type = 'CHARGE'
          AND je.source_id = NEW.id
          AND je.status = 'POSTED'
          AND cat.code IN ('REV-RNT', 'REV-SRV');

        IF v_accrual_credit IS NOT DISTINCT FROM NEW.amount THEN
          RETURN NEW;
        END IF;

        PERFORM public.reverse_ledger_entry('CHARGE', OLD.id, NULL);
      END IF;
    ELSE
      PERFORM public.reverse_ledger_entry('CHARGE', OLD.id, NULL);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM public.reverse_ledger_entry('CHARGE', OLD.id, NULL);
    RETURN OLD;
  END IF;

  v_lines := v_lines || jsonb_build_object(
    'category_id', v_rec_cat_id,
    'debit', NEW.amount,
    'credit', 0,
    'description', NEW.description,
    'contact_id', v_tenant_id
  );

  v_lines := v_lines || jsonb_build_object(
    'category_id', v_rev_cat_id,
    'debit', 0,
    'credit', NEW.amount,
    'description', NEW.description,
    'contact_id', v_tenant_id
  );

  v_journal_id := public.post_to_ledger(
    'CHARGE',
    NEW.id,
    public.charge_accrual_entry_date(NEW.due_date),
    NEW.description,
    NULL,
    NULL,
    v_lines
  );

  IF NEW.journal_entry_id IS DISTINCT FROM v_journal_id THEN
    IF NEW.journal_entry_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.journal_entries je
        WHERE je.id = NEW.journal_entry_id
          AND (
            je.source_type IS DISTINCT FROM 'CHARGE'
            OR je.source_id IS DISTINCT FROM NEW.id
          )
      ) INTO v_keep_existing_link;
    END IF;

    IF NOT v_keep_existing_link THEN
      PERFORM set_config('fluxen.skip_charge_posting', '1', true);
      UPDATE public.tenant_charges
      SET journal_entry_id = v_journal_id
      WHERE id = NEW.id;
      PERFORM set_config('fluxen.skip_charge_posting', '0', true);
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.recalc_tenant_charge_rent_paid(p_charge_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_amount numeric;
  v_paid numeric;
  v_due date;
  v_month text;
  v_primary_je uuid;
  v_je_number int;
  v_je_desc text;
  v_desc text;
BEGIN
  SELECT tc.amount, tc.due_date
  INTO v_amount, v_due
  FROM public.tenant_charges tc
  WHERE tc.id = p_charge_id AND tc.type = 'RENT';

  IF v_amount IS NULL THEN
    RETURN;
  END IF;

  SELECT COALESCE(SUM(trjl.amount), 0)
  INTO v_paid
  FROM public.tenant_rent_journal_links trjl
  INNER JOIN public.journal_entries je ON je.id = trjl.journal_entry_id
  WHERE trjl.charge_id = p_charge_id
    AND je.status IN ('POSTED', 'DRAFT');

  -- 088: allocations of counted payments (apply_charge_allocations, auto-allocation) are money on the charge too
  v_paid := COALESCE(v_paid, 0) + COALESCE((
    SELECT SUM(a.amount)
    FROM public.tenant_charge_allocations a
    JOIN public.transactions t ON t.id = a.transaction_id
    WHERE a.charge_id = p_charge_id
      AND t.status::text IN ('POSTED', 'RECONCILED')
  ), 0);

  v_paid := LEAST(GREATEST(COALESCE(v_paid, 0), 0), v_amount);
  v_month := to_char(v_due, 'YYYY-MM');

  SELECT trjl.journal_entry_id
  INTO v_primary_je
  FROM public.tenant_rent_journal_links trjl
  INNER JOIN public.journal_entries je ON je.id = trjl.journal_entry_id
  WHERE trjl.charge_id = p_charge_id
    AND je.status IN ('POSTED', 'DRAFT')
  ORDER BY trjl.created_at DESC
  LIMIT 1;

  IF v_paid <= 0 THEN
    v_desc := 'إيجار شهر ' || v_month;
    v_primary_je := NULL;
  ELSIF v_paid >= v_amount THEN
    v_desc := 'إيجار شهر ' || v_month;
    IF v_primary_je IS NOT NULL THEN
      SELECT je.number, je.description
      INTO v_je_number, v_je_desc
      FROM public.journal_entries je
      WHERE je.id = v_primary_je;
      v_desc := v_desc || ' · قيد #' || v_je_number::text
        || COALESCE(' — ' || NULLIF(btrim(v_je_desc), ''), '');
    END IF;
  ELSE
    v_desc := 'إيجار شهر ' || v_month
      || ' · جزئي ' || trim(to_char(v_paid, '999999999990.999'))
      || '/' || trim(to_char(v_amount, '999999999990.999'));
    IF v_primary_je IS NOT NULL THEN
      SELECT je.number, je.description
      INTO v_je_number, v_je_desc
      FROM public.journal_entries je
      WHERE je.id = v_primary_je;
      v_desc := v_desc || ' · قيد #' || v_je_number::text
        || COALESCE(' — ' || NULLIF(btrim(v_je_desc), ''), '');
    END IF;
  END IF;

  PERFORM set_config('fluxen.skip_charge_posting', '1', true);

  UPDATE public.tenant_charges
  SET
    total_paid = v_paid,
    status = CASE
      WHEN v_paid >= v_amount THEN 'PAID'
      WHEN v_paid > 0 THEN 'PARTIAL'
      ELSE 'UNPAID'
    END,
    journal_entry_id = v_primary_je,
    description = v_desc,
    updated_at = now()
  WHERE id = p_charge_id;

  PERFORM set_config('fluxen.skip_charge_posting', '0', true);
END;
$function$;

-- ── 4. The income statement of a closed year (item 3) ───────────────────────
-- get_profit_loss summed every POSTED line of the period, the YEAR_CLOSE entry included: that entry zeroes revenue and
-- expense into retained earnings, so a closed year showed 0 revenue, 0 expense, 0 profit. The closing entry is now left
-- out (as close_fiscal_year and preview_fiscal_year_close already do). The active-account filter is dropped too: an
-- account deactivated during the year still carried that year's revenue, which the balance sheet's net income kept and
-- the income statement silently lost. The default year is Libya's.
CREATE OR REPLACE FUNCTION public.get_profit_loss(p_year integer DEFAULT (EXTRACT(year FROM public.libya_today()))::integer, p_period text DEFAULT 'year'::text, p_quarter integer DEFAULT NULL::integer, p_month integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  start_date date;
  end_date date;
  result jsonb;
BEGIN
  IF p_period = 'year' THEN
    start_date := make_date(p_year, 1, 1);
    end_date := make_date(p_year + 1, 1, 1);
  ELSIF p_period = 'quarter' AND p_quarter IS NOT NULL THEN
    start_date := make_date(p_year, (p_quarter - 1) * 3 + 1, 1);
    end_date := start_date + INTERVAL '3 months';
  ELSIF p_period = 'month' AND p_month IS NOT NULL THEN
    start_date := make_date(p_year, p_month, 1);
    end_date := start_date + INTERVAL '1 month';
  ELSE
    start_date := make_date(p_year, 1, 1);
    end_date := make_date(p_year + 1, 1, 1);
  END IF;

  WITH revenue_data AS (
    SELECT
      c.id as category_id,
      c.code as category_code,
      c.name_ar as category_name,
      c.color,
      COALESCE(SUM(jl.credit) - SUM(jl.debit), 0) as amount
    FROM public.categories c
    JOIN public.journal_lines jl ON jl.category_id = c.id
    JOIN public.journal_entries je ON je.id = jl.journal_id
      AND je.status = 'POSTED'
      AND je.entry_date >= start_date
      AND je.entry_date < end_date
      AND COALESCE(je.source_type, '') <> 'YEAR_CLOSE'  -- 088
    WHERE c.type = 'REVENUE'  -- 088: inactive accounts included
    GROUP BY c.id, c.code, c.name_ar, c.color
    HAVING COALESCE(SUM(jl.credit) - SUM(jl.debit), 0) != 0
  ),
  expense_data AS (
    SELECT
      c.id as category_id,
      c.code as category_code,
      c.name_ar as category_name,
      c.color,
      COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) as amount
    FROM public.categories c
    JOIN public.journal_lines jl ON jl.category_id = c.id
    JOIN public.journal_entries je ON je.id = jl.journal_id
      AND je.status = 'POSTED'
      AND je.entry_date >= start_date
      AND je.entry_date < end_date
      AND COALESCE(je.source_type, '') <> 'YEAR_CLOSE'  -- 088
    WHERE c.type = 'EXPENSE'  -- 088: inactive accounts included
    GROUP BY c.id, c.code, c.name_ar, c.color
    HAVING COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) != 0
  ),
  totals AS (
    SELECT
      COALESCE((SELECT SUM(amount) FROM revenue_data), 0) as total_revenue,
      COALESCE((SELECT SUM(amount) FROM expense_data), 0) as total_expense
  )
  SELECT jsonb_build_object(
    'revenue', (
      SELECT jsonb_agg(jsonb_build_object(
        'category_id', category_id,
        'category_code', category_code,
        'category_name', category_name,
        'amount', amount,
        'percentage', CASE
          WHEN (SELECT total_revenue FROM totals) > 0
          THEN ROUND((amount / (SELECT total_revenue FROM totals)) * 100, 1)
          ELSE 0
        END,
        'color', color
      ) ORDER BY amount DESC)
      FROM revenue_data
    ),
    'expenses', (
      SELECT jsonb_agg(jsonb_build_object(
        'category_id', category_id,
        'category_code', category_code,
        'category_name', category_name,
        'amount', amount,
        'percentage', CASE
          WHEN (SELECT total_expense FROM totals) > 0
          THEN ROUND((amount / (SELECT total_expense FROM totals)) * 100, 1)
          ELSE 0
        END,
        'color', color
      ) ORDER BY amount DESC)
      FROM expense_data
    ),
    'summary', jsonb_build_object(
      'total_revenue', (SELECT total_revenue FROM totals),
      'total_expense', (SELECT total_expense FROM totals),
      'net_profit', (SELECT total_revenue - total_expense FROM totals),
      'profit_margin', CASE
        WHEN (SELECT total_revenue FROM totals) > 0
        THEN ROUND(((SELECT total_revenue - total_expense FROM totals) / (SELECT total_revenue FROM totals)) * 100, 1)
        ELSE 0
      END
    )
  ) INTO result;

  RETURN result;
END;
$function$;

-- ── 5. Closing a year always balances (item 6) ──────────────────────────────
-- close_fiscal_year built its lines from ACTIVE accounts only, but the retained-earnings line from ALL accounts: an
-- account deactivated with a balance made the entry unbalanced and the close impossible. A revenue account with a net
-- debit (refunds above sales) or an expense account with a net credit produced a negative amount, which post_to_ledger
-- rejects. And a balance of exactly 0.001 was dropped from the lines (> 0.001) but kept in the total.
-- year_close_lines() is now the one source for the preview and the close: every revenue and expense account with a
-- non-zero balance in the year (active or not), each closed on the side that zeroes it, and the totals are computed from
-- those same lines, so the retained-earnings line always balances the entry.
CREATE OR REPLACE FUNCTION public.year_close_lines(p_year integer)
 RETURNS TABLE(category_id uuid, category_code text, category_name text, category_type text, active boolean,
               net_credit numeric, debit numeric, credit numeric)
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT b.id, b.code, b.name_ar, b.type::text, b.active, b.net_credit,
         CASE WHEN b.net_credit > 0 THEN b.net_credit ELSE 0 END AS debit,
         CASE WHEN b.net_credit < 0 THEN -b.net_credit ELSE 0 END AS credit
  FROM (
    SELECT c.id, c.code, c.name_ar, c.type, c.active, SUM(jl.credit - jl.debit) AS net_credit
    FROM public.categories c
    JOIN public.journal_lines jl ON jl.category_id = c.id
    JOIN public.journal_entries je ON je.id = jl.journal_id
    WHERE c.type IN ('REVENUE', 'EXPENSE')
      AND je.status = 'POSTED'
      AND je.entry_date >= make_date(p_year, 1, 1)
      AND je.entry_date <= make_date(p_year, 12, 31)
      AND COALESCE(je.source_type, '') IS DISTINCT FROM 'YEAR_CLOSE'
    GROUP BY c.id, c.code, c.name_ar, c.type, c.active
    HAVING SUM(jl.credit - jl.debit) <> 0
  ) b
  ORDER BY b.type, b.code;
$function$;
COMMENT ON FUNCTION public.year_close_lines(integer) IS
  '088: internal. The closing lines of a fiscal year (revenue and expense accounts, active or not), shared by the preview and the close.';
REVOKE ALL ON FUNCTION public.year_close_lines(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.year_close_lines(integer) TO service_role;

CREATE OR REPLACE FUNCTION public.close_fiscal_year(p_year integer, p_close_periods boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_re_id uuid;
  v_start date := make_date(p_year, 1, 1);
  v_end date := make_date(p_year, 12, 31);
  v_lines jsonb := '[]'::jsonb;
  v_rev numeric;
  v_exp numeric;
  v_net numeric;
  r record;
  v_journal_id uuid;
  v_already uuid;
  v_source_id uuid := public.year_close_source_id(p_year);
  v_closed_periods int := 0;
  v_was_closed uuid[] := ARRAY[]::uuid[];
BEGIN
  IF NOT public.auth_may_manage_journals() THEN
    RAISE EXCEPTION 'غير مصرح: إقفال السنة يتطلب محاسب أو مدير.'
      USING ERRCODE = '42501';
  END IF;

  SELECT id INTO v_re_id FROM public.categories WHERE code = 'EQ-RE' AND active = true LIMIT 1;
  IF v_re_id IS NULL THEN
    RAISE EXCEPTION 'حساب الأرباح المحتجزة EQ-RE غير موجود';
  END IF;

  SELECT je.id INTO v_already
  FROM public.journal_entries je
  WHERE je.source_type = 'YEAR_CLOSE'
    AND je.source_id = v_source_id
    AND je.status = 'POSTED'
  LIMIT 1;

  IF v_already IS NOT NULL THEN
    RAISE EXCEPTION 'السنة % مُقفَلة محاسبياً مسبقاً', p_year;
  END IF;

  -- 088: one closing line per revenue/expense account with a balance (active or not), on the side that zeroes it;
  -- the totals come from the same lines, so the retained-earnings line below always balances the entry.
  v_rev := 0;
  v_exp := 0;
  FOR r IN SELECT * FROM public.year_close_lines(p_year) LOOP
    v_lines := v_lines || jsonb_build_object(
      'category_id', r.category_id,
      'debit', r.debit,
      'credit', r.credit,
      'description', CASE WHEN r.category_type = 'REVENUE' THEN 'إقفال إيراد ' ELSE 'إقفال مصروف ' END
        || r.category_name || ' لسنة ' || p_year
    );
    IF r.category_type = 'REVENUE' THEN
      v_rev := v_rev + r.net_credit;
    ELSE
      v_exp := v_exp - r.net_credit;
    END IF;
  END LOOP;

  v_net := v_rev - v_exp;

  IF jsonb_array_length(v_lines) = 0 THEN
    RAISE EXCEPTION 'لا توجد أرصدة إيراد/مصروف لإقفالها في سنة %', p_year;
  END IF;

  IF v_net >= 0 THEN
    v_lines := v_lines || jsonb_build_object(
      'category_id', v_re_id,
      'debit', 0,
      'credit', v_net,
      'description', 'صافي ربح سنة ' || p_year || ' → أرباح محتجزة'
    );
  ELSE
    v_lines := v_lines || jsonb_build_object(
      'category_id', v_re_id,
      'debit', ABS(v_net),
      'credit', 0,
      'description', 'صافي خسارة سنة ' || p_year || ' → أرباح محتجزة'
    );
  END IF;

  -- افتح مؤقتاً الفترات المغلقة للسماح بالترحيل
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[])
  INTO v_was_closed
  FROM public.fiscal_periods
  WHERE end_date >= v_start
    AND start_date <= v_end
    AND is_closed = true;

  IF cardinality(v_was_closed) > 0 THEN
    UPDATE public.fiscal_periods
    SET is_closed = false
    WHERE id = ANY (v_was_closed);
  END IF;

  v_journal_id := public.post_to_ledger(
    'YEAR_CLOSE',
    v_source_id,
    v_end,
    'إقفال السنة المالية ' || p_year,
    'قيد إقفال يدوي بعد التحقق — الإيرادات والمصروفات → أرباح محتجزة',
    auth.uid(),
    v_lines
  );

  IF p_close_periods THEN
    UPDATE public.fiscal_periods
    SET
      is_closed = true,
      closed_at = now(),
      closed_by = auth.uid()
    WHERE end_date >= v_start
      AND start_date <= v_end;

    GET DIAGNOSTICS v_closed_periods = ROW_COUNT;
  ELSIF cardinality(v_was_closed) > 0 THEN
    -- استعد ما كان مغلقاً فقط — لا إغلاق تلقائي لفترات كانت مفتوحة
    UPDATE public.fiscal_periods
    SET
      is_closed = true,
      closed_at = COALESCE(closed_at, now()),
      closed_by = COALESCE(closed_by, auth.uid())
    WHERE id = ANY (v_was_closed);

    GET DIAGNOSTICS v_closed_periods = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'year', p_year,
    'journal_id', v_journal_id,
    'total_revenue', v_rev,
    'total_expense', v_exp,
    'net_income', v_net,
    'periods_closed', v_closed_periods,
    'periods_auto_closed', p_close_periods
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.preview_fiscal_year_close(p_year integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_start date := make_date(p_year, 1, 1);
  v_end date := make_date(p_year, 12, 31);
  v_source_id uuid := public.year_close_source_id(p_year);
  v_already uuid;
  v_rev numeric := 0;
  v_exp numeric := 0;
  v_open_periods int := 0;
  v_closed_periods int := 0;
  v_lines jsonb;
  v_inactive int := 0;
BEGIN
  IF auth.uid() IS NULL AND auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;

  SELECT je.id INTO v_already
  FROM public.journal_entries je
  WHERE je.source_type = 'YEAR_CLOSE'
    AND je.source_id = v_source_id
    AND je.status = 'POSTED'
  LIMIT 1;

  -- 088: the same lines and totals close_fiscal_year will post (year_close_lines)
  SELECT
    COALESCE(SUM(CASE WHEN l.category_type = 'REVENUE' THEN l.net_credit ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN l.category_type = 'EXPENSE' THEN -l.net_credit ELSE 0 END), 0),
    COUNT(*) FILTER (WHERE NOT l.active)::int,
    COALESCE(jsonb_agg(jsonb_build_object(
      'category_id', l.category_id, 'category_code', l.category_code, 'category_name', l.category_name,
      'category_type', l.category_type, 'active', l.active, 'debit', l.debit, 'credit', l.credit)
      ORDER BY l.category_type DESC, l.category_code), '[]'::jsonb)
  INTO v_rev, v_exp, v_inactive, v_lines
  FROM public.year_close_lines(p_year) l;

  SELECT
    COUNT(*) FILTER (WHERE NOT is_closed)::int,
    COUNT(*) FILTER (WHERE is_closed)::int
  INTO v_open_periods, v_closed_periods
  FROM public.fiscal_periods
  WHERE end_date >= v_start
    AND start_date <= v_end;

  RETURN jsonb_build_object(
    'year', p_year,
    'already_closed', v_already IS NOT NULL,
    'existing_journal_id', v_already,
    'total_revenue', v_rev,
    'total_expense', v_exp,
    'net_income', v_rev - v_exp,
    'open_periods', v_open_periods,
    'closed_periods', v_closed_periods,
    'can_close', v_already IS NULL AND jsonb_array_length(v_lines) > 0,
    'lines', v_lines,
    'inactive_accounts', v_inactive
  );
END;
$function$;

-- ── 6. Concurrency: two clicks or two cashiers at once (item 8) ─────────────
-- record_rent_payment checked "is the month already paid?" and then wrote, without a lock: two requests for the same
-- month (a double click, two cashiers) both passed the check and the month was collected twice. The tenant row is now
-- locked first (FOR NO KEY UPDATE: it serialises rent payments of that tenant, even for a month whose charge does not
-- exist yet, without blocking other writes that reference the tenant), then the month charges (FOR UPDATE).
-- set_tenant_rent_month_status locks each charge it settles. record_cashbox_transfer read the source balance without a
-- lock (two transfers could both spend the same balance) and moved money between boxes of different currencies as if
-- 1 USD = 1 LYD; the source box is locked and a currency mismatch is refused. The transfer number was COUNT(*)+1 for
-- the year: two transfers at once, or one after a deleted transfer, got the SAME TR- number. It now comes from a
-- per-year counter, and the reference is made UNIQUE when the data allows (see the guarded block).
CREATE OR REPLACE FUNCTION public.record_rent_payment(tenant_id uuid, amount numeric, payment_date date DEFAULT public.libya_today(), cashbox_id uuid DEFAULT NULL::uuid, description text DEFAULT NULL::text, rent_months text[] DEFAULT NULL::text[], payment_method text DEFAULT 'CASH'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  new_tx_id uuid;
  effective_cashbox_id uuid;
  rent_category_id uuid;
  v_desc text;
  v_method public.payment_method;
  v_method_raw text;
  v_journal_id uuid;
  v_linked numeric;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' AND NOT public.auth_role_may_write() THEN
    RAISE EXCEPTION 'غير مصرح: هذه العملية تتطلب صلاحية كتابة.' USING ERRCODE = '42501';
  END IF;
  v_method_raw := upper(trim(coalesce(payment_method, 'CASH')));
  IF v_method_raw NOT IN ('CASH', 'CHEQUE', 'TRANSFER', 'CARD') THEN
    v_method_raw := 'CASH';
  END IF;
  v_method := v_method_raw::public.payment_method;

  IF rent_months IS NULL OR cardinality(rent_months) < 1 THEN
    RAISE EXCEPTION 'حدّد شهر إيجار واحداً على الأقل';
  END IF;

  -- 088: serialise rent payments of this tenant, then lock the month charges, before the "already paid" check
  PERFORM 1 FROM public.contacts c WHERE c.id = record_rent_payment.tenant_id FOR NO KEY UPDATE;
  PERFORM 1
  FROM public.tenant_charges tc
  JOIN public.lease_contracts lc ON lc.id = tc.contract_id
  WHERE lc.tenant_id = record_rent_payment.tenant_id
    AND tc.type = 'RENT'
    AND to_char(tc.due_date, 'YYYY-MM') = ANY (rent_months)
  FOR UPDATE OF tc;

  -- Every selected month already settled in full: a second payment would not be attributed to anything.
  IF NOT EXISTS (
    SELECT 1 FROM unnest(rent_months) AS m(month_key)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.tenant_charges tc
      JOIN public.lease_contracts lc ON lc.id = tc.contract_id
      WHERE lc.tenant_id = record_rent_payment.tenant_id
        AND tc.type = 'RENT'
        AND to_char(tc.due_date, 'YYYY-MM') = m.month_key
        AND tc.total_paid >= tc.amount
    )
  ) THEN
    RAISE EXCEPTION 'الأشهر المحددة (%) مسددة بالكامل — لا يُسجَّل تحصيل مكرر', array_to_string(rent_months, '، ')
      USING ERRCODE = '23505';
  END IF;

  IF cashbox_id IS NULL THEN
    SELECT c.id INTO effective_cashbox_id
    FROM public.cashboxes c
    WHERE c.active = true
    ORDER BY c.created_at
    LIMIT 1;
  ELSE
    effective_cashbox_id := cashbox_id;
  END IF;

  SELECT cat.id INTO rent_category_id
  FROM public.categories cat
  WHERE cat.code = 'REV-RNT'
  LIMIT 1;

  v_desc := COALESCE(
    description,
    'تحصيل إيجار: ' || array_to_string(rent_months, '، ')
  );

  INSERT INTO public.transactions (
    kind, status, method, amount, currency, tx_date, description,
    category_id, cashbox_id, contact_id, contact_type, posted_at,
    auto_allocate_charges
  ) VALUES (
    'REVENUE', 'POSTED', v_method, amount, 'LYD', payment_date, v_desc,
    rent_category_id, effective_cashbox_id, tenant_id, 'PAYER', now(),
    false
  )
  RETURNING id INTO new_tx_id;

  SELECT je.id INTO v_journal_id
  FROM public.journal_entries je
  WHERE je.source_type = 'TRANSACTION'
    AND je.source_id = new_tx_id
    AND je.status IN ('POSTED', 'DRAFT')
  ORDER BY je.created_at DESC
  LIMIT 1;

  IF v_journal_id IS NULL THEN
    RAISE EXCEPTION 'لم يُنشأ قيد للمعاملة — تحقق من ترحيل اليومية';
  END IF;

  PERFORM public.set_tenant_rent_month_status(
    tenant_id,
    rent_months,
    true,
    v_journal_id,
    amount
  );

  -- 088: the whole amount must land on the selected months; a surplus would belong to no month and no tenant credit.
  -- Raising here rolls back the transaction, its journal and the links written above.
  SELECT COALESCE(sum(l.amount), 0) INTO v_linked
  FROM public.tenant_rent_journal_links l
  WHERE l.journal_entry_id = v_journal_id;
  IF v_linked + 0.0005 < amount THEN
    RAISE EXCEPTION 'المبلغ % د.ل أكبر من المستحق على الأشهر المحددة (% د.ل) — أضف الأشهر التالية أو خفّض المبلغ',
      trim_scale(round(amount, 3)), trim_scale(round(v_linked, 3))
      USING ERRCODE = '22023';
  END IF;

  RETURN jsonb_build_object(
    'transaction_id', new_tx_id,
    'journal_entry_id', v_journal_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_tenant_rent_month_status(p_tenant_id uuid, p_months text[], p_paid boolean DEFAULT true, p_journal_entry_id uuid DEFAULT NULL::uuid, p_amount numeric DEFAULT NULL::numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_month text;
  v_due date;
  v_je_number int;
  v_je_desc text;
  v_charge_id uuid;
  v_charge_amount numeric;
  v_current_paid numeric;
  v_link_amount numeric;
  v_new_paid numeric;
  v_desc text;
  v_month_count int;
  v_payment_pool numeric;
  v_sorted_months text[];
  v_remaining numeric;
  v_je_debit numeric;
  v_already_linked numeric;
  v_available numeric;
BEGIN
  IF NOT public.auth_role_may_write() THEN
    RAISE EXCEPTION 'صلاحية التعديل مطلوبة';
  END IF;

  IF p_months IS NULL OR cardinality(p_months) < 1 THEN
    RAISE EXCEPTION 'حدّد شهراً واحداً على الأقل';
  END IF;

  v_month_count := cardinality(p_months);

  SELECT array_agg(m ORDER BY m)
  INTO v_sorted_months
  FROM unnest(p_months) AS m;

  IF p_journal_entry_id IS NOT NULL THEN
    SELECT je.number, je.description
    INTO v_je_number, v_je_desc
    FROM public.journal_entries je
    WHERE je.id = p_journal_entry_id
      AND je.status IN ('POSTED', 'DRAFT');

    IF v_je_number IS NULL THEN
      RAISE EXCEPTION 'القيد غير موجود أو غير صالح للربط';
    END IF;
    IF p_paid AND NOT EXISTS (
      SELECT 1
      FROM public.journal_entries je
      JOIN public.transactions t ON je.source_type = 'TRANSACTION' AND t.id = je.source_id
      JOIN public.categories c ON c.id = t.category_id
      WHERE je.id = p_journal_entry_id
        AND je.status = 'POSTED'
        AND t.kind = 'REVENUE'
        AND t.status = 'POSTED'
        AND c.code = 'REV-RNT'
        AND t.contact_id = p_tenant_id
    ) THEN
      RAISE EXCEPTION 'يُربط شهر الإيجار بدفعة إيجار مرحّلة لنفس المستأجر فقط' USING ERRCODE = '23514';
    END IF;
  ELSIF p_paid THEN
    RAISE EXCEPTION 'اختر قيد اليومية الذي دُفع به هذا الشهر';
  END IF;

  IF p_paid THEN
    SELECT COALESCE(SUM(jl.debit), 0)
    INTO v_je_debit
    FROM public.journal_lines jl
    WHERE jl.journal_id = p_journal_entry_id;

    SELECT COALESCE(SUM(trjl.amount), 0)
    INTO v_already_linked
    FROM public.tenant_rent_journal_links trjl
    WHERE trjl.journal_entry_id = p_journal_entry_id;

    v_available := GREATEST(v_je_debit - v_already_linked, 0);

    IF p_amount IS NOT NULL AND p_amount > 0 THEN
      IF p_amount > v_available + 0.01 THEN
        RAISE EXCEPTION
          'المبلغ أكبر من المتبقي غير المربوط على هذا القيد (% د.ل)',
          trim(to_char(v_available, '999999999990.999'));
      END IF;
      v_payment_pool := p_amount;
    ELSE
      v_payment_pool := v_available;
    END IF;

    IF v_payment_pool <= 0 THEN
      RAISE EXCEPTION 'لا يتبقى مبلغ غير مربوط على هذا القيد';
    END IF;
  ELSE
    v_payment_pool := NULL;
  END IF;

  BEGIN
    PERFORM set_config('fluxen.skip_charge_posting', '1', true);
    PERFORM public.ensure_tenant_rent_charges(p_tenant_id, v_sorted_months);
    -- Charges inserted above ran with the skip flag set; give each its revenue accrual now.
    PERFORM public.post_missing_charge_accrual(tc.id)
    FROM public.tenant_charges tc
    JOIN public.lease_contracts lc ON lc.id = tc.contract_id
    WHERE lc.tenant_id = p_tenant_id
      AND tc.type = 'RENT'
      AND to_char(tc.due_date, 'YYYY-MM') = ANY (v_sorted_months);

    FOREACH v_month IN ARRAY v_sorted_months LOOP
      IF v_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
        RAISE EXCEPTION 'صيغة شهر غير صالحة: %', v_month;
      END IF;

      v_due := (v_month || '-01')::date;

      SELECT tc.id, tc.amount, tc.total_paid
      INTO v_charge_id, v_charge_amount, v_current_paid
      FROM public.tenant_charges tc
      INNER JOIN public.lease_contracts lc ON lc.id = tc.contract_id
      WHERE lc.tenant_id = p_tenant_id
        AND tc.type = 'RENT'
        AND tc.due_date = v_due
      LIMIT 1
      FOR UPDATE OF tc;  -- 088: two settlements of the same month wait for each other

      IF v_charge_id IS NULL THEN
        RAISE EXCEPTION 'لا مطالبة إيجار لشهر %', v_month;
      END IF;

      IF NOT p_paid THEN
        DELETE FROM public.tenant_rent_journal_links WHERE charge_id = v_charge_id;
        UPDATE public.tenant_charges
        SET status = 'UNPAID', total_paid = 0, journal_entry_id = NULL,
            description = 'إيجار شهر ' || v_month, updated_at = now()
        WHERE id = v_charge_id;
        CONTINUE;
      END IF;

      IF EXISTS (
        SELECT 1 FROM public.tenant_rent_journal_links trjl
        INNER JOIN public.tenant_charges tc2 ON tc2.id = trjl.charge_id
        INNER JOIN public.lease_contracts lc2 ON lc2.id = tc2.contract_id
        WHERE trjl.journal_entry_id = p_journal_entry_id
          AND lc2.tenant_id IS DISTINCT FROM p_tenant_id
      ) THEN
        RAISE EXCEPTION 'هذا القيد مربوط بمستأجر آخر';
      END IF;

      v_current_paid := COALESCE(v_current_paid, 0);
      v_remaining := GREATEST(v_charge_amount - v_current_paid, 0);
      IF v_remaining <= 0 THEN CONTINUE; END IF;
      IF v_payment_pool <= 0 THEN
        RAISE EXCEPTION 'المبلغ لا يكفي لتغطية كل الأشهر المحددة (توقف عند %)', v_month;
      END IF;
      v_link_amount := LEAST(v_payment_pool, v_remaining);
      v_payment_pool := v_payment_pool - v_link_amount;
      v_new_paid := LEAST(v_current_paid + v_link_amount, v_charge_amount);

      INSERT INTO public.tenant_rent_journal_links (charge_id, journal_entry_id, amount)
      VALUES (v_charge_id, p_journal_entry_id, v_link_amount)
      ON CONFLICT (charge_id, journal_entry_id)
      DO UPDATE SET amount = public.tenant_rent_journal_links.amount + EXCLUDED.amount;

      v_desc := 'إيجار شهر ' || v_month;
      IF v_month_count > 1 THEN
        v_desc := v_desc || ' (ضمن ' || v_month_count::text || ' أشهر)';
      END IF;
      IF v_new_paid < v_charge_amount THEN
        v_desc := v_desc || ' · جزئي ' || trim(to_char(v_new_paid, '999999999990.999'))
          || '/' || trim(to_char(v_charge_amount, '999999999990.999'));
      END IF;
      v_desc := v_desc || ' · قيد #' || v_je_number::text
        || COALESCE(' — ' || NULLIF(btrim(v_je_desc), ''), '');

      UPDATE public.tenant_charges
      SET status = CASE WHEN v_new_paid >= v_charge_amount THEN 'PAID' ELSE 'PARTIAL' END,
          total_paid = v_new_paid,
          journal_entry_id = p_journal_entry_id,
          description = v_desc,
          updated_at = now()
      WHERE id = v_charge_id;
    END LOOP;

    PERFORM set_config('fluxen.skip_charge_posting', '0', true);
  EXCEPTION
    WHEN OTHERS THEN
      PERFORM set_config('fluxen.skip_charge_posting', '0', true);
      RAISE;
  END;

  RETURN jsonb_build_object(
    'ok', true,
    'tenant_id', p_tenant_id,
    'months', to_jsonb(v_sorted_months),
    'paid', p_paid,
    'journal_entry_id', p_journal_entry_id,
    'amount', p_amount
  );
END;
$function$;

DO $m088$
BEGIN
  IF to_regclass('public.cash_transfer_reference_sequences') IS NULL THEN
    CREATE TABLE public.cash_transfer_reference_sequences (
      year integer PRIMARY KEY,
      last_value integer NOT NULL
    );
    INSERT INTO migration_backup.m088_state (kind, object, detail)
    VALUES ('table', 'public.cash_transfer_reference_sequences', NULL) ON CONFLICT DO NOTHING;
  END IF;
END $m088$;
COMMENT ON TABLE public.cash_transfer_reference_sequences IS '088: per-year counter for TR-YYYY-nnnnn transfer references.';
ALTER TABLE public.cash_transfer_reference_sequences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cash_transfer_reference_sequences FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.generate_cash_transfer_reference(p_transfer_date date DEFAULT public.libya_today())
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_year int := EXTRACT(YEAR FROM COALESCE(p_transfer_date, public.libya_today()))::int;
  v_max int;
  v_seq int;
BEGIN
  -- 088: a per-year counter (row-locked by the upsert) instead of COUNT(*)+1, which repeated a number after a delete
  -- or under two concurrent transfers. The counter never goes below the highest number already used that year.
  SELECT COALESCE(MAX(substring(ct.reference FROM '^TR-[0-9]{4}-([0-9]+)$')::int), 0) INTO v_max
  FROM public.cash_transfers ct
  WHERE ct.reference LIKE 'TR-' || v_year::text || '-%';

  INSERT INTO public.cash_transfer_reference_sequences AS s (year, last_value)
  VALUES (v_year, v_max + 1)
  ON CONFLICT (year) DO UPDATE
    SET last_value = GREATEST(s.last_value, v_max) + 1
  RETURNING s.last_value INTO v_seq;

  RETURN 'TR-' || v_year::text || '-' || lpad(v_seq::text, 5, '0');
END;
$function$;

-- The reference becomes UNIQUE only if no duplicate exists today; otherwise the duplicates are listed and the file
-- goes on (fix them, then re-run this file to add the constraint).
DO $m088$
DECLARE
  v_dups text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.cash_transfers'::regclass AND contype = 'u'
      AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.cash_transfers'::regclass AND attname = 'reference')]::int2[]
  ) THEN
    RETURN;
  END IF;
  SELECT string_agg(reference || ' ×' || n, ', ') INTO v_dups
  FROM (SELECT reference, count(*) AS n FROM public.cash_transfers WHERE reference IS NOT NULL
        GROUP BY reference HAVING count(*) > 1 ORDER BY reference) d;
  IF v_dups IS NOT NULL THEN
    RAISE NOTICE '088: cash_transfers.reference NOT made unique — duplicate references exist: %', v_dups;
    RETURN;
  END IF;
  ALTER TABLE public.cash_transfers ADD CONSTRAINT cash_transfers_reference_key UNIQUE (reference);
  INSERT INTO migration_backup.m088_state (kind, object, detail)
  VALUES ('unique', 'cash_transfers_reference_key', NULL) ON CONFLICT DO NOTHING;
END $m088$;

CREATE OR REPLACE FUNCTION public.record_cashbox_transfer(p_from_cashbox_id uuid, p_to_cashbox_id uuid, p_amount numeric, p_transfer_date date DEFAULT public.libya_today(), p_description text DEFAULT NULL::text, p_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_from_name text;
  v_to_name text;
  v_balance numeric;
  v_ref text;
  v_id uuid;
  v_currency text := 'LYD';
  v_cash_cat_id uuid;
  v_lines jsonb := '[]'::jsonb;
  v_desc text;
  v_to_currency text;
BEGIN
  IF NOT public.auth_role_may_write() THEN
    RAISE EXCEPTION 'ليس لديك صلاحية تنفيذ التحويل';
  END IF;

  IF p_from_cashbox_id IS NULL OR p_to_cashbox_id IS NULL THEN
    RAISE EXCEPTION 'يجب تحديد الخزينة المصدر والوجهة';
  END IF;

  IF p_from_cashbox_id = p_to_cashbox_id THEN
    RAISE EXCEPTION 'لا يمكن التحويل لنفس الخزينة';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'المبلغ يجب أن يكون أكبر من صفر';
  END IF;

  SELECT c.name_ar, c.currency INTO v_from_name, v_currency
  FROM public.cashboxes c
  WHERE c.id = p_from_cashbox_id AND c.active = true
  FOR NO KEY UPDATE;  -- 088: two transfers out of the same box wait for each other before reading its balance

  IF v_from_name IS NULL THEN
    RAISE EXCEPTION 'الخزينة المصدر غير موجودة أو غير نشطة';
  END IF;

  SELECT c.name_ar, c.currency INTO v_to_name, v_to_currency
  FROM public.cashboxes c
  WHERE c.id = p_to_cashbox_id AND c.active = true;

  IF v_to_name IS NULL THEN
    RAISE EXCEPTION 'الخزينة الوجهة غير موجودة أو غير نشطة';
  END IF;

  -- 088: one ledger account and no exchange rate: an amount moved between currencies would be booked 1 = 1
  IF COALESCE(v_currency, 'LYD') IS DISTINCT FROM COALESCE(v_to_currency, 'LYD') THEN
    RAISE EXCEPTION 'لا يمكن التحويل بين خزينتين بعملتين مختلفتين (% ← %). سجّل صرف العملة كحركتين منفصلتين.',
      COALESCE(v_to_currency, 'LYD'), COALESCE(v_currency, 'LYD')
      USING ERRCODE = '23514';
  END IF;

  v_balance := public.get_cashbox_balance(p_from_cashbox_id);
  IF v_balance < p_amount THEN
    RAISE EXCEPTION 'رصيد الخزينة المصدر (%) غير كافٍ — الرصيد الحالي: %', v_from_name, v_balance;
  END IF;

  SELECT id INTO v_cash_cat_id FROM public.categories WHERE code = 'AST-CSH' LIMIT 1;
  IF v_cash_cat_id IS NULL THEN
    RAISE EXCEPTION 'حساب النقد AST-CSH غير معرّف';
  END IF;

  v_ref := public.generate_cash_transfer_reference(p_transfer_date);
  v_desc := COALESCE(
    NULLIF(trim(p_description), ''),
    'تحويل من ' || v_from_name || ' إلى ' || v_to_name
  );

  INSERT INTO public.cash_transfers (
    reference,
    from_cashbox_id,
    to_cashbox_id,
    amount,
    currency,
    transfer_date,
    description,
    notes,
    created_by
  ) VALUES (
    v_ref,
    p_from_cashbox_id,
    p_to_cashbox_id,
    p_amount,
    v_currency,
    p_transfer_date,
    v_desc,
    NULLIF(trim(p_notes), ''),
    auth.uid()
  )
  RETURNING id INTO v_id;

  -- مدين الوجهة / دائن المصدر (نفس حساب النقد، خزينتان مختلفتان)
  v_lines := v_lines || jsonb_build_object(
    'category_id', v_cash_cat_id,
    'debit', p_amount,
    'credit', 0,
    'description', v_desc,
    'cashbox_id', p_to_cashbox_id
  );
  v_lines := v_lines || jsonb_build_object(
    'category_id', v_cash_cat_id,
    'debit', 0,
    'credit', p_amount,
    'description', v_desc,
    'cashbox_id', p_from_cashbox_id
  );

  PERFORM public.post_to_ledger(
    'CASH_TRANSFER',
    v_id,
    p_transfer_date,
    v_desc,
    NULLIF(trim(p_notes), ''),
    auth.uid(),
    v_lines
  );

  PERFORM public.write_audit_log(
    'INSERT', 'cash_transfer', v_id, v_ref,
    'تحويل: ' || v_from_name || ' → ' || v_to_name || ' — ' || p_amount::text || ' ' || v_currency,
    p_transfer_date, -p_amount, p_from_cashbox_id, 'info',
    jsonb_build_object(
      'from_cashbox_id', p_from_cashbox_id,
      'to_cashbox_id', p_to_cashbox_id,
      'amount', p_amount
    )
  );

  RETURN jsonb_build_object(
    'id', v_id,
    'reference', v_ref,
    'from_cashbox_id', p_from_cashbox_id,
    'to_cashbox_id', p_to_cashbox_id,
    'amount', p_amount,
    'transfer_date', p_transfer_date
  );
END;
$function$;

-- ── 7. Cash count dated in the past (item 9) ────────────────────────────────
-- apply_cashbox_inventory compared the count with the CURRENT book balance whatever p_count_date said: a count dated
-- the 31st entered on the 5th took every movement of the 1st–5th as a shortage or surplus and posted it, dated the
-- 31st. The book balance is now the balance as of the count date; a cashbox listed twice in one count (two
-- adjustments for the same difference) is refused; the counted boxes are locked.
CREATE OR REPLACE FUNCTION public.apply_cashbox_inventory(p_pin text, p_counts jsonb, p_notes text DEFAULT NULL::text, p_count_date date DEFAULT public.libya_today())
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_hash text;
  v_item jsonb;
  v_cashbox_id uuid;
  v_counted numeric;
  v_book numeric;
  v_diff numeric;
  v_name text;
  v_cash_cat uuid;
  v_exp_cat uuid;
  v_rev_cat uuid;
  v_lines jsonb := '[]'::jsonb;
  v_run_id uuid;
  v_journal_id uuid;
  v_adjusted int := 0;
  v_net numeric := 0;
  v_desc text;
  v_count_date date := COALESCE(p_count_date, public.libya_today());  -- 088
  v_dup text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول';
  END IF;
  IF NOT public.auth_role_may_write() THEN
    RAISE EXCEPTION 'صلاحية التعديل مطلوبة';
  END IF;

  PERFORM public._assert_inventory_pin_format(p_pin);

  SELECT hash INTO v_hash
  FROM public.app_secrets
  WHERE key = 'cashbox_inventory_pin';

  IF v_hash IS NULL THEN
    RAISE EXCEPTION 'اضبط الرقم السري للجرد أولاً من الإعدادات';
  END IF;
  IF extensions.crypt(p_pin, v_hash) IS DISTINCT FROM v_hash THEN
    RAISE EXCEPTION 'الرقم السري غير صحيح';
  END IF;

  IF p_counts IS NULL OR jsonb_typeof(p_counts) IS DISTINCT FROM 'array' OR jsonb_array_length(p_counts) < 1 THEN
    RAISE EXCEPTION 'أدخل عدّاً لخزينة واحدة على الأقل';
  END IF;

  -- 088: one count per cashbox
  SELECT e->>'cashbox_id' INTO v_dup
  FROM jsonb_array_elements(p_counts) e
  GROUP BY e->>'cashbox_id'
  HAVING count(*) > 1
  LIMIT 1;
  IF v_dup IS NOT NULL THEN
    RAISE EXCEPTION 'الخزينة مكررة في هذا الجرد — أدخل عدّاً واحداً لكل خزينة' USING ERRCODE = '23505';
  END IF;

  SELECT id INTO v_cash_cat FROM public.categories WHERE code = 'AST-CSH' LIMIT 1;
  SELECT id INTO v_exp_cat FROM public.categories WHERE code = 'EXP-CSHADJ' LIMIT 1;
  SELECT id INTO v_rev_cat FROM public.categories WHERE code = 'REV-CSHADJ' LIMIT 1;

  IF v_cash_cat IS NULL OR v_exp_cat IS NULL OR v_rev_cat IS NULL THEN
    RAISE EXCEPTION 'حسابات تسوية الجرد غير معرّفة (AST-CSH / EXP-CSHADJ / REV-CSHADJ)';
  END IF;

  INSERT INTO public.cashbox_inventory_runs (run_date, notes, created_by)
  VALUES (v_count_date, NULLIF(btrim(COALESCE(p_notes, '')), ''), auth.uid())
  RETURNING id INTO v_run_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_counts)
  LOOP
    BEGIN
      v_cashbox_id := (v_item->>'cashbox_id')::uuid;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'معرّف خزينة غير صالح';
    END;

    BEGIN
      v_counted := (v_item->>'counted')::numeric;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'مبلغ العدّ غير صالح';
    END;

    IF v_counted IS NULL OR v_counted < 0 THEN
      RAISE EXCEPTION 'مبلغ العدّ لا يمكن أن يكون سالباً';
    END IF;

    -- 088: the book balance as of the count date, not today's
    SELECT c.name_ar,
           COALESCE(c.opening_balance, 0) + COALESCE((
             SELECT SUM(jl.debit - jl.credit)
             FROM public.journal_lines jl
             JOIN public.journal_entries je ON je.id = jl.journal_id
             WHERE jl.cashbox_id = c.id
               AND je.status = 'POSTED'
               AND je.entry_date <= v_count_date
           ), 0)
    INTO v_name, v_book
    FROM public.cashboxes c
    WHERE c.id = v_cashbox_id AND c.active = true
    FOR NO KEY UPDATE OF c;

    IF v_name IS NULL THEN
      RAISE EXCEPTION 'خزينة غير موجودة أو غير نشطة';
    END IF;

    v_book := COALESCE(v_book, 0);
    v_diff := round(v_counted - v_book, 3);

    INSERT INTO public.cashbox_inventory_lines (
      run_id, cashbox_id, book_balance, counted_amount, difference
    ) VALUES (
      v_run_id, v_cashbox_id, v_book, v_counted, v_diff
    );

    IF abs(v_diff) < 0.005 THEN
      CONTINUE;
    END IF;

    v_adjusted := v_adjusted + 1;
    v_net := v_net + v_diff;
    v_desc := 'جرد خزائن — ' || v_name;

    IF v_diff > 0 THEN
      v_lines := v_lines || jsonb_build_object(
        'category_id', v_cash_cat,
        'debit', v_diff,
        'credit', 0,
        'description', v_desc || ' · فائض',
        'cashbox_id', v_cashbox_id
      );
      v_lines := v_lines || jsonb_build_object(
        'category_id', v_rev_cat,
        'debit', 0,
        'credit', v_diff,
        'description', v_desc || ' · فائض'
      );
    ELSE
      v_lines := v_lines || jsonb_build_object(
        'category_id', v_exp_cat,
        'debit', abs(v_diff),
        'credit', 0,
        'description', v_desc || ' · عجز'
      );
      v_lines := v_lines || jsonb_build_object(
        'category_id', v_cash_cat,
        'debit', 0,
        'credit', abs(v_diff),
        'description', v_desc || ' · عجز',
        'cashbox_id', v_cashbox_id
      );
    END IF;
  END LOOP;

  IF v_adjusted > 0 THEN
    v_journal_id := public.post_to_ledger(
      'CASHBOX_COUNT',
      v_run_id,
      v_count_date,
      'جرد خزائن — تسوية العدّ الفعلي',
      NULLIF(btrim(COALESCE(p_notes, '')), ''),
      auth.uid(),
      v_lines
    );

    UPDATE public.cashbox_inventory_runs
    SET journal_id = v_journal_id
    WHERE id = v_run_id;
  END IF;

  PERFORM public.write_audit_log(
    'INSERT',
    'cashbox_inventory',
    v_run_id,
    'جرد خزائن',
    CASE
      WHEN v_adjusted = 0 THEN 'جرد خزائن بدون فروقات'
      ELSE 'جرد خزائن: تسوية ' || v_adjusted::text || ' خزينة — صافي ' || v_net::text || ' د.ل'
    END,
    v_count_date,
    v_net,
    NULL,
    CASE WHEN v_adjusted = 0 THEN 'info' ELSE 'warning' END,
    jsonb_build_object('adjusted', v_adjusted, 'journal_id', v_journal_id)
  );

  RETURN jsonb_build_object(
    'ok', true,
    'run_id', v_run_id,
    'journal_id', v_journal_id,
    'adjusted', v_adjusted,
    'net', v_net
  );
END;
$function$;

-- ── 8. The monthly run stops at the lease end (item 10) ─────────────────────
-- 087 skipped leases that had not started; a lease past its end_date but still ACTIVE (nobody pressed "end lease") kept
-- getting rent and service charges, with revenue posted, every month. The run now skips a lease whose end date is
-- before the month. The tenant's other running leases are unaffected, and a month can still be charged by hand from
-- the rent-months dialog. (This reverses 087's deliberate choice — see the header.)
CREATE OR REPLACE FUNCTION public.generate_monthly_charges(p_month text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r RECORD;
  v_due date;
  v_rent_before int;
  v_rent_after int;
  v_rent int := 0;
  v_svc int := 0;
BEGIN
  IF NOT public.auth_role_may_write() THEN
    RAISE EXCEPTION 'صلاحية التعديل مطلوبة';
  END IF;

  IF p_month IS NULL OR p_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'صيغة شهر غير صالحة';
  END IF;

  v_due := (p_month || '-01')::date;

  FOR r IN
    SELECT lc.id AS contract_id, lc.tenant_id, lc.services_amount
    FROM public.lease_contracts lc
    WHERE lc.status = 'ACTIVE'
      -- 087: a lease that has not started by the end of the month is not billed (the run billed its service
      -- charge, and posted the revenue, months before the tenant moved in)
      AND lc.start_date <= (v_due + interval '1 month' - interval '1 day')::date
      -- 088: nor is a lease that ended before the month
      AND (lc.end_date IS NULL OR lc.end_date >= v_due)
  LOOP
    -- 087: counted per tenant, like the charge itself
    SELECT COUNT(*)::int INTO v_rent_before
    FROM public.tenant_charges tc
    JOIN public.lease_contracts lc2 ON lc2.id = tc.contract_id
    WHERE lc2.tenant_id = r.tenant_id
      AND tc.type = 'RENT'
      AND tc.due_date = v_due;

    PERFORM public.ensure_tenant_rent_charges(r.tenant_id, ARRAY[p_month]);

    -- 087: counted per tenant, like the charge itself
    SELECT COUNT(*)::int INTO v_rent_after
    FROM public.tenant_charges tc
    JOIN public.lease_contracts lc2 ON lc2.id = tc.contract_id
    WHERE lc2.tenant_id = r.tenant_id
      AND tc.type = 'RENT'
      AND tc.due_date = v_due;

    IF v_rent_before = 0 AND v_rent_after > 0 THEN
      v_rent := v_rent + 1;
    END IF;

    IF COALESCE(r.services_amount, 0) > 0 THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.tenant_charges tc
        WHERE tc.contract_id = r.contract_id
          AND tc.type = 'SERVICE'
          AND tc.due_date = v_due
      ) THEN
        INSERT INTO public.tenant_charges (
          contract_id, amount, due_date, type, description, status, total_paid
        ) VALUES (
          r.contract_id,
          r.services_amount,
          v_due,
          'SERVICE',
          'رسوم خدمات وصيانة شهر ' || p_month,
          'UNPAID',
          0
        );
        v_svc := v_svc + 1;
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'month', p_month,
    'rent_created', v_rent,
    'service_created', v_svc,
    'created', v_rent + v_svc
  );
END;
$function$;

-- ── 9. A month with money on it keeps its price (item 11) ───────────────────
-- sync_rent_charges_to_schedule froze a settled month only when the new price was HIGHER. Lowering the price of a PAID
-- month to 800 when 1,000 had been collected set amount 800 / total_paid 800: the 200 overpayment vanished from the
-- tenant's account (the links still held 1,000). A PARTIAL month lowered below what was paid became PAID at the lower
-- price the same way. Any month with money on it (PAID or PARTIAL, or a posted link) now keeps its price in both
-- directions and is counted in frozen_settled; the accountant re-prices it by hand (credit note) if that is intended.
CREATE OR REPLACE FUNCTION public.sync_rent_charges_to_schedule(p_tenant_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r record;
  v_new numeric;
  v_link_paid numeric;
  v_effective_paid numeric;
  v_stored_paid numeric;
  v_apply_amount numeric;
  v_new_status text;
  v_desc text;
  v_amount_changed int := 0;
  v_marked_paid int := 0;
  v_marked_partial int := 0;
  v_marked_unpaid int := 0;
  v_frozen int := 0;
  v_touched int := 0;
  v_had_posted_links boolean;
  v_was_settled boolean;
  v_has_bands boolean;
  v_in_band boolean;
BEGIN
  IF p_tenant_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'tenant required');
  END IF;

  IF NOT public.auth_role_may_write() THEN
    RAISE EXCEPTION 'صلاحية التعديل مطلوبة';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.tenant_rent_price_bands b
    WHERE b.tenant_id = p_tenant_id
  ) INTO v_has_bands;

  FOR r IN
    SELECT
      tc.id,
      tc.amount,
      tc.total_paid,
      tc.status,
      tc.due_date,
      to_char(tc.due_date, 'YYYY-MM') AS month_key
    FROM public.tenant_charges tc
    INNER JOIN public.lease_contracts lc ON lc.id = tc.contract_id
    WHERE lc.tenant_id = p_tenant_id
      AND tc.type = 'RENT'
  LOOP
    IF public.is_tenant_rent_month_exempt(p_tenant_id, r.month_key) THEN
      CONTINUE;
    END IF;

    -- نطاق المزامنة: داخل الجدول فقط؛ عند غياب الجدول → غير المدفوعة فقط
    SELECT EXISTS (
      SELECT 1 FROM public.tenant_rent_price_bands b
      WHERE b.tenant_id = p_tenant_id
        AND r.month_key >= b.from_month
        AND r.month_key <= b.to_month
    ) INTO v_in_band;

    -- 087: a month the schedule no longer covers goes back to the base rent while nothing has been paid on it
    -- (ensure_tenant_rent_charges does the same when the month is collected). Months with money on them stay frozen.
    IF v_has_bands AND NOT v_in_band AND NOT (r.status = 'UNPAID' AND COALESCE(r.total_paid, 0) = 0) THEN
      CONTINUE;
    END IF;

    IF NOT v_has_bands AND r.status = 'PAID' THEN
      CONTINUE;
    END IF;

    v_new := public.resolve_tenant_rent_amount(p_tenant_id, r.month_key);
    IF v_new IS NULL OR v_new <= 0 THEN
      CONTINUE;
    END IF;

    -- السداد الحقيقي من قيود مرحلة فقط
    SELECT COALESCE(SUM(trjl.amount), 0)
    INTO v_link_paid
    FROM public.tenant_rent_journal_links trjl
    INNER JOIN public.journal_entries je ON je.id = trjl.journal_entry_id
    WHERE trjl.charge_id = r.id
      AND je.status = 'POSTED';

    v_had_posted_links := v_link_paid > 0;
    IF v_had_posted_links THEN
      v_effective_paid := v_link_paid;
    ELSE
      v_effective_paid := GREATEST(COALESCE(r.total_paid, 0), 0);
    END IF;

    v_was_settled := (
      r.status = 'PAID'
      OR (
        COALESCE(r.amount, 0) > 0
        AND v_effective_paid >= COALESCE(r.amount, 0)
      )
    );

    -- رفع السعر بعد تسوية كاملة → جمّد المطالبة (لا تزييف نقد ولا إعادة فتح)
    -- 088: and in both directions for any month with money on it (a cut erased the overpayment)
    IF (v_was_settled OR v_effective_paid > 0 OR r.status IN ('PAID', 'PARTIAL'))
       AND v_new IS DISTINCT FROM COALESCE(r.amount, 0) THEN
      v_frozen := v_frozen + 1;
      CONTINUE;
    END IF;

    v_apply_amount := v_new;

    IF v_effective_paid >= v_apply_amount THEN
      v_new_status := 'PAID';
      -- لا نخترع مدفوعاً فوق التحصيل الفعلي
      v_stored_paid := LEAST(v_effective_paid, v_apply_amount);
      v_desc := 'إيجار شهر ' || r.month_key;
    ELSIF v_effective_paid > 0 THEN
      v_new_status := 'PARTIAL';
      v_stored_paid := v_effective_paid;
      v_desc := 'إيجار شهر ' || r.month_key
        || ' · جزئي ' || trim(to_char(v_effective_paid, '999999999990.999'))
        || '/' || trim(to_char(v_apply_amount, '999999999990.999'));
    ELSE
      v_new_status := 'UNPAID';
      v_stored_paid := 0;
      v_desc := 'إيجار شهر ' || r.month_key;
    END IF;

    IF r.amount IS DISTINCT FROM v_apply_amount
       OR r.status IS DISTINCT FROM v_new_status
       OR COALESCE(r.total_paid, 0) IS DISTINCT FROM v_stored_paid THEN

      PERFORM set_config('fluxen.skip_charge_posting', '1', true);

      UPDATE public.tenant_charges
      SET
        amount = v_apply_amount,
        total_paid = v_stored_paid,
        status = v_new_status,
        description = v_desc,
        updated_at = now()
      WHERE id = r.id;

      PERFORM set_config('fluxen.skip_charge_posting', '0', true);

      -- 087: the posting trigger is silenced above on purpose, so the receivable and the revenue are re-posted at the
      -- new price here. An accrual that sits in a closed period is left as posted (that difference is for an adjusting entry).
      IF r.amount IS DISTINCT FROM v_apply_amount THEN
        BEGIN
          PERFORM public.reverse_ledger_entry('CHARGE', r.id, NULL);
          PERFORM public.post_missing_charge_accrual(r.id);
        EXCEPTION WHEN SQLSTATE 'P0001' THEN
          NULL;
        END;
      END IF;

      v_touched := v_touched + 1;
      IF r.amount IS DISTINCT FROM v_apply_amount THEN
        v_amount_changed := v_amount_changed + 1;
      END IF;
      IF v_new_status = 'PAID' AND r.status IS DISTINCT FROM 'PAID' THEN
        v_marked_paid := v_marked_paid + 1;
      ELSIF v_new_status = 'PAID' AND r.status = 'PAID' AND r.amount IS DISTINCT FROM v_apply_amount THEN
        v_marked_paid := v_marked_paid + 1;
      ELSIF v_new_status = 'PARTIAL' AND r.status IS DISTINCT FROM 'PARTIAL' THEN
        v_marked_partial := v_marked_partial + 1;
      ELSIF v_new_status = 'UNPAID' AND r.status IS DISTINCT FROM 'UNPAID' THEN
        v_marked_unpaid := v_marked_unpaid + 1;
      END IF;
    END IF;

    -- أعد الحساب من الروابط المرحلة فقط بعد تحديث المبلغ
    IF v_had_posted_links
       AND to_regprocedure('public.recalc_tenant_charge_rent_paid(uuid)') IS NOT NULL THEN
      PERFORM public.recalc_tenant_charge_rent_paid(r.id);
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'touched', v_touched,
    'amount_changed', v_amount_changed,
    'marked_paid', v_marked_paid,
    'marked_partial', v_marked_partial,
    'marked_unpaid', v_marked_unpaid,
    'frozen_settled', v_frozen
  );
END;
$function$;

-- ── 10. Exempting a month that was paid (item 12) ────────────────────────────
-- set_tenant_rent_exempt_months deleted the PARTIAL charge of the month together with its payment links (the payment
-- stayed in the books, attached to nothing), and marked a PAID month exempt so its payment disappeared from every
-- summary. A month with money on it (total_paid, a payment link or an allocation) is now refused with an explanation;
-- release the payment first (rent-months dialog), then exempt the month.
CREATE OR REPLACE FUNCTION public.set_tenant_rent_exempt_months(p_tenant_id uuid, p_months text[], p_exempt boolean DEFAULT true, p_claim_start date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_month text;
  v_due date;
  v_claim_start date;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' AND NOT public.auth_role_may_write() THEN
    RAISE EXCEPTION 'غير مصرح: هذه العملية تتطلب صلاحية كتابة.' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'معرّف المستأجر مطلوب';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.contacts c
    WHERE c.id = p_tenant_id AND c.kind = 'TENANT'
  ) THEN
    RAISE EXCEPTION 'المستأجر غير موجود';
  END IF;

  v_claim_start := COALESCE(p_claim_start, public.tenant_rent_claim_start(p_tenant_id));

  IF p_claim_start IS NOT NULL THEN
    UPDATE public.contacts
    SET contract_start = p_claim_start
    WHERE id = p_tenant_id;

    UPDATE public.lease_contracts lc
    SET start_date = p_claim_start
    WHERE lc.tenant_id = p_tenant_id
      AND lc.status = 'ACTIVE'
      AND lc.start_date > p_claim_start;
  END IF;

  IF p_months IS NULL OR array_length(p_months, 1) IS NULL THEN
    RETURN jsonb_build_object(
      'ok', true,
      'claim_start', v_claim_start,
      'months', '[]'::jsonb
    );
  END IF;

  FOREACH v_month IN ARRAY p_months LOOP
    IF v_month IS NULL OR v_month !~ '^\d{4}-(0[1-9]|1[0-2])$' THEN
      CONTINUE;
    END IF;

    v_due := (v_month || '-01')::date;

    IF p_exempt THEN
      -- 088: never exempt a month that holds a payment
      IF EXISTS (
        SELECT 1
        FROM public.tenant_charges tc
        JOIN public.lease_contracts lc ON lc.id = tc.contract_id
        WHERE lc.tenant_id = p_tenant_id
          AND tc.type = 'RENT'
          AND tc.due_date = v_due
          AND (COALESCE(tc.total_paid, 0) > 0
               OR EXISTS (SELECT 1 FROM public.tenant_rent_journal_links l WHERE l.charge_id = tc.id)
               OR EXISTS (SELECT 1 FROM public.tenant_charge_allocations a WHERE a.charge_id = tc.id))
      ) THEN
        RAISE EXCEPTION 'لا يمكن إعفاء شهر % لأن عليه مبلغاً محصّلاً. ألغِ ربط الدفعة بهذا الشهر أولاً ثم أعفِه.', v_month
          USING ERRCODE = '23514';
      END IF;

      INSERT INTO public.tenant_rent_exempt_months (tenant_id, month_key, source, notes)
      VALUES (p_tenant_id, v_month, 'manual', 'بدون مطالبة من بروفايل المستأجر')
      ON CONFLICT (tenant_id, month_key) DO NOTHING;

      DELETE FROM public.tenant_rent_journal_links trjl
      USING public.tenant_charges tc
      INNER JOIN public.lease_contracts lc ON lc.id = tc.contract_id
      WHERE trjl.charge_id = tc.id
        AND lc.tenant_id = p_tenant_id
        AND tc.type = 'RENT'
        AND tc.due_date = v_due
        AND tc.status IN ('UNPAID', 'PARTIAL');

      DELETE FROM public.tenant_charges tc
      USING public.lease_contracts lc
      WHERE tc.contract_id = lc.id
        AND lc.tenant_id = p_tenant_id
        AND tc.type = 'RENT'
        AND tc.due_date = v_due
        AND tc.status IN ('UNPAID', 'PARTIAL');
    ELSE
      DELETE FROM public.tenant_rent_exempt_months em
      WHERE em.tenant_id = p_tenant_id
        AND em.month_key = v_month
        AND em.source = 'manual';
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'claim_start', COALESCE(p_claim_start, public.tenant_rent_claim_start(p_tenant_id)),
    'months', to_jsonb(p_months)
  );
END;
$function$;

-- ── 11. Deleting a lease does not delete its charges (item 13) ─────────────
-- tenant_charges.contract_id was ON DELETE CASCADE: deleting a lease row erased its charges, and with them the payment
-- links and allocations, while the payments and accruals stayed in the ledger. RESTRICT keeps the history: a lease with
-- charges is ended (status/end date), not deleted. SET NULL is not an option: contract_id is NOT NULL and it is the only
-- path from a charge to its tenant. The app deletes a lease only to undo a lease it has just created (no charges yet).
DO $m088$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT con.conname, pg_get_constraintdef(con.oid) AS def
    FROM pg_constraint con
    WHERE con.conrelid = 'public.tenant_charges'::regclass
      AND con.contype = 'f'
      AND con.confrelid = 'public.lease_contracts'::regclass
      AND con.confdeltype = 'c'
  LOOP
    INSERT INTO migration_backup.m088_state (kind, object, detail)
    VALUES ('fk', r.conname, jsonb_build_object('definition', r.def)) ON CONFLICT DO NOTHING;
    EXECUTE format('ALTER TABLE public.tenant_charges DROP CONSTRAINT %I', r.conname);
    EXECUTE format('ALTER TABLE public.tenant_charges ADD CONSTRAINT %I %s', r.conname,
                   replace(r.def, 'ON DELETE CASCADE', 'ON DELETE RESTRICT'));
  END LOOP;
END $m088$;

-- ── 12. A voucher is never posted to a guessed account (item 14) ───────────
-- 078 and 082 refuse to APPROVE a voucher without a category or a cashbox. But editing an already APPROVED voucher
-- re-posts it without passing that check (082 guards only the move into APPROVED), and the trusted backend skips the
-- guard: a NULL category was then posted to the first active expense account by sort order, and a NULL cashbox credited
-- cash without a box (the box balances drifted from the ledger). The posting trigger itself now refuses both.
CREATE OR REPLACE FUNCTION public.process_disbursement_voucher_posting()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_lines jsonb := '[]'::jsonb;
  v_cash_cat_id uuid;
  v_exp_cat_id uuid;
  v_desc text;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.status = 'APPROVED' THEN
    PERFORM public.reverse_ledger_entry('VOUCHER', OLD.id, OLD.created_by);
  END IF;

  IF TG_OP = 'DELETE' THEN
    PERFORM public.write_audit_log(
      'DELETE', 'disbursement_voucher', OLD.id,
      'إذن صرف #' || OLD.voucher_number,
      'حذف إذن صرف #' || OLD.voucher_number || ' — ' || OLD.total_amount::text || ' د.ل',
      OLD.voucher_date, OLD.total_amount, OLD.cashbox_id, 'danger',
      jsonb_build_object('deleted_record', row_to_json(OLD))
    );
    RETURN OLD;
  END IF;

  IF NEW.status <> 'APPROVED' THEN
    RETURN NEW;
  END IF;

  SELECT id INTO v_cash_cat_id FROM public.categories WHERE code = 'AST-CSH' LIMIT 1;
  -- 088: no fallback to "the first expense account"
  IF NEW.category_id IS NULL THEN
    RAISE EXCEPTION 'لا يُرحَّل إذن الصرف #% بلا بند مصروف — حدّد البند أولاً', NEW.voucher_number USING ERRCODE = '23514';
  END IF;
  IF NEW.cashbox_id IS NULL THEN
    RAISE EXCEPTION 'لا يُرحَّل إذن الصرف #% بلا خزينة — حدّد الخزينة أولاً', NEW.voucher_number USING ERRCODE = '23514';
  END IF;
  v_exp_cat_id := NEW.category_id;

  IF v_cash_cat_id IS NULL OR v_exp_cat_id IS NULL THEN
    RAISE EXCEPTION
      'تعذّر ترحيل إذن الصرف: حساب الخزينة (AST-CSH) أو بند المصروف غير معرّف';
  END IF;

  v_desc := 'إذن صرف #' || NEW.voucher_number || ' — ' || NEW.payee;

  v_lines := v_lines || jsonb_build_object(
    'category_id', v_exp_cat_id,
    'debit', NEW.total_amount,
    'credit', 0,
    'description', v_desc
  );

  v_lines := v_lines || jsonb_build_object(
    'category_id', v_cash_cat_id,
    'debit', 0,
    'credit', NEW.total_amount,
    'description', v_desc,
    'cashbox_id', NEW.cashbox_id
  );

  PERFORM public.post_to_ledger(
    'VOUCHER',
    NEW.id,
    NEW.voucher_date,
    v_desc,
    NEW.notes,
    NEW.created_by,
    v_lines
  );

  PERFORM public.write_audit_log(
    'INSERT', 'disbursement_voucher', NEW.id,
    'إذن #' || NEW.voucher_number,
    'اعتماد وترحيل إذن صرف #' || NEW.voucher_number || ' — ' || NEW.payee || ' — −' || NEW.total_amount::text || ' د.ل',
    NEW.voucher_date, -NEW.total_amount, NEW.cashbox_id, 'warning',
    jsonb_build_object('payee', NEW.payee, 'amount', NEW.total_amount, 'status', NEW.status)
  );

  RETURN NEW;
END;
$function$;

-- ── 13. Aging as of a date ignores later charges (item 15) ──────────────────
-- get_tenant_ar_aging(p_as_of) counted every open charge, those due after p_as_of included (in the "current" bucket):
-- the month-end report of October showed November's rent as owed. Charges due after the date are left out; the default
-- date is Libya's today.
CREATE OR REPLACE FUNCTION public.get_tenant_ar_aging(p_as_of date DEFAULT public.libya_today())
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  result jsonb;
BEGIN
  WITH unpaid AS (
    SELECT
      lc.tenant_id,
      tc.amount - tc.total_paid AS outstanding,
      tc.due_date
    FROM public.tenant_charges tc
    JOIN public.lease_contracts lc ON lc.id = tc.contract_id
    WHERE tc.status IN ('UNPAID', 'PARTIAL', 'OVERDUE')
      AND tc.amount > tc.total_paid
      AND tc.due_date <= p_as_of  -- 088
      AND NOT public.is_tenant_rent_month_exempt(
        lc.tenant_id,
        to_char(tc.due_date, 'YYYY-MM')
      )
  ),
  by_tenant AS (
    SELECT
      c.id AS tenant_id,
      c.name AS tenant_name,
      c.shop_number,
      c.phone,
      SUM(u.outstanding) AS total_outstanding,
      SUM(CASE WHEN u.due_date >= p_as_of THEN u.outstanding ELSE 0 END) AS bucket_current,
      SUM(CASE WHEN u.due_date < p_as_of AND u.due_date >= p_as_of - 30 THEN u.outstanding ELSE 0 END) AS bucket_30,
      SUM(CASE WHEN u.due_date < p_as_of - 30 AND u.due_date >= p_as_of - 60 THEN u.outstanding ELSE 0 END) AS bucket_60,
      SUM(CASE WHEN u.due_date < p_as_of - 60 THEN u.outstanding ELSE 0 END) AS bucket_90_plus
    FROM unpaid u
    JOIN public.contacts c ON c.id = u.tenant_id
    GROUP BY c.id, c.name, c.shop_number, c.phone
    HAVING SUM(u.outstanding) > 0
  )
  SELECT jsonb_build_object(
    'as_of', p_as_of,
    'rows', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'tenant_id', tenant_id,
        'tenant_name', tenant_name,
        'shop_number', shop_number,
        'phone', phone,
        'total_outstanding', total_outstanding,
        'bucket_current', bucket_current,
        'bucket_30', bucket_30,
        'bucket_60', bucket_60,
        'bucket_90_plus', bucket_90_plus
      ) ORDER BY total_outstanding DESC), '[]'::jsonb)
      FROM by_tenant
    ),
    'summary', jsonb_build_object(
      'total_outstanding', COALESCE((SELECT SUM(total_outstanding) FROM by_tenant), 0),
      'tenant_count', COALESCE((SELECT COUNT(*) FROM by_tenant), 0)
    )
  ) INTO result;

  RETURN result;
END;
$function$;

-- ── 13b. The dashboard's monthly chart counts what the reports count (item 18) ─
-- Same columns and grants. security_invoker is restated because CREATE OR REPLACE VIEW replaces the view's options
-- (without it the view would read transactions with its owner's rights, past RLS). The year starts on Tripoli's date.
DO $m088$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM migration_backup.m088_state WHERE kind = 'view' AND object = 'public.monthly_summary') THEN
    INSERT INTO migration_backup.m088_state (kind, object, detail)
    SELECT 'view', 'public.monthly_summary',
           jsonb_build_object('definition', pg_get_viewdef(c.oid), 'options', to_jsonb(c.reloptions))
    FROM pg_class c WHERE c.oid = 'public.monthly_summary'::regclass;
  END IF;
END $m088$;

CREATE OR REPLACE VIEW public.monthly_summary WITH (security_invoker = true) AS
SELECT
  DATE_TRUNC('month', tx_date) as month,
  TO_CHAR(DATE_TRUNC('month', tx_date), 'YYYY-MM') as month_label,
  COUNT(*) FILTER (WHERE kind = 'REVENUE') as revenue_count,
  COUNT(*) FILTER (WHERE kind = 'EXPENSE') as expense_count,
  COALESCE(SUM(amount) FILTER (WHERE kind = 'REVENUE'), 0) as revenue_total,
  COALESCE(SUM(amount) FILTER (WHERE kind = 'EXPENSE'), 0) as expense_total,
  COALESCE(SUM(amount) FILTER (WHERE kind = 'REVENUE'), 0) -
  COALESCE(SUM(amount) FILTER (WHERE kind = 'EXPENSE'), 0) as net_profit
FROM public.transactions
WHERE status IN ('POSTED', 'RECONCILED')
  AND tx_date >= DATE_TRUNC('year', public.libya_today())
GROUP BY DATE_TRUNC('month', tx_date)
ORDER BY month DESC;

-- ── 14. Database advisor findings that are safe to fix here ─────────────────
-- 14a. Seven leave helpers from 083 run without a fixed search_path (function_search_path_mutable). Pinned only when
--      unset; the previous setting is kept for the rollback.
DO $m088$
DECLARE
  s text;
BEGIN
  FOREACH s IN ARRAY ARRAY[
    'public.leave_today()',
    'public.leave_type_label(text)',
    'public.leave_days_label(numeric)',
    'public.leave_range_label(date,date)',
    'public.leave_working_days(date,date)',
    'public.leave_next_working_day(date)',
    'public.leave_days_in_year(date,date,integer)'
  ] LOOP
    IF to_regprocedure(s) IS NULL THEN CONTINUE; END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, unnest(coalesce(p.proconfig, ARRAY[]::text[])) c
               WHERE p.oid = to_regprocedure(s) AND c LIKE 'search_path=%') THEN
      CONTINUE;
    END IF;
    INSERT INTO migration_backup.m088_state (kind, object, detail)
    SELECT 'proconfig', s, to_jsonb(p.proconfig) FROM pg_proc p WHERE p.oid = to_regprocedure(s)
    ON CONFLICT DO NOTHING;
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', s);
  END LOOP;
END $m088$;

-- 14b. Foreign keys without an index (unindexed_foreign_keys): every single-column foreign key in public whose column
--      does not lead any index gets one, except the audit columns (*_by, *_by_user_id) that are never filtered on.
--      Each index this file creates is recorded so the rollback drops exactly those.
DO $m088$
DECLARE
  r record;
  v_name text;
BEGIN
  FOR r IN
    SELECT con.conrelid::regclass AS tbl, c.relname, a.attname
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
    WHERE con.contype = 'f'
      AND c.relnamespace = 'public'::regnamespace
      AND cardinality(con.conkey) = 1
      AND a.attname !~ '_by$' AND a.attname !~ '_by_user_id$'
      AND NOT EXISTS (
        SELECT 1 FROM pg_index i
        WHERE i.indrelid = con.conrelid AND i.indkey[0] = con.conkey[1])
    ORDER BY c.relname, a.attname
  LOOP
    v_name := left('idx_m088_' || r.relname || '_' || r.attname, 63);
    IF to_regclass('public.' || quote_ident(v_name)) IS NOT NULL THEN CONTINUE; END IF;
    EXECUTE format('CREATE INDEX %I ON %s (%I)', v_name, r.tbl, r.attname);
    INSERT INTO migration_backup.m088_state (kind, object, detail)
    VALUES ('index', v_name, jsonb_build_object('table', r.tbl::text, 'column', r.attname)) ON CONFLICT DO NOTHING;
  END LOOP;
END $m088$;

-- 14c. RLS policies that call auth.uid() per row (auth_rls_initplan) on the form drafts and profiles: the call is
--      wrapped in a sub-select, which Postgres evaluates once per statement. Same expression, same result.
DO $m088$
DECLARE
  r record;
  v_qual text;
  v_check text;
  v_sql text;
BEGIN
  FOR r IN
    SELECT p.tablename, p.policyname, p.cmd, p.permissive, p.roles::text[] AS roles, p.qual, p.with_check
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename IN ('transaction_form_drafts', 'journal_form_drafts', 'profiles')
      AND (p.qual ~ '(?<!SELECT )auth\.uid\(\)' OR p.with_check ~ '(?<!SELECT )auth\.uid\(\)')
  LOOP
    INSERT INTO migration_backup.m088_policies (table_name, policy_name, action, cmd, permissive, roles, qual, with_check)
    VALUES (r.tablename, r.policyname, 'altered', r.cmd, r.permissive, r.roles, r.qual, r.with_check)
    ON CONFLICT DO NOTHING;
    v_qual := regexp_replace(r.qual, '(?<!SELECT )auth\.uid\(\)', '( SELECT auth.uid() AS uid)', 'g');
    v_check := regexp_replace(r.with_check, '(?<!SELECT )auth\.uid\(\)', '( SELECT auth.uid() AS uid)', 'g');
    v_sql := format('ALTER POLICY %I ON public.%I', r.policyname, r.tablename);
    IF v_qual IS NOT NULL THEN v_sql := v_sql || ' USING (' || v_qual || ')'; END IF;
    IF v_check IS NOT NULL THEN v_sql := v_sql || ' WITH CHECK (' || v_check || ')'; END IF;
    EXECUTE v_sql;
  END LOOP;
END $m088$;

-- 14d. Duplicate permissive policies (multiple_permissive_policies). Permissive policies are OR-ed, so dropping one
--      can only narrow access; each is dropped only when the rbac_* policy that stays covers the same command:
--        auth_select_policy (prod-only, legacy)          next to rbac_select_<table>  (members only)
--        "journal_ref_seq authenticated read"            next to rbac_select_journal_reference_sequences (same rule)
--        "admin update any profile" (WITH CHECK true)    next to rbac_update_profiles, which already lets
--                                                        auth_can_manage_org() update any profile
DO $m088$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.tablename, p.policyname, p.cmd, p.permissive, p.roles::text[] AS roles, p.qual, p.with_check
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND (
        (p.policyname = 'auth_select_policy' AND p.cmd = 'SELECT' AND EXISTS (
           SELECT 1 FROM pg_policies k WHERE k.schemaname = 'public' AND k.tablename = p.tablename
             AND k.policyname = 'rbac_select_' || p.tablename AND k.cmd = 'SELECT'))
        OR (p.tablename = 'journal_reference_sequences' AND p.policyname = 'journal_ref_seq authenticated read' AND EXISTS (
           SELECT 1 FROM pg_policies k WHERE k.schemaname = 'public' AND k.tablename = p.tablename
             AND k.policyname = 'rbac_select_journal_reference_sequences'))
        OR (p.tablename = 'profiles' AND p.policyname = 'admin update any profile' AND EXISTS (
           SELECT 1 FROM pg_policies k WHERE k.schemaname = 'public' AND k.tablename = 'profiles'
             AND k.policyname = 'rbac_update_profiles' AND k.cmd = 'UPDATE'
             AND k.qual LIKE '%auth_can_manage_org()%' AND k.with_check LIKE '%auth_can_manage_org()%'))
      )
  LOOP
    INSERT INTO migration_backup.m088_policies (table_name, policy_name, action, cmd, permissive, roles, qual, with_check)
    VALUES (r.tablename, r.policyname, 'dropped', r.cmd, r.permissive, r.roles, r.qual, r.with_check)
    ON CONFLICT (table_name, policy_name) DO UPDATE SET action = 'dropped';
    EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
  END LOOP;
END $m088$;

-- ── 15. Checks: the file stops (and nothing is applied) if any of these fails ─
DO $m088$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.tenant_charges'::regclass AND contype = 'f'
             AND confrelid = 'public.lease_contracts'::regclass AND confdeltype = 'c') THEN
    RAISE EXCEPTION '088 check: tenant_charges → lease_contracts is still ON DELETE CASCADE';
  END IF;
  IF has_function_privilege('anon', 'public.libya_today()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.move_rent_links_to_journal(uuid,uuid,numeric)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.trim_transaction_allocations(uuid,numeric)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.year_close_lines(integer)', 'EXECUTE')
     OR has_table_privilege('authenticated', 'public.cash_transfer_reference_sequences', 'SELECT') THEN
    RAISE EXCEPTION '088 check: an internal helper is reachable from the API';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.libya_today()', 'EXECUTE') THEN
    RAISE EXCEPTION '088 check: authenticated cannot evaluate the libya_today() parameter default';
  END IF;
  IF (SELECT count(*) FROM migration_backup.m088_functions) < 17 THEN
    RAISE EXCEPTION '088 check: the rollback copy holds % of 17 function definitions', (SELECT count(*) FROM migration_backup.m088_functions);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.monthly_summary'::regclass
                 AND reloptions @> ARRAY['security_invoker=true']) THEN
    RAISE EXCEPTION '088 check: monthly_summary lost security_invoker';
  END IF;
  IF has_table_privilege('anon', 'public.monthly_summary', 'SELECT') THEN
    RAISE EXCEPTION '088 check: anon can read monthly_summary';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM migration_backup.m088_state WHERE kind = 'view' AND object = 'public.monthly_summary') THEN
    RAISE EXCEPTION '088 check: the rollback copy of monthly_summary is missing';
  END IF;
END $m088$;

NOTIFY pgrst, 'reload schema';
COMMIT;
