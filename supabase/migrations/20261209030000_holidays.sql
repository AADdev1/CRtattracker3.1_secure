-- =========== Holiday master (AI Scrum Automation, Phase 1.4) ===========
-- Working-day maths (CR Planner end dates, the update API's effort
-- recalculation, reminder lead times) skips weekends and these dates.
-- Server code merges this table with the hardcoded 2026 list in
-- src/lib/working-days.ts, so the table can be maintained without a
-- release. Add 2027 (and later) dates here BEFORE plans run into 2027.
CREATE TABLE IF NOT EXISTS public.holidays (
  holiday_date  date PRIMARY KEY,
  name          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.holidays ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.holidays TO service_role;

INSERT INTO public.holidays (holiday_date, name) VALUES
  ('2026-09-14', 'Ganesh Chaturthi'),
  ('2026-10-02', 'Gandhi Jayanti'),
  ('2026-10-20', 'Dussehra'),
  ('2026-11-10', 'Diwali'),
  ('2026-12-25', 'Christmas')
ON CONFLICT (holiday_date) DO NOTHING;
