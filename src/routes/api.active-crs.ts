// GET /api/active-crs — REST endpoint returning the CR numbers of every
// active Change Request the caller is allowed to see.
//
// "Active" uses the same definition the rest of the app already applies
// to CR Planner / Deployment Planning eligibility:
//   • not manually dropped (crs.is_dropped false or NULL), and
//   • workflow_status is not a terminal/closed status (Deployed in
//     Production, Tech Go Deployed in Production, Live and Closed, Issue
//     in Production — see DEPLOYMENT_TERMINAL_WORKFLOW_STATUSES).
//
// Visibility matches the CR Repository (getScopedCrs): Admin and PMO see
// every CR; BA/ITPM see only CRs where they are the named BA/ITPM.
//
// Written to the TAGIC API guidelines (section 4): standard Bearer JWT
// in the Authorization header — get one from POST /api/auth/token with
// the same email/password used to log in to the app (or reuse the app's
// own session token), GET only with 405 for any other method, 406 when the
// Accept header rules out JSON, a forced application/json content type,
// proper 401/403 status codes and generic error messages with no
// internal detail.
import { createFileRoute } from "@tanstack/react-router";
import { requireSessionUser, assertHasRoleOrAdmin } from "@/lib/gate.functions";
import { loadScopedCrs } from "@/lib/scoped-data.functions";
import { DEPLOYMENT_TERMINAL_WORKFLOW_STATUSES } from "@/lib/deployment.functions";
import { acceptsJson, json, methodNotAllowed, notAcceptable } from "@/lib/api-http";

const notGet = methodNotAllowed("GET");

export const Route = createFileRoute("/api/active-crs")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (!acceptsJson(request)) return notAcceptable();

        let session: Awaited<ReturnType<typeof requireSessionUser>>;
        try {
          session = await requireSessionUser();
        } catch {
          return json(401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
        }
        try {
          assertHasRoleOrAdmin(session);
        } catch {
          return json(403, { error: "Forbidden" });
        }

        try {
          const { userName, isAdmin, role, spocApplications } = session;
          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          const seesAllCrs = isAdmin || role === "PMO";
          const scoped = await loadScopedCrs(
            supabaseAdmin,
            userName,
            seesAllCrs,
            spocApplications,
            role,
            undefined,
            { excludeDropped: true },
          );

          const crNumbers = scoped
            .map((s) => s.row)
            .filter(
              (cr) =>
                !cr.workflow_status ||
                !DEPLOYMENT_TERMINAL_WORKFLOW_STATUSES.has(cr.workflow_status),
            )
            .map((cr) => cr.cr_number)
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

          return json(200, { count: crNumbers.length, crNumbers });
        } catch (error) {
          console.error(error);
          return json(500, { error: "Internal Server Error" });
        }
      },
      POST: notGet,
      PUT: notGet,
      PATCH: notGet,
      DELETE: notGet,
    },
  },
});
