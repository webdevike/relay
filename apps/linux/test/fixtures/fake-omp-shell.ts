// The fake omp (`fake-omp-rpc.ts`, same flags) in the middle of an ordinary tool call, as omp's embedded
// shell runs one: a long-running external (`/bin/sleep 600`) spawned as its direct child in its own session
// and process group (`detached`), with no fd 3 (omp's externals do not inherit the lane's tag). The
// external's pid is written to `--external-pid=<path>` (atomically). Run with bun.
import "./fake-omp-rpc";
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";

const pidfile = process.argv.find((arg) => arg.startsWith("--external-pid="))?.slice("--external-pid=".length);
const external = spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" });
if (pidfile !== undefined) {
  writeFileSync(`${pidfile}.tmp`, String(external.pid));
  renameSync(`${pidfile}.tmp`, pidfile);
}
