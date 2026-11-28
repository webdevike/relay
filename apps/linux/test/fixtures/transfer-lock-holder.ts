// Another process holding (or trying to take) a transfer lock exactly as contract 1 defines it:
// open with O_RDWR | O_CREAT | O_EXLOCK | O_NONBLOCK (darwin), note `<pid> <iso> job`, keep the fd.
import { type ChildProcess, spawn } from "node:child_process";

const TAKE = `
const fs = require("node:fs");
const path = process.argv[1];
const hold = process.argv[2] === "hold";
try {
  const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT | 0x20 | fs.constants.O_NONBLOCK, 0o600);
  fs.ftruncateSync(fd, 0);
  fs.writeSync(fd, process.pid + " " + new Date().toISOString() + " job\\n");
  process.stdout.write("locked\\n");
  if (hold) setInterval(() => undefined, 1000);
} catch (error) {
  process.stdout.write((error.code === "EAGAIN" || error.code === "EWOULDBLOCK" ? "busy" : "error " + error.code) + "\\n");
}
`;

/** A child process that takes the lock at `path` and holds it until killed; resolves once it holds it (rejects if it could not). */
export async function holdTransferLock(path: string, live: ChildProcess[]): Promise<ChildProcess> {
  const proc = spawn(process.execPath, ["-e", TAKE, path, "hold"], { stdio: ["ignore", "pipe", "inherit"] });
  live.push(proc);
  const { promise, resolve, reject } = Promise.withResolvers<ChildProcess>();
  proc.stdout.once("data", (chunk: Buffer) => {
    const said = chunk.toString().trim();
    if (said === "locked") resolve(proc);
    else reject(new Error(`lock holder said ${said}`));
  });
  proc.once("exit", (code) => reject(new Error(`lock holder exited ${String(code)}`)));
  return promise;
}

/** One attempt, in another process, to take the lock at `path` and let it go at once: `locked` or `busy`. */
export async function tryTransferLock(path: string): Promise<string> {
  const proc = spawn(process.execPath, ["-e", TAKE, path, "try"], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  proc.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  const { promise, resolve } = Promise.withResolvers<string>();
  proc.once("exit", () => resolve(out.trim()));
  return promise;
}
