import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { AsrWorker } from "../src/meetings/asr";

// The worker script lives in the signed Relay Host.app and imports a sibling module; a bytecode
// cache written next to it would add a file to the bundle (0.2.133 did: its seal broke).
const python = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"].find(
  (p) => existsSync(p) && spawnSync(p, ["-c", "pass"]).status === 0,
);

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it.skipIf(!python)("the ASR worker never writes bytecode next to its script", async () => {
  dir = mkdtempSync(join(tmpdir(), "asr-bundle-"));
  writeFileSync(
    join(dir, "sib.py"),
    "import os\nopen(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'imported'), 'w').write('ok')\n",
  );
  writeFileSync(join(dir, "worker.py"), "import sys\nimport sib\nsys.stdin.read()\n");
  const worker = new AsrWorker({
    onLine: () => {},
    onTurns: () => {},
    onRestart: () => {},
    log: () => {},
    python: python!,
    script: join(dir, "worker.py"),
  });
  worker.open("m1", 1, 2, "Isaac");
  const t0 = Date.now();
  // A real CPython writes its cache before running the module, so the marker file is the signal; the
  // worker exposes no event for it, hence the bounded poll.
  while (!existsSync(join(dir, "imported")) && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 20));
  worker.stop();
  expect(existsSync(join(dir, "imported"))).toBe(true);
  expect(existsSync(join(dir, "__pycache__"))).toBe(false);
});
