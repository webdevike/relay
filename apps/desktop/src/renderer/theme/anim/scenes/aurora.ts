import type { AnimScene } from '../types'

/**
 * Aurora curtains drift over a dark ridge; stars twinkle above. Two high curtains, and the hero: a
 * long folded ribbon whose bright foot runs across the whole window at 55 to 75% of its height,
 * rays rising from it, right under the chat column (where its rays soften to a glow). Ordered
 * dither.
 */
export const aurora: AnimScene = {
  id: 'aurora',
  sizeLabel: 'Pixel size',
  sizeRange: [2, 12],
  dither: true,
  lowres: true,
  defaults: { speed: 1, density: 0.65, size: 4, levels: 5, dither: 'bayer', calm: 0.4 },
  frag: `
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_pixel);
  vec2 p = (cell + 0.5) * u_pixel;
  vec2 uv = p / u_res.y;
  float t = u_time * 0.06;
  float calm = calmAt(p.x);
  float ink = inkK();
  float x = uv.x;
  float l = 0.05 + 0.12 * smoothstep(0.1, 0.95, uv.y);
  float a = 0.0;
  for (int k = 0; k < 2; k++) {
    float fk = float(k);
    float edge = 0.34 + fk * 0.1 + 0.07 * sin(x * (1.7 + fk) + t * (1.1 - fk * 0.4) + fk * 2.0)
      + 0.06 * (fbm(vec2(x * 1.3 + fk * 7.0, t * 0.6)) - 0.5);
    float d = edge - uv.y;
    float rays = fbm(vec2(x * 14.0 + t * (0.8 + fk * 0.5) + fk * 3.0, t * 0.4));
    float body = smoothstep(-0.01, 0.025, d) * exp(-max(d, 0.0) * (5.0 - fk * 1.5));
    float sheen = mix(0.5, 0.35 + 0.85 * rays * rays, calm);
    a += body * sheen * (k == 0 ? 0.55 : 0.2 + 0.4 * u_density);
  }
  // The hero ribbon: its foot folds across the window between 0.62 and 0.76, light hangs above it.
  float fold = 0.69 + 0.045 * sin(x * 1.9 + t * 1.3 + 0.6) + 0.025 * sin(x * 4.7 - t * 0.9)
    + 0.04 * (fbm(vec2(x * 0.9, t * 0.5 + 3.0)) - 0.5);
  float d = fold - uv.y;
  float hrays = fbm(vec2(x * 9.0 + 0.6 * sin(uv.y * 6.0 + t * 2.0) + t * 1.4, t * 0.5 + 9.0));
  // Broad folds (survive the frosted column) under fine rays (softened in it).
  float folds = 0.6 + 0.4 * sin(x * 7.0 + 2.0 * fbm(vec2(x * 2.0, t)) + t * 2.2);
  float rise = smoothstep(-0.006, 0.012, d) * exp(-max(d, 0.0) * 3.2);
  float foot = exp(-abs(d) * 70.0);
  float hero = rise * folds * mix(0.75, 0.45 + 0.9 * hrays * hrays, calm) + foot * mix(0.35, 0.6, calm);
  a += hero * (0.9 + 0.35 * u_density);
  a *= 0.45 + 0.55 * u_density;
  float s = hash(cell);
  float star = step(0.996, s) * (0.5 + 0.5 * sin(u_time * (1.0 + s * 3.0) + s * 40.0)) * (1.0 - smoothstep(0.3, 0.6, uv.y));
  l += (a * 0.7 * mix(0.85, 1.0, calm) + star * 0.5 * calm) * ink;
  float ridge = 0.87 + 0.03 * sin(x * 2.3 + 1.0) + 0.02 * sin(x * 5.1);
  // The ridge catches the ribbon's light along its crest.
  if (uv.y > ridge) l = 0.03 + 0.04 * (uv.y - ridge) + 0.12 * (ink - 1.0) + 0.1 * ink * exp(-(uv.y - ridge) * 60.0) * mix(0.5, 1.0, calm);
  gl_FragColor = vec4(dither(l, cell), 1.0);
}`,
}
