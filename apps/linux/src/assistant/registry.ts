// The assistant threads the host runs, read from the agent home's registry,
// `<agentHome>/.omp/assistant/agents.json`: `{ "agents": [{ "id", "title", "scope"?, "avatar"?, ... }, ...] }`.
// `avatar` is a notionists seed, or a designed portrait `{ style, seed, options?, colors?, image? }`
// (`image`: a photo drawn instead of the face, `avatar.ts`).
// Each entry gets its own long-lived omp session, store file and prime. The first entry is the
// default, used only for phone requests that name no agent (builds from before there were several).
// `admin.ts` writes it (create, update, retire) and watches it, so the host rereads every change.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AssistantAgentId, AssistantPortrait, DEFAULT_LIVE_VOICE } from "@relay/protocol";
import { z } from "zod";
import { type AvatarFile, avatarSource, avatarUrl } from "./avatar";

/** The registry, under the agent home. */
export const REGISTRY_FILE = join(".omp", "assistant", "agents.json");

/** A registry write the caller can fix (a bad or taken value, an unknown agent): an HTTP 400, a nack, a CLI error line. */
export class RegistryError extends Error {}

export interface AssistantAgentConfig {
  /** `^[a-z][a-z0-9-]*$`; names the store file, the prime dir and `RELAY_ASSISTANT`. */
  readonly id: string;
  /** Shown on the phone, used as the push title, the herdr workspace label and the job-line prefix. */
  readonly title: string;
  /** What the agent covers, e.g. "eCard Systems work"; shown under its title on the phone. Absent when the registry has none. */
  readonly scope?: string;
  /** The omp profile (account) the agent's session runs under; absent means omp's default. */
  readonly profile?: "personal" | "work";
  /** The omp model the agent's session starts on (`omp --model`); absent means the profile's default. */
  readonly model?: string;
  /** The pocket-tts voice calls with the agent speak in (a catalog name such as "alba"); absent means the host's default. */
  readonly voice?: string;
  /** The GPT-Live voice live calls with the agent speak in (e.g. "marin"); absent means $RELAY_LIVE_VOICE, then "marin". */
  readonly liveVoice?: string;
  /** Seed of the agent's DiceBear portrait (the designed portrait's seed when there is one); absent means the clients seed it with `id`. */
  readonly avatar?: string;
  /**
   * The registry's designed portrait (an object `avatar`), drawn instead of the notionists `avatar`
   * by clients that know it. Its `image` is the host path clients load the photo from
   * (`avatar.ts`); a photo that does not resolve is left out, so clients draw the face.
   */
  readonly portrait?: AssistantPortrait;
  /** The photo file behind `portrait.image`, when it is a file under the agent home. */
  readonly avatarFile?: AvatarFile;
  /**
   * The agent runs outside the host and connects as its own live session (Isaac's ChatGPT dot through
   * Eva's dot bridge): the host never starts or resumes an omp for it, and a turn while it is not
   * connected fails instead.
   */
  readonly external?: true;
}

/** The registry file as validated: what `loadRegistry` reads and what `admin.ts` writes. */
export const Registry = z
  .object({
    agents: z
      .array(
        z.object({
          id: AssistantAgentId,
          title: z.string().trim().min(1),
          scope: z.string().optional(),
          profile: z.enum(["personal", "work"]).optional(),
          model: z.string().trim().min(1).optional(),
          voice: z.string().trim().min(1).optional(),
          liveVoice: z.string().trim().min(1).optional(),
          avatar: z.union([z.string().trim().min(1), AssistantPortrait]).optional(),
          external: z.boolean().optional(),
        }),
      )
      .min(1),
  })
  .superRefine((registry, ctx) => {
    const seen = new Set<string>();
    for (const [index, agent] of registry.agents.entries()) {
      if (seen.has(agent.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["agents", index, "id"], message: `duplicate id ${agent.id}` });
      seen.add(agent.id);
    }
  });

/** The registry's agents in file order. Throws with a readable message when the file is missing or invalid. */
export function loadRegistry(agentHome: string): readonly AssistantAgentConfig[] {
  const path = join(agentHome, REGISTRY_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = Registry.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`invalid ${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  }
  return parsed.data.agents.map(({ id, title, scope, profile, model, voice, liveVoice, avatar, external }) => {
    const trimmed = scope?.trim();
    return {
      id,
      title,
      ...(trimmed === undefined || trimmed === "" ? {} : { scope: trimmed }),
      ...(profile === undefined ? {} : { profile }),
      ...(model === undefined ? {} : { model }),
      ...(voice === undefined ? {} : { voice }),
      ...(liveVoice === undefined ? {} : { liveVoice }),
      ...(avatar === undefined ? {} : typeof avatar === "string" ? { avatar } : { avatar: avatar.seed, ...photoPortrait(agentHome, id, avatar) }),
      ...(external === true ? { external } : {}),
    };
  });
}

/** `portrait` as clients get it: its `image` as the host path it is served at, or dropped when it does not resolve. */
function photoPortrait(agentHome: string, id: string, portrait: AssistantPortrait): { portrait: AssistantPortrait; avatarFile?: AvatarFile } {
  const { image, ...face } = portrait;
  if (image === undefined) return { portrait };
  try {
    const source = avatarSource(agentHome, image);
    return { portrait: { ...face, image: avatarUrl(id, source) }, ...("file" in source ? { avatarFile: source.file } : {}) };
  } catch {
    return { portrait: face };
  }
}

/** The GPT-Live voice of agent `id`: its registry `liveVoice`, else `envVoice` ($RELAY_LIVE_VOICE), else "marin". */
export function liveVoiceFor(agents: readonly { readonly id: string; readonly liveVoice?: string | undefined }[], id: string, envVoice: string | undefined): string {
  return agents.find((agent) => agent.id === id)?.liveVoice ?? envVoice ?? DEFAULT_LIVE_VOICE;
}

/** The DiceBear seed an agent's registry `avatar` draws with (a notionists seed or a designed portrait's); its id when it has none. */
export function avatarSeed(agent: { readonly id: string; readonly avatar?: unknown }): string {
  const avatar = agent.avatar;
  if (typeof avatar === "string" && avatar.trim() !== "") return avatar.trim();
  if (typeof avatar === "object" && avatar !== null && "seed" in avatar && typeof avatar.seed === "string") return avatar.seed;
  return agent.id;
}
