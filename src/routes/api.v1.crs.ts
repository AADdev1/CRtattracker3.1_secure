// GET /api/v1/crs — current CR state for the AI scrum service (read-only).
// Auth: X-Client-Id + X-Client-Secret (+ X-Access-Token when configured).
// See docs/ai-scrum-api.md.
import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/lib/api-http";

const notAllowed = methodNotAllowed("GET");

export const Route = createFileRoute("/api/v1/crs")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleAiRequest } = await import("@/lib/ai-api/handler.server");
        const { runGetCrs } = await import("@/lib/ai-api/endpoints.server");
        return handleAiRequest(request, { endpoint: "/api/v1/crs", scope: "read", run: runGetCrs });
      },
      POST: notAllowed,
      PUT: notAllowed,
      PATCH: notAllowed,
      DELETE: notAllowed,
    },
  },
});
