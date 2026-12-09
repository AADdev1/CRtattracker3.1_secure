-- =========== Field-level change history (AI Scrum Automation, Phase 1.1) ===========
-- One shared history table for crs, cr_planner and deployment_schedule.
-- One row per changed FIELD (not per changed record). Database-only: there
-- is no UI for it other than the Scrum page's "Actions taken" block.
--
-- All values are stored as text, so dates, numbers and enums all compare
-- and display the same way regardless of the source column's type.
CREATE TABLE IF NOT EXISTS public.cr_field_history (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  table_name     text NOT NULL,
  record_key     text NOT NULL,              -- cr_number, or the row's uuid
  cr_number      text,                        -- filled for crs / cr_planner rows
  field_name     text NOT NULL,
  old_value      text,
  new_value      text,
  changed_by     text,
  change_source  text NOT NULL DEFAULT 'unknown'
                 CHECK (change_source IN ('ai', 'manual', 'csv_import', 'system', 'unknown')),
  -- Additions to the spec'd shape: which scrum and which API request
  -- caused the change (both NULL for app/UI writes). The Scrum page's
  -- "Actions taken" block filters on scrum_date; the update API counts
  -- history_rows_written by request_id.
  scrum_date     date,
  request_id     uuid,
  changed_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cfh_cr     ON public.cr_field_history (cr_number, changed_at DESC);
CREATE INDEX IF NOT EXISTS idx_cfh_table  ON public.cr_field_history (table_name, field_name, changed_at DESC);
CREATE INDEX IF NOT EXISTS idx_cfh_source ON public.cr_field_history (change_source, changed_at DESC);
CREATE INDEX IF NOT EXISTS idx_cfh_scrum  ON public.cr_field_history (scrum_date) WHERE scrum_date IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cfh_req    ON public.cr_field_history (request_id) WHERE request_id IS NOT NULL;

ALTER TABLE public.cr_field_history ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.cr_field_history TO service_role;

-- ─────────────── Who changed it, and from where ───────────────
-- The trigger cannot tell an AI write from a human one, so the writer says
-- so. Two ways, checked in this order:
--   1. Transaction-scoped settings, set by public.ai_apply_cr_updates (and
--      any other SQL-side writer):
--        select set_config('app.changed_by', 'ai-scrum-bot', true);
--        select set_config('app.change_source', 'ai', true);
--   2. Request headers on the PostgREST call, sent by the app's audited
--      service-role client (src/lib/audited-db.server.ts):
--        x-cr360-changed-by, x-cr360-change-source
--      Only service_role can write these tables (RLS), so only the server
--      can set them.
-- Anything else is recorded as 'unknown'.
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
  v_headers  jsonb;
  v_by       text;
  v_source   text;
  v_scrum    date;
  v_request  uuid;
  skip_cols  text[] := ARRAY['updated_at', 'modified_at', 'modified_by', 'created_at', 'date_modified'];
BEGIN
  -- Resolve the CR number and the record key per table. Read through the
  -- jsonb copy so this one function compiles for every table it's on.
  IF TG_TABLE_NAME = 'crs' THEN
    v_cr  := new_json ->> 'cr_number';
    v_key := v_cr;
  ELSIF TG_TABLE_NAME = 'cr_planner' THEN
    v_cr  := new_json ->> 'cr_number';
    v_key := new_json ->> 'planner_id';
  ELSIF TG_TABLE_NAME = 'deployment_schedule' THEN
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

    -- IS DISTINCT FROM handles NULLs: NULL -> value is logged, NULL -> NULL is not.
    IF old_val IS DISTINCT FROM new_val THEN
      INSERT INTO public.cr_field_history
        (table_name, record_key, cr_number, field_name,
         old_value, new_value, changed_by, change_source, scrum_date, request_id)
      VALUES
        (TG_TABLE_NAME, v_key, v_cr, col,
         old_val, new_val, v_by, v_source, v_scrum, v_request);
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_log_field_history() FROM PUBLIC, anon, authenticated;

-- AFTER UPDATE only: an inserted row is its own first version.
DROP TRIGGER IF EXISTS trg_crs_history ON public.crs;
CREATE TRIGGER trg_crs_history
  AFTER UPDATE ON public.crs
  FOR EACH ROW EXECUTE FUNCTION public.fn_log_field_history();

DROP TRIGGER IF EXISTS trg_cr_planner_history ON public.cr_planner;
CREATE TRIGGER trg_cr_planner_history
  AFTER UPDATE ON public.cr_planner
  FOR EACH ROW EXECUTE FUNCTION public.fn_log_field_history();

DROP TRIGGER IF EXISTS trg_deployment_schedule_history ON public.deployment_schedule;
CREATE TRIGGER trg_deployment_schedule_history
  AFTER UPDATE ON public.deployment_schedule
  FOR EACH ROW EXECUTE FUNCTION public.fn_log_field_history();

-- Retention (run manually or from a scheduled job; NOT run here):
--   DELETE FROM public.cr_field_history
--   WHERE change_source = 'csv_import' AND changed_at < now() - interval '90 days';
-- AI and manual changes are low volume and are kept forever.
