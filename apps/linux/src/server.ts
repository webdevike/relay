// Port of RelayServer.swift on Bun.serve: one WebSocket listener, one ClientSession per
// connection. Bun's event loop is the "serial queue": every socket callback and every session
// mutation runs on it, so the session needs no locking. The session never sees the socket; it
// only calls `FrameSink.send`, wired here to `ws.send`.

import {
  ESCALATOR_DEVICE_ID,
  encode,
  MAX_DROP_BYTES,
  MEETINGS_INGEST_PATH,
  VNC_PATH,
  WS_PATH,
  type ServerMessage,
} from "@relay/protocol";
import { basename } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { AgentsDeltaTracker } from "./agents/delta-tracker";
import type { SessionFiles } from "./agents/session-files";
import {
  handleAssistantAdmin,
  handleAssistantAsks,
  handleAssistantConsult,
  handleAssistantSay,
  isAssistantAdminPath,
  isAssistantAsksPath,
  type AssistantAdmin,
} from "./assistant/http";
import { handleAssistantAvatar, isAssistantAvatarPath } from "./assistant/avatar";
import type { AssistantAgentConfig } from "./assistant/registry";
import { handleCatchUpBounce } from "./catchup/http";
import { handleCallMe, isCallMePath } from "./callme/http";
import type { CallMeService } from "./callme/service";
import { FEED_MEDIA_PREFIX, handleFeedMedia, type FeedDeck } from "./feed/service";
import { handleBoardRequest, isLoopback } from "./boards/http";
import { handleShareRequest, SHARE_PREFIX } from "./boards/share-page";
import type { BoardShares } from "./boards/shares";
import { authorizeCanvasSocket, handleCanvasRequest } from "./canvas/http";
import type { CanvasPeer } from "./canvas/room";
import type { CanvasRoom, CanvasService } from "./canvas/service";
import { handleControlRequest } from "./control/http";
import type { ControlRelay } from "./control/relay";
import { RoomsRelay } from "./rooms/relay";
import { systemClock } from "./session";
import type { FileBoardStore, LiveRender } from "./boards/store";
import type { UsageService } from "./usage/service";
import type { StatsService } from "./stats/service";
import type { CatchUpDeck } from "./catchup/service";
import type { ReactionRelaying } from "./reactions/service";
import type { RenderFailureReporting } from "./render-failures/service";
import type { BookmarkRelaying } from "./bookmarks/service";
import type { DismissedCardRelaying } from "./cards/service";
import type { WorkspaceRelaying } from "./workspace/service";
import type { CanvasFilesRelaying } from "./canvas/files";
import type { VaultRelaying } from "./vault/service";
import { handleAgentReaction } from "./reactions/http";
import type { ArtifactRelaying } from "./artifacts/service";
import type { ActivityRelaying } from "./activity/service";
import { CommandDedupStore } from "./dedup";
import { guardWrite, requestRemote, type WriteBody } from "./http-guard";
import {
  handleMeetingShot,
  handleMeetingsContext,
  MEETINGS_CONTEXT_PATH,
  MEETINGS_SHOTS_PREFIX,
} from "./meetings/http";
import { serveBlob } from "./drops/serve";
import { audioMimeOf, isAudioMime } from "./drops/audio";
import { isVideoMime, videoMimeOf, VideoTooLarge } from "./drops/video";
import { modelMimeOf } from "./drops/model";
import { PairingCoordinator } from "./pairing";
import type { FilePresence } from "./files/presence";
import { handleStudioRequest } from "./studio/http";
import { handleReviewsMedia } from "./reviews/http";
import { handleQueryRequest } from "./query/http";
import type { QueryRelaying } from "./query/service";
import type { AttentionNotifier } from "./push/notifier";
import { authorizeSkillSocket, handleSkillsRequest } from "./skills/http";
import type { SkillRoom } from "./skills/room";
import type { SkillsService } from "./skills/service";
import type {
  AgentProvider,
  AgentProviderChange,
  AssistantRelaying,
  CallRelaying,
  LiveRelaying,
  DeviceStore,
  DropBox,
  DropChange,
  FrameSink,
  ImagePasting,
  InboxRelaying,
  InputAccess,
  InputSink,
  PairingUI,
  PushRegistry,
  IngestConnection,
  IngestGrant,
  MeetingsRelaying,
  ReviewsRelaying,
  StudioRelaying,
  TextInjecting,
  TicketsRelaying,
} from "./seams";
import { ClientSession } from "./session";
import { authorizeVnc, VncBridge, VncTickets } from "./vnc";
import type { Lanes } from "./assistant/lane";
import { handleLanes, isLanePath } from "./assistant/lane-http";
import type { TurnReceipts } from "./assistant/turn-receipts";

export interface ServerConfig {
  /** 0 picks an ephemeral port, like the Mac app. */
  readonly port: number;
  readonly hostName: string;
  readonly version: string;
  /** The Mac's VNC server (Screen Sharing) on 127.0.0.1; the live view's `VNC_PATH` bridges to it. */
  readonly vncPort: number;
  /** Address to listen on; every interface (`0.0.0.0`) when absent. The Windows host binds its tailnet address only. */
  readonly listenAddress?: string;
}

export interface ServerDeps {
  readonly input: InputSink;
  readonly text: TextInjecting;
  readonly access: InputAccess;
  readonly images: ImagePasting;
  readonly agents: AgentProvider | null;
  readonly devices: DeviceStore;
  /** Phones' push tokens; null disables `push.register`. */
  readonly push: PushRegistry | null;
  /** Notifies registered phones about sessions that wait on the user; null disables it. */
  readonly notifier: AttentionNotifier | null;
  /** The shared drop box; null disables `/drops` and the drop frames. */
  readonly drops: DropBox | null;
  /** Live dashboards; null disables `/boards` and leaves `board.subscribe` an empty snapshot. */
  readonly boards: FileBoardStore | null;
  /**
   * Read-only share links to boards (`/boards/<slug>/shares`) and their pages (`/share/<token>`):
   * `origin` is the tailnet https origin share URLs start with (null: paths only), `page` the
   * share page's HTML template. Absent or null disables both.
   */
  readonly boardShares?: {
    readonly store: BoardShares;
    readonly origin: () => string | null;
    readonly page: () => string;
    readonly live: LiveRender | null;
  } | null;
  /** The phone-escalation inbox EvaOS feeds; null disables `inbox.*` frames. */
  readonly inbox: InboxRelaying | null;
  /** The host's assistant threads; null disables `assistant.*` frames and `POST /assistant/say`. */
  readonly assistant: AssistantRelaying | null;
  /** The registry writer behind `/assistant/registry`; absent answers it 404. */
  readonly assistantAdmin?: Omit<AssistantAdmin, "assistant">;
  /** Managed assistant lanes behind `/assistant/lane(s)`, `/assistant/rollover`, `/assistant/quiesce`; absent or null answers them 404. */
  readonly lanes?: Lanes | null;
  /** The managed lanes' phone-turn receipts behind `POST /assistant/receipts/reload`; absent or null answers it 404. */
  readonly receipts?: TurnReceipts | null;
  /** `GET /version`: this build's version and commit, and the pid, so a client can tie them to the listener. */
  readonly version?: { readonly version: string; readonly build: string };
  /** The registry as last read, behind the photo portraits at `/assistant/avatar/<id>/<hash>`; absent answers them 404. */
  readonly assistantRegistry?: () => readonly AssistantAgentConfig[];
  /** Voice calls with the assistant threads; null disables `call.*` frames. */
  readonly calls: CallRelaying | null;
  /** GPT-Live calls with the assistant threads; null answers `live.start` with `fallback`. */
  readonly live: LiveRelaying | null;
  /** "Call me when it's done" requests behind `/assistant/call-me`; absent or null answers it 404. */
  readonly callMe?: CallMeService | null;
  /** Plan usage of the host's omp accounts; null answers `usage.*` with an empty snapshot. */
  readonly usage: UsageService | null;
  /** omp usage stats for Settings > Usage; null answers `stats.get` empty and leaves "stats" out of `welcome.features`. */
  readonly stats: StatsService | null;
  /** The Catch Up deck; null answers `catchup.*` with an empty deck. */
  readonly catchup: CatchUpDeck | null;
  /** Isaac's discovery feed; null answers `feed.list` empty and 404s `/feed/media`. */
  readonly feed: FeedDeck | null;
  /** Reactions on chat bubbles; null answers `reactions.get` empty and drops set/clear. */
  readonly reactions: ReactionRelaying | null;
  /** Bookmarks on chat turns; null answers `bookmarks.get` empty, drops set, and leaves "bookmarks" out of `welcome.features`. */
  readonly bookmarks: BookmarkRelaying | null;
  /** Dismissed status cards; null answers `cards.get` empty, drops `card.dismiss`, and leaves "cards.dismissed" out of `welcome.features`. */
  readonly dismissedCards: DismissedCardRelaying | null;
  /** Per-thread artifacts; null answers `artifacts.get` with empty default tabs and refuses acts. */
  readonly artifacts: ArtifactRelaying | null;
  /** What agents are running (helpers, sessions, harnesses, canvas rooms); null answers `activity.get` empty. */
  readonly activity: ActivityRelaying | null;
  /** Live canvas rooms; null disables `/canvas` and answers `canvas.*` empty. */
  readonly canvas: CanvasService | null;
  /** omp transcripts and blobs for `sessions.list`/`session.read`/`blob.read`; null answers them empty. */
  readonly sessionFiles: SessionFiles | null;
  /** Studio's queue and files; null disables `/studio` and answers `studio.*` empty. */
  readonly studio: StudioRelaying | null;
  /** Reviews' ops, pushes and Linear images; null disables `/reviews/media` and refuses `reviews.req`. */
  readonly reviews: ReviewsRelaying | null;
  /** Live widgets' read-only queries; null disables `/query`, `/canvas/<slug>/query` and `query.req` (and leaves "query" out of `welcome.features`). */
  readonly query: QueryRelaying | null;
  /** Live file presence for Relay desktop's editor; null leaves `files.*` frames unanswered and the feature out of `welcome`. */
  readonly files: FilePresence | null;
  /** Meetings (recordings, their ingest sockets, the records); null disables `MEETINGS_INGEST_PATH` and refuses `meetings.*`. */
  readonly meetings: MeetingsRelaying | null;
  /** Remote control of the connected Relay Desktops; null disables `/control/*` and leaves the feature out of `welcome`. */
  readonly control: ControlRelay | null;
  /** Where devices' `render.failed` reports go; absent or null leaves RENDER_REPORT_FEATURE out of `welcome.features`. */
  readonly renderFailures?: RenderFailureReporting | null;
  /** The window mirror the desktops share; absent or null leaves WORKSPACE_FEATURE out of `welcome.features`. */
  readonly workspace?: WorkspaceRelaying | null;
  /** The boards folder for desktops on other Macs; absent or null leaves CANVAS_FILES_FEATURE out of `welcome.features`. */
  readonly canvasFiles?: CanvasFilesRelaying | null;
  /** Eva's ticket vault for desktops on other Macs; absent or null leaves VAULT_FEATURE out of `welcome.features`. */
  readonly vault?: VaultRelaying | null;
  /** Isaac's synced Linear tickets; absent or null refuses `tickets.req`. Pushes reach subscribed sockets only. */
  readonly tickets?: TicketsRelaying | null;
  /** The bearer token every state-changing loopback route requires (`controlToken` in serve.json, 0600). */
  readonly hostToken: string;
  /** The Skills page's catalog and live skill rooms; absent or null disables `/skills`. */
  readonly skills?: SkillsService | null;
  /** The canvas web client's HTML, served at `/canvas/<slug>/`. */
  readonly canvasPage: () => string;
  readonly pairing: PairingUI;
  readonly log: (line: string) => void;
}

/**
 * What a write (anything but GET/HEAD) to `path` must carry as its body, for the loopback routes
 * that change host state; null for every other route (devices, tokened rooms and blobs). One
 * `guardWrite` runs ahead of all of them.
 */
export function loopbackWriteBody(path: string): WriteBody | null {
  if (path === "/drops") return "blob";
  if (path === "/assistant/say") return "text";
  if (
    isAssistantAsksPath(path) ||
    isCallMePath(path) ||
    isAssistantAdminPath(path) ||
    path === "/assistant/consult" ||
    isLanePath(path) ||
    path === "/catchup/bounce" ||
    path === "/reactions/agent" ||
    path === "/boards" ||
    path.startsWith("/boards/") ||
    path === "/skills" ||
    path.startsWith("/skills/") ||
    path === "/canvas/sessions" ||
    path.startsWith("/canvas/sessions/") ||
    path === "/query" ||
    path === MEETINGS_CONTEXT_PATH ||
    path.startsWith("/control/")
  )
    return "json";
  return null;
}

export interface ConnectedDevice {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly connectedAt: number;
}

/**
 * A relay socket carries a session; a `VNC_PATH` socket carries a bridge instead, a
 * `/canvas/<slug>/ws` socket a canvas room's peer, a `/skills/<name>/ws` socket a skill room's
 * peer and a `MEETINGS_INGEST_PATH` socket one recording's upload (`session` null for all four).
 */
interface SocketData {
  session: ClientSession | null;
  connectedAt: number;
  vnc: { readonly deviceId: string; bridge: VncBridge | null } | null;
  canvas: { readonly room: CanvasRoom; peer: CanvasPeer | null } | null;
  skill: { readonly room: SkillRoom; peer: CanvasPeer | null } | null;
  ingest: { readonly grant: IngestGrant; conn: IngestConnection | null } | null;
}

type Socket = ServerWebSocket<SocketData>;

class WebSocketFrameSink implements FrameSink {
  private closed = false;

  constructor(private readonly ws: Socket) {}

  send(message: ServerMessage): void {
    if (this.closed) return;
    this.ws.send(encode(message));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ws.close();
  }
}

export class RelayServer {
  private readonly dedup = new CommandDedupStore();
  private readonly agentsTracker = new AgentsDeltaTracker();
  private readonly pairing: PairingCoordinator;
  private readonly sockets = new Set<Socket>();
  private readonly vncSockets = new Set<Socket>();
  private readonly canvasSockets = new Set<Socket>();
  private readonly skillSockets = new Set<Socket>();
  private readonly ingestSockets = new Set<Socket>();
  private readonly vncTickets: VncTickets;
  /** Rooms of the connected Relay Desktops, relayed to the phones (always on: ROOMS_FEATURE). */
  private readonly rooms: RoomsRelay;
  private server: Server<SocketData> | null = null;

  constructor(
    private readonly config: ServerConfig,
    private readonly deps: ServerDeps,
  ) {
    this.pairing = new PairingCoordinator(deps.pairing);
    this.vncTickets = new VncTickets(config.vncPort);
    this.rooms = new RoomsRelay(
      systemClock,
      deps.log,
      () => deps.control?.pick("active")?.sink ?? null,
    );
  }

  /** Returns the bound port. */
  start(): number {
    if (this.server !== null) throw new Error("already started");
    const drops = this.deps.drops;
    if (drops !== null) {
      drops.onChange = (change) => {
        this.handleDropChange(change);
      };
    }
    const canvas = this.deps.canvas;
    if (canvas !== null) {
      canvas.onChange = () => {
        const message = canvas.snapshot();
        this.deps.activity?.poke();
        for (const ws of this.sockets) ws.data.session?.broadcast(message);
      };
    }
    const boards = this.deps.boards;
    if (boards !== null) {
      boards.onChange = (delta) => {
        for (const ws of this.sockets) ws.data.session?.boardChanged(delta);
      };
    }
    const canvasFiles = this.deps.canvasFiles ?? null;
    if (canvasFiles !== null) {
      canvasFiles.onChange = (slug, origin) => {
        for (const ws of this.sockets) {
          if (ws.data.session?.wantsCanvasFiles() === true)
            ws.data.session.broadcast({ t: "canvas.files.changed", slug, origin });
        }
      };
    }
    const vault = this.deps.vault ?? null;
    if (vault !== null) {
      vault.onChange = (keys, board) => {
        for (const ws of this.sockets) {
          if (ws.data.session?.wantsVault() === true)
            ws.data.session.broadcast({ t: "vault.changed", keys, board });
        }
      };
    }
    this.wireTickets();
    const server = Bun.serve<SocketData>({
      port: this.config.port,
      hostname: this.config.listenAddress ?? "0.0.0.0",
      // Blob uploads from the CLI go through the body limit below.
      maxRequestBodySize: MAX_DROP_BYTES + 1024,
      fetch: (request, srv) => {
        const path = new URL(request.url).pathname;
        if (path === WS_PATH) {
          if (
            srv.upgrade(request, {
              data: {
                session: null,
                connectedAt: Date.now(),
                vnc: null,
                canvas: null,
                skill: null,
                ingest: null,
              },
            })
          )
            return undefined;
          return new Response("websocket upgrade required", { status: 426 });
        }
        if (path === VNC_PATH) {
          const grant = authorizeVnc(request, this.vncTickets);
          if (grant instanceof Response) return grant;
          const upgraded = srv.upgrade(request, {
            data: {
              session: null,
              connectedAt: Date.now(),
              vnc: { deviceId: grant.deviceId, bridge: null },
              canvas: null,
              skill: null,
              ingest: null,
            },
            ...(grant.protocol === null
              ? {}
              : { headers: { "Sec-WebSocket-Protocol": grant.protocol } }),
          });
          return upgraded ? undefined : new Response("websocket upgrade required", { status: 426 });
        }
        if (path === MEETINGS_INGEST_PATH) {
          // One recording's upload from a Mac, opened with a ticket from `meeting.ingest.open`.
          const ticket = new URL(request.url).searchParams.get("ticket");
          const grant = ticket === null ? null : (this.deps.meetings?.redeem(ticket) ?? null);
          if (grant === null) return new Response("ticket required", { status: 401 });
          const upgraded = srv.upgrade(request, {
            data: {
              session: null,
              connectedAt: Date.now(),
              vnc: null,
              canvas: null,
              skill: null,
              ingest: { grant, conn: null },
            },
          });
          return upgraded ? undefined : new Response("websocket upgrade required", { status: 426 });
        }
        const canvasRoom = authorizeCanvasSocket(this.deps.canvas, request, path);
        if (canvasRoom instanceof Response) return canvasRoom;
        if (canvasRoom !== null) {
          const upgraded = srv.upgrade(request, {
            data: {
              session: null,
              connectedAt: Date.now(),
              vnc: null,
              canvas: { room: canvasRoom, peer: null },
              skill: null,
              ingest: null,
            },
          });
          return upgraded ? undefined : new Response("websocket upgrade required", { status: 426 });
        }
        // A tailnet request proxied by `tailscale serve` is the tailnet peer's, never a loopback
        // one, so the loopback-only routes (board reads, queries, skills) stay off the tailnet.
        const remote = requestRemote(
          srv.requestIP(request)?.address ?? "",
          request.headers.get("x-forwarded-for"),
        );
        const skillRoom = authorizeSkillSocket(this.deps.skills ?? null, request, path, remote);
        if (skillRoom instanceof Response) return skillRoom;
        if (skillRoom !== null) {
          const upgraded = srv.upgrade(request, {
            data: {
              session: null,
              connectedAt: Date.now(),
              vnc: null,
              canvas: null,
              skill: { room: skillRoom, peer: null },
              ingest: null,
            },
          });
          return upgraded ? undefined : new Response("websocket upgrade required", { status: 426 });
        }
        const writeBody =
          request.method === "GET" || request.method === "HEAD" ? null : loopbackWriteBody(path);
        if (writeBody !== null) {
          const refused = guardWrite(request, remote, this.deps.hostToken, writeBody);
          if (refused !== null) return refused;
        }
        if (path === "/drops" || path.startsWith("/drops/"))
          return this.handleDropRequest(request, path, remote);
        if (
          path.startsWith("/artifacts/media/") &&
          (request.method === "GET" || request.method === "HEAD")
        ) {
          // `/artifacts/media/<sha>/<token>`: an image Isaac pasted into a thread, for anyone holding its token.
          const [, , , sha, token, ...rest] = path.split("/");
          const blob =
            sha === undefined || token === undefined || rest.length > 0
              ? null
              : (this.deps.artifacts?.openMedia(sha, token) ?? null);
          return blob === null
            ? new Response("not found", { status: 404 })
            : serveBlob(request, blob);
        }
        if (isAssistantAvatarPath(path))
          return handleAssistantAvatar(this.deps.assistantRegistry?.() ?? [], request, path);
        if (path.startsWith(MEETINGS_SHOTS_PREFIX))
          return handleMeetingShot(this.deps.meetings, request, path);
        if (path.startsWith("/studio/"))
          return handleStudioRequest(this.deps.studio, request, path);
        if (path.startsWith(FEED_MEDIA_PREFIX))
          return handleFeedMedia(this.deps.feed, request, path);
        if (path.startsWith("/reviews/media/"))
          return handleReviewsMedia(this.deps.reviews, request, path, this.deps.tickets);
        if (path === "/boards" || path.startsWith("/boards/"))
          return handleBoardRequest(
            this.deps.boards,
            request,
            path,
            remote,
            this.deps.boardShares ?? null,
          );
        if (path.startsWith(SHARE_PREFIX))
          return handleShareRequest(
            {
              shares: this.deps.boardShares?.store ?? null,
              boards: this.deps.boards,
              live: this.deps.boardShares?.live ?? null,
              page: this.deps.boardShares?.page ?? (() => ""),
            },
            request,
            path,
          );
        if (path === "/skills" || path.startsWith("/skills/"))
          return handleSkillsRequest(this.deps.skills ?? null, request, path, remote);
        if (path === "/canvas" || path.startsWith("/canvas/"))
          return handleCanvasRequest(
            this.deps.canvas,
            this.deps.canvasPage,
            request,
            path,
            remote,
            this.deps.query,
          );
        if (path === "/query") return handleQueryRequest(this.deps.query, request, remote);
        if (path === MEETINGS_CONTEXT_PATH)
          return handleMeetingsContext(this.deps.meetings, request, remote);
        if (path === "/version" && request.method === "GET" && isLoopback(remote))
          return Response.json({ ...(this.deps.version ?? { version: "dev", build: "unknown" }), pid: process.pid });
        if (isLanePath(path)) {
          // A rollover closes a child and launches the next (up to 25 s), past Bun's 10 s idle timeout.
          srv.timeout(request, 60);
          return handleLanes(this.deps.lanes ?? null, request, remote, path, this.deps.receipts ?? null);
        }
        if (path === "/assistant/say") {
          // A job line to a managed lane may cold-start it (seed, launch, prime: up to 40 s); herdr lanes keep today's timeout.
          const agent = new URL(request.url).searchParams.get("agent");
          if (agent !== null && this.deps.lanes?.managed(agent) === true) srv.timeout(request, 60);
          return handleAssistantSay(this.deps.assistant, request, remote);
        }
        if (path === "/assistant/consult") {
          // A consult waits for the asked assistant's answer up to its quick wait (30 s), past
          // Bun's 10 s idle timeout for a request that has sent nothing yet.
          srv.timeout(request, 90);
          return handleAssistantConsult(this.deps.assistant, request, remote);
        }
        if (isAssistantAsksPath(path))
          return handleAssistantAsks(this.deps.assistant, request, remote, path);
        if (isCallMePath(path)) return handleCallMe(this.deps.callMe ?? null, request, remote, path);
        if (isAssistantAdminPath(path))
          return handleAssistantAdmin(
            { registry: null, ...this.deps.assistantAdmin, assistant: this.deps.assistant },
            request,
            remote,
            path,
          );
        if (path === "/catchup/bounce")
          return handleCatchUpBounce(this.deps.catchup, request, remote);
        if (path === "/reactions/agent")
          return handleAgentReaction(this.deps.reactions, this.deps.assistant, request, remote);
        if (path.startsWith("/control/"))
          return handleControlRequest(this.deps.control, request, path, remote);
        return new Response("not found", { status: 404 });
      },
      websocket: {
        // The phone pings every 5 s; anything quieter than a minute is a dead peer.
        idleTimeout: 60,
        open: (ws) => {
          if (ws.data.ingest !== null) this.openIngest(ws, ws.data.ingest);
          else if (ws.data.vnc !== null) this.openVnc(ws, ws.data.vnc);
          else if (ws.data.canvas !== null) this.openCanvas(ws, ws.data.canvas);
          else if (ws.data.skill !== null) this.openSkill(ws, ws.data.skill);
          else this.accept(ws);
        },
        message: (ws, raw) => {
          const ingest = ws.data.ingest;
          if (ingest !== null) {
            if (typeof raw === "string") ingest.conn?.text(raw);
            else ingest.conn?.binary(new Uint8Array(raw));
            return;
          }
          const canvas = ws.data.canvas;
          if (canvas !== null) {
            // y-websocket: binary frames only.
            if (canvas.peer !== null && typeof raw !== "string")
              canvas.room.sync.receive(canvas.peer, new Uint8Array(raw));
            return;
          }
          const skill = ws.data.skill;
          if (skill !== null) {
            // y-websocket: binary frames only.
            if (skill.peer !== null && typeof raw !== "string")
              skill.room.sync.receive(skill.peer, new Uint8Array(raw));
            return;
          }
          const vnc = ws.data.vnc;
          if (vnc !== null) {
            // websockify `binary`: raw RFB bytes only.
            if (typeof raw === "string") vnc.bridge?.close(1003, "binary frames only");
            else vnc.bridge?.fromPeer(raw);
            return;
          }
          const session = ws.data.session;
          if (session === null) return;
          if (typeof raw !== "string") {
            session.receiveRaw("\u0000binary"); // fails as malformed json -> protocol error
            return;
          }
          session.receiveRaw(raw);
        },
        drain: (ws) => {
          ws.data.vnc?.bridge?.drain();
        },
        close: (ws) => {
          if (ws.data.ingest !== null) {
            ws.data.ingest.conn?.closed();
            this.ingestSockets.delete(ws);
            return;
          }
          const canvas = ws.data.canvas;
          if (canvas !== null) {
            if (canvas.peer !== null) this.deps.canvas?.disconnect(canvas.room, canvas.peer);
            this.canvasSockets.delete(ws);
            return;
          }
          const skill = ws.data.skill;
          if (skill !== null) {
            if (skill.peer !== null) this.deps.skills?.disconnect(skill.room, skill.peer);
            this.skillSockets.delete(ws);
            return;
          }
          if (ws.data.vnc !== null) {
            ws.data.vnc.bridge?.peerClosed();
            this.vncSockets.delete(ws);
            return;
          }
          ws.data.session?.handleDisconnect();
          this.sockets.delete(ws);
        },
      },
    });
    this.server = server;
    // The port is the single-instance lock: claim the agent socket only after it binds, or a
    // second host that loses the port would first unlink the live host's socket.
    const agents = this.deps.agents;
    if (agents !== null) {
      agents.start();
      this.agentsTracker.seed(agents.sessions);
      this.deps.notifier?.seed(agents.sessions);
      agents.onChange = (change) => {
        this.handleProviderChange(change);
      };
    }
    return server.port ?? this.config.port;
  }

  stop(): void {
    for (const ws of this.sockets) ws.close();
    for (const ws of this.vncSockets) ws.close();
    for (const ws of this.canvasSockets) ws.close();
    for (const ws of this.skillSockets) ws.close();
    for (const ws of this.ingestSockets) ws.close();
    this.sockets.clear();
    this.vncSockets.clear();
    this.canvasSockets.clear();
    this.skillSockets.clear();
    this.ingestSockets.clear();
    void this.server?.stop(true);
    this.server = null;
  }

  get connectedDevices(): ConnectedDevice[] {
    const out: ConnectedDevice[] = [];
    for (const ws of this.sockets) {
      const session = ws.data.session;
      if (session === null || !session.isAuthenticated || session.deviceId === null) continue;
      out.push({
        deviceId: session.deviceId,
        deviceName: session.deviceName ?? "",
        connectedAt: ws.data.connectedAt,
      });
    }
    return out;
  }

  /** Pushes `mac.state` to every authenticated session; call when input access changes. */
  broadcastHostState(): void {
    const message: ServerMessage = {
      t: "mac.state",
      mac: {
        name: this.config.hostName,
        version: this.config.version,
        accessibilityGranted: this.deps.access.granted,
        agentsAvailable: this.deps.agents?.isAvailable ?? false,
      },
    };
    for (const ws of this.sockets) ws.data.session?.broadcast(message);
  }

  /** Whether the phone `deviceId` has `sessionId` open on some live connection. */
  isViewing(deviceId: string, sessionId: string): boolean {
    for (const ws of this.sockets) {
      const session = ws.data.session;
      if (session !== null && session.deviceId === deviceId && session.isSubscribed(sessionId))
        return true;
    }
    return false;
  }

  /** Whether the phone `deviceId` has agent `agent`'s thread open on some live connection. */
  isViewingAssistant(deviceId: string, agent: string): boolean {
    for (const ws of this.sockets) {
      const session = ws.data.session;
      if (session !== null && session.deviceId === deviceId && session.isFollowingAssistant(agent))
        return true;
    }
    return false;
  }

  /** Sends `message` to every socket following agent `agent`'s thread, a snapshot cut to the rows each asked for. */
  broadcastAssistant(agent: string, message: ServerMessage): void {
    for (const ws of this.sockets) {
      if (ws.data.session?.isFollowingAssistant(agent) === true)
        ws.data.session.sendAssistant(message);
    }
  }

  /** Sends `message` to every authenticated device except `exceptDeviceId` (`null`: all of them). */
  broadcastExcept(message: ServerMessage, exceptDeviceId: string | null): void {
    for (const ws of this.sockets) {
      const session = ws.data.session;
      if (session !== null && session.deviceId !== exceptDeviceId) session.broadcast(message);
    }
  }

  /** Tickets pushes go only to sockets that subscribed (`tickets.req subscribe {on: true}`). */
  private wireTickets(): void {
    const tickets = this.deps.tickets ?? null;
    if (tickets === null) return;
    tickets.onPush = (message) => {
      for (const ws of this.sockets) {
        if (ws.data.session?.wantsTickets() === true) ws.data.session.broadcast(message);
      }
    };
  }

  /** Sends a stats snapshot to every socket that asked for stats (`stats.get`); phones never do. */
  broadcastStats(message: ServerMessage): void {
    for (const ws of this.sockets) {
      if (ws.data.session?.wantsStats() === true) ws.data.session.broadcast(message);
    }
  }

  /** Whether the escalation engine (EvaOS) is connected and authenticated. */
  escalatorConnected(): boolean {
    for (const ws of this.sockets) {
      const session = ws.data.session;
      if (session !== null && session.isAuthenticated && session.deviceId === ESCALATOR_DEVICE_ID)
        return true;
    }
    return false;
  }

  private handleProviderChange(change: AgentProviderChange): void {
    this.deps.assistant?.observe(change);
    this.deps.calls?.observe(change);
    this.deps.live?.observe(change);
    this.deps.reactions?.observe(change);
    this.deps.artifacts?.observe(change);
    this.deps.activity?.observe(change);
    this.deps.reviews?.observe(change);
    this.deps.meetings?.observe(change);
    this.deps.files?.observe(change);
    if (change.kind === "sessions") {
      const sessions = this.deps.agents?.sessions ?? [];
      const delta = this.agentsTracker.apply(sessions);
      for (const ws of this.sockets) ws.data.session?.broadcast(delta);
      this.deps.notifier?.observe(sessions);
      this.deps.callMe?.observeSessions();
      return;
    }
    if (change.kind === "message") {
      for (const ws of this.sockets)
        ws.data.session?.agentMessageUpdated(
          change.sessionId,
          change.id,
          change.text,
          change.streaming,
        );
      return;
    }
    if (change.kind === "ask") {
      for (const ws of this.sockets) ws.data.session?.agentAsk(change.sessionId, change.ask);
      return;
    }
    if (change.kind === "ask.resolved") {
      this.deps.inbox?.settled("ask", change.id);
      for (const ws of this.sockets) ws.data.session?.agentAskResolved(change.sessionId, change.id, change.outcome);
      return;
    }
    if (change.kind === "approval") {
      for (const ws of this.sockets)
        ws.data.session?.agentApproval(change.sessionId, change.approval);
      return;
    }
    if (change.kind === "approval.resolved") {
      // Before the frame below, so EvaOS hears "phone" ahead of the plain resolve it reacts to.
      this.deps.inbox?.settled("approval", change.id);
      for (const ws of this.sockets)
        ws.data.session?.agentApprovalResolved(change.sessionId, change.id, change.outcome);
      return;
    }
    if (change.kind === "gate") {
      const message: ServerMessage = { t: "gate.status", gate: this.deps.agents?.gate ?? null };
      for (const ws of this.sockets) ws.data.session?.broadcast(message);
      return;
    }
    for (const ws of this.sockets)
      ws.data.session?.agentConversationAppended(change.sessionId, change.appended);
  }

  private handleDropChange(change: DropChange): void {
    const message: ServerMessage =
      change.kind === "added"
        ? { t: "drop.new", drop: change.drop }
        : { t: "drop.removed", id: change.id };
    for (const ws of this.sockets) ws.data.session?.broadcast(message);
  }

  /**
   * `GET`/`HEAD /drops/<id>/<token>` serves a blob, with byte ranges, to anyone holding the token
   * (it only ever travels to authenticated phones); `/drops/<id>/<token>/poster` is a video drop's
   * poster JPEG. `POST /drops` adds a drop and is loopback-only: it is how `relay share` on this
   * machine reaches the running daemon. Text body with `content-type: text/plain` makes a
   * text/link drop; any other body is a blob named by `x-drop-name` (a video by type or extension,
   * probed for its poster; 413 over the video cap).
   */
  private async handleDropRequest(
    request: Request,
    path: string,
    remote: string,
  ): Promise<Response> {
    const drops = this.deps.drops;
    if (drops === null) return new Response("drops disabled", { status: 404 });
    if (request.method === "GET" || request.method === "HEAD") {
      const [, , id, token, part, ...rest] = path.split("/");
      if (id === undefined || token === undefined || token === "" || rest.length > 0)
        return new Response("not found", { status: 404 });
      const blob =
        part === undefined
          ? drops.open(id, token)
          : part === "poster"
            ? drops.openPoster(id, token)
            : null;
      if (blob === null) return new Response("not found", { status: 404 });
      return serveBlob(request, blob);
    }
    if (request.method === "POST" && path === "/drops") {
      if (!isLoopback(remote)) return new Response("loopback only", { status: 403 });
      const type = request.headers.get("content-type") ?? "application/octet-stream";
      try {
        if (type.startsWith("text/plain")) {
          const text = await request.text();
          if (text.trim() === "") return new Response("empty text", { status: 400 });
          return Response.json(drops.putText("host", text));
        }
        const name = basename(request.headers.get("x-drop-name") ?? "") || "file";
        const mimeType = modelMimeOf(
          name,
          audioMimeOf(name, videoMimeOf(name, type.split(";")[0] ?? type)),
        );
        const bytes = new Uint8Array(await request.arrayBuffer());
        const blob = { name, mimeType, bytes };
        return Response.json(
          isVideoMime(mimeType)
            ? await drops.putVideo("host", blob)
            : isAudioMime(mimeType)
              ? await drops.putAudio("host", blob)
              : drops.putBlob("host", blob),
        );
      } catch (error) {
        return new Response(error instanceof Error ? error.message : String(error), {
          status: error instanceof VideoTooLarge ? 413 : 400,
        });
      }
    }
    return new Response("method not allowed", { status: 405 });
  }

  /** A token holder opened a canvas room's websocket: it becomes a peer of the room's doc. */
  private openCanvas(
    ws: Socket,
    canvas: { readonly room: CanvasRoom; peer: CanvasPeer | null },
  ): void {
    const peer: CanvasPeer = {
      send: (data) => {
        ws.sendBinary(data);
      },
      close: (code, reason) => {
        ws.close(code, reason);
      },
    };
    canvas.peer = peer;
    this.canvasSockets.add(ws);
    this.deps.canvas?.connect(canvas.room, peer);
  }

  /** A token holder opened a skill room's websocket: it becomes a peer of the skill's doc. */
  private openSkill(
    ws: Socket,
    skill: { readonly room: SkillRoom; peer: CanvasPeer | null },
  ): void {
    const peer: CanvasPeer = {
      send: (data) => {
        ws.sendBinary(data);
      },
      close: (code, reason) => {
        ws.close(code, reason);
      },
    };
    skill.peer = peer;
    this.skillSockets.add(ws);
    this.deps.skills?.connect(skill.room, peer);
  }

  /** A Mac opened `MEETINGS_INGEST_PATH` with a ticket: its frames go to the recording it was issued for. */
  private openIngest(
    ws: Socket,
    ingest: { readonly grant: IngestGrant; conn: IngestConnection | null },
  ): void {
    const meetings = this.deps.meetings;
    if (meetings === null) {
      ws.close(1011, "meetings off");
      return;
    }
    ingest.conn = meetings.connect(ingest.grant, {
      sendText: (frame) => {
        ws.send(JSON.stringify(frame));
      },
      close: (code, reason) => {
        ws.close(code, reason);
      },
    });
    this.ingestSockets.add(ws);
    this.deps.log(`meetings: upload of ${ingest.grant.id} from ${ingest.grant.deviceName}`);
  }

  /** A ticket-holding device opened `VNC_PATH`: connect it to the Mac's VNC server. */
  private openVnc(ws: Socket, vnc: { readonly deviceId: string; bridge: VncBridge | null }): void {
    vnc.bridge = new VncBridge(
      {
        send: (data) => ws.send(data),
        close: (code, reason) => {
          ws.close(code, reason);
        },
      },
      this.vncTickets.port,
      this.deps.log,
    );
    this.vncSockets.add(ws);
    this.deps.log(`live view (vnc) for ${vnc.deviceId} from ${ws.remoteAddress}`);
  }

  private accept(ws: Socket): void {
    const session = new ClientSession(
      new WebSocketFrameSink(ws),
      {
        hostName: this.config.hostName,
        version: this.config.version,
        input: this.deps.input,
        text: this.deps.text,
        access: this.deps.access,
        images: this.deps.images,
        agents: this.deps.agents,
        agentsTracker: this.agentsTracker,
        devices: this.deps.devices,
        push: this.deps.push,
        drops: this.deps.drops,
        boards: this.deps.boards,
        pairing: this.pairing,
        remoteAddress: ws.remoteAddress,
        dedup: this.dedup,
        vnc: this.vncTickets,
        inbox: this.deps.inbox,
        assistant: this.deps.assistant,
        calls: this.deps.calls,
        live: this.deps.live,
        usage: this.deps.usage,
        stats: this.deps.stats,
        catchup: this.deps.catchup,
        feed: this.deps.feed,
        reactions: this.deps.reactions,
        bookmarks: this.deps.bookmarks,
        dismissedCards: this.deps.dismissedCards,
        artifacts: this.deps.artifacts,
        activity: this.deps.activity,
        canvas: this.deps.canvas,
        sessionFiles: this.deps.sessionFiles,
        studio: this.deps.studio,
        reviews: this.deps.reviews,
        query: this.deps.query,
        files: this.deps.files,
        meetings: this.deps.meetings,
        control: this.deps.control,
        renderFailures: this.deps.renderFailures ?? null,
        rooms: this.rooms,
        workspace: this.deps.workspace ?? null,
        shareWorkspace: (message, from) => {
          for (const other of this.sockets) {
            const peer = other.data.session;
            if (peer !== null && peer !== from && peer.wantsWorkspace()) peer.broadcast(message);
          }
        },
        canvasFiles: this.deps.canvasFiles ?? null,
        vault: this.deps.vault ?? null,
        tickets: this.deps.tickets ?? null,
      },
      (closed) => {
        const reason = closed.closeReason;
        this.deps.log(
          `disconnected ${closed.deviceName ?? ws.remoteAddress}${reason === null ? "" : ` (${reason})`}`,
        );
      },
    );
    ws.data.session = session;
    this.sockets.add(ws);
    this.deps.log(`connection from ${ws.remoteAddress}`);
  }
}
