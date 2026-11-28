// A seed (`recap.ts` stand-in) that never finishes: it writes its pid to `--pidfile=<path>` and waits to
// be killed, as a slow recap in flight would. Run with bun.
import { renameSync, writeFileSync } from "node:fs";

const pidfile = process.argv.find((arg) => arg.startsWith("--pidfile="))?.slice("--pidfile=".length);
if (pidfile !== undefined) {
  writeFileSync(`${pidfile}.tmp`, String(process.pid));
  renameSync(`${pidfile}.tmp`, pidfile);
}
setInterval(() => undefined, 1 << 30);
