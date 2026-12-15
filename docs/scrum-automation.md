# Scrum automation: how it works

Two scheduled Claude tasks run every working day around the 10:30 scrum.
They read the CR-360 app (Kpisavvy) and prepare the points to discuss
before the scrum. Afterwards they turn the scrum notes into closed points,
new actions, agreed CR updates, and a summary on the Scrum page behind
the **Actionables** button.

Nobody has to start anything. The team runs the scrum and types notes as
usual.

## The day at a glance (India time, Mon–Fri)

| Time | Who | What happens |
|---|---|---|
| 08:43 | **Morning scrum prep** task | Reads every open SAS CR, the reminders, yesterday's notes, open points and planned deployments. Adds today's **Points to Discuss** to the Scrum page. Sends a phone notification with the agenda. |
| 10:30 | The team | Runs the scrum on the Scrum page. Types general notes and per-CR **Discussion Notes**. Closes points by hand as usual. |
| 11:43 | **After-scrum summary** task | Reads today's notes. Closes the points that were answered, adds action points, updates CRs where the notes give a clear new value, and marks the scrum processed. Saves the analysis and sends a phone notification with the summary. |
| Any time after | Anyone on the Scrum page | Clicks **Actionables** at the top right to see that day's analysis. |

## What each task does

### 1. Morning scrum prep (08:43)

It reads:
- the open SAS CRs, with their status, stage, planner dates, latest remarks and signals (stuck, slipping, silent)
- milestone reminders: overdue, due today and upcoming
- points already open, so it doesn't repeat them
- the previous working day's notes and CR discussions, for promised follow-ups
- planned deployments and the CRs and tickets that could go on them

It adds points such as *"Dev end was 25-Nov, status still 18B_Release to
SIT — reason and new dates?"*. Each point goes into the Dev, Tester or
ITPM bucket and names an owner where known. It adds at most 3 points per
CR and 40 in total, and every point must come from real data.

It never closes points, changes CRs or touches deployments.

### 2. After-scrum summary (11:43)

It reads today's notes and discussions, the open points, and the current
state of every CR mentioned. Then it:

1. **Updates CRs**, but only when the notes state the new value plainly,
   for example *"dev end moved to 15-Dec"* or *"UAT signed off today"*.
   Vague talk such as *"may slip"* becomes an action point instead.
   - **It may change:** planner dates (dev, SIT, UAT, demos, sign-off), dev resource, testing %, planner remarks, and status.
   - **It never changes:** drop / hard drop, CR size, deployment or prod dates, deployment stage, title, application, BA / ITPM, or any CSV field.
2. **Closes** the points the scrum clearly answered. Points that were discussed but are still pending stay open.
3. **Adds action points** in the form "who to do what by when", and
   decides from the text whether each one is **Dev**, **QA** or **ITPM**
   work (see the next section).
4. **Marks the scrum processed.**
5. **Saves the analysis** for the Actionables button.

If no notes were typed, it changes nothing and says so in its
notification.

## The Actionables button

It's at the top right of the Scrum page. The number on it is the count of
actionables for the selected day. Pick a past day on the calendar to see
that day's analysis.

The pop-up shows:
- **Headline:** CRs discussed · points closed · actions · CR updates.
- **Actionables, in three tables:**
  - **Dev:** development work (coding, fixes, builds, unit tests). Team: Rahul, Prashant, Gaurav, Anita.
  - **QA:** testing work (test cases, SIT / UAT test runs, test results, retests). Team: Rachana.
  - **ITPM:** anything that is not Dev or QA (dates, business follow-ups, demos, sign-offs, deployments). Team: Darshit.

  Each row shows the action, owner, due date (red when overdue), and CR or ticket.
- **Discussed:** one line per CR or ticket.
- **CR changes made:** field, old value → new value.
- **Points closed.**
- **Needs a human** (yellow box): anything the AI couldn't act on, such as an unclear CR, a rejected update, or a missing date or owner.
- **Risks / blockers** and **Still open.**

**Copy** puts the whole summary on the clipboard as plain text for
WhatsApp or email. **Refresh** checks for a newer version. Clicking a CR
number opens its details.

If the pop-up says *"No analysis for this day yet"*, the after-scrum task
hasn't run yet, or it found no notes.

### How the AI picks Dev, QA or ITPM

The AI reads what each action is about and who has to do the next step,
then puts it in a table. It goes by the work, not just the name. For
example, *"Rahul to retest the defect"* goes to QA, because it's testing
work. An owner the AI doesn't know, like *"R1 to fix the login bug"*,
goes to Dev because it's coding work. When it can't tell, it uses ITPM.

Summaries saved before 15-Dec-2026 have no team from the AI. For those,
the page uses the owner's name: names on the team list go to their team,
and everyone else goes by the old bucket (Dev, Tester or ITPM).

## Safety rules

- **Strict checks.** Every change the AI sends is validated: date order
  (dev ≤ SIT ≤ UAT ≤ prod), working days and holidays, dates no more than
  90 days ahead or 30 days back, no backward status moves, and no drops.
  A rejected change is listed under "Needs a human"; it's never forced
  through.
- **Its own client.** It works through the API client `claude-scrum`,
  which only sees **SAS** CRs. It has no human login, so nobody gets
  signed out.
- **Everything is traceable.** Each field it changes is written to the CR
  history with `changed_by = claude-scrum` and source `ai`, tagged with
  the scrum date. Every API call is logged in `ai_api_log`, with the
  secret shown as `[REDACTED]`.
- **No double writes.** Each step has a key such as
  `2026-12-11:morning-prep`. If a task runs twice, the second run gets
  the first result back and writes nothing new.
- **Daily limit.** Each kind of write is limited to 5 accepted calls per
  day.
- **Review mode.** In `log_only` mode the AI checks and logs everything
  but saves nothing. Use it to pause writes without stopping the tasks.

## Where things are set up

| What | Where | Value |
|---|---|---|
| App | Vercel, branch `main` | https://kpisavvy.vercel.app |
| API client | Supabase `api_clients` | `claude-scrum`, SAS only, scopes read and write, mode `live` |
| Client secret | Claude cloud environment **"CR-360 scrum automation"**, under Network secrets | Host `kpisavvy.vercel.app`, header `X-Client-Secret`, no prefix |
| Network | Same environment, allowed hosts | `kpisavvy.vercel.app` |
| Scheduled tasks | Claude scheduled tasks | **CR-360 morning scrum prep** (08:43) and **CR-360 after-scrum summary** (11:43), Mon–Fri, a fresh session each run, phone notification on |
| Task prompts | `docs/ai-scrum-scheduled-prompts.md` | The exact text of both prompts |
| API reference | `docs/ai-scrum-api.md` | Every endpoint, field and error code |

The secret exists **only** in the "CR-360 scrum automation" environment.
A Claude chat or task in any other environment, such as **Default**, gets
`401 Unauthorized` from the API. That's expected, not a fault.

## Common jobs

- **Pause the AI's writes but keep the reports:**
  ```sql
  update public.api_clients set write_mode = 'log_only' where client_id = 'claude-scrum';
  ```
  Use `'live'` to turn writes back on.
- **Stop a task completely:** ask Claude to pause or delete the
  scheduled task by name.
- **Change a time:** ask Claude to change the task's schedule. Keep
  `CRON_TZ=Asia/Kolkata`. The after-scrum time must be after the notes
  are usually typed.
- **Run a task now** (for example after typing late notes): ask Claude to
  run the scheduled task now. Each after-scrum run saves a fresh analysis
  that replaces the earlier one, up to 5 saves a day.
- **Change what the AI does:** edit the prompt in
  `docs/ai-scrum-scheduled-prompts.md`, then ask Claude to update the
  matching scheduled task with the same text.
- **Someone joins or leaves a team:** change the names in the TEAMS
  part of the after-scrum prompt in `docs/ai-scrum-scheduled-prompts.md`,
  and ask Claude to update the scheduled task. To change the names the
  page falls back on for older summaries, run this in Supabase (it
  replaces the whole list):
  ```sql
  insert into public.scrum_settings (key, value, description)
  values ('team_roster',
          '{"dev":["Rahul","Prashant","Gaurav","Anita"],"qa":["Rachana"],"itpm":["Darshit"]}',
          'Who is in which team, for the Actionables tables')
  on conflict (key) do update set value = excluded.value, updated_at = now();
  ```
- **Rotate the secret:**
  1. Run `node scripts/create-api-client.mjs --client-id claude-scrum --rotate-secret`.
  2. Run the SQL it prints.
  3. Replace the network secret in the "CR-360 scrum automation" environment.
- **See what the AI changed:** in the app, open *Actions taken* on the Scrum page for that day, which lists every field change tagged with the scrum date. In Supabase, query `cr_field_history` where `changed_by = 'claude-scrum'`.

## When something goes wrong

| The report or screen says | Meaning | Fix |
|---|---|---|
| "credentials rejected" or `401` | No secret, or the wrong one, was sent | Check that the network secret in "CR-360 scrum automation" is the current client secret, and that the task runs in that environment. |
| `403` "host not allowed" | The environment doesn't allow the app's host | Add `kpisavvy.vercel.app` to that environment's allowed hosts. |
| "No scrum notes captured" | The after-scrum task found no notes | Type the notes, then run the task again. |
| `429` / "Daily limit reached" | Too many writes today | Wait until tomorrow, or raise `max_update_calls_per_day` for `claude-scrum`. |
| `422` with error codes | A change broke a rule | It shows under "Needs a human"; fix it by hand. See `docs/ai-scrum-api.md` for the codes. |
| Actionables says "not set up" | The `scrum_summaries` table is missing | Run `supabase/migrations/20261212000000_scrum_summaries.sql`. |

## Known limits

- **Holidays:** the tasks run Monday to Friday, including holidays. On a
  holiday the morning task still adds points, and the after-scrum task
  finds no notes and stops.
- **Ticket discussions:** notes typed against production support
  tickets on the Scrum page aren't sent through the API yet. Only CR
  discussions and general notes are, so the after-scrum task can't see
  ticket discussions.
- **SAS only:** the client covers SAS CRs. Adding another application
  means updating `allowed_applications` and the prompts' `application=`
  filter.

## For developers

| Part | Files |
|---|---|
| API endpoints | `src/routes/api.v1.*.ts` → `src/lib/ai-api/*.server.ts` (auth, logging, idempotency and caps in `handler.server.ts` and `update.server.ts`) |
| After-scrum summary API | `src/lib/ai-api/summary.server.ts`, with the shared shape and validation in `src/lib/scrum-summary.ts` |
| Actionables button and pop-up | `src/components/scrum-actionables.tsx`; server function `getScrumSummary` in `src/lib/scrum.functions.ts` |
| Scrum page | `src/routes/scrum.tsx` |
| Database | `scrum_sessions`, `scrum_points`, `scrum_summaries`, `api_clients`, `ai_api_log`, `cr_field_history`. Migrations `20261209*` to `20261212000000` in `supabase/migrations/`. |

Since the hard-drop migration, `crs` is a view over the table
`crs_all`. Any column change to CRs must be made on `crs_all`, and the
`crs` view re-created afterwards.
