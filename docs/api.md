# Kpisavvy REST API

The API uses the **same email and password you log in to Kpisavvy with**.
You exchange them once for a short-lived access token, then send that token
with each API call.

| Endpoint | Purpose |
|---|---|
| `POST /api/auth/token` | Log in with your Kpisavvy email/password → access token |
| `GET /api/active-crs` | CR numbers of all active CRs you can see |

```bash
APP_URL="https://<your-app-host>"   # the deployed Kpisavvy URL
```

---

## `POST /api/auth/token`

Checks the credentials exactly like the app's login screen does:

- same user store (the Supabase Auth users you log in with),
- same lockout: **5 wrong passwords within 15 minutes locks the account for
  15 minutes** — shared with the login screen,
- and the account must exist and be **active in User Management**.

> **One session per user.** Kpisavvy allows only one active session per
> account. Getting an API token is a login, so it **ends that user's session
> in the browser** (and logging in to the browser again makes the API token
> stop working with `401`). For scripts or integrations, use a dedicated
> account rather than a person's own login.

```bash
curl -s -X POST "$APP_URL/api/auth/token" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -d '{"email":"you@example.com","password":"<your Kpisavvy password>"}'
```

**200 OK**

```json
{
  "token_type": "Bearer",
  "access_token": "eyJhbGciOi...",
  "expires_in": 3600,
  "refresh_token": "..."
}
```

| Status | When |
|---|---|
| 200 | Credentials accepted — use `access_token` |
| 400 | Body isn't valid JSON, or email/password missing |
| 401 | Wrong email or password |
| 403 | Correct password, but the account is inactive or not in User Management |
| 405 | Any method other than POST |
| 406 | `Accept` header doesn't allow `application/json` |
| 413 | Body larger than 4 KB |
| 415 | `Content-Type` isn't `application/json` |
| 429 | Locked out after too many failed attempts (`Retry-After` header = seconds) |

> Never put the password in the URL or a query string — always in the JSON
> body over HTTPS. Don't commit scripts containing real passwords.

---

## `GET /api/active-crs`

Returns the CR numbers of every **active** Change Request you can see.

- **Active** = not marked dropped **and** workflow status is not a closed one
  (28 Deployed in Production, 28 Tech Go Deployed in Production,
  29 Live and Closed, 30 Issue in Production).
- **Visibility** is the same as the CR Repository: Admin and PMO see every CR;
  BA/ITPM see only CRs where they are the named BA/ITPM.

```bash
curl -s "$APP_URL/api/active-crs" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/json"
```

**200 OK**

```json
{ "count": 3, "crNumbers": ["1001", "1002", "1010"] }
```

| Status | When |
|---|---|
| 200 | Success |
| 401 | Missing, invalid or expired token, or the session was ended by a newer login (`WWW-Authenticate: Bearer`) |
| 403 | Account has no role and is not Admin |
| 405 | Any method other than GET |
| 406 | `Accept` header doesn't allow `application/json` |
| 500 | Unexpected server error (details are logged, not returned) |

---

## Complete example (login + fetch in one go)

Needs `jq`. The password is read from the `KPI_PASSWORD` environment variable
so it isn't typed into the command or saved in shell history.

```bash
APP_URL="https://<your-app-host>"
KPI_EMAIL="you@example.com"
read -rs -p "Password: " KPI_PASSWORD; echo

TOKEN=$(jq -n --arg e "$KPI_EMAIL" --arg p "$KPI_PASSWORD" '{email:$e,password:$p}' \
  | curl -s -X POST "$APP_URL/api/auth/token" \
      -H "Content-Type: application/json" -d @- \
  | jq -r .access_token)

curl -s "$APP_URL/api/active-crs" -H "Authorization: Bearer $TOKEN" | jq -r '.crNumbers[]'
```

Tokens expire after `expires_in` seconds (1 hour by default). When a call
returns `401`, log in again to get a new token.

All responses are `application/json` with `Cache-Control: no-store`.
Source: `src/routes/api.auth.token.ts`, `src/routes/api.active-crs.ts`.
