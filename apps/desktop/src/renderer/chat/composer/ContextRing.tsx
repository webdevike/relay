import { memo, useState } from 'react'
import { Stack, Text, UnstyledButton } from '@mantine/core'
import { Tooltip } from '../../ui/Tooltip'
import { EvaPopover } from '../../overlay'
import { contextPercent } from '@evaos/chat-core/launch'

const SIZE = 16
const STROKE = 2
const RADIUS = (SIZE - STROKE) / 2
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

const count = (n: number): string => n.toLocaleString('en-US')
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

export function contextLabel(tokens: number | null, window: number | null): string {
  const r = contextPercent(tokens, window)
  if (r.kind === 'unavailable') return 'Unavailable'
  if (r.kind === 'tokens') return `Context ${count(r.value)} tokens used`
  return `Context ${Math.round(r.value)}% used`
}

/** The numbers behind the ring: what hover and the click popover show. */
export function contextNumbers(tokens: number | null, window: number | null): string {
  const r = contextPercent(tokens, window)
  if (r.kind === 'unavailable') return 'Context usage unavailable'
  if (r.kind === 'tokens') return `${count(r.value)} tokens used`
  return `${count(tokens ?? 0)} of ${count(window ?? 0)} tokens`
}

/** Arc color: accent below 80%, warning from 80%, danger from 95%. Tokens only reading is accent. */
function arcColor(value: number): string {
  if (value >= 95) return 'var(--eva-c-danger-background)'
  if (value >= 80) return 'var(--eva-c-warning-background)'
  return 'var(--eva-c-primary-background)'
}

/**
 * How much of the model's context window the session uses: a small ring and its percent in the
 * row under the composer. Hover shows the token numbers; a click opens them with what is left.
 */
export const ContextRing = memo(function ContextRing({
  tokens,
  window,
}: {
  tokens: number | null
  window: number | null
}) {
  const [opened, setOpened] = useState(false)
  const reading = contextPercent(tokens, window)
  const label = contextLabel(tokens, window)
  const numbers = contextNumbers(tokens, window)
  const fraction = reading.kind === 'percent' ? Math.min(Math.max(reading.value / 100, 0), 1) : 0
  const value =
    reading.kind === 'percent'
      ? `${Math.round(reading.value)}%`
      : reading.kind === 'tokens'
        ? compact.format(reading.value)
        : null
  return (
    <EvaPopover opened={opened} onChange={setOpened} position="top-end" shadow="md">
      <EvaPopover.Target>
        <Tooltip label={numbers} openDelay={300} disabled={opened}>
          <UnstyledButton
            className="eva-context-ring"
            data-testid="composer-context"
            data-kind={reading.kind}
            aria-label={label}
            aria-expanded={opened}
            onClick={() => setOpened((o) => !o)}
          >
            <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true">
              <circle
                cx={SIZE / 2}
                cy={SIZE / 2}
                r={RADIUS}
                fill="none"
                stroke="var(--eva-c-border)"
                strokeWidth={STROKE}
              />
              {reading.kind === 'percent' ? (
                <circle
                  cx={SIZE / 2}
                  cy={SIZE / 2}
                  r={RADIUS}
                  fill="none"
                  stroke={arcColor(reading.value)}
                  strokeWidth={STROKE}
                  strokeLinecap="round"
                  strokeDasharray={`${CIRCUMFERENCE * fraction} ${CIRCUMFERENCE}`}
                  transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
                />
              ) : reading.kind === 'tokens' ? (
                <circle cx={SIZE / 2} cy={SIZE / 2} r={2} fill="var(--eva-c-primary-background)" />
              ) : null}
            </svg>
            {value ? <span className="eva-context-ring-value">{value}</span> : null}
          </UnstyledButton>
        </Tooltip>
      </EvaPopover.Target>
      <EvaPopover.Dropdown p="sm" data-testid="composer-context-details">
        <Stack gap={2}>
          <Text size="sm" fw={500}>
            {reading.kind === 'unavailable' ? 'Context' : label}
          </Text>
          <Text size="sm" c="dimmed" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {reading.kind === 'unavailable' ? 'Not reported yet' : numbers}
            {reading.kind === 'percent' && window !== null && tokens !== null
              ? `, ${count(Math.max(window - tokens, 0))} left`
              : ''}
          </Text>
        </Stack>
      </EvaPopover.Dropdown>
    </EvaPopover>
  )
})
