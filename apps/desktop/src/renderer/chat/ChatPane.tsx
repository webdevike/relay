import './chat.css'
import { ActionIcon } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import { IconLayoutSidebar, IconLayoutSidebarRight } from '@tabler/icons-react'
import { ContextButton } from '../context/ContextButton'
import { ArtifactsButton } from '../artifacts/ArtifactsButton'
import { CallBar, CallButton } from '../live-call/CallBar'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChatLog } from './ChatLog'
import { answerAsk, askAgentOf, resolveAsk, useOpenAsks, useWatchedAsks } from './asks/asks-store'
import { useProfile } from '../pages/profile'
import { Composer, type ComposerHandle } from './Composer'
import { WidgetActions, type WidgetActionsValue } from './widgets/actions'
import { CardStack } from './stack/CardStack'
import { stackCards } from './stack/stack-cards'
import { JobsStrip } from './strips/JobsStrip'
import { StatusStrip } from './strips/StatusStrip'
import { subagentState, useMinute } from './strips/subagent-state'
import { WorkerChips } from './strips/WorkerChips'
import { AgentWorkCards } from './strips/AgentWorkCards'
import { MeetingCards } from './strips/MeetingCards'
import { useFrontChatPane } from './front-chat'
import { openActivity } from '../activity/open-activity'
import { helperActivityId, subagentTranscriptFile } from '../activity/eta'
import { useActivityItems } from '../activity/activity-store'
import { chipCardId, chipRuns, isActive, type ActivityItem } from '@evaos/chat-core/activity'
import { dismissCard, useDismissedIds } from './status-card/dismissed-cards'
import type { Subagent } from '@evaos/chat-core/message'
import { listStore, useListStore } from './list/list-store'
import { useFileHarness } from './list/harness'
import { sessionId } from '@evaos/chat-core/session-id'
import { NO_EXTRAS, chatStore, useChatStore } from './chat-store'
import { createStreamDrain } from './stream-drain'
import { invoke, on } from '../ipc'
import { browserScope, placeOf, type Place } from '@evaos/shell-core'
import { replaceTabPlace } from '../tabs/tabs-store'
import { renameBrowserScope } from '../browser/browser-scope'
import { dropChatPane, newChatPaneId, openChatFile, openDraftPane } from './open-chat'
import { setTabChatPane } from './front-chat'
import { draftKeyFor, loadDrafts } from './drafts'
import { FOLDED_LABEL, toggleSidebar, useLayout } from '../shell/layout-store'
import { openSubagentTab, toggleToolPanes, toolsShown, useTiling } from '../tiling/tiling-store'
import { agentTitle, setChatTitle } from '../eva/names-store'
import { AgentCrumb, OwnedCrumb } from '../assistants/AgentCrumb'
import { DrillCrumb } from './DrillCrumb'
import { drillStore, useDrillTrail } from './drill-store'
import { SubagentTranscript } from './SubagentTranscript'
import { AgentNotch } from '../assistants/AgentNotch'
import { FailureStrip } from '../assistants/Signin'
import { useLocalRows } from './local-rows'
import { placeRows, useComputerRows } from './computer-rows'
import { agentFile, agentIdOf, agentOf, useAssistants } from '../assistants/assistants-store'
import { fillComposer } from './composer-fill'
import {
  ReactionScope,
  useReactionThread,
  type ReactionScopeValue,
} from './reactions/reactions-store'
import { PinsScope, usePinsFor } from '../pins/pins-scope'
import { PinsButton, PinsRail, useRailFits } from '../pins/PinsRail'
import { PinHoverLayer } from '../pins/PinHoverLayer'
import { FollowBoard, TicketCards, TicketsButton, useAssistantTickets } from '../vault/TicketRail'
import type { OpenAsk } from '@evaos/contract'
import type { ChatMessage } from '@evaos/chat-core/message'
import { untagged } from '@evaos/chat-core/session'
import { bubbleGist, messageGist, replyOf } from '@relay/protocol'
import { setReplyTarget, type ReplyTarget } from './reply/reply-store'
import { jumpToQuote } from './log-jump'

/**
 * Message `m` as the reply target: its question (the open ask's when it carries one) previewed and
 * named. A bubble of a reply in several bubbles quotes its own text; the reply's ask is its
 * question bubble's.
 */
function messageTarget(m: ChatMessage, asks: readonly OpenAsk[]): ReplyTarget {
  const bubble = m.bubble
  const at = m.at === undefined || bubble === undefined ? m.at : m.at - bubble.index
  const ask =
    bubble !== undefined && !bubble.asks
      ? null
      : (asks.find((a) => a.messageId === (bubble?.of ?? m.id)) ??
        (m.role === 'assistant'
          ? asks.find((a) => a.source === 'replies' && a.messageId === undefined && a.at === at)
          : undefined) ??
        null)
  const text = untagged(m.text)
  const gist =
    ask?.question ??
    (bubble === undefined ? messageGist(replyOf(text)?.words ?? text) : bubbleGist(text))
  return {
    kind: 'message',
    id: m.id,
    preview: gist !== '' ? gist : m.images.length > 0 ? 'Image' : 'Message',
    question: gist,
    ask,
  }
}

declare global {
  interface Window {
    __evaosChatStats?: Record<
      string,
      { batches: number; gaps: number; snapshots: number; lastSeq: number }
    >
  }
}

/**
 * What every chat on screen shares, mounted once: the one stream drain (batches from main are
 * applied once per animation frame, to whichever pane they name), the extras listener for every
 * pane, and the saved composer drafts.
 */
export function ChatRuntime() {
  useEffect(() => {
    void loadDrafts()
    const offExtras = on('chat.extras', (e) => chatStore.getState().setExtras(e))
    let e2e = false
    void invoke('app.info', {}).then((r) => {
      if (r.ok) e2e = r.value.e2e
    })
    const drain = createStreamDrain({
      store: chatStore,
      subscribe: (cb) => on('chat.batch', cb),
      requestSnapshot: async (paneId) => {
        const r = await invoke('chat.snapshot', { paneId })
        return r.ok ? r.value : null
      },
      onStats: (paneId, s) => {
        if (!e2e) return
        window.__evaosChatStats = { ...window.__evaosChatStats, [paneId]: s }
      },
    })
    return () => {
      offExtras()
      drain.dispose()
    }
  }, [])
  return null
}

/** Each app tab's chat pane while mounted; a drop waits a tick so a remount keeps the pane. */
const tabPanes = new Map<number, { id: string; drop?: number }>()

/**
 * App tab `tab`'s chat (a chat, or an assistant's thread) while it is on screen, under its own
 * chat pane id, forgotten when the tab goes behind another or closes. A remount in the same tick
 * (its workspace's panes rebuilt around it) keeps the pane and all it holds. Main runs one omp per
 * session file, so a second pane on a chat this app runs reads it live and sends through its
 * owner once Isaac says so; one Relay runs (an assistant's) streams and replies in every pane
 * alike. `lead` puts the sidebar and panel toggles in its header.
 */
export function TabChat({ tab, place, lead }: { tab: number; place: Place; lead: boolean }) {
  const [paneId, setPaneId] = useState<string | null>(null)
  useEffect(() => {
    let held = tabPanes.get(tab)
    if (held?.drop !== undefined) {
      window.clearTimeout(held.drop)
      held.drop = undefined
    }
    if (!held) {
      held = { id: newChatPaneId() }
      tabPanes.set(tab, held)
    }
    const mine = held
    setPaneId(mine.id)
    setTabChatPane(tab, mine.id)
    return () => {
      mine.drop = window.setTimeout(() => {
        if (tabPanes.get(tab) === mine) tabPanes.delete(tab)
        setTabChatPane(tab, null)
        dropChatPane(mine.id)
      }, 0)
    }
  }, [tab])
  return paneId === null ? null : <ChatView paneId={paneId} place={place} tab={tab} lead={lead} />
}

/**
 * A chat pane's chat (a chat, or an assistant's thread) in pane `paneId`. `floatBar`: it fills a
 * floating assistant's window (float/FloatApp.tsx), whose controls end its header in place of the
 * Artifacts and context buttons (their panes live in the main window).
 */
export function ChatView({
  paneId,
  place,
  tab,
  lead,
  floatBar,
}: {
  paneId: string
  place: Place
  tab: number
  lead: boolean
  floatBar?: ReactNode
}) {
  const pane = useChatStore((s) => s.panes[paneId])
  const starter = useProfile() === 'starter'
  const composer = useRef<ComposerHandle>(null)
  // A widget reply can go wherever the composer can send: a pane with a session. A stopped one
  // resumes on send (session-manager starts omp) and one running outside this app gets it through
  // Relay, exactly like a typed prompt.
  const canReply = pane !== undefined
  const widgetActions = useMemo<WidgetActionsValue>(
    () => ({ reply: (text) => composer.current?.sendReply(text), canReply }),
    [canReply],
  )
  // Rows this app added to an assistant's thread (the avatar editor), after the session's
  // messages, and `@computer` runs, each in the timeline where Isaac sent it.
  const localRows = useLocalRows(paneId)
  const computerRows = useComputerRows(paneId, pane?.file || null)
  const shownMessages = useMemo(
    () =>
      (localRows.length === 0 && computerRows.length === 0) || !pane
        ? pane?.messages
        : [...placeRows(pane.messages, computerRows), ...localRows],
    [pane, localRows, computerRows],
  )
  const [evaRoot, setEvaRoot] = useState<string | null>(null)
  const sidebarState = useLayout((s) => s.state)
  const panelOpen = useTiling(toolsShown)
  // Agents' pages in the workspace on screen get their work cards in the chat in front.
  const inFront = useFrontChatPane() === paneId
  const sidebarLabel =
    sidebarState === 'open'
      ? 'Hide sidebar'
      : sidebarState === 'hidden'
        ? 'Show sidebar'
        : FOLDED_LABEL
  // An agent's page shows its thread here once omp wrote the file (native Page::Agent).
  const thread = useAssistants((s) => agentFile(s, place))
  const agent = agentIdOf(place)
  // An assistant thread shows the agent "typing" while Relay hears it working.
  const typing = useAssistants((s) => {
    const a = agent === null ? null : agentOf(s, agent)
    return a?.status === 'working' ? a.title : null
  })
  // Tapbacks: the thread this chat's bubbles react in, as Relay keeps it for every device; Reply
  // makes a bubble the composer's reply target.
  const reactionThread = useReactionThread(pane?.file ?? '', agent)
  // The assistant thread's open asks (the host's questions Isaac has not answered), for the log
  // and the card stack on the composer.
  const askAgent = askAgentOf(reactionThread)
  useWatchedAsks(askAgent)
  const asks = useOpenAsks(askAgent)
  const asksNow = useRef(asks)
  asksNow.current = asks
  const reactionScope = useMemo<ReactionScopeValue>(
    () => ({
      thread: reactionThread,
      reply: (text) => fillComposer(paneId, text),
      replyTo: (m) => setReplyTarget(paneId, messageTarget(m, asksNow.current)),
      openQuote: (quote, from) => void jumpToQuote(paneId, quote, from),
    }),
    [reactionThread, paneId],
  )
  const placeChat = place.page === 'chat' ? place.chat : thread
  // A chat an assistant started names that assistant in its header and leads back to its thread.
  const shownId = place.page === 'chat' && pane?.file ? sessionId(pane.file) : null
  const ownerAgent = useListStore((s) =>
    shownId === null ? null : (s.list?.rows.find((r) => r.id === shownId)?.owner?.agent ?? null),
  )
  useEffect(() => {
    if (shownId !== null && !listStore.getState().list) void listStore.getState().load()
  }, [shownId])
  const draftKey = draftKeyFor(pane, placeChat, browserScope(placeOf('chat'), tab))

  // An Open session click swaps this pane to a session transcript; the trail is the way back, and
  // it ends when the pane moves to another chat.
  const trail = useDrillTrail(paneId)
  const current = trail[trail.length - 1]
  const paneFile = pane?.file ?? ''
  const harness = useFileHarness(paneFile)
  useEffect(() => {
    drillStore.popTo(paneId, 0)
  }, [paneId, paneFile, placeChat])
  // A reply target belongs to the chat it was picked in: it ends when the pane shows another.
  useEffect(() => () => setReplyTarget(paneId, null), [paneId, paneFile])

  // A tab whose place is a session path shows that session; a draft tab shows a new chat.
  useEffect(() => {
    if (placeChat === 'draft') void openDraftPane(paneId)
    else if (placeChat) void openChatFile(placeChat, paneId)
  }, [placeChat, paneId])

  // A new chat that omp gave a session file: the tab follows it in place, so Back never returns
  // to a dead draft and the pane does not reopen. The draft's browser tabs carry over.
  const boundTo = pane?.boundTo ?? null
  useEffect(() => {
    if (!boundTo || placeChat !== 'draft') return
    const chat = placeOf('chat', { chat: boundTo })
    renameBrowserScope(browserScope(placeOf('chat'), tab), browserScope(chat, tab))
    replaceTabPlace(chat, tab)
  }, [boundTo, placeChat, tab])

  // What this chat runs, from the host's activity list: its worker sessions, helpers and theirs,
  // and canvas rooms are one sideways chip row under the header (lingering a while once they end).
  // The chat's own running subagents join it too: their helper run when the host lists it under
  // another thread, else a chip of their own. The stack on the composer holds only what waits on
  // Isaac: the session's question and the thread's open asks.
  const activityItems = useActivityItems()
  const minute = useMinute()
  const cleared = useDismissedIds()
  const ownThread =
    agent !== null ? `assistant:${agent}` : pane?.file ? `session:${sessionId(pane.file)}` : null
  const subagents = pane?.extras.subagents ?? NO_EXTRAS.subagents
  const [workers, unlisted] = useMemo(() => {
    const runs = chipRuns(activityItems, ownThread, minute, cleared)
    const own: Subagent[] = []
    for (const s of subagents) {
      if (subagentState(s, minute) !== 'running') continue
      const id = helperActivityId(subagentTranscriptFile(paneFile, s.file))
      if (runs.some((i) => i.id === id)) continue
      const item = activityItems.find((i) => i.id === id)
      if (item === undefined) own.push(s)
      else runs.push(item)
    }
    return [runs, own] as const
  }, [activityItems, ownThread, minute, cleared, subagents, paneFile])

  const dialog = pane?.dialog ?? null
  const cards = useMemo(() => stackCards({ dialog, asks }), [dialog, asks])
  const answerOpenAsk = (ask: OpenAsk, reply: string): void => {
    if (askAgent === null) return
    void answerAsk(askAgent, ask, reply, (text) => composer.current?.sendReply(text))
  }
  // A plain click swaps this pane to the transcript; Cmd+click splits it beside the pane.
  const openItem = (item: ActivityItem, split: boolean): void => {
    void openActivity(item, 'here', split ? undefined : (e) => drillStore.push(paneId, e))
  }
  const openSubagent = (s: Subagent, split: boolean): void => {
    const file = subagentTranscriptFile(paneFile, s.file)
    if (split) openSubagentTab({ session: paneFile, file, name: s.name })
    else drillStore.push(paneId, { file, title: s.name })
  }
  // A tab on this chat names it as the header does, and follows a rename or omp's auto title.
  const shownFile = pane?.file ?? ''
  const shownTitle = pane?.title ?? ''
  useEffect(() => {
    if (shownFile !== '' && shownTitle !== '') setChatTitle(shownFile, shownTitle)
  }, [shownFile, shownTitle])

  const draft = placeChat === 'draft' || (pane !== undefined && pane.file === '')
  useEffect(() => {
    if (!draft || evaRoot !== null) return
    void invoke('app.info', {}).then((r) => {
      if (r.ok) setEvaRoot(r.value.evaRoot)
    })
  }, [draft, evaRoot])

  // Pins: the thread's pinned things beside the log (a rail when the gutter fits it, else a header
  // button with a popover).
  const sectionRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const railOk = useRailFits(sectionRef)
  const tickets = useAssistantTickets(agent)
  const pins = usePinsFor(paneId, pane?.file ?? '', agent, true)

  // An error is a banner, not a lock: the next send retries (and restarts omp if it exited).
  return (
    <section className="eva-chat" data-testid="chat-pane" data-chat-pane={paneId} ref={sectionRef}>
      <div className="eva-chat-header" data-testid="chat-header">
        {lead ? (
          <Tooltip label={sidebarLabel} position="bottom">
            <ActionIcon
              variant="subtle"
              size="var(--eva-kit-control-sm)"
              data-testid="sidebar-toggle"
              aria-label={sidebarLabel}
              aria-pressed={sidebarState === 'open'}
              onClick={() => toggleSidebar()}
            >
              <IconLayoutSidebar size="calc(var(--eva-font-size) * .875)" stroke={1.5} />
            </ActionIcon>
          </Tooltip>
        ) : null}
        {pane ? (
          <>
            {/* An assistant's notch already says it's working, so its thread shows no dot. */}
            {pane.running && agent === null ? (
              <span className="eva-streaming-dot" role="img" aria-label="Eva is replying" />
            ) : null}
            {/* An agent's thread names its way back: "< Assistants / Astra"; a chat it started,
                "< Astra / ENG-6545 auto-work". */}
            <h2 className="eva-heading eva-chat-title">
              {current !== undefined ? (
                <DrillCrumb
                  paneId={paneId}
                  root={agent !== null ? (agentTitle(agent) ?? agent) : pane.title}
                  trail={trail}
                />
              ) : agent !== null ? (
                <AgentCrumb id={agent} />
              ) : ownerAgent !== null ? (
                <OwnedCrumb agent={ownerAgent} title={pane.title} />
              ) : (
                pane.title
              )}
            </h2>
            {agent !== null ? <AgentNotch id={agent} edit={{ paneId }} /> : null}
            {harness !== null ? (
              <span className="eva-chat-saved" data-testid="chat-harness">
                {harness}
              </span>
            ) : null}
            {pane.file && !pane.extras.running && !pane.owner && !pane.away ? (
              <span className="eva-chat-saved">Saved session</span>
            ) : null}
            {pane.away?.job ? (
              <span className="eva-chat-saved" data-testid="chat-job">
                Running as a job
              </span>
            ) : null}
            {pane.owner && pane.owner !== paneId && !pane.extras.running ? (
              <span className="eva-label eva-dim eva-chat-owner" data-testid="chat-owner">
                Owned by another pane
              </span>
            ) : null}
            {pane.reconnecting ? (
              <span className="eva-label eva-dim eva-chat-reconnecting">
                Reconnecting to the stream.
              </span>
            ) : null}
          </>
        ) : (
          <h2 className="eva-heading eva-chat-title">
            {agent !== null ? <AgentCrumb id={agent} /> : 'New chat'}
          </h2>
        )}
        {!railOk ? <PinsButton scope={pins} /> : null}
        {agent !== null ? <FollowBoard /> : null}
        {!railOk && tickets.length > 0 ? <TicketsButton cards={tickets} /> : null}
        {agent !== null ? <CallButton agent={agent} /> : null}
        {floatBar ?? (agent !== null ? <ArtifactsButton agent={agent} /> : <ContextButton />)}
        {lead ? (
          <Tooltip label={panelOpen ? 'Hide tool panes' : 'Show tool panes'} position="bottom">
            <ActionIcon
              variant="subtle"
              className="eva-header-btn eva-chat-panel-toggle"
              data-testid="panel-toggle"
              aria-label={panelOpen ? 'Hide tool panes' : 'Show tool panes'}
              aria-pressed={panelOpen}
              onClick={() => toggleToolPanes()}
            >
              <IconLayoutSidebarRight size={16} stroke={1.5} />
            </ActionIcon>
          </Tooltip>
        ) : null}
      </div>
      {/* The notch hangs below the header: the banner, log or empty state start below it. */}
      {pane && agent !== null ? <div className="eva-chat-notch-room" aria-hidden /> : null}
      {/* What the chat runs: one sideways row of chips under the header, as on the phone. */}
      {current === undefined ? (
        <WorkerChips
          workers={workers}
          subagents={unlisted}
          onOpen={openItem}
          onOpenSubagent={openSubagent}
          onClearDone={() => {
            for (const item of workers) if (!isActive(item)) dismissCard(chipCardId(item.id))
          }}
        />
      ) : null}
      {pane?.error ? (
        <div className="eva-error-banner" role="alert" data-testid="chat-error">
          {pane.error}
        </div>
      ) : null}
      {current !== undefined ? (
        <div className="eva-chat-body" data-testid="drill-body">
          <SubagentTranscript key={current.file} file={current.file} version={null} poll />
        </div>
      ) : pane && shownMessages && !(pane.file === '' && shownMessages.length === 0) ? (
        // The log and the pin rail side by side: the rail is fixed in the right gutter, outside the scroll.
        <div className="eva-chat-body" ref={bodyRef}>
          <PinsScope.Provider value={pins}>
            <WidgetActions.Provider value={widgetActions}>
              <ReactionScope.Provider value={reactionScope}>
                <ChatLog
                  paneId={paneId}
                  messages={shownMessages}
                  // A draft keeps its log key when omp names the file, so binding never jumps the scroll.
                  file={pane.boundTo ? '' : pane.file}
                  scrollFile={pane.file}
                  shown
                  typing={typing}
                  busy={pane.running}
                />
              </ReactionScope.Provider>
            </WidgetActions.Provider>
            {railOk ? (
              <PinsRail
                scope={pins}
                tickets={tickets.length > 0 ? <TicketCards cards={tickets} /> : null}
              />
            ) : null}
            <PinHoverLayer bodyRef={bodyRef} />
          </PinsScope.Provider>
        </div>
      ) : draft ? (
        <div className="eva-chat-empty">
          <div className="eva-chat-intro">
            <h2>{starter ? 'What should we work on?' : 'What should Eva work on?'}</h2>
            {evaRoot ? (
              <div className="eva-dim">Each chat is an omp session in {evaRoot}.</div>
            ) : null}
          </div>
        </div>
      ) : (
        // A thread while it opens: nothing to say yet.
        <div className="eva-chat-empty" />
      )}
      {inFront ? <AgentWorkCards /> : null}
      {agent !== null ? <MeetingCards agent={agent} /> : null}
      {pane ? <JobsStrip running={pane.extras.running} jobs={pane.extras.jobs} /> : null}
      {current === undefined ? (
        <CardStack
          key={paneFile}
          paneId={paneId}
          cards={cards}
          onAnswerAsk={answerOpenAsk}
          onDismissAsk={(ask) => {
            if (askAgent !== null) void resolveAsk(askAgent, ask, 'dismissed')
          }}
        />
      ) : null}
      <StatusStrip paneId={paneId} />
      {/* An assistant's failed turn (or broken sign-in) ends its thread, over the composer. */}
      {agent !== null && current === undefined ? <FailureStrip agent={agent} /> : null}
      {/* A live call with this assistant: a slim bar over the composer, the thread stays in view. */}
      {agent !== null && current === undefined ? <CallBar agent={agent} paneId={paneId} /> : null}
      {current === undefined ? (
        <Composer
          ref={composer}
          paneId={paneId}
          disabled={!pane}
          draftKey={draftKey}
          agent={agent}
        />
      ) : null}
    </section>
  )
}
