import type { AnimScene } from '../types'

/** A field of | / \ blades; gusts sweep across and flatten them, a few flowers. */
export const glyphMeadow: AnimScene = {
  id: 'glyph-meadow',
  sizeLabel: 'Cell size',
  sizeRange: [8, 28],
  dither: false,
  lowres: false,
  charset: " .,'|/\\-*",
  defaults: { speed: 1, density: 0.7, size: 13, levels: 5, dither: 'bayer', calm: 0.75 },
  frag: `
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_cell);
  vec2 local = fract(f / u_cell);
  vec2 p = (cell + 0.5) * u_cell;
  vec2 uv = p / u_res.y;
  float t = u_time;
  float calm = calmAt(p.x);
  float depth = uv.y;
  float gust = smoothstep(0.35, 0.8, fbm(vec2(uv.x * 2.2 - t * 0.35, uv.y * 3.0 + t * 0.05)));
  float h = hash(cell);
  float sway = sin(t * 1.6 + uv.x * 3.0 + h * 6.28) * 0.25;
  float lean = gust * 1.2 * calm + sway * mix(0.4, 1.0, calm);
  float present = step(hash(cell.yx + 3.1), u_density * mix(0.35, 1.0, depth) * mix(0.35, 1.0, calm));
  float gi = 0.0;
  float lv = 0.25 + 0.3 * depth + 0.35 * gust * calm;
  if (present > 0.5) {
    if (lean > 0.85) gi = 7.0;
    else if (lean > 0.3) gi = 5.0;
    else if (lean < -0.3) gi = 6.0;
    else gi = h < 0.3 ? (h < 0.15 ? 2.0 : 3.0) : 4.0;
    if (hash(cell + 7.7) > 0.988 && calm > 0.9) { gi = 8.0; lv = 1.0; }
  } else if (h < 0.08) {
    gi = 1.0; lv = 0.15;
  }
  lv *= mix(0.6, 1.0, calm);
  gl_FragColor = vec4(mix(u_pal[0], ramp(lv), glyph(gi, local)), 1.0);
}`,
}
