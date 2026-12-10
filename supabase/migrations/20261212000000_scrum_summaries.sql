-- After-scrum analysis ("Actionables"): what the after-scrum AI task
-- posts through POST /api/v1/scrum/summary — headline, what was
-- discussed, actionables (owner / action / due date), CR changes made,
-- points closed, still open, risks, needs-a-human. The Scrum page shows
-- it behind the "Actionables" button.
-- One row per scrum day and API client; posting again replaces it (every
-- call is also kept in ai_api_log). Service role only, like the other
-- scrum tables.
CREATE TABLE IF NOT EXISTS public.scrum_summaries (
  scrum_date  date        NOT NULL,
  client_id   text        NOT NULL,
  headline    text        NOT NULL,
  content     jsonb       NOT NULL,
  request_id  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scrum_date, client_id)
);

ALTER TABLE public.scrum_summaries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.scrum_summaries FROM anon, authenticated;
GRANT ALL ON public.scrum_summaries TO service_role;
