#!/usr/bin/env bun
// End-to-end proof of a GPT-Live call with a real assistant, from the Mac, without a phone and
// without touching the running host: this branch's `LiveCall` (the code the host runs for
// `live.start`) creates a real GPT-Live session and answers its delegations, while
//   - the phone is `live_phone.py` (aiortc): a WebRTC peer with a microphone track and the
//     `oai-events` data channel, speaking WAVs and recording what it hears;
//   - the assistant thread is the RUNNING host's (`live-remote.ts`: a throwaway paired device),
//     so the turns land in the real thread and its memory.
// Prints a JSON report: latencies per question, transcripts, the thread rows, billed seconds.
// `--billing subscription` (the default) runs the session on the ChatGPT plan through Codex
// (live/codex.ts), `--billing api` on the OpenAI key. `--scripted "<reply>"` replaces the running
// host's thread with a stand-in that answers every turn with that reply, so nothing reaches a
// real thread or the installed host. The lane is picked the way the host picks it for `--agent`
// (voice/engines.ts with host.json, `$RELAY_CONFIG_DIR` to try another), so on the plan an
// assistant with its own Codex login (`voice.codexLogins`, e.g. Astra's work one) uses that login.
//
//   uv venv /tmp/live-e2e-venv && VIRTUAL_ENV=/tmp/live-e2e-venv uv pip install aiortc numpy
//   bun test/live-smoke.ts --agent nova --ask "What time is it?" --ask "What's on my calendar tomorrow?"
//       [--billing subscription|api] [--scripted "<reply>"]
//       [--python /tmp/live-e2e-venv/bin/python] [--host ws://127.0.0.1:7817/relay] [--out dir]
//
// Questions are spoken with macOS `say`. "Speech end" is when the phone finished playing the WAV.
// Differences from the iPhone: see live-remote.ts (replies come from snapshots).

import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { AgentSession } from "@relay/protocol";
import { loadHostConfig, VoiceBilling } from "../src/host-config";
import { LiveCall, type LiveThread } from "../src/live/call";
import type { LiveApi } from "../src/live/openai";
import type { AgentProviderChange } from "../src/seams";
import { systemClock } from "../src/session";
import { gptLiveLayer, resolveVoiceEngines } from "../src/voice/engines";
import { connectRemoteThread, type RemoteThread } from "./live-remote";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    host: { type: "string", default: "ws://127.0.0.1:7817/relay" },
    agent: { type: "string", default: "nova" },
    ask: { type: "string", multiple: true, default: ["What time is it?"] },
    python: { type: "string", default: "/tmp/live-e2e-venv/bin/python" },
    out: { type: "string", default: "live-smoke" },
    voice: { type: "string", default: "marin" },
    timeout: { type: "string", default: "240" },
    barge: { type: "string" },
    billing: { type: "string", default: "subscription" },
    scripted: { type: "string" },
  },
});
mkdirSync(values.out, { recursive: true });
const billing = VoiceBilling.parse(values.billing);

/** `text` said by macOS into a 48 kHz mono WAV for the phone's microphone. */
function spoken(text: string, index: number): string {
  const aiff = join(values.out, `q${String(index)}.aiff`);
  const wav = join(values.out, `q${String(index)}.wav`);
  const say = Bun.spawnSync(["say", "-v", "Samantha", "-o", aiff, text]);
  if (say.exitCode !== 0) throw new Error(`say: ${say.stderr.toString()}`);
  const ff = Bun.spawnSync(["ffmpeg", "-v", "error", "-y", "-i", aiff, "-ar", "48000", "-ac", "1", "-sample_fmt", "s16", wav]);
  if (ff.exitCode !== 0) throw new Error(`ffmpeg: ${ff.stderr.toString()}`);
  return wav;
}
const questions = values.ask.map((text, index) => ({ text, wav: spoken(text, index) }));
const bargeWav = values.barge === undefined ? null : spoken(values.barge, questions.length);

const t0 = Date.now();
const rel = (at: number): number => at - t0;
const events: { at: number; what: string }[] = [];
const mark = (what: string, at = Date.now()): void => {
  events.push({ at: rel(at), what });
};

// --- The assistant thread: the running host's, or a scripted stand-in ---------------------------
let call: LiveCall | null = null;
/** A thread that answers every turn with `reply` after a second, the way the host reports a turn. */
function scriptedThread(reply: string): { thread: LiveThread; rows: { role: string; voice: boolean; text: string }[] } {
  let status: AgentSession["status"] = "idle";
  const rows: { role: string; voice: boolean; text: string }[] = [];
  const changed = (change: AgentProviderChange): void => {
    call?.observe(change);
  };
  const thread: LiveThread = {
    id: values.agent,
    title: values.agent.charAt(0).toUpperCase() + values.agent.slice(1),
    session: () => ({ id: "scripted", provider: "omp", title: values.agent, projectPath: "/tmp", status, lastActivity: "", lastActivityAt: 1, canRespond: true, kind: "assistant", assistant: values.agent }),
    turn: (text) => {
      mark("turn delivered to the scripted thread");
      rows.push({ role: "user", voice: true, text });
      status = "working";
      changed({ kind: "sessions" });
      setTimeout(() => {
        rows.push({ role: "assistant", voice: false, text: reply });
        changed({ kind: "message", sessionId: "scripted", id: `reply-${String(rows.length)}`, text: reply, streaming: false });
        status = "idle";
        changed({ kind: "sessions" });
      }, 1_000);
      return Promise.resolve();
    },
    rows: () => Promise.resolve([]),
    memory: () => Promise.resolve(null),
  };
  return { thread, rows };
}
const scripted = values.scripted === undefined ? null : scriptedThread(values.scripted);
const remote: RemoteThread | null = scripted === null ? await connectRemoteThread(values.host, values.agent, "Live smoke") : null;
const thread = scripted?.thread ?? remote?.thread;
if (thread === undefined) throw new Error("no thread");
if (remote !== null) {
  remote.onTurn = (at) => {
    mark("turn acked by the host", at);
  };
  remote.onChange = (change) => {
    call?.observe(change);
  };
}

// --- The phone ----------------------------------------------------------------------------------
const phone = Bun.spawn([values.python, join(import.meta.dir, "live_phone.py"), "--out", join(values.out, "heard.wav")], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const tellPhone = (command: Record<string, unknown>): void => {
  void phone.stdin.write(`${JSON.stringify(command)}\n`);
  void phone.stdin.flush();
};
type PhoneLine = { t: "offer"; sdp: string } | { t: "event"; at: number; event: { type: string } & Record<string, unknown> } | { t: "audio"; at: number; on: boolean } | { t: "played"; at: number; name: string } | { t: "closed"; at: number };
const transcript: { at: number; who: "isaac" | "voice"; text: string }[] = [];
/** The voice's transcript pieces as they arrived (wall clock), for what it said per question. */
const voiceDeltas: { at: number; text: string }[] = [];
const audioOn: number[] = [];
const audioOff: number[] = [];
const played: { at: number; name: string }[] = [];
/** Set by the phone and call handlers (an object, so reads after `await` are not narrowed away). */
const marks: { sessionStartedAt: number | null; billedSeconds: number | null; answerAt: number | null } = { sessionStartedAt: null, billedSeconds: null, answerAt: null };
const { promise: offered, resolve: offer } = Promise.withResolvers<string>();
const { promise: phoneClosed, resolve: closePhone } = Promise.withResolvers<undefined>();

async function readPhone(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of phone.stdout) {
    buffer += decoder.decode(chunk);
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = JSON.parse(buffer.slice(0, newline)) as PhoneLine;
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (line.t === "offer") offer(line.sdp);
      else if (line.t === "audio") {
        (line.on ? audioOn : audioOff).push(line.at);
        mark(line.on ? "phone hears the voice" : "voice went quiet", line.at);
      } else if (line.t === "played") {
        played.push({ at: line.at, name: line.name });
        mark(`phone finished saying ${line.name}`, line.at);
      } else if (line.t === "closed") closePhone(undefined);
      else {
        const event = line.event;
        if (event.type === "session.started") {
          marks.sessionStartedAt = line.at;
          mark("phone: session.started", line.at);
        } else if (/^(session\.)?(input|output)_transcript\.(delta|added)$/.test(event.type)) {
          // The API's `session.*_transcript.delta`, or the ChatGPT plan's `*_transcript.added` (`item.text`).
          const who = event.type.includes("input") ? "isaac" : "voice";
          const item = event["item"];
          const delta = typeof event["delta"] === "string" ? event["delta"] : typeof item === "object" && item !== null && "text" in item && typeof item.text === "string" ? item.text : "";
          const last = transcript.at(-1);
          if (last?.who === who) last.text += delta;
          else transcript.push({ at: rel(line.at), who, text: delta });
          if (who === "voice") voiceDeltas.push({ at: line.at, text: delta });
        } else if (event.type === "session.closed") {
          // API: `usage.seconds` billed; ChatGPT plan: `usage.audio_duration_ms` counted on the plan.
          const usage = event["usage"];
          if (typeof usage === "object" && usage !== null) {
            if ("seconds" in usage && typeof usage.seconds === "number") marks.billedSeconds = usage.seconds;
            else if ("audio_duration_ms" in usage && typeof usage.audio_duration_ms === "number") marks.billedSeconds = usage.audio_duration_ms / 1000;
          }
        }
      }
    }
  }
  closePhone(undefined);
}
void readPhone();

const offerSdp = await offered;

// --- The call (this branch's host code) ---------------------------------------------------------
const callLog: { at: number; line: string }[] = [];
const states: { at: number; state: string; text?: string }[] = [];
const handed: number[] = [];
const delegations: number[] = [];
const logLine = (line: string): void => {
  const at = Date.now();
  callLog.push({ at: rel(at), line });
  if (line.includes(": delegation ")) delegations.push(at);
  if (line.includes("first reply handed")) handed.push(at);
  console.error(`+${String(rel(at))}ms ${line}`);
};
function liveApi(): LiveApi {
  const engines = resolveVoiceEngines(
    gptLiveLayer({
      agentHome: process.env["RELAY_AGENT_HOME"] ?? join(process.env["HOME"] ?? "", "Eva"),
      env: { ...process.env, RELAY_VOICE_BILLING: billing },
      config: () => loadHostConfig(),
      log: logLine,
    }),
  );
  const engine = engines.select(values.agent);
  if (engine.transport !== "webrtc-sideband" || engine.api === null) throw new Error("no OpenAI key ($OPENAI_API_KEY or ~/Eva/secrets/openai.env)");
  return engine.api;
}
const pressAt = Date.now();
mark(`press (live.start, ${billing})`);
call = new LiveCall({
  callId: `smoke-${randomBytes(3).toString("hex")}`,
  thread,
  api: liveApi(),
  ...(billing === "subscription" ? { fallback: false } : {}),
  voice: values.voice,
  send: (message) => {
    if (message.t === "live.answer") {
      marks.answerAt = Date.now();
      mark("live.answer to the phone");
      tellPhone({ t: "answer", sdp: message.sdp });
    } else if (message.t === "live.state") {
      states.push({ at: rel(Date.now()), state: message.state, ...(message.text === undefined ? {} : { text: message.text }) });
      if (message.error !== undefined) mark(`ended: ${message.error}`);
    }
  },
  clock: systemClock,
  log: logLine,
  onEnded: () => undefined,
});
void call.start(offerSdp);

const deadline = Date.now() + Number(values.timeout) * 1000;
const waitFor = async (check: () => boolean, ms: number): Promise<boolean> => {
  const until = Math.min(deadline, Date.now() + ms);
  while (!check()) {
    if (Date.now() > until) return false;
    await Bun.sleep(50);
  }
  return true;
};
/** Waits until the voice has been quiet for `quietMs` (or `ms` passes). */
const quiet = async (quietMs: number, ms: number): Promise<void> => {
  await waitFor(() => {
    const lastOn = audioOn.at(-1) ?? 0;
    const lastOff = audioOff.at(-1) ?? 0;
    return lastOff >= lastOn && Date.now() - Math.max(lastOff, lastOn) > quietMs;
  }, ms);
};

// Greeting: wait for the voice to speak and finish (or 6 s).
await waitFor(() => audioOn.length > 0, 10_000);
await quiet(800, 8_000);

const results = [];
for (const [index, question] of questions.entries()) {
  const name = `q${String(index)}`;
  const delegationsBefore = delegations.length;
  const handedBefore = handed.length;
  const statesBefore = states.length;
  tellPhone({ t: "play", wav: question.wav, name });
  await waitFor(() => played.some((entry) => entry.name === name), 20_000);
  const speechEnd = played.find((entry) => entry.name === name)?.at ?? Date.now();
  // Delegated: Nova's turn finishes (listening after thinking) and the voice says it. A question
  // the voice answers itself never goes to thinking.
  const delegated = await waitFor(() => states.slice(statesBefore).some((s) => s.state === "thinking"), 4_000);
  if (delegated) {
    await waitFor(() => {
      const later = states.slice(statesBefore);
      const thinking = later.findIndex((s) => s.state === "thinking");
      return thinking !== -1 && later.slice(thinking).some((s) => s.state === "listening");
    }, 150_000);
  }
  const handedAt = handed[handedBefore] ?? null;
  if (handedAt !== null) await waitFor(() => audioOn.some((at) => at > handedAt), 10_000);
  const isLast = index === questions.length - 1;
  let barge: { at: number; voiceStoppedAfterMs: number | null } | null = null;
  if (isLast && bargeWav !== null) {
    // Talk over the answer once it has been playing for a second.
    await Bun.sleep(1_000);
    tellPhone({ t: "play", wav: bargeWav, name: "barge" });
    const bargeAt = Date.now();
    await waitFor(() => audioOff.some((at) => at > bargeAt), 5_000);
    const stopped = audioOff.find((at) => at > bargeAt) ?? null;
    // live_phone.py reports "off" after 500 ms of quiet; the voice stopped that much earlier.
    barge = { at: rel(bargeAt), voiceStoppedAfterMs: stopped === null ? null : stopped - 500 - bargeAt };
  }
  await quiet(1_500, 30_000);
  const firstAudio = audioOn.find((at) => at > speechEnd) ?? null;
  const answerAudio = handedAt === null ? null : (audioOn.find((at) => at > handedAt) ?? null);
  const since = (at: number | null | undefined): number | null => (at === null || at === undefined ? null : at - speechEnd);
  results.push({
    question: question.text,
    answeredBy: delegated ? "nova (delegated)" : "voice",
    voiceSaid: voiceDeltas
      .filter((entry) => entry.at > speechEnd)
      .map((entry) => entry.text)
      .join("")
      .trim(),
    ms: {
      speechEndToFirstAudio: since(firstAudio),
      speechEndToDelegation: since(delegations[delegationsBefore]),
      speechEndToAnswerHanded: since(handedAt),
      speechEndToAnswerAudio: since(answerAudio ?? (delegated ? null : firstAudio)),
      answerHandedToAnswerAudio: answerAudio === null || handedAt === null ? null : answerAudio - handedAt,
    },
    ...(barge === null ? {} : { barge }),
  });
  voiceDeltas.length = 0;
}

call.end();
tellPhone({ t: "close" });
await Promise.race([phoneClosed, Bun.sleep(8_000)]);
phone.kill();
await Bun.sleep(1_500);
const rows = scripted?.rows ?? remote?.newRows() ?? [];
remote?.close();
const report = {
  agent: values.agent,
  billing,
  ms: {
    pressToAnswer: marks.answerAt === null ? null : marks.answerAt - pressAt,
    pressToSessionStarted: marks.sessionStartedAt === null ? null : marks.sessionStartedAt - pressAt,
    pressToFirstAudio: audioOn[0] === undefined ? null : audioOn[0] - pressAt,
  },
  questions: results,
  billedSeconds: marks.billedSeconds,
  transcript,
  thread: rows,
  states,
  events,
  callLog,
  heard: join(values.out, "heard.wav"),
};
writeFileSync(join(values.out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(0);
