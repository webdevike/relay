import type { AnimScene } from '../types'

/**
 * Glyph water deepening toward the bottom, under slow swells, that ripples from the cursor. Idle
 * drops fall at the sides, and a softer ring opens under the lower middle (the chat column) every
 * 3 to 4 s, so it lives, and a still shows rings, without a cursor.
 */

const MAX = 8
/** An idle ring's strength against a cursor ring's. */
const IDLE = 0.6

export const ripples: AnimScene = {
  id: 'ripples',
  sizeLabel: 'Cell size',
  sizeRange: [8, 24],
  dither: false,
  lowres: false,
  charset: ' .:-=+*#%@',
  defaults: { speed: 1, density: 0.5, size: 12, levels: 5, dither: 'bayer', calm: 0.5 },
  live(st0) {
    /** x, y (CSS px), start time and strength per ring, a ring buffer. */
    const rings = new Float32Array(MAX * 4)
    for (let i = 0; i < MAX; i++) rings[i * 4 + 2] = -1e4
    let next = 0
    let drop = 0.5
    let idle = 3.2
    let last = { x: -1e4, y: -1e4, t: -1e4 }
    const add = (x: number, y: number, t: number, k: number): void => {
      rings.set([x, y, t, k], next * 4)
      next = (next + 1) % MAX
    }
    // The still frame: a few rings already in flight, two of them under the lower middle.
    add(st0.w * 0.16, st0.h * 0.3, st0.t - 2.2, 0.8)
    add(st0.w * 0.84, st0.h * 0.62, st0.t - 1.1, 0.8)
    add(st0.w * 0.2, st0.h * 0.8, st0.t - 3.4, 0.8)
    add(st0.colX - st0.colHalf * 0.3, st0.h * 0.68, st0.t - 2.6, IDLE)
    add(st0.colX + st0.colHalf * 0.25, st0.h * 0.74, st0.t - 0.4, IDLE)
    return {
      step(st) {
        // A soft ring under the lower middle every 3 to 4 s, so the middle lives without a cursor.
        idle -= st.dt
        if (idle <= 0) {
          add(
            st.colX + (Math.random() - 0.5) * st.colHalf,
            st.h * (0.58 + Math.random() * 0.22),
            st.t,
            IDLE,
          )
          idle = 3 + Math.random()
        }
        drop -= st.dt
        if (drop > 0) return
        const side = Math.random() < 0.5 ? 0.05 + Math.random() * 0.22 : 0.73 + Math.random() * 0.22
        add(st.w * side, st.h * (0.08 + Math.random() * 0.84), st.t, 0.8)
        drop = 0.8 + 3 * (1 - st.params.density) + Math.random() * 1.5
      },
      pointer(st, x, y) {
        if (Math.hypot(x - last.x, y - last.y) < 70 && st.t - last.t < 0.6) return
        last = { x, y, t: st.t }
        add(x, y, st.t, 1)
      },
      uniforms(st, u) {
        for (let i = 0; i < MAX; i++) {
          u.u_rip[i * 3] = rings[i * 4]! * st.dpr
          u.u_rip[i * 3 + 1] = rings[i * 4 + 1]! * st.dpr
          u.u_rip[i * 3 + 2] = rings[i * 4 + 2]!
          u.u_obj[i * 4] = rings[i * 4 + 3]!
        }
      },
    }
  },
  frag: `
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_cell);
  vec2 local = fract(f / u_cell);
  vec2 p = (cell + 0.5) * u_cell;
  float calm = calmAt(p.x);
  float ink = inkK();
  // Broad slow swells: bands of denser glyphs and a deeper water tone between them.
  vec2 sv = f / u_res.y;
  float swell = 0.5 + 0.5 * sin(dot(sv, vec2(3.1, 1.7)) - u_time * 0.22 + 1.3 * vnoise(sv * 2.5 + u_time * 0.03));
  swell = smoothstep(0.35, 1.0, swell);
  float base = 0.02 + (0.1 * vnoise(p / (u_cell * 7.0) + u_time * 0.05) * (0.4 + u_density) + 0.16 * swell) * ink;
  // Each ring: a few wavefronts (crest, trough, crest) that widen and fade as it spreads.
  float h = 0.0;
  float crest = 0.0;
  for (int i = 0; i < 8; i++) {
    vec3 r = u_rip[i];
    float age = u_time - r.z;
    if (age < 0.0 || age > 9.0) continue;
    float d = length(p - r.xy);
    float R = age * 95.0 * u_dpr;
    float w = 30.0 * u_dpr * (1.0 + age * 0.25);
    float x = (d - R) / w;
    if (abs(x) > 3.0) continue;
    float k = u_obj[i].x * exp(-age * 0.25) * smoothstep(0.0, 0.3, age);
    float wave = exp(-x * x * 0.8) * cos(x * 3.2);
    h += wave * k;
    crest += max(wave, 0.0) * k;
  }
  float l = clamp(base + h * 0.55 * mix(0.55, 1.0, calm) * ink, 0.0, 1.0);
  float gi = floor(l * (u_glyphs - 1.0) + 0.5);
  // The water deepens toward the bottom; swells and ring crests lift its tone (they read through
  // the frosted column, where the glyphs go soft).
  float tone = mix(0.12 + 0.3 * sv.y, 0.04 + 0.22 * sv.y, (ink - 1.0) / 0.7) + swell * (0.08 + 0.2 * (ink - 1.0)) * mix(0.7, 1.0, calm)
    + crest * (0.7 + 0.3 * (ink - 1.0)) * mix(0.8, 1.0, calm);
  vec3 bg = mix(u_pal[0], u_pal[1], clamp(tone * float(u_levels - 1) * 0.5, 0.0, 1.0));
  gl_FragColor = vec4(topFade(mix(bg, ramp(0.25 + l), glyph(gi, local)), f), 1.0);
}`,
}
