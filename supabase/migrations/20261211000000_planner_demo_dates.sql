-- CR Planner: BRD demo date and UAT demo date.
-- Plain dates on the planner row, editable on the CR Planner screen and
-- through the AI update API (brd_demo_date / uat_demo_date). They raise
-- reminders like the other planner dates (upcoming / due today / overdue).
-- Changes are logged by the existing cr_planner history trigger.
ALTER TABLE public.cr_planner ADD COLUMN IF NOT EXISTS brd_demo_date date;
ALTER TABLE public.cr_planner ADD COLUMN IF NOT EXISTS uat_demo_date date;
