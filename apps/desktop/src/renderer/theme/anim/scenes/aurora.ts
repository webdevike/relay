import type { AnimScene } from '../types'

/** Two aurora curtains drift over a dark ridge; stars twinkle above. Ordered dither. */
export const aurora: AnimScene = {
  id: 'aurora',
  sizeLabel: 'Pixel size',
  sizeRange: [2, 12],
  dither: true,
  lowres: true,
  defaults: { speed: 1, density: 0.6, size: 4, levels: 5, dither: 'bayer', calm: 0.75 },
  frag: `
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_pixel);
  vec2 p = (cell + 0.5) * u_pixel;
  vec2 uv = p / u_res.y;
  float t = u_time * 0.06;
  float calm = calmAt(p.x);
  float x = uv.x;
  float l = 0.05 + 0.16 * smoothstep(0.1, 0.95, uv.y);
  float a = 0.0;
  for (int k = 0; k < 2; k++) {
    float fk = float(k);
    float edge = 0.42 + fk * 0.12 + 0.07 * sin(x * (1.7 + fk) + t * (1.1 - fk * 0.4) + fk * 2.0)
      + 0.06 * (fbm(vec2(x * 1.3 + fk * 7.0, t * 0.6)) - 0.5);
    float d = edge - uv.y;
    float rays = fbm(vec2(x * 14.0 + t * (0.8 + fk * 0.5) + fk * 3.0, t * 0.4));
    float body = smoothstep(-0.01, 0.025, d) * exp(-max(d, 0.0) * (5.0 - fk * 1.5));
    a += body * (0.35 + 0.85 * rays * rays) * (k == 0 ? 1.0 : 0.25 + 0.5 * u_density);
  }
  a *= 0.35 + 0.65 * u_density;
  float s = hash(cell);
  float star = step(0.996, s) * (0.5 + 0.5 * sin(u_time * (1.0 + s * 3.0) + s * 40.0)) * (1.0 - smoothstep(0.3, 0.7, uv.y));
  l += (a * 0.7 + star * 0.5) * calm;
  float ridge = 0.86 + 0.03 * sin(x * 2.3 + 1.0) + 0.02 * sin(x * 5.1);
  if (uv.y > ridge) l = 0.03 + 0.04 * (uv.y - ridge);
  gl_FragColor = vec4(dither(l, cell), 1.0);
}`,
}
