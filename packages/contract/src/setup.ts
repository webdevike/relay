import { z } from 'zod'

/** What `detect.sh` prints for one tool. Every field defaults so a sparse script still parses. */
const ToolSchema = z.object({
  installed: z.boolean().default(false),
  version: z.string().nullish(),
  path: z.string().nullish(),
})

export const SetupDetectSchema = z.object({
  /** Apple's command line tools (git). A fresh Mac lacks them, and omp's first git call pops Apple's installer. */
  clt: ToolSchema.prefault({}),
  brew: ToolSchema.prefault({}),
  bun: ToolSchema.prefault({}),
  omp: ToolSchema.extend({
    loggedIn: z.boolean().default(false),
    providers: z.array(z.string()).default([]),
  }).prefault({}),
  herdr: ToolSchema.prefault({}),
  tailscale: ToolSchema.extend({
    running: z.boolean().default(false),
    loggedIn: z.boolean().default(false),
    tailnetIp: z.string().nullish(),
  }).prefault({}),
  relayHost: ToolSchema.extend({
    running: z.boolean().default(false),
    port: z.number().int().nullish(),
  }).prefault({}),
})
export type SetupDetect = z.infer<typeof SetupDetectSchema>

/** Tools `install.sh` knows, in install order. */
export const SETUP_TOOLS = [
  'clt',
  'brew',
  'bun',
  'omp',
  'herdr',
  'tailscale',
  'relay-host',
] as const
export const SetupToolSchema = z.enum(SETUP_TOOLS)
export type SetupTool = z.infer<typeof SetupToolSchema>

/** The two providers an API key can be saved for (`ai-key`, `~/.omp/agent/.env`). */
export const SetupProviderSchema = z.enum(['anthropic', 'openai'])
export type SetupProvider = z.infer<typeof SetupProviderSchema>

/**
 * A provider omp signs in to (`omp login <id>`: a browser sign-in or a pasted key, whichever the
 * provider takes), from omp's own list (`setup.providers`). `anthropic` and `openai` also stand for
 * the Claude and ChatGPT subscriptions (ai-login.sh maps `openai` to `openai-codex`).
 */
export const OmpProviderIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)

/** One provider `omp login` offers, as omp lists it. */
export const LoginProviderSchema = z.object({ id: OmpProviderIdSchema, label: z.string() })
export type LoginProvider = z.infer<typeof LoginProviderSchema>

/** The onboarding chat's steps, in the order it offers them. */
export const ONBOARDING_STEPS = ['home', 'assistant', 'memory', 'host', 'phone', 'theme'] as const
export const OnboardingStepSchema = z.enum(ONBOARDING_STEPS)
export type OnboardingStep = z.infer<typeof OnboardingStepSchema>

/**
 * The agent-led first run, at `<configDir>/onboarding.json`: `started` from the Connect screen
 * until the onboarding chat calls onboarding.finish. `chat` is that chat's session file, reopened
 * on every launch until then; `skipped` the steps the person passed on.
 */
export const OnboardingStateSchema = z.object({
  status: z.enum(['none', 'started', 'done']).default('none'),
  chat: z.string().max(4096).nullable().default(null),
  /** The home base the person picked when it is not the one the app runs in (applied at finish). */
  root: z.string().max(1000).nullable().default(null),
  done: z.array(OnboardingStepSchema).default([]),
  skipped: z.array(OnboardingStepSchema).default([]),
  /** The wizard is the fallback: the chat could not start. */
  fallback: z.boolean().default(false),
})
export type OnboardingState = z.infer<typeof OnboardingStateSchema>

/** Relay for iPhone (TestFlight public link) and Tailscale on the App Store: the pairing step's QR codes. */
export const TESTFLIGHT_URL = 'https://testflight.apple.com/join/hjsTe54Y'
export const TAILSCALE_IOS_URL = 'https://apps.apple.com/app/tailscale/id1470499037'

export const SETUP_STEPS = [
  'welcome',
  'check',
  'install',
  'ai',
  'home',
  'assistants',
  'hindsight',
  'host',
  'phone',
  'done',
] as const
export const SetupStepSchema = z.enum(SETUP_STEPS)
export type SetupStep = z.infer<typeof SetupStepSchema>

export const SetupAssistantSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().min(1).max(60),
  purpose: z.string().max(400),
  model: z.string().max(100).optional(),
})
export type SetupAssistant = z.infer<typeof SetupAssistantSchema>

/** The `answers.json` `scaffold-home.sh` reads. */
export const SetupAnswersSchema = z.object({
  userName: z.string().min(1).max(80),
  assistants: z.array(SetupAssistantSchema).min(1).max(8),
  firstWorkspace: z
    .object({ name: z.string().max(80), description: z.string().max(300) })
    .optional(),
})
export type SetupAnswers = z.infer<typeof SetupAnswersSchema>

/** Wizard progress, persisted at `<configDir>/setup-progress.json` so a quit resumes where it stopped. */
export const SetupStateSchema = z.object({
  done: z.array(SetupStepSchema).default([]),
  root: z.string().max(1000).optional(),
  hostName: z.string().max(100).optional(),
  userName: z.string().max(80).optional(),
  assistants: z.array(SetupAssistantSchema).max(8).optional(),
  firstWorkspace: z
    .object({ name: z.string().max(80), description: z.string().max(300) })
    .optional(),
})
export type SetupState = z.infer<typeof SetupStateSchema>

export const SetupRunSchema = z.discriminatedUnion('task', [
  z.object({ task: z.literal('install'), tool: SetupToolSchema }),
  z.object({ task: z.literal('ai-login'), provider: OmpProviderIdSchema }),
  z.object({
    task: z.literal('ai-key'),
    provider: SetupProviderSchema,
    key: z.string().min(1).max(500),
  }),
  z.object({
    task: z.literal('scaffold'),
    root: z.string().min(1).max(1000),
    answers: SetupAnswersSchema,
  }),
  z.object({
    task: z.literal('install-host'),
    root: z.string().min(1).max(1000),
    hostName: z.string().min(1).max(100),
  }),
  /**
   * Long-term memory (Hindsight). `install` is idempotent and installs Relay's own copy (no Docker)
   * unless `engine` is `docker`, the fallback when that fails; `llm: local` also runs a model on
   * this Mac. `update` upgrades the native install; `restart` starts it again; `relogin` signs in
   * to ChatGPT again; `disable` stops it and points omp back at its own memory, keeping the data;
   * `remove` also deletes the install and its data.
   */
  z.object({
    task: z.literal('hindsight'),
    action: z.enum(['install', 'update', 'restart', 'relogin', 'disable', 'remove']),
    engine: z.enum(['native', 'docker']).optional(),
    llm: z.enum(['auto', 'local']).optional(),
    root: z.string().min(1).max(1000),
    userName: z.string().max(80).optional(),
  }),
])
export type SetupRun = z.infer<typeof SetupRunSchema>

const Empty = z.object({})

/** A model run by Relay on this Mac, for Hindsight's own reading. */
export const HindsightLocalSchema = z.object({
  model: z.string(),
  downloadBytes: z.number(),
  /** Memory it holds while running. */
  ramBytes: z.number(),
  installed: z.boolean(),
  running: z.boolean(),
})
export type HindsightLocal = z.infer<typeof HindsightLocalSchema>

/** `login`: the ChatGPT login expired. `llm`: the model errors. `down`: the service is not running. */
export const HindsightProblemSchema = z.object({
  kind: z.enum(['login', 'llm', 'down']),
  message: z.string(),
  fix: z.enum(['sign-in', 'restart']),
})
export type HindsightProblem = z.infer<typeof HindsightProblemSchema>

/** What Relay's Hindsight install looks like right now (setup.hindsight.status). */
export const HindsightStatusSchema = z.object({
  /** Which install is in use: Relay's own (`native`), the Docker fallback, or none yet. */
  engine: z.enum(['none', 'native', 'docker']),
  /** The native install can run on this Mac (Apple Silicon); false on Intel. */
  nativeSupported: z.boolean(),
  /**
   * The Docker fallback. `missing`: no docker CLI. `down`: CLI present, daemon not answering.
   * `unchecked`: not looked at because the native install is in use.
   */
  docker: z.enum(['missing', 'down', 'ok', 'unchecked']),
  service: z.enum(['none', 'stopped', 'running']),
  healthy: z.boolean(),
  apiUrl: z.string().nullable(),
  uiUrl: z.string().nullable(),
  bankId: z.string().nullable(),
  /** omp's config.yml points at this service. */
  configured: z.boolean(),
  /** What Hindsight reads your conversations with right now: a saved choice, a ChatGPT login, an AI key from setup, or nothing yet. */
  llm: z.enum(['saved', 'codex', 'key', 'none']),
  /**
   * The model that can run on this Mac (null when this Mac cannot, or a ChatGPT login makes it
   * pointless): what it is, what it costs to download and run, and whether it is installed.
   */
  local: HindsightLocalSchema.nullable(),
  /** Why memory is not saving, when it is not (null when fine or not set up). */
  problem: HindsightProblemSchema.nullable(),
  /** The installed hindsight-api version (native only). */
  version: z.string().nullable(),
  /** Disk used by the native install, models and memories included. */
  diskBytes: z.number().nullable(),
})
export type HindsightStatus = z.infer<typeof HindsightStatusSchema>

export const setupInvoke = {
  'setup.info': {
    input: Empty.strict(),
    output: z.object({
      computerName: z.string(),
      defaultRoot: z.string(),
      /** The resolved resources/setup folder; null when it is missing (dev checkout without it). */
      setupDir: z.string().nullable(),
      /** Names of the scripts that were not found in setupDir. */
      missing: z.array(z.string()),
      state: SetupStateSchema,
    }),
  },
  'setup.detect': {
    input: Empty.strict(),
    output: z.object({ detect: SetupDetectSchema }),
  },
  /** Runs one script to its end; its lines stream as `setup.progress` events tagged with `runId`. */
  'setup.run': {
    input: z.object({ runId: z.string().min(1).max(64), run: SetupRunSchema }).strict(),
    output: z.object({
      ok: z.boolean(),
      version: z.string().optional(),
      message: z.string().optional(),
    }),
  },
  'setup.cancel': { input: z.object({ runId: z.string().max(64) }).strict(), output: Empty },
  /**
   * A line to a running browser sign-in's stdin: the address the browser landed on (or its code)
   * when the redirect back to this Mac could not load. Fails once that run has ended.
   */
  'setup.input': {
    input: z.object({ runId: z.string().max(64), text: z.string().min(1).max(8000) }).strict(),
    output: Empty,
  },
  'setup.state.save': { input: z.object({ state: SetupStateSchema }).strict(), output: Empty },
  'setup.hindsight.status': { input: Empty.strict(), output: HindsightStatusSchema },
  'setup.openTailscale': { input: Empty.strict(), output: Empty },
  /** Is the new home base ready: its assistants file and how many assistants it lists. */
  'setup.health': {
    input: z.object({ root: z.string().min(1).max(1000) }).strict(),
    output: z.object({ assistants: z.number().int(), hostPort: z.number().int().nullable() }),
  },
  /** Writes home.json, then relaunches the app into the new home base. */
  'setup.complete': {
    input: z
      .object({
        root: z.string().min(1).max(1000),
        profile: z.literal('starter'),
        hostName: z.string().max(100),
      })
      .strict(),
    output: Empty,
  },
  /**
   * The providers `omp login` offers (omp's own list, `omp auth-broker list`, in its order) and
   * the ones this Mac is signed in to (`omp usage accounts`, plus keys in `~/.omp/agent/.env`).
   */
  'setup.providers': {
    input: Empty.strict(),
    output: z.object({ providers: z.array(LoginProviderSchema), connected: z.array(z.string()) }),
  },
  /** Opens an https link a sign-in printed (a provider's key page) in the default browser. */
  'setup.openUrl': {
    input: z.object({ url: z.string().url().max(4096) }).strict(),
    output: Empty,
  },
  'onboarding.state': { input: Empty.strict(), output: OnboardingStateSchema },
  /**
   * After the Connect screen: prepares the default home base for the onboarding chat (Relay's MCP
   * server and onboarding skill in its `.omp`), writes home.json and onboarding.json `started`,
   * then relaunches the app into it, where the onboarding chat opens.
   */
  'onboarding.begin': { input: Empty.strict(), output: Empty },
  /** The onboarding chat's session file, once omp has one; or `fallback` when it could not start. */
  'onboarding.chat': {
    input: z
      .object({ file: z.string().min(1).max(4096).optional(), fallback: z.boolean().optional() })
      .strict(),
    output: OnboardingStateSchema,
  },
} as const

export const setupEvents = {
  'setup.progress': z.object({
    runId: z.string(),
    /** 0-100 from a `PROGRESS` line; null for any other output line. */
    percent: z.number().min(0).max(100).nullable(),
    line: z.string(),
  }),
} as const
