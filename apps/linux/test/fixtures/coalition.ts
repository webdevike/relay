// The lanes' coalition seam for tests (`lane-procs.ts` `coalitionOf`, r11). On the Mini the host is its launchd
// job's only lane-starting member, and another program's processes are in coalitions of their own. A test host
// shares its coalition with whatever else its terminal runs (another test file's lane work, a leftover loop), and a
// test cannot create a coalition (only root can spawn into one). So a test names the processes that are its own:
// those get the kernel's answer, every other one a coalition of its own (`ELSEWHERE`).
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const SOURCE = join(__dirname, "../../src/assistant/lane-procs.ts");

/** No real coalition id: what a process of another program is in, as far as a test host can tell. */
export const ELSEWHERE = -1n;

/** The kernel's coalition of `pid` (`coalitionOf` run in Bun: the unit tests run under Node, which has no `bun:ffi`). */
export function kernelCoalition(pid: number): bigint | null {
  const out = execFileSync("bun", ["-e", `const { coalitionOf } = await import(${JSON.stringify(SOURCE)}); console.log(String(coalitionOf(${String(pid)})))`], { encoding: "utf8" }).trim();
  return out === "null" ? null : BigInt(out);
}

/** The seam: the kernel's answer (`read`) for this process and the processes `own` names, `ELSEWHERE` for every other. */
export function ownCoalition(own: (pid: number) => boolean, read: (pid: number) => bigint | null = kernelCoalition): (pid: number) => bigint | null {
  return (pid) => (pid === process.pid || own(pid) ? read(pid) : ELSEWHERE);
}
