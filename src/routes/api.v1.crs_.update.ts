// POST /api/v1/crs/update — batch CR field updates from the AI scrum service (all-or-nothing).
// Auth: X-Client-Id + X-Client-Secret (+ X-Access-Token when configured).
// See docs/ai-scrum-api.md.
import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/lib/api-http";

const notAllowed = methodNotAllowed("POST");

export const Route = createFileRoute("/api/v1/crs_/update")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { handleAiRequest } = await import("@/lib/ai-api/handler.server");
        const { runCrUpdate } = await import("@/lib/ai-api/update.server");
        return handleAiRequest(request, {
          endpoint: "/api/v1/crs/update",
          scope: "write",
          run: runCrUpdate,
        });
      },
      GET: notAllowed,
      PUT: notAllowed,
      PATCH: notAllowed,
      DELETE: notAllowed,
    },
  },
});
