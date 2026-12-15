import { useState } from 'react'
import { createPortal } from 'react-dom'
import { IconPlus, IconUsersGroup } from '@tabler/icons-react'
import { placeOf } from '@evaos/shell-core'
import { roomIsLive } from '@evaos/contract'
import { openFromNav } from '../navigation/open-in-app'
import { activePlace, useTabs } from '../tabs/tabs-store'
import { ListRow, ListView } from '../ui/list'
import { RoomMenu, RoomRenameField } from './RoomMenu'
import { roomIdOf, useRooms } from './rooms-store'
import type { Room } from './types'
import './rooms.css'

type Row = { kind: 'room'; r: Room } | { kind: 'new' }

/** What a room row says on its right: Idle before anything ran, Paused, a green dot while live. */
function RoomTag({ room }: { room: Room }) {
  if (room.phase === 'idle')
    return room.messages.length === 0 ? <small className="eva-room-tag">Idle</small> : null
  if (room.phase === 'paused') return <small className="eva-room-tag">Paused</small>
  if (roomIsLive(room.phase)) return <span className="eva-room-live" aria-label="Live" />
  return null
}

/**
 * The sidebar's Rooms page: one row per room (right click for its menu), then New room; the open
 * one is highlighted. Its header carries the same New room as a +.
 */
export function RoomsList() {
  const here = useTabs(activePlace)
  const order = useRooms((s) => s.order)
  const rooms = useRooms((s) => s.rooms)
  const renaming = useRooms((s) => (s.renaming?.where === 'nav' ? s.renaming.id : null))
  // The menu stays mounted after it closes, so the Delete confirm it opened stays up.
  const [menu, setMenu] = useState<{ room: Room; x: number; y: number; open: boolean } | null>(null)
  const openRoom = roomIdOf(here.page)
  const roomRows: Row[] = [
    // A council proposal lives on its card in the assistant's chat until Isaac convenes it.
    ...order.flatMap((id): Row[] =>
      rooms[id] && rooms[id].phase !== 'proposed' ? [{ kind: 'room', r: rooms[id] }] : [],
    ),
    { kind: 'new' },
  ]
  return (
    <>
      <ListView<Row>
        data-testid="rooms-list"
        density="compact"
        groups={[{ id: 'rooms', testid: 'rooms-group', items: roomRows }]}
        rowKey={(row) => (row.kind === 'room' ? `room:${row.r.id}` : 'room-new')}
        renderRow={(row) => {
          if (row.kind === 'new') {
            return (
              <ListRow
                key="room-new"
                data-testid="sidebar-room-new"
                dim
                active={here.page === 'rooms'}
                leading={
                  <span className="eva-room-glyph" aria-hidden>
                    <IconPlus size={12} stroke={1.5} />
                  </span>
                }
                title="New room"
                onActivate={(e) => openFromNav(placeOf('rooms'), e)}
              />
            )
          }
          const r = row.r
          return (
            <ListRow
              key={r.id}
              data-testid={`sidebar-room-${r.id}`}
              active={openRoom === r.id}
              aria-current={openRoom === r.id ? 'page' : undefined}
              leading={
                <span className="eva-room-glyph" aria-hidden>
                  <IconUsersGroup size={12} stroke={1.5} />
                </span>
              }
              title={
                renaming === r.id ? (
                  <RoomRenameField room={r} className="eva-room-rename" />
                ) : (
                  r.title
                )
              }
              trailing={<RoomTag room={r} />}
              tooltip={renaming === r.id ? undefined : r.title}
              onActivate={(e) => {
                if (renaming !== r.id) openFromNav(placeOf(`room:${r.id}`), e)
              }}
              middleClick
              onMenu={(x, y) => setMenu({ room: r, x, y, open: true })}
            />
          )
        }}
      />
      {menu
        ? createPortal(
            <RoomMenu
              room={rooms[menu.room.id] ?? menu.room}
              opened={menu.open}
              position="bottom-start"
              renameIn="nav"
              onChange={(o) => setMenu({ ...menu, open: o })}
              target={
                <span
                  className="eva-cl-menu-anchor"
                  style={{ left: menu.x, top: menu.y }}
                  aria-hidden
                />
              }
            />,
            document.body,
          )
        : null}
    </>
  )
}
