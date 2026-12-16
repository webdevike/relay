import { ActionIcon, Kbd } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import {
  IconBell,
  IconChevronLeft,
  IconEdit,
  IconChartBar,
  IconHistory,
  IconFiles,
  IconInfoCircle,
  IconLink,
  IconMessage,
  IconMessageChatbot,
  IconMicrophone,
  IconPalette,
  IconPlugConnected,
  IconPlus,
  IconScreenShare,
  IconTool,
} from '@tabler/icons-react'
import { useState, type MouseEvent } from 'react'
import { SETTINGS_SECTIONS, placeOf, type SettingsSection } from '@evaos/shell-core'
import { CanvasList } from '../canvas/CanvasList'
import { newBoard } from '../canvas/canvas-store'
import { openFromNav } from '../navigation/open-in-app'
import { navTargetOf } from '../navigation/open-target'
import { RoomsList } from '../rooms/RoomsList'
import { activePlace, newChatTab, useTabs } from '../tabs/tabs-store'
import { ScrollArea } from '../ui/ScrollArea'
import { MeetingsList } from '../meetings/MeetingsList'
import { ReviewsList } from '../reviews/ReviewsList'
import { ChatList } from '../chat/list/ChatList'
import { SearchBox } from './SearchBox'
import { useStarterProfile } from '../setup/SetupSection'
import { backToRoot, type NavLevel } from './nav-level'

const SECTION_ICON = {
  Theme: IconPalette,
  Assistants: IconMessageChatbot,
  Chat: IconMessage,
  Files: IconFiles,
  Links: IconLink,
  Notifications: IconBell,
  Meetings: IconScreenShare,
  Dictation: IconMicrophone,
  Connections: IconPlugConnected,
  Usage: IconChartBar,
  Setup: IconTool,
  About: IconInfoCircle,
  Changelog: IconHistory,
} as const

const COPY = {
  chats: { title: 'Chats', search: 'Search chats' },
  canvas: { title: 'Canvas', search: 'Search boards' },
  meetings: { title: 'Meetings', search: 'Search meetings' },
} as const

export function SubPage({ level }: { level: Exclude<NavLevel, 'root'> }) {
  const here = useTabs(activePlace)
  const [query, setQuery] = useState('')
  // The Setup section is for the starter profile; Eva's settings list is unchanged.
  const starter = useStarterProfile()
  // The chats page pins its Settled fold here, below the scrolling list.
  const [footer, setFooter] = useState<HTMLDivElement | null>(null)
  const copy = level === 'settings' || level === 'rooms' || level === 'reviews' ? null : COPY[level]
  const title = copy
    ? copy.title
    : level === 'rooms'
      ? 'Rooms'
      : level === 'reviews'
        ? 'Reviews'
        : 'Settings'

  const pick = (section: SettingsSection, e: MouseEvent): void => {
    openFromNav(placeOf('settings', { settingsSection: section }), e)
  }

  return (
    <div
      className="eva-sb-page"
      data-testid={`sidebar-sub-${level}`}
      data-level={level}
      role="region"
      aria-label={title}
    >
      <div className="eva-sb-header">
        <Tooltip
          label={
            <span>
              Back to menu <Kbd size="xs">Esc</Kbd>
            </span>
          }
        >
          <button
            type="button"
            className="eva-sb-row"
            data-testid="sidebar-back"
            onClick={backToRoot}
          >
            <IconChevronLeft size={16} aria-hidden />
            <span className="eva-sb-row-label">Back</span>
          </button>
        </Tooltip>
        <div className="eva-sb-sub-title">
          {level === 'meetings' ? (
            <button
              type="button"
              className="eva-sb-title-btn"
              data-testid="meetings-home"
              onClick={(e) => openFromNav(placeOf('meetings'), e)}
            >
              {title}
            </button>
          ) : (
            <h2 className="eva-sb-title" data-testid="sidebar-sub-title">
              {title}
            </h2>
          )}
          {level === 'chats' ? (
            <ActionIcon
              variant="subtle"
              size="var(--eva-kit-control-sm)"
              aria-label="New chat"
              data-testid="chat-new"
              onClick={newChatTab}
            >
              <IconEdit size="calc(var(--eva-font-size) * .875)" stroke={1.5} />
            </ActionIcon>
          ) : level === 'canvas' ? (
            <ActionIcon
              variant="subtle"
              size="var(--eva-kit-control-sm)"
              aria-label="New board"
              data-testid="canvas-new"
              onClick={(e) => void newBoard(navTargetOf(e))}
            >
              <IconPlus size="calc(var(--eva-font-size) * .875)" stroke={1.5} />
            </ActionIcon>
          ) : level === 'rooms' ? (
            <ActionIcon
              variant="subtle"
              size="var(--eva-kit-control-sm)"
              aria-label="New room"
              data-testid="rooms-new-button"
              onClick={(e) => openFromNav(placeOf('rooms'), e)}
            >
              <IconPlus size="calc(var(--eva-font-size) * .875)" stroke={1.5} />
            </ActionIcon>
          ) : null}
        </div>
        {copy ? (
          <SearchBox
            value={query}
            onChange={setQuery}
            placeholder={copy.search}
            testid="sidebar-sub-search"
            active
          />
        ) : null}
      </div>
      <div className="eva-sb-scroll">
        <ScrollArea>
          {level === 'rooms' ? (
            <RoomsList />
          ) : level === 'meetings' ? (
            <MeetingsList query={query} />
          ) : level === 'reviews' ? (
            <ReviewsList />
          ) : level === 'chats' ? (
            <ChatList query={query} footer={footer} />
          ) : level === 'canvas' ? (
            <CanvasList query={query} />
          ) : (
            SETTINGS_SECTIONS.filter((s) => s !== 'Setup' || starter).map((s) => {
              const Glyph = SECTION_ICON[s]
              const active = here.page === 'settings' && here.settingsSection === s
              return (
                <button
                  key={s}
                  type="button"
                  className="eva-sb-row"
                  data-testid={`settings-item-${s.toLowerCase()}`}
                  data-active={active ? 'true' : undefined}
                  onClick={(e) => pick(s, e)}
                >
                  <Glyph size={16} aria-hidden />
                  <span className="eva-sb-row-label">{s}</span>
                </button>
              )
            })
          )}
        </ScrollArea>
      </div>
      {level === 'chats' ? (
        <div
          className="eva-sb-subfooter eva-cl-root eva-cl"
          ref={setFooter}
          data-testid="sidebar-sub-footer"
        />
      ) : null}
    </div>
  )
}
