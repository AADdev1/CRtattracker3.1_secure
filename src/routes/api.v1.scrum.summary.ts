// GET  /api/v1/scrum/summary?date=YYYY-MM-DD — this client's after-scrum analysis for a day.
// POST /api/v1/scrum/summary — save (replace) the after-scrum analysis: discussed,
//      actionables, CR changes, closed points, risks… Shown behind the Scrum
//      page's "Actionables" button.
// Auth: X-Client-Id + X-Client-Secret (+ X-Access-Token when configured).
// See docs/ai-scrum-api.md.
import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/lib/api-http";

const notAllowed = methodNotAllowed("GET, POST");

export const Route = createFileRoute("/api/v1/scrum/summary")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleAiRequest } = await import("@/lib/ai-api/handler.server");
        const { runGetSummary } = await import("@/lib/ai-api/summary.server");
        return handleAiRequest(request, {
          endpoint: "/api/v1/scrum/summary",
          scope: "read",
          run: runGetSummary,
        });
      },
      POST: async ({ request }) => {
        const { handleAiRequest } = await import("@/lib/ai-api/handler.server");
        const { runPostSummary } = await import("@/lib/ai-api/summary.server");
        return handleAiRequest(request, {
          endpoint: "/api/v1/scrum/summary",
          scope: "write",
          run: runPostSummary,
        });
      },
      PUT: notAllowed,
      PATCH: notAllowed,
      DELETE: notAllowed,
    },
  },
});
