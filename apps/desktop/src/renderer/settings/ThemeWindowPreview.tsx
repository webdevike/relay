import './window-preview.css'
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { ActionIcon, Group, Title, Tooltip } from '@mantine/core'
import {
  IconArrowUp,
  IconArrowsMaximize,
  IconBrandGithub,
  IconCheck,
  IconFolder,
  IconLayoutDashboard,
  IconLoader2,
  IconMessageCircle,
  IconPaperclip,
  IconRobot,
  IconSettings,
  IconTool,
} from '@tabler/icons-react'
import relayIcon from '../assets/brand/relay-icon.png'
import { EvaModal } from '../overlay'
import { lookAttributes, lookStyle } from '../theme/look'
import { LookBackdrop } from '../theme/LookBackdrop'
import { useLook } from '../theme/theme-config'

/**
 * A miniature of the whole Relay window drawn with the theme being edited: the real shell's class
 * names (sidebar, panes, chat rows, chips, composer, tool panes, footer) under the same look
 * tokens and attributes the window gets, laid out at a 1280 x 800 window and zoomed to fit. It
 * follows every control live; Expand shows it full screen.
 */

const WINDOW_W = 1280
const WINDOW_H = 800

function MiniWindow({ zoom }: { zoom: number }) {
  const { look, scheme, colors, accent } = useLook()
  const style = {
    ...lookStyle(look, scheme, colors),
    zoom,
    '--eva-sidebar-w': '232px',
    '--eva-sidebar-inner-w': '224px',
    '--eva-main-left': '0px',
  } as CSSProperties
  return (
    <div
      className="eva-shell relay-mini"
      style={style}
      {...lookAttributes(look)}
      data-sidebar-state="open"
      data-testid="theme-window-preview"
      inert
      aria-hidden
    >
      {look.background.kind === 'none' ? null : (
        <LookBackdrop look={look} colors={colors} accent={accent} />
      )}
      <div className="eva-shell-body">
        <div className="eva-sidebar">
          <div className="eva-sidebar-inner">
            <div className="eva-sb-page">
              <div className="eva-sb-header">
                <div className="eva-sb-brand">
                  <img className="eva-sb-logo" src={relayIcon} alt="" draggable={false} />
                  <span className="eva-sb-brand-name">Relay</span>
                </div>
              </div>
              <div className="eva-sb-scroll relay-mini-nav">
                <div className="eva-list-glabel">Main</div>
                <div className="eva-sb-row" data-active="true">
                  <IconRobot size={16} stroke={1.75} />
                  Assistants
                </div>
                <div className="eva-sb-row">
                  <IconMessageCircle size={16} stroke={1.75} />
                  Chat
                </div>
                <div className="eva-sb-row">
                  <IconBrandGithub size={16} stroke={1.75} />
                  Reviews
                </div>
                <div className="eva-list-glabel">Dashboards</div>
                <div className="eva-sb-row">
                  <IconLayoutDashboard size={16} stroke={1.75} />
                  Overview
                </div>
                <div className="eva-sb-row">
                  <IconFolder size={16} stroke={1.75} />
                  My eCard PRs
                </div>
                <div className="relay-mini-grow" />
                <div className="eva-sb-row">
                  <IconSettings size={16} stroke={1.75} />
                  Settings
                </div>
              </div>
            </div>
          </div>
        </div>
        <div className="eva-tiling dockview-theme-relay relay-mini-panes">
          <div className="dv-groupview relay-mini-main" data-pane-kind="app">
            <div className="dv-tabs-and-actions-container relay-mini-tabs">
              <span className="relay-mini-tab">Nova</span>
              <span className="relay-mini-tab" data-dim>
                Checkout pricing pass
              </span>
            </div>
            <div className="dv-content-container">
              <div className="eva-app-panel" data-app-kind="chat">
                <section className="eva-chat">
                  <div className="eva-chat-header">
                    <h2 className="eva-chat-title">Nova</h2>
                  </div>
                  <div className="eva-chips">
                    <span className="eva-chip">
                      <IconLoader2 size={12} stroke={2} />
                      Astra · building products
                    </span>
                    <span className="eva-chip">
                      <IconLoader2 size={12} stroke={2} />
                      Sol · waiting on diff
                    </span>
                    <span className="eva-chip" data-state="done">
                      <IconCheck size={12} stroke={2} />
                      Scout · mapped billing
                    </span>
                  </div>
                  <div className="eva-log relay-mini-log">
                    <div className="eva-row">
                      <div className="eva-row-inner eva-turn-user">
                        <div className="eva-bubble">
                          Can you get the new pricing tiers into Stripe and wire checkout? Keep the
                          free plan.
                        </div>
                      </div>
                    </div>
                    <div className="eva-row">
                      <div className="eva-row-inner eva-md">
                        <p>
                          On it. I split this into two slices: Astra builds the Stripe products, Sol
                          reviews the checkout diff once it lands. The free plan stays at $0 with
                          the same limits.
                        </p>
                      </div>
                    </div>
                    <div className="eva-row">
                      <div className="eva-row-inner relay-mini-tools">
                        <div className="eva-tool-group">
                          <div className="eva-tool-head">
                            <IconTool size={13} stroke={1.75} className="eva-tool-icon" />
                            <span className="eva-tool-summary">
                              Used 3 tools · read, edit, bash
                            </span>
                          </div>
                        </div>
                        <div className="eva-tool-group">
                          <div className="eva-tool-head">
                            <IconTool size={13} stroke={1.75} className="eva-tool-icon" />
                            <span className="eva-tool-name">edit</span>
                            <span className="eva-tool-detail">src/billing/plans.ts</span>
                          </div>
                        </div>
                      </div>
                    </div>
                    <div className="eva-row">
                      <div className="eva-row-inner eva-md">
                        <p>
                          Prices are drafted as <code>Starter $12</code>, <code>Team $29</code> and{' '}
                          <code>Scale $79</code> per seat. Should annual billing get a discount?
                        </p>
                      </div>
                    </div>
                  </div>
                  <div className="eva-composer">
                    <div className="eva-composer-frame">
                      <div className="eva-composer-field">
                        <div className="eva-composer-input relay-mini-placeholder">
                          Message Nova
                        </div>
                      </div>
                      <div className="eva-composer-toolbar">
                        <div className="eva-composer-tools">
                          <IconPaperclip size={16} stroke={1.75} className="eva-composer-attach" />
                        </div>
                        <div className="eva-composer-actions">
                          <span className="relay-mini-model">Opus 5.5 · high</span>
                          <span className="eva-composer-round relay-mini-send">
                            <IconArrowUp size={14} stroke={2} />
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            </div>
          </div>
          <div className="relay-mini-side">
            <div className="dv-groupview" data-pane-kind="tool">
              <div className="dv-tabs-and-actions-container relay-mini-pane-head">Computer</div>
              <div className="dv-content-container relay-mini-card">
                <div className="relay-mini-line">
                  <span>Remote Mac mini</span>
                  <span className="relay-mini-pill">Connected</span>
                </div>
                <div className="eva-dim">relay-monorepo · main</div>
              </div>
            </div>
            <div className="dv-groupview" data-pane-kind="tool">
              <div className="dv-tabs-and-actions-container relay-mini-pane-head">Agent team</div>
              <div className="dv-content-container relay-mini-card">
                <div className="eva-list-glabel">Team</div>
                {[
                  ['Astra', 'Building'],
                  ['Sol', 'Queued review'],
                  ['Scout', 'Done'],
                  ['Haiku', 'Idle'],
                ].map(([name, state]) => (
                  <div className="relay-mini-line" key={name}>
                    <span>{name}</span>
                    <span className="eva-dim">{state}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="eva-footer">
        <span className="eva-build-stamp">Preview of the theme being edited</span>
      </div>
    </div>
  )
}

/** The miniature at the width it has (`fill`: and the height), never above the real size. */
function MiniFrame({ fill = false }: { fill?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState(0.5)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const fit = (): void => {
      const byWidth = el.clientWidth / WINDOW_W
      setZoom(Math.min(1, fill ? Math.min(byWidth, el.clientHeight / WINDOW_H) : byWidth))
    }
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [fill])
  return (
    <div ref={ref} className="relay-mini-frame" data-fill={fill || undefined}>
      <MiniWindow zoom={zoom} />
    </div>
  )
}

export function ThemeWindowPreview() {
  const [expanded, setExpanded] = useState(false)
  return (
    <section className="relay-mini-section">
      <Group justify="space-between" wrap="nowrap">
        <Title order={2}>Window</Title>
        <Tooltip label="Expand preview">
          <ActionIcon
            variant="subtle"
            aria-label="Expand preview"
            data-testid="theme-window-expand"
            onClick={() => setExpanded(true)}
          >
            <IconArrowsMaximize size={16} />
          </ActionIcon>
        </Tooltip>
      </Group>
      <MiniFrame />
      <EvaModal
        opened={expanded}
        onClose={() => setExpanded(false)}
        title="Window preview"
        fullScreen
        testid="theme-window-modal"
      >
        <MiniFrame fill />
      </EvaModal>
    </section>
  )
}
