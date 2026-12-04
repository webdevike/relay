import { useState } from 'react'
import {
  ActionIcon,
  Indicator,
  Popover,
  SegmentedControl,
  Stack,
  Text,
  Tooltip,
} from '@mantine/core'
import { IconAdjustmentsHorizontal } from '@tabler/icons-react'
import { MODES, activeModes, modeValue, withMode, type Modes } from '@evaos/chat-core/modes'
import { useOccludeBrowser } from '../../overlay/overlay-store'
import { DISMISS_PRIORITY, useDismissable } from '../../hotkeys/dismiss'

/**
 * The composer's Modes button: a popover with one row per mode (`MODES`), each a segmented
 * choice. A dot on the button says some mode is away from its default.
 */
export function ModesButton({
  modes,
  onChange,
}: {
  modes: Modes
  onChange: (modes: Modes) => void
}) {
  const [opened, setOpened] = useState(false)
  // The browser view is a native layer above the page; it hides while the popover is open.
  useOccludeBrowser(opened)
  useDismissable(DISMISS_PRIORITY.overlay, () => setOpened(false), opened)
  const active = activeModes(modes).length > 0
  return (
    <Popover
      opened={opened}
      onChange={setOpened}
      position="top-start"
      withinPortal
      zIndex={300}
      shadow="md"
    >
      <Popover.Target>
        <Tooltip label="Modes" openDelay={400} disabled={opened}>
          <Indicator size={6} offset={5} disabled={!active} withBorder={false}>
            <ActionIcon
              className="eva-composer-attach"
              size="var(--eva-kit-control-sm)"
              variant="subtle"
              aria-label={active ? 'Modes (changed)' : 'Modes'}
              aria-expanded={opened}
              data-testid="composer-modes"
              onClick={() => setOpened((o) => !o)}
            >
              <IconAdjustmentsHorizontal size="calc(var(--eva-font-size) * .875)" />
            </ActionIcon>
          </Indicator>
        </Tooltip>
      </Popover.Target>
      <Popover.Dropdown p="sm" w={240}>
        <Stack gap="sm">
          {MODES.map((mode) => (
            <Stack key={mode.id} gap={6}>
              <Text size="sm" fw={500}>
                {mode.label}
              </Text>
              <SegmentedControl
                size="xs"
                fullWidth
                aria-label={mode.label}
                data-testid={`composer-mode-${mode.id}`}
                value={modeValue(modes, mode.id)}
                onChange={(value) => onChange(withMode(modes, mode.id, value))}
                data={mode.options.map((o) => ({ value: o.value, label: o.label }))}
              />
            </Stack>
          ))}
        </Stack>
      </Popover.Dropdown>
    </Popover>
  )
}
