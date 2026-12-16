-- =========== staff_role: add 'Business User' ===========
-- Business team members who review UAT test results and raise
-- observations on them. Scoped by user_management.spoc_applications:
-- a Business User only sees CRs whose application is on that list.
-- Own migration file — Postgres can't use a newly added enum value in the
-- same transaction that adds it.
ALTER TYPE public.staff_role ADD VALUE IF NOT EXISTS 'Business User';
