#!/usr/bin/env bun
// The hidden desktop proof connects to a real authenticated RelayServer with the production
// TicketsService, ReviewsService, provider clients and mutation gates. Only the outbound provider
// transports are replaced. The CLI accepts a freshly created scratch directory, never a live one.
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CANVAS_PAGE } from "../src/canvas/page";
import { FileDeviceStore } from "../src/device-store";
import { TerminalPairingUI } from "../src/pairing";
import { ReviewsService } from "../src/reviews/service";
import { RelayServer } from "../src/server";
import { systemClock } from "../src/session";
import { hostTickets } from "../src/tickets/service";
import { CLAUDE, GH, LINEAR_KEY, startBoardFixtureProvider } from "./board-fixture-provider";

const arg = process.argv[2];
if (arg === undefined || process.argv.length !== 3) throw new Error("Usage: bun test/board-throwaway-host.ts <empty temporary directory>");
const root = realpathSync(arg);
const temp = realpathSync(tmpdir());
const entries = readdirSync(root);
if (dirname(root) !== temp || !basename(root).startsWith("relay-board-proof-") || entries.length !== 0) {
  throw new Error(`The board proof requires an empty relay-board-proof-* directory under ${temp}; got ${root} (${String(entries.length)} entries)`);
}
const relayDir = join(root, "relay");
const agentHome = join(root, "home");
mkdirSync(join(agentHome, "secrets"), { recursive: true });
writeFileSync(join(agentHome, "secrets", "linear.env"), `LINEAR_API_KEY=${LINEAR_KEY}\n`);
mkdirSync(relayDir);
if (process.env["LINEAR_API_KEY"] !== undefined || process.env["GH_TOKEN"] !== undefined || process.env["GITHUB_TOKEN"] !== undefined) {
  throw new Error("The disposable host must not inherit provider credentials");
}
const provider = startBoardFixtureProvider(root);
const log = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const disabled = async (): Promise<never> => { throw new Error("Unavailable on the disposable board host"); };
const narrow = process.env["BOARD_PROOF_PERMISSION"] === "discussion";
const { tickets, reviewsBudgets: budgets } = hostTickets({ features: { tickets: true, ticketsWrites: !narrow, discussionWrites: narrow } }, {}, {
  dir: join(relayDir, "tickets"), linearKey: () => LINEAR_KEY, gh: GH, run: provider.run, fetch: provider.fetch,
  log, summaryWriter: async () => "The report drops selections that cross a quarter boundary. The linked change keeps the range when the report is reopened.",
});
if (!tickets) throw new Error("The disposable host did not create its ticket service");
const reviews = new ReviewsService({
  dir: join(relayDir, "reviews"), agentHome, writes: true, run: provider.run, fetch: provider.fetch, gh: GH, claude: CLAUDE,
  agents: { sessions: [], conversation: async () => null, reply: disabled, configure: disabled },
  launch: null, sessionFile: () => null, socketPath: join(root, "unused.sock"), tellAstra: disabled,
  broadcast: (message) => server.broadcastExcept(message, null), clock: systemClock, log, budgets, prGate: () => tickets,
});
const hostToken = randomBytes(32).toString("hex");
const server: RelayServer = new RelayServer(
  { port: 0, listenAddress: "127.0.0.1", hostName: "board-proof", version: "e2e", vncPort: 1 },
  {
    input: { handle: () => undefined }, text: { insert: disabled, press: disabled }, access: { granted: false }, images: { paste: disabled },
    agents: null, devices: new FileDeviceStore(join(relayDir, "devices.json")), pairing: new TerminalPairingUI(),
    push: null, notifier: null, drops: null, boards: null, inbox: null, assistant: null, calls: null, live: null, usage: null, stats: null,
    catchup: null, feed: null, reactions: null, bookmarks: null, dismissedCards: null, artifacts: null, activity: null, canvas: null,
    sessionFiles: null, studio: null, query: null, files: null, meetings: null, control: null, reviews, tickets, hostToken, log,
    canvasPage: () => CANVAS_PAGE,
  },
);
const port = server.start();
tickets.start();
writeFileSync(join(relayDir, "serve.json"), JSON.stringify({ port, pid: process.pid, controlToken: hostToken }), { mode: 0o600 });
log(`READY ${String(port)}`);
process.once("SIGTERM", () => {
  tickets.stop();
  reviews.stop();
  server.stop();
  provider.stop();
  process.exit(0);
});
