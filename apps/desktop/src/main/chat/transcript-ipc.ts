import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseSession, type ParsedSession } from '@evaos/chat-core/session'
import { listSessionFiles } from '@evaos/chat-core/sessions-dir'
import type { MainContext } from '../context'
import type { SessionOwners } from './owners'
import { handle } from '../ipc/handle'
import { blobAgentDirs, MediaError, readBlobImage } from './media'
import type { RemoteSessions } from './remote-sessions'
import type { ThreadHistory } from './thread-history'

class CodedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** The real path of `file` and of each existing sessions directory; refuses anything outside them. */
function resolveInside(
  sessionsDirs: readonly string[],
  file: string,
): { real: string; bases: string[] } {
  const bases: string[] = []
  for (const dir of sessionsDirs) {
    try {
      bases.push(fs.realpathSync(dir))
    } catch {
      // a missing store holds no chats
    }
  }
  if (bases.length === 0) {
    throw new CodedError('outside-sessions-dir', 'Sessions directory not found')
  }
  let real: string
  try {
    real = fs.realpathSync(file)
  } catch {
    throw new CodedError('outside-sessions-dir', 'Session file not found in the sessions directory')
  }
  if (!bases.some((base) => real.startsWith(base + path.sep))) {
    throw new CodedError('outside-sessions-dir', 'Session file is outside the sessions directory')
  }
  return { real, bases }
}

/**
 * Resolves `file` and refuses anything that is not a top-level `.jsonl` session directly inside
 * one of the sessions directories the chat list spans (T-01-12).
 */
export function resolveInsideSessionsDir(sessionsDirs: readonly string[], file: string): string {
  const { real, bases } = resolveInside(sessionsDirs, file)
  // Only top-level `.jsonl` regular files are sessions; subagent transcripts, folders and other files are not.
  if (
    !bases.includes(path.dirname(real)) ||
    !real.endsWith('.jsonl') ||
    !fs.statSync(real).isFile()
  ) {
    throw new CodedError('outside-sessions-dir', 'Not a session file')
  }
  return real
}

/**
 * Resolves a subagent transcript: a `.jsonl` regular file inside a session's folder, below the
 * top level of one of the sessions directories. Read only; it never becomes a pane.
 */
export function resolveSubagentTranscript(sessionsDirs: readonly string[], file: string): string {
  const { real, bases } = resolveInside(sessionsDirs, file)
  if (
    bases.includes(path.dirname(real)) ||
    !real.endsWith('.jsonl') ||
    !fs.statSync(real).isFile()
  ) {
    throw new CodedError('outside-sessions-dir', 'Not a subagent transcript')
  }
  return real
}

/** An assistant's own session transcript (already checked against its sessions.json): a regular `.jsonl` file. */
function resolveOwnedTranscript(file: string): string {
  let real: string
  try {
    real = fs.realpathSync(file)
  } catch {
    throw new CodedError('outside-sessions-dir', 'Session file not found')
  }
  if (!real.endsWith('.jsonl') || !fs.statSync(real).isFile()) {
    throw new CodedError('outside-sessions-dir', 'Not a session transcript')
  }
  return real
}

/**
 * The file a chat pane opens: a top-level session of the chat list's dirs, or a transcript a managed
 * lane's record names under the Relay config's omp-sessions (the live thread and its earlier launches,
 * read only). Anything else is refused as outside the sessions dir.
 */
export function resolveOpenable(
  sessionsDirs: readonly string[],
  file: string,
  thread: ThreadHistory | undefined,
): string {
  try {
    return resolveInsideSessionsDir(sessionsDirs, file)
  } catch (e) {
    const managed = thread?.managedTranscript(file)
    if (managed === undefined || managed === null) throw e
    return managed
  }
}

export function registerTranscriptIpc(
  ctx: MainContext,
  sessionsDirs: readonly string[],
  onOpened?: (paneId: string, file: string, parsed: ParsedSession) => void,
  ownerOf?: (file: string) => string | null,
  /** The remote host's mirror: a chat is fetched in full on open, a missing image on read. */
  remote?: RemoteSessions | null,
  /** Sessions the assistants registered: their transcripts read like a subagent's, wherever they sit. */
  owned?: SessionOwners | null,
  /** Reads an assistant's live thread with its earlier contexts first. */
  thread?: ThreadHistory,
): void {
  handle(ctx, 'chat.listSessions', () => ({ sessions: listSessionFiles(ctx.env.sessionsDir) }))
  handle(ctx, 'chat.open', async ({ paneId, file }) => {
    await remote?.open(file)
    // A managed lane's earlier launches are mirrored in full before they are read (newest first, bounded).
    if (remote && thread) await Promise.all(remote.earlierLaunches(file).map((f) => remote.open(f)))
    const real = resolveOpenable(sessionsDirs, file, thread)
    const parsed = thread?.read(real) ?? parseSession(fs.readFileSync(real, 'utf8'))
    onOpened?.(paneId, real, parsed)
    return { ...parsed, owner: ownerOf?.(real) ?? null }
  })
  const agentDirs = blobAgentDirs(ctx.env.agentDir, sessionsDirs)
  handle(ctx, 'chat.readImage', async ({ token }) => {
    try {
      return readBlobImage(agentDirs, token)
    } catch (e) {
      if (!remote || !(e instanceof MediaError) || e.code !== 'image-not-found') throw e
    }
    await remote.blob(token.slice('blob:sha256:'.length))
    return readBlobImage(agentDirs, token)
  })
  /** A subagent's transcript, or one an assistant registered (it sits outside the list's dirs), or one below a managed lane's launch. */
  const transcriptOf = async (file: string): Promise<string> => {
    // Remote host: the artifact names the host's path; fetch it (and tail it) into the mirror first.
    const mirrored = remote ? await remote.openSubagent(file) : null
    try {
      return resolveSubagentTranscript(sessionsDirs, mirrored ?? file)
    } catch (e) {
      const managed = thread?.managedSubagent(file)
      if (managed !== undefined && managed !== null) return managed
      if (!owned?.owns(file)) throw e
      return resolveOwnedTranscript(file)
    }
  }
  handle(ctx, 'chat.readSubagent', async ({ file }) => {
    const real = await transcriptOf(file)
    const { title, messages } = parseSession(fs.readFileSync(real, 'utf8'))
    return { title, messages }
  })
  handle(ctx, 'chat.statSubagent', async ({ file }) => {
    const { mtimeMs, size } = fs.statSync(await transcriptOf(file))
    return { mtimeMs, size }
  })
  handle(ctx, 'chat.ownedSession', ({ session }) => {
    const entry = owned?.fileOf(session) ?? null
    if (entry === null || !entry.file.startsWith('/') || !entry.file.endsWith('.jsonl')) return null
    return {
      file: entry.file,
      title: entry.title ?? path.basename(entry.file, '.jsonl'),
      closed: entry.closed,
    }
  })
}
