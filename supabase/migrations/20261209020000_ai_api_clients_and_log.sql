-- =========== AI service API: client credentials + full request log ===========
-- (AI Scrum Automation, Phase 0.4 and 1.2)
--
-- The AI service authenticates with its OWN credentials, separate from any
-- human login, so it is never affected by the single-session-per-user rule
-- that governs browser logins (user_management.current_session_id):
--   X-Client-Id:     <client_id>
--   X-Client-Secret: <password>            (stored as an scrypt hash only)
--   X-Access-Token:  <optional token>      (required only when configured;
--                                           stored as a SHA-256 hash, rotate
--                                           without touching id/secret)
-- Create or rotate clients with scripts/create-api-client.mjs, which prints
-- the SQL to run. No plaintext secret is ever stored.
CREATE TABLE IF NOT EXISTS public.api_clients (
  client_id                 text PRIMARY KEY
                            CHECK (client_id ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  display_name              text NOT NULL,
  secret_hash               text NOT NULL,
  access_token_hash         text,
  access_token_rotated_at   timestamptz,
  -- Which CR applications this client may read and write. Empty = none.
  allowed_applications      text[] NOT NULL DEFAULT '{}',
  -- 'read' for the fetch APIs, 'write' for the update/points APIs.
  scopes                    text[] NOT NULL DEFAULT '{read}',
  -- 'log_only': the update API validates and logs but changes nothing.
  -- 'live':     the update API writes. Flip only after the log-only week.
  write_mode                text NOT NULL DEFAULT 'log_only'
                            CHECK (write_mode IN ('log_only', 'live')),
  max_batch_crs             integer NOT NULL DEFAULT 50 CHECK (max_batch_crs BETWEEN 1 AND 500),
  max_update_calls_per_day  integer NOT NULL DEFAULT 5 CHECK (max_update_calls_per_day >= 1),
  is_active                 boolean NOT NULL DEFAULT true,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  last_used_at              timestamptz
);

ALTER TABLE public.api_clients ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.api_clients TO service_role;

-- Every AI API call, fetch and write, success, rejection or auth failure.
-- ai_api_log answers "what did the AI ask for and what was it told / what
-- did it send"; cr_field_history answers "what actually changed".
CREATE TABLE IF NOT EXISTS public.ai_api_log (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id        text NOT NULL,              -- as presented; '(none)' when missing
  endpoint         text NOT NULL,
  http_method      text NOT NULL,
  request_query    jsonb,
  request_body     jsonb,
  request_headers  jsonb,                      -- secrets and tokens redacted before insert
  response_body    jsonb,
  response_status  integer NOT NULL,
  idempotency_key  text,
  scrum_date       date,
  duration_ms      integer,
  request_id       uuid,                       -- matches cr_field_history.request_id
  called_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ail_client ON public.ai_api_log (client_id, called_at DESC);
CREATE INDEX IF NOT EXISTS idx_ail_scrum  ON public.ai_api_log (scrum_date, called_at DESC);
CREATE INDEX IF NOT EXISTS idx_ail_status ON public.ai_api_log (response_status, called_at DESC);
CREATE INDEX IF NOT EXISTS idx_ail_idem   ON public.ai_api_log (client_id, endpoint, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.ai_api_log ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.ai_api_log TO service_role;

-- Retention (run manually or from a scheduled job; NOT run here):
--   DELETE FROM public.ai_api_log WHERE called_at < now() - interval '12 months';
