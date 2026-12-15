# AI Scrum Automation — API and setup

Implements the "CR-360 AI Scrum Automation — History Triggers & API Spec".
Everything here is on branch `claude/ai-scrum-automation`.

## 1. Setup

1. **Run the migrations** (in order) in Supabase:
   - `20261209000000_workflow_status_code_form.sql` converts label-form statuses (`12 BRD Signed Off`) to the code form (`12_BRD Signed Off`). It runs before the history trigger exists, so the conversion is not logged as history.
   - `20261209010000_cr_field_history.sql` adds the history table and the trigger on `crs`, `cr_planner` and `deployment_schedule`.
   - `20261209020000_ai_api_clients_and_log.sql` adds `api_clients` and `ai_api_log`.
   - `20261209030000_holidays.sql` adds the `holidays` table, seeded with the 2026 dates. **Add the 2027 dates before plans reach 2027.**
   - `20261209040000_scrum.sql` adds `scrum_sessions`, `scrum_points` and `scrum_settings` (the thresholds).
   - `20261209050000_ai_apply_cr_updates.sql` adds the function that applies one update batch in a single transaction.
2. **Create the AI client.** Run:
   ```bash
   node scripts/create-api-client.mjs --client-id ai-scrum-bot --apps RAS --with-token
   ```
   Run the SQL it prints. Store the secret and token it shows (shown once) in the AI service's secret store.
3. The client starts in **`log_only`**: the update API validates and logs every call but changes nothing. After the review week, switch it on:
   ```sql
   update public.api_clients set write_mode = 'live' where client_id = 'ai-scrum-bot';
   ```
4. **Rotate credentials** without changing the client id:
   - Token: `--rotate-token`
   - Secret: `--rotate-secret`

## 2. Authentication

Every `/api/v1/*` call needs these headers:

```
X-Client-Id:     ai-scrum-bot
X-Client-Secret: <secret>
X-Access-Token:  <token>        # only required when a token is configured for the client
Accept:          application/json
```

- These credentials are separate from human logins, so the single-session rule never signs anyone out.
- Secrets are stored as PBKDF2 hashes and tokens as SHA-256 hashes.
- After 10 failed attempts in 15 minutes, that client id gets `429`.
- A client only sees and changes CRs in its `allowed_applications`. An out-of-scope CR is reported as "not found".

Every call is written to `ai_api_log`: fetch calls, writes, rejections and auth failures. Secret and token headers are stored as `[REDACTED]`.

## 3. Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/crs?cr_numbers=12345,12890` | Current state of specific CRs. A `CR` prefix is accepted. |
| GET | `/api/v1/crs?application=RAS&open_only=true` | Every (open) CR of an application |
| GET | `/api/v1/scrum/notes?date=YYYY-MM-DD` | That day's general notes (`notes_raw`, `notes_lines`) plus `cr_discussions: [{cr_number, text, by, at}]` — the per-CR Discussion Notes typed on the Scrum board (stored as remarks tagged `[Scrum YYYY-MM-DD]`). An empty day returns `200` with empty lists |
| GET | `/api/v1/scrum/agenda?bucket=all\|dev\|itpm\|tester` | Open points by bucket (the 10:30 agenda). Also at `/api/v1/scrum/pending` |
| GET | `/api/v1/reminders?state=all\|overdue\|due_today\|upcoming` | Milestone reminders |
| POST | `/api/v1/crs/update` | Batch CR updates, all-or-nothing |
| POST | `/api/v1/scrum/points` | Open and close points, mark the session processed |
| GET | `/api/v1/scrum/summary?date=YYYY-MM-DD` | This client's saved after-scrum analysis for the day (`summary: null` if none) |
| POST | `/api/v1/scrum/summary` | Save the after-scrum analysis (actionables etc.) shown behind the Scrum page's **Actionables** button |
| GET | `/api/v1/deployments?status=Planned\|Completed\|Cancelled\|all&application=` | Deployments with their CRs and tickets, plus candidates |
| POST | `/api/v1/deployments` | Create a Planned deployment; assign / unassign CRs and tickets |

### CR state

Each CR in the response carries the spec'd fields plus:

- `workflow_status`: always the code form. `workflow_status_label` is also returned.
- `planner`: includes `uat_sign_off_date`, `final_cr_observation_date`, `brd_demo_date` and `uat_demo_date`.
- `last_update`, `current_remark`, and `recent_remarks`: the last 3 from `cr_updates` and `cr_planner_remarks`, newest first.
- `days_since_last_remark` and `days_in_current_status`.
- `signals: { stuck, slipping, silent }`, using the thresholds in `scrum_settings`.

### Update payload

```json
{
  "source": "ai",
  "changed_by": "ai-scrum-bot",
  "scrum_date": "2026-12-09",
  "idempotency_key": "2026-12-09:<hash of notes>",
  "updates": [
    { "cr_number": "12345",
      "fields": { "workflow_status": "20_Released for UAT", "dev_end_date": "2026-12-08" },
      "remarks": "Dev completed a day late" }
  ]
}
```

- **Payload rules:**
  - `changed_by` must equal the client id.
  - `remarks` is required on every update and is written to `cr_updates`.
  - An update with no `fields` is allowed; it just records the remark.
- **Allowed fields.** Anything else gives `UNKNOWN_FIELD`, with a suggestion.
  - Status fields: `workflow_status`, `cr_size`, `is_dropped`, `deployment_stage`, `deployment_date`.
  - Planner fields: `dev_resource`, `dev_effort`, `dev_start_date`, `dev_end_date`, `sit_effort`, `sit_start_date`, `uat_date` (the SIT end date — the only accepted name; `sit_end_date` is rejected with a hint to use `uat_date`), `uat_sign_off_date`, `final_cr_observation_date`, `prod_date`, `brd_demo_date`, `uat_demo_date`, `planner_remarks`.
  - CSV-sourced fields: `title`, `application`, `department`, `lob`, `product`, `ba`, `itpm`, `severity`, the BRD and UAT sign-off dates, the planned dates and `expected_go_live_date`.
  - Other CR fields: `module_name`, `tester`, `assigned_team`, `assigned_user`, `hod`, `it_vertical_head`, `kom`, `kom_department` (text ≤ 500), `deployment_remarks`, `manual_notes` (text ≤ 2000), `testing_percentage` (number 0–100).
  - Never writable: `cr_number`, created/updated stamps, and hard drop (a hard-dropped CR is invisible to the API — `CR_NOT_FOUND`).
- **Effort recalculation:**
  - Setting an end date rewrites the effort (the start date counts as day 1; weekends and holidays are skipped).
  - Moving only the start date keeps the effort and moves the end date.
  - An end date with no start date is rejected.
  - Sending `dev_effort` / `sit_effort` (whole working days, 1–365) moves the end date to start + effort. Send the effort or the end date, not both (`CONFLICTING_FIELDS`); an effort with no start date is rejected.
- **Validation:**
  - Date order: dev start ≤ dev end ≤ SIT start ≤ SIT end ≤ prod.
  - Dates must fall within 90 days ahead and 30 days back.
  - No backwards moves out of 28/29.
  - No drop statuses, and no `is_dropped: true`.
  - On a dropped CR, nothing changes unless the same update sends `is_dropped: false` (restores the CR; other fields may change alongside).
  - The CR must have a BA or ITPM.
  - Only the four manual deployment stages are accepted.
  - `deployment_date` and `prod_date` must be Planned deployment dates for the CR's application.
  - Text limits: remarks ≤ 2000 characters, other text ≤ 500 (deployment_remarks / manual_notes ≤ 2000).
  - Numbers must be JSON numbers in range (`OUT_OF_RANGE` otherwise).
  - At most 50 CRs per call, and 5 accepted calls per day by default.
- **Responses:**
  - `200 {status:"applied", applied, history_rows_written, changes}`
  - `200 {status:"log_only", would_apply, changes}`
  - `422 {status:"rejected", applied:0, errors:[{cr_number, field, value, code, message}]}`
  - `409` if a CR changed between the read and the write.
  - `429` when the daily cap is reached.
- **Idempotency:**
  - Resending an accepted batch's key returns the first result with `idempotent_replay: true`.
  - Rejected batches are not replayed, so a corrected retry with the same key goes through.

### Points payload

```json
{ "source": "ai", "changed_by": "ai-scrum-bot", "scrum_date": "2026-12-09",
  "open":  [ { "cr_number": "12345", "bucket": "dev", "point_text": "Share unit test results", "owner": "R1" } ],
  "close": [ { "id": "<point id from the agenda>" } ],
  "mark_processed": true }
```

## 4. History

`cr_field_history` gets one row per changed field. Each row records:

- `changed_by`
- `change_source`: `ai`, `manual`, `csv_import`, `system` or `unknown`
- `scrum_date`, and `request_id` (which matches the row in `ai_api_log`)

Where the values come from:

- **AI writes** set them inside `ai_apply_cr_updates`.
- **App writes** send `x-cr360-changed-by` / `x-cr360-change-source` headers through `src/lib/audited-db.server.ts`. This covers the status dialog, CR size/notes/drop, CR Planner and CSV import.
- **Deployment module writes** are not converted yet and show up as `unknown`.

## 5. Scrum page (`/scrum`)

- **Calendar:** days with a scrum are underlined.
- **Day view:** Reminders (today only), Agenda by bucket, Notes, Actions taken (the history filtered on that scrum date), and Carried forward.
- **Notes** can be edited only on the day itself.
- **Delay reasons** are written to `cr_updates` as `[Scrum YYYY-MM-DD] …`. They do not clear the reminder; only a date change or a status move does.
- **Who can do what:** PMO, ITPM and BA can write; Admin can view; Testers do not see the page.

### Deployment planning

`GET /api/v1/deployments` (scope `read`) returns the client's applications only:

- `deployments`: `deployment_name`, `application`, `deployment_date`, `status`, `remarks`, `crs` (number, title, status, stage) and `tickets` (number, title, application, priority, status, assigned_to, target_date).
- `candidates.crs`: CRs that can still be planned (not dropped, not on a deployment, not deployed/closed).
- `candidates.tickets`: open production support tickets not on a deployment (`null` if tickets aren't set up).

`POST /api/v1/deployments` (scope `write`) — one plan per call, all or nothing:

```json
{ "changed_by": "claude-scrum", "action": "create",
  "application": "SAS", "deployment_date": "2026-12-23", "schedule_remarks": "Hotfix train",
  "cr_numbers": ["12345"], "ticket_numbers": ["INC-2002"],
  "remarks": "UAT signed off; fix ready" }
```

- `action`:
  - `create` — new Planned deployment for `application` + `deployment_date` (the name `DEP-YYYY-NNN` is generated). CRs and tickets are optional.
  - `assign` / `unassign` — needs `deployment_name` and at least one CR or ticket.
- `remarks` is required; it's written to each CR's updates (`[Deployment] Added to …`) and each ticket's remarks.
- Same rules as the Deployment Planning screen. Error codes: `OUT_OF_SCOPE`, `INVALID_DATE`, `DATE_OUT_OF_WINDOW` (today … 90 days), `SCHEDULE_EXISTS` (same application + date already Planned — use `assign`), `SCHEDULE_NOT_FOUND`, `SCHEDULE_LOCKED` (not Planned), `CR_NOT_FOUND`, `CR_DROPPED`, `CR_CLOSED`, `CR_UNOWNED`, `WRONG_APPLICATION`, `ALREADY_ASSIGNED`, `NOT_ASSIGNED`, `TICKET_NOT_FOUND`, `TICKET_CLOSED`, `REMARKS_REQUIRED`.
- Completing, cancelling or re-dating a deployment stays a human action.
- Log-only clients get `{status:"log_only", would_apply}`; live clients `{status:"applied", deployment_name, crs_changed, tickets_changed}`. History rows carry `change_source = 'ai'`.
- Counts toward the client's daily call cap; `idempotency_key` replays like the update API.

### After-scrum summary ("Actionables")

`POST /api/v1/scrum/summary` (scope `write`) saves the analysis the after-scrum task writes. The Scrum page shows it behind the **Actionables** button for that day. There is one per day per client: posting again replaces it, and every call stays in `ai_api_log`.

```json
{ "source": "ai", "changed_by": "claude-scrum", "scrum_date": "2026-12-10",
  "idempotency_key": "2026-12-10:after-scrum-summary",
  "headline": "Scrum summary 2026-12-10 — 6 CRs discussed · 4 points closed · 7 actions · 2 CR updates (applied)",
  "discussed":     [ { "cr_number": "12345", "text": "Dev end moved to 15-Dec: vendor API change" },
                     { "ticket_number": "INC-2002", "text": "RCA pending from infra" } ],
  "actionables":   [ { "action": "Share unit test results", "owner": "Ravi", "due_date": "2026-12-12",
                       "cr_number": "12345", "bucket": "dev", "team": "dev" } ],
  "cr_changes":    [ { "cr_number": "12345", "field": "dev_end_date", "old_value": "2026-12-10", "new_value": "2026-12-15" } ],
  "closed_points": [ { "cr_number": "12345", "text": "Is the build ready for SIT?" } ],
  "still_open":    [ "Dev 2 · ITPM 3 · Tester 1" ],
  "risks":         [ "Vendor API change may push SIT by a week" ],
  "needs_human":   [ "Note says 'move UAT' but gives no date for CR 12345" ],
  "failed_calls":  [] }
```

- **Required:** `headline` (at most 300 characters). Every list is optional (default `[]`).
- **Item fields:**
  - `actionables`: `action` (required, ≤ 500), `owner`, `due_date` (YYYY-MM-DD), `cr_number`, `ticket_number`, `bucket` (`dev` / `itpm` / `tester`), `team` (`dev` / `qa` / `itpm`: the table it goes in on the page, chosen by the AI from the scrum text; when missing, the page guesses from the owner's name in `scrum_settings.team_roster`, then from `bucket`).
  - `discussed` and `closed_points`: `text` (required, ≤ 1000) plus `cr_number` / `ticket_number`.
  - `cr_changes`: `cr_number`, `field`, `old_value`, `new_value`.
  - String lists: at most 50 items of ≤ 500 characters each.
- **CR numbers:** every CR must belong to one of the client's applications (`CR_NOT_FOUND` otherwise). A `CR` prefix is accepted and stripped.
- **`scrum_date`:** today, or up to 30 days back (`DATE_OUT_OF_WINDOW`).
- **Unknown properties:** rejected with `INVALID_PAYLOAD`.
- **Error codes:** `INVALID_PAYLOAD`, `INVALID_DATE`, `DATE_OUT_OF_WINDOW`, `TEXT_TOO_LONG`, `ENUM_MISMATCH`, `CR_NOT_FOUND`.
- **Responses:**
  - live client: `200 {status:"applied", scrum_date, saved_at, replaced, saved:{discussed, actionables, cr_changes, closed_points}}`
  - log-only client: `200 {status:"log_only", would_save}`, and nothing is stored
  - `503` until the 12-Dec SQL has been run
- **Limits:** counts toward the daily cap like the other writes; the `idempotency_key` replays.

