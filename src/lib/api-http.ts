// Shared HTTP helpers for the REST endpoints under src/routes/api.*.ts —
// one place for the response rules from the TAGIC API guidelines
// (section 4): forced application/json, no caching, a JSON-only CSP,
// content negotiation (406) and method checks (405).

const API_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  // Stricter than the app-wide page CSP set in server.ts (that one only
  // fills in headers a response hasn't already set) — a JSON response
  // never needs to load anything.
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

export function json(status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...API_HEADERS, ...extraHeaders },
  });
}

// True when the Accept header is absent or allows application/json.
export function acceptsJson(request: Request): boolean {
  const accept = request.headers.get("accept");
  if (!accept || !accept.trim()) return true;
  return accept
    .split(",")
    .map((part) => part.split(";")[0].trim().toLowerCase())
    .some((type) => type === "application/json" || type === "application/*" || type === "*/*");
}

export function notAcceptable() {
  return json(406, { error: "Not Acceptable: this endpoint only returns application/json" });
}

export function methodNotAllowed(allow: string) {
  return () => json(405, { error: "Method Not Allowed" }, { Allow: allow });
}
