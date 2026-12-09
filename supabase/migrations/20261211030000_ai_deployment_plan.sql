-- AI deployment planning (POST /api/v1/deployments).
--
-- The API validates a plan in application code first
-- (src/lib/ai-api/deployments.server.ts); only a fully valid plan reaches
-- this function, which applies it in ONE transaction (all or nothing) and
-- tags every history row with changed_by = the AI client and
-- change_source = 'ai'. Key rules are re-checked here as a second line of
-- defence.
--
-- p_plan:
--   {
--     "action":       "create" | "assign" | "unassign",
--     "schedule_id":  "uuid"                       -- assign / unassign
--     "schedule":     { "application", "deployment_date", "remarks" }  -- create
--     "cr_numbers":   ["12345", ...],              -- optional
--     "ticket_ids":   ["uuid", ...],               -- optional
--     "remark":       "why"                        -- required; stored on each CR (cr_updates)
--   }
-- Returns { schedule_id, deployment_name, crs, tickets }.
-- Same effect as the Deployment Planning screen: a CR is "on" a deployment
-- when crs.deployment_date = the schedule's date (same application); a
-- ticket via prod_support_tickets.deployment_schedule_id.
CREATE OR REPLACE FUNCTION public.ai_apply_deployment_plan(
  p_changed_by  text,
  p_request_id  uuid,
  p_plan        jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_action   text := p_plan ->> 'action';
  v_remark   text := nullif(trim(p_plan ->> 'remark'), '');
  v_sched    public.deployment_schedule%ROWTYPE;
  v_year     int;
  v_seq      int;
  v_name     text;
  v_cr       text;
  v_ticket   uuid;
  v_row      record;
  v_crs      int := 0;
  v_tickets  int := 0;
  v_by       text := coalesce(p_changed_by, 'unknown');
BEGIN
  IF v_action NOT IN ('create', 'assign', 'unassign') THEN
    RAISE EXCEPTION 'invalid action %', v_action;
  END IF;
  IF v_remark IS NULL THEN
    RAISE EXCEPTION 'remark is required';
  END IF;

  PERFORM set_config('app.changed_by', v_by, true);
  PERFORM set_config('app.change_source', 'ai', true);
  PERFORM set_config('app.request_id', coalesce(p_request_id::text, ''), true);

  -- ── the schedule ──
  IF v_action = 'create' THEN
    IF EXISTS (
      SELECT 1 FROM public.deployment_schedule
      WHERE application = p_plan #>> '{schedule,application}'
        AND deployment_date = (p_plan #>> '{schedule,deployment_date}')::date
        AND status = 'Planned'
    ) THEN
      RAISE EXCEPTION 'CONFLICT: % already has a deployment planned on %',
        p_plan #>> '{schedule,application}', p_plan #>> '{schedule,deployment_date}'
        USING ERRCODE = '40001';
    END IF;

    -- DEP-YYYY-NNN, same counter the screen uses (a name that's already
    -- taken is skipped, in case the counter is behind the real names).
    v_year := extract(year FROM now())::int;
    LOOP
      LOOP
        UPDATE public.deployment_name_seq SET last_seq = last_seq + 1
        WHERE year = v_year RETURNING last_seq INTO v_seq;
        EXIT WHEN FOUND;
        BEGIN
          INSERT INTO public.deployment_name_seq (year, last_seq) VALUES (v_year, 1);
          v_seq := 1;
          EXIT;
        EXCEPTION WHEN unique_violation THEN
          -- someone else created the year row; loop and increment it
        END;
      END LOOP;
      v_name := format('DEP-%s-%s', v_year, lpad(v_seq::text, 3, '0'));
      EXIT WHEN NOT EXISTS (SELECT 1 FROM public.deployment_schedule WHERE deployment_name = v_name);
    END LOOP;

    INSERT INTO public.deployment_schedule
      (deployment_name, application, deployment_date, remarks, status, created_by)
    VALUES
      (v_name, p_plan #>> '{schedule,application}',
       (p_plan #>> '{schedule,deployment_date}')::date,
       nullif(p_plan #>> '{schedule,remarks}', ''), 'Planned', v_by)
    RETURNING * INTO v_sched;

    INSERT INTO public.deployment_audit_log
      (event_type, deployment_schedule_id, performed_by, new_value)
    VALUES
      ('schedule_created', v_sched.id, v_by,
       jsonb_build_object('deployment_name', v_name, 'application', v_sched.application,
                          'deployment_date', v_sched.deployment_date, 'remarks', v_sched.remarks,
                          'source', 'ai', 'reason', v_remark));
  ELSE
    SELECT * INTO v_sched FROM public.deployment_schedule
    WHERE id = (p_plan ->> 'schedule_id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'deployment schedule not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_sched.status <> 'Planned' THEN
      RAISE EXCEPTION 'CONFLICT: deployment % is %, not Planned', v_sched.deployment_name, v_sched.status
        USING ERRCODE = '40001';
    END IF;
  END IF;

  -- ── CRs ──
  FOR v_cr IN SELECT jsonb_array_elements_text(coalesce(p_plan -> 'cr_numbers', '[]'::jsonb)) LOOP
    SELECT cr_number, application, deployment_date INTO v_row
    FROM public.crs WHERE cr_number = v_cr FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'CR % not found', v_cr USING ERRCODE = 'P0002';
    END IF;
    IF v_row.application IS DISTINCT FROM v_sched.application THEN
      RAISE EXCEPTION 'CR % belongs to %, not %', v_cr, v_row.application, v_sched.application;
    END IF;

    IF v_action IN ('create', 'assign') THEN
      IF v_row.deployment_date IS NOT NULL THEN
        RAISE EXCEPTION 'CONFLICT: CR % is already on a deployment (%)', v_cr, v_row.deployment_date
          USING ERRCODE = '40001';
      END IF;
      UPDATE public.crs
      SET deployment_date = v_sched.deployment_date, deployment_remarks = v_remark
      WHERE cr_number = v_cr;
      INSERT INTO public.deployment_audit_log
        (event_type, deployment_schedule_id, cr_number, performed_by, new_value)
      VALUES
        ('cr_assigned', v_sched.id, v_cr, v_by,
         jsonb_build_object('deployment_date', v_sched.deployment_date,
                            'deployment_remarks', v_remark, 'source', 'ai'));
      INSERT INTO public.cr_updates (cr_number, update_text, created_by)
      VALUES (v_cr, format('[Deployment] Added to %s (%s): %s', v_sched.deployment_name,
                           v_sched.deployment_date, v_remark), v_by);
    ELSE
      IF v_row.deployment_date IS DISTINCT FROM v_sched.deployment_date THEN
        RAISE EXCEPTION 'CONFLICT: CR % is not on deployment %', v_cr, v_sched.deployment_name
          USING ERRCODE = '40001';
      END IF;
      UPDATE public.crs
      SET deployment_date = NULL, deployment_remarks = NULL
      WHERE cr_number = v_cr;
      INSERT INTO public.deployment_audit_log
        (event_type, deployment_schedule_id, cr_number, performed_by, old_value)
      VALUES
        ('cr_removed', v_sched.id, v_cr, v_by,
         jsonb_build_object('deployment_date', v_sched.deployment_date, 'source', 'ai',
                            'reason', v_remark));
      INSERT INTO public.cr_updates (cr_number, update_text, created_by)
      VALUES (v_cr, format('[Deployment] Removed from %s (%s): %s', v_sched.deployment_name,
                           v_sched.deployment_date, v_remark), v_by);
    END IF;
    v_crs := v_crs + 1;
  END LOOP;

  -- ── Production support tickets ──
  FOR v_ticket IN
    SELECT (jsonb_array_elements_text(coalesce(p_plan -> 'ticket_ids', '[]'::jsonb)))::uuid
  LOOP
    SELECT id, ticket_number, application, status, deployment_schedule_id INTO v_row
    FROM public.prod_support_tickets WHERE id = v_ticket FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ticket % not found', v_ticket USING ERRCODE = 'P0002';
    END IF;
    IF v_action IN ('create', 'assign') THEN
      IF v_row.application IS NOT NULL AND v_row.application IS DISTINCT FROM v_sched.application THEN
        RAISE EXCEPTION 'ticket % belongs to %, not %', v_row.ticket_number, v_row.application,
          v_sched.application;
      END IF;
      IF v_row.deployment_schedule_id IS NOT NULL THEN
        RAISE EXCEPTION 'CONFLICT: ticket % is already on a deployment', v_row.ticket_number
          USING ERRCODE = '40001';
      END IF;
      UPDATE public.prod_support_tickets
      SET deployment_schedule_id = v_sched.id, deployment_date = v_sched.deployment_date,
          updated_by = v_by, updated_at = now()
      WHERE id = v_ticket;
      INSERT INTO public.prod_support_ticket_remarks (ticket_id, remark_text, created_by)
      VALUES (v_ticket, format('[Deployment] Added to %s (%s): %s', v_sched.deployment_name,
                               v_sched.deployment_date, v_remark), v_by);
    ELSE
      IF v_row.deployment_schedule_id IS DISTINCT FROM v_sched.id THEN
        RAISE EXCEPTION 'CONFLICT: ticket % is not on deployment %', v_row.ticket_number,
          v_sched.deployment_name USING ERRCODE = '40001';
      END IF;
      UPDATE public.prod_support_tickets
      SET deployment_schedule_id = NULL, deployment_date = NULL,
          updated_by = v_by, updated_at = now()
      WHERE id = v_ticket;
      INSERT INTO public.prod_support_ticket_remarks (ticket_id, remark_text, created_by)
      VALUES (v_ticket, format('[Deployment] Removed from %s (%s): %s', v_sched.deployment_name,
                               v_sched.deployment_date, v_remark), v_by);
    END IF;
    v_tickets := v_tickets + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'schedule_id', v_sched.id,
    'deployment_name', v_sched.deployment_name,
    'application', v_sched.application,
    'deployment_date', v_sched.deployment_date,
    'crs', v_crs,
    'tickets', v_tickets
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ai_apply_deployment_plan(text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_apply_deployment_plan(text, uuid, jsonb) TO service_role;
