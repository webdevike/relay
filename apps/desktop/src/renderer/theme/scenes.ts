import type { THEME_PAINTED_SCENES } from '@evaos/contract'

/**
 * The four painted backgrounds from the theme prototypes (work/relay-themes-proto/app.js): each
 * paints a static layer once per size, cached offscreen, and animates a light overlay on top.
 * Pure Canvas 2D; the backdrop decides when to draw (throttled, paused while hidden).
 */

/** The painted scenes; the shader scenes live in theme/anim. */
export type PaintedSceneId = (typeof THEME_PAINTED_SCENES)[number]

type G = CanvasRenderingContext2D

function rng(seed: number): () => number {
  let s = seed
  return () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646
}

function vignette(g: G, w: number, h: number, a: number): void {
  const v = g.createRadialGradient(
    w / 2,
    h / 2,
    Math.min(w, h) * 0.3,
    w / 2,
    h / 2,
    Math.max(w, h) * 0.75,
  )
  v.addColorStop(0, 'rgba(0,0,0,0)')
  v.addColorStop(1, `rgba(0,0,0,${a})`)
  g.fillStyle = v
  g.fillRect(0, 0, w, h)
}

function leaf(g: G, x: number, y: number, s: number, a: number, c: string): void {
  g.save()
  g.translate(x, y)
  g.rotate(a)
  g.fillStyle = c
  g.beginPath()
  g.ellipse(0, 0, s, s * 0.42, 0, 0, Math.PI * 2)
  g.fill()
  g.restore()
}

function paintForest(g: G, W: number, H: number): void {
  const r = rng(7)
  const grd = g.createLinearGradient(0, 0, 0, H)
  grd.addColorStop(0, '#2f5a3a')
  grd.addColorStop(0.5, '#1b3a25')
  grd.addColorStop(1, '#0b1a10')
  g.fillStyle = grd
  g.fillRect(0, 0, W, H)
  // A greenhouse carriage receding to a vanishing point.
  const vx = W * 0.5
  const vy = H * 0.42
  for (let i = 0; i < 9; i++) {
    const k = Math.pow(0.72, i)
    const w = W * 0.62 * k
    const h = H * 0.78 * k
    const x = vx - w / 2
    const y = vy - h * 0.55
    g.strokeStyle = `rgba(20,40,26,${0.9 - i * 0.07})`
    g.lineWidth = 14 * k + 2
    g.beginPath()
    g.moveTo(x, y + h)
    g.lineTo(x, y + h * 0.3)
    g.quadraticCurveTo(x, y, vx, y)
    g.quadraticCurveTo(x + w, y, x + w, y + h * 0.3)
    g.lineTo(x + w, y + h)
    g.stroke()
    g.fillStyle = `rgba(190,240,170,${0.06 + 0.02 * (9 - i)})`
    g.fillRect(x + 10 * k, y + h * 0.2, w - 20 * k, h * 0.35)
  }
  for (let i = 0; i < 6; i++) {
    const x = W * (0.15 + r() * 0.7)
    const sh = g.createLinearGradient(x, 0, x + 200, H)
    sh.addColorStop(0, 'rgba(255,250,200,.16)')
    sh.addColorStop(1, 'rgba(255,250,200,0)')
    g.fillStyle = sh
    g.beginPath()
    g.moveTo(x, 0)
    g.lineTo(x + 60 + r() * 60, 0)
    g.lineTo(x + 300, H)
    g.lineTo(x + 160, H)
    g.fill()
  }
  const greens = ['#3f7a3e', '#2c5e2f', '#5c9a4a', '#7fb35a', '#1f4a26', '#94c46a']
  const green = (): string => greens[(r() * greens.length) | 0]!
  for (let v = 0; v < 26; v++) {
    let x = r() * W
    const len = H * (0.2 + r() * 0.55)
    for (let s = 0; s < len; s += 9) {
      x += Math.sin(s / 40 + v) * 2
      leaf(g, x + (r() - 0.5) * 16, s - 10, 6 + r() * 9, r() * 6, green())
    }
  }
  for (let i = 0; i < 900; i++) {
    const x = r() * W
    const y = H - Math.pow(r(), 2) * H * 0.38
    leaf(g, x, y, 8 + r() * 22, -Math.PI / 2 + (r() - 0.5) * 2.2, green())
  }
  for (let i = 0; i < 700; i++) {
    const side = r() < 0.5
    const x = side ? Math.pow(r(), 2) * W * 0.22 : W - Math.pow(r(), 2) * W * 0.22
    leaf(g, x, r() * H, 6 + r() * 18, r() * 6, green())
  }
  const flowers = ['#f2d06b', '#ff9e7a', '#f7f0d6']
  for (let i = 0; i < 90; i++) {
    leaf(g, r() * W, H * (0.55 + r() * 0.45), 3 + r() * 4, r() * 6, flowers[(r() * 3) | 0]!)
  }
  vignette(g, W, H, 0.55)
}

function paintMecha(g: G, W: number, H: number): void {
  const r = rng(11)
  const grd = g.createLinearGradient(0, 0, W, H)
  grd.addColorStop(0, '#071030')
  grd.addColorStop(1, '#02040c')
  g.fillStyle = grd
  g.fillRect(0, 0, W, H)
  const nebulae: [number, number, number, string][] = [
    [0.2, 0.3, 0.5, '70,60,180'],
    [0.8, 0.2, 0.4, '200,40,120'],
    [0.6, 0.8, 0.5, '20,120,200'],
  ]
  for (const [x, y, rad, c] of nebulae) {
    const n = g.createRadialGradient(W * x, H * y, 0, W * x, H * y, W * rad)
    n.addColorStop(0, `rgba(${c},.28)`)
    n.addColorStop(1, `rgba(${c},0)`)
    g.fillStyle = n
    g.fillRect(0, 0, W, H)
  }
  for (let i = 0; i < 500; i++) {
    g.fillStyle = `rgba(255,255,255,${r() * 0.7})`
    g.fillRect(r() * W, r() * H, r() * 1.6, r() * 1.6)
  }
  // A mecha silhouette, right side, three-quarter.
  const s = Math.min(W, H) / 700
  g.save()
  g.translate(W * 0.82, H * 0.55)
  g.scale(s, s)
  const armor = '#141c38'
  const poly = (pts: [number, number][], fill: string): void => {
    g.beginPath()
    pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)))
    g.closePath()
    g.fillStyle = fill
    g.fill()
    g.strokeStyle = '#2b3d78'
    g.lineWidth = 2
    g.stroke()
  }
  poly(
    [
      [-60, -330],
      [60, -330],
      [80, -270],
      [40, -230],
      [-40, -230],
      [-80, -270],
    ],
    armor,
  )
  poly(
    [
      [-20, -390],
      [0, -440],
      [10, -330],
      [-10, -330],
    ],
    '#ffd21f',
  )
  poly(
    [
      [-170, -230],
      [170, -230],
      [210, -80],
      [120, 40],
      [-120, 40],
      [-210, -80],
    ],
    armor,
  )
  poly(
    [
      [-320, -250],
      [-170, -230],
      [-210, -80],
      [-300, -60],
    ],
    '#1a2550',
  )
  poly(
    [
      [320, -250],
      [170, -230],
      [210, -80],
      [300, -60],
    ],
    '#1a2550',
  )
  poly(
    [
      [-300, -60],
      [-230, -60],
      [-250, 200],
      [-320, 200],
    ],
    armor,
  )
  poly(
    [
      [300, -60],
      [230, -60],
      [250, 200],
      [320, 200],
    ],
    armor,
  )
  poly(
    [
      [-110, 40],
      [-20, 40],
      [-40, 420],
      [-140, 420],
    ],
    armor,
  )
  poly(
    [
      [110, 40],
      [20, 40],
      [40, 420],
      [140, 420],
    ],
    armor,
  )
  poly(
    [
      [-60, -170],
      [60, -170],
      [40, -100],
      [-40, -100],
    ],
    '#ff3b3b',
  )
  g.shadowColor = '#49e3ff'
  g.shadowBlur = 30
  g.fillStyle = '#9ff4ff'
  g.fillRect(-42, -290, 30, 8)
  g.fillRect(12, -290, 30, 8)
  g.restore()
  g.strokeStyle = 'rgba(120,150,230,.12)'
  g.lineWidth = 1
  for (let i = 0; i < 14; i++) {
    const y = H * 0.1 + i * H * 0.065
    g.beginPath()
    g.moveTo(0, y)
    g.lineTo(W, y + (i - 7) * 8)
    g.stroke()
  }
  for (let i = 0; i < 10; i++) {
    const x = (i / 10) * W
    g.beginPath()
    g.moveTo(x, 0)
    g.lineTo(x + 40, H)
    g.stroke()
  }
  vignette(g, W, H, 0.6)
}

function paintKoi(g: G, W: number, H: number): void {
  const grd = g.createLinearGradient(0, 0, W, H)
  grd.addColorStop(0, '#e3fbef')
  grd.addColorStop(0.5, '#b5ecd6')
  grd.addColorStop(1, '#6fcfc0')
  g.fillStyle = grd
  g.fillRect(0, 0, W, H)
  const r = rng(21)
  for (let i = 0; i < 30; i++) {
    g.strokeStyle = `rgba(255,255,255,${0.1 + r() * 0.2})`
    g.lineWidth = 1
    g.beginPath()
    g.ellipse(r() * W, r() * H, 20 + r() * 80, 8 + r() * 30, 0, 0, 7)
    g.stroke()
  }
}

function paintDusk(g: G, W: number, H: number): void {
  const r = rng(31)
  const sky = g.createLinearGradient(0, 0, 0, H)
  sky.addColorStop(0, '#22123d')
  sky.addColorStop(0.38, '#6b2f63')
  sky.addColorStop(0.62, '#e0766a')
  sky.addColorStop(0.78, '#ffbf7a')
  g.fillStyle = sky
  g.fillRect(0, 0, W, H)
  for (let i = 0; i < 220; i++) {
    g.fillStyle = `rgba(255,240,230,${r() * 0.8})`
    g.fillRect(r() * W, r() * H * 0.45, r() * 1.5, r() * 1.5)
  }
  const sun = g.createRadialGradient(W * 0.3, H * 0.72, 0, W * 0.3, H * 0.72, H * 0.35)
  sun.addColorStop(0, 'rgba(255,226,160,.95)')
  sun.addColorStop(0.12, 'rgba(255,200,130,.7)')
  sun.addColorStop(1, 'rgba(255,170,120,0)')
  g.fillStyle = sun
  g.fillRect(0, 0, W, H)
  const ridges = ['#9a4a6a', '#6e3058', '#4a1f45', '#2b1230', '#180a1e']
  ridges.forEach((c, i) => {
    const base = H * (0.62 + i * 0.07)
    g.fillStyle = c
    g.beginPath()
    g.moveTo(0, H)
    for (let x = 0; x <= W; x += 20) {
      g.lineTo(
        x,
        base -
          Math.abs(Math.sin(x / (180 - i * 20) + i * 2)) * (60 - i * 6) -
          Math.sin(x / 57 + i) * 10,
      )
    }
    g.lineTo(W, H)
    g.fill()
    if (i === 3) {
      // The observatory on this ridge.
      const ox = W * 0.78
      const oy = base - 70
      g.fillStyle = '#2b1230'
      g.fillRect(ox - 40, oy, 80, 70)
      g.beginPath()
      g.arc(ox, oy, 40, Math.PI, 0)
      g.fill()
      g.fillStyle = 'rgba(255,190,110,.9)'
      g.fillRect(ox - 6, oy - 36, 12, 30)
      g.fillRect(ox - 22, oy + 22, 8, 10)
      g.fillRect(ox + 14, oy + 22, 8, 10)
      g.strokeStyle = '#2b1230'
      g.lineWidth = 6
      g.beginPath()
      g.moveTo(ox, oy - 20)
      g.lineTo(ox + 50, oy - 70)
      g.stroke()
    }
  })
  vignette(g, W, H, 0.4)
}

const PAINT: Record<PaintedSceneId, (g: G, w: number, h: number) => void> = {
  forest: paintForest,
  mecha: paintMecha,
  koi: paintKoi,
  dusk: paintDusk,
}

/** A scene's still (its static layer) at `w` x `h` CSS px, `dpr` device px each. */
export function paintStill(
  id: PaintedSceneId,
  w: number,
  h: number,
  dpr: number,
): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w * dpr))
  c.height = Math.max(1, Math.round(h * dpr))
  const g = c.getContext('2d')!
  g.scale(dpr, dpr)
  PAINT[id](g, w, h)
  return c
}

/** The moving overlay of one scene: `draw` paints a frame over the static layer, in CSS px. */
type Animator = (g: G, t: number, dt: number) => void

const GLYPHS = 't S % ; : * + # @ ~ = s o'.split(' ')

function animator(id: PaintedSceneId, W: number, H: number): Animator {
  switch (id) {
    case 'forest': {
      const r = rng(3)
      const parts = Array.from({ length: 70 }, () => ({
        x: r() * W,
        y: r() * H,
        s: 0.6 + r() * 2,
        v: 0.1 + r() * 0.3,
        p: r() * 6,
      }))
      return (g, t) => {
        for (const p of parts) {
          const y = (p.y - t * p.v * 12) % H
          const x = p.x + Math.sin(t * 0.4 + p.p) * 14
          g.fillStyle = `rgba(255,248,200,${0.25 + 0.25 * Math.sin(t + p.p)})`
          g.beginPath()
          g.arc(x, y < 0 ? y + H : y, p.s, 0, 7)
          g.fill()
        }
      }
    }
    case 'mecha': {
      const r = rng(5)
      const parts = Array.from({ length: 120 }, () => ({
        x: r() * W,
        y: r() * H,
        s: 0.5 + r() * 1.5,
        p: r() * 6,
        v: 0.3 + r() * 1.2,
      }))
      return (g, t) => {
        for (const p of parts) {
          g.fillStyle = `rgba(200,230,255,${0.2 + 0.8 * Math.max(0, Math.sin(t * p.v + p.p))})`
          g.fillRect(p.x, p.y, p.s, p.s)
        }
        // A scanning light.
        const y = ((t * 60) % (H + 200)) - 100
        const gr = g.createLinearGradient(0, y - 60, 0, y + 60)
        gr.addColorStop(0, 'rgba(73,227,255,0)')
        gr.addColorStop(0.5, 'rgba(73,227,255,.05)')
        gr.addColorStop(1, 'rgba(73,227,255,0)')
        g.fillStyle = gr
        g.fillRect(0, y - 60, W, 120)
      }
    }
    case 'koi': {
      const r = rng(9)
      const palettes = [
        ['#ff7a59', '#ffb38a', '#fff'],
        ['#ff5fa2', '#ffb0cf', '#fff'],
        ['#f5b62e', '#ff8a3d', '#fff2c9'],
        ['#2a9d6e', '#5cc79a', '#c8f5dd'],
      ]
      const fish = Array.from({ length: 11 }, () => {
        const pal = palettes[(r() * palettes.length) | 0]!
        const n = 22 + ((r() * 26) | 0)
        const cells = Array.from({ length: n }, (_, i) => {
          const u = i / n
          return {
            u,
            off: (r() - 0.5) * (1 - u) * 1.6,
            g: GLYPHS[(r() * GLYPHS.length) | 0]!,
            c: pal[(r() * pal.length) | 0]!,
          }
        })
        return {
          x: r() * W,
          y: r() * H,
          a: r() * 6.28,
          sp: 12 + r() * 18,
          turn: (r() - 0.5) * 0.25,
          ph: r() * 6,
          size: 12 + r() * 8,
          cells,
        }
      })
      return (g, t, dt) => {
        g.textAlign = 'center'
        g.textBaseline = 'middle'
        for (const k of fish) {
          k.a += Math.sin(t * 0.3 + k.ph) * 0.004 + k.turn * dt * 0.3
          k.x += Math.cos(k.a) * k.sp * dt
          k.y += Math.sin(k.a) * k.sp * dt
          const m = 120
          if (k.x < -m) k.x = W + m
          if (k.x > W + m) k.x = -m
          if (k.y < -m) k.y = H + m
          if (k.y > H + m) k.y = -m
          g.font = `600 ${k.size}px "SF Mono", ui-monospace, Menlo, monospace`
          const len = k.size * 7
          const nx = -Math.sin(k.a)
          const ny = Math.cos(k.a)
          for (const c of k.cells) {
            const back = c.u * len
            const wig = Math.sin(t * 3 + k.ph - c.u * 4) * c.u * 10
            const side = c.off * k.size * 1.4 + wig
            g.fillStyle = c.c
            g.globalAlpha = 0.9 - c.u * 0.5
            g.fillText(
              c.g,
              k.x - Math.cos(k.a) * back + nx * side,
              k.y - Math.sin(k.a) * back + ny * side,
            )
          }
        }
        g.globalAlpha = 1
      }
    }
    case 'dusk': {
      const r = rng(2)
      const star = { x: 0, y: 0, next: 2, start: null as number | null }
      return (g, t) => {
        if (t > star.next) {
          star.x = W * (0.4 + r() * 0.6)
          star.y = H * r() * 0.25
          star.start = t
          star.next = t + 4 + r() * 5
        }
        if (star.start !== null && t - star.start < 1) {
          // A shooting star.
          const k = t - star.start
          const x = star.x - k * 320
          const y = star.y + k * 140
          const gr = g.createLinearGradient(x, y, x + 120, y - 52)
          gr.addColorStop(0, `rgba(255,240,220,${1 - k})`)
          gr.addColorStop(1, 'rgba(255,240,220,0)')
          g.strokeStyle = gr
          g.lineWidth = 1.6
          g.beginPath()
          g.moveTo(x, y)
          g.lineTo(x + 120, y - 52)
          g.stroke()
        }
      }
    }
  }
}

/** A live scene at one size: `draw` paints the static layer and the moving overlay at time `t`. */
export interface LiveScene {
  draw(target: G, t: number, dt: number): void
}

export function createScene(id: PaintedSceneId, w: number, h: number, dpr: number): LiveScene {
  const still = paintStill(id, w, h, dpr)
  const animate = animator(id, w, h)
  return {
    draw(target, t, dt) {
      target.setTransform(1, 0, 0, 1, 0, 0)
      target.drawImage(still, 0, 0)
      target.setTransform(dpr, 0, 0, dpr, 0, 0)
      animate(target, t, dt)
    },
  }
}
