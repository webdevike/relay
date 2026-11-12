// The watchers' loopback routes, for `relay-linux watcher list|run` and tests:
//   GET  /watchers            the watchers with their last and next run (bearer token required)
//   POST /watchers/run?id=<id> runs one now; answers its run record (server.ts guardWrite first)

import { isLoopback } from "../boards/http";
import { bearerMatches } from "../control/http";
import { WatcherBusy, WatcherNotFound, type WatcherService } from "./service";

export function isWatchersPath(path: string): boolean {
  return path === "/watchers" || path === "/watchers/run";
}

const refuse = (status: number, error: string): Response => Response.json({ error }, { status });

/** Answers the watcher routes of a managed host (server.ts routes them only when it has watchers). */
export async function handleWatchersRequest(watchers: WatcherService, request: Request, path: string, remote: string, token: string): Promise<Response> {
  if (!isLoopback(remote)) return refuse(403, "loopback only");
  if (path === "/watchers") {
    if (request.method !== "GET") return refuse(405, "method not allowed");
    // A GET changes nothing, but the list is still the operator's business only.
    if (!bearerMatches(request.headers.get("authorization"), token)) return refuse(401, "missing or wrong bearer token");
    return Response.json({ watchers: watchers.list() });
  }
  if (request.method !== "POST") return refuse(405, "method not allowed");
  const id = new URL(request.url).searchParams.get("id");
  if (id === null || id === "") return refuse(400, "missing id");
  try {
    return Response.json(await watchers.run(id));
  } catch (error) {
    if (error instanceof WatcherNotFound) return refuse(404, error.message);
    if (error instanceof WatcherBusy) return refuse(409, error.message);
    throw error;
  }
}
