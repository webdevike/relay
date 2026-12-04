import type { OpenAsk } from '@evaos/contract'
import type { ActivityItem } from '@evaos/chat-core/activity'
import { makeMessage, type ChatMessage } from '@evaos/chat-core/message'
import type { AskCard } from '../chat/stack/stack-cards'
import type { PinsScopeValue } from '../pins/pins-scope'

/**
 * What the Theme window preview's chat holds: the same scene the window is shot with (Nova's
 * thread with a tool run, a markdown reply and a pin reply waiting on Isaac, two running workers,
 * two pins, one open ask), as plain data for the shell's own components.
 */

const NOW = Date.now()
/** Rows stamped an hour ago: history, so nothing enters with the motion level on every edit. */
const AT = NOW - 3_600_000

const tool = (id: string, name: string, input: string, result: string): ChatMessage =>
  makeMessage(id, 'tool', name, {
    at: AT,
    tool: { call: id, input, result, isError: false, status: 'done' },
  })

const MARKDOWN = [
  'The build is green and the failing test is fixed. What changed:',
  '',
  '- `pricing.test.ts` expected the old **Team** price; it now reads `TIERS.team.monthly`',
  '- The grep found two more call sites in `src/billing/`, both updated',
  '- The pricing doc lists three tiers: **Starter**, **Team** and **Scale**',
  '',
  'Run `pnpm test --filter billing` to check it yourself.',
].join('\n')

const PIN_REPLY = [
  'Staging is up. Log in at https://stg.example.com/login and run `bun deploy --prod` when ready.',
  '[[pin: Staging login | https://stg.example.com/login]]',
  '[[pin: Deploy | `bun deploy --prod`]]',
].join('\n')

export const SAMPLE: ChatMessage[] = [
  makeMessage(
    'preview-1',
    'user',
    'Check the build, fix the failing pricing test and summarise the pricing doc',
    { at: AT },
  ),
  makeMessage(
    'preview-2',
    'thinking',
    'Start with the build log, then read the pricing doc and the failing test.',
    { at: AT },
  ),
  tool(
    'preview-3',
    'bash',
    'pnpm build && pnpm test --filter billing',
    'built in 2.3s\n1 failed: pricing.test.ts > team tier price',
  ),
  tool('preview-4', 'read', 'docs/pricing.md', '# Pricing\n\nStarter, Team, Scale'),
  tool(
    'preview-5',
    'grep',
    'TEAM_PRICE src/billing',
    'src/billing/invoice.ts:14\nsrc/billing/quote.ts:31',
  ),
  tool(
    'preview-6',
    'edit',
    'src/billing/pricing.test.ts',
    'Applied 1 edit to src/billing/pricing.test.ts',
  ),
  makeMessage('preview-7', 'assistant', MARKDOWN, { at: AT }),
  makeMessage('preview-8', 'user', 'Is staging ready? Pin the login and the deploy command.', {
    at: AT,
  }),
  makeMessage('preview-9', 'assistant', PIN_REPLY, { at: AT }),
]

/** The open ask: the pin reply row waits on it, and its card sits on the composer. */
const ASK: OpenAsk = {
  id: 'a1b2c3d4',
  source: 'replies',
  label: 'Deploy to staging?',
  question: 'The build is green and the pricing test passes. Deploy this branch to staging now?',
  replies: ['Deploy now', 'Not yet'],
  at: AT,
  messageId: 'preview-9',
}

export const ASK_CARD: AskCard = {
  kind: 'ask',
  id: `ask:${ASK.id}`,
  title: ASK.label,
  detail: ASK.question,
  ask: ASK,
}

/** The open ask a log row carries, if any. */
export const waitingOn = (messageId: string): OpenAsk | undefined =>
  ASK.messageId === messageId ? ASK : undefined

const worker = (id: string, title: string, minutes: number): ActivityItem => ({
  id: `session:${id}`,
  kind: 'session',
  owner: 'assistant:nova',
  status: 'working',
  title,
  intent: '',
  startedAt: NOW - minutes * 60_000,
  updatedAt: NOW,
  open: { to: 'chat', thread: `session:${id}`, session: id },
})

export const WORKERS: ActivityItem[] = [
  worker('w2', 'Draft the pricing changelog', 11),
  worker('w1', 'Rename TEAM_PRICE in billing', 3),
]

/** Two pins, as the chat's right gutter shows them when there is room. */
export const PREVIEW_PINS: PinsScopeValue = {
  thread: null,
  up: false,
  pins: [
    {
      id: 'preview-pin-1',
      kind: 'code',
      label: 'Deploy',
      value: 'bun deploy --prod',
      pinnedBy: 'isaac',
      at: AT,
    },
    {
      id: 'preview-pin-2',
      kind: 'link',
      label: 'Staging login',
      value: 'https://stg.example.com/login',
      pinnedBy: 'isaac',
      at: AT,
    },
  ],
  file: '',
  pin: () => {},
  unpin: () => {},
  reveal: () => {},
}
