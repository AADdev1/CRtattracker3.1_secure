-- =========== Test result observations ===========
-- A BA or Business User raises an observation on a test result (a
-- screenshot, or a test case that has none yet). Its first remark is the
-- subject. The Tester clarifies, and BA / Business User / ITPM can reply,
-- as a thread of remarks. Only a BA or Business User closes (or reopens)
-- an observation, always with a remark.
--
-- Like test_result_screenshots, observations match test cases by the
-- normalized (digits-only) test case number, not test_cases.id: test cases
-- are deleted and re-inserted on every re-upload, which would otherwise
-- cascade-delete the whole conversation.
--
-- cr_number references crs_all, not the crs view (see
-- 20261211010000_crs_hard_drop.sql), so a hard drop keeps the history.

CREATE TABLE IF NOT EXISTS public.test_result_observations (
  id                           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cr_number                    text NOT NULL REFERENCES public.crs_all(cr_number) ON DELETE CASCADE,
  test_case_number_normalized  text NOT NULL,
  test_case_number_raw         text NOT NULL,   -- for display, at time of raising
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

-- Append-only thread. kind marks the remarks that closed or reopened the
-- observation, so the history reads in order.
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

-- Remarks are a record: never edited. (Deletes only happen by cascade,
-- e.g. if a CR row itself is ever deleted.) Clearing screenshot_id when a
-- screenshot is replaced is the one change allowed, from the FK above.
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

ALTER TABLE public.test_result_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.test_result_observation_remarks ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.test_result_observations TO service_role;
GRANT ALL ON public.test_result_observation_remarks TO service_role;
-- No anon/authenticated policy, same lockdown as every other table; all
-- access goes through src/lib/observations.functions.ts.
