// The floating dictation indicator (main/dictation/index.ts opens it): its own small window over
// every app, click-through, never focused. A glass pill with four overlapping waves in the mobile
// ListeningOrb palette (orange, pink, violet, blue) that grow with the mic level, Siri-style, and a
// label that shimmers in the same colours. Once words are heard the label is the live transcript
// (its latest words, as they settle), and while they are written it shimmers. Theme comes from the
// saved Relay theme, read again each time it appears so it follows light and dark. Nothing
// animates while it is hidden.
import { StrictMode, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { DictationView } from '@evaos/contract'
// The styles go in inline: a plain import would put Mantine's and the tokens' CSS in a chunk shared
// with the main window, whose stylesheet order (and so its look) would then change.
import mantineCss from '@mantine/core/styles.css?inline'
import tokensCss from '../styles/tokens.css?inline'
import indicatorCss from './indicator.css?inline'
import { invoke, on } from '../ipc'
import { parseSavedTheme, seedTheme, ThemeProvider, useColorScheme } from '../theme/theme-config'

const style = document.createElement('style')
style.textContent = [mantineCss, tokensCss, indicatorCss].join('\n')
document.head.append(style)

/** Canvas size in CSS pixels. */
const WAVE_W = 86
const WAVE_H = 26
const WAVES = [
  { rgb: '255,143,56', freq: 1.6, speed: 2.1, phase: 0 },
  { rgb: '255,77,148', freq: 2.3, speed: -2.7, phase: 1.7 },
  { rgb: '168,92,255', freq: 1.9, speed: 3.3, phase: 3.1 },
  { rgb: '77,158,255', freq: 2.8, speed: -1.8, phase: 4.4 },
]

type WaveMode = 'listening' | 'working' | 'error'

async function loadTheme(): Promise<void> {
  try {
    const r = await invoke('theme.load', {})
    seedTheme(parseSavedTheme(r.ok ? r.value.theme : null))
  } catch {
    seedTheme(undefined)
  }
}

/** 0..1 and back every 1.6 s (800 ms each way): the breath while the words are being written. */
const breath = (t: number): number => 0.5 - 0.5 * Math.cos((t * Math.PI) / 0.8)

function Waves({ mode, light }: { mode: WaveMode; light: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const state = useRef({ mode, light })
  const restart = useRef<(() => void) | null>(null)
  state.current = { mode, light }

  useEffect(() => {
    const cv = canvas.current
    const ctx = cv?.getContext('2d')
    if (!cv || !ctx) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    cv.width = WAVE_W * dpr
    cv.height = WAVE_H * dpr
    // The helper reports about 15 levels a second; the wave eases toward them every frame.
    let raw = 0
    let level = 0
    let amp = 0
    const offLevel = on('dictation.level', (l) => {
      raw = l.value
    })
    const W = cv.width
    const H = cv.height
    const mid = H / 2

    const draw = (t: number, dt: number): void => {
      const { mode, light } = state.current
      ctx.clearRect(0, 0, W, H)
      if (mode === 'error') {
        ctx.strokeStyle = 'rgba(255,90,95,.9)'
        ctx.lineWidth = 1.5 * dpr
        ctx.beginPath()
        ctx.moveTo(4 * dpr, mid)
        ctx.lineTo(W - 4 * dpr, mid)
        ctx.stroke()
        return
      }
      // Fast attack, slow release, as on the phone.
      level += (raw - level) * Math.min(1, (raw > level ? 14 : 4) * dt)
      const target = mode === 'working' ? 0.08 + breath(t) * 0.12 : 0.06 + level * 0.94
      amp += (target - amp) * Math.min(1, 12 * dt)
      ctx.globalCompositeOperation = light ? 'source-over' : 'lighter'
      for (const w of WAVES) {
        const grad = ctx.createLinearGradient(0, 0, W, 0)
        grad.addColorStop(0, `rgba(${w.rgb},0)`)
        grad.addColorStop(0.5, `rgba(${w.rgb},${light ? 0.75 : 0.85})`)
        grad.addColorStop(1, `rgba(${w.rgb},0)`)
        ctx.fillStyle = grad
        const A = amp * (H / 2 - 1) * (0.6 + 0.4 * Math.sin(t * 1.3 + w.phase))
        const phase = mode === 'working' ? t * 4 + w.phase : t * w.speed + w.phase
        const y = (x: number): number => {
          const u = x / W
          return Math.sin(Math.PI * u) ** 2 * Math.sin(u * Math.PI * 2 * w.freq + phase)
        }
        ctx.beginPath()
        ctx.moveTo(0, mid)
        for (let x = 0; x <= W; x += 2) ctx.lineTo(x, mid - A * y(x))
        for (let x = W; x >= 0; x -= 2) ctx.lineTo(x, mid + A * 0.35 * y(x))
        ctx.closePath()
        ctx.fill()
      }
      ctx.globalCompositeOperation = 'source-over'
    }

    let frame = 0
    let last = 0
    const loop = (now: number): void => {
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0
      last = now
      draw(now / 1000, dt)
      // The error line is still: one frame, then the loop rests until the mode changes.
      frame = state.current.mode === 'error' ? 0 : requestAnimationFrame(loop)
    }
    const start = (): void => {
      if (frame || document.hidden) return
      last = 0
      frame = requestAnimationFrame(loop)
    }
    const stop = (): void => {
      cancelAnimationFrame(frame)
      frame = 0
    }
    const onVisibility = (): void => (document.hidden ? stop() : start())
    document.addEventListener('visibilitychange', onVisibility)
    restart.current = () => {
      stop()
      start()
    }
    start()
    return () => {
      stop()
      offLevel()
      document.removeEventListener('visibilitychange', onVisibility)
      restart.current = null
    }
  }, [])

  // A new mode wakes a loop resting on the error line.
  useEffect(() => restart.current?.(), [mode, light])

  return <canvas ref={canvas} className="relay-dictation-waves" aria-hidden />
}

function Indicator() {
  const [view, setView] = useState<DictationView>({ phase: 'hidden' })
  const light = useColorScheme() === 'light'
  useEffect(() => {
    let shown = false
    void invoke('dictation.view', {}).then((r) => {
      if (!r.ok) return
      shown = r.value.phase !== 'hidden'
      setView(r.value)
    })
    return on('dictation.viewChanged', (next) => {
      if (!shown && next.phase !== 'hidden') void loadTheme()
      shown = next.phase !== 'hidden'
      setView(next)
    })
  }, [])
  if (view.phase === 'hidden') return null
  return (
    <div className="relay-dictation" data-scheme={light ? 'light' : 'dark'} role="status">
      <Waves mode={view.phase} light={light} />
      {view.phase === 'error' ? (
        <span className="relay-dictation-label relay-dictation-error">{view.message}</span>
      ) : view.text !== '' ? (
        <span className="relay-dictation-label relay-dictation-live">
          <span className={view.phase === 'working' ? 'relay-dictation-shimmer' : undefined}>
            {view.text}
          </span>
        </span>
      ) : (
        <span className="relay-dictation-label">
          <span className="relay-dictation-shimmer">
            {view.phase === 'working' ? 'Writing…' : 'Listening'}
          </span>
          {view.phase === 'listening' && view.handsFree ? (
            <span className="relay-dictation-hint"> · tap fn to finish</span>
          ) : null}
        </span>
      )}
    </div>
  )
}

void loadTheme().then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ThemeProvider>
        <Indicator />
      </ThemeProvider>
    </StrictMode>,
  )
})
