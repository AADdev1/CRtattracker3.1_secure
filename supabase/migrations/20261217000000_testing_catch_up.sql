-- =========== Catch-up: CR Tester column + test result observations ===========
-- Run once in the Supabase SQL editor (paste all of it, then Run). Safe to
-- run again: every step checks first and changes nothing that is already
-- there.
--
-- Why: the live database never got 20260910000000_cr_tester_assignment.sql,
-- so opening a screenshot on Test Results said "column crs.tester does not
-- exist" in the observations window. The same column is used by CR
-- Allocation (the tester pool), the Tester's bucket on Test Case Upload and
-- screenshot uploads. The scripts from the same stretch that the testing
-- screens rely on are included too, in case they were skipped as well:
--   20261028000000_cr_planner_uat_signoff_final_observation.sql
--   20261216000000_business_user_role.sql
--   20261216010000_test_result_observations.sql
-- The last query shows a yes/no table of what is now in place.

-- ── 1) crs.tester ─────────────────────────────────────────────────────────
-- Since 20261211010000_crs_hard_drop.sql "crs" is a view over the table
-- crs_all: the column goes on crs_all, then the view is re-created so it
-- shows the new column (a view made with SELECT * keeps its old column
-- list until re-created). Same view definition as in that script.
DO $$
BEGIN
  IF to_regclass('public.crs_all') IS NOT NULL THEN
    ALTER TABLE public.crs_all ADD COLUMN IF NOT EXISTS tester text;
    EXECUTE 'CREATE OR REPLACE VIEW public.crs WITH (security_invoker = true) AS
             SELECT * FROM public.crs_all WHERE NOT is_hard_dropped';
  ELSE
    ALTER TABLE public.crs ADD COLUMN IF NOT EXISTS tester text;
  END IF;
END $$;

-- ── 2) CR Planner: UAT sign-off and final CR observation dates ────────────
-- (20261028000000) Without these, edits to those two planner dates are
-- silently lost.
DO $$
BEGIN
  IF to_regclass('public.cr_planner') IS NOT NULL THEN
    ALTER TABLE public.cr_planner ADD COLUMN IF NOT EXISTS uat_sign_off_date date;
    ALTER TABLE public.cr_planner ADD COLUMN IF NOT EXISTS final_cr_observation_date date;
  END IF;
END $$;

-- ── 3) 'Business User' role (20261216000000) ──────────────────────────────
ALTER TYPE public.staff_role ADD VALUE IF NOT EXISTS 'Business User';

-- ── 4) Observations and their remarks (20261216010000) ────────────────────
CREATE TABLE IF NOT EXISTS public.test_result_observations (
  id                           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cr_number                    text NOT NULL REFERENCES public.crs_all(cr_number) ON DELETE CASCADE,
  test_case_number_normalized  text NOT NULL,
  test_case_number_raw         text NOT NULL,
  screenshot_id                uuid REFERENCES public.test_result_screenshots(id) ON DELETE SET NULL,
  subject                      text NOT NULL CHECK (length(btrim(subject)) > 0),
  status                       text NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Closed')),
  raised_by                    text NOT NULL,
  raised_by_role               text NOT NULL,
  closed_by                    text,
  closed_at                    timestamptz,
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tro_cr ON public.test_result_observations(cr_number);
CREATE INDEX IF NOT EXISTS idx_tro_cr_tc ON public.test_result_observations(cr_number, test_case_number_normalized);
CREATE INDEX IF NOT EXISTS idx_tro_open ON public.test_result_observations(cr_number) WHERE status = 'Open';

-- Append-only thread; kind marks the remarks that closed or reopened it.
CREATE TABLE IF NOT EXISTS public.test_result_observation_remarks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  observation_id   uuid NOT NULL REFERENCES public.test_result_observations(id) ON DELETE CASCADE,
  remark_text      text NOT NULL CHECK (length(btrim(remark_text)) > 0),
  kind             text NOT NULL DEFAULT 'remark' CHECK (kind IN ('remark', 'close', 'reopen')),
  screenshot_id    uuid REFERENCES public.test_result_screenshots(id) ON DELETE SET NULL,
  created_by       text NOT NULL,
  created_by_role  text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tror_obs ON public.test_result_observation_remarks(observation_id, created_at);

-- Remarks are a record: never edited (clearing screenshot_id when a
-- screenshot is replaced is the one change allowed, from the FK above).
CREATE OR REPLACE FUNCTION public.fn_block_observation_remark_edit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.remark_text IS DISTINCT FROM OLD.remark_text
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_by_role IS DISTINCT FROM OLD.created_by_role
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.observation_id IS DISTINCT FROM OLD.observation_id THEN
    RAISE EXCEPTION 'Observation remarks cannot be edited';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tror_block_edit ON public.test_result_observation_remarks;
CREATE TRIGGER trg_tror_block_edit BEFORE UPDATE ON public.test_result_observation_remarks
FOR EACH ROW EXECUTE FUNCTION public.fn_block_observation_remark_edit();

DROP TRIGGER IF EXISTS trg_test_result_observations_updated ON public.test_result_observations;
CREATE TRIGGER trg_test_result_observations_updated BEFORE UPDATE ON public.test_result_observations
FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- Same lockdown as every other table: no anon/authenticated access; the
-- app reaches these through its server functions (service role).
ALTER TABLE public.test_result_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.test_result_observation_remarks ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.test_result_observations TO service_role;
GRANT ALL ON public.test_result_observation_remarks TO service_role;

-- ── Check: every row should say true ──────────────────────────────────────
SELECT 'crs view has tester' AS item,
       EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'crs' AND column_name = 'tester') AS ok
UNION ALL
SELECT 'Business User role',
       EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
               WHERE t.typname = 'staff_role' AND e.enumlabel = 'Business User')
UNION ALL
SELECT 'observations table', to_regclass('public.test_result_observations') IS NOT NULL
UNION ALL
SELECT 'observation remarks table', to_regclass('public.test_result_observation_remarks') IS NOT NULL
UNION ALL
SELECT 'row security on observations',
       COALESCE((SELECT relrowsecurity FROM pg_class
                 WHERE oid = to_regclass('public.test_result_observations')), false);
