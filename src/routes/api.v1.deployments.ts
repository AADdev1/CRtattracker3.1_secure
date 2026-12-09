// GET  /api/v1/deployments — deployment schedules with their CRs and tickets, plus candidates.
// POST /api/v1/deployments — create a Planned deployment, or assign / unassign CRs and tickets.
// Auth: X-Client-Id + X-Client-Secret (+ X-Access-Token when configured).
// See docs/ai-scrum-api.md.
import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/lib/api-http";

const notAllowed = methodNotAllowed("GET, POST");

export const Route = createFileRoute("/api/v1/deployments")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleAiRequest } = await import("@/lib/ai-api/handler.server");
        const { runGetDeployments } = await import("@/lib/ai-api/deployments.server");
        return handleAiRequest(request, {
          endpoint: "/api/v1/deployments",
          scope: "read",
          run: runGetDeployments,
        });
      },
      POST: async ({ request }) => {
        const { handleAiRequest } = await import("@/lib/ai-api/handler.server");
        const { runPostDeployments } = await import("@/lib/ai-api/deployments.server");
        return handleAiRequest(request, {
          endpoint: "/api/v1/deployments",
          scope: "write",
          run: runPostDeployments,
        });
      },
      PUT: notAllowed,
      PATCH: notAllowed,
      DELETE: notAllowed,
    },
  },
});
