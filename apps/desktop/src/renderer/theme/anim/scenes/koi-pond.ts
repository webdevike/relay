import type { AnimScene, AnimState } from '../types'

/**
 * Glyph koi glide between lily pads over a pond of soft deep and shallow water. A tiny CPU flock
 * (2 to 8 fish: wander, plus wall avoidance; every other fish also shies from the chat column, the
 * rest swim across it) feeds each fish's head, middle and tail points
 * through u_obj / u_obj2; the shader draws the bodies.
 */

const MAX = 8

interface Point {
  x: number
  y: number
}

/** Positions in units of the backdrop's height. */
interface Fish extends Point {
  ang: number
  spd: number
  len: number
  seed: number
  /** Where the head has been, newest first. */
  trail: Point[]
}

function seeded(n: number): () => number {
  let s = n * 9301 + 49297
  return () => (s = (s * 9301 + 49297) % 233280) / 233280
}

/** The point `dist` back along the trail. */
function along(trail: Point[], dist: number): Point {
  let acc = 0
  for (let i = 1; i < trail.length; i++) {
    const a = trail[i - 1]!
    const b = trail[i]!
    const d = Math.hypot(b.x - a.x, b.y - a.y)
    if (acc + d >= dist) {
      const f = (dist - acc) / (d || 1)
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f }
    }
    acc += d
  }
  return trail[trail.length - 1]!
}

function steer(fish: Fish[], st: AnimState, t: number, dt: number): void {
  const W = st.w / st.h
  const colX = st.colX / st.h
  const colHalf = st.colHalf / st.h
  for (let i = 0; i < fish.length; i++) {
    const f = fish[i]!
    let turn = (Math.sin(t * 0.3 + f.seed) * 0.6 + Math.sin(t * 0.13 + f.seed * 2.1) * 0.4) * 0.6
    let ax = 0
    let ay = 0
    const mg = 0.1
    if (f.x < mg) ax += 1
    if (f.x > W - mg) ax -= 1
    if (f.y < mg) ay += 1
    if (f.y > 1 - mg) ay -= 1
    const dx = f.x - colX
    if (i % 2 === 0 && Math.abs(dx) < colHalf + 0.06)
      ax += Math.sign(dx || 1) * 1.4 * st.params.calm
    if (ax || ay) {
      let diff = Math.atan2(ay, ax) - f.ang
      diff = Math.atan2(Math.sin(diff), Math.cos(diff))
      turn += diff * 1.8
    }
    f.ang += turn * dt
    f.x += Math.cos(f.ang) * f.spd * dt
    f.y += Math.sin(f.ang) * f.spd * dt
    const h = f.trail[0]!
    if (Math.hypot(f.x - h.x, f.y - h.y) > 0.002) {
      f.trail.unshift({ x: f.x, y: f.y })
      if (f.trail.length > 120) f.trail.pop()
    }
  }
}

export const koiPond: AnimScene = {
  id: 'koi-pond',
  sizeLabel: 'Cell size',
  sizeRange: [6, 22],
  dither: false,
  lowres: false,
  charset: ' .~oO@=%',
  defaults: { speed: 1, density: 0.85, size: 10, levels: 6, dither: 'bayer', calm: 0.45 },
  live(st0) {
    const W = st0.w / st0.h
    const colX = st0.colX / st0.h
    const fish: Fish[] = Array.from({ length: MAX }, (_, i) => {
      const r = seeded(i + 1)
      const side = i % 2 ? 1 : -1
      const x = colX + side * (W * 0.22 + r() * W * 0.18)
      const y = 0.15 + r() * 0.7
      const ang = r() * Math.PI * 2
      const trail = Array.from({ length: 60 }, (_, k) => ({
        x: x - Math.cos(ang) * k * 0.004,
        y: y - Math.sin(ang) * k * 0.004,
      }))
      return { x, y, ang, spd: 0.03 + r() * 0.02, len: 0.1 + r() * 0.05, seed: i * 13.7 + 1, trail }
    })
    // Settle into natural curves before the first (or the reduced-motion still) frame.
    for (let k = 0; k < 90; k++) steer(fish, st0, k / 30, 1 / 30)
    return {
      step(st) {
        steer(fish, st, st.t, st.dt)
      },
      uniforms(st, u) {
        const count = Math.round(2 + st.params.density * 6)
        const a = u.u_obj
        const b = u.u_obj2
        a.fill(0)
        b.fill(0)
        const s = st.h * st.dpr
        for (let i = 0; i < count; i++) {
          const f = fish[i]!
          const mid = along(f.trail, f.len * 0.45)
          const tail = along(f.trail, f.len)
          const px = -Math.sin(f.ang)
          const py = Math.cos(f.ang)
          const wig = Math.sin(st.t * 4 + f.seed) * f.len * 0.12
          const o = i * 4
          a[o] = f.x * s
          a[o + 1] = f.y * s
          a[o + 2] = (mid.x + px * wig * 0.35) * s
          a[o + 3] = (mid.y + py * wig * 0.35) * s
          b[o] = (tail.x + px * wig) * s
          b[o + 1] = (tail.y + py * wig) * s
          b[o + 2] = f.len * 0.2 * s
          b[o + 3] = f.seed
        }
      },
    }
  },
  frag: `
float seg(vec2 p, vec2 a, vec2 b, out float h) {
  vec2 pa = p - a; vec2 ba = b - a;
  h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-3), 0.0, 1.0);
  return length(pa - ba * h);
}
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_cell);
  vec2 local = fract(f / u_cell);
  vec2 p = (cell + 0.5) * u_cell;
  float calm = calmAt(p.x);
  float t = u_time;
  float gi = 0.0;
  float lv = 0.0;
  float ink = inkK();
  float w = vnoise(p / (u_res.y * 0.07) + vec2(t * 0.08, -t * 0.06));
  float wave = smoothstep(0.5, 0.78, w);
  // The pond floor: broad deep and shallow patches, and a soft shadow under each fish.
  float deep = fbm(f / (u_res.y * 0.35) + vec2(t * 0.02, t * 0.015));
  float shade = smoothstep(0.35, 0.75, deep) * (0.09 + 0.22 * (ink - 1.0)) * mix(0.7, 1.0, calm);
  if (hash(cell + floor(t * 0.4 + hash(cell.yx) * 5.0)) < 0.03 + wave * 0.5 * u_density * calm) {
    gi = w > 0.6 ? 2.0 : 1.0;
    lv = 0.18 + 0.2 * wave;
  }
  for (int k = 0; k < 3; k++) {
    float fk = float(k);
    vec2 c = u_res * vec2(k == 0 ? 0.1 : (k == 1 ? 0.89 : 0.17), k == 0 ? 0.22 : (k == 1 ? 0.68 : 0.83));
    float r = u_res.y * (0.07 - fk * 0.012);
    vec2 d = p - c;
    float dl = length(d);
    if (dl < r) {
      float ang = atan(d.y, d.x);
      float notch = step(abs(mod(ang - fk * 2.1 + 3.14159, 6.28318) - 3.14159), 0.28);
      if (notch < 0.5) { gi = dl > r - u_cell * 1.2 ? 3.0 : 7.0; lv = 0.42; }
    }
  }
  for (int i = 0; i < 8; i++) {
    vec4 a = u_obj[i];
    vec4 b = u_obj2[i];
    if (b.z <= 0.0 || length(p - a.zw) > b.z * 4.5) continue;
    float g1; float g2;
    float fd = min(seg(f, a.xy, a.zw, g1), seg(f, a.zw, b.xy, g2));
    shade = max(shade, (0.16 + 0.25 * (ink - 1.0)) * (1.0 - smoothstep(b.z * 0.6, b.z * 2.6, fd)) * mix(0.6, 1.0, calm));
    float h1; float h2;
    float d1 = seg(p, a.xy, a.zw, h1);
    float d2 = seg(p, a.zw, b.xy, h2);
    float s = d1 < d2 ? h1 * 0.45 : 0.45 + h2 * 0.55;
    float d = min(d1, d2);
    float r = b.z * (s < 0.15 ? mix(0.65, 1.0, s / 0.15) : mix(1.0, 0.18, (s - 0.15) / 0.85));
    if (d < r) {
      float core = 1.0 - d / r;
      gi = core > 0.5 ? 5.0 : (core > 0.2 ? 4.0 : 3.0);
      float spot = step(0.0, sin(s * 11.0 + b.w * 3.7) + 0.3 * sin(s * 23.0 + b.w));
      lv = mix(0.72, 1.0, spot) * mix(0.55, 1.0, calm);
    } else {
      vec2 dir = normalize(b.xy - a.zw + 1e-4);
      vec2 q = p - b.xy;
      float al = dot(q, dir);
      float side = abs(dot(q, vec2(-dir.y, dir.x)));
      if (al > -b.z * 0.2 && al < b.z * 1.1 && side < (al + b.z * 0.4) * 0.8) { gi = 6.0; lv = 0.7 * mix(0.55, 1.0, calm); }
    }
  }
  lv = min(1.0, lv + 0.12 * (ink - 1.0) * step(0.01, lv));
  vec3 bg = mix(u_pal[0], u_pal[1], clamp(shade * float(u_levels - 1), 0.0, 1.0));
  gl_FragColor = vec4(topFade(mix(bg, ramp(lv), glyph(gi, local)), f), 1.0);
}`,
}
