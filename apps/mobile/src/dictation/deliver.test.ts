import { afterEach, describe, expect, it } from "vitest";
import type { Command } from "@relay/protocol";
import {
  deliverDictation,
  pushDictationTarget,
  setLaunchListener,
  setLaunchThinkingLevel,
} from "./deliver";
import type { DictationTarget } from "./targetStack.machine";

/** Plain prompts from the phone carry its surface tag; slash commands don't. */
const TAG = "<surface>iPhone - Relay</surface>\n";

function recorder(): { sent: Command[]; send: (cmd: Command) => Promise<void> } {
  const sent: Command[] = [];
  return {
    sent,
    send: (cmd) => {
      sent.push(cmd);
      return Promise.resolve();
    },
  };
}

/** Releases of the targets a test pushed, all dropped after it. */
const releases: (() => void)[] = [];

function point(target: DictationTarget): () => void {
  const release = pushDictationTarget(target);
  releases.push(release);
  return release;
}

afterEach(() => {
  for (const release of releases.splice(0)) release();
  setLaunchThinkingLevel("");
});

describe("deliverDictation", () => {
  it("inserts, then presses Return on submit, by default", async () => {
    const { sent, send } = recorder();
    await deliverDictation(
      { text: "hello", submit: true, skill: null, images: [], pasted: null, launch: false },
      send,
    );
    expect(sent).toEqual([
      { kind: "text.insert", text: "hello" },
      { kind: "key.press", key: "return" },
    ]);
  });

  it("replies to the targeted agent as the next turn, whatever the flick said", async () => {
    point({ kind: "agent", sessionId: "s1" });
    const { sent, send } = recorder();
    await deliverDictation(
      { text: "try again", submit: true, skill: null, images: [], pasted: null, launch: false },
      send,
    );
    await deliverDictation(
      { text: "and also", submit: false, skill: null, images: [], pasted: null, launch: false },
      send,
    );
    expect(sent).toEqual([
      { kind: "agent.reply", sessionId: "s1", text: `${TAG}try again`, submit: true },
      { kind: "agent.reply", sessionId: "s1", text: `${TAG}and also`, submit: true },
    ]);
  });

  it("cancels the ask the session is blocked on before the reply, so the reply is not stuck behind it", async () => {
    point({ kind: "agent", sessionId: "s1", pendingAskId: "k1" });
    const { sent, send } = recorder();
    await deliverDictation(
      { text: "never mind", submit: true, skill: null, images: [], pasted: null, launch: false },
      send,
    );
    expect(sent).toEqual([
      { kind: "agent.ask.cancel", sessionId: "s1", askId: "k1" },
      { kind: "agent.reply", sessionId: "s1", text: `${TAG}never mind`, submit: true },
    ]);
  });

  it("still sends the reply when the ask had already closed elsewhere and the cancel is refused", async () => {
    point({ kind: "agent", sessionId: "s1", pendingAskId: "k1" });
    const sent: Command[] = [];
    await deliverDictation(
      { text: "hello", submit: true, skill: null, images: [], pasted: null, launch: false },
      (cmd) => {
        sent.push(cmd);
        return cmd.kind === "agent.ask.cancel"
          ? Promise.reject(new Error("ask k1 already resolved"))
          : Promise.resolve();
      },
    );
    expect(sent.map((c) => c.kind)).toEqual(["agent.ask.cancel", "agent.reply"]);
  });

  it("prefixes the armed slash command verbatim", async () => {
    point({ kind: "agent", sessionId: "s1" });
    const { sent, send } = recorder();
    await deliverDictation(
      {
        text: "to staging",
        submit: true,
        skill: "/skill:deploy",
        images: [],
        pasted: null,
        launch: false,
      },
      send,
    );
    expect(sent).toEqual([
      { kind: "agent.reply", sessionId: "s1", text: "/skill:deploy to staging", submit: true },
    ]);
  });

  it("a command picked without text goes out on its own", async () => {
    point({ kind: "agent", sessionId: "s1" });
    const { sent, send } = recorder();
    await deliverDictation(
      { text: "", submit: true, skill: "/goal show", images: [], pasted: null, launch: false },
      send,
    );
    expect(sent).toEqual([
      { kind: "agent.reply", sessionId: "s1", text: "/goal show", submit: true },
    ]);
  });

  it("falls back to inserting once its owner releases the target", async () => {
    const release = point({ kind: "agent", sessionId: "s1" });
    release();
    const { sent, send } = recorder();
    await deliverDictation(
      { text: "typed", submit: false, skill: null, images: [], pasted: null, launch: false },
      send,
    );
    expect(sent).toEqual([{ kind: "text.insert", text: "typed" }]);
  });

  it("an agent reply carries the attached images without their pixel sizes", async () => {
    point({ kind: "agent", sessionId: "s1" });
    const { sent, send } = recorder();
    const shot = { mimeType: "image/jpeg" as const, data: "abc", width: 4, height: 3 };
    await deliverDictation(
      { text: "look", submit: true, skill: null, images: [shot], pasted: null, launch: false },
      send,
    );
    expect(sent).toEqual([
      {
        kind: "agent.reply",
        sessionId: "s1",
        text: `${TAG}look`,
        submit: true,
        images: [{ mimeType: "image/jpeg", data: "abc" }],
      },
    ]);
  });

  it("images alone go out as a submitted reply with empty text", async () => {
    point({ kind: "agent", sessionId: "s1" });
    const { sent, send } = recorder();
    const shot = { mimeType: "image/png" as const, data: "xyz", width: 1, height: 1 };
    await deliverDictation(
      { text: "", submit: true, skill: null, images: [shot], pasted: null, launch: false },
      send,
    );
    expect(sent).toEqual([
      {
        kind: "agent.reply",
        sessionId: "s1",
        text: "",
        submit: true,
        images: [{ mimeType: "image/png", data: "xyz" }],
      },
    ]);
  });

  it("the insert target has nowhere for images: only the text is typed", async () => {
    const { sent, send } = recorder();
    const shot = { mimeType: "image/jpeg" as const, data: "abc", width: 4, height: 3 };
    await deliverDictation(
      { text: "typed", submit: false, skill: null, images: [shot], pasted: null, launch: false },
      send,
    );
    expect(sent).toEqual([{ kind: "text.insert", text: "typed" }]);
  });

  it("pasted text follows the dictation as its own paragraph, after the armed command", async () => {
    point({ kind: "agent", sessionId: "s1" });
    const { sent, send } = recorder();
    await deliverDictation(
      {
        text: "fix this",
        submit: true,
        skill: "/skill:debug",
        images: [],
        pasted: "TypeError: x is undefined",
        launch: false,
      },
      send,
    );
    expect(sent).toEqual([
      {
        kind: "agent.reply",
        sessionId: "s1",
        text: "/skill:debug fix this\n\nTypeError: x is undefined",
        submit: true,
      },
    ]);
  });

  it("pasted text alone is the whole reply", async () => {
    point({ kind: "agent", sessionId: "s1" });
    const { sent, send } = recorder();
    await deliverDictation(
      { text: "", submit: true, skill: null, images: [], pasted: "just this", launch: false },
      send,
    );
    expect(sent).toEqual([
      { kind: "agent.reply", sessionId: "s1", text: `${TAG}just this`, submit: true },
    ]);
  });

  it("a launch starts a session with the words as the first prompt, whatever the target, and tells the listener first", async () => {
    point({ kind: "agent", sessionId: "s1" });
    const seen: string[] = [];
    setLaunchListener((prompt) => {
      seen.push(prompt);
    });
    const { sent, send } = recorder();
    await deliverDictation(
      {
        text: "plan the rework",
        submit: false,
        skill: "/skill:hallmark",
        images: [],
        pasted: null,
        launch: true,
      },
      send,
    );
    expect(seen).toEqual(["/skill:hallmark plan the rework"]);
    expect(sent).toEqual([
      { kind: "agent.start", profile: "personal", prompt: "/skill:hallmark plan the rework" },
    ]);
    setLaunchListener(null);
  });

  it("a launch with nothing heard starts an empty session", async () => {
    const { sent, send } = recorder();
    await deliverDictation(
      { text: "", submit: false, skill: null, images: [], pasted: null, launch: true },
      send,
    );
    expect(sent).toEqual([{ kind: "agent.start", profile: "personal" }]);
  });

  it("a launch carries the default thinking level when one is set", async () => {
    setLaunchThinkingLevel("high");
    const { sent, send } = recorder();
    await deliverDictation(
      { text: "go", submit: false, skill: null, images: [], pasted: null, launch: true },
      send,
    );
    expect(sent).toEqual([
      { kind: "agent.start", profile: "personal", prompt: `${TAG}go`, thinkingLevel: "high" },
    ]);
    setLaunchThinkingLevel("");
  });

  it("the launch listener hears of a launch before anything is sent, and sees a refusal", async () => {
    const order: string[] = [];
    let heard: Promise<void> | null = null;
    setLaunchListener((prompt, delivery) => {
      order.push(`listener:${prompt}`);
      heard = delivery;
    });
    const refused = new Error("busy");
    const done = deliverDictation(
      { text: "go", submit: false, skill: null, images: [], pasted: null, launch: true },
      (cmd) => {
        order.push(`send:${cmd.kind}`);
        return Promise.reject(refused);
      },
    );
    await expect(done).rejects.toBe(refused);
    expect(order).toEqual(["listener:go", "send:agent.start"]);
    expect(heard).not.toBeNull();
    await expect(heard).rejects.toBe(refused);
    setLaunchListener(null);
  });

  it("an assistant thread gets the words as Isaac's assistant.turn, untagged, whatever the flick said", async () => {
    point({ kind: "assistant", agent: "nova" });
    const { sent, send } = recorder();
    await deliverDictation(
      {
        text: "what did the run do",
        submit: true,
        skill: null,
        images: [],
        pasted: null,
        launch: false,
      },
      send,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: "assistant.turn",
      agent: "nova",
      text: "what did the run do",
    });
    expect(Object.keys(sent[0] ?? {}).sort()).toEqual(["agent", "clientId", "kind", "text"]);
  });

  it("an assistant turn names itself with a clientId the listener hears too, so a resend is delivered once", async () => {
    let named: string | null = null;
    point({
      kind: "assistant",
      agent: "nova",
      onTurn: (_text, _delivery, clientId) => {
        named = clientId;
      },
    });
    const { sent, send } = recorder();
    await deliverDictation(
      { text: "hi", submit: true, skill: null, images: [], pasted: null, launch: false },
      send,
    );
    const turn = sent[0];
    expect(turn?.kind === "assistant.turn" ? turn.clientId : undefined).toBe(named);
    expect(named).toMatch(/^[0-9a-z]+-[0-9a-z]+$/);
  });

  it("an assistant turn tells its listener first, with the delivery, so a refusal shows in the thread", async () => {
    const order: string[] = [];
    let heard: Promise<void> | null = null;
    point({
      kind: "assistant",
      agent: "astra",
      onTurn: (text, delivery) => {
        order.push(`turn:${text}`);
        heard = delivery;
      },
    });
    const refused = new Error("offline");
    const done = deliverDictation(
      { text: "hello", submit: false, skill: null, images: [], pasted: null, launch: false },
      (cmd) => {
        order.push(`send:${cmd.kind}`);
        return Promise.reject(refused);
      },
    );
    await expect(done).rejects.toBe(refused);
    expect(order).toEqual(["turn:hello", "send:assistant.turn"]);
    await expect(heard).rejects.toBe(refused);
  });
});
