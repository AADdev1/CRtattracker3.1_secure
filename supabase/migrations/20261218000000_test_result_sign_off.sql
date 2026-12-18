-- =========== Test results: submit for evaluation, sign-off, UAT sign-off % ===========
-- Run once in the Supabase SQL editor (paste all of it, then Run). Safe to
-- run again: every step checks first and changes nothing already there.
--
-- What it adds:
--   1) test_cases: who submitted each test case's results for evaluation,
--      and who signed them off (BA of the CR, or a Business User of its
--      application), and when.
--   2) A test case can be signed off only once it is submitted (Tested)
--      and none of its observations is open. A sign-off can't be undone:
--      a signed-off test case keeps its
--      sign-off and its "Tested" result and can't be deleted; its
--      screenshots can't be added, replaced or removed; no observation can
--      be raised, reopened or remarked on for it.
--   3) crs_all.uat_signoff_percentage (shown through the crs view): signed-
--      off test cases ÷ all test cases × 100, kept up to date by the
--      database itself. Empty for a CR with no test cases.
-- The last query shows a yes/no table of what is now in place.

-- ── 1) Columns on test_cases ─────────────────────────────────────────────
ALTER TABLE public.test_cases
  ADD COLUMN IF NOT EXISTS submitted_for_evaluation_at timestamptz,
  ADD COLUMN IF NOT EXISTS submitted_for_evaluation_by text,
  ADD COLUMN IF NOT EXISTS signed_off_at               timestamptz,
  ADD COLUMN IF NOT EXISTS signed_off_by               text,
  ADD COLUMN IF NOT EXISTS signed_off_by_role          text;

-- Only a tested result can be signed off.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'test_cases_signed_off_is_tested'
  ) THEN
    ALTER TABLE public.test_cases
      ADD CONSTRAINT test_cases_signed_off_is_tested
      CHECK (signed_off_at IS NULL OR execution_status = 'Tested');
  END IF;
END $$;

-- ── 2) A sign-off can't be undone ────────────────────────────────────────
-- Screenshots and observations point at a test case by CR number and the
-- digits of its test case number (same rule as normalizeDigits in the app).
CREATE OR REPLACE FUNCTION public.test_case_is_signed_off(p_cr text, p_tc_normalized text)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.test_cases
    WHERE cr_number = p_cr
      AND regexp_replace(test_case_number, '\D+', '', 'g') = p_tc_normalized
      AND signed_off_at IS NOT NULL
  );
$$;

CREATE OR REPLACE FUNCTION public.test_cases_keep_sign_off()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.signed_off_at IS NOT NULL THEN
      RAISE EXCEPTION 'TC% is signed off and can''t be deleted', OLD.test_case_number;
    END IF;
    RETURN OLD;
  END IF;
  -- Signing off: only a submitted (Tested) result with no open observation.
  IF OLD.signed_off_at IS NULL AND NEW.signed_off_at IS NOT NULL THEN
    IF NEW.execution_status IS DISTINCT FROM 'Tested' THEN
      RAISE EXCEPTION 'TC% hasn''t been submitted for evaluation yet', NEW.test_case_number;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.test_result_observations
      WHERE cr_number = NEW.cr_number
        AND test_case_number_normalized = regexp_replace(NEW.test_case_number, '\D+', '', 'g')
        AND status = 'Open'
    ) THEN
      RAISE EXCEPTION 'TC% still has open observations; close them before signing off', NEW.test_case_number;
    END IF;
  END IF;
  IF OLD.signed_off_at IS NOT NULL AND (
       NEW.signed_off_at      IS DISTINCT FROM OLD.signed_off_at
    OR NEW.signed_off_by      IS DISTINCT FROM OLD.signed_off_by
    OR NEW.signed_off_by_role IS DISTINCT FROM OLD.signed_off_by_role
    OR NEW.execution_status   IS DISTINCT FROM OLD.execution_status
    OR NEW.cr_number          IS DISTINCT FROM OLD.cr_number
    OR NEW.test_case_number   IS DISTINCT FROM OLD.test_case_number
  ) THEN
    RAISE EXCEPTION 'TC% is signed off; its results can''t be changed', OLD.test_case_number;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_test_cases_keep_sign_off ON public.test_cases;
CREATE TRIGGER trg_test_cases_keep_sign_off
  BEFORE UPDATE OR DELETE ON public.test_cases
  FOR EACH ROW EXECUTE FUNCTION public.test_cases_keep_sign_off();

-- Screenshots of a signed-off test case stay as they were.
CREATE OR REPLACE FUNCTION public.test_result_screenshots_keep_sign_off()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  r record := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
BEGIN
  IF public.test_case_is_signed_off(r.cr_number, r.test_case_number_normalized)
     OR (TG_OP = 'UPDATE'
         AND public.test_case_is_signed_off(OLD.cr_number, OLD.test_case_number_normalized)) THEN
    RAISE EXCEPTION 'TC% is signed off; its screenshots can''t be changed', r.test_case_number_normalized;
  END IF;
  RETURN r;
END $$;

DROP TRIGGER IF EXISTS trg_test_result_screenshots_keep_sign_off ON public.test_result_screenshots;
CREATE TRIGGER trg_test_result_screenshots_keep_sign_off
  BEFORE INSERT OR UPDATE OR DELETE ON public.test_result_screenshots
  FOR EACH ROW EXECUTE FUNCTION public.test_result_screenshots_keep_sign_off();

-- No new observation on a signed-off test case, and its observations
-- can't be reopened (they were all closed before the sign-off).
CREATE OR REPLACE FUNCTION public.test_result_observations_keep_sign_off()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF (TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status)
     AND public.test_case_is_signed_off(NEW.cr_number, NEW.test_case_number_normalized) THEN
    RAISE EXCEPTION 'TC% is signed off; its observations can''t be changed', NEW.test_case_number_raw;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_test_result_observations_keep_sign_off ON public.test_result_observations;
CREATE TRIGGER trg_test_result_observations_keep_sign_off
  BEFORE INSERT OR UPDATE ON public.test_result_observations
  FOR EACH ROW EXECUTE FUNCTION public.test_result_observations_keep_sign_off();

-- No new remark under an observation of a signed-off test case.
CREATE OR REPLACE FUNCTION public.test_result_observation_remarks_keep_sign_off()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  o record;
BEGIN
  SELECT cr_number, test_case_number_normalized, test_case_number_raw INTO o
  FROM public.test_result_observations WHERE id = NEW.observation_id;
  IF FOUND AND public.test_case_is_signed_off(o.cr_number, o.test_case_number_normalized) THEN
    RAISE EXCEPTION 'TC% is signed off; no more remarks can be added', o.test_case_number_raw;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_test_result_observation_remarks_keep_sign_off ON public.test_result_observation_remarks;
CREATE TRIGGER trg_test_result_observation_remarks_keep_sign_off
  BEFORE INSERT ON public.test_result_observation_remarks
  FOR EACH ROW EXECUTE FUNCTION public.test_result_observation_remarks_keep_sign_off();

-- ── 3) UAT sign-off % on the CR ──────────────────────────────────────────
-- Since 20261211010000_crs_hard_drop.sql "crs" is a view over the table
-- crs_all: the column goes on crs_all, then the view is re-created so it
-- shows the new column. Same view definition as in that script.
DO $$
BEGIN
  IF to_regclass('public.crs_all') IS NOT NULL THEN
    ALTER TABLE public.crs_all ADD COLUMN IF NOT EXISTS uat_signoff_percentage numeric(5,2);
    EXECUTE 'CREATE OR REPLACE VIEW public.crs WITH (security_invoker = true) AS
             SELECT * FROM public.crs_all WHERE NOT is_hard_dropped';
  ELSE
    ALTER TABLE public.crs ADD COLUMN IF NOT EXISTS uat_signoff_percentage numeric(5,2);
  END IF;
END $$;

-- Recomputes one CR's percentage. The CR's field history records the
-- change as a system change by whoever signed off.
CREATE OR REPLACE FUNCTION public.refresh_uat_signoff_percentage(p_cr text, p_by text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  t   text := CASE WHEN to_regclass('public.crs_all') IS NOT NULL THEN 'crs_all' ELSE 'crs' END;
  pct numeric(5,2);
BEGIN
  SELECT CASE WHEN count(*) = 0 THEN NULL
              ELSE round(100.0 * count(*) FILTER (WHERE signed_off_at IS NOT NULL) / count(*), 2)
         END
    INTO pct
    FROM public.test_cases WHERE cr_number = p_cr;
  PERFORM set_config('app.change_source', 'system', true);
  IF p_by IS NOT NULL AND coalesce(current_setting('app.changed_by', true), '') = '' THEN
    PERFORM set_config('app.changed_by', p_by, true);
  END IF;
  EXECUTE format(
    'UPDATE public.%I SET uat_signoff_percentage = $1
      WHERE cr_number = $2 AND uat_signoff_percentage IS DISTINCT FROM $1', t)
    USING pct, p_cr;
END $$;

CREATE OR REPLACE FUNCTION public.test_cases_refresh_uat_signoff()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.refresh_uat_signoff_percentage(OLD.cr_number, NULL);
  ELSIF TG_OP = 'INSERT' THEN
    PERFORM public.refresh_uat_signoff_percentage(NEW.cr_number, NEW.signed_off_by);
  ELSE
    IF NEW.cr_number IS DISTINCT FROM OLD.cr_number THEN
      PERFORM public.refresh_uat_signoff_percentage(OLD.cr_number, NULL);
    END IF;
    PERFORM public.refresh_uat_signoff_percentage(NEW.cr_number, NEW.signed_off_by);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_test_cases_refresh_uat_signoff ON public.test_cases;
CREATE TRIGGER trg_test_cases_refresh_uat_signoff
  AFTER INSERT OR DELETE OR UPDATE OF signed_off_at, cr_number ON public.test_cases
  FOR EACH ROW EXECUTE FUNCTION public.test_cases_refresh_uat_signoff();

-- Fill it in for every CR that already has test cases (0% until the first
-- sign-off).
SELECT public.refresh_uat_signoff_percentage(cr_number, 'system')
FROM (SELECT DISTINCT cr_number FROM public.test_cases) x;

-- ── Check ────────────────────────────────────────────────────────────────
SELECT item, ok FROM (VALUES
  ('test cases have sign-off columns',
     EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'test_cases'
               AND column_name = 'signed_off_at')),
  ('crs view has uat_signoff_percentage',
     EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'crs'
               AND column_name = 'uat_signoff_percentage')),
  ('sign-off can''t be undone (lock)',
     EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_test_cases_keep_sign_off')),
  ('screenshots locked after sign-off',
     EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_test_result_screenshots_keep_sign_off')),
  ('observations locked after sign-off',
     EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_test_result_observations_keep_sign_off')),
  ('UAT sign-off % kept up to date',
     EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_test_cases_refresh_uat_signoff'))
) AS checks(item, ok);
