// The flip's positive owner check (`src/assistant/session-lease.ts`): who holds an omp session's
// write lease (`<session-owners>/<id>.lock`, a flock on macOS, omp://session.md).
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sessionLeaseHolders, sessionOwnersDir } from "../src/assistant/session-lease";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A dir with lease file `<id>.lock` and a fake `lsof` that prints `out` to stdout and `err` to stderr and exits `code`. */
function fixture(o: { code: number; out?: string; err?: string; lease?: boolean }): { dir: string; lsof: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lease-")));
  roots.push(dir);
  if (o.lease !== false) writeFileSync(join(dir, "sess-1.lock"), "");
  const lsof = join(dir, "lsof");
  writeFileSync(lsof, `#!/bin/sh\nprintf '%s' '${o.out ?? ""}'\nprintf '%s' '${o.err ?? ""}' >&2\nexit ${String(o.code)}\n`);
  chmodSync(lsof, 0o755);
  return { dir, lsof };
}

describe("session lease holders", () => {
  it("lists the pids that have the lease file open", async () => {
    const f = fixture({ code: 0, out: "123\n456\n" });
    expect(await sessionLeaseHolders("sess-1", f.dir, 2_000, f.lsof)).toEqual([123, 456]);
  });

  it("none when nothing has it open (lsof exits 1, silent) or no lease file exists", async () => {
    const quiet = fixture({ code: 1 });
    expect(await sessionLeaseHolders("sess-1", quiet.dir, 2_000, quiet.lsof)).toEqual([]);
    const none = fixture({ code: 0, out: "999\n", lease: false });
    expect(await sessionLeaseHolders("sess-1", none.dir, 2_000, none.lsof)).toEqual([]);
  });

  it("rejects when it cannot tell: an lsof error, garbage, or a session id that is not one", async () => {
    const failed = fixture({ code: 1, err: "lsof: status error" });
    await expect(sessionLeaseHolders("sess-1", failed.dir, 2_000, failed.lsof)).rejects.toThrow(/status error/);
    const garbage = fixture({ code: 0, out: "abc\n" });
    await expect(sessionLeaseHolders("sess-1", garbage.dir, 2_000, garbage.lsof)).rejects.toThrow(/answered/);
    await expect(sessionLeaseHolders("../etc", garbage.dir, 2_000, garbage.lsof)).rejects.toThrow(/not one omp writes/);
  });

  it("reads the owners dir as omp does: $XDG_STATE_HOME/omp/run/session-owners, else ~/.omp/run/session-owners", () => {
    expect(sessionOwnersDir({ XDG_STATE_HOME: "/x/state" })).toBe("/x/state/omp/run/session-owners");
    expect(sessionOwnersDir({})).toMatch(/\/\.omp\/run\/session-owners$/);
  });
});
