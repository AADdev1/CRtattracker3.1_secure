// GET /api/v1/scrum/pending?bucket=all — alias of /api/v1/scrum/agenda (the spec uses both names).
// Auth: X-Client-Id + X-Client-Secret (+ X-Access-Token when configured).
// See docs/ai-scrum-api.md.
import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/lib/api-http";

const notAllowed = methodNotAllowed("GET");

export const Route = createFileRoute("/api/v1/scrum/pending")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleAiRequest } = await import("@/lib/ai-api/handler.server");
        const { runGetAgenda } = await import("@/lib/ai-api/endpoints.server");
        return handleAiRequest(request, {
          endpoint: "/api/v1/scrum/pending",
          scope: "read",
          run: runGetAgenda,
        });
      },
      POST: notAllowed,
      PUT: notAllowed,
      PATCH: notAllowed,
      DELETE: notAllowed,
    },
  },
});
