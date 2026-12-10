-- ============================================================================
-- ROLLBACK for 088 — puts back exactly what 088 changed, from the copy 088 saved before its first apply:
--   * the 17 replaced functions: their saved definitions are re-executed verbatim (migration_backup.m088_functions);
--   * the search_path setting of the leave helpers it pinned;
--   * tenant_charges → lease_contracts back to ON DELETE CASCADE;
--   * the policies it altered (original expressions) or dropped (re-created as they were);
--   * drops what it created: the idx_m088_* indexes, UNIQUE (cash_transfers.reference), the transfer counter table,
--     libya_today(), move_rent_links_to_journal(), trim_transaction_allocations(), year_close_lines().
-- No business row is touched: links moved, allocations kept and charges frozen by 088 stay as they are. Transfer
-- references keep the numbers they were given; the restored COUNT(*)+1 numbering may repeat one of them later.
-- Finally the migration_backup.m088_* tables are dropped, so a later re-apply saves a fresh copy.
-- ============================================================================
BEGIN;

DO $m088rb$
BEGIN
  IF to_regclass('migration_backup.m088_functions') IS NULL THEN
    RAISE EXCEPTION '088 is not applied (migration_backup.m088_functions does not exist): nothing to roll back';
  END IF;
END $m088rb$;

-- 1. Functions, from the saved copy (this also restores the CURRENT_DATE defaults, which frees libya_today()).
DO $m088rb$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT signature, definition FROM migration_backup.m088_functions ORDER BY signature LOOP
    EXECUTE r.definition;
  END LOOP;
END $m088rb$;

-- 1b. Views, before libya_today() goes (monthly_summary reads it after 088).
DO $m088rb$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT object, detail FROM migration_backup.m088_state WHERE kind = 'view' LOOP
    EXECUTE format('CREATE OR REPLACE VIEW %s%s AS %s', r.object,
      CASE WHEN jsonb_typeof(r.detail->'options') = 'array' AND jsonb_array_length(r.detail->'options') > 0
           THEN ' WITH (' || (SELECT string_agg(o, ', ') FROM jsonb_array_elements_text(r.detail->'options') o) || ')'
           ELSE '' END,
      r.detail->>'definition');
  END LOOP;
END $m088rb$;

DROP FUNCTION IF EXISTS public.move_rent_links_to_journal(uuid, uuid, numeric);
DROP FUNCTION IF EXISTS public.trim_transaction_allocations(uuid, numeric);
DROP FUNCTION IF EXISTS public.year_close_lines(integer);
DROP FUNCTION IF EXISTS public.libya_today();

-- 2. Function settings, constraints, indexes and the counter table.
DO $m088rb$
DECLARE
  r record;
  c text;
BEGIN
  FOR r IN SELECT object, detail FROM migration_backup.m088_state WHERE kind = 'proconfig' LOOP
    IF to_regprocedure(r.object) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('ALTER FUNCTION %s RESET ALL', r.object);
    IF r.detail IS NOT NULL AND jsonb_typeof(r.detail) = 'array' THEN
      FOR c IN SELECT jsonb_array_elements_text(r.detail) LOOP
        EXECUTE format('ALTER FUNCTION %s SET %s TO %s', r.object, split_part(c, '=', 1),
                       quote_literal(substr(c, strpos(c, '=') + 1)));
      END LOOP;
    END IF;
  END LOOP;

  FOR r IN SELECT object, detail FROM migration_backup.m088_state WHERE kind = 'fk' LOOP
    EXECUTE format('ALTER TABLE public.tenant_charges DROP CONSTRAINT IF EXISTS %I', r.object);
    EXECUTE format('ALTER TABLE public.tenant_charges ADD CONSTRAINT %I %s', r.object, r.detail->>'definition');
  END LOOP;

  FOR r IN SELECT object FROM migration_backup.m088_state WHERE kind = 'unique' LOOP
    EXECUTE format('ALTER TABLE public.cash_transfers DROP CONSTRAINT IF EXISTS %I', r.object);
  END LOOP;

  FOR r IN SELECT object FROM migration_backup.m088_state WHERE kind = 'index' LOOP
    EXECUTE format('DROP INDEX IF EXISTS public.%I', r.object);
  END LOOP;

  FOR r IN SELECT object FROM migration_backup.m088_state WHERE kind = 'table' LOOP
    EXECUTE format('DROP TABLE IF EXISTS %s', r.object);
  END LOOP;
END $m088rb$;

-- 3. Policies: altered ones get their original expressions back, dropped ones are re-created as they were.
DO $m088rb$
DECLARE
  r record;
  v_sql text;
BEGIN
  FOR r IN SELECT * FROM migration_backup.m088_policies ORDER BY table_name, policy_name LOOP
    IF r.action = 'altered' THEN
      IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = r.table_name
                     AND policyname = r.policy_name) THEN
        CONTINUE;
      END IF;
      v_sql := format('ALTER POLICY %I ON public.%I', r.policy_name, r.table_name);
    ELSE
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.policy_name, r.table_name);
      v_sql := format('CREATE POLICY %I ON public.%I AS %s FOR %s TO %s', r.policy_name, r.table_name,
                      r.permissive, r.cmd,
                      (SELECT string_agg(CASE WHEN x = 'public' THEN 'PUBLIC' ELSE quote_ident(x) END, ', ')
                       FROM unnest(r.roles) x));
    END IF;
    IF r.qual IS NOT NULL THEN v_sql := v_sql || ' USING (' || r.qual || ')'; END IF;
    IF r.with_check IS NOT NULL THEN v_sql := v_sql || ' WITH CHECK (' || r.with_check || ')'; END IF;
    EXECUTE v_sql;
  END LOOP;
END $m088rb$;

DROP TABLE migration_backup.m088_functions, migration_backup.m088_state, migration_backup.m088_policies;

NOTIFY pgrst, 'reload schema';
COMMIT;
