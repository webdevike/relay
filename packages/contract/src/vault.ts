import { z } from 'zod'

// The ticket vault: one eCard ticket's folder (`work/ecard/ENG-n/`, Eva's ticket-paths.ts) read
// for the chat rail's ticket keys and Files' ticket overview: the ledger, the build flow's seven
// stages with their check verdicts and files, and the proof. The git worktrees inside the folder
// are never listed. A ticket opened before the folders (`work/items/ENG-n.md`) has its ledger only.

/** The build flow's stages in order (workspaces/ecardsystems/flows/build/CONTEXT.md). */
export const VAULT_STAGES = [
  '01_spec',
  '02_build',
  '03_prove-it',
  '04_break-it',
  '05_pr',
  '06_self-review',
  '07_self-qa',
] as const
export const VaultStageIdSchema = z.enum(VAULT_STAGES)
export type VaultStageId = z.infer<typeof VaultStageIdSchema>

/** A stage's `check.md` first line: `pass`, `fail: <why>`, or no check.md yet (`none`). */
export const VaultStatusSchema = z.enum(['pass', 'fail', 'none'])
export type VaultStatus = z.infer<typeof VaultStatusSchema>

export const VaultKeySchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9]*-\d{1,7}$/)
  .max(40)

export const VaultFileSchema = z.object({
  /** From Eva's root, `/`-separated (what `files.read` takes on the Eva root). */
  path: z.string().max(4096),
  /** From its stage or proof folder (`runs/1/qa.md`). */
  name: z.string().max(4096),
  kind: z.enum(['markdown', 'image', 'text', 'other']),
  size: z.number().int().nonnegative(),
})
export type VaultFile = z.infer<typeof VaultFileSchema>

const StageStateSchema = z.object({
  id: VaultStageIdSchema,
  status: VaultStatusSchema,
  /** A fail's why (after `fail:`), else null. */
  reason: z.string().max(400).nullable(),
  /**
   * A fail's plain one-line summary, the `headline` of the check.json beside its check.md (Eva's
   * build checks write both); null without one. Absent from older hosts.
   */
  headline: z.string().max(400).nullable().optional(),
})

export const VaultSummarySchema = z.object({
  key: VaultKeySchema,
  /** `ecard`: the ticket folder; `items`: a legacy ledger only (no stages). */
  layout: z.enum(['ecard', 'items']),
  /** The ledger's `stage:` when it names one of the seven. */
  current: VaultStageIdSchema.nullable(),
  /** Empty for a legacy ticket. */
  stages: z.array(StageStateSchema).max(7),
  /** The ledger, from Eva's root (what the rail's ticket key opens in Files). */
  ledger: z.string().max(4096),
  /** The ledger's `linear:` and `pr:` URLs. */
  linear: z.string().max(2048).nullable(),
  pr: z.string().max(2048).nullable(),
})
export type VaultSummary = z.infer<typeof VaultSummarySchema>

export const VaultStageSchema = StageStateSchema.extend({
  /** What the stage wrote (its scaffold README.md left out), markdown first, check.md after. */
  files: z.array(VaultFileSchema).max(500),
})
export type VaultStage = z.infer<typeof VaultStageSchema>

export const VaultTicketSchema = VaultSummarySchema.extend({
  title: z.string().max(400).nullable(),
  /** The ticket folder (or, legacy, work/items), from Eva's root. */
  dir: z.string().max(4096),
  stages: z.array(VaultStageSchema).max(7),
  proof: z.array(VaultFileSchema).max(500),
})
export type VaultTicket = z.infer<typeof VaultTicketSchema>

/**
 * On a thin client the ticket folders are the Mini's: Files shows them under this virtual root
 * (Eva-relative paths below it, `work/ecard/ENG-n/...`), read through the Mini's Relay Host.
 */
export const VAULT_HOST_ROOT = '/relay-host-eva'

/** One step of an agent session, in plain words (`Running the unit tests`). */
export const VaultLiveStepSchema = z.object({
  /** Epoch ms. */
  at: z.number().finite(),
  /** `tool`: a tool call (`done` once its result came back); `said`: the agent's own words. */
  kind: z.enum(['tool', 'said']),
  text: z.string().max(400),
  /** The raw call it came from (a command, a path), for a tooltip; null without one. */
  detail: z.string().max(400).nullable(),
  done: z.boolean(),
})
export type VaultLiveStep = z.infer<typeof VaultLiveStepSchema>

/**
 * What runs on a ticket now, as the assistant's auto-work state (Eva's
 * jobs/astra-auto-work/scripts/lib.ts State) has it, and the tail of its live session. Raw facts:
 * the ticket detail view words them (live-model.ts).
 */
export const VaultLiveSchema = z.object({
  /** The assistant whose auto-work holds the ticket (`astra`); null when none does. */
  agent: z.string().max(80).nullable(),
  /** The newest session started on it (lib.ts Kickoff). */
  kickoff: z
    .object({
      state: z.string().max(40),
      phase: z.string().max(40).nullable(),
      /** Epoch ms it started. */
      at: z.number().finite().nullable(),
      endedAt: z.number().finite().nullable(),
      note: z.string().max(400).nullable(),
      retries: z.number().int().nonnegative(),
      escalatedAt: z.number().finite().nullable(),
      sessionFile: z.string().max(4096).nullable(),
    })
    .nullable(),
  /** The scan's watch on it (lib.ts Watch), the parts that say what runs or waits. */
  watch: z
    .object({
      phase: z.string().max(40),
      pr: z.string().max(2048).nullable(),
      /** The self-review loop: when its newest review started and whether it was handed on or ended. */
      review: z
        .object({
          rounds: z.number().int().nonnegative(),
          startedAt: z.number().finite().nullable(),
          handed: z.boolean(),
          outcome: z.string().max(40).nullable(),
          note: z.string().max(400).nullable(),
        })
        .nullable(),
      /** The newest self-QA loop: its runs and the newest run's start. */
      qa: z
        .object({
          stage: z.string().max(40),
          runs: z.number().int().nonnegative(),
          startedAt: z.number().finite().nullable(),
          handed: z.boolean(),
          outcome: z.string().max(40).nullable(),
          note: z.string().max(400).nullable(),
        })
        .nullable(),
      /** Work handed to a session: what kind, a short why, and whether the session took it. */
      handoff: z
        .object({
          kind: z.enum(['ci', 'sync', 'review', 'qa', 'comments', 'moved', 'other']),
          at: z.number().finite(),
          detail: z.string().max(400).nullable(),
          consumed: z.boolean(),
        })
        .nullable(),
      /** An open question the scan put to Isaac (babysit `needs`). */
      needs: z.string().max(400).nullable(),
      /** Isaac said go on the PR (ready.ts approve or accept). */
      go: z.boolean(),
      mergedAt: z.number().finite().nullable(),
      qaHandoffAt: z.number().finite().nullable(),
    })
    .nullable(),
  /** Astra asked for a session on it that has not started yet (auto-work-requests); null on a thin client. */
  requestedAt: z.number().finite().nullable(),
  /** Other tickets whose session holds one of the session slots now. */
  slots: z.array(z.string().max(40)).max(20),
  /** How many sessions may run at once. */
  maxSlots: z.number().int().positive(),
  /** The live session's tail; null when none is up or its transcript can't be read here. */
  session: z
    .object({
      /** The transcript as auto-work names it (the Mini's path). */
      file: z.string().max(4096),
      /** Its copy this app reads and opens as a chat (the chat mirror's on a thin client). */
      open: z.string().max(4096),
      /** Oldest first. */
      steps: z.array(VaultLiveStepSchema).max(20),
    })
    .nullable(),
})
export type VaultLive = z.infer<typeof VaultLiveSchema>

export const vaultInvoke = {
  /** The Files root the vault's Eva-relative paths are under: Eva's root, or VAULT_HOST_ROOT on a thin client. */
  'vault.root': {
    input: z.object({}).strict(),
    output: z.object({ root: z.string() }),
  },
  /** Each ticket's stage strip; keys with no ledger are left out. */
  'vault.summaries': {
    input: z.object({ keys: z.array(VaultKeySchema).max(100) }).strict(),
    output: z.object({ tickets: z.array(VaultSummarySchema) }),
  },
  /** One ticket's vault; fails `not-found` when it has no ledger. */
  'vault.ticket': {
    input: z.object({ key: VaultKeySchema }).strict(),
    output: VaultTicketSchema,
  },
  /** What runs on the ticket now and what it waits for (auto-work), with its live session's tail. */
  'vault.live': {
    input: z.object({ key: VaultKeySchema }).strict(),
    output: VaultLiveSchema,
  },
} as const

export const vaultEvents = {
  /** Something in these tickets' ledgers, stage folders or proof changed (debounced). */
  'vault.changed': z.object({ keys: z.array(z.string().max(40)) }),
} as const
