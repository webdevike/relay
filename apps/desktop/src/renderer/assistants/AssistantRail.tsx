import { useEffect, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { notifications } from '@mantine/notifications'
import {
  IconAlertTriangle,
  IconArrowRight,
  IconFileText,
  IconLayoutColumns,
  IconMoodSmile,
  IconPictureInPictureOn,
  IconPlus,
  IconSettings,
  IconSquarePlus,
} from '@tabler/icons-react'
import { ASSISTANT_CHORDS, keyLabel, placeOf } from '@evaos/shell-core'
import type { Assistant } from '@evaos/contract'
import { useScopeBadges } from '../agent/scope'
import { invoke } from '../ipc'
import { frontChatPaneOf } from '../chat/front-chat'
import { registerPageChord } from '../hotkeys/router'
import { openFromNav, openPlaceAt } from '../navigation/open-in-app'
import type { OpenTarget } from '../navigation/open-target'
import { EvaMenu } from '../overlay'
import { Tooltip } from '../ui/Tooltip'
import { openSub } from '../sidebar/nav-level'
import { countLabel } from '../sidebar/sidebar-store'
import { activePlace, useTabs } from '../tabs/tabs-store'
import { editAgentAvatar, editAgentInstructions, INSTRUCTION_FILES_HINT } from './AgentEdit'
import { AgentModelSettings } from './AgentModelSettings'
import { AgentVoiceSettings } from './AgentVoiceSettings'
import { agentIdOf, assistantsStore, useAssistants } from './assistants-store'
import { AgentAvatar } from './PortraitMotion'
import { troubleOf, type Trouble } from './agent-signin'
import { newAssistant, useNewAssistant } from './new-assistant'
import { unreadOf, useSeen } from './unread'
import './assistant-rail.css'

/**
 * What a head's status dot says, live: a turn or owned work running (a slow pulse), a question or
 * approval waiting on Isaac (an accent breathe), idle (a muted dot, still), and static warnings for
 * a failed turn, a sign-in fault or Relay not connected. Not started: no dot.
 */
type Light = 'working' | 'needs-you' | 'idle' | 'offline' | Trouble['tone']

const LIGHT_NAME: Record<Light, string> = {
  working: 'Working',
  'needs-you': 'Waiting on you',
  idle: 'Idle',
  offline: 'Disconnected',
  danger: 'Failed',
  warn: 'Sign-in warning',
}

function lightOf(a: Assistant, trouble: Trouble | null, relayUp: boolean): Light | null {
  if (trouble) return trouble.tone
  if (!relayUp) return 'offline'
  if (a.status === 'working') return 'working'
  if (a.status === 'needs-you') return 'needs-you'
  return a.status === 'idle' ? 'idle' : null
}

const agentPlace = (id: string) => placeOf(`agent:${id}`)

interface Menu {
  id: string
  x: number
  y: number
  open: boolean
}

/**
 * The assistant rail: a slim column at the window's left edge, left of the sidebar and always
 * there. One round head per assistant in registry order, with its status dot, its unread count
 * (the replies in its thread Isaac has not seen, `unreadOf`; else the quiet workspace dot) and,
 * for the one in front, a ring.
 * No hover states but a tooltip naming it and its state. A click opens the assistant's
 * thread in place (Cmd and Cmd+Shift as every nav row); Ctrl+1..9 and Cmd+1..9 do too; a right
 * click opens its menu. A quiet + after the last head is New assistant. `preview`: a picture for
 * Settings > Theme's window preview.
 */
export function AssistantRail({ preview = false }: { preview?: boolean } = {}) {
  const agents = useAssistants((s) => s.data?.agents ?? null)
  const relayUp = useAssistants((s) => s.data?.relayUp === true)
  const creating = useNewAssistant((s) => s.creating)
  const here = useTabs(activePlace)
  const badges = useScopeBadges()
  const seen = useSeen()
  const [menu, setMenu] = useState<Menu | null>(null)
  const open = preview ? (agents?.[0]?.id ?? null) : agentIdOf(here)
  // The menu's assistant as the newest list has it (its status or sign-in may have changed).
  const menuAt = menu ? (agents ?? []).findIndex((a) => a.id === menu.id) : -1
  const menuAgent = menuAt >= 0 ? agents![menuAt]! : null
  const menuTrouble = menuAgent ? troubleOf(menuAgent) : null

  useEffect(() => {
    if (preview) return
    const offs = ASSISTANT_CHORDS.map(({ chord, n }) =>
      registerPageChord(chord, () => {
        const a = assistantsStore.getState().data?.agents[n - 1]
        if (!a) return false
        openPlaceAt(agentPlace(a.id), 'here')
        return 'consumed'
      }),
    )
    return () => offs.forEach((off) => off())
  }, [preview])

  // Up and Down walk the heads, Home and End jump to the ends.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    const heads = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.eva-rail-head')]
    const i = heads.indexOf(document.activeElement as HTMLButtonElement)
    const to =
      e.key === 'ArrowDown'
        ? i + 1
        : e.key === 'ArrowUp'
          ? i - 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? heads.length - 1
              : null
    if (to === null || i < 0) return
    e.preventDefault()
    heads[Math.min(Math.max(to, 0), heads.length - 1)]?.focus()
  }

  const go = (a: Assistant, target: OpenTarget): void => openPlaceAt(agentPlace(a.id), target)

  return (
    <nav
      className="eva-rail"
      aria-label="Assistants"
      data-testid={preview ? undefined : 'assistant-rail'}
    >
      <div className="eva-rail-inner">
        <div className="eva-rail-heads" onKeyDown={onKeyDown}>
          {(agents ?? []).map((a, i) => {
            const trouble = troubleOf(a)
            const light = lightOf(a, trouble, relayUp || preview)
            const count = countLabel(unreadOf(a, seen, open))
            const badge = badges[`page:agent:${a.id}`]
            const current = open === a.id
            const name = [
              a.title,
              light ? LIGHT_NAME[light] : null,
              count ? `${count} unread` : null,
              badge ?? null,
              trouble ? `${trouble.title}. ${trouble.text}` : null,
            ]
              .filter((p) => p !== null)
              .join(', ')
            return (
              <Tooltip
                key={a.id}
                label={light ? `${a.title} · ${LIGHT_NAME[light]}` : a.title}
                position="right"
                openDelay={400}
                disabled={preview || menu !== null}
              >
                <button
                  type="button"
                  className="eva-rail-head"
                  data-testid={`rail-agent-${a.id}`}
                  aria-label={name}
                  aria-current={current ? 'page' : undefined}
                  aria-keyshortcuts={i < 9 ? `Control+${i + 1}` : undefined}
                  tabIndex={preview ? -1 : undefined}
                  onClick={(e) => openFromNav(agentPlace(a.id), e)}
                  onAuxClick={(e) => {
                    if (e.button !== 1) return
                    e.preventDefault()
                    go(a, 'background')
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    if (!preview) setMenu({ id: a.id, x: e.clientX, y: e.clientY, open: true })
                  }}
                >
                  <span className="eva-rail-face">
                    <AgentAvatar
                      id={a.id}
                      face={a.avatar}
                      size={40}
                      testId={`rail-portrait-${a.id}`}
                    />
                    {light ? (
                      <span
                        className="eva-rail-status"
                        data-status={light}
                        data-testid={trouble ? `rail-trouble-${a.id}` : `rail-status-${a.id}`}
                        aria-hidden
                      />
                    ) : null}
                    {count ? (
                      <span
                        className="eva-rail-count"
                        data-testid={`rail-count-${a.id}`}
                        aria-hidden
                      >
                        {count}
                      </span>
                    ) : badge ? (
                      <span className="eva-rail-ws" data-testid={`rail-dot-${a.id}`} aria-hidden />
                    ) : null}
                  </span>
                </button>
              </Tooltip>
            )
          })}
          {agents === null ? null : (
            <button
              type="button"
              className="eva-rail-add"
              data-testid={preview ? undefined : 'rail-new-assistant'}
              aria-label={relayUp ? 'New assistant' : 'New assistant, Relay is not connected'}
              aria-busy={creating || undefined}
              disabled={!relayUp || creating}
              tabIndex={preview ? -1 : undefined}
              onClick={() => {
                if (preview) return
                void newAssistant().then((failed) => {
                  if (failed !== null) notifications.show({ message: failed, color: 'red' })
                })
              }}
            >
              <IconPlus size={18} stroke={1.5} aria-hidden />
            </button>
          )}
        </div>
      </div>
      {menu && menuAgent
        ? createPortal(
            <EvaMenu
              opened={menu.open}
              onChange={(o) => setMenu({ ...menu, open: o })}
              position="bottom-start"
              offset={4}
              width={260}
            >
              <EvaMenu.Target>
                <span
                  className="eva-rail-menu-anchor"
                  style={{ left: menu.x, top: menu.y }}
                  aria-hidden
                />
              </EvaMenu.Target>
              <EvaMenu.Dropdown data-testid={`rail-menu-${menuAgent.id}`}>
                <EvaMenu.Label>{menuAgent.title}</EvaMenu.Label>
                {menuTrouble ? (
                  <div className="eva-rail-menu-trouble" data-tone={menuTrouble.tone}>
                    <IconAlertTriangle size={14} stroke={1.75} aria-hidden />
                    <span>
                      <strong>{menuTrouble.title}</strong>
                      <br />
                      {menuTrouble.text}
                    </span>
                  </div>
                ) : null}
                <EvaMenu.Item
                  leftSection={<IconArrowRight size={16} stroke={1.5} />}
                  rightSection={
                    menuAt < 9 ? (
                      <span className="eva-rail-menu-kbd">{keyLabel(`⌃${menuAt + 1}`)}</span>
                    ) : null
                  }
                  onClick={() => go(menuAgent, 'here')}
                  data-testid="rail-menu-open"
                >
                  Open
                </EvaMenu.Item>
                <EvaMenu.Item
                  leftSection={<IconSquarePlus size={16} stroke={1.5} />}
                  onClick={() => go(menuAgent, 'background')}
                  data-testid="rail-menu-background"
                >
                  Open in background
                </EvaMenu.Item>
                <EvaMenu.Item
                  leftSection={<IconLayoutColumns size={16} stroke={1.5} />}
                  onClick={() => go(menuAgent, 'split')}
                  data-testid="rail-menu-split"
                >
                  Open beside
                </EvaMenu.Item>
                <EvaMenu.Item
                  leftSection={<IconPictureInPictureOn size={16} stroke={1.5} />}
                  onClick={() => {
                    // Its thread in a panel of its own over every app (main/float).
                    void invoke('float.open', { agent: menuAgent.id }).then((r) => {
                      if (!r.ok) notifications.show({ message: r.error.message, color: 'red' })
                    })
                  }}
                  data-testid="rail-menu-popout"
                >
                  Pop out
                </EvaMenu.Item>
                <EvaMenu.Divider />
                <AgentModelSettings id={menuAgent.id} />
                <AgentVoiceSettings id={menuAgent.id} />
                <EvaMenu.Divider />
                <EvaMenu.Item
                  leftSection={<IconMoodSmile size={16} stroke={1.5} />}
                  onClick={() => {
                    // The editor drops into the assistant's thread: bring it to the front first.
                    const id = menuAgent.id
                    go(menuAgent, 'here')
                    requestAnimationFrame(() => editAgentAvatar(id, frontChatPaneOf()))
                  }}
                  data-testid="rail-menu-avatar"
                >
                  Edit avatar
                </EvaMenu.Item>
                <EvaMenu.Item
                  leftSection={<IconFileText size={16} stroke={1.5} />}
                  onClick={() => editAgentInstructions(menuAgent.id)}
                  data-testid="rail-menu-instructions"
                >
                  <span className="eva-as-edit-label">Edit instructions</span>
                  <span className="eva-as-edit-hint">{INSTRUCTION_FILES_HINT}</span>
                </EvaMenu.Item>
                <EvaMenu.Divider />
                <EvaMenu.Item
                  leftSection={<IconSettings size={16} stroke={1.5} />}
                  onClick={(e) => {
                    openFromNav(placeOf('settings', { settingsSection: 'Assistants' }), e)
                    openSub('settings')
                  }}
                  data-testid="rail-menu-settings"
                >
                  Assistant settings
                </EvaMenu.Item>
              </EvaMenu.Dropdown>
            </EvaMenu>,
            document.body,
          )
        : null}
    </nav>
  )
}
