// Sol B4 / Astra parity: phone slash commands on a managed (rpc-ui) lane. One test per mapping row
// of src/assistant/lane-slash.ts.
import { describe, expect, it } from "vitest";
import { type AvailableCommand, capabilities, classifySlash } from "../src/assistant/lane-slash";

const photo = [{ type: "image", data: "AAAA", mimeType: "image/jpeg" }];
const available: AvailableCommand[] = [
  { name: "compact", source: "builtin", description: "Compact", input: { hint: "[focus]" } },
  { name: "model", aliases: ["models"], source: "builtin", description: "Switch model" },
  { name: "handoff", source: "builtin", description: "Hand off" },
  { name: "skill:review", source: "skill", description: "Review skill", input: { hint: "arguments" } },
  { name: "ship", source: "file", description: "Ship it" },
  { name: "canvas", source: "extension", description: "Canvas" },
  { name: "mymcp", source: "mcp_prompt", description: "MCP prompt" },
];

describe("classifySlash (Sol B4 / Astra parity)", () => {
  it("plain text is a prompt, with or without photos", () => {
    expect(classifySlash("hello", [], available)).toEqual({ kind: "prompt", message: "hello" });
    expect(classifySlash("look", photo, available)).toEqual({ kind: "prompt", message: "look" });
  });

  it("skills and file commands go through prompt as typed", () => {
    expect(classifySlash("/skill:review the diff", [], available)).toEqual({ kind: "prompt", message: "/skill:review the diff" });
    expect(classifySlash("/skill:unlisted x", [], available)).toEqual({ kind: "prompt", message: "/skill:unlisted x" });
    expect(classifySlash("/ship now", [], available)).toEqual({ kind: "prompt", message: "/ship now" });
  });

  it("Sol SF slash / Astra 7: a skill or file command captioning photos is literalized before dispatch, photos kept", () => {
    expect(classifySlash("/skill:review the diff", photo, available)).toEqual({ kind: "prompt", message: " /skill:review the diff" });
    expect(classifySlash("/skill:unlisted x", photo, available)).toEqual({ kind: "prompt", message: " /skill:unlisted x" });
    expect(classifySlash("/ship now", photo, available)).toEqual({ kind: "prompt", message: " /ship now" });
    expect(classifySlash("/shrug ok", photo, available)).toEqual({ kind: "prompt", message: " /shrug ok" });
  });

  it("Sol SF slash / Astra 7: inherited object keys are unknown words, never a lane operation or a refusal", () => {
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf", "isPrototypeOf", "__defineGetter__"]) {
      expect(classifySlash(`/${name}`, [], available), name).toEqual({ kind: "prompt", message: `/${name}` });
      expect(classifySlash(`/${name} x`, [], []), name).toEqual({ kind: "prompt", message: `/${name} x` });
    }
  });

  it("extension and mcp commands go through prompt; with photos the caption goes literally", () => {
    expect(classifySlash("/canvas start", [], available)).toEqual({ kind: "prompt", message: "/canvas start" });
    expect(classifySlash("/mymcp", [], available)).toEqual({ kind: "prompt", message: "/mymcp" });
    expect(classifySlash("/canvas start", photo, available)).toEqual({ kind: "prompt", message: " /canvas start" });
  });

  it("headless builtins go through prompt (omp runs them), aliases and colon form included", () => {
    expect(classifySlash("/model opus", [], available)).toEqual({ kind: "prompt", message: "/model opus" });
    expect(classifySlash("/models", [], available)).toEqual({ kind: "prompt", message: "/models" });
    expect(classifySlash("/model:opus", [], available)).toEqual({ kind: "prompt", message: "/model:opus" });
    expect(classifySlash("/handoff", photo, available)).toEqual({ kind: "prompt", message: " /handoff" });
  });

  it("/compact maps to RPC compact, instructions carried", () => {
    expect(classifySlash("/compact", [], available)).toEqual({ kind: "rpc", command: { type: "compact" } });
    expect(classifySlash("/compact keep the API notes", [], available)).toEqual({
      kind: "rpc",
      command: { type: "compact", customInstructions: "keep the API notes" },
    });
  });

  it("/goal reads map to RPC goal get", () => {
    for (const text of ["/goal", "/goal status", "/goal get", "/goal show", "/goal set", "/goal create"]) {
      expect(classifySlash(text, [], available), text).toEqual({ kind: "rpc", command: { type: "goal", op: "get" } });
    }
  });

  it("/goal pause|resume|drop|clear map to native RPC goal ops", () => {
    for (const op of ["pause", "resume", "drop"] as const) {
      expect(classifySlash(`/goal ${op}`, [], available)).toEqual({ kind: "rpc", command: { type: "goal", op } });
    }
    expect(classifySlash("/goal clear", [], available)).toEqual({ kind: "rpc", command: { type: "goal", op: "drop" } });
  });

  it("Sol SF slash: /goal <objective> and set/create are one RPC goal create, never a drop first (omp refuses it while a goal exists)", () => {
    const create = (objective: string) => ({ kind: "rpc", command: { type: "goal", op: "create", objective } });
    expect(classifySlash("/goal ship the beta", [], available)).toEqual(create("ship the beta"));
    expect(classifySlash("/goal set ship the beta", [], available)).toEqual(create("ship the beta"));
    expect(classifySlash("/goal create ship it", [], available)).toEqual(create("ship it"));
    expect(classifySlash("/goal pause now please", [], available)).toEqual(create("pause now please"));
  });

  it("/goal budget is refused visibly (RPC sets a budget only at create)", () => {
    const decision = classifySlash("/goal budget 5000", [], available);
    expect(decision.kind).toBe("refuse");
  });

  it("/new is a fresh lane launch, /exit /quit /q a managed close", () => {
    expect(classifySlash("/new", [], available)).toEqual({ kind: "lane", op: "new" });
    for (const text of ["/exit", "/quit", "/q"]) {
      expect(classifySlash(text, [], available), text).toEqual({ kind: "lane", op: "exit" });
    }
  });

  it("/new and /exit with arguments are refused, never sent to the model", () => {
    expect(classifySlash("/new please", [], available).kind).toBe("refuse");
    expect(classifySlash("/exit:now", [], available).kind).toBe("refuse");
  });

  it("TUI-only builtins are refused visibly with what to do instead", () => {
    for (const text of ["/plan", "/settings", "/status", "/hotkeys"]) {
      const decision = classifySlash(text, [], available);
      expect(decision.kind, text).toBe("refuse");
      if (decision.kind === "refuse") expect(decision.message, text).toMatch(/only works in the omp terminal\. \S/);
    }
  });

  it("Sol SF slash: builtins omp offers over RPC but Relay does not wire say so, not 'terminal-only'", () => {
    for (const text of ["/btw what is x", "/live", "/login", "/logout", "/resume", "/tree", "/fork", "/rewind", "/branch"]) {
      const decision = classifySlash(text, [], available);
      expect(decision.kind, text).toBe("refuse");
      if (decision.kind === "refuse") {
        expect(decision.message, text).toMatch(/isn't wired in Relay\. \S/);
        expect(decision.message, text).not.toContain("terminal");
      }
    }
  });

  it("a non-builtin command listed under a TUI-only name runs as omp would run it", () => {
    const shadow: AvailableCommand[] = [{ name: "plan", source: "extension" }];
    expect(classifySlash("/plan x", [], shadow)).toEqual({ kind: "prompt", message: "/plan x" });
  });

  it("unknown /word goes to the model as typed", () => {
    expect(classifySlash("/shrug ok", [], available)).toEqual({ kind: "prompt", message: "/shrug ok" });
    expect(classifySlash("/", [], available)).toEqual({ kind: "prompt", message: "/" });
  });

  it("a consumed slash caption with photos keeps the photos: literal prompt for every consuming row", () => {
    for (const text of ["/compact", "/goal ship it", "/goal budget 9", "/new", "/exit", "/resume", "/model x"]) {
      expect(classifySlash(text, photo, available), text).toEqual({ kind: "prompt", message: ` ${text}` });
    }
  });
});

describe("capabilities (Sol B4: truthful menu)", () => {
  it("lists the mapped lane commands plus omp's headless list, no TUI-only entries, no duplicates", () => {
    const names = capabilities(available).map((c) => c.name);
    expect(names.slice(0, 3)).toEqual(["new", "exit", "goal"]);
    expect(names).toContain("compact");
    expect(names).toContain("skill:review");
    expect(names).not.toContain("resume");
    expect(new Set(names).size).toBe(names.length);
    expect(capabilities(available).find((c) => c.name === "compact")?.hint).toBe("[focus]");
  });
});
