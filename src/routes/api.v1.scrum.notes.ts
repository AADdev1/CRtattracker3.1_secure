// GET /api/v1/scrum/notes?date=YYYY-MM-DD — the notes typed during that day's scrum.
// Auth: X-Client-Id + X-Client-Secret (+ X-Access-Token when configured).
// See docs/ai-scrum-api.md.
import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/lib/api-http";

const notAllowed = methodNotAllowed("GET");

export const Route = createFileRoute("/api/v1/scrum/notes")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleAiRequest } = await import("@/lib/ai-api/handler.server");
        const { runGetNotes } = await import("@/lib/ai-api/endpoints.server");
        return handleAiRequest(request, {
          endpoint: "/api/v1/scrum/notes",
          scope: "read",
          run: runGetNotes,
        });
      },
      POST: notAllowed,
      PUT: notAllowed,
      PATCH: notAllowed,
      DELETE: notAllowed,
    },
  },
});
