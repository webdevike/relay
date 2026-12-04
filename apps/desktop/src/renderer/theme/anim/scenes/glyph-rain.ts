import type { AnimScene } from '../types'

/**
 * Glyph rain in three depths: far drops dim, slow and short, near drops long and quick under a
 * bright head glyph that lights the cell behind it; glyphs shuffle as they fall. A low haze glows
 * up from the lower middle of the window, lighting the drops that pass through it. Behind the chat
 * column only the far depth falls, dimmed, so the words stay clear.
 */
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
  float ink = inkK();
  float light = ink - 1.0;
  // The haze: a broad soft glow under the lower middle (around the chat column).
  vec2 hz = (f - vec2(u_col.x, u_res.y * 0.8)) / vec2(u_res.x * 0.42, u_res.y * 0.38);
  float haze = exp(-dot(hz, hz) * 1.4);
  float inten = 0.0;
  float head = 0.0;
  for (int k = 0; k < 3; k++) {
    float fk = float(k);
    float tier = hash(vec2(cell.x, 41.0 + fk));
    // 0: far, 1: mid, 2: near. Behind the column every drop falls as a far one.
    float depth = tier < 0.5 ? 0.0 : (tier < 0.82 ? 1.0 : 2.0);
    depth = mix(0.0, depth, step(0.75, calm));
    float on = step(hash(vec2(cell.x, 23.0 + fk * 5.0)), u_density * 0.85 * mix(0.6, 1.0, calm));
    float speed = (1.3 + 1.5 * depth) * (0.8 + 0.5 * hash(vec2(cell.x, 3.0 + fk)));
    float len = (9.0 + 7.0 * depth) * (0.75 + 0.7 * hash(vec2(cell.x, 7.0 + fk)));
    float y = mod(u_time * speed + hash(vec2(cell.x, 19.0 + fk)) * (rows + len), rows + len);
    float d = y - cell.y;
    float tr = step(0.0, d) * step(d, len) * pow(1.0 - d / len, 1.2);
    float bright = 0.55 + 0.22 * depth;
    float h = on * step(0.0, d) * step(d, 1.0) * step(0.5, depth);
    inten = max(inten, on * tr * bright);
    head = max(head, h * (0.7 + 0.15 * depth));
  }
  inten *= mix(0.7, 1.0, calm) * (1.0 + 0.3 * haze);
  float gi = 1.0 + floor(hash(cell + floor(u_time * 0.9 + hash(cell) * 9.0)) * (u_glyphs - 1.0));
  // Clear of the window's top band (tab strip and chat header), fading in below it.
  float top = smoothstep(72.0 * u_dpr, 120.0 * u_dpr, f.y);
  float a = (inten > 0.02 ? glyph(gi, local) : 0.0) * top;
  // Dark: trails toward the accent, heads to the text color. Light: deep accent ink throughout.
  float lv = mix(0.2 + 0.68 * inten, 0.4 + 0.45 * inten, light / 0.7);
  lv = max(lv, head * mix(1.0, 0.8, light / 0.7));
  // A faint wet streak behind each falling trail, a glow cell behind a head, over the haze.
  float tint = (inten * (0.12 + 0.25 * light) + head * 0.4 * calm + haze * (0.4 + 0.15 * light) * mix(0.8, 1.0, calm)) * top;
  vec3 bg = mix(u_pal[0], u_pal[1], clamp(tint * float(u_levels - 1) * 0.5, 0.0, 1.0));
  gl_FragColor = vec4(mix(bg, ramp(lv), a), 1.0);
}`,
}
