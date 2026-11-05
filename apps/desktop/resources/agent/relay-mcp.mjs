#!/usr/bin/env node
// relay-mcp (bundled): the Relay desktop app's agent actions as MCP tools over stdio, for the omp
// sessions in a Relay home base. Relay.app ships it and runs it with its own Electron as Node
// (ELECTRON_RUN_AS_NODE=1), so a new Mac needs no Node or Bun; main/onboarding.ts registers it
// as `relay` in `<home base>/.omp/mcp.json`. Plain ESM with no dependencies on purpose.
//
// Every action in @evaos/contract agentActions is a tool named after it with dots as underscores
// (`settings.set` -> `settings_set`), its input schema the params JSON Schema the app serves at
// GET /actions. Destructive actions take `confirm: true`, then the person approves an in-app toast.
// Content actions act in the caller's own chat: the omp session that runs this server.
//
// Env: RELAY_CTL_FILE (the app's agent-control.json; required), RELAY_MCP_CACHE (catalog cache).
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const VERSION = '1.0.0'
const PROTOCOL = '2025-06-18'
const CONTROL_FILE =
  process.env.RELAY_CTL_FILE ||
  join(homedir(), 'Library/Application Support/Relay Desktop/agent-control.json')
const CACHE_FILE = process.env.RELAY_MCP_CACHE || join(homedir(), '.cache/relay-mcp/catalog.json')

const READ_ONLY = new Set([
  'state.read',
  'layout.read',
  'window.screenshot',
  'describe',
  'pages.list',
  'settings.get',
  'connections.list',
  'link',
  'artifacts.list',
  'studio.list',
  'context.read',
  'onboarding.status',
])
const WAITS = {
  none: '',
  panel: ' Waits (answers queued) while the person types in a tool pane.',
  main: ' Waits (answers queued) while the person types.',
}

/** The running app's control endpoint: owner-only file, live pid. */
function readControl() {
  let raw
  try {
    raw = readFileSync(CONTROL_FILE, 'utf8')
  } catch {
    throw new Error(`Relay isn't running with agent control (no ${CONTROL_FILE})`)
  }
  if ((statSync(CONTROL_FILE).mode & 0o077) !== 0)
    throw new Error(`${CONTROL_FILE} is readable by others; refusing it`)
  const c = JSON.parse(raw)
  if (!c.url || !c.token || !c.pid) throw new Error(`${CONTROL_FILE} is incomplete`)
  try {
    process.kill(c.pid, 0)
  } catch {
    throw new Error(`Relay (pid ${c.pid}) is gone; ${CONTROL_FILE} is stale`)
  }
  return c
}

async function call(method, path, body) {
  const c = readControl()
  return fetch(`${c.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function run(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return ''
  }
}

/**
 * The chat this server acts for: the session file the nearest ancestor omp holds open (subagent
 * transcripts sit in a folder named after their parent's file and are skipped), else its --resume.
 */
function detectScope() {
  let pid = process.ppid
  for (let i = 0; i < 16 && pid > 1; i++) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(run('ps', ['-o', 'ppid=,args=', '-p', String(pid)]))
    if (!m) return null
    const args = m[2]
    if (basename(args.split(/\s+/)[0] ?? '') === 'omp') {
      const startedOn =
        /(?:^|\s)--(?:resume|session)(?:=|\s+)(\/\S+\.jsonl)(?=\s|$)/.exec(args)?.[1] ?? null
      const open = [
        ...new Set(
          run('lsof', ['-a', '-p', String(pid), '-Fn'])
            .split('\n')
            .filter((l) => l.startsWith('n/') && l.endsWith('.jsonl') && l.includes('/sessions/'))
            .map((l) => l.slice(1)),
        ),
      ]
      const top = open.filter(
        (f) => !open.some((g) => g !== f && f.startsWith(`${g.slice(0, -'.jsonl'.length)}/`)),
      )
      if (startedOn && (top.length === 0 || top.includes(startedOn))) return startedOn
      return top[0] ?? null
    }
    pid = Number(m[1])
  }
  return null
}

async function loadCatalog() {
  try {
    const r = await (await call('GET', '/actions')).json()
    if (r.ok && Array.isArray(r.value)) {
      mkdirSync(dirname(CACHE_FILE), { recursive: true })
      writeFileSync(CACHE_FILE, JSON.stringify(r.value))
      return r.value
    }
  } catch {
    // The app is down: answer the catalog it served last.
  }
  try {
    return JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
  } catch {
    return []
  }
}

const toolName = (id) => id.replace(/\./g, '_')

function toolsFrom(catalog) {
  return catalog.map((a) => {
    const { $schema: _drop, ...schema } = a.params ?? {}
    const props = { ...(schema.properties ?? {}) }
    if (a.destructive) {
      props.confirm = {
        type: 'boolean',
        description:
          'Must be true: then the person approves it in the app within 60 s, else it fails `denied`.',
      }
    }
    if (a.id === 'window.screenshot')
      props.path = { type: 'string', description: 'Also save the PNG to this file.' }
    const required = [...(schema.required ?? []), ...(a.destructive ? ['confirm'] : [])]
    return {
      name: toolName(a.id),
      title: a.title,
      description: `${a.description}${a.destructive ? " Destructive: needs confirm and the person's approval." : ''}${WAITS[a.focus] ?? ''}`,
      inputSchema: {
        ...schema,
        type: 'object',
        properties: props,
        ...(required.length ? { required } : {}),
      },
      annotations: {
        ...(READ_ONLY.has(a.id) ? { readOnlyHint: true } : {}),
        ...(a.destructive ? { destructiveHint: true } : {}),
      },
    }
  })
}

const STATUS_TOOL = {
  name: 'relay_status',
  title: 'Is Relay up',
  description:
    "Whether the Relay app answers, which control file this server uses, and the chat it acts for. Use when a tool fails with `Relay isn't running`.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
}

const text = (value, isError = false) => ({
  content: [
    { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
  ],
  ...(isError ? { isError: true } : {}),
})

async function callTool(name, args) {
  if (name === STATUS_TOOL.name) {
    try {
      const r = await (await call('POST', '/actions/state.read', { params: {} })).json()
      return text({
        up: r.ok === true,
        controlFile: CONTROL_FILE,
        build: r.value?.build ?? null,
        scope: detectScope(),
      })
    } catch (e) {
      return text({
        up: false,
        controlFile: CONTROL_FILE,
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }
  const entry = (await loadCatalog()).find((a) => toolName(a.id) === name)
  if (!entry) return text(`No tool ${name}; tools/list lists them`, true)
  const { confirm, ...params } = args
  if (entry.id === 'window.screenshot') {
    // `path` is this server's own argument (where to save the PNG); files_open's `path` is the app's.
    const { path } = params
    const res = await call('GET', '/screenshot')
    if (!res.ok) return text(`screenshot failed: ${res.status} ${await res.text()}`, true)
    const png = Buffer.from(await res.arrayBuffer())
    if (typeof path === 'string' && path) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, png)
    }
    return {
      content: [
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        ...(typeof path === 'string' && path ? [{ type: 'text', text: `saved ${path}` }] : []),
      ],
    }
  }
  const scope = detectScope()
  const body = {
    params,
    ...(confirm === true ? { confirm: true } : {}),
    ...(scope ? { scope } : {}),
  }
  const r = await (await call('POST', `/actions/${encodeURIComponent(entry.id)}`, body)).json()
  if (!r.ok) return text(`error: ${r.code}: ${r.message}`, true)
  if (r.queued)
    return text({
      queued: 'The person is typing; it runs when they stop (or click Run now)',
      value: r.value,
    })
  return text(r.value ?? null)
}

async function handle(msg) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id ?? null, result })
  const error = (code, message) => ({
    jsonrpc: '2.0',
    id: msg.id ?? null,
    error: { code, message },
  })
  if (msg.id === undefined) return null
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion:
          typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'relay-mcp', title: 'Relay', version: VERSION },
        instructions:
          'Drive the Relay app this chat runs in: see what is on screen (describe), open pages and relay:// links, point at controls (tour_highlight), change settings (ask first; every change shows a toast with Undo), and set Relay up (onboarding_status and the setup tools).',
      })
    case 'ping':
      return reply({})
    case 'tools/list':
      return reply({ tools: [STATUS_TOOL, ...toolsFrom(await loadCatalog())] })
    case 'tools/call': {
      const name = msg.params?.name
      if (typeof name !== 'string') return error(-32602, 'tools/call needs a name')
      try {
        return reply(await callTool(name, msg.params?.arguments ?? {}))
      } catch (e) {
        return reply(text(`error: ${e instanceof Error ? e.message : String(e)}`, true))
      }
    }
    default:
      return error(-32601, `Method not found: ${msg.method}`)
  }
}

const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      continue
    }
    // Answers go out as they finish; a slow action never blocks reading.
    void handle(msg).then((out) => out && write(out))
  }
})
process.stdin.on('end', () => process.exit(0))
