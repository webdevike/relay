// Release-to-text timing for fn dictation, without the fn key or the microphone: runs the helper
// with RELAY_DICTATION_FIXTURE (Recorder.swift plays a recorded clip in real time in place of the
// mic), drives it over the same JSON-lines protocol as Relay (desktop src/main/dictation/index.ts)
// and does the same cleanup step (cleanup.ts: the socket opened once the press counts as a hold,
// skipped when the words have nothing to clean). Nothing is pasted.
//
//   sh build.sh && node bench.ts short.wav long.wav [--runs 5] [--helper <RelayDictation binary>]
//
// Per run: `stop` (fn released, mic closed) to `transcript`, then cleanup, plus when the live words
// showed while the clip played.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { needsCleanup, openCleanupLine } from "../desktop/src/main/dictation/cleanup.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  const [value] = args.splice(i, 2).slice(1);
  return value ?? fallback;
};
const runs = Number(flag("--runs", "5"));
const helper = flag(
  "--helper",
  path.join(import.meta.dirname, "build/Relay Dictation.app/Contents/MacOS/RelayDictation"),
);
const clips = args;
const key =
  process.env.OPENAI_API_KEY ??
  /^(?:export\s+)?OPENAI_API_KEY=["']?([^"'\n]+)/m.exec(
    readFileSync(path.join(homedir(), "Eva/secrets/openai.env"), "utf8"),
  )?.[1];
if (!key) throw new Error("no OpenAI key");

type Event = { event: string; [k: string]: unknown };

const seconds = (clip: string): number =>
  Number(
    /estimated duration: ([\d.]+)/.exec(execFileSync("afinfo", [clip], { encoding: "utf8" }))![1],
  );

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

for (const clip of clips) {
  const duration = seconds(clip);
  const child = spawn(helper, [], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, RELAY_DICTATION_FIXTURE: path.resolve(clip) },
  });
  let waiter: ((e: Event) => void) | null = null;
  let partials: { at: number; text: string }[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const e = JSON.parse(line) as Event;
    if (e.event === "partial") partials.push({ at: performance.now(), text: String(e.text) });
    waiter?.(e);
  });
  const next = (event: string, state?: string): Promise<Event> => {
    const { promise, resolve, reject } = Promise.withResolvers<Event>();
    waiter = (e) => {
      if (e.event === event && (state === undefined || e.state === state)) resolve(e);
      else if (e.event === "error") reject(new Error(String(e.message)));
    };
    return promise;
  };
  const send = (cmd: object): void => void child.stdin.write(`${JSON.stringify(cmd)}\n`);

  await next("model", "ready");
  const rows: { transcribe: number; cleanup: number; firstPartial: number | null }[] = [];
  let text = "";
  let started = 0;
  let cleaned = "";
  for (let run = 0; run < runs; run++) {
    partials = [];
    started = performance.now();
    send({ cmd: "start" });
    // Relay opens the socket when the press becomes a hold (250 ms) and shows the indicator.
    await sleep(250);
    const line = openCleanupLine(key);
    // Let go of fn a quarter second after the clip ends, as after the last word.
    await sleep(duration * 1000);
    const released = performance.now();
    const heard = next("transcript");
    send({ cmd: "stop" });
    text = String((await heard).text);
    const transcribed = performance.now();
    if (needsCleanup(text)) {
      cleaned = await line.clean(text).catch((e: Error) => `(cleanup failed: ${e.message})`);
    } else {
      line.close();
      cleaned = "(nothing to clean: typed as heard)";
    }
    const done = performance.now();
    rows.push({
      transcribe: transcribed - released,
      cleanup: done - transcribed,
      firstPartial: partials[0] ? partials[0].at - started : null,
    });
    console.log(
      `${path.basename(clip)} run ${run + 1}: stop->transcript ${(transcribed - released).toFixed(0)} ms, cleanup ${(done - transcribed).toFixed(0)} ms, partials ${partials.length}`,
    );
  }
  child.stdin.end();
  const col = (pick: (r: (typeof rows)[number]) => number | null): string => {
    const xs = rows.map(pick).filter((x): x is number => x !== null);
    return xs.length
      ? `${median(xs).toFixed(0)} ms (min ${Math.min(...xs).toFixed(0)}, max ${Math.max(...xs).toFixed(0)})`
      : "n/a";
  };
  console.log(`\n== ${path.basename(clip)} (${duration.toFixed(1)} s), median of ${runs}`);
  console.log(`  stop -> transcript : ${col((r) => r.transcribe)}`);
  console.log(`  cleanup round trip : ${col((r) => r.cleanup)}`);
  console.log(`  release -> text    : ${col((r) => r.transcribe + r.cleanup)}`);
  console.log(`  first live words   : ${col((r) => r.firstPartial)} after start`);
  console.log(
    `  live words came at (s): ${partials.map((p) => ((p.at - started) / 1000).toFixed(1)).join(" ")}`,
  );
  console.log(`  last live:  ${partials.at(-1)?.text ?? ""}`);
  console.log(`  transcript: ${text}`);
  console.log(`  cleaned:    ${cleaned}\n`);
}
