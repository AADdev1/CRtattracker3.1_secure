-- Hard drop of CRs.
--
-- A hard-dropped CR disappears from every screen, report, KPI and API:
-- the CR table is renamed to crs_all and "crs" becomes a view over it that
-- leaves hard-dropped rows out. Every existing query on "crs" (the app,
-- the AI API, CSV import, KPI engine) therefore no longer sees them,
-- without changing any of those queries. Restoring a CR (clearing the
-- flag) brings it back exactly as it was.
--
--   - Reads, updates, inserts and upserts on "crs" keep working (a simple
--     view over one table is auto-updatable; base-table triggers still fire).
--   - A CSV import that reports a hard-dropped CR again updates its data but
--     does NOT bring it back; only a restore does.
--   - Foreign keys from other tables point at crs_all, so planner rows,
--     remarks, test cases etc. stay intact while a CR is hard-dropped.
--   - The field-history trigger keeps recording table_name = 'crs'.
--
-- NOTE for future migrations: add new CR columns with
-- "ALTER TABLE public.crs_all ADD COLUMN ...", then re-create the view
-- (CREATE OR REPLACE VIEW public.crs ... SELECT * ...) so it shows the new
-- column. ALTER TABLE on "crs" itself no longer works (it's a view).

-- 1) Flag + who/when/why, on the table (before or after the rename).
DO $$
DECLARE
  t text := CASE WHEN to_regclass('public.crs_all') IS NOT NULL THEN 'crs_all' ELSE 'crs' END;
BEGIN
  EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS is_hard_dropped boolean NOT NULL DEFAULT false', t);
  EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS hard_dropped_at timestamptz', t);
  EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS hard_dropped_by text', t);
  EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS hard_drop_reason text', t);
END $$;

-- 2) Rename the table to crs_all (only the first time).
DO $$
BEGIN
  IF to_regclass('public.crs_all') IS NULL THEN
    ALTER TABLE public.crs RENAME TO crs_all;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_crs_all_hard_dropped ON public.crs_all (cr_number) WHERE is_hard_dropped;

-- 3) "crs" = every CR that is not hard-dropped. security_invoker so the
--    table's RLS applies to whoever queries the view.
CREATE OR REPLACE VIEW public.crs WITH (security_invoker = true) AS
  SELECT * FROM public.crs_all WHERE NOT is_hard_dropped;

-- Same access as the table: server (service role) only.
REVOKE ALL ON public.crs FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.crs TO service_role;
REVOKE ALL ON public.crs_all FROM anon, authenticated;
GRANT ALL ON public.crs_all TO service_role;

-- 4) Field history: the trigger now fires on crs_all; keep logging it as
--    'crs' so existing history screens and filters keep working.
CREATE OR REPLACE FUNCTION public.fn_log_field_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  col        text;
  old_json   jsonb := to_jsonb(OLD);
  new_json   jsonb := to_jsonb(NEW);
  old_val    text;
  new_val    text;
  v_cr       text;
  v_key      text;
  v_table    text := CASE WHEN TG_TABLE_NAME = 'crs_all' THEN 'crs' ELSE TG_TABLE_NAME END;
  v_headers  jsonb;
  v_by       text;
  v_source   text;
  v_scrum    date;
  v_request  uuid;
  skip_cols  text[] := ARRAY['updated_at', 'modified_at', 'modified_by', 'created_at', 'date_modified'];
BEGIN
  IF v_table = 'crs' THEN
    v_cr  := new_json ->> 'cr_number';
    v_key := v_cr;
  ELSIF v_table = 'cr_planner' THEN
    v_cr  := new_json ->> 'cr_number';
    v_key := new_json ->> 'planner_id';
  ELSIF v_table = 'deployment_schedule' THEN
    v_cr  := NULL;
    v_key := new_json ->> 'id';
  ELSE
    v_cr  := new_json ->> 'cr_number';
    v_key := coalesce(new_json ->> 'id', v_cr, '?');
  END IF;

  BEGIN
    v_headers := nullif(current_setting('request.headers', true), '')::jsonb;
  EXCEPTION WHEN others THEN
    v_headers := NULL;
  END;

  v_by := coalesce(
    nullif(current_setting('app.changed_by', true), ''),
    nullif(v_headers ->> 'x-cr360-changed-by', ''),
    'unknown'
  );
  v_source := coalesce(
    nullif(current_setting('app.change_source', true), ''),
    nullif(v_headers ->> 'x-cr360-change-source', ''),
    'unknown'
  );
  IF v_source NOT IN ('ai', 'manual', 'csv_import', 'system') THEN
    v_source := 'unknown';
  END IF;

  BEGIN
    v_scrum := nullif(current_setting('app.scrum_date', true), '')::date;
  EXCEPTION WHEN others THEN
    v_scrum := NULL;
  END;
  BEGIN
    v_request := nullif(current_setting('app.request_id', true), '')::uuid;
  EXCEPTION WHEN others THEN
    v_request := NULL;
  END;

  FOR col IN SELECT jsonb_object_keys(new_json) LOOP
    CONTINUE WHEN col = ANY (skip_cols);
    old_val := old_json ->> col;
    new_val := new_json ->> col;
    IF old_val IS DISTINCT FROM new_val THEN
      INSERT INTO public.cr_field_history
        (table_name, record_key, cr_number, field_name,
         old_value, new_value, changed_by, change_source, scrum_date, request_id)
      VALUES
        (v_table, v_key, v_cr, col,
         old_val, new_val, v_by, v_source, v_scrum, v_request);
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_log_field_history() FROM PUBLIC, anon, authenticated;
