// Astra r14 1's fixture: a daemon in a lane leader's process group serving another client. `bun group-daemon.ts`:
//   leader <dir> [stay]  starts `server <dir>` in its own group (no setsid, no setpgid: it stays a member), and once
//                        the server listens exits (or, with `stay`, runs on, ignoring stdin EOF, as an omp that
//                        does not end on EOF)
//   server <dir>         makes the FIFO <dir>/release and listens on <dir>/s.sock (pid in <dir>/server.pid, then
//                        `ready` on stdout). Each request starts a worker `/bin/sh` with an empty environment (in the
//                        server's group: the leader's), which writes its pid to <dir>/worker.pid and, starting
//                        nothing, waits for a line on the FIFO; the answer is `done` once it exited 0, else
//                        `failed <code> <signal>`
//   client <dir>         an independent client (the test starts it in its own session): sends one request, prints the
//                        answer, exits 0 only on `done`
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";

const [role, dir, mode] = process.argv.slice(2) as [string, string, string | undefined];
const sock = join(dir, "s.sock");

if (role === "leader") {
  const server = spawn(process.execPath, [import.meta.path, "server", dir], { stdio: ["ignore", "pipe", "ignore"] });
  // The server's only stdout line says it listens; then the leader exits, or runs on with `stay`.
  server.stdout.once("data", () => {
    server.stdout.destroy();
    server.unref();
    if (mode === "stay") setInterval(() => undefined, 60_000);
  });
} else if (role === "server") {
  spawnSync("/usr/bin/mkfifo", [join(dir, "release")]);
  createServer((socket) => {
    socket.once("data", () => {
      const worker = spawn("/bin/sh", ["-c", `echo $$ > '${join(dir, "worker.pid")}'; read line < '${join(dir, "release")}'`], { env: {}, stdio: "ignore" });
      worker.once("exit", (code, signal) => socket.end(code === 0 ? "done\n" : `failed ${String(code)} ${String(signal)}\n`));
    });
  }).listen(sock, () => {
    writeFileSync(join(dir, "server.pid"), String(process.pid));
    process.stdout.write("ready\n");
  });
} else if (role === "client") {
  let answer = "";
  const socket = connect(sock, () => socket.write("other-client-work\n"));
  socket.on("data", (chunk) => (answer += chunk.toString()));
  socket.on("close", () => {
    process.stdout.write(answer);
    process.exit(answer.trim() === "done" ? 0 : 1);
  });
  socket.on("error", () => process.exit(2));
} else throw new Error(`unknown role ${role}`);
