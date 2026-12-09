-- Scrum board daily snapshot: what each CR's row looked like on a scrum
-- day (status, stage, stage start/end, next phase, owners, reminders), so a
-- past day shows the board as it was that day rather than today's values.
-- Written by the app while that day is "today" (latest view of the day
-- wins); never changed afterwards. Service role only, like the other
-- scrum tables.
CREATE TABLE IF NOT EXISTS public.scrum_board_snapshots (
  scrum_date  date        NOT NULL,
  cr_number   text        NOT NULL,
  row_data    jsonb       NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scrum_date, cr_number)
);

ALTER TABLE public.scrum_board_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.scrum_board_snapshots FROM anon, authenticated;
GRANT ALL ON public.scrum_board_snapshots TO service_role;
