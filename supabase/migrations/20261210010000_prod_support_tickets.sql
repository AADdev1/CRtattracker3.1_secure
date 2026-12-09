-- Production Support module: tickets, their remarks, links to deployments,
-- and their place on the Scrum board.
--
-- A ticket carries the usual header (number, title, description,
-- application, priority, status, assigned to, raised / target dates) plus
-- the resolution trail discussed for production issues — issue, RCA,
-- temporary solution, permanent solution, SIT testing, deployment — each
-- with its own text and date. A ticket can be linked to a deployment
-- schedule, like a CR. Every field change goes to cr_field_history (same
-- trigger as crs / cr_planner / deployment_schedule).
--
-- Service role only (RLS on, no policies), like the other new tables: all
-- reads and writes go through the app's server functions.

-- ─────────────── Tickets ───────────────
CREATE TABLE IF NOT EXISTS public.prod_support_tickets (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_number          text        NOT NULL UNIQUE,           -- e.g. INC12345 or PS-2026-001
  title                  text        NOT NULL,
  description            text,
  application            text,
  priority               text        NOT NULL DEFAULT 'Medium'
                           CHECK (priority IN ('Critical', 'High', 'Medium', 'Low')),
  status                 text        NOT NULL DEFAULT 'Open'
                           CHECK (status IN ('Open', 'In Progress', 'RCA Pending',
                                             'Temporary Fix Applied', 'Permanent Fix In Progress',
                                             'SIT Testing', 'Ready for Deployment', 'Deployed',
                                             'Closed', 'On Hold')),
  assigned_to            text,
  raised_date            date,
  target_date            date,

  -- Resolution trail (text + date per step)
  issue_details          text,
  issue_date             date,
  rca                    text,
  rca_date               date,
  temporary_solution     text,
  temporary_solution_date date,
  permanent_solution     text,
  permanent_solution_date date,
  sit_testing            text,
  sit_testing_date       date,
  deployment_notes       text,
  deployment_date        date,

  -- Optional link to a deployment schedule (Deployment Planning)
  deployment_schedule_id uuid        REFERENCES public.deployment_schedule (id) ON DELETE SET NULL,

  created_by             text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_by             text,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pst_status     ON public.prod_support_tickets (status);
CREATE INDEX IF NOT EXISTS idx_pst_app        ON public.prod_support_tickets (application);
CREATE INDEX IF NOT EXISTS idx_pst_deployment ON public.prod_support_tickets (deployment_schedule_id)
  WHERE deployment_schedule_id IS NOT NULL;

ALTER TABLE public.prod_support_tickets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.prod_support_tickets FROM anon, authenticated;
GRANT ALL ON public.prod_support_tickets TO service_role;

-- Field history (who changed what), same trigger function as the CR tables.
-- record_key = ticket id; cr_number stays NULL.
DROP TRIGGER IF EXISTS trg_prod_support_tickets_history ON public.prod_support_tickets;
CREATE TRIGGER trg_prod_support_tickets_history
  AFTER UPDATE ON public.prod_support_tickets
  FOR EACH ROW EXECUTE FUNCTION public.fn_log_field_history();

-- ─────────────── Ticket remarks ───────────────
-- Running log of remarks on a ticket. Scrum "Discussion Notes" for a ticket
-- are stored here too, tagged "[Scrum YYYY-MM-DD] …" (one per ticket per day).
CREATE TABLE IF NOT EXISTS public.prod_support_ticket_remarks (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id   uuid        NOT NULL REFERENCES public.prod_support_tickets (id) ON DELETE CASCADE,
  remark_text text        NOT NULL,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pstr_ticket ON public.prod_support_ticket_remarks (ticket_id, created_at DESC);

ALTER TABLE public.prod_support_ticket_remarks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.prod_support_ticket_remarks FROM anon, authenticated;
GRANT ALL ON public.prod_support_ticket_remarks TO service_role;

-- ─────────────── Scrum board ───────────────
-- Scrum points can be raised against a ticket (as they can against a CR).
ALTER TABLE public.scrum_points
  ADD COLUMN IF NOT EXISTS ticket_id uuid REFERENCES public.prod_support_tickets (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_scrum_points_ticket ON public.scrum_points (ticket_id)
  WHERE ticket_id IS NOT NULL;

-- Daily snapshot of each ticket's row on the Scrum board (status, priority,
-- owner, dates as they were that day), like scrum_board_snapshots for CRs.
CREATE TABLE IF NOT EXISTS public.scrum_ticket_snapshots (
  scrum_date  date        NOT NULL,
  ticket_id   uuid        NOT NULL REFERENCES public.prod_support_tickets (id) ON DELETE CASCADE,
  row_data    jsonb       NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scrum_date, ticket_id)
);

ALTER TABLE public.scrum_ticket_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.scrum_ticket_snapshots FROM anon, authenticated;
GRANT ALL ON public.scrum_ticket_snapshots TO service_role;
