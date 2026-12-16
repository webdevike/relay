import { useEffect, useState } from 'react'
import { invoke } from '../ipc'
import { ActionIcon } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import { IconChartBar, IconPointer, IconSettings } from '@tabler/icons-react'
import { parseAppLink } from '@evaos/chat-core/widget'
import { placeOf, type Place } from '@evaos/shell-core'
import { appLinkPlace } from '../navigation/open-link'
import type { ClickMods } from '../navigation/open-target'
import { UpdateButton } from '../update/UpdateButton'
import { CallFooterButton } from '../live-call/CallBar'

/** Settings > Usage (`relay://open/settings/usage`). */
const USAGE_PLACE: Place =
  appLinkPlace(parseAppLink('relay://open/settings/usage')!) ?? placeOf('settings')

interface Props {
  settingsActive: boolean
  /** Opens a page from the sidebar (same click rules as the rows above). */
  onOpen: (page: Place['page'], e: ClickMods) => void
  onOpenPlace: (place: Place, e: ClickMods) => void
  onSettingsMenu: (x: number, y: number) => void
}

/** One row of small icon buttons under the list: Settings and Usage on the left, update on the right. */
export function SidebarFooter({ settingsActive, onOpen, onOpenPlace, onSettingsMenu }: Props) {
  return (
    <div className="eva-sb-icons" data-testid="sidebar-icons">
      <Tooltip label="Settings" position="top" openDelay={400} withinPortal>
        <ActionIcon
          variant="subtle"
          color="gray"
          className="eva-sb-icon"
          data-testid="nav-setting"
          data-active={settingsActive ? 'true' : undefined}
          aria-label="Settings"
          onClick={(e) => onOpen('settings', e)}
          onContextMenu={(e) => {
            e.preventDefault()
            onSettingsMenu(e.clientX, e.clientY)
          }}
        >
          <IconSettings size={16} stroke={1.5} />
        </ActionIcon>
      </Tooltip>
      <Tooltip label="Usage" position="top" openDelay={400} withinPortal>
        <ActionIcon
          variant="subtle"
          color="gray"
          className="eva-sb-icon"
          data-testid="nav-usage"
          aria-label="Usage"
          onClick={(e) => onOpenPlace(USAGE_PLACE, e)}
        >
          <IconChartBar size={16} stroke={1.5} />
        </ActionIcon>
      </Tooltip>
      <FastCuButton />
      <CallFooterButton onOpenPlace={onOpenPlace} />
      <span className="eva-sb-icons-gap" />
      <UpdateButton />
    </div>
  )
}

function FastCuButton() {
  const [session, setSession] = useState({ available: false, active: false })
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let mounted = true
    const refresh = () => {
      void invoke('app.fastCu', { toggle: false }).then((result) => {
        if (mounted && result.ok) setSession(result.value)
      })
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      mounted = false
      window.removeEventListener('focus', refresh)
    }
  }, [])
  if (!session.available) return null
  const label = session.active ? 'Turn off Fast CU' : 'Start Fast CU'
  return (
    <Tooltip label={failed ? 'Fast CU unavailable. Try again.' : label} position="top" withinPortal>
      <ActionIcon
        variant="subtle"
        color={failed ? 'red' : session.active ? 'teal' : 'gray'}
        className="eva-sb-icon"
        aria-label={label}
        aria-pressed={session.active}
        loading={busy}
        onClick={async () => {
          setBusy(true)
          try {
            const result = await invoke('app.fastCu', { toggle: true })
            setFailed(!result.ok)
            if (result.ok) setSession(result.value)
          } catch {
            setFailed(true)
          } finally {
            setBusy(false)
          }
        }}
      >
        <IconPointer size={16} stroke={1.5} />
      </ActionIcon>
    </Tooltip>
  )
}
