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

/** `sysctl(KERN_PROC_PID)`'s `p_starttime` of the pid in argv, as `sec.µs`, or `null`: the kernel's word, read apart from the code under test. */
const BIRTH = `const { dlopen, FFIType: T, ptr } = require("bun:ffi");
const { sysctl } = dlopen("/usr/lib/libSystem.B.dylib", { sysctl: { args: [T.ptr, T.u32, T.ptr, T.ptr, T.ptr, T.u64], returns: T.i32 } }).symbols;
const pid = Number(process.argv.at(-1)), buf = new Uint8Array(648), len = new BigUint64Array([648n]);
const ok = sysctl(ptr(new Int32Array([1, 14, 1, pid])), 4, ptr(buf), ptr(len), null, 0) === 0 && len[0] === 648n;
const v = new DataView(buf.buffer);
console.log(ok && v.getInt32(40, true) === pid ? v.getBigInt64(0, true) + "." + String(v.getInt32(8, true)).padStart(6, "0") : "null");`;

/** The kernel's birth of `pid` (r15: `sec.µs`, what `kernelBirthOf` reads), null when it does not say. */
export function kernelBirth(pid: number): string | null {
  const out = execFileSync("bun", ["-e", BIRTH, String(pid)], { encoding: "utf8" }).trim();
  return out === "null" ? null : out;
}
