import { useEffect, useState, type ReactNode } from 'react'
import { Button, Group, Select, Stack, Text, Textarea, TextInput } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import type { AgentColumn } from '@evaos/contract'
import { TicketsBoard, type TicketDetail, type TicketTeam } from '@relay/protocol'
import { recordWebLink } from '@relay/protocol/record-media'
import { useAgentsBoard } from '../agents-board/agents-store'
import { targetState } from '../agents-board/column-states'
import { invoke } from '../ipc'
import { EvaModal } from '../overlay'
import { ApprovalNote } from './ApprovalNote'
import { MutationNotice } from './Composer'
import { useTicketMutation, type TicketMutationHook } from './use-mutation'

export function useIssueActionsEnabled(): boolean {
  return useAgentsBoard(
    (s) => s.board?.sources.tickets.issueActions === true && s.board.sources.tickets.writes,
  )
}

/** Freeze the draft during prepare/confirm. The second click sends only what the host quoted. */
function WriteForm({
  title,
  write,
  valid,
  onSubmit,
  onClose,
  children,
}: {
  title: string
  write: TicketMutationHook
  valid: boolean
  onSubmit(): void
  onClose(): void
  children: ReactNode
}) {
  const { view } = write
  const approval = view.kind === 'confirming' ? view.approval : null
  const busy = view.kind === 'preparing' || view.kind === 'committing'
  const unknown = view.kind === 'unknown'
  return (
    <EvaModal
      opened
      onClose={() => {
        if (!busy) onClose()
      }}
      title={title}
      size={460}
    >
      <Stack gap="md">
        {approval ? (
          <>
            <ApprovalNote approval={approval} />
            <Text size="sm" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {approval.text}
            </Text>
          </>
        ) : (
          <fieldset className="eva-tk-fields" disabled={busy || unknown}>
            <Stack gap="sm">{children}</Stack>
          </fieldset>
        )}
        <MutationNotice view={view} onRetry={write.retry} onDismiss={write.cancel} />
        <Group justify="flex-end" gap="xs">
          <Button variant="default" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={busy}
            disabled={!valid || unknown}
            onClick={approval ? write.confirm : onSubmit}
          >
            {approval ? 'Confirm in Linear' : 'Review change'}
          </Button>
        </Group>
      </Stack>
    </EvaModal>
  )
}

interface NewIssueProps {
  opened: boolean
  onClose(): void
  column?: AgentColumn | undefined
  parent?: TicketDetail | undefined
  onCreated?(): void
}

export function NewIssueDialog(props: NewIssueProps) {
  return props.opened ? <IssueForm {...props} /> : null
}

function IssueForm({ onClose, column, parent, onCreated }: NewIssueProps) {
  const viewer = useAgentsBoard((s) => s.board?.sources.tickets.viewerId ?? null)
  const [teams, setTeams] = useState<TicketTeam[]>([])
  const [why, setWhy] = useState('Reading the team’s workflow…')
  const [choice, setChoice] = useState<string | null>(null)
  const [stateChoice, setStateChoice] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const write = useTicketMutation(viewer, (o) => {
    notifications.show({ message: o.result?.key ? `Created ${o.result.key}.` : 'Issue created.' })
    onCreated?.()
    onClose()
  })
  useEffect(() => {
    let active = true
    void invoke('tickets.board', {}).then((r) => {
      if (!active) return
      if (!r.ok) return setWhy(r.error.message)
      if (r.value.source !== 'host') return setWhy(r.value.message)
      const result = TicketsBoard.safeParse(r.value.board)
      const list = result.success ? (result.data.teams ?? []) : []
      setTeams(list)
      setWhy(list.length ? '' : 'No team workflow is available from this host.')
    })
    return () => {
      active = false
    }
  }, [])
  const teamId = parent?.team.id ?? choice ?? (teams.length === 1 ? teams[0]!.id : null)
  const team = teams.find((t) => t.id === teamId)
  const suggested = targetState(column ?? 'queued', team?.states ?? [], '')
  const stateId = stateChoice ?? (suggested.kind === 'state' ? suggested.id : null)
  const submit = () => {
    if (teamId && stateId)
      write.run({
        kind: 'newIssue',
        teamId,
        stateId,
        parentId: parent?.id ?? null,
        title: title.trim(),
        description,
      })
  }
  return (
    <WriteForm
      title={parent ? `Add sub-issue to ${parent.key}` : 'New task'}
      write={write}
      valid={!!(title.trim() && teamId && stateId && viewer)}
      onSubmit={submit}
      onClose={onClose}
    >
      <TextInput
        autoFocus
        label="Title"
        value={title}
        maxLength={500}
        onChange={(e) => setTitle(e.currentTarget.value)}
      />
      <Textarea
        label="Description"
        value={description}
        autosize
        minRows={3}
        maxRows={10}
        maxLength={20000}
        onChange={(e) => setDescription(e.currentTarget.value)}
      />
      <Select
        label="Team"
        disabled={!!parent}
        data={teams.map((t) => ({ value: t.id, label: t.key }))}
        value={teamId}
        onChange={(id) => {
          setChoice(id)
          setStateChoice(null)
        }}
      />
      <Select
        label="Status"
        disabled={!team}
        data={(team?.states ?? []).map((s) => ({ value: s.id, label: s.name }))}
        value={stateId}
        onChange={setStateChoice}
      />
      {why ? (
        <Text size="sm" role="status">
          {why}
        </Text>
      ) : null}
    </WriteForm>
  )
}

export function ResourceDialog({
  ticket,
  viewerId,
  onClose,
  onAdded,
}: {
  ticket: TicketDetail
  viewerId: string | null
  onClose(): void
  onAdded(): void
}) {
  const [title, setTitle] = useState('')
  const [url, setUrl] = useState('')
  const write = useTicketMutation(viewerId, () => {
    notifications.show({ message: `Resource added to ${ticket.key}.` })
    onAdded()
    onClose()
  })
  const valid = recordWebLink(url.trim()) !== null
  return (
    <WriteForm
      title={`Add resource to ${ticket.key}`}
      write={write}
      valid={valid && !!title.trim() && !!viewerId}
      onClose={onClose}
      onSubmit={() =>
        write.run({ kind: 'attachLink', issueId: ticket.id, title: title.trim(), url: url.trim() })
      }
    >
      <TextInput
        autoFocus
        label="Resource title"
        maxLength={500}
        value={title}
        onChange={(e) => setTitle(e.currentTarget.value)}
      />
      <TextInput
        label="HTTPS link"
        maxLength={2000}
        value={url}
        error={
          url && !valid
            ? 'Use an ordinary HTTPS link without credentials or signatures.'
            : undefined
        }
        onChange={(e) => setUrl(e.currentTarget.value)}
      />
    </WriteForm>
  )
}
