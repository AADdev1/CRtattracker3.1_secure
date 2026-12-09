// GET /api/v1/reminders — upcoming, due-today and overdue milestone reminders.
// Auth: X-Client-Id + X-Client-Secret (+ X-Access-Token when configured).
// See docs/ai-scrum-api.md.
import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/lib/api-http";

const notAllowed = methodNotAllowed("GET");

export const Route = createFileRoute("/api/v1/reminders")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleAiRequest } = await import("@/lib/ai-api/handler.server");
        const { runGetReminders } = await import("@/lib/ai-api/endpoints.server");
        return handleAiRequest(request, {
          endpoint: "/api/v1/reminders",
          scope: "read",
          run: runGetReminders,
        });
      },
      POST: notAllowed,
      PUT: notAllowed,
      PATCH: notAllowed,
      DELETE: notAllowed,
    },
  },
});
