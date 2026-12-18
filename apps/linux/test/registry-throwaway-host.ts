#!/usr/bin/env bun
// The host's registry routes for Relay Desktop's e2e: the real `/assistant/registry` handler and
// AssistantRegistry writer (what `relay-linux assistant set` talks to) over a throwaway agent home,
// behind a bearer token like the host's loopback writes. Nothing here touches the live host.
//
//   bun test/registry-throwaway-host.ts --home <agent home> --token <token>
//
// Prints `READY <port>` once listening.

import { parseArgs } from "node:util";
import { AssistantRegistry } from "../src/assistant/admin";
import { handleAssistantAdmin, isAssistantAdminPath } from "../src/assistant/http";

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { home: { type: "string" }, token: { type: "string" } },
});
const home = values.home ?? "";
const token = values.token ?? "";
if (home === "" || token === "") throw new Error("usage: --home <dir> --token <token>");
const log = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const registry = new AssistantRegistry({ agentHome: home, userName: () => "Isaac", cli: "relay-linux", log });
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const path = new URL(request.url).pathname;
    if (!isAssistantAdminPath(path)) return new Response("not found", { status: 404 });
    if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
    return handleAssistantAdmin({ registry, assistant: null }, request, "127.0.0.1", path);
  },
});
log(`READY ${String(server.port)}`);
process.on("SIGTERM", () => {
  void server.stop();
  process.exit(0);
});
