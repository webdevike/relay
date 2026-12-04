import type { AnimScene } from '../types'

/** Slow glyph rain: two drop layers per column, bright heads, fading trails, shuffling glyphs. */
export const glyphRain: AnimScene = {
  id: 'glyph-rain',
  sizeLabel: 'Cell size',
  sizeRange: [8, 28],
  dither: false,
  lowres: false,
  charset: ' :.=+*<>/\\|01[]{}#',
  defaults: { speed: 1, density: 0.35, size: 14, levels: 5, dither: 'bayer', calm: 0.5 },
  frag: `
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_cell);
  vec2 local = fract(f / u_cell);
  float calm = calmAt((cell.x + 0.5) * u_cell);
  float rows = u_res.y / u_cell;
  float inten = 0.0;
  for (int k = 0; k < 2; k++) {
    float fk = float(k);
    float on = step(hash(vec2(cell.x, 23.0 + fk * 5.0)), u_density * mix(0.15, 1.0, calm));
    float speed = 1.5 + 3.5 * hash(vec2(cell.x, 3.0 + fk));
    float len = 6.0 + 16.0 * hash(vec2(cell.x, 7.0 + fk));
    float head = mod(u_time * speed + hash(vec2(cell.x, 19.0 + fk)) * (rows + len), rows + len);
    float d = head - cell.y;
    float tr = step(0.0, d) * step(d, len) * (1.0 - d / len);
    tr = d < 1.0 && d >= 0.0 ? 1.0 : tr * 0.8;
    inten = max(inten, on * tr);
  }
  float gi = 1.0 + floor(hash(cell + floor(u_time * 0.7 + hash(cell) * 9.0)) * (u_glyphs - 1.0));
  // Clear of the window's top band (tab strip and chat header), fading in below it.
  float a = inten > 0.02 ? glyph(gi, local) * smoothstep(72.0 * u_dpr, 120.0 * u_dpr, f.y) : 0.0;
  float ink = inkK();
  float lv = (0.2 + 0.8 * inten * mix(0.6, 1.0, calm)) * mix(1.0, 1.3, ink - 1.0) + 0.15 * (ink - 1.0);
  // A faint wet streak behind each falling trail.
  vec3 bg = mix(u_pal[0], u_pal[1], inten * (0.12 + 0.3 * (ink - 1.0)) * mix(0.6, 1.0, calm) * smoothstep(72.0 * u_dpr, 120.0 * u_dpr, f.y));
  gl_FragColor = vec4(mix(bg, ramp(lv), a), 1.0);
}`,
}
