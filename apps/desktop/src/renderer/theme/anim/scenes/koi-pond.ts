import type { AnimScene, AnimState } from '../types'

/**
 * Koi glide under lily pads over a pond: soft deep water with drifting caustics and ripple rings.
 * Each fish is drawn whole (blunt head and eyes, a body tapering to the tail, a forked tail fin
 * and two pectoral fins, kohaku or ogon markings), casts a soft shadow on the floor and leaves a
 * wake of glyphs. A tiny CPU flock (2 to 8 fish) feeds each fish's head, middle and tail points
 * through u_obj / u_obj2: two fish circle the lower middle of the window (under the chat column),
 * the others wander, every other one shying from the column.
 */

const MAX = 8
/** The fish that circle the lower middle. */
const ORBIT = new Set([1, 3])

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

/** The orbit the circling fish follow: an ellipse around the lower middle (height units). */
function orbitOf(st: AnimState): { x: number; y: number; rx: number; ry: number } {
  return { x: st.colX / st.h, y: 0.68, rx: Math.min(0.42, (st.colHalf / st.h) * 0.75), ry: 0.13 }
}

function steer(fish: Fish[], st: AnimState, t: number, dt: number): void {
  const W = st.w / st.h
  const colX = st.colX / st.h
  const colHalf = st.colHalf / st.h
  const o = orbitOf(st)
  for (let i = 0; i < fish.length; i++) {
    const f = fish[i]!
    let turn = (Math.sin(t * 0.3 + f.seed) * 0.6 + Math.sin(t * 0.13 + f.seed * 2.1) * 0.4) * 0.6
    if (ORBIT.has(i)) {
      // Along the ellipse (both the same way round), pulled back onto it.
      const ex = (f.x - o.x) / o.rx
      const ey = (f.y - o.y) / o.ry
      const r = Math.hypot(ex, ey) || 1
      const want = Math.atan2(ex * o.ry, -ey * o.rx) + (r - 1) * 1.2
      let diff = want - f.ang
      diff = Math.atan2(Math.sin(diff), Math.cos(diff))
      turn = turn * 0.25 + diff * 1.6
    } else {
      let ax = 0
      let ay = 0
      const mg = 0.1
      if (f.x < mg) ax += 1
      if (f.x > W - mg) ax -= 1
      if (f.y < mg + 0.08) ay += 1
      if (f.y > 1 - mg) ay -= 1
      const dx = f.x - colX
      if (i % 2 === 0 && Math.abs(dx) < colHalf + 0.06)
        ax += Math.sign(dx || 1) * 1.4 * st.params.calm
      if (ax || ay) {
        let diff = Math.atan2(ay, ax) - f.ang
        diff = Math.atan2(Math.sin(diff), Math.cos(diff))
        turn += diff * 1.8
      }
    }
    f.ang += turn * dt
    f.x += Math.cos(f.ang) * f.spd * dt
    f.y += Math.sin(f.ang) * f.spd * dt
    const h = f.trail[0]!
    if (Math.hypot(f.x - h.x, f.y - h.y) > 0.002) {
      f.trail.unshift({ x: f.x, y: f.y })
      if (f.trail.length > 140) f.trail.pop()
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
    const o = orbitOf(st0)
    const fish: Fish[] = Array.from({ length: MAX }, (_, i) => {
      const r = seeded(i + 1)
      let x: number
      let y: number
      let ang: number
      if (ORBIT.has(i)) {
        // Opposite each other on the orbit, heading along it.
        const a = (i === 1 ? 0.3 : 3.5) + r() * 0.4
        x = o.x + Math.cos(a) * o.rx
        y = o.y + Math.sin(a) * o.ry
        ang = Math.atan2(Math.cos(a) * o.ry, -Math.sin(a) * o.rx)
      } else {
        const side = i % 2 ? 1 : -1
        x = colX + side * (W * 0.22 + r() * W * 0.18)
        y = 0.2 + r() * 0.65
        ang = r() * Math.PI * 2
      }
      const trail = Array.from({ length: 70 }, (_, k) => ({
        x: x - Math.cos(ang) * k * 0.004,
        y: y - Math.sin(ang) * k * 0.004,
      }))
      // The circling pair is the largest, so it reads through the frosted column.
      const len = ORBIT.has(i) ? 0.19 + r() * 0.03 : 0.13 + r() * 0.05
      return { x, y, ang, spd: 0.035 + r() * 0.02, len, seed: i * 13.7 + 1, trail }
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
          const wig = Math.sin(st.t * 4 + f.seed) * f.len * 0.1
          const o = i * 4
          a[o] = f.x * s
          a[o + 1] = f.y * s
          a[o + 2] = (mid.x + px * wig * 0.3) * s
          a[o + 3] = (mid.y + py * wig * 0.3) * s
          b[o] = (tail.x + px * wig) * s
          b[o + 1] = (tail.y + py * wig) * s
          b[o + 2] = f.len * 0.13 * s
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
// An ellipse's signed distance, roughly (exact on its axes), in px.
float oval(vec2 q, vec2 ax, float ra, float rb) {
  vec2 e = vec2(dot(q, ax), dot(q, vec2(-ax.y, ax.x))) / vec2(ra, rb);
  return (length(e) - 1.0) * min(ra, rb);
}
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_cell);
  vec2 local = fract(f / u_cell);
  vec2 p = (cell + 0.5) * u_cell;
  float calm = calmAt(f.x);
  float t = u_time;
  float ink = inkK();
  float light = (ink - 1.0) / 0.7;
  float H = u_res.y;
  vec2 uv = f / H;
  float W = u_res.x / H;
  // The water: deeper toward the middle and the bottom, drifting caustic light over it.
  float deep = fbm(uv * 1.4 + vec2(t * 0.02, t * 0.015));
  vec2 cq = uv * 7.0 + vec2(t * 0.05, -t * 0.04);
  float caus = pow(1.0 - abs(vnoise(cq) + vnoise(cq * 1.7 + 3.0) - 1.0), 6.0);
  float tone = 0.16 + 0.16 * smoothstep(0.15, 1.0, uv.y) + 0.12 * deep + caus * 0.12 * mix(0.5, 1.0, calm);
  // Ripple rings: three cycling drops, one always around the lower middle.
  float gi = 0.0;
  float glv = 0.0;
  for (int k = 0; k < 3; k++) {
    float fk = float(k);
    float per = 6.0;
    float ph = t + fk * 2.0;
    float n = floor(ph / per);
    float age = ph - n * per;
    vec2 c = k == 0
      ? vec2(u_col.x / H + (hash(vec2(n, 3.0)) - 0.5) * 0.5, 0.6 + 0.2 * hash(vec2(n, 4.0)))
      : vec2(0.05 * W + hash(vec2(n, fk)) * 0.9 * W, 0.25 + 0.65 * hash(vec2(n, fk + 5.0)));
    float dl = length(uv - c);
    float fade = (1.0 - age / per) * smoothstep(0.0, 0.4, age);
    for (int j = 0; j < 2; j++) {
      float R = age * 0.05 - float(j) * 0.035;
      if (R <= 0.0) continue;
      float ring = exp(-pow((dl - R) * H / (2.0 + 1.5 * age), 2.0)) * fade;
      tone += ring * 0.3 * mix(0.7, 1.0, calm);
    }
  }
  vec3 col = mix(u_pal[0], u_pal[1], clamp(tone * mix(1.0, 1.25, light) * float(u_levels - 1) * 0.35, 0.0, 1.0));
  // A few glints ride the caustics, outside the column.
  if (caus > 0.7 && hash(cell + floor(t * 0.5 + hash(cell.yx) * 4.0)) < 0.25 * calm * u_density) { gi = 2.0; glv = 0.4; }
  // Shadows on the floor and glyph wakes, then the fish over them.
  float shadow = 0.0;
  vec4 fishC = vec4(0.0);
  for (int i = 0; i < 8; i++) {
    vec4 a = u_obj[i];
    vec4 b = u_obj2[i];
    float R = b.z;
    if (R <= 0.0 || length(f - a.zw) > R * 14.0) continue;
    vec2 dir = normalize(b.xy - a.zw + 1e-4);
    vec2 nrm = vec2(-dir.y, dir.x);
    // The wake: two glyph lines opening behind the tail.
    vec2 qw = p - b.xy;
    float aw = dot(qw, dir);
    float sw = abs(dot(qw, nrm));
    float edge = 0.35 * R + 0.32 * (aw - 1.4 * R);
    if (aw > 1.4 * R && aw < 8.0 * R && abs(sw - edge) < u_cell * 0.6 && hash(cell + floor(t * 2.0)) < 0.8 - aw / (10.0 * R)) {
      gi = aw < 4.0 * R ? 2.0 : 1.0; glv = 0.42 * mix(0.6, 1.0, calm);
    }
    float h1; float h2;
    vec2 so = vec2(0.5, 0.9) * R;
    float sd0 = min(seg(f - so, a.xy, a.zw, h1), seg(f - so, a.zw, b.xy, h2)) - 0.75 * R;
    shadow = max(shadow, 1.0 - smoothstep(-0.4 * R, 0.7 * R, sd0));
    float d1 = seg(f, a.xy, a.zw, h1);
    float d2 = seg(f, a.zw, b.xy, h2);
    float s = d1 < d2 ? h1 * 0.45 : 0.45 + h2 * 0.55;
    float d = min(d1, d2);
    float w = R * (s < 0.3 ? mix(0.62, 1.0, smoothstep(0.0, 0.28, s)) : mix(1.0, 0.16, smoothstep(0.3, 0.95, s)));
    float body = d - w;
    // The forked tail: a fan behind the tail point, its trailing edge cut into a V.
    vec2 q = f - b.xy;
    float al = dot(q, dir);
    float ss = abs(dot(q, nrm));
    float tail = max(max(ss - (0.15 * R + 0.85 * al), -al - 0.2 * R), max(al - (1.05 * R + 0.75 * ss), ss - 1.35 * R));
    // Pectoral fins just behind the head, flapping out and back.
    vec2 hd = normalize(a.zw - a.xy + 1e-4);
    vec2 hn = vec2(-hd.y, hd.x);
    vec2 P = mix(a.xy, a.zw, 0.45);
    float flap = 0.3 * sin(t * 3.0 + b.w);
    vec2 fa = normalize(hd * 0.7 + hn * (0.75 + flap));
    vec2 fb = normalize(hd * 0.7 - hn * (0.75 - flap));
    float pec = min(oval(f - P - hn * 0.75 * R - fa * 0.5 * R, fa, 0.8 * R, 0.3 * R),
                    oval(f - P + hn * 0.75 * R - fb * 0.5 * R, fb, 0.8 * R, 0.3 * R));
    float fin = min(tail, pec);
    if (min(body, fin) > 1.5) continue;
    // Markings: kohaku (white, orange patches), orange with a white saddle, or ogon (all orange).
    float kind = fract(b.w * 0.37);
    float pat = vnoise(vec2(s * 5.0 + b.w * 3.1, dot(f - a.zw, nrm) / R * 0.9 + b.w));
    float patch = kind < 0.4 ? step(0.52, pat) : (kind < 0.75 ? step(pat, 0.6) : 1.0);
    patch *= step(0.06, s);
    float base = mix(0.95, 0.42, light);
    float mark = mix(0.55, 0.72, light);
    float lv = mix(base, mark, patch);
    // Rounded: a light ridge along the back, the flanks a shade deeper.
    float across = clamp(d / max(w, 1.0), 0.0, 1.0);
    lv += mix(0.06, -0.06, light) * (1.0 - across * across) - mix(0.1, -0.06, light) * across * across * across;
    vec2 eye = a.xy + hd * 0.32 * R;
    float eyes = min(length(f - eye - hn * 0.48 * R), length(f - eye + hn * 0.48 * R)) - 0.12 * R;
    if (eyes < 0.0) lv = mix(0.08, 0.85, light);
    vec3 bc = ramp(lv * mix(0.85, 1.0, calm));
    vec3 fc = ramp(mix(base, mark, 0.5) * mix(0.85, 1.0, calm));
    // Fins: translucent, with faint rays.
    float rays = 0.75 + 0.25 * sin(atan(q.y, q.x) * 14.0);
    float finA = clamp(0.5 - fin, 0.0, 1.0) * 0.55 * (fin == tail ? rays : 1.0);
    float bodyA = clamp(0.5 - body, 0.0, 1.0);
    vec3 under = mix(fishC.rgb, fc, finA);
    fishC = vec4(mix(under, bc, bodyA), max(fishC.a, max(finA, bodyA)));
  }
  if (gi > 0.0) col = mix(col, ramp(glv * mix(1.0, 1.4, light)), glyph(gi, local));
  col = mix(col, mix(u_pal[0], u_pal[1], mix(0.0, 0.7, light)), shadow * mix(0.55, 0.3, light) * mix(0.7, 1.0, calm));
  col = mix(col, fishC.rgb, fishC.a);
  // Lily pads float over the fish: a notched disc with veins and a lit rim, casting a soft shade.
  for (int k = 0; k < 4; k++) {
    float fk = float(k);
    vec2 c = k == 0 ? vec2(0.08 * W, 0.34) : (k == 1 ? vec2(0.9 * W, 0.74) : (k == 2 ? vec2(0.22 * W, 0.84) : vec2(0.71 * W, 0.86)));
    c += 0.006 * vec2(sin(t * 0.3 + fk), cos(t * 0.25 + fk * 2.0));
    float r = 0.062 - fk * 0.007;
    vec2 dv = uv - c;
    float dl = length(dv);
    if (dl > r * 1.6) continue;
    float shade = 1.0 - smoothstep(r * 0.9, r * 1.3, length(dv - vec2(0.006, 0.01)));
    col = mix(col, mix(u_pal[0], u_pal[1], mix(0.0, 0.7, light)), shade * mix(0.45, 0.3, light));
    float ang = atan(dv.y, dv.x) - fk * 1.9 - 0.1 * sin(t * 0.2 + fk);
    if (abs(mod(ang + 3.14159, 6.28318) - 3.14159) < 0.22) continue;
    float vein = 1.0 - smoothstep(0.0, 0.06, abs(sin(ang * 4.5)));
    // A muted pad (one step off the water), its veins and rim a step lighter.
    float lit = max(vein * step(0.15 * r, dl), smoothstep(0.86, 0.92, dl / r));
    float pv = mix(0.2, 0.26, light) + mix(0.16, -0.2, light) * lit;
    vec3 pc = ramp(pv * mix(0.85, 1.0, calm));
    // A white water lily on one pad.
    if (k == 1) {
      float pr = r * 0.34 * (0.55 + 0.45 * abs(cos(ang * 2.5 + t * 0.1)));
      if (dl < pr) pc = ramp(mix(0.95, 0.6, light) - 0.12 * (1.0 - dl / pr));
    }
    col = mix(col, pc, clamp((r - dl) * H, 0.0, 1.0));
  }
  gl_FragColor = vec4(topFade(col, f), 1.0);
}`,
}
