// A seed (`recap.ts` stand-in). By default it never finishes: it writes its pid to `--pidfile=<path>` and waits
// to be killed, as a slow recap in flight would. `--quick`: it answers `nothing to recap` at once. Run with bun.
import { renameSync, writeFileSync } from "node:fs";

if (process.argv.includes("--quick")) {
  console.log("nothing to recap");
  process.exit(0);
}
const pidfile = process.argv.find((arg) => arg.startsWith("--pidfile="))?.slice("--pidfile=".length);
if (pidfile !== undefined) {
  writeFileSync(`${pidfile}.tmp`, String(process.pid));
  renameSync(`${pidfile}.tmp`, pidfile);
}
setInterval(() => undefined, 1 << 30);
