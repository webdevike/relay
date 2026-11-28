// The flip's positive owner check (`src/assistant/session-lease.ts`): who holds an omp session's
// write lease (`<session-owners>/<id>.lock`, a flock on macOS, omp://session.md) and who has its
// transcript open for writing.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type SessionHolder, sessionHolders, sessionOwnersDir } from "../src/assistant/session-lease";

const roots: string[] = [];
const procs: ChildProcess[] = [];
afterEach(() => {
  for (const proc of procs.splice(0)) proc.kill("SIGKILL");
  for (const root of roots.splice(0)) {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A dir with lease file `sess-1.lock` and transcript `t.jsonl`, and a fake `lsof` that answers `lease`
 * for the lock and `transcript` for the transcript (stdout, stderr, exit code each), logging its calls.
 */
function fixture(o: {
  lease?: { code: number; out?: string; err?: string } | false;
  transcript?: { code: number; out?: string; err?: string } | false;
}): { dir: string; file: string; lsof: string; calls: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lease-")));
  roots.push(dir);
  const file = join(dir, "t.jsonl");
  if (o.lease !== false) writeFileSync(join(dir, "sess-1.lock"), "");
  if (o.transcript !== false) writeFileSync(file, "{}\n");
  const calls = join(dir, "calls");
  const answer = (a: { code: number; out?: string; err?: string } | false | undefined): string =>
    a === false || a === undefined ? "exit 1" : `printf '${a.out ?? ""}'; printf '%s' '${a.err ?? ""}' >&2; exit ${String(a.code)}`;
  const lsof = join(dir, "lsof");
  writeFileSync(lsof, `#!/bin/sh\necho "$*" >> '${calls}'\ncase "$*" in\n  *.lock) ${answer(o.lease)} ;;\n  *) ${answer(o.transcript)} ;;\nesac\n`);
  chmodSync(lsof, 0o755);
  return { dir, file, lsof, calls };
}

describe("session holders", () => {
  it("lists the lease holders and the transcript's writers (mode w or u); a reader is not a writer", async () => {
    const f = fixture({ lease: { code: 0, out: "123\\n" }, transcript: { code: 0, out: "p123\\nf5\\naw\\np456\\nf7\\nar\\np789\\nf3\\nau\\n" } });
    expect(await sessionHolders("sess-1", f.file, f.dir, 2_000, f.lsof)).toEqual([
      { pid: 123, lease: true, writer: true },
      { pid: 789, lease: false, writer: true },
    ]);
  });

  it("none when nothing has them open (lsof exits 1, silent) or neither file exists (ENOENT)", async () => {
    const quiet = fixture({ lease: { code: 1 }, transcript: { code: 1 } });
    expect(await sessionHolders("sess-1", quiet.file, quiet.dir, 2_000, quiet.lsof)).toEqual([]);
    const none = fixture({ lease: false, transcript: false });
    expect(await sessionHolders("sess-1", none.file, none.dir, 2_000, none.lsof)).toEqual([]);
  });

  it("rejects when it cannot tell: an lsof error, garbage, or a session id omp does not name its lease after", async () => {
    const failed = fixture({ lease: { code: 1, err: "lsof: status error" } });
    await expect(sessionHolders("sess-1", failed.file, failed.dir, 2_000, failed.lsof)).rejects.toThrow(/status error/);
    const garbage = fixture({ lease: { code: 0, out: "abc\\n" } });
    await expect(sessionHolders("sess-1", garbage.file, garbage.dir, 2_000, garbage.lsof)).rejects.toThrow(/answered/);
    const badRows = fixture({ lease: { code: 1 }, transcript: { code: 0, out: "x1\\n" } });
    await expect(sessionHolders("sess-1", badRows.file, badRows.dir, 2_000, badRows.lsof)).rejects.toThrow(/answered/);
    await expect(sessionHolders("../etc", garbage.file, garbage.dir, 2_000, garbage.lsof)).rejects.toThrow(/not one omp names its lease after/);
    // omp hashes an id with a dot (`h-<hash>`): its lease is not `<id>.lock`, so the host cannot name it.
    await expect(sessionHolders("a.b", garbage.file, garbage.dir, 2_000, garbage.lsof)).rejects.toThrow(/not one omp names its lease after/);
  });

  it("r8 Astra §8: a lease file behind a directory the host cannot enter rejects before lsof runs (unknown, not none)", async () => {
    const f = fixture({ lease: { code: 0, out: "123\\n" } });
    const owners = join(f.dir, "owners");
    mkdirSync(owners);
    writeFileSync(join(owners, "sess-1.lock"), "");
    chmodSync(owners, 0o000);
    try {
      await expect(sessionHolders("sess-1", f.file, owners, 2_000, f.lsof)).rejects.toThrow(/cannot be inspected/);
    } finally {
      chmodSync(owners, 0o700);
    }
    expect(() => openSync(f.calls, "r")).toThrow(/ENOENT/);
  });

  it("r8 §8: a transcript behind a directory the host cannot enter rejects (unknown, not none)", async () => {
    const f = fixture({ lease: { code: 1 } });
    const locked = join(f.dir, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "t.jsonl"), "{}\n");
    chmodSync(locked, 0o000);
    try {
      await expect(sessionHolders("sess-1", join(locked, "t.jsonl"), f.dir, 2_000, f.lsof)).rejects.toThrow(/transcript .* cannot be inspected/);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("finds a real process holding the lease file and one writing the transcript (the real lsof)", async () => {
    const f = fixture({});
    const lock = join(f.dir, "sess-1.lock");
    // Each opens its file, says so, then becomes `sleep` (same pid, fd kept).
    const holder = spawn("/bin/sh", ["-c", `exec 3<'${lock}'; echo ready; exec sleep 30`]);
    const writer = spawn("/bin/sh", ["-c", `exec 4>>'${f.file}'; echo ready; exec sleep 30`]);
    procs.push(holder, writer);
    await Promise.all([once(holder.stdout, "data"), once(writer.stdout, "data")]);
    const seen: SessionHolder[] = await sessionHolders("sess-1", f.file, f.dir);
    expect(seen).toEqual(
      expect.arrayContaining([
        { pid: holder.pid, lease: true, writer: false },
        { pid: writer.pid, lease: false, writer: true },
      ]),
    );
  });

  it("reads the owners dir as omp does: $XDG_STATE_HOME/omp/run/session-owners, else ~/.omp/run/session-owners", () => {
    expect(sessionOwnersDir({ XDG_STATE_HOME: "/x/state" })).toBe("/x/state/omp/run/session-owners");
    expect(sessionOwnersDir({})).toMatch(/\/\.omp\/run\/session-owners$/);
  });
});
