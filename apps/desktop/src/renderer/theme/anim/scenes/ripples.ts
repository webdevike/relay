import type { AnimScene } from '../types'

/**
 * Glyph water under slow swells that ripples from the cursor; idle drops fall at the sides and a
 * slow ring opens under the chat column every few seconds, so it lives without one.
 */

const MAX = 8

export const ripples: AnimScene = {
  id: 'ripples',
  sizeLabel: 'Cell size',
  sizeRange: [8, 24],
  dither: false,
  lowres: false,
  charset: ' .:-=+*#%@',
  defaults: { speed: 1, density: 0.5, size: 12, levels: 5, dither: 'bayer', calm: 0.5 },
  live(st0) {
    /** x, y (CSS px) and start time per ring, a ring buffer. */
    const rings = new Float32Array(MAX * 3)
    for (let i = 0; i < MAX; i++) rings[i * 3 + 2] = -1e4
    let next = 0
    let drop = 0.5
    let idle = 1.2
    let last = { x: -1e4, y: -1e4, t: -1e4 }
    const add = (x: number, y: number, t: number): void => {
      rings[next * 3] = x
      rings[next * 3 + 1] = y
      rings[next * 3 + 2] = t
      next = (next + 1) % MAX
    }
    // The still frame: a few rings already in flight.
    add(st0.w * 0.16, st0.h * 0.3, st0.t - 2.2)
    add(st0.w * 0.84, st0.h * 0.62, st0.t - 1.1)
    add(st0.w * 0.2, st0.h * 0.78, st0.t - 3.4)
    add(st0.colX, st0.h * 0.68, st0.t - 1.6)
    return {
      step(st) {
        // A slow ring under the chat column every 3 to 4 s, so the middle lives without a cursor.
        idle -= st.dt
        if (idle <= 0) {
          add(
            st.colX + (Math.random() - 0.5) * st.colHalf,
            st.h * (0.5 + Math.random() * 0.35),
            st.t,
          )
          idle = 3 + Math.random()
        }
        drop -= st.dt
        if (drop > 0) return
        const side = Math.random() < 0.5 ? 0.05 + Math.random() * 0.22 : 0.73 + Math.random() * 0.22
        add(st.w * side, st.h * (0.08 + Math.random() * 0.84), st.t)
        drop = 0.8 + 3 * (1 - st.params.density) + Math.random() * 1.5
      },
      pointer(st, x, y) {
        if (Math.hypot(x - last.x, y - last.y) < 70 && st.t - last.t < 0.6) return
        last = { x, y, t: st.t }
        add(x, y, st.t)
      },
      uniforms(st, u) {
        for (let i = 0; i < MAX; i++) {
          u.u_rip[i * 3] = rings[i * 3]! * st.dpr
          u.u_rip[i * 3 + 1] = rings[i * 3 + 1]! * st.dpr
          u.u_rip[i * 3 + 2] = rings[i * 3 + 2]!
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
  float base = 0.1 + (0.1 * vnoise(p / (u_cell * 7.0) + u_time * 0.05) * (0.4 + u_density) + 0.14 * swell) * ink;
  float h = 0.0;
  for (int i = 0; i < 8; i++) {
    vec3 r = u_rip[i];
    float age = u_time - r.z;
    if (age < 0.0 || age > 7.0) continue;
    float d = length(p - r.xy);
    float R = age * 120.0 * u_dpr;
    float w = 28.0 * u_dpr * (1.0 + age * 0.3);
    float x = (d - R) / w;
    if (abs(x) > 3.0) continue;
    h += exp(-x * x) * exp(-age * 0.55) * cos(x * 3.0);
  }
  float l = clamp(base + h * 0.55 * mix(0.5, 1.0, calm) * ink, 0.0, 1.0);
  float gi = floor(l * (u_glyphs - 1.0) + 0.5);
  vec3 bg = mix(u_pal[0], u_pal[1], clamp(swell * (0.1 + 0.4 * (ink - 1.0)) * mix(0.7, 1.0, calm) * float(u_levels - 1), 0.0, 1.0));
  gl_FragColor = vec4(topFade(mix(bg, ramp(0.25 + l), glyph(gi, local)), f), 1.0);
}`,
}
