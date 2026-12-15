-- =====================================================================
-- Scrum Actionables: who is in which team (Dev / QA / ITPM)
-- 15-Dec-2026 · OPTIONAL — the app already uses these same names when
-- this row is missing. Running it only makes the list editable in SQL.
--
-- The AI decides each actionable's team from the scrum text. This list
-- is only the fallback for older summaries that have no team from the AI.
-- Safe to run more than once: an existing list is left as it is.
-- =====================================================================

INSERT INTO public.scrum_settings (key, value, description)
VALUES (
  'team_roster',
  '{"dev":["Rahul","Prashant","Gaurav","Anita"],"qa":["Rachana"],"itpm":["Darshit"]}',
  'Who is in which team, for the Dev / QA / ITPM tables in the Actionables pop-up'
)
ON CONFLICT (key) DO NOTHING;

-- Check: should return one row.
SELECT key, value FROM public.scrum_settings WHERE key = 'team_roster';
