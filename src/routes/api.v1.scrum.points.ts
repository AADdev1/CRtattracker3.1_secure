// POST /api/v1/scrum/points — the AI opens/closes scrum points and marks the session processed.
// Auth: X-Client-Id + X-Client-Secret (+ X-Access-Token when configured).
// See docs/ai-scrum-api.md.
import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/lib/api-http";

const notAllowed = methodNotAllowed("POST");

export const Route = createFileRoute("/api/v1/scrum/points")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleAiRequest } = await import("@/lib/ai-api/handler.server");
        const { runScrumPoints } = await import("@/lib/ai-api/points.server");
        return handleAiRequest(request, {
          endpoint: "/api/v1/scrum/points",
          scope: "write",
          run: runScrumPoints,
        });
      },
      GET: notAllowed,
      PUT: notAllowed,
      PATCH: notAllowed,
      DELETE: notAllowed,
    },
  },
});
