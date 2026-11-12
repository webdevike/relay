import { z } from 'zod'

export const AppInfoSchema = z.object({
  evaRoot: z.string(),
  configDir: z.string(),
  ompBin: z.string(),
  sessionsDir: z.string(),
  live: z.boolean(),
  e2e: z.boolean(),
  launchCount: z.number().int(),
  version: z.string(),
  noMotion: z.boolean().default(false),
  /** `stable`: the copy Isaac uses (supervised, updated by deploys); `dev`: Relay Dev. */
  instance: z.enum(['stable', 'dev']),
  /** EVAOS_BUILD: the build id (short sha) of a deployed stable build; null when unset. */
  build: z.string().max(64).nullable(),
  /** `eva`: Isaac's home base, every page. `starter`: a new user's Relay (Assistants, Chat, Canvas, Settings). */
  profile: z.enum(['eva', 'starter']).default('eva'),
  /** False until the first-run setup wizard has finished. */
  setupComplete: z.boolean().default(true),
  /** The home base folder (same as evaRoot). */
  homeRoot: z.string().default(''),
})
export type AppInfo = z.infer<typeof AppInfoSchema>

/** What Settings > About shows: this build, and the Relay Host it is connected to. */
export const AppAboutSchema = z.object({
  build: z.string().max(64).nullable(),
  instance: z.enum(['stable', 'dev']),
  /** The connected host's name and version (`welcome.state.mac`); null while not connected. */
  hostName: z.string().max(200).nullable(),
  hostVersion: z.string().max(64).nullable(),
})
export type AppAbout = z.infer<typeof AppAboutSchema>

/**
 * The remote Relay server this app signs in to (Settings > Connections), and what the connected
 * host offers. `url` is the server in `relay-remote.json` now; `active` the one this run dials
 * (chosen at launch), so they differ until a restart after a sign-in or sign-out.
 */
export const RelayRemoteStatusSchema = z.object({
  /**
   * The managed-server sign-in is switched on (EVAOS_MANAGED_LOGIN=1 or managed-client.json). Off
   * by default: Settings shows no sign-in and `url`/`active` stay null.
   */
  loginEnabled: z.boolean(),
  /** The https (managed) server in `relay-remote.json` now; null for none or a `host:port` Mac. */
  url: z.string().max(300).nullable(),
  /** The https (managed) server this run dials; null for none or a `host:port` Mac. */
  active: z.string().max(300).nullable(),
  /** A sign-in or sign-out in this run changed the server: a restart connects to the new one. */
  restartNeeded: z.boolean(),
  connected: z.boolean(),
  /** The server turned this app's sign-in away (revoked, or it refuses PIN pairing): sign in again. */
  needsSignIn: z.boolean(),
  /** The connected host's name (`welcome.state.mac`); null while not connected. */
  hostName: z.string().max(200).nullable(),
  /**
   * The profile features the connected host lists in `welcome.features` (`profile.consumer` trims
   * the nav, `profile.consumer.advanced` offers the switch to bring it back).
   */
  features: z.array(z.string().max(100)).max(200),
  /** Settings > About's "Show advanced pages" switch (honored only with `profile.consumer.advanced`). */
  showAdvanced: z.boolean(),
})
export type RelayRemoteStatus = z.infer<typeof RelayRemoteStatusSchema>

/** A sign-in's answer: the host's name, or a sentence to show beside the form. */
export const RelayRemoteLoginResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), hostName: z.string().max(200) }),
  z.object({ ok: z.literal(false), error: z.string().max(300) }),
])
export type RelayRemoteLoginResult = z.infer<typeof RelayRemoteLoginResultSchema>

const Empty = z.object({})

export const appInvoke = {
  'app.info': { input: z.object({}).strict(), output: AppInfoSchema },
  'app.about': { input: z.object({}).strict(), output: AppAboutSchema },
  'app.setBackground': {
    input: z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).strict(),
    output: Empty,
  },
  'app.quit': { input: z.object({}).strict(), output: Empty },
  'app.unsavedEdits.reply': {
    input: z
      .object({
        id: z.string().max(64),
        entries: z
          .array(z.object({ id: z.string().max(200), label: z.string().max(200) }))
          .max(100),
      })
      .strict(),
    output: Empty,
  },
  'app.saveDirty.reply': {
    input: z
      .object({
        id: z.string().max(64),
        failures: z
          .array(
            z.object({
              id: z.string().max(200),
              label: z.string().max(200),
              message: z.string().max(500),
            }),
          )
          .max(100),
      })
      .strict(),
    output: Empty,
  },
  /** The PIN from a remote Relay Host's log, or null when Isaac cancels pairing. */
  'relay.pin.reply': {
    input: z
      .object({
        id: z.string().max(64),
        pin: z
          .string()
          .regex(/^\d{6}$/)
          .nullable(),
      })
      .strict(),
    output: Empty,
  },
  /** Signs in to a Relay server (`POST <url>/auth/login`) and saves its pairing for the next launch. */
  'relay.remote.login': {
    input: z
      .object({
        url: z.string().min(1).max(300),
        username: z.string().min(1).max(64),
        password: z.string().min(1).max(256),
      })
      .strict(),
    output: RelayRemoteLoginResultSchema,
  },
  'relay.remote.status': { input: z.object({}).strict(), output: RelayRemoteStatusSchema },
  /** Forgets the remote server's pairing; takes effect at the next launch. */
  'relay.remote.signOut': { input: z.object({}).strict(), output: Empty },
  /** Settings > About's "Show advanced pages" switch. */
  'relay.remote.setAdvanced': {
    input: z.object({ on: z.boolean() }).strict(),
    output: Empty,
  },
  /** Restarts the app so it connects to the server it signed in to (or none after a sign-out). */
  'relay.remote.restart': { input: z.object({}).strict(), output: Empty },
} as const

export const appEvents = {
  'app.hotkey': z.object({ chord: z.string().max(40), fromGuest: z.boolean() }),
  'app.unsavedEdits.request': z.object({ id: z.string() }),
  'app.saveDirty.request': z.object({ id: z.string() }),
  /** A remote Relay Host wants its PIN (`retry` after a wrong one); answered by `relay.pin.reply`. */
  'relay.pin.request': z.object({ id: z.string(), retry: z.boolean() }),
  /** The remote server's status changed: a sign-in or out, a connection, the host's features. */
  'relay.remote.changed': RelayRemoteStatusSchema,
  /**
   * The window was shown or restored (`shown`), or hidden or minimized. The shell keeps background
   * throttling off, so its page never reads as hidden; this says when none of it can be seen.
   */
  'app.windowShown': z.object({ shown: z.boolean() }),
} as const
