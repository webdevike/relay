import { describe, expect, it } from "vitest";
import { OmpDialogs, type OmpDialogChange } from "../src/agents/omp-ui";
import { AckFailure } from "../src/seams";

function setup(opts: { failWrites?: boolean } = {}) {
  const writes: Record<string, unknown>[] = [];
  const changes: OmpDialogChange[] = [];
  const rows: string[] = [];
  const state = { failWrites: opts.failWrites === true };
  const dialogs = new OmpDialogs({
    write: (frame) => {
      if (state.failWrites) throw new Error("EPIPE");
      writes.push(frame);
    },
    changed: (change) => changes.push(change),
    row: (text) => rows.push(text),
    log: () => {},
    title: "Eva",
  });
  return { dialogs, writes, changes, rows, state };
}

const request = (id: string, method: string, extra: Record<string, unknown> = {}) => ({
  type: "extension_ui_request",
  id,
  method,
  ...extra,
});
const approvalFrame = (id: string, command: string) =>
  request(id, "select", {
    title: `Allow tool: bash\nCommand: ${command}`,
    options: ["Approve", "Approve bash for this session", "Deny"],
  });
const code = (fn: () => void): string | null => {
  try {
    fn();
  } catch (error) {
    if (error instanceof AckFailure) return error.error.code;
    throw error;
  }
  return null;
};

describe("OmpDialogs whole-form ask (set_ask_dialog)", () => {
  const form = request("k1", "ask", {
    questions: [
      { id: "colour", question: "Pick a colour", options: [{ label: "red" }, { label: "blue", description: "calm" }] },
      { id: "extras", question: "Extras?", options: [{ label: "nuts" }, { label: "sprinkles" }], multi: true },
    ],
  });

  it("shows the whole form as one card and answers it in omp's question order", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(form);
    expect(dialogs.pendingAsk()?.questions.map((q) => q.id)).toEqual(["colour", "extras"]);
    dialogs.answerAsk("k1", [
      { id: "extras", selectedOptions: ["nuts", "sprinkles"] },
      { id: "colour", selectedOptions: [], customInput: " green " },
    ]);
    expect(writes).toEqual([
      {
        type: "extension_ui_response",
        id: "k1",
        answers: [
          { id: "colour", selectedOptions: [], customInput: "green" },
          { id: "extras", selectedOptions: ["nuts", "sprinkles"] },
        ],
      },
    ]);
    expect(dialogs.openCount()).toBe(0);
  });

  it("writes nothing and keeps the card for a partial, unknown or over-selected answer", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(form);
    expect(code(() => dialogs.answerAsk("k1", [{ id: "colour", selectedOptions: ["red"] }]))).toBe("invalid_command");
    expect(code(() => dialogs.answerAsk("k1", [{ id: "colour", selectedOptions: ["green"] }, { id: "extras", selectedOptions: [] , customInput: "x" }]))).toBe("invalid_command");
    expect(code(() => dialogs.answerAsk("k1", [{ id: "colour", selectedOptions: ["red", "blue"] }, { id: "extras", selectedOptions: ["nuts"] }]))).toBe("invalid_command");
    expect(writes).toEqual([]);
    expect(dialogs.pendingAsk()?.id).toBe("k1");
  });
});

describe("OmpDialogs mapping", () => {
  it("approval select -> approval card with verbatim command; Approve written after confirmation", () => {
    const { dialogs, writes, changes } = setup();
    dialogs.onRequest(approvalFrame("a1", "echo hi\nsecond line"));
    expect(dialogs.pendingApproval()).toEqual({
      id: "a1",
      toolName: "bash",
      command: "echo hi\nsecond line",
      requiresBiometric: true,
    });
    expect(changes).toHaveLength(1);
    dialogs.decideApproval("a1", true, "biometric");
    expect(writes).toEqual([{ type: "extension_ui_response", id: "a1", value: "Approve" }]);
    expect(changes.at(-1)).toEqual({ kind: "approval.resolved", id: "a1" });
    expect(dialogs.pendingApproval()).toBeNull();
  });

  it("destructive commands carry the pattern name", () => {
    const { dialogs } = setup();
    dialogs.onRequest(approvalFrame("a1", "git push --force origin main"));
    expect(dialogs.pendingApproval()?.destructive).toBe("force push");
  });

  it("Deny needs no confirmation and writes Deny (never the session-wide grant)", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(approvalFrame("a1", "ls"));
    dialogs.decideApproval("a1", false);
    expect(writes).toEqual([{ type: "extension_ui_response", id: "a1", value: "Deny" }]);
    expect(JSON.stringify(writes)).not.toContain("for this session");
  });

  it("approval-shaped select that does not parse -> Deny written + visible row, no card", () => {
    const { dialogs, writes, rows, changes } = setup();
    dialogs.onRequest(request("u1", "select", { title: "Allow tool: bash\nCommand:\n  ✓ a\n  ? b", options: ["Approve", "Deny"] }));
    dialogs.onRequest(request("u2", "select", { title: "Allow tool: bash\nCommand: ls", options: ["Yes", "No"] }));
    expect(writes).toEqual([
      { type: "extension_ui_response", id: "u1", value: "Deny" },
      { type: "extension_ui_response", id: "u2", value: "Deny" },
    ]);
    expect(rows).toHaveLength(2);
    expect(changes).toEqual([]);
    expect(dialogs.openCount()).toBe(0);
  });

  it("other select -> ask with its options; label written as value", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(request("s1", "select", { title: "Pick a colour", options: ["red", "blue"] }));
    expect(dialogs.pendingAsk()).toEqual({
      id: "s1",
      questions: [{ id: "s1", question: "Pick a colour", options: [{ label: "red" }, { label: "blue" }] }],
    });
    dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["blue"] }]);
    expect(writes).toEqual([{ type: "extension_ui_response", id: "s1", value: "blue" }]);
    expect(dialogs.pendingAsk()).toBeNull();
  });

  it("label not in options -> invalid_command, zero writes, card stays", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(request("s1", "select", { title: "Pick", options: ["red", "blue"] }));
    expect(code(() => dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["green"] }]))).toBe("invalid_command");
    expect(code(() => dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: [] }]))).toBe("invalid_command");
    expect(code(() => dialogs.answerAsk("s1", [{ id: "other", selectedOptions: ["red"] }]))).toBe("invalid_command");
    expect(code(() => dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["red"], customInput: "x" }]))).toBe("invalid_command");
    expect(writes).toEqual([]);
    expect(dialogs.pendingAsk()?.id).toBe("s1");
  });

  it("input -> ask with Leave blank; typed text or blank written as value", () => {
    const a = setup();
    a.dialogs.onRequest(request("i1", "input", { title: "Name?", placeholder: "e.g. Ada" }));
    expect(a.dialogs.pendingAsk()?.questions[0]).toEqual({
      id: "i1",
      question: "Name?",
      header: "e.g. Ada",
      options: [{ label: "Leave blank" }],
    });
    a.dialogs.answerAsk("i1", [{ id: "i1", selectedOptions: [], customInput: "Grace" }]);
    expect(a.writes).toEqual([{ type: "extension_ui_response", id: "i1", value: "Grace" }]);

    const b = setup();
    b.dialogs.onRequest(request("i2", "input", { title: "Name?" }));
    b.dialogs.answerAsk("i2", [{ id: "i2", selectedOptions: ["Leave blank"] }]);
    expect(b.writes).toEqual([{ type: "extension_ui_response", id: "i2", value: "" }]);
    expect(code(() => b.dialogs.answerAsk("i2", [{ id: "i2", selectedOptions: [] }]))).toBe("agent_cannot_respond");
  });

  it("editor prefill is the one option (one-line, 200 cap); picking it submits the full prefill", () => {
    const { dialogs, writes } = setup();
    const prefill = `line one\nline two ${"x".repeat(300)}`;
    dialogs.onRequest(request("e1", "editor", { title: "Edit it", prefill }));
    const question = dialogs.pendingAsk()?.questions[0];
    const label = question?.options[0]?.label ?? "";
    expect(label).toHaveLength(200);
    expect(label.endsWith("…")).toBe(true);
    expect(label).not.toContain("\n");
    expect(question?.recommended).toBe(0);
    expect(code(() => dialogs.answerAsk("e1", [{ id: "e1", selectedOptions: ["nope"] }]))).toBe("invalid_command");
    dialogs.answerAsk("e1", [{ id: "e1", selectedOptions: [label] }]);
    expect(writes).toEqual([{ type: "extension_ui_response", id: "e1", value: prefill }]);
  });

  it("editor without prefill shows Leave blank", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(request("e1", "editor", { title: "Edit" }));
    expect(dialogs.pendingAsk()?.questions[0]?.options).toEqual([{ label: "Leave blank" }]);
    dialogs.answerAsk("e1", [{ id: "e1", selectedOptions: ["Leave blank"] }]);
    expect(writes).toEqual([{ type: "extension_ui_response", id: "e1", value: "" }]);
  });

  it("confirm -> Yes/No ask; written as confirmed boolean", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(request("c1", "confirm", { title: "Overwrite?", message: "file exists" }));
    expect(dialogs.pendingAsk()?.questions[0]).toEqual({
      id: "c1",
      question: "Overwrite?",
      header: "file exists",
      options: [{ label: "Yes" }, { label: "No" }],
    });
    dialogs.answerAsk("c1", [{ id: "c1", selectedOptions: ["Yes"] }]);
    dialogs.onRequest(request("c2", "confirm", { title: "Again?", message: "" }));
    dialogs.answerAsk("c2", [{ id: "c2", selectedOptions: ["No"] }]);
    expect(writes).toEqual([
      { type: "extension_ui_response", id: "c1", confirmed: true },
      { type: "extension_ui_response", id: "c2", confirmed: false },
    ]);
  });

  it("phone cancel writes cancelled and resolves the card as unanswered", () => {
    const { dialogs, writes, changes } = setup();
    dialogs.onRequest(request("s1", "select", { title: "Pick", options: ["a"] }));
    dialogs.cancelAsk("s1");
    expect(writes).toEqual([{ type: "extension_ui_response", id: "s1", cancelled: true }]);
    expect(changes.at(-1)).toEqual({ kind: "ask.resolved", id: "s1", answered: false });
  });

  it("omp cancel frame resolves the card and writes nothing", () => {
    const { dialogs, writes, changes } = setup();
    dialogs.onRequest(request("s1", "select", { title: "Pick", options: ["a"] }));
    dialogs.onRequest({ type: "extension_ui_request", id: "x", method: "cancel", targetId: "s1" });
    expect(writes).toEqual([]);
    expect(changes.at(-1)).toEqual({ kind: "ask.resolved", id: "s1", answered: false });
    expect(dialogs.openCount()).toBe(0);
    dialogs.onCancel("unknown");
  });

  it("any other blocking method -> cancelled + row", () => {
    const { dialogs, writes, rows } = setup();
    dialogs.onRequest(request("k1", "ask", { questions: [] }));
    dialogs.onRequest(request("k2", "frobnicate"));
    expect(writes).toEqual([
      { type: "extension_ui_response", id: "k1", cancelled: true },
      { type: "extension_ui_response", id: "k2", cancelled: true },
    ]);
    expect(rows).toEqual([
      "Eva asked something Relay can't show; cancelled",
      "Eva asked something Relay can't show; cancelled",
    ]);
  });

  it("secret input and checkbox selects are cancelled, not shown", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(request("k1", "input", { title: "Token", secret: true }));
    dialogs.onRequest(request("k2", "select", { title: "Pick", options: ["a"], selectionMarker: "checkbox" }));
    expect(writes.map((w) => w["cancelled"])).toEqual([true, true]);
    expect(dialogs.pendingAsk()).toBeNull();
  });

  it("non-blocking methods are ignored", () => {
    const { dialogs, writes, rows, changes } = setup();
    for (const method of ["notify", "setStatus", "setWidget", "set_editor_text", "setTitle"])
      dialogs.onRequest(request("n", method, { message: "m" }));
    expect(writes).toEqual([]);
    expect(rows).toEqual([]);
    expect(changes).toEqual([]);
    expect(dialogs.openCount()).toBe(0);
  });
});

describe("OmpDialogs queueing and policy", () => {
  it("head-only with two concurrent approvals; the second is promoted after the first settles", () => {
    const { dialogs, writes, changes } = setup();
    dialogs.onRequest(approvalFrame("a1", "echo first"));
    dialogs.onRequest(approvalFrame("a2", "echo second"));
    expect(dialogs.pendingApproval()?.id).toBe("a1");
    expect(changes).toHaveLength(1);
    expect(code(() => dialogs.decideApproval("a2", true, "desktop"))).toBe("agent_cannot_respond");
    expect(writes).toEqual([]);
    dialogs.decideApproval("a1", false);
    expect(dialogs.pendingApproval()?.id).toBe("a2");
    expect(changes.slice(1)).toEqual([
      { kind: "approval.resolved", id: "a1" },
      {
        kind: "approval",
        approval: { id: "a2", toolName: "bash", command: "echo second", requiresBiometric: true },
      },
    ]);
  });

  it("asks and approvals are independent heads", () => {
    const { dialogs } = setup();
    dialogs.onRequest(approvalFrame("a1", "ls"));
    dialogs.onRequest(request("s1", "select", { title: "Pick", options: ["a"] }));
    dialogs.onRequest(request("s2", "select", { title: "Pick 2", options: ["b"] }));
    expect(dialogs.pendingApproval()?.id).toBe("a1");
    expect(dialogs.pendingAsk()?.id).toBe("s1");
    dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["a"] }]);
    expect(dialogs.pendingAsk()?.id).toBe("s2");
    expect(dialogs.pendingApproval()?.id).toBe("a1");
  });

  it("a cancel for a queued (unexposed) request drops it silently; the head stays", () => {
    const { dialogs, changes } = setup();
    dialogs.onRequest(request("s1", "select", { title: "One", options: ["a"] }));
    dialogs.onRequest(request("s2", "select", { title: "Two", options: ["b"] }));
    dialogs.onCancel("s2");
    expect(changes).toHaveLength(1);
    expect(dialogs.openCount()).toBe(1);
    dialogs.onCancel("s1");
    expect(dialogs.pendingAsk()).toBeNull();
  });

  it("unconfirmed approval -> biometric_required and zero writes, card stays", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(approvalFrame("a1", "ls"));
    expect(code(() => dialogs.decideApproval("a1", true))).toBe("biometric_required");
    expect(writes).toEqual([]);
    expect(dialogs.pendingApproval()?.id).toBe("a1");
  });

  it("a second answer to an answered id -> agent_cannot_respond, nothing more written", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(request("s1", "select", { title: "Pick", options: ["a", "b"] }));
    dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["a"] }]);
    expect(code(() => dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["b"] }]))).toBe("agent_cannot_respond");
    expect(code(() => dialogs.cancelAsk("s1"))).toBe("agent_cannot_respond");
    expect(writes).toHaveLength(1);
  });

  it("a duplicate request id is ignored", () => {
    const { dialogs, changes } = setup();
    dialogs.onRequest(request("s1", "select", { title: "Pick", options: ["a"] }));
    dialogs.onRequest(request("s1", "select", { title: "Pick", options: ["a"] }));
    expect(dialogs.openCount()).toBe(1);
    expect(changes).toHaveLength(1);
  });

  it("caps open requests at 16: the 17th is cancelled on omp with a row", () => {
    const { dialogs, writes, rows } = setup();
    for (let i = 0; i < 16; i++) dialogs.onRequest(request(`s${i}`, "select", { title: `Q${i}`, options: ["a"] }));
    expect(dialogs.openCount()).toBe(16);
    expect(writes).toEqual([]);
    dialogs.onRequest(request("s16", "select", { title: "Q16", options: ["a"] }));
    expect(dialogs.openCount()).toBe(16);
    expect(writes).toEqual([{ type: "extension_ui_response", id: "s16", cancelled: true }]);
    expect(rows).toEqual(["Eva has too many open questions; cancelled the newest"]);
  });

  it("cancelAll cancels every open request on omp and resolves the cards", () => {
    const { dialogs, writes, changes } = setup();
    dialogs.onRequest(approvalFrame("a1", "ls"));
    dialogs.onRequest(approvalFrame("a2", "pwd"));
    dialogs.onRequest(request("s1", "select", { title: "Pick", options: ["a"] }));
    changes.length = 0;
    dialogs.cancelAll();
    expect(writes).toEqual([
      { type: "extension_ui_response", id: "a1", cancelled: true },
      { type: "extension_ui_response", id: "a2", cancelled: true },
      { type: "extension_ui_response", id: "s1", cancelled: true },
    ]);
    expect(changes).toEqual([
      { kind: "approval.resolved", id: "a1" },
      { kind: "ask.resolved", id: "s1", answered: false },
    ]);
    expect(dialogs.openCount()).toBe(0);
    expect(dialogs.pendingApproval()).toBeNull();
    expect(dialogs.pendingAsk()).toBeNull();
  });

  it("dismissAll resolves every card, writes nothing, and leaves a row", () => {
    const { dialogs, writes, changes, rows } = setup();
    dialogs.onRequest(approvalFrame("a1", "ls"));
    dialogs.onRequest(request("s1", "select", { title: "Pick", options: ["a"] }));
    dialogs.onRequest(request("s2", "select", { title: "Pick 2", options: ["a"] }));
    changes.length = 0;
    dialogs.dismissAll("Eva stopped");
    expect(writes).toEqual([]);
    expect(changes).toEqual([
      { kind: "approval.resolved", id: "a1" },
      { kind: "ask.resolved", id: "s1", answered: false },
    ]);
    expect(rows).toEqual(["Eva stopped"]);
    expect(dialogs.openCount()).toBe(0);
    dialogs.dismissAll("Eva stopped");
    expect(rows).toHaveLength(1);
  });

  it("EPIPE on an answer dismisses every card with '<Name> stopped' and nacks", () => {
    const { dialogs, changes, rows, state } = setup();
    dialogs.onRequest(request("s1", "select", { title: "Pick", options: ["a"] }));
    dialogs.onRequest(approvalFrame("a1", "ls"));
    changes.length = 0;
    state.failWrites = true;
    expect(code(() => dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["a"] }]))).toBe("agent_cannot_respond");
    expect(rows).toEqual(["Eva stopped"]);
    expect(changes).toHaveLength(2);
    expect(dialogs.openCount()).toBe(0);
  });
});
