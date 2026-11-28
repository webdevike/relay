import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { laneTranscripts, managedLanesOf, MAX_SESSION_CHUNK, SessionFiles } from "../src/agents/session-files";
import { herdrStore, LaneStore } from "../src/assistant/lane-store";

const HASH = "a".repeat(64);
const PNG = Buffer.from("89504e470d0a1a0a0000", "hex");
let root: string;
let files: SessionFiles;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "relay-session-files-"));
  const agent = join(root, "agent");
  const chat = join(agent, "sessions", "-Eva");
  mkdirSync(join(chat, "2026-10-01T00-00-00-000Z_old"), { recursive: true });
  mkdirSync(join(agent, "blobs"), { recursive: true });
  writeFileSync(join(chat, "2026-10-01T00-00-00-000Z_old.jsonl"), "old\n");
  utimesSync(join(chat, "2026-10-01T00-00-00-000Z_old.jsonl"), 1000, 1000);
  writeFileSync(join(chat, "2026-10-02T00-00-00-000Z_new.jsonl"), "0123456789");
  writeFileSync(join(chat, "2026-10-01T00-00-00-000Z_old", "Sub.jsonl"), "subagent\n");
  writeFileSync(join(chat, "notes.txt"), "x");
  writeFileSync(join(root, "secret.jsonl"), "secret");
  symlinkSync(join(root, "secret.jsonl"), join(chat, "link.jsonl"));
  symlinkSync(root, join(agent, "sessions", "escape"));
  writeFileSync(join(agent, "blobs", `${HASH}.png`), PNG);
  files = new SessionFiles(root);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("SessionFiles", () => {
  it("lists top-level .jsonl transcripts newest first with size and mtime", () => {
    const list = files.list();
    expect(list.map((f) => [f.dir, f.name, f.size])).toEqual([
      ["-Eva", "2026-10-02T00-00-00-000Z_new.jsonl", 10],
      ["-Eva", "2026-10-01T00-00-00-000Z_old.jsonl", 4],
    ]);
    expect(list[1]?.mtime).toBe(1_000_000);
  });

  it("reads raw bytes from an offset, bounded by limit and the frame cap", () => {
    const name = "2026-10-02T00-00-00-000Z_new.jsonl";
    expect(files.read(undefined, "-Eva", name, 3, 4)).toEqual({ data: Buffer.from("3456").toString("base64"), size: 10 });
    expect(files.read(undefined, "-Eva", name, 10)).toEqual({ data: "", size: 10 });
    writeFileSync(join(root, "agent", "sessions", "-Eva", name), Buffer.alloc(MAX_SESSION_CHUNK + 10, 1));
    const chunk = files.read(undefined, "-Eva", name, 0, MAX_SESSION_CHUNK * 4);
    expect(Buffer.from(chunk?.data ?? "", "base64").length).toBe(MAX_SESSION_CHUNK);
    expect(chunk?.size).toBe(MAX_SESSION_CHUNK + 10);
  });

  it("refuses traversal, absolute paths, symlinks out and non-transcripts", () => {
    expect(files.read(undefined, "..", "secret.jsonl", 0)).toBeNull();
    expect(files.read(undefined, "-Eva", "../../../secret.jsonl", 0)).toBeNull();
    expect(files.read(undefined, root, "secret.jsonl", 0)).toBeNull();
    expect(files.read(undefined, "-Eva", join(root, "secret.jsonl"), 0)).toBeNull();
    expect(files.read(undefined, "-Eva", "link.jsonl", 0)).toBeNull();
    expect(files.read(undefined, "escape", "secret.jsonl", 0)).toBeNull();
    expect(files.read(undefined, "-Eva", "notes.txt", 0)).toBeNull();
    expect(files.read(undefined, "-Eva/2026-10-01T00-00-00-000Z_old", "Sub.jsonl", 0)).toBeNull();
    expect(files.read("..", "agent", "x.jsonl", 0)).toBeNull();
    expect(files.blob("../secret")).toBeNull();
  });

  it("reads a subagent transcript by its parent folders and refuses escapes", () => {
    const old = "2026-10-01T00-00-00-000Z_old";
    expect(files.read(undefined, "-Eva", "Sub.jsonl", 0, undefined, old)).toEqual({ data: Buffer.from("subagent\n").toString("base64"), size: 9 });
    expect(files.read(undefined, "-Eva", "Sub.jsonl", 0, undefined, `${old}/..`)).toBeNull();
    expect(files.read(undefined, "-Eva", "Sub.jsonl", 0, undefined, "../..")).toBeNull();
    expect(files.read(undefined, "-Eva", "Sub.jsonl", 0, undefined, "missing")).toBeNull();
    expect(files.read(undefined, "-Eva", "Sub.jsonl", 0, undefined, "")).toBeNull();
  });

  it("lists a recent transcript's subagent files (not omp's change journal) and reads their result notes", () => {
    const chat = join(root, "agent", "sessions", "-Eva");
    const recent = "2026-10-02T00-00-00-000Z_new";
    mkdirSync(join(chat, recent, "Scout"), { recursive: true });
    writeFileSync(join(chat, recent, "Scout.jsonl"), "{}\n");
    writeFileSync(join(chat, recent, "Scout.md"), "\"Found it.\"");
    writeFileSync(join(chat, recent, "notes.txt"), "x");
    writeFileSync(join(chat, recent, "changes.jsonl"), '{"type":"call"}\n');
    utimesSync(join(chat, recent, "Scout.md"), 2000, 2000);
    writeFileSync(join(chat, `${recent}.md`), "top");
    const list = files.list();
    expect(list[0]?.subs?.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "Scout.jsonl", size: 3, mtime: expect.any(Number) as number },
      { name: "Scout.md", size: 11, mtime: 2_000_000 },
    ]);
    // An old transcript lists none, even with a subagent folder.
    expect(list[1]?.subs).toBeUndefined();
    expect(files.read(undefined, "-Eva", "Scout.md", 0, undefined, recent)).toEqual({ data: Buffer.from("\"Found it.\"").toString("base64"), size: 11 });
    expect(files.read(undefined, "-Eva", "notes.txt", 0, undefined, recent)).toBeNull();
    expect(files.read(undefined, "-Eva", `${recent}.md`, 0)).toBeNull();
  });

  it("returns a blob's bytes and mime by hash", () => {
    expect(files.blob(HASH)).toEqual({ mime: "image/png", data: PNG.toString("base64") });
    expect(files.blob("b".repeat(64))).toBeNull();
  });

  it("finds the transcript for an omp session id", () => {
    expect(files.fileForSessionId("new")).toEqual({ path: join(root, "agent", "sessions", "-Eva", "2026-10-02T00-00-00-000Z_new.jsonl") });
    expect(files.fileForSessionId("missing")).toBeNull();
  });

  it("lists, reads and finds transcripts and blobs in named profile stores", () => {
    const work = join(root, "profiles", "work", "agent");
    const name = "2026-10-03T00-00-00-000Z_w1.jsonl";
    mkdirSync(join(work, "sessions", "-Eva"), { recursive: true });
    mkdirSync(join(work, "blobs"));
    writeFileSync(join(work, "sessions", "-Eva", name), "work\n");
    writeFileSync(join(work, "blobs", "c".repeat(64)), PNG);
    mkdirSync(join(root, "profiles", "empty"));
    expect(files.list().map((f) => [f.profile, f.dir, f.name])).toEqual([
      ["work", "-Eva", name],
      [undefined, "-Eva", "2026-10-02T00-00-00-000Z_new.jsonl"],
      [undefined, "-Eva", "2026-10-01T00-00-00-000Z_old.jsonl"],
    ]);
    expect(files.read("work", "-Eva", name, 0)).toEqual({ data: Buffer.from("work\n").toString("base64"), size: 5 });
    expect(files.read(undefined, "-Eva", name, 0)).toBeNull();
    expect(files.read("empty", "-Eva", name, 0)).toBeNull();
    expect(files.fileForSessionId("w1")).toEqual({ profile: "work", path: join(work, "sessions", "-Eva", name) });
    expect(files.blob("c".repeat(64))).toEqual({ mime: "image/png", data: PNG.toString("base64") });
  });
});

// Astra "Desktop read-only chat, history and artifacts": a managed lane's transcripts sit under
// `<relay config>/omp-sessions/<id>/<launchId>/`, outside every omp store, named only by `<id>.lane.json`.
describe("SessionFiles managed lanes", () => {
  const L1 = "11111111-1111-4111-8111-111111111111";
  const L2 = "22222222-2222-4222-8222-222222222222";
  const OLD = "2026-11-01T00-00-00-000Z_mold.jsonl";
  const LIVE = "2026-11-02T00-00-00-000Z_mlive.jsonl";
  let assistants: string;
  let sessions: string;
  let store: LaneStore;
  const launch = (launchId: string, name: string, text: string): string => {
    const dir = join(sessions, "nova", launchId);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, text);
    return file;
  };
  const managed = (): SessionFiles => new SessionFiles(root, Date.now, managedLanesOf(store, sessions));
  const decode = (chunk: { data: string } | null): string | null => (chunk === null ? null : Buffer.from(chunk.data, "base64").toString());

  beforeEach(() => {
    assistants = join(root, "relay", "assistants");
    sessions = join(root, "relay", "omp-sessions");
    store = new LaneStore(assistants);
  });

  it("lists and tails the live managed file, then reads the earlier launches after a rotation (live open + earlier rows)", () => {
    const oldFile = launch(L1, OLD, "old rows\n");
    const live = launch(L2, LIVE, "live");
    store.write("nova", { v: 1, history: [oldFile], sessionFile: live });
    const f = managed();
    const listed = f.list().filter((entry) => entry.dir.startsWith("managed~"));
    expect(listed.map((entry) => [entry.dir, entry.name]).sort()).toEqual([
      [`managed~nova~0~${L1}`, OLD],
      [`managed~nova~1~${L2}`, LIVE],
    ]);
    const liveDir = `managed~nova~1~${L2}`;
    expect(decode(f.read(undefined, liveDir, LIVE, 0))).toBe("live");
    // The tail: bytes appended later are read from the offset the device holds.
    writeFileSync(live, "live more");
    expect(decode(f.read(undefined, liveDir, LIVE, 4))).toBe(" more");
    expect(decode(f.read(undefined, `managed~nova~0~${L1}`, OLD, 0))).toBe("old rows\n");
  });

  it("reads a managed transcript's subagent folder, only below an allowlisted transcript", () => {
    const live = launch(L2, LIVE, "live");
    mkdirSync(join(sessions, "nova", L2, "2026-11-02T00-00-00-000Z_mlive"), { recursive: true });
    writeFileSync(join(sessions, "nova", L2, "2026-11-02T00-00-00-000Z_mlive", "Sub.jsonl"), "sub\n");
    mkdirSync(join(sessions, "nova", L2, "stranger"), { recursive: true });
    writeFileSync(join(sessions, "nova", L2, "stranger", "Sub.jsonl"), "stranger\n");
    store.write("nova", { v: 1, history: [], sessionFile: live });
    const dir = `managed~nova~0~${L2}`;
    const f = managed();
    expect(f.list().find((entry) => entry.dir === dir)?.subs?.map((sub) => sub.name)).toEqual(["Sub.jsonl"]);
    expect(decode(f.read(undefined, dir, "Sub.jsonl", 0, undefined, "2026-11-02T00-00-00-000Z_mlive"))).toBe("sub\n");
    expect(f.read(undefined, dir, "Sub.jsonl", 0, undefined, "stranger")).toBeNull();
  });

  it("refuses a path outside the lane record's allowlist (a launch file no record names, another root, a symlink, a traversal)", () => {
    const live = launch(L2, LIVE, "live");
    launch(L1, "2026-11-01T00-00-00-000Z_unlisted.jsonl", "unlisted");
    writeFileSync(join(root, "secret.jsonl"), "secret");
    symlinkSync(join(root, "secret.jsonl"), join(sessions, "nova", L2, "link.jsonl"));
    // A history entry outside the sessions root, a symlink and another lane's file are never listed.
    const outside = join(root, "elsewhere.jsonl");
    writeFileSync(outside, "outside");
    store.write("nova", {
      v: 1,
      history: [outside, join(sessions, "nova", L2, "link.jsonl"), join(sessions, "other", L1, "x.jsonl")],
      sessionFile: live,
    });
    const f = managed();
    const dir = `managed~nova~3~${L2}`;
    expect(f.list().filter((entry) => entry.dir.startsWith("managed~")).map((entry) => entry.name)).toEqual([LIVE]);
    expect(f.read(undefined, dir, "2026-11-01T00-00-00-000Z_unlisted.jsonl", 0)).toBeNull();
    expect(f.read(undefined, dir, "link.jsonl", 0)).toBeNull();
    expect(f.read(undefined, `managed~nova~3~${L1}`, LIVE, 0)).toBeNull();
    expect(f.read(undefined, "managed~other~0~" + L1, "x.jsonl", 0)).toBeNull();
    expect(f.read(undefined, "managed~nova~0~..", "elsewhere.jsonl", 0)).toBeNull();
    expect(f.read("work", dir, LIVE, 0)).toBeNull();
    // A returned lane (its file renamed to a tombstone) keeps its history readable; remove the tombstone and no record names anything.
    const tombstone = store.retire("nova", new Date());
    expect(managed().read(undefined, dir, LIVE, 0)).not.toBeNull();
    rmSync(tombstone ?? "", { force: true });
    expect(managed().read(undefined, dir, LIVE, 0)).toBeNull();
    expect(managed().list().filter((entry) => entry.dir.startsWith("managed~"))).toEqual([]);
  });

  it("never offers a managed file as a generic resume source (session.ts agent.start resume stays refused)", () => {
    const live = launch(L2, "2026-11-02T00-00-00-000Z_mresume.jsonl", "live");
    store.write("nova", { v: 1, history: [], sessionFile: live });
    const f = managed();
    expect(f.list().some((entry) => entry.name.endsWith("_mresume.jsonl"))).toBe(true);
    expect(f.fileForSessionId("mresume")).toBeNull();
    // A store transcript still resumes.
    expect(f.fileForSessionId("new")).not.toBeNull();
  });

  it("finds a never-indexed older managed file from the lane record after a rotation (artifact history)", () => {
    const first = launch(L1, OLD, "first");
    const second = launch(L2, LIVE, "second");
    // Rotation: the record's sessionFile moved to the second launch and the first became history.
    store.write("nova", { v: 1, history: ["/herdr/era.jsonl", first], sessionFile: second });
    expect(laneTranscripts(store, "nova")).toEqual(["/herdr/era.jsonl", first, second]);
    // Before omp wrote its file the pointer is the launch directory: not a transcript.
    store.write("nova", { v: 1, history: [first], sessionFile: join(sessions, "nova", L2) });
    expect(laneTranscripts(store, "nova")).toEqual([first]);
    // An unknown lane, a held (unparseable) record and a hostile id read nothing.
    expect(laneTranscripts(store, "missing")).toEqual([]);
    expect(laneTranscripts(store, "../x")).toEqual([]);
  });

  // Sol B6 / Astra 8: after a backout the lane file is `<id>.lane.returned-<iso>.json` and the herdr record
  // `<id>.json` holds the history; remote Desktop and artifact lookup keep reading the managed era, read-only.
  describe("after a backout (returned lane)", () => {
    const L0 = "00000000-0000-4000-8000-000000000000";
    const herdrEra = "/h/.omp/agent/sessions/--x--/2026-10-01T00-00-00-000Z_pane.jsonl";
    const SUB = "2026-11-01T00-00-00-000Z_mold";
    /** Managed era in two launches (the older with a subagent file), then backout: tombstone plus the herdr record. */
    function backedOut(opts: { herdrRecord: boolean } = { herdrRecord: true }): { first: string; second: string } {
      const first = launch(L1, OLD, "old rows\n");
      mkdirSync(join(sessions, "nova", L1, SUB), { recursive: true });
      writeFileSync(join(sessions, "nova", L1, SUB, "0-Scout.jsonl"), "scout\n");
      const second = launch(L2, LIVE, "live rows\n");
      store.write("nova", { v: 1, history: [herdrEra, first], sessionFile: second });
      store.retire("nova", new Date("2026-11-27T03:00:00Z"));
      if (opts.herdrRecord) herdrStore(assistants, "nova").save({ history: [herdrEra, first, second], sessionFile: "/h/.omp/agent/sessions/--x--/2026-11-27T03-05-00-000Z_back.jsonl" });
      return { first, second };
    }

    it("a clean remote mirror lists and reads both managed launches and the older launch's subagent after the lane file is gone", () => {
      backedOut();
      expect(store.exists("nova")).toBe(false);
      const f = managed();
      const listed = f.list().filter((entry) => entry.dir.startsWith("managed~"));
      // Positions are those of the lane record (herdr-era entry counts), as before the backout.
      expect(listed.map((entry) => [entry.dir, entry.name]).sort()).toEqual([
        [`managed~nova~1~${L1}`, OLD],
        [`managed~nova~2~${L2}`, LIVE],
      ]);
      expect(decode(f.read(undefined, `managed~nova~1~${L1}`, OLD, 0))).toBe("old rows\n");
      expect(decode(f.read(undefined, `managed~nova~2~${L2}`, LIVE, 0))).toBe("live rows\n");
      expect(decode(f.read(undefined, `managed~nova~1~${L1}`, "0-Scout.jsonl", 0, undefined, SUB))).toBe("scout\n");
    });

    it("lists the same positions before and after the backout, so a mirror keeps its entries", () => {
      const first = launch(L1, OLD, "old rows\n");
      const second = launch(L2, LIVE, "live rows\n");
      store.write("nova", { v: 1, history: [herdrEra, first], sessionFile: second });
      const before = managed().list().filter((entry) => entry.dir.startsWith("managed~")).map((entry) => entry.dir).sort();
      store.retire("nova", new Date("2026-11-27T03:00:00Z"));
      herdrStore(assistants, "nova").save({ history: [herdrEra, first, second], sessionFile: "/h/.omp/agent/sessions/--x--/2026-11-27T03-05-00-000Z_back.jsonl" });
      const after = managed().list().filter((entry) => entry.dir.startsWith("managed~")).map((entry) => entry.dir).sort();
      expect(after).toEqual(before);
    });

    it("reads from the tombstone alone, before any herdr record holds the history", () => {
      backedOut({ herdrRecord: false });
      const f = managed();
      expect(f.list().filter((entry) => entry.dir.startsWith("managed~")).map((entry) => entry.name).sort()).toEqual([OLD, LIVE]);
      expect(decode(f.read(undefined, `managed~nova~1~${L1}`, OLD, 0))).toBe("old rows\n");
    });

    it("a launch no record names, a hostile history entry and another id's file stay unreadable", () => {
      backedOut();
      launch(L0, "2026-10-30T00-00-00-000Z_unlisted.jsonl", "unlisted");
      const f = managed();
      expect(f.read(undefined, `managed~nova~1~${L0}`, "2026-10-30T00-00-00-000Z_unlisted.jsonl", 0)).toBeNull();
      // The herdr-era file is outside the root: never listed, though the herdr record names it.
      expect(f.list().some((entry) => entry.name.endsWith("_pane.jsonl"))).toBe(false);
    });

    it("is never a resume source, returned or not", () => {
      backedOut();
      const f = managed();
      expect(f.list().some((entry) => entry.name === LIVE)).toBe(true);
      expect(f.fileForSessionId("mlive")).toBeNull();
      expect(f.fileForSessionId("mold")).toBeNull();
    });

    it("finds a never-indexed managed file for the first artifact lookup after a backout, from the tombstone or the herdr record", () => {
      const { first, second } = backedOut({ herdrRecord: false });
      // Tombstone only: the herdr-era entry (not a transcript under the root) is still named, in record order.
      expect(laneTranscripts(store, "nova")).toEqual([herdrEra, first, second]);
      herdrStore(assistants, "nova").save({ history: [herdrEra, first, second], sessionFile: "/h/.omp/agent/sessions/--x--/2026-11-27T03-05-00-000Z_back.jsonl" });
      expect(laneTranscripts(store, "nova")).toEqual([herdrEra, first, second, "/h/.omp/agent/sessions/--x--/2026-11-27T03-05-00-000Z_back.jsonl"]);
      // A second managed era (flip again) after the first backout joins in order and without repeats.
      const third = launch("33333333-3333-4333-8333-333333333333", "2026-11-28T00-00-00-000Z_mthird.jsonl", "third");
      store.write("nova", { v: 1, history: [herdrEra, first, second], sessionFile: third });
      expect(laneTranscripts(store, "nova").filter((file) => file.startsWith(sessions))).toEqual([first, second, third]);
    });
  });
});
