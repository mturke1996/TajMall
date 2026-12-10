-- ============================================================================
-- VERIFY for 088 — replays every defect 088 fixes and every 078–087 fix it relies on, on fixture rows, and RAISES if any
-- check fails. Pure SQL (no psql meta-commands). It WRITES fixtures (tenants, leases, charges, payments, a voucher,
-- cashboxes, transfers, journal entries in 2031–2033, a year close of 2033, a cash count, a new cash-count PIN), so run
-- it only inside a transaction that is rolled back:
--
--   BEGIN;
--   \i or paste this file
--   ROLLBACK;
--
-- Needs: 078–088 applied, one profile with role 'owner' (its id is used as the acting user through
-- request.jwt.claims, transaction-local), and the fiscal years 2031–2033 open (the replica and production have no
-- period there; assert_fiscal_period_open creates them). Results are in pg_temp.m088_verify; with
--   SELECT set_config('m088.verify_report_only', 'on', true);
-- before running, it reports without raising (scripts/test-088-ledger-integrity.mjs uses that to show each defect on
-- the database BEFORE 088).
--
-- kind: defect = fixed by 088 (fails before it); kept = must hold before and after 088 (fixed by 078–087 or unchanged).
-- ============================================================================

CREATE TEMP TABLE IF NOT EXISTS m088_verify (
  n serial,
  kind text NOT NULL,
  item text NOT NULL,
  check_name text NOT NULL,
  ok boolean NOT NULL,
  detail text
);
TRUNCATE pg_temp.m088_verify;

CREATE OR REPLACE FUNCTION pg_temp.m088_check(p_kind text, p_item text, p_name text, p_ok boolean, p_detail text DEFAULT NULL)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO pg_temp.m088_verify (kind, item, check_name, ok, detail)
  VALUES (p_kind, p_item, p_name, coalesce(p_ok, false), p_detail);
$$;

-- 'PAID:1000.000' for the tenant's rent charge of a month, or 'none'
CREATE OR REPLACE FUNCTION pg_temp.m088_month(p_tenant uuid, p_month text)
RETURNS text LANGUAGE sql AS $$
  SELECT coalesce((
    SELECT string_agg(tc.status || ':' || tc.total_paid::numeric(14,3)::text || '/' || tc.amount::numeric(14,3)::text, ',' ORDER BY tc.created_at)
    FROM public.tenant_charges tc JOIN public.lease_contracts lc ON lc.id = tc.contract_id
    WHERE lc.tenant_id = p_tenant AND tc.type = 'RENT' AND to_char(tc.due_date, 'YYYY-MM') = p_month), 'none');
$$;

CREATE OR REPLACE FUNCTION pg_temp.m088_tenant(p_name text, p_rent numeric, p_start date, p_end date, p_services numeric DEFAULT 0)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  v_tenant uuid;
  v_unit uuid;
  v_tag text := substr(md5(random()::text), 1, 8);
BEGIN
  INSERT INTO public.contacts (kind, name, monthly_rent, shop_number)
  VALUES ('TENANT', 'M088 ' || p_name || ' ' || v_tag, p_rent, 'M088-' || v_tag) RETURNING id INTO v_tenant;
  INSERT INTO public.mall_units (unit_number, floor, area_sqm) VALUES ('M088-' || v_tag, '1', 10) RETURNING id INTO v_unit;
  INSERT INTO public.lease_contracts (tenant_id, unit_id, start_date, end_date, monthly_rent, status, deposit_amount, services_amount)
  VALUES (v_tenant, v_unit, p_start, p_end, p_rent, 'ACTIVE', 0, p_services);
  RETURN v_tenant;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.m088_category(p_code text, p_type text)
RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO public.categories (code, name, name_ar, kind, type, sort_order, active)
  VALUES (p_code || '-' || substr(md5(random()::text), 1, 6), p_code, 'تحقق 088 ' || p_code,
          p_type::public.tx_kind, p_type::public.account_type, 9900, true)
  RETURNING id;
$$;

CREATE OR REPLACE FUNCTION pg_temp.m088_cashbox(p_currency text, p_opening numeric)
RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO public.cashboxes (code, name, name_ar, kind, currency, opening_balance, active)
  VALUES ('M088-' || substr(md5(random()::text), 1, 8), 'M088 ' || p_currency, 'خزينة تحقق 088 ' || p_currency,
          'CASH', p_currency, p_opening, true)
  RETURNING id;
$$;

DO $verify$
DECLARE
  v_owner uuid;
  v_rnt uuid;
  v_cash_cat uuid;
  v_re uuid;
  v_cash uuid;
  v_cash2 uuid;
  v_usd uuid;
  v_t uuid;
  v_t2 uuid;
  v_tx uuid;
  v_charge uuid;
  v_res jsonb;
  v_txt text;
  v_txt2 text;
  v_num numeric;
  v_num2 numeric;
  v_int int;
  v_ok boolean;
  v_err text;
  v_cat_a uuid;
  v_cat_b uuid;
  v_cat_c uuid;
  v_exp_a uuid;
  v_exp_b uuid;
  v_journal uuid;
  v_refs text[];
  v_failed text;
  v_total int;
BEGIN
  SELECT p.id INTO v_owner FROM public.profiles p WHERE p.role = 'owner' ORDER BY p.created_at LIMIT 1;
  IF v_owner IS NULL THEN
    RAISE EXCEPTION '088 VERIFY: no profile with role owner to act as';
  END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner, 'role', 'authenticated')::text, true);

  SELECT id INTO v_rnt FROM public.categories WHERE code = 'REV-RNT';
  SELECT id INTO v_cash_cat FROM public.categories WHERE code = 'AST-CSH';
  SELECT id INTO v_re FROM public.categories WHERE code = 'EQ-RE';
  v_cash := pg_temp.m088_cashbox('LYD', 100000);
  v_cash2 := pg_temp.m088_cashbox('LYD', 0);
  v_usd := pg_temp.m088_cashbox('USD', 0);

  -- ── item 1: an edited rent payment keeps its months ────────────────────────
  BEGIN
    v_t := pg_temp.m088_tenant('تعديل دفعة', 1000, '2031-01-01', '2031-12-31');
    v_res := public.record_rent_payment(v_t, 2000, '2031-02-05'::date, v_cash, NULL, ARRAY['2031-01', '2031-02'], 'CASH');
    v_tx := (v_res->>'transaction_id')::uuid;
    PERFORM public.set_ledger_event_reconciled('transaction', v_tx, true);
    v_txt := pg_temp.m088_month(v_t, '2031-01') || ' ' || pg_temp.m088_month(v_t, '2031-02');
    PERFORM pg_temp.m088_check('kept', '1', 'reconciling a rent payment keeps both months paid (078)',
      v_txt = 'PAID:1000.000/1000.000 PAID:1000.000/1000.000', v_txt);

    UPDATE public.transactions SET tx_date = '2031-02-06' WHERE id = v_tx;
    SELECT coalesce(sum(l.amount), 0) INTO v_num
    FROM public.tenant_rent_journal_links l
    JOIN public.journal_entries je ON je.id = l.journal_entry_id AND je.status = 'POSTED'
    WHERE je.source_type = 'TRANSACTION' AND je.source_id = v_tx;
    v_txt := pg_temp.m088_month(v_t, '2031-01') || ' ' || pg_temp.m088_month(v_t, '2031-02');
    PERFORM pg_temp.m088_check('defect', '1', 'changing the date of a rent payment keeps both months paid and moves the links to the new journal',
      v_txt = 'PAID:1000.000/1000.000 PAID:1000.000/1000.000' AND v_num = 2000, v_txt || ' links on the posted journal=' || v_num);

    UPDATE public.transactions SET amount = 1500 WHERE id = v_tx;
    SELECT coalesce(sum(l.amount), 0) INTO v_num
    FROM public.tenant_rent_journal_links l
    JOIN public.journal_entries je ON je.id = l.journal_entry_id AND je.status = 'POSTED'
    WHERE je.source_type = 'TRANSACTION' AND je.source_id = v_tx;
    v_txt := pg_temp.m088_month(v_t, '2031-01') || ' ' || pg_temp.m088_month(v_t, '2031-02');
    PERFORM pg_temp.m088_check('defect', '1', 'cutting a rent payment to 1,500 keeps January paid and leaves February part-paid (latest month released first)',
      v_txt = 'PAID:1000.000/1000.000 PARTIAL:500.000/1000.000' AND v_num = 1500, v_txt || ' links=' || v_num);

    UPDATE public.transactions SET status = 'RECONCILED' WHERE id = v_tx;
    v_txt := pg_temp.m088_month(v_t, '2031-01') || ' ' || pg_temp.m088_month(v_t, '2031-02');
    SELECT count(*) INTO v_int FROM public.journal_entries WHERE source_type = 'TRANSACTION' AND source_id = v_tx AND status = 'POSTED';
    PERFORM pg_temp.m088_check('defect', '1', 'marking the payment RECONCILED keeps its journal and its months',
      v_txt = 'PAID:1000.000/1000.000 PARTIAL:500.000/1000.000' AND v_int = 1, v_txt || ' posted journals=' || v_int);

    UPDATE public.transactions SET status = 'VOIDED' WHERE id = v_tx;
    v_txt := pg_temp.m088_month(v_t, '2031-01') || ' ' || pg_temp.m088_month(v_t, '2031-02');
    PERFORM pg_temp.m088_check('kept', '1', 'voiding the payment still releases its months',
      v_txt = 'UNPAID:0.000/1000.000 UNPAID:0.000/1000.000', v_txt);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '1', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 4: a partial allocation survives ──────────────────────────────────
  BEGIN
    v_t := pg_temp.m088_tenant('تخصيص جزئي', 1000, '2031-01-01', '2031-12-31');
    PERFORM public.ensure_tenant_rent_charges(v_t, ARRAY['2031-03']);
    SELECT tc.id INTO v_charge FROM public.tenant_charges tc JOIN public.lease_contracts lc ON lc.id = tc.contract_id
    WHERE lc.tenant_id = v_t AND tc.type = 'RENT' AND tc.due_date = '2031-03-01';
    INSERT INTO public.transactions (kind, status, method, amount, currency, tx_date, description, category_id, cashbox_id,
                                     contact_id, contact_type, auto_allocate_charges)
    VALUES ('REVENUE', 'POSTED', 'CASH', 400, 'LYD', '2031-03-05', 'M088 partial', v_rnt, v_cash, v_t, 'PAYER', false)
    RETURNING id INTO v_tx;
    PERFORM public.apply_charge_allocations(v_tx, jsonb_build_array(jsonb_build_object('charge_id', v_charge, 'amount', 400)));
    v_txt := pg_temp.m088_month(v_t, '2031-03');
    SELECT count(*) INTO v_int FROM public.journal_entries WHERE source_type = 'CHARGE' AND source_id = v_charge AND status = 'POSTED';
    PERFORM pg_temp.m088_check('defect', '4', 'a partial allocation of 400 leaves the charge PARTIAL 400 with its accrual intact',
      v_txt = 'PARTIAL:400.000/1000.000' AND v_int = 1, v_txt || ' posted accruals=' || v_int);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '4', 'scenario ran', false, SQLERRM);
  END;

  BEGIN
    v_t := pg_temp.m088_tenant('إلغاء دفعة مخصصة', 1000, '2031-01-01', '2031-12-31');
    PERFORM public.ensure_tenant_rent_charges(v_t, ARRAY['2031-04']);
    INSERT INTO public.transactions (kind, status, method, amount, currency, tx_date, description, category_id, cashbox_id, contact_id, contact_type)
    VALUES ('REVENUE', 'POSTED', 'CASH', 1000, 'LYD', '2031-04-05', 'M088 auto', v_rnt, v_cash, v_t, 'PAYER') RETURNING id INTO v_tx;
    v_txt := pg_temp.m088_month(v_t, '2031-04');
    UPDATE public.transactions SET amount = 600 WHERE id = v_tx;
    v_txt2 := pg_temp.m088_month(v_t, '2031-04');
    PERFORM pg_temp.m088_check('defect', '4', 'cutting an auto-allocated payment to 600 leaves the charge PARTIAL 600',
      v_txt = 'PAID:1000.000/1000.000' AND v_txt2 = 'PARTIAL:600.000/1000.000', v_txt || ' → ' || v_txt2);
    UPDATE public.transactions SET status = 'VOIDED' WHERE id = v_tx;
    v_txt2 := pg_temp.m088_month(v_t, '2031-04');
    PERFORM pg_temp.m088_check('defect', '4', 'voiding an auto-allocated payment releases the charge',
      v_txt2 = 'UNPAID:0.000/1000.000', v_txt2);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '4', 'void/cut scenario ran', false, SQLERRM);
  END;

  -- ── item 5 (085): deleting an auto-allocated payment ───────────────────────
  BEGIN
    v_t := pg_temp.m088_tenant('حذف دفعة مخصصة', 1000, '2031-01-01', '2031-12-31');
    PERFORM public.ensure_tenant_rent_charges(v_t, ARRAY['2031-05']);
    INSERT INTO public.transactions (kind, status, method, amount, currency, tx_date, description, category_id, cashbox_id, contact_id, contact_type)
    VALUES ('REVENUE', 'POSTED', 'CASH', 1000, 'LYD', '2031-05-05', 'M088 auto', v_rnt, v_cash, v_t, 'PAYER') RETURNING id INTO v_tx;
    DELETE FROM public.transactions WHERE id = v_tx;
    v_txt := pg_temp.m088_month(v_t, '2031-05');
    PERFORM pg_temp.m088_check('kept', '5', 'deleting an auto-allocated payment puts the charge back to UNPAID (085)',
      v_txt = 'UNPAID:0.000/1000.000', v_txt);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('kept', '5', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 3: the income statement of a closed year ──────────────────────────
  BEGIN
    v_cat_a := pg_temp.m088_category('M088-PL', 'REVENUE');
    PERFORM public.post_to_ledger('M088_VERIFY', gen_random_uuid(), '2032-03-01', 'M088 P&L', NULL, v_owner,
      jsonb_build_array(
        jsonb_build_object('category_id', v_cash_cat, 'debit', 500, 'credit', 0, 'cashbox_id', v_cash),
        jsonb_build_object('category_id', v_cat_a, 'debit', 0, 'credit', 500)));
    PERFORM public.post_to_ledger('YEAR_CLOSE', public.year_close_source_id(2032), '2032-12-31', 'M088 close 2032', NULL, v_owner,
      jsonb_build_array(
        jsonb_build_object('category_id', v_cat_a, 'debit', 500, 'credit', 0),
        jsonb_build_object('category_id', v_re, 'debit', 0, 'credit', 500)));
    v_res := public.get_profit_loss(2032, 'year', NULL, NULL);
    SELECT coalesce(sum((e->>'amount')::numeric), 0) INTO v_num
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_res->'revenue') = 'array' THEN v_res->'revenue' ELSE '[]'::jsonb END) e
    WHERE (e->>'category_id')::uuid = v_cat_a;
    PERFORM pg_temp.m088_check('defect', '3', 'a closed year''s income statement still shows its revenue (YEAR_CLOSE left out)',
      v_num = 500, 'revenue on the account=' || v_num);
    UPDATE public.categories SET active = false WHERE id = v_cat_a;
    v_res := public.get_profit_loss(2032, 'year', NULL, NULL);
    SELECT coalesce(sum((e->>'amount')::numeric), 0) INTO v_num
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_res->'revenue') = 'array' THEN v_res->'revenue' ELSE '[]'::jsonb END) e
    WHERE (e->>'category_id')::uuid = v_cat_a;
    PERFORM pg_temp.m088_check('defect', '3', 'an account deactivated later still shows its revenue for the year', v_num = 500, 'revenue=' || v_num);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '3', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 6: closing a year with an inactive account and contra balances ────
  BEGIN
    v_cat_a := pg_temp.m088_category('M088-YA', 'REVENUE');
    v_cat_b := pg_temp.m088_category('M088-YB', 'REVENUE');
    v_cat_c := pg_temp.m088_category('M088-YC', 'REVENUE');
    v_exp_a := pg_temp.m088_category('M088-YD', 'EXPENSE');
    v_exp_b := pg_temp.m088_category('M088-YE', 'EXPENSE');
    -- revenue A +1000, inactive revenue B +300, revenue C net debit 200 (refunds), expense D 400, expense E net credit 50
    PERFORM public.post_to_ledger('M088_VERIFY', gen_random_uuid(), '2033-05-01', 'M088 year', NULL, v_owner,
      jsonb_build_array(
        jsonb_build_object('category_id', v_cash_cat, 'debit', 1300, 'credit', 0, 'cashbox_id', v_cash),
        jsonb_build_object('category_id', v_cat_a, 'debit', 0, 'credit', 1000),
        jsonb_build_object('category_id', v_cat_b, 'debit', 0, 'credit', 300)));
    PERFORM public.post_to_ledger('M088_VERIFY', gen_random_uuid(), '2033-06-01', 'M088 refunds and costs', NULL, v_owner,
      jsonb_build_array(
        jsonb_build_object('category_id', v_cat_c, 'debit', 200, 'credit', 0),
        jsonb_build_object('category_id', v_exp_a, 'debit', 400, 'credit', 0),
        jsonb_build_object('category_id', v_exp_b, 'debit', 0, 'credit', 50),
        jsonb_build_object('category_id', v_cash_cat, 'debit', 0, 'credit', 550, 'cashbox_id', v_cash)));
    UPDATE public.categories SET active = false WHERE id = v_cat_b;

    v_res := public.preview_fiscal_year_close(2033);
    PERFORM pg_temp.m088_check('defect', '6', 'the preview lists the closing lines, the inactive account included',
      jsonb_array_length(coalesce(v_res->'lines', '[]'::jsonb)) >= 5 AND (v_res->>'inactive_accounts')::int >= 1,
      left(v_res::text, 300));
    v_num2 := (v_res->>'net_income')::numeric;

    v_err := NULL;
    BEGIN
      v_res := public.close_fiscal_year(2033, false);
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
    END;
    PERFORM pg_temp.m088_check('defect', '6', 'the year closes (inactive account, revenue in net debit, expense in net credit)',
      v_err IS NULL, coalesce(v_err, 'closed'));
    IF v_err IS NOT NULL THEN
      PERFORM pg_temp.m088_check('defect', '6', 'after the close every fixture account is at zero and the net equals the preview',
        false, 'the year did not close');
    ELSE
      SELECT coalesce(sum(jl.credit - jl.debit), 0) INTO v_num
      FROM public.journal_lines jl JOIN public.journal_entries je ON je.id = jl.journal_id AND je.status = 'POSTED'
      WHERE jl.category_id IN (v_cat_a, v_cat_b, v_cat_c, v_exp_a, v_exp_b)
        AND je.entry_date BETWEEN '2033-01-01' AND '2033-12-31';
      SELECT coalesce(sum(jl.credit - jl.debit), 0) INTO v_int
      FROM public.journal_lines jl WHERE jl.journal_id = (v_res->>'journal_id')::uuid AND jl.category_id = v_re;
      PERFORM pg_temp.m088_check('defect', '6', 'after the close every fixture account is at zero and the net equals the preview',
        v_num = 0 AND (v_res->>'net_income')::numeric = v_num2,
        'residual=' || v_num || ' net=' || (v_res->>'net_income') || ' preview=' || v_num2 || ' RE credit=' || v_int);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '6', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 8: transfers and locks ─────────────────────────────────────────────
  BEGIN
    v_err := NULL;
    BEGIN
      PERFORM public.record_cashbox_transfer(v_cash, v_usd, 10, '2031-03-01'::date, 'M088 fx', NULL);
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
    END;
    PERFORM pg_temp.m088_check('defect', '8', 'a transfer between an LYD and a USD box is refused', v_err IS NOT NULL, coalesce(v_err, 'accepted'));

    v_refs := ARRAY[]::text[];
    v_res := public.record_cashbox_transfer(v_cash, v_cash2, 10, '2031-03-02'::date, 'M088 t1', NULL);
    v_tx := (v_res->>'id')::uuid;
    v_refs := v_refs || (v_res->>'reference');
    v_res := public.record_cashbox_transfer(v_cash, v_cash2, 10, '2031-03-03'::date, 'M088 t2', NULL);
    v_refs := v_refs || (v_res->>'reference');
    DELETE FROM public.cash_transfers WHERE id = v_tx;
    v_err := NULL;
    BEGIN
      v_res := public.record_cashbox_transfer(v_cash, v_cash2, 10, '2031-03-04'::date, 'M088 t3', NULL);
      v_refs := v_refs || (v_res->>'reference');
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
    END;
    SELECT count(*) INTO v_int FROM public.cash_transfers WHERE reference = ANY (v_refs[2:3]);
    PERFORM pg_temp.m088_check('defect', '8', 'a transfer after a deleted one gets a new TR- number (no duplicate)',
      v_err IS NULL AND cardinality(v_refs) = 3 AND v_refs[3] <> v_refs[2] AND v_int = 2,
      coalesce(v_err, array_to_string(v_refs, ' ')));
    PERFORM pg_temp.m088_check('defect', '8', 'cash_transfers.reference is UNIQUE',
      EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.cash_transfers'::regclass AND contype = 'u'
              AND pg_get_constraintdef(oid) = 'UNIQUE (reference)'));
    PERFORM pg_temp.m088_check('defect', '8', 'record_rent_payment locks the tenant and the month charges before checking',
      (SELECT prosrc FROM pg_proc WHERE oid = 'public.record_rent_payment(uuid,numeric,date,uuid,text,text[],text)'::regprocedure)
        ~ 'FOR NO KEY UPDATE' AND
      (SELECT prosrc FROM pg_proc WHERE oid = 'public.record_rent_payment(uuid,numeric,date,uuid,text,text[],text)'::regprocedure)
        ~ 'FOR UPDATE OF tc');
    PERFORM pg_temp.m088_check('defect', '8', 'set_tenant_rent_month_status locks the charge it settles',
      (SELECT prosrc FROM pg_proc WHERE oid = 'public.set_tenant_rent_month_status(uuid,text[],boolean,uuid,numeric)'::regprocedure)
        ~ 'FOR UPDATE OF tc');
    PERFORM pg_temp.m088_check('defect', '8', 'record_cashbox_transfer locks the source box before reading its balance',
      (SELECT prosrc FROM pg_proc WHERE oid = 'public.record_cashbox_transfer(uuid,uuid,numeric,date,text,text)'::regprocedure)
        ~ 'FOR NO KEY UPDATE');
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '8', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 9: a cash count dated in the past ──────────────────────────────────
  BEGIN
    v_t := pg_temp.m088_cashbox('LYD', 0);
    v_cat_a := pg_temp.m088_category('M088-CNT', 'REVENUE');
    INSERT INTO public.transactions (kind, status, method, amount, currency, tx_date, description, category_id, cashbox_id)
    VALUES ('REVENUE', 'POSTED', 'CASH', 300, 'LYD', '2031-01-10', 'M088 count 1', v_cat_a, v_t),
           ('REVENUE', 'POSTED', 'CASH', 200, 'LYD', '2031-02-10', 'M088 count 2', v_cat_a, v_t);
    PERFORM public.set_cashbox_inventory_pin('739146', NULL);
    v_res := public.apply_cashbox_inventory('739146', jsonb_build_array(jsonb_build_object('cashbox_id', v_t, 'counted', 300)),
                                            'M088 count', '2031-01-31'::date);
    SELECT l.book_balance INTO v_num FROM public.cashbox_inventory_lines l WHERE l.run_id = (v_res->>'run_id')::uuid;
    PERFORM pg_temp.m088_check('defect', '9', 'a count dated 31 January compares with the January book balance (300), not today''s (500)',
      v_num = 300 AND (v_res->>'adjusted')::int = 0, 'book=' || v_num || ' adjusted=' || (v_res->>'adjusted'));
    v_err := NULL;
    BEGIN
      PERFORM public.apply_cashbox_inventory('739146', jsonb_build_array(
        jsonb_build_object('cashbox_id', v_t, 'counted', 300), jsonb_build_object('cashbox_id', v_t, 'counted', 300)),
        'M088 dup', '2031-01-31'::date);
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
    END;
    PERFORM pg_temp.m088_check('defect', '9', 'the same cashbox twice in one count is refused', v_err IS NOT NULL, coalesce(v_err, 'accepted'));
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '9', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 10 (kept, the owner's rule): an ACTIVE lease is billed until it is ended, even past its end date ──
  BEGIN
    v_t := pg_temp.m088_tenant('عقد منتهٍ', 1000, '2031-01-01', '2031-02-28', 50);
    v_t2 := pg_temp.m088_tenant('عقد سارٍ', 1000, '2031-01-01', '2031-12-31', 50);
    PERFORM public.generate_monthly_charges('2031-04');
    SELECT count(*) INTO v_int FROM public.tenant_charges tc JOIN public.lease_contracts lc ON lc.id = tc.contract_id
    WHERE lc.tenant_id = v_t AND tc.due_date = '2031-04-01';
    PERFORM pg_temp.m088_check('kept', '10', 'an ACTIVE lease that ended in February is still billed rent and services for April', v_int = 2, 'charges=' || v_int);
    SELECT count(*) INTO v_int FROM public.tenant_charges tc JOIN public.lease_contracts lc ON lc.id = tc.contract_id
    WHERE lc.tenant_id = v_t2 AND tc.due_date = '2031-04-01';
    PERFORM pg_temp.m088_check('kept', '10', 'a running lease is still billed rent and services', v_int = 2, 'charges=' || v_int);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '10', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 11: lowering the price of a paid month ─────────────────────────────
  BEGIN
    v_t := pg_temp.m088_tenant('خفض سعر', 1000, '2031-01-01', '2031-12-31');
    PERFORM public.record_rent_payment(v_t, 1000, '2031-05-05'::date, v_cash, NULL, ARRAY['2031-05'], 'CASH');
    PERFORM public.record_rent_payment(v_t, 500, '2031-06-05'::date, v_cash, NULL, ARRAY['2031-06'], 'CASH');
    PERFORM public.ensure_tenant_rent_charges(v_t, ARRAY['2031-07']);
    PERFORM public.set_tenant_rent_price_bands(v_t, jsonb_build_array(jsonb_build_object('from_month', '2031-05', 'to_month', '2031-12', 'amount', 400)));
    v_txt := pg_temp.m088_month(v_t, '2031-05') || ' ' || pg_temp.m088_month(v_t, '2031-06');
    PERFORM pg_temp.m088_check('defect', '11', 'a paid month and a part-paid month keep their price when the schedule is lowered',
      v_txt = 'PAID:1000.000/1000.000 PARTIAL:500.000/1000.000', v_txt);
    v_txt := pg_temp.m088_month(v_t, '2031-07');
    PERFORM pg_temp.m088_check('kept', '11', 'an unpaid month follows the lowered schedule', v_txt = 'UNPAID:0.000/400.000', v_txt);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '11', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 12: exempting a month that holds a payment ─────────────────────────
  BEGIN
    v_t := pg_temp.m088_tenant('إعفاء شهر مدفوع', 1000, '2031-01-01', '2031-12-31');
    PERFORM public.record_rent_payment(v_t, 300, '2031-08-05'::date, v_cash, NULL, ARRAY['2031-08'], 'CASH');
    v_err := NULL;
    BEGIN
      PERFORM public.set_tenant_rent_exempt_months(v_t, ARRAY['2031-08'], true, NULL);
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
    END;
    v_txt := pg_temp.m088_month(v_t, '2031-08');
    PERFORM pg_temp.m088_check('defect', '12', 'exempting a part-paid month is refused and the payment stays on it',
      v_err IS NOT NULL AND v_txt = 'PARTIAL:300.000/1000.000', coalesce(v_err, 'accepted') || ' / ' || v_txt);
    PERFORM public.ensure_tenant_rent_charges(v_t, ARRAY['2031-09']);
    PERFORM public.set_tenant_rent_exempt_months(v_t, ARRAY['2031-09'], true, NULL);
    v_txt := pg_temp.m088_month(v_t, '2031-09');
    PERFORM pg_temp.m088_check('kept', '12', 'an unpaid month can still be exempted (its charge is removed)',
      v_txt = 'none' AND public.is_tenant_rent_month_exempt(v_t, '2031-09'), v_txt);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '12', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 13: deleting a lease does not delete its charges ───────────────────
  PERFORM pg_temp.m088_check('defect', '13', 'tenant_charges → lease_contracts is ON DELETE RESTRICT',
    EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.tenant_charges'::regclass AND contype = 'f'
            AND confrelid = 'public.lease_contracts'::regclass AND confdeltype = 'r')
    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.tenant_charges'::regclass AND contype = 'f'
            AND confrelid = 'public.lease_contracts'::regclass AND confdeltype = 'c'));

  -- ── item 14: an approved voucher edited to a NULL category ──────────────────
  BEGIN
    v_exp_a := pg_temp.m088_category('M088-VCH', 'EXPENSE');
    INSERT INTO public.disbursement_vouchers (voucher_number, voucher_date, payee, total_amount, cashbox_id, category_id, status, created_by)
    VALUES ('M088-' || substr(md5(random()::text), 1, 8), '2031-03-10', 'مورد تحقق', 75, v_cash, v_exp_a, 'DRAFT', v_owner)
    RETURNING id INTO v_tx;
    UPDATE public.disbursement_vouchers SET status = 'APPROVED' WHERE id = v_tx;
    v_err := NULL;
    BEGIN
      UPDATE public.disbursement_vouchers SET category_id = NULL, notes = 'M088' WHERE id = v_tx;
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
    END;
    SELECT string_agg(DISTINCT jl.category_id::text, ',') INTO v_txt
    FROM public.journal_entries je JOIN public.journal_lines jl ON jl.journal_id = je.id AND jl.debit > 0
    WHERE je.source_type = 'VOUCHER' AND je.source_id = v_tx AND je.status = 'POSTED';
    PERFORM pg_temp.m088_check('defect', '14', 'removing the category of an approved voucher is refused (no posting to a guessed account)',
      v_err IS NOT NULL AND v_txt = v_exp_a::text, coalesce(v_err, 'accepted, debit on ' || coalesce(v_txt, '-')));
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '14', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 15: aging as of a date ─────────────────────────────────────────────
  BEGIN
    v_t := pg_temp.m088_tenant('أعمار الذمم', 1000, '2031-01-01', '2031-12-31');
    PERFORM public.ensure_tenant_rent_charges(v_t, ARRAY['2031-01', '2031-03']);
    v_res := public.get_tenant_ar_aging('2031-02-15'::date);
    SELECT coalesce(sum((e->>'total_outstanding')::numeric), 0) INTO v_num
    FROM jsonb_array_elements(v_res->'rows') e WHERE (e->>'tenant_id')::uuid = v_t;
    PERFORM pg_temp.m088_check('defect', '15', 'aging as of 15 February does not count the March charge', v_num = 1000, 'outstanding=' || v_num);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.m088_check('defect', '15', 'scenario ran', false, SQLERRM);
  END;

  -- ── item 17: Libya's day ────────────────────────────────────────────────────
  v_ok := false;
  IF to_regprocedure('public.libya_today()') IS NOT NULL THEN
    EXECUTE 'SELECT public.libya_today() = (now() AT TIME ZONE ''Africa/Tripoli'')::date' INTO v_ok;
  END IF;
  PERFORM pg_temp.m088_check('defect', '17', 'libya_today() is the date in Africa/Tripoli', v_ok,
    CASE WHEN to_regprocedure('public.libya_today()') IS NULL THEN 'libya_today() does not exist' END);
  SELECT coalesce(bool_and(pg_get_function_arguments(oid) LIKE '%libya_today()%'), false) INTO v_ok FROM pg_proc
  WHERE oid IN ('public.record_rent_payment(uuid,numeric,date,uuid,text,text[],text)'::regprocedure,
                'public.record_cashbox_transfer(uuid,uuid,numeric,date,text,text)'::regprocedure,
                'public.apply_cashbox_inventory(text,jsonb,text,date)'::regprocedure,
                'public.get_tenant_ar_aging(date)'::regprocedure);
  PERFORM pg_temp.m088_check('defect', '17', 'the payment, transfer, count and aging dates default to libya_today()', v_ok);

  -- ── already fixed by 078–087 (must stay so) ────────────────────────────────
  PERFORM pg_temp.m088_check('kept', '2', 'get_balance_sheet reads POSTED lines up to the date only (078)',
    (SELECT prosrc FROM pg_proc WHERE oid = 'public.get_balance_sheet(date)'::regprocedure) ~ 'je\.status = ''POSTED'' AND je\.entry_date <= p_as_of'
    AND (SELECT prosrc FROM pg_proc WHERE oid = 'public.get_balance_sheet(date)'::regprocedure) !~* 'GREATEST\(');
  PERFORM pg_temp.m088_check('kept', '7', 'post_to_ledger and reverse_ledger_entry are not executable by anon/authenticated (078)',
    NOT has_function_privilege('authenticated', 'public.post_to_ledger(text,uuid,date,text,text,uuid,jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.post_to_ledger(text,uuid,date,text,text,uuid,jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.reverse_ledger_entry(text,uuid,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.reverse_ledger_entry(text,uuid,uuid)', 'EXECUTE'));
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_txt FROM pg_proc p
  WHERE p.oid IN (SELECT to_regprocedure(s) FROM unnest(ARRAY['public.apply_charge_allocations(uuid,jsonb)',
      'public.sync_overdue_charge_notifications()', 'public.get_trial_balance(integer)', 'public.get_tenant_rent_status(uuid,date)']) s)
    AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c WHERE c LIKE 'search_path=%');
  PERFORM pg_temp.m088_check('kept', '7', 'apply_charge_allocations, sync_overdue_charge_notifications, get_trial_balance, get_tenant_rent_status pin search_path (078/085)',
    v_txt IS NULL, v_txt);
  PERFORM pg_temp.m088_check('kept', '7', 'apply_charge_allocations checks the role (078/085)',
    (SELECT prosrc FROM pg_proc WHERE oid = 'public.apply_charge_allocations(uuid,jsonb)'::regprocedure) ~ 'auth_role_may_write');
  PERFORM pg_temp.m088_check('kept', '16', 'no "auth full access" policy on journal_entries/journal_lines (078)',
    NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND policyname LIKE 'auth full access%'));
  SELECT string_agg(c.relname, ', ') INTO v_txt FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'v' AND c.relname <> 'payroll_run_lines_status'
    AND NOT coalesce(c.reloptions, ARRAY[]::text[]) @> ARRAY['security_invoker=true'];
  PERFORM pg_temp.m088_check('kept', '16', 'every view but payroll_run_lines_status is security_invoker (086)', v_txt IS NULL, v_txt);
  SELECT string_agg(c.relname, ', ') INTO v_txt FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'r') AND has_table_privilege('anon', c.oid, 'SELECT');
  PERFORM pg_temp.m088_check('kept', '16', 'anon reads no table or view (078)', v_txt IS NULL, v_txt);
  PERFORM pg_temp.m088_check('kept', '16', 'handle_new_user gives a new account the viewer role (085)',
    (SELECT prosrc FROM pg_proc WHERE oid = 'public.handle_new_user()'::regprocedure) ~ '''viewer''');
  PERFORM pg_temp.m088_check('kept', '16', 'profiles carry the role-escalation guard (082)',
    EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.profiles'::regclass AND NOT t.tgisinternal
            AND t.tgfoid = 'public.prevent_role_self_escalation()'::regprocedure));
  PERFORM pg_temp.m088_check('kept', '16', 'vouchers are approved/rejected only by owner/admin/accountant (082)',
    EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.disbursement_vouchers'::regclass AND NOT t.tgisinternal
            AND t.tgfoid = 'public.guard_disbursement_voucher_approval()'::regprocedure));
  PERFORM pg_temp.m088_check('kept', '16', 'authenticated may update app_notifications.is_read only (086)',
    NOT has_table_privilege('authenticated', 'public.app_notifications', 'UPDATE')
    AND has_column_privilege('authenticated', 'public.app_notifications', 'is_read', 'UPDATE')
    AND NOT has_column_privilege('authenticated', 'public.app_notifications', 'href', 'UPDATE'));
  SELECT string_agg(tablename || '.' || policyname, ', ') INTO v_txt FROM pg_policies
  WHERE schemaname = 'public' AND tablename IN ('correspondence_letters', 'receipt_vouchers', 'receipt_voucher_lines')
    AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL') AND (coalesce(qual, '') = 'true' OR coalesce(with_check, '') = 'true');
  PERFORM pg_temp.m088_check('kept', '16', 'correspondence and receipt writes are role-based, not USING (true) (078)', v_txt IS NULL, v_txt);
  PERFORM pg_temp.m088_check('kept', '16', 'refresh_contacts_api_grants is not executable by authenticated (078)',
    to_regprocedure('public.refresh_contacts_api_grants()') IS NULL
    OR NOT has_function_privilege('authenticated', 'public.refresh_contacts_api_grants()', 'EXECUTE'));

  -- ── advisor findings ────────────────────────────────────────────────────────
  SELECT string_agg(p.proname, ', ') INTO v_txt FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('leave_today', 'leave_type_label', 'leave_days_label', 'leave_range_label', 'leave_working_days',
                      'leave_next_working_day', 'leave_days_in_year')
    AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c WHERE c LIKE 'search_path=%');
  PERFORM pg_temp.m088_check('defect', 'advisor', 'the leave helpers pin search_path', v_txt IS NULL, v_txt);
  SELECT string_agg(con.conrelid::regclass::text || '(' || a.attname || ')', ', ') INTO v_txt
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
  WHERE con.contype = 'f' AND c.relnamespace = 'public'::regnamespace AND cardinality(con.conkey) = 1
    AND a.attname !~ '_by$' AND a.attname !~ '_by_user_id$'
    AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = con.conrelid AND i.indkey[0] = con.conkey[1]);
  PERFORM pg_temp.m088_check('defect', 'advisor', 'every foreign key (except *_by audit columns) has an index', v_txt IS NULL, left(v_txt, 300));
  SELECT string_agg(tablename || '.' || policyname, ', ') INTO v_txt FROM pg_policies
  WHERE schemaname = 'public' AND tablename IN ('transaction_form_drafts', 'journal_form_drafts', 'profiles')
    AND (qual ~ '(?<!SELECT )auth\.uid\(\)' OR with_check ~ '(?<!SELECT )auth\.uid\(\)');
  PERFORM pg_temp.m088_check('defect', 'advisor', 'draft and profile policies evaluate auth.uid() once per statement', v_txt IS NULL, v_txt);
  SELECT string_agg(p.tablename || '.' || p.policyname, ', ') INTO v_txt FROM pg_policies p
  WHERE p.schemaname = 'public'
    AND ((p.policyname = 'auth_select_policy' AND EXISTS (SELECT 1 FROM pg_policies k WHERE k.schemaname = 'public'
            AND k.tablename = p.tablename AND k.policyname = 'rbac_select_' || p.tablename))
         OR p.policyname IN ('journal_ref_seq authenticated read', 'admin update any profile'));
  PERFORM pg_temp.m088_check('defect', 'advisor', 'no duplicate permissive policy next to its rbac_* twin', v_txt IS NULL, v_txt);

  -- ── result ──────────────────────────────────────────────────────────────────
  SELECT count(*), string_agg('[' || item || '] ' || check_name || coalesce(' (' || detail || ')', ''), E'\n' ORDER BY n) FILTER (WHERE NOT ok)
  INTO v_total, v_failed FROM pg_temp.m088_verify;
  IF v_failed IS NOT NULL AND current_setting('m088.verify_report_only', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION E'088 VERIFY FAILED (% checks):\n%', v_total, v_failed;
  END IF;
  RAISE NOTICE '088 VERIFY: % checks, % failed', v_total, (SELECT count(*) FROM pg_temp.m088_verify WHERE NOT ok);
END
$verify$;
