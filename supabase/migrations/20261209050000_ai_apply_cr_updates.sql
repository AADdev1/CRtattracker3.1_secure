-- =========== Atomic apply for POST /api/v1/crs/update (AI Scrum Automation, Phase 4) ===========
-- The update API validates the whole batch in application code first
-- (src/lib/ai-api/update-validate.ts). Only a fully valid batch reaches
-- this function, which applies it in ONE transaction: if any statement
-- fails, nothing is written (no half-applied scrum).
--
-- It also sets the transaction-scoped settings that fn_log_field_history
-- reads, so every resulting cr_field_history row carries
-- changed_by / change_source / scrum_date / request_id.
--
-- p_ops is a JSON array, one element per CR:
--   {
--     "cr_number":      "12345",
--     "expect":         { "workflow_status": "18_Dev WIP", ... },  -- optimistic check on crs
--     "crs":            { "<crs column>": <value>, ... },
--     "planner":        { "<cr_planner column>": <value>, ... },
--     "planner_remark": "text" | null,
--     "update_remark":  "text",                                   -- written to cr_updates
--     "audit":          [ { "event_type": "...", "deployment_schedule_id": "uuid"|null,
--                           "old_value": {...}, "new_value": {...} } ]
--   }
-- Column names are re-checked against fixed allow-lists here as a second
-- line of defence; anything else raises and rolls the batch back.
CREATE OR REPLACE FUNCTION public.ai_apply_cr_updates(
  p_changed_by     text,
  p_change_source  text,
  p_scrum_date     date,
  p_request_id     uuid,
  p_ops            jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  op              jsonb;
  v_cr            text;
  v_patch         jsonb;
  v_expect        jsonb;
  v_current       jsonb;
  v_cols          text;
  k               text;
  v_applied       integer := 0;
  v_history       integer;
  v_audit         jsonb;
  crs_allowed     text[] := ARRAY[
    'workflow_status', 'cr_size', 'is_dropped', 'deployment_stage', 'deployment_date',
    'title', 'application', 'department', 'lob', 'product', 'ba', 'itpm', 'severity',
    'brd_start_date', 'brd_signoff_awaited_by_ba', 'brd_signoff_date_by_ba',
    'uat_signoff_awaited_by_ba', 'uat_signoff_date_by_ba',
    'planned_development_date', 'planned_uat_release_date', 'planned_production_date',
    'expected_go_live_date', 'date_modified'
  ];
  planner_allowed text[] := ARRAY[
    'dev_resource', 'dev_effort', 'dev_start_date', 'dev_end_date',
    'sit_effort', 'sit_start_date', 'uat_date',
    'uat_sign_off_date', 'final_cr_observation_date', 'prod_date'
  ];
BEGIN
  IF p_change_source NOT IN ('ai', 'manual', 'csv_import', 'system') THEN
    RAISE EXCEPTION 'invalid change_source %', p_change_source;
  END IF;
  IF jsonb_typeof(p_ops) <> 'array' THEN
    RAISE EXCEPTION 'p_ops must be a JSON array';
  END IF;

  PERFORM set_config('app.changed_by', coalesce(p_changed_by, 'unknown'), true);
  PERFORM set_config('app.change_source', p_change_source, true);
  PERFORM set_config('app.scrum_date', coalesce(p_scrum_date::text, ''), true);
  PERFORM set_config('app.request_id', coalesce(p_request_id::text, ''), true);

  FOR op IN SELECT value FROM jsonb_array_elements(p_ops) LOOP
    v_cr := op ->> 'cr_number';

    -- Lock the CR row for the rest of the transaction and re-check the
    -- values the validation was based on (another writer may have changed
    -- them since the API read them).
    SELECT to_jsonb(c) INTO v_current FROM public.crs c WHERE c.cr_number = v_cr FOR UPDATE;
    IF v_current IS NULL THEN
      RAISE EXCEPTION 'CR % not found', v_cr USING ERRCODE = 'P0002';
    END IF;
    v_expect := coalesce(op -> 'expect', '{}'::jsonb);
    FOR k IN SELECT jsonb_object_keys(v_expect) LOOP
      IF (v_current ->> k) IS DISTINCT FROM (v_expect ->> k) THEN
        RAISE EXCEPTION 'CONFLICT: % on CR % changed since it was read', k, v_cr
          USING ERRCODE = '40001';
      END IF;
    END LOOP;

    -- crs
    v_patch := coalesce(op -> 'crs', '{}'::jsonb);
    IF v_patch <> '{}'::jsonb THEN
      FOR k IN SELECT jsonb_object_keys(v_patch) LOOP
        IF NOT (k = ANY (crs_allowed)
                OR EXISTS (SELECT 1 FROM public.workflow_statuses ws WHERE ws.db_column = k)) THEN
          RAISE EXCEPTION 'column % is not writable through the AI update API', k;
        END IF;
      END LOOP;
      SELECT string_agg(quote_ident(key), ', ') INTO v_cols FROM jsonb_object_keys(v_patch) AS key;
      EXECUTE format(
        'UPDATE public.crs SET (%s) = (SELECT %s FROM jsonb_populate_record(NULL::public.crs, $1)) WHERE cr_number = $2',
        v_cols, v_cols
      ) USING v_patch, v_cr;
    END IF;

    -- cr_planner (created on first write, then updated so the change is in history)
    v_patch := coalesce(op -> 'planner', '{}'::jsonb);
    IF v_patch <> '{}'::jsonb OR nullif(op ->> 'planner_remark', '') IS NOT NULL THEN
      INSERT INTO public.cr_planner (cr_number, created_by, modified_by)
      VALUES (v_cr, coalesce(p_changed_by, 'unknown'), coalesce(p_changed_by, 'unknown'))
      ON CONFLICT (cr_number) DO NOTHING;
    END IF;
    IF v_patch <> '{}'::jsonb THEN
      FOR k IN SELECT jsonb_object_keys(v_patch) LOOP
        IF NOT (k = ANY (planner_allowed)) THEN
          RAISE EXCEPTION 'planner column % is not writable through the AI update API', k;
        END IF;
      END LOOP;
      SELECT string_agg(quote_ident(key), ', ') INTO v_cols FROM jsonb_object_keys(v_patch) AS key;
      EXECUTE format(
        'UPDATE public.cr_planner SET (%s) = (SELECT %s FROM jsonb_populate_record(NULL::public.cr_planner, $1)), modified_by = $3, modified_at = now() WHERE cr_number = $2',
        v_cols, v_cols
      ) USING v_patch, v_cr, coalesce(p_changed_by, 'unknown');
    END IF;

    -- Planner remark: append to history, mirror onto cr_planner.remarks
    -- (same convention as addPlannerRemark in cr-planner.functions.ts).
    IF nullif(op ->> 'planner_remark', '') IS NOT NULL THEN
      INSERT INTO public.cr_planner_remarks (cr_number, remark_text, created_by)
      VALUES (v_cr, op ->> 'planner_remark', coalesce(p_changed_by, 'unknown'));
      UPDATE public.cr_planner
      SET remarks = op ->> 'planner_remark', modified_by = coalesce(p_changed_by, 'unknown'), modified_at = now()
      WHERE cr_number = v_cr;
    END IF;

    -- Required audit note for every update.
    IF nullif(op ->> 'update_remark', '') IS NULL THEN
      RAISE EXCEPTION 'update_remark is required for CR %', v_cr;
    END IF;
    INSERT INTO public.cr_updates (cr_number, update_text, created_by)
    VALUES (v_cr, op ->> 'update_remark', coalesce(p_changed_by, 'unknown'));

    -- Deployment audit entries (deployment_date / deployment_stage changes).
    FOR v_audit IN SELECT value FROM jsonb_array_elements(coalesce(op -> 'audit', '[]'::jsonb)) LOOP
      INSERT INTO public.deployment_audit_log
        (event_type, deployment_schedule_id, cr_number, performed_by, old_value, new_value)
      VALUES
        (v_audit ->> 'event_type',
         nullif(v_audit ->> 'deployment_schedule_id', '')::uuid,
         v_cr,
         coalesce(p_changed_by, 'unknown'),
         v_audit -> 'old_value',
         v_audit -> 'new_value');
    END LOOP;

    v_applied := v_applied + 1;
  END LOOP;

  SELECT count(*) INTO v_history FROM public.cr_field_history WHERE request_id = p_request_id;

  RETURN jsonb_build_object('applied', v_applied, 'history_rows_written', v_history);
END;
$$;

REVOKE ALL ON FUNCTION public.ai_apply_cr_updates(text, text, date, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_apply_cr_updates(text, text, date, uuid, jsonb) TO service_role;
