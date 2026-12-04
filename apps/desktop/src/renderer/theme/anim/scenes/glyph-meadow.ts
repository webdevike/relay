import type { AnimScene } from '../types'

/**
 * A field of | / \ blades over rolling hills: two soft ridges cross the whole window, the ground
 * deepening toward the front; gusts sweep across and flatten the blades, a few flowers.
 */
export const glyphMeadow: AnimScene = {
  id: 'glyph-meadow',
  sizeLabel: 'Cell size',
  sizeRange: [8, 28],
  dither: false,
  lowres: false,
  charset: " .,'|/\\-*",
  defaults: { speed: 1, density: 0.75, size: 13, levels: 5, dither: 'bayer', calm: 0.4 },
  frag: `
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_cell);
  vec2 local = fract(f / u_cell);
  vec2 p = (cell + 0.5) * u_cell;
  vec2 uv = p / u_res.y;
  vec2 fu = f / u_res.y;
  float t = u_time;
  float calm = calmAt(p.x);
  float ink = inkK();
  // Two hill lines across the full width; each hill's ground is a shade of the accent.
  float r1 = 0.5 + 0.06 * sin(fu.x * 1.6 + 0.8) + 0.03 * sin(fu.x * 4.3 + 2.0);
  float r2 = 0.72 + 0.05 * sin(fu.x * 1.1 + 3.1) + 0.025 * sin(fu.x * 3.7);
  float hill = smoothstep(r1 - 0.004, r1 + 0.004, fu.y) * (0.5 + 0.5 * smoothstep(r1, r1 + 0.25, fu.y));
  hill = max(hill, smoothstep(r2 - 0.004, r2 + 0.004, fu.y) * (0.85 + 0.15 * smoothstep(r2, 1.0, fu.y)));
  float gust = smoothstep(0.35, 0.8, fbm(vec2(uv.x * 2.2 - t * 0.35, uv.y * 3.0 + t * 0.05)));
  float shade = (0.1 + 0.08 * gust) * hill * (ink - 0.35) * (ink - 0.35) * mix(0.75, 1.0, calm);
  vec3 bg = mix(u_pal[0], u_pal[1], clamp(shade * float(u_levels - 1), 0.0, 1.0));
  float depth = max(uv.y, 0.25 + 0.75 * hill);
  float h = hash(cell);
  float sway = sin(t * 1.6 + uv.x * 3.0 + h * 6.28) * 0.25;
  float lean = gust * 1.2 * calm + sway * mix(0.4, 1.0, calm);
  float present = step(hash(cell.yx + 3.1), u_density * mix(0.35, 1.0, depth) * mix(0.45, 1.0, calm));
  float gi = 0.0;
  float lv = (0.25 + 0.3 * depth + 0.35 * gust * calm) * mix(1.0, 1.5, ink - 1.0);
  if (present > 0.5) {
    if (lean > 0.85) gi = 7.0;
    else if (lean > 0.3) gi = 5.0;
    else if (lean < -0.3) gi = 6.0;
    else gi = h < 0.3 ? (h < 0.15 ? 2.0 : 3.0) : 4.0;
    if (hash(cell + 7.7) > 0.988 && calm > 0.9) { gi = 8.0; lv = 1.0; }
  } else if (h < 0.08) {
    gi = 1.0; lv = 0.15;
  }
  lv *= mix(0.65, 1.0, calm);
  gl_FragColor = vec4(topFade(mix(bg, ramp(lv), glyph(gi, local)), f), 1.0);
}`,
}
