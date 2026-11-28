import { afterEach, describe, expect, it, vi } from "vitest";
import { OmpDialogs, WALK_STEP_MS, type OmpDialogChange } from "../src/agents/omp-ui";
import { AckFailure } from "../src/seams";

/**
 * `barrier` is held until the test settles it: the answer stays *sent* until then. `confirm()`
 * resolves every barrier so far (omp answered a later command: it read the reply); `lose()` rejects
 * them (the response never came: timeout, EPIPE, exit).
 */
function setup(opts: { failWrites?: boolean } = {}) {
  const writes: Record<string, unknown>[] = [];
  const changes: OmpDialogChange[] = [];
  const rows: string[] = [];
  const errors: string[] = [];
  const barriers: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const state = { failWrites: opts.failWrites === true };
  const dialogs = new OmpDialogs({
    write: (frame) => {
      if (state.failWrites) throw new Error("EPIPE");
      writes.push(frame);
    },
    barrier: () => {
      const { promise, resolve, reject } = Promise.withResolvers<undefined>();
      barriers.push({ resolve: () => { resolve(undefined); }, reject });
      return promise.then(() => undefined);
    },
    changed: (change) => changes.push(change),
    row: (text, role) => (role === "error" ? errors : rows).push(text),
    log: () => undefined,
    title: "Eva",
  });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const confirm = async (): Promise<void> => {
    for (const barrier of barriers.splice(0)) barrier.resolve();
    await flush();
  };
  const lose = async (): Promise<void> => {
    for (const barrier of barriers.splice(0)) barrier.reject(new Error("omp request get_available_thinking_levels timed out"));
    await flush();
  };
  return { dialogs, writes, changes, rows, errors, state, barriers, confirm, lose };
}

const request = (id: string, method: string, extra: Record<string, unknown> = {}) => ({
  type: "extension_ui_request",
  id,
  method,
  ...extra,
});
const reply = (id: string, value: unknown) => ({ type: "extension_ui_response", id, value });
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

// The built-in `ask` tool's field walk over RPC (pinned `tools/ask.ts` askChoice): what omp really sends.
const CONTEXT = "We are picking toppings.";
const DONE = "✓ Done selecting";
const OTHER = "Other (type your own)";
const checkbox = (id: string, checkedIndices: number[], o: { done?: boolean; other?: boolean } = {}) => {
  const rows = ["nuts", "sprinkles", ...(o.other === false ? [] : [OTHER])];
  const count = checkedIndices.length;
  return request(id, "select", {
    title: `${CONTEXT}\n\n${count > 0 ? `(${String(count)} selected) ` : ""}Which toppings?`,
    options: o.done === false ? rows : [...rows, DONE],
    initialIndex: 0,
    outline: true,
    selectionMarker: "checkbox",
    checkedIndices,
    markableCount: rows.length,
    timeout: 30_000,
  });
};
const radio = (id: string, other = true) =>
  request(id, "select", {
    title: `${CONTEXT}\n\nWhich colour?`,
    options: ["red", "blue", ...(other ? [OTHER] : [])],
    optionDetails: [{ description: "warm" }, {}, {}],
    initialIndex: 0,
    selectionMarker: "radio",
    timeout: 30_000,
  });
const otherInput = (id: string, question: string) => request(id, "input", { title: `${CONTEXT}\n\n${question}`, timeout: 30_000 });

afterEach(() => {
  vi.useRealTimers();
});

describe("built-in ask: checkbox multi-select (Sol B4 / Astra parity: real checked-index semantics)", () => {
  it("shows the field's options (no Other row, no Done row) as one multi card with what is checked now", () => {
    const { dialogs } = setup();
    dialogs.onRequest(checkbox("s1", [1]));
    expect(dialogs.pendingAsk()).toEqual({
      id: "s1",
      questions: [
        {
          id: "s1",
          question: "Which toppings?",
          header: `${CONTEXT}\n\nChecked now: sprinkles`,
          options: [{ label: "nuts" }, { label: "sprinkles" }],
          multi: true,
        },
      ],
    });
  });

  it("an empty answer is legal where the field can finish: Done is picked directly", async () => {
    const h = setup();
    h.dialogs.onRequest(checkbox("s1", []));
    h.dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: [] }]);
    expect(h.writes).toEqual([reply("s1", DONE)]);
    await h.confirm();
    expect(h.changes.at(-1)).toEqual({ kind: "ask.resolved", id: "s1", answered: true, outcome: "observed" });
  });

  it("an empty answer to a required field (omp offers no Done row yet) is refused, nothing written", () => {
    const h = setup();
    h.dialogs.onRequest(checkbox("s1", [], { done: false }));
    expect(code(() => {
      h.dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: [] }]);
    })).toBe("invalid_command");
    expect(h.writes).toEqual([]);
    expect(h.dialogs.pendingAsk()?.id).toBe("s1");
  });

  it("with options: toggles each differing row, checks every re-sent list, then picks Done; settles only after omp read the last reply", async () => {
    const h = setup();
    h.dialogs.onRequest(checkbox("s1", [0]));
    // Isaac wants sprinkles only: uncheck nuts, check sprinkles, Done.
    h.dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["sprinkles"] }]);
    expect(h.writes).toEqual([reply("s1", "nuts")]);
    h.dialogs.onRequest(checkbox("s2", []));
    h.dialogs.onRequest(checkbox("s3", [1]));
    expect(h.writes).toEqual([reply("s1", "nuts"), reply("s2", "sprinkles"), reply("s3", DONE)]);
    // Sent, not settled: the card is still up and another device cannot answer it again.
    expect(h.dialogs.pendingAsk()?.id).toBe("s1");
    expect(code(() => {
      h.dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["nuts"] }]);
    })).toBe("agent_cannot_respond");
    await h.confirm();
    expect(h.dialogs.pendingAsk()).toBeNull();
    expect(h.changes.map((change) => change.kind)).toEqual(["ask", "ask.resolved"]);
    expect(h.changes.at(-1)).toEqual({ kind: "ask.resolved", id: "s1", answered: true, outcome: "observed" });
    expect(h.errors).toEqual([]);
  });

  it("typed text goes through omp's Other row and its input prompt", async () => {
    const h = setup();
    h.dialogs.onRequest(checkbox("s1", []));
    h.dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["nuts"], customInput: " fudge " }]);
    h.dialogs.onRequest(checkbox("s2", [0]));
    h.dialogs.onRequest(otherInput("s3", "Which toppings?"));
    h.dialogs.onRequest(checkbox("s4", [0, 2]));
    expect(h.writes).toEqual([reply("s1", "nuts"), reply("s2", OTHER), reply("s3", "fudge"), reply("s4", DONE)]);
    await h.confirm();
    expect(h.changes.at(-1)).toEqual({ kind: "ask.resolved", id: "s1", answered: true, outcome: "observed" });
  });

  it("a re-sent list whose checked rows are not the expected ones: Relay stops entering, says so, and the list becomes a card", () => {
    const h = setup();
    h.dialogs.onRequest(checkbox("s1", []));
    h.dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["nuts", "sprinkles"] }]);
    h.dialogs.onRequest(checkbox("s2", [1]));
    expect(h.writes).toEqual([reply("s1", "nuts")]);
    expect(h.errors).toEqual(["Relay lost track of Eva's question while entering your answer; answer what it asks next."]);
    expect(h.dialogs.pendingAsk()?.id).toBe("s2");
    expect(h.changes).toContainEqual({ kind: "ask.resolved", id: "s1", answered: false, outcome: "unknown" });
  });

  it("omp's next list never comes: the answer is unknown after the step bound, with a shown row", () => {
    vi.useFakeTimers();
    const h = setup();
    h.dialogs.onRequest(checkbox("s1", []));
    h.dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["nuts"] }]);
    vi.advanceTimersByTime(WALK_STEP_MS);
    expect(h.errors).toEqual(["Eva did not confirm it took your answer to its question; check the thread before answering again."]);
    expect(h.dialogs.pendingAsk()).toBeNull();
  });

  it("Astra 7 fence: an answer's promise settles only after its walk's last step and omp's read of it: observed, cancelled, unknown", async () => {
    const h = setup();
    const seen: string[] = [];
    h.dialogs.onRequest(checkbox("s1", [0]));
    void h.dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["sprinkles"] }]).then((outcome) => seen.push(`walk ${outcome}`));
    await h.confirm();
    // Mid-walk: later steps are still to be written, so the operation is not over.
    expect(seen).toEqual([]);
    h.dialogs.onRequest(checkbox("s2", []));
    h.dialogs.onRequest(checkbox("s3", [1]));
    expect(seen).toEqual([]);
    await h.confirm();
    expect(seen).toEqual(["walk observed"]);

    h.dialogs.onRequest(approvalFrame("p1", "ls"));
    void h.dialogs.decideApproval("p1", false).then((outcome) => seen.push(`approval ${outcome}`));
    h.dialogs.onCancel("p1");
    await h.confirm();
    expect(seen.at(-1)).toBe("approval cancelled");

    h.dialogs.onRequest(radio("r1"));
    void h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: ["red"] }]).then((outcome) => seen.push(`radio ${outcome}`));
    await h.lose();
    expect(seen.at(-1)).toBe("radio unknown");

    h.dialogs.onRequest(checkbox("c1", []));
    void h.dialogs.answerAsk("c1", [{ id: "c1", selectedOptions: ["nuts", "sprinkles"] }]).then((outcome) => seen.push(`exit ${outcome}`));
    h.dialogs.dismissAll("Eva stopped");
    await h.confirm();
    expect(seen.at(-1)).toBe("exit unknown");
  });
});

describe("built-in ask: single select (Sol B4: never an option and typed text together)", () => {
  it("shows the options with descriptions, without omp's Other row", () => {
    const { dialogs } = setup();
    dialogs.onRequest(radio("r1"));
    expect(dialogs.pendingAsk()?.questions[0]).toEqual({
      id: "r1",
      question: "Which colour?",
      header: CONTEXT,
      options: [{ label: "red", description: "warm" }, { label: "blue" }],
    });
  });

  it("refuses an option with typed text, two options, or nothing; writes nothing", () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1"));
    expect(code(() => {
      h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: ["red"], customInput: "teal" }]);
    })).toBe("invalid_command");
    expect(code(() => {
      h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: ["red", "blue"] }]);
    })).toBe("invalid_command");
    expect(code(() => {
      h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: [] }]);
    })).toBe("invalid_command");
    expect(code(() => {
      h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: [OTHER] }]);
    })).toBe("invalid_command");
    expect(h.writes).toEqual([]);
    expect(h.dialogs.pendingAsk()?.id).toBe("r1");
  });

  it("one option is written as its label", async () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1"));
    h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: ["blue"] }]);
    expect(h.writes).toEqual([reply("r1", "blue")]);
    await h.confirm();
    expect(h.changes.at(-1)).toEqual({ kind: "ask.resolved", id: "r1", answered: true, outcome: "observed" });
  });

  it("typed text alone picks Other, then answers omp's input with it", async () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1"));
    h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: [], customInput: "teal" }]);
    h.dialogs.onRequest(otherInput("r2", "Which colour?"));
    expect(h.writes).toEqual([reply("r1", OTHER), reply("r2", "teal")]);
    await h.confirm();
    expect(h.changes.at(-1)).toEqual({ kind: "ask.resolved", id: "r1", answered: true, outcome: "observed" });
  });

  it("a field without Other (a <select>) takes no typed text", () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1", false));
    expect(code(() => {
      h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: [], customInput: "teal" }]);
    })).toBe("invalid_command");
    expect(h.writes).toEqual([]);
  });
});

describe("extension askDialog (set_ask_dialog): omp's own answer rules", () => {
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
  });

  it("an empty multi-select is legal (Astra parity)", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(form);
    dialogs.answerAsk("k1", [
      { id: "colour", selectedOptions: ["red"] },
      { id: "extras", selectedOptions: [] },
    ]);
    expect(writes[0]?.["answers"]).toEqual([
      { id: "colour", selectedOptions: ["red"] },
      { id: "extras", selectedOptions: [] },
    ]);
  });

  it("a single-select with an option and typed text is refused (Sol B4); so are partial, unknown and repeated answers", () => {
    const { dialogs, writes } = setup();
    dialogs.onRequest(form);
    expect(code(() => {
      dialogs.answerAsk("k1", [{ id: "colour", selectedOptions: ["red"], customInput: "teal" }, { id: "extras", selectedOptions: [] }]);
    })).toBe("invalid_command");
    expect(code(() => {
      dialogs.answerAsk("k1", [{ id: "colour", selectedOptions: ["red"] }]);
    })).toBe("invalid_command");
    expect(code(() => {
      dialogs.answerAsk("k1", [{ id: "colour", selectedOptions: ["green"] }, { id: "extras", selectedOptions: [] }]);
    })).toBe("invalid_command");
    expect(code(() => {
      dialogs.answerAsk("k1", [{ id: "colour", selectedOptions: ["red", "blue"] }, { id: "extras", selectedOptions: ["nuts"] }]);
    })).toBe("invalid_command");
    expect(code(() => {
      dialogs.answerAsk("k1", [{ id: "colour", selectedOptions: ["red"] }, { id: "extras", selectedOptions: ["nuts", "nuts"] }]);
    })).toBe("invalid_command");
    expect(writes).toEqual([]);
    expect(dialogs.pendingAsk()?.id).toBe("k1");
  });
});

describe("approvals keep omp's real prompt and choices (Sol B4 / Astra parity; never a weaker confirmation)", () => {
  it("bash: verbatim command; Approve written only after confirmation", async () => {
    const h = setup();
    h.dialogs.onRequest(approvalFrame("a1", "echo hi\nsecond line"));
    expect(h.dialogs.pendingApproval()).toEqual({ id: "a1", toolName: "bash", command: "echo hi\nsecond line", requiresBiometric: true });
    expect(code(() => {
      h.dialogs.decideApproval("a1", true);
    })).toBe("biometric_required");
    expect(h.writes).toEqual([]);
    h.dialogs.decideApproval("a1", true, "biometric");
    expect(h.writes).toEqual([reply("a1", "Approve")]);
    await h.confirm();
    expect(h.changes.at(-1)).toEqual({ kind: "approval.resolved", id: "a1", outcome: "observed" });
  });

  it("a Reason: row becomes the card's reason; destructive commands carry the pattern", () => {
    const h = setup();
    h.dialogs.onRequest(
      request("a1", "select", { title: "Allow tool: bash\nReason: rm -rf matches the destructive list\nCommand: rm -rf build", options: ["Approve", "Deny"] }),
    );
    expect(h.dialogs.pendingApproval()).toMatchObject({ id: "a1", toolName: "bash", command: "rm -rf build", reason: "rm -rf matches the destructive list", requiresBiometric: true });
    expect(h.dialogs.pendingApproval()?.destructive).toBeTypeOf("string");
  });

  it("a non-bash tool shows its own detail rows and still needs confirmation", () => {
    const h = setup();
    h.dialogs.onRequest(request("a1", "select", { title: "Allow tool: write\nPath: /tmp/notes.md\nContent: hello", options: ["Approve", "Deny"] }));
    expect(h.dialogs.pendingApproval()).toEqual({ id: "a1", toolName: "write", command: "Path: /tmp/notes.md\nContent: hello", requiresBiometric: true });
    expect(code(() => {
      h.dialogs.decideApproval("a1", true);
    })).toBe("biometric_required");
  });

  it("an MCP tool keeps its Origin row in what is shown", () => {
    const h = setup();
    h.dialogs.onRequest(request("a1", "select", { title: "Allow tool: mcp__x_y\nOrigin: MCP server tool\nArguments:\n{}", options: ["Approve", "Deny"] }));
    expect(h.dialogs.pendingApproval()?.command).toBe("Origin: MCP server tool\nArguments:\n{}");
  });

  it("Approve Once beside grants: allowing writes exactly Approve Once, never a grant", () => {
    const h = setup();
    h.dialogs.onRequest(
      request("a1", "select", {
        title: "Allow tool: edit\nPath: src/a.ts",
        options: ["Approve Directory: src", "Approve File", "Always Approve Directory: src", "Always Approve File", "Approve Once", "Deny"],
      }),
    );
    h.dialogs.decideApproval("a1", true, "desktop");
    expect(h.writes).toEqual([reply("a1", "Approve Once")]);
  });

  it("a compound bash prompt (Command: then segment rows) is shown, not denied", () => {
    const h = setup();
    h.dialogs.onRequest(request("a1", "select", { title: "Allow tool: bash\nCommand:\n  ✓ ls\n  ? rm x", options: ["Approve", "Deny"] }));
    expect(h.dialogs.pendingApproval()?.command).toBe("Command:\n  ✓ ls\n  ? rm x");
    expect(h.writes).toEqual([]);
  });

  it("Deny needs no confirmation and writes Deny, never the session-wide grant", () => {
    const h = setup();
    h.dialogs.onRequest(approvalFrame("a1", "ls"));
    h.dialogs.decideApproval("a1", false);
    expect(h.writes).toEqual([reply("a1", "Deny")]);
  });

  it("a prompt without a once choice and Deny is denied with a row, no card", () => {
    const h = setup();
    h.dialogs.onRequest(request("u1", "select", { title: "Allow tool: bash\nCommand: ls", options: ["Yes", "No"] }));
    h.dialogs.onRequest(request("u2", "select", { title: "Allow tool: bash\nCommand: ls", options: ["Approve bash for this session", "Deny"] }));
    expect(h.writes).toEqual([reply("u1", "Deny"), reply("u2", "Deny")]);
    expect(h.rows).toHaveLength(2);
    expect(h.changes).toEqual([]);
  });

  it("an ask field whose context starts like an approval is still an ask (it has a selection marker)", () => {
    const h = setup();
    h.dialogs.onRequest(request("s1", "select", { title: "Allow tool: x?\n\nPick", options: ["a"], selectionMarker: "radio" }));
    expect(h.dialogs.pendingAsk()?.id).toBe("s1");
  });
});

describe("sent, settled, unknown (Sol B4 / Astra parity: no reply receipt in RPC)", () => {
  it("two devices: the second answer is refused while the first is on its way, and after it settled", async () => {
    const h = setup();
    h.dialogs.onRequest(approvalFrame("a1", "ls"));
    h.dialogs.decideApproval("a1", false);
    expect(code(() => {
      h.dialogs.decideApproval("a1", true, "biometric");
    })).toBe("agent_cannot_respond");
    expect(h.dialogs.pendingApproval()?.id).toBe("a1");
    await h.confirm();
    expect(code(() => {
      h.dialogs.decideApproval("a1", true, "biometric");
    })).toBe("agent_cannot_respond");
    expect(h.writes).toEqual([reply("a1", "Deny")]);
  });

  it("omp's cancel arriving after the answer was written but before omp read it: ignored, said so, card closes unanswered", async () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1"));
    h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: ["red"] }]);
    h.dialogs.onRequest({ type: "extension_ui_request", id: "c", method: "cancel", targetId: "r1" });
    await h.confirm();
    expect(h.errors).toEqual(["Eva had already stopped waiting on that question; your answer was not used."]);
    // r8 Astra 7: the resolved frame names the outcome (the answer's ack meant only sent).
    expect(h.changes.at(-1)).toEqual({ kind: "ask.resolved", id: "r1", answered: false, outcome: "cancelled" });
  });

  it("an ignored approval says the tool did not run", async () => {
    const h = setup();
    h.dialogs.onRequest(approvalFrame("a1", "ls"));
    h.dialogs.decideApproval("a1", true, "biometric");
    h.dialogs.onCancel("a1");
    await h.confirm();
    expect(h.errors).toEqual(["Eva had already stopped waiting on that approval; your answer was not used. The tool did not run."]);
  });

  it("timeout: omp never answered the barrier, so the answer is unknown and the card closes with a shown row", async () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1"));
    h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: ["red"] }]);
    await h.lose();
    expect(h.errors).toEqual(["Eva did not confirm it took your answer to its question; check the thread before answering again."]);
    expect(h.changes.at(-1)).toEqual({ kind: "ask.resolved", id: "r1", answered: false, outcome: "unknown" });
  });

  it("EPIPE after the write (stdin error rejects the barrier) is unknown, not answered", async () => {
    const h = setup();
    h.dialogs.onRequest(approvalFrame("a1", "ls"));
    h.dialogs.decideApproval("a1", true, "biometric");
    await h.lose();
    expect(h.changes.at(-1)).toEqual({ kind: "approval.resolved", id: "a1", outcome: "unknown" });
    expect(h.errors).toHaveLength(1);
  });

  it("EPIPE on the write itself: nothing was sent, every card closes with 'Eva stopped', and the device is told", () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1"));
    h.dialogs.onRequest(approvalFrame("a1", "ls"));
    h.changes.length = 0;
    h.state.failWrites = true;
    expect(code(() => {
      h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: ["red"] }]);
    })).toBe("agent_cannot_respond");
    expect(h.errors).toEqual(["Eva stopped; its open question was closed."]);
    expect(h.changes).toHaveLength(2);
    expect(h.dialogs.openCount()).toBe(0);
  });

  it("late cancel: a device's dismissal after an answer was sent is refused; omp's cancel of an open card closes it", async () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1"));
    h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: ["red"] }]);
    expect(code(() => {
      h.dialogs.cancelAsk("r1");
    })).toBe("agent_cannot_respond");
    await h.confirm();
    h.dialogs.onRequest(radio("r2"));
    h.dialogs.onCancel("r2");
    expect(h.changes.at(-1)).toEqual({ kind: "ask.resolved", id: "r2", answered: false });
    expect(h.writes).toEqual([reply("r1", "red")]);
  });

  it("a device's cancel writes cancelled and settles unanswered once omp read it", async () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1"));
    h.dialogs.cancelAsk("r1");
    expect(h.writes).toEqual([{ type: "extension_ui_response", id: "r1", cancelled: true }]);
    await h.confirm();
    expect(h.changes.at(-1)).toEqual({ kind: "ask.resolved", id: "r1", answered: false, outcome: "observed" });
  });

  it("exit during an open dialog with an answer on its way: cards close, the row says it may not have been used, a late barrier does nothing", async () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1"));
    h.dialogs.onRequest(approvalFrame("a1", "ls"));
    h.dialogs.answerAsk("r1", [{ id: "r1", selectedOptions: ["red"] }]);
    h.changes.length = 0;
    h.dialogs.dismissAll("Eva stopped");
    expect(h.changes).toEqual([
      { kind: "ask.resolved", id: "r1", answered: false, outcome: "unknown" },
      { kind: "approval.resolved", id: "a1" },
    ]);
    expect(h.errors).toEqual(["Eva stopped before it confirmed your answer; it may not have been used. Check the thread."]);
    await h.confirm();
    expect(h.changes).toHaveLength(2);
    expect(h.errors).toHaveLength(1);
  });

  it("exit with only open cards closes them and says so once", () => {
    const h = setup();
    h.dialogs.onRequest(radio("r1"));
    h.dialogs.dismissAll("Eva stopped");
    h.dialogs.dismissAll("Eva stopped");
    expect(h.errors).toEqual(["Eva stopped; its open question was closed."]);
    expect(h.writes).toEqual([]);
  });
});

describe("other dialogs", () => {
  it("input -> ask with Leave blank; typed text or blank written as value", () => {
    const a = setup();
    a.dialogs.onRequest(request("i1", "input", { title: "Name?", placeholder: "e.g. Ada" }));
    expect(a.dialogs.pendingAsk()?.questions[0]).toEqual({ id: "i1", question: "Name?", header: "e.g. Ada", options: [{ label: "Leave blank" }] });
    a.dialogs.answerAsk("i1", [{ id: "i1", selectedOptions: [], customInput: "Grace" }]);
    expect(a.writes).toEqual([reply("i1", "Grace")]);

    const b = setup();
    b.dialogs.onRequest(request("i2", "input", { title: "Name?" }));
    b.dialogs.answerAsk("i2", [{ id: "i2", selectedOptions: ["Leave blank"] }]);
    expect(b.writes).toEqual([reply("i2", "")]);
  });

  it("a text field's form context becomes the header", () => {
    const { dialogs } = setup();
    dialogs.onRequest(request("i1", "editor", { title: `${CONTEXT}\n\nNotes?`, prefill: "" }));
    expect(dialogs.pendingAsk()?.questions[0]).toEqual({ id: "i1", question: "Notes?", header: CONTEXT, options: [{ label: "Leave blank" }] });
  });

  it("editor prefill is the one option (one-line, 200 cap); picking it submits the full prefill", () => {
    const { dialogs, writes } = setup();
    const prefill = `line one\nline two ${"x".repeat(300)}`;
    dialogs.onRequest(request("e1", "editor", { title: "Edit it", prefill }));
    const question = dialogs.pendingAsk()?.questions[0];
    const label = question?.options[0]?.label ?? "";
    expect(label).toHaveLength(200);
    expect(label.endsWith("…")).toBe(true);
    expect(question?.recommended).toBe(0);
    dialogs.answerAsk("e1", [{ id: "e1", selectedOptions: [label] }]);
    expect(writes).toEqual([reply("e1", prefill)]);
  });

  it("confirm -> Yes/No ask; written as confirmed boolean", async () => {
    const h = setup();
    h.dialogs.onRequest(request("c1", "confirm", { title: "Overwrite?", message: "file exists" }));
    expect(h.dialogs.pendingAsk()?.questions[0]).toEqual({ id: "c1", question: "Overwrite?", header: "file exists", options: [{ label: "Yes" }, { label: "No" }] });
    h.dialogs.answerAsk("c1", [{ id: "c1", selectedOptions: ["Yes"] }]);
    await h.confirm();
    h.dialogs.onRequest(request("c2", "confirm", { title: "Again?", message: "" }));
    h.dialogs.answerAsk("c2", [{ id: "c2", selectedOptions: ["No"] }]);
    expect(h.writes).toEqual([
      { type: "extension_ui_response", id: "c1", confirmed: true },
      { type: "extension_ui_response", id: "c2", confirmed: false },
    ]);
  });

  it("unknown methods, secret inputs and unreadable lists are cancelled with a row", () => {
    const h = setup();
    h.dialogs.onRequest(request("k1", "ask", { questions: [] }));
    h.dialogs.onRequest(request("k2", "frobnicate"));
    h.dialogs.onRequest(request("k3", "input", { title: "Token", secret: true }));
    h.dialogs.onRequest(request("k4", "select", { title: "Pick", options: ["a", "Next page", "Back"], selectionMarker: "checkbox", markableCount: 1 }));
    expect(h.writes.map((w) => w["cancelled"])).toEqual([true, true, true, true]);
    expect(h.rows).toHaveLength(4);
    expect(h.dialogs.pendingAsk()).toBeNull();
  });

  it("non-blocking methods are ignored", () => {
    const h = setup();
    for (const method of ["notify", "setStatus", "setWidget", "set_editor_text", "setTitle"]) h.dialogs.onRequest(request("n", method, { message: "m" }));
    expect(h.writes).toEqual([]);
    expect(h.rows).toEqual([]);
    expect(h.changes).toEqual([]);
  });
});

describe("queueing", () => {
  it("head-only per kind: the next approval is shown only after the first settles", async () => {
    const h = setup();
    h.dialogs.onRequest(approvalFrame("a1", "echo first"));
    h.dialogs.onRequest(approvalFrame("a2", "echo second"));
    expect(h.dialogs.pendingApproval()?.id).toBe("a1");
    expect(code(() => {
      h.dialogs.decideApproval("a2", true, "desktop");
    })).toBe("agent_cannot_respond");
    h.dialogs.decideApproval("a1", false);
    expect(h.dialogs.pendingApproval()?.id).toBe("a1");
    await h.confirm();
    expect(h.dialogs.pendingApproval()?.id).toBe("a2");
  });

  it("asks and approvals are independent heads; an approval mid-walk does not break the walk", () => {
    const h = setup();
    h.dialogs.onRequest(checkbox("s1", []));
    h.dialogs.answerAsk("s1", [{ id: "s1", selectedOptions: ["nuts"] }]);
    h.dialogs.onRequest(approvalFrame("a1", "ls"));
    h.dialogs.onRequest(checkbox("s2", [0]));
    expect(h.writes).toEqual([reply("s1", "nuts"), reply("s2", DONE)]);
    expect(h.dialogs.pendingApproval()?.id).toBe("a1");
  });

  it("a duplicate request id is ignored; the 17th open request is cancelled with a row", () => {
    const h = setup();
    h.dialogs.onRequest(radio("s0"));
    h.dialogs.onRequest(radio("s0"));
    expect(h.dialogs.openCount()).toBe(1);
    for (let i = 1; i < 16; i++) h.dialogs.onRequest(request(`s${String(i)}`, "select", { title: `Q${String(i)}`, options: ["a"] }));
    h.dialogs.onRequest(request("s16", "select", { title: "Q16", options: ["a"] }));
    expect(h.dialogs.openCount()).toBe(16);
    expect(h.writes).toEqual([{ type: "extension_ui_response", id: "s16", cancelled: true }]);
    expect(h.rows).toEqual(["Eva has too many open questions; cancelled the newest"]);
  });
});
