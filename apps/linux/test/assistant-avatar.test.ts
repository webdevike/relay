import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AssistantRegistry } from "../src/assistant/admin";
import { handleAssistantAvatar } from "../src/assistant/avatar";
import { loadRegistry, REGISTRY_FILE, RegistryError } from "../src/assistant/registry";
import { assistantAvatar } from "../src/canvas/portrait";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const FACE = { style: "micah", seed: "mint", colors: { paper: "#d0ebff", accent: "#0c8599" } };

/** An agent home whose registry holds Mint with `avatar`, and Mint's photo at `.omp/assistant/agents/mint/avatar.png`. */
function home(avatar: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-avatar-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".omp", "assistant", "agents", "mint"), { recursive: true });
  writeFileSync(join(dir, ".omp", "assistant", "agents", "mint", "avatar.png"), PNG);
  writeFileSync(join(dir, REGISTRY_FILE), JSON.stringify({ agents: [{ id: "nova", title: "Nova", avatar: "nova" }, { id: "mint", title: "Mint", avatar }] }));
  return dir;
}

const mintOf = (dir: string) => loadRegistry(dir).find((agent) => agent.id === "mint");

describe("photo portraits in the registry", () => {
  it("lists a photo under the agent home at its host path, keeping the face older clients draw", () => {
    const mint = mintOf(home({ ...FACE, image: ".omp/assistant/agents/mint/avatar.png" }));
    expect(mint?.avatar).toBe("mint");
    expect(mint?.portrait).toEqual({ ...FACE, image: expect.stringMatching(/^\/assistant\/avatar\/mint\/[0-9a-f]{16}$/) as unknown });
    expect(mint?.avatarFile).toMatchObject({ mimeType: "image/png", size: PNG.length });
    expect(mint?.portrait?.image).toBe(`/assistant/avatar/mint/${mint?.avatarFile?.hash ?? ""}`);
  });

  it("keeps a drop as is and leaves out a photo that is missing, outside the home or not an image", () => {
    expect(mintOf(home({ ...FACE, image: "/drops/abc/tok" }))?.portrait).toEqual({ ...FACE, image: "/drops/abc/tok" });
    expect(mintOf(home({ ...FACE, image: "nope.png" }))?.portrait).toEqual(FACE);
    expect(mintOf(home({ ...FACE, image: "../outside.png" }))?.portrait).toEqual(FACE);
    const dir = home(FACE);
    const outside = mkdtempSync(join(tmpdir(), "relay-avatar-out-"));
    dirs.push(outside);
    writeFileSync(join(outside, "x.png"), PNG);
    symlinkSync(join(outside, "x.png"), join(dir, "link.png"));
    writeFileSync(join(dir, "notes.txt"), "hi");
    writeFileSync(join(dir, REGISTRY_FILE), JSON.stringify({ agents: [{ id: "mint", title: "Mint", avatar: { ...FACE, image: "link.png" } }] }));
    expect(mintOf(dir)?.portrait).toEqual(FACE);
    writeFileSync(join(dir, REGISTRY_FILE), JSON.stringify({ agents: [{ id: "mint", title: "Mint", avatar: { ...FACE, image: "notes.txt" } }] }));
    expect(mintOf(dir)?.portrait).toEqual(FACE);
  });

  it("serves the photo at its host path and /canvas/avatar, 404 for a stale hash or another agent", async () => {
    const registry = loadRegistry(home({ ...FACE, image: ".omp/assistant/agents/mint/avatar.png" }));
    const path = registry.find((agent) => agent.id === "mint")?.portrait?.image ?? "";
    const ok = handleAssistantAvatar(registry, new Request(`http://host${path}`), path);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(ok.headers.get("cache-control")).toContain("immutable");
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(PNG);
    expect(handleAssistantAvatar(registry, new Request("http://host/x"), "/assistant/avatar/mint/0000000000000000").status).toBe(404);
    expect(handleAssistantAvatar(registry, new Request("http://host/x"), "/assistant/avatar/nova/0000000000000000").status).toBe(404);
    expect(assistantAvatar(registry, "mint")).toEqual({ file: registry.find((agent) => agent.id === "mint")?.avatarFile });
    expect(assistantAvatar(registry, "nova")).toEqual({ svg: expect.stringContaining("<svg") as unknown });
  });
});

describe("assistant set --avatar (registry update)", () => {
  it("writes a photo that resolves and refuses one that does not", () => {
    const dir = home(FACE);
    const admin = new AssistantRegistry({ agentHome: dir, userName: () => "Jane", cli: "relay-linux", log: () => undefined });
    expect(() => admin.update("mint", { avatar: { ...FACE, image: "missing.png" } })).toThrow(RegistryError);
    expect(() => admin.update("mint", { avatar: { ...FACE, image: "/etc/hosts" } })).toThrow(RegistryError);
    const changes = admin.update("mint", { avatar: { ...FACE, image: ".omp/assistant/agents/mint/avatar.png" } });
    expect(changes.map((change) => change.field)).toEqual(["avatar"]);
    expect(mintOf(dir)?.avatarFile).toBeDefined();
  });
});
