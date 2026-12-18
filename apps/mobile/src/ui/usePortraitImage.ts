import { hostBaseUrl } from "@/connection";
import { portraitImageUrl } from "@/lib/portrait";
import { useConnectionStore } from "@/state/connection";
import type { AssistantPortrait } from "@relay/protocol";

/** The fetchable photo URL of an image portrait (`lib/portrait` `portraitImageUrl`), null for a
 * drawn portrait or while the host is unreachable. Subscribes to the connection status, so a face
 * rendered during a reconnect fills in once the phone is back. */
export function usePortraitImage(portrait: AssistantPortrait): string | null {
  useConnectionStore((s) => s.status);
  return portraitImageUrl(portrait, hostBaseUrl());
}
