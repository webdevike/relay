// Loopback routes for managed assistant lanes (`lane.ts`), for the operator CLI and the rollover job:
//   - `GET /assistant/lanes`: every lane file's lane: state, own child, held reason, last close and
//     rollover, quarantined connections.
//   - `POST /assistant/lane` `{ agent, backend: "omp" | "herdr", force? }`: flip a lane to omp (closes
//     its running herdr pane by id, writes the lane file) or back to herdr (from any lane state;
//     `force` stops only the lane's own child when it is not quiet). A backout still running at its
//     answer deadline answers `pending` and goes on, holding the transfer lock until its last write.
//   - `POST /assistant/lane/release` `{ agent }`: clears `held` once no child lives.
//   - `POST /assistant/lane/procs-checked` `{ agent, keep?, stale?, reason? }`: the operator's clearance of a held
//     lane's process record entries that have no live leader and no recorded end (D1): marks them ended, never
//     signals, answers the candidate orphans; refused otherwise. `keep`/`stale`: process instances
//     (`<pid>@<kernel birth>`) as the check printed them (r15), with the `reason`.
//   - `POST /assistant/receipts/reload`: the operator's reload of the phone-turn receipts after fixing a
//     broken file (`turn-receipts.ts` header): `reloaded`, or `broken` with the reason (409).
//   - `POST /assistant/rollover` `{ agent, since, deadlineMs? }`: the managed lane's nightly rollover
//     (`since` = the window start, ISO, the window's identity; `deadlineMs` = the job's remaining budget,
//     default 25 s): `rolled`, `pending`, `failed`, `fresh`, `busy`, `held` or `not_managed` (C2).
//   - `POST /assistant/quiesce` / `DELETE /assistant/quiesce`: seal every lane after a clean close
//     (install), or unseal.
// Writes carry the host's bearer token (`guardWrite` in server.ts runs ahead of these).

import { z } from "zod";
import { isLoopback } from "../boards/http";
import { AckFailure } from "../seams";
import { LANE_OP_MS, type Lanes } from "./lane";
import { INSTANCE } from "./lane-procs";
import type { TurnReceipts } from "./turn-receipts";

export function isLanePath(path: string): boolean {
  return (
    path === "/assistant/lanes" ||
    path === "/assistant/lane" ||
    path === "/assistant/lane/release" ||
    path === "/assistant/lane/procs-checked" ||
    path === "/assistant/rollover" ||
    path === "/assistant/receipts/reload" ||
    path === "/assistant/quiesce"
  );
}

const LaneBody = z.object({ agent: z.string().min(1), backend: z.enum(["omp", "herdr"]), force: z.boolean().optional() });
const AgentBody = z.object({ agent: z.string().min(1) });
/** r14/r15: `keep` the processes the operator found positively not the lane's work (left running); `stale` the processes found not to be the recorded leader whose pid and start second they hold; each an instance as listed (`<pid>@<kernel birth>`), with the `reason`. */
const Instances = z.array(z.string().regex(INSTANCE)).optional();
const ProcsCheckedBody = z.object({ agent: z.string().min(1), keep: Instances, stale: Instances, reason: z.string().trim().min(1).optional() });
const RolloverBody = z.object({ agent: z.string().min(1), since: z.string().min(1), deadlineMs: z.number().int().min(0).optional() });

async function body<T>(request: Request, schema: z.ZodType<T>, shape: string): Promise<T | Response> {
  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return new Response("body is not JSON", { status: 400 });
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : new Response(`expected ${shape}`, { status: 400 });
}

function failure(error: unknown): Response {
  if (error instanceof AckFailure) {
    const status = error.error.code === "invalid_command" ? 400 : error.error.code === "agent_not_found" ? 404 : 409;
    return Response.json({ result: "refused", code: error.error.code, detail: error.error.message }, { status });
  }
  return Response.json({ result: "failed", detail: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

/** Answers the lane routes; `lanes` null (no agent home) is a 404, and so is the receipts reload without `receipts`. */
export async function handleLanes(lanes: Lanes | null, request: Request, remote: string, path: string, receipts: TurnReceipts | null = null): Promise<Response> {
  if (!isLoopback(remote)) return new Response("loopback only", { status: 403 });
  if (lanes === null) return new Response("managed lanes disabled", { status: 404 });
  try {
    if (path === "/assistant/lanes") {
      if (request.method !== "GET") return new Response("method not allowed", { status: 405 });
      return Response.json({ lanes: lanes.listing() });
    }
    if (path === "/assistant/quiesce") {
      if (request.method === "DELETE") {
        await lanes.unquiesce();
        return Response.json({ result: "unsealed" });
      }
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      const out = await lanes.quiesce();
      return Response.json(out, { status: out.result === "sealed" ? 200 : 409 });
    }
    if (path === "/assistant/receipts/reload") {
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      if (receipts === null) return new Response("turn receipts disabled", { status: 404 });
      const broken = receipts.reload();
      return broken === null ? Response.json({ result: "reloaded" }) : Response.json({ result: "broken", detail: broken }, { status: 409 });
    }
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
    if (path === "/assistant/lane") {
      const read = await body(request, LaneBody, "{ agent, backend: omp|herdr, force? }");
      if (read instanceof Response) return read;
      const out = read.backend === "omp" ? await lanes.flip(read.agent) : await lanes.backout(read.agent, read.force === true);
      return Response.json(out, { status: out.result === "flipped" || out.result === "returned" ? 200 : 409 });
    }
    if (path === "/assistant/lane/release") {
      const read = await body(request, AgentBody, "{ agent }");
      if (read instanceof Response) return read;
      const out = await lanes.release(read.agent);
      return Response.json(out, { status: out.result === "released" ? 200 : 409 });
    }
    if (path === "/assistant/lane/procs-checked") {
      const read = await body(request, ProcsCheckedBody, "{ agent, keep?: instance[], stale?: instance[], reason? (required with keep or stale); an instance is <pid>@<kernel birth> as the check printed it }");
      if (read instanceof Response) return read;
      const keep = read.keep ?? [];
      const stale = read.stale ?? [];
      if ((keep.length + stale.length > 0) !== (read.reason !== undefined))
        return new Response("keep/stale and reason go together: the processes left running and what the operator found they are", { status: 400 });
      const out = await lanes.procsChecked(read.agent, keep.length + stale.length === 0 ? undefined : { keep, stale, reason: read.reason as string });
      return Response.json(out, { status: out.result === "checked" ? 200 : 409 });
    }
    // /assistant/rollover
    const read = await body(request, RolloverBody, "{ agent, since, deadlineMs? }");
    if (read instanceof Response) return read;
    const since = Date.parse(read.since);
    if (Number.isNaN(since)) return new Response("since is not a date", { status: 400 });
    // The answer must come inside the route's 60 s idle timeout (server.ts).
    return Response.json(await lanes.rollover(read.agent, since, Math.min(read.deadlineMs ?? LANE_OP_MS, 55_000)));
  } catch (error) {
    return failure(error);
  }
}
