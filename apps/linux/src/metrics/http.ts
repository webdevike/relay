// The metrics listener of a managed host: a second Bun.serve on `managed.metricsPort` that answers
// `GET /metrics` (Prometheus text) and nothing else. Read-only and separate from the main port, so
// the HTTPS front door never routes to it.

import type { Server } from "bun";
import { PROMETHEUS_CONTENT_TYPE } from "./registry";

/** The listener's answer to one request: the exposition for `GET`/`HEAD /metrics`, else 404/405. */
export function metricsResponse(request: Request, render: () => string): Response {
  if (new URL(request.url).pathname !== "/metrics") return new Response("not found", { status: 404 });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  return new Response(request.method === "HEAD" ? null : render(), { headers: { "content-type": PROMETHEUS_CONTENT_TYPE } });
}

/** Starts the listener; stop it with `server.stop()`. */
export function serveMetrics(port: number, hostname: string, render: () => string): Server<undefined> {
  return Bun.serve({ port, hostname, fetch: (request) => metricsResponse(request, render) });
}
