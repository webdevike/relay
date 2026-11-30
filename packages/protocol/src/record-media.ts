/** Inert media types accepted from an authorized provider response. */
export const RECORD_MEDIA_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
} as const;
const mediaExt = Object.values(RECORD_MEDIA_EXT).map((ext) => ext.slice(1)).join("|");
export const RECORD_MEDIA_NAME = new RegExp(`^[0-9a-f]{40}\\.(?:${mediaExt})(?![\\s\\S])`);
export const RECORD_MEDIA_PREFIX = "/reviews/media/";
export const RECORD_MEDIA_UNAVAILABLE = `${RECORD_MEDIA_PREFIX}unavailable`;

function https(url: string): URL | null {
  // The lexical check rejects userinfo and non-HTTPS spellings before URL normalization.
  if (!/^https:\/\/[^/@\\?#\s]+(?:[/?#]|$)/i.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.port === "" ? parsed : null;
  } catch {
    return null;
  }
}

export function isRecordGithubUpload(url: string): boolean {
  const u = https(url);
  if (u === null) return false;
  return u.hostname === "private-user-images.githubusercontent.com" ||
    u.hostname === "user-attachments.githubusercontent.com" ||
    (u.hostname === "github.com" && /^\/user-attachments\/(?:assets|files)\/[^/]/.test(u.pathname) && !/%2f|%5c/i.test(u.pathname));
}

export const isRecordLinearUpload = (url: string): boolean => https(url)?.hostname === "uploads.linear.app";
const SIGNED_KEY = /^(jwt|x-amz-(signature|credential|security-token)|x-goog-(signature|credential)|signature|sig|token|access_token|expires)$/i;

/** Also recognize private upload URLs with invalid credentials, protocol or port, for redaction. */
export function isPrivateRecordUrl(url: string): boolean {
  const at = url.indexOf("?");
  const query = at < 0 ? undefined : url.slice(at + 1).split("#", 1)[0];
  for (const param of query?.split(/[&;]/) ?? []) {
    const equals = param.indexOf("=");
    if (equals < 0) continue;
    try {
      if (SIGNED_KEY.test(decodeURIComponent(param.slice(0, equals)))) return true;
    } catch {
      // An invalid percent escape does not form a provider parameter name.
    }
  }
  try {
    const u = new URL(url);
    return u.hostname === "uploads.linear.app" ||
      u.hostname === "private-user-images.githubusercontent.com" ||
      u.hostname === "user-attachments.githubusercontent.com" ||
      (u.hostname === "github.com" && u.pathname.startsWith("/user-attachments/"));
  } catch {
    return false;
  }
}

/** Only ordinary web links may leave a record when the user explicitly follows one. */
export function recordWebLink(url: string): string | null {
  const u = https(url);
  return u !== null && !isPrivateRecordUrl(u.href) ? u.href : null;
}

/** A downloaded attachment on the current device, never a user-supplied file path. */
export function isLocalRecordMedia(url: string): boolean {
  return url.startsWith(RECORD_MEDIA_PREFIX) && RECORD_MEDIA_NAME.test(url.slice(RECORD_MEDIA_PREFIX.length));
}

/** A host's capability path, not an absolute or relative-to-another-route URL. */
export function isHostRecordMedia(url: string): boolean {
  if (!url.startsWith(RECORD_MEDIA_PREFIX)) return false;
  const split = url.lastIndexOf("/");
  return url.length - split === 33 &&
    RECORD_MEDIA_NAME.test(url.slice(RECORD_MEDIA_PREFIX.length, split)) && /^[0-9a-f]{32}$/.test(url.slice(split + 1));
}

export function hostRecordMediaUrl(path: string, origin: string | null): string | null {
  if (origin === null || !isHostRecordMedia(path)) return null;
  try {
    const u = new URL(path, origin);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}
