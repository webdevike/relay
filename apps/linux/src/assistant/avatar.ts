// Photo portraits (`AssistantPortrait.image`). The registry names the photo as a path under the agent
// home (`.omp/assistant/agents/mint/avatar.png`) or a drop (`/drops/<id>/<token>`). Phones and
// desktops cannot read the agent home, so the host lists a file's photo as
// `/assistant/avatar/<id>/<hash>` and serves it there, open like a drop (the hash changes with the
// file, so clients cache each URL for good). `/canvas/avatar/<id>` answers the same bytes.

import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, sep } from "node:path";
import { ASSISTANT_AVATAR_PREFIX } from "@relay/protocol";
import { serveBlob } from "../drops/serve";
import type { DropBlob } from "../seams";

/** Image types a photo portrait may be, by extension. */
export const AVATAR_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/** Largest photo the host serves (a portrait is a few hundred KB). */
export const MAX_AVATAR_BYTES = 8 * 1024 * 1024;

const DROP = /^\/drops\/[^/]+\/[^/]+$/;

/** An assistant's photo file as the host serves it. */
export interface AvatarFile extends DropBlob {
  /** The URL path segment that names this version of the file. */
  readonly hash: string;
}

/**
 * Where registry photo `image` lives: a drop as is, else the file it names under `agentHome`
 * (relative to it, absolute or `~/`; a real file, inside the home after symlinks, of an image
 * type, at most `MAX_AVATAR_BYTES`).
 * Throws an Error saying what is wrong.
 */
export function avatarSource(agentHome: string, image: string): { readonly drop: string } | { readonly file: AvatarFile } {
  if (DROP.test(image)) return { drop: image };
  const home = realpathSync(agentHome);
  const abs = image.startsWith("~/") ? join(homedir(), image.slice(2)) : isAbsolute(image) ? image : join(home, image);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    throw new Error(`avatar image ${image} does not exist`);
  }
  if (!real.startsWith(home + sep)) throw new Error(`avatar image ${image} is outside the agent home`);
  const mimeType = AVATAR_TYPES[extname(real).toLowerCase()];
  if (mimeType === undefined) throw new Error(`avatar image ${image} must be ${Object.keys(AVATAR_TYPES).join(", ")}`);
  const st = statSync(real);
  if (!st.isFile()) throw new Error(`avatar image ${image} is not a file`);
  if (st.size > MAX_AVATAR_BYTES) throw new Error(`avatar image ${image} is larger than ${String(MAX_AVATAR_BYTES / 1024 / 1024)} MB`);
  const hash = createHash("sha1").update(`${real}\0${String(st.size)}\0${String(st.mtimeMs)}`).digest("hex").slice(0, 16);
  return { file: { path: real, mimeType, name: `avatar${extname(real).toLowerCase()}`, size: st.size, hash } };
}

/** The host path clients load agent `id`'s photo from. */
export function avatarUrl(id: string, source: { readonly drop: string } | { readonly file: AvatarFile }): string {
  return "drop" in source ? source.drop : `${ASSISTANT_AVATAR_PREFIX}${id}/${source.file.hash}`;
}

/** Whether `path` is the photo route `handleAssistantAvatar` answers. */
export function isAssistantAvatarPath(path: string): boolean {
  return path.startsWith(ASSISTANT_AVATAR_PREFIX);
}

/** `GET|HEAD /assistant/avatar/<id>/<hash>`: agent `id`'s photo while `hash` is its current version, else 404. */
export function handleAssistantAvatar(
  registry: readonly { readonly id: string; readonly avatarFile?: AvatarFile }[],
  request: Request,
  path: string,
): Response {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 });
  const [id, hash, ...rest] = path.slice(ASSISTANT_AVATAR_PREFIX.length).split("/");
  const file = rest.length === 0 ? registry.find((agent) => agent.id === id)?.avatarFile : undefined;
  if (file === undefined || file.hash !== hash) return new Response("not found", { status: 404 });
  const response = serveBlob(request, file);
  response.headers.set("cache-control", "public, max-age=31536000, immutable");
  return response;
}
