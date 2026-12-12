import type { ReactNode } from 'react'
import {
  IconAlertCircle,
  IconCircleCheck,
  IconHandStop,
  IconLayout,
  IconMessage,
  IconSubtask,
  IconTerminal2,
} from '@tabler/icons-react'
import {
  ACTIVITY_KIND_LABEL,
  type ActivityItem,
  type ActivityKind,
} from '@evaos/chat-core/activity'
import { etaTrailing, useEtaView } from '../activity/eta'
import { ListRow, ListTime, rowTip } from '../ui/list'
import { ageText, whenText } from './artifacts-model'
import { harnessOfItem, useListRows } from '../chat/list/harness'

/** One icon per kind, on the Working rows and on the composer chips. */
export const KIND_ICON: Readonly<Record<ActivityKind, typeof IconSubtask>> = {
  helper: IconSubtask,
  session: IconMessage,
  harness: IconTerminal2,
  canvas: IconLayout,
}

/** The kind's icon and label (`Helper`, `Session`, `Harness`, `Canvas`). */
export function KindTag({ kind, harness }: { kind: ActivityKind; harness?: string | null }) {
  const Icon = KIND_ICON[kind]
  return (
    <span className="eva-art-kind" data-kind={kind}>
      <Icon size={12} stroke={1.5} aria-hidden="true" />
      {harness ?? ACTIVITY_KIND_LABEL[kind]}
    </span>
  )
}

/** The status mark a row leads with. */
export function StatusMark({ status }: { status: ActivityItem['status'] }) {
  if (status === 'working') return <span className="eva-spinner" aria-label="Running" />
  if (status === 'waiting') {
    return <IconHandStop size={16} stroke={1.5} data-tone="orange" aria-label="Waiting on you" />
  }
  if (status === 'failed') {
    return <IconAlertCircle size={16} stroke={1.5} data-tone="red" aria-label="Failed" />
  }
  return <IconCircleCheck size={16} stroke={1.5} data-tone="green" aria-label="Done" />
}

/** Dollars as a person says them: `$0.42`. */
export const costText = (usd: number): string => `$${usd.toFixed(2)}`

/** A row's meta line: the kind, then the live intent (a waiting item's is the question). */
export function KindMeta({
  kind,
  intent,
  harness,
}: {
  kind: ActivityKind
  intent: string
  harness?: string | null
}): ReactNode {
  return (
    <span className="eva-art-meta-line">
      <KindTag kind={kind} harness={harness} />
      {intent === '' ? null : <span className="eva-art-intent">{intent}</span>}
    </span>
  )
}

/**
 * One row of the Working tab for anything the host's activity list holds: kind icon and label,
 * the title, the live intent line, the time running (or when it ended). Model and cost are only in
 * the hover text.
 */
export function ActivityRow({
  item,
  now,
  onOpen,
}: {
  item: ActivityItem
  now: number
  onOpen: (item: ActivityItem) => void
}) {
  const live = item.status === 'working' || item.status === 'waiting'
  const view = useEtaView(item)
  const left = view === null ? null : etaTrailing(view)
  const harness = harnessOfItem(useListRows(), item)
  return (
    <ListRow
      data-testid={`activity-row-${item.id}`}
      data-state={item.status}
      data-kind={item.kind}
      leading={<StatusMark status={item.status} />}
      title={item.title}
      meta={<KindMeta kind={item.kind} intent={item.intent} harness={harness} />}
      tooltip={rowTip(
        item.title,
        harness !== null && `Run by ${harness}`,
        item.intent,
        item.model !== undefined && `Model: ${item.model}`,
        item.cost !== undefined && `Spent: ${costText(item.cost)}`,
        ...(view === null ? [] : [view.label, view.detail]),
      )}
      trailing={
        <ListTime>
          {left ?? (live ? ageText(item.startedAt, now) : whenText(item.updatedAt, now))}
        </ListTime>
      }
      onActivate={() => onOpen(item)}
    />
  )
}
