-- =========== Scrum page: sessions, points, settings (AI Scrum Automation, Phase 3.1) ===========

-- One row per scrum day.
CREATE TABLE IF NOT EXISTS public.scrum_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scrum_date    date NOT NULL UNIQUE,
  notes_raw     text,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'processed', 'locked')),
  captured_by   text,
  captured_at   timestamptz,
  processed_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.scrum_sessions ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.scrum_sessions TO service_role;

-- Discussion points. A point stays 'open' across days until it is closed;
-- the 10:30 agenda is a query on state = 'open'. Carry-forward needs no
-- copying: a point opened on an earlier scrum and still open on a later
-- one is "carried" for that later day (computed, see scrum.functions.ts).
CREATE TABLE IF NOT EXISTS public.scrum_points (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scrum_id    uuid NOT NULL REFERENCES public.scrum_sessions(id) ON DELETE CASCADE,
  cr_number   text REFERENCES public.crs(cr_number) ON DELETE SET NULL,
  bucket      text NOT NULL CHECK (bucket IN ('dev', 'itpm', 'tester')),
  point_text  text NOT NULL,
  owner       text,
  state       text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed', 'carried')),
  opened_on   date NOT NULL,
  closed_on   date,
  source      text NOT NULL DEFAULT 'ai' CHECK (source IN ('ai', 'manual')),
  created_by  text,
  closed_by   text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sp_open ON public.scrum_points (state, bucket) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS idx_sp_cr   ON public.scrum_points (cr_number, opened_on DESC);
CREATE INDEX IF NOT EXISTS idx_sp_scrum ON public.scrum_points (scrum_id);

ALTER TABLE public.scrum_points ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.scrum_points TO service_role;

-- Tunable thresholds, so they can be adjusted after a few weeks of real
-- scrums without a release. Code falls back to the same defaults if a key
-- is missing (src/lib/scrum-settings.server.ts).
CREATE TABLE IF NOT EXISTS public.scrum_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  description text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);

ALTER TABLE public.scrum_settings ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.scrum_settings TO service_role;

INSERT INTO public.scrum_settings (key, value, description) VALUES
  ('reminder_lead_working_days',
   '{"dev_end_date":2,"sit_start_date":1,"uat_date":2,"uat_sign_off_date":2,"final_cr_observation_date":2,"prod_date":3}',
   'How many working days before each planner date a reminder is raised'),
  ('overdue_lookback_days', '30',
   'Overdue reminders older than this many calendar days are no longer listed'),
  ('slipping_days_by_size', '{"Small":3,"Medium":7,"Large":14}',
   'days_in_current_status above this (by CR size) flags the CR as slipping'),
  ('stuck_repeat_count', '3',
   'The same remark repeated across this many latest remarks flags the CR as stuck'),
  ('silent_days', '5',
   'No remark and no status change for this many days flags the CR as silent'),
  ('update_date_window', '{"max_future_days":90,"max_past_days":30}',
   'Update API rejects dates further than this from today'),
  ('remarks_max_length', '2000',
   'Update API cap on remarks / planner_remarks length')
ON CONFLICT (key) DO NOTHING;
