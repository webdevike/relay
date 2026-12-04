import type { AnimScene } from '../types'

/**
 * A creek from above: a stream winds left to right across the lower middle of the window (under
 * the chat column) between mossy banks; current lines and glints ride it, foam curls around a few
 * rocks. Blue-noise dither.
 */
export const creek: AnimScene = {
  id: 'creek',
  sizeLabel: 'Pixel size',
  sizeRange: [2, 12],
  dither: true,
  lowres: true,
  defaults: { speed: 1, density: 0.5, size: 3, levels: 4, dither: 'blue', calm: 0.4 },
  frag: `
float course(float x) { return 0.66 + 0.11 * sin(x * 2.3 + 1.0) + 0.035 * sin(x * 5.3 + 0.3); }
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_pixel);
  vec2 p = (cell + 0.5) * u_pixel;
  vec2 uv = p / u_res.y;
  float t = u_time * 0.12;
  float calm = calmAt(p.x);
  float ink = inkK();
  float cy = course(uv.x);
  // The stream's local direction, so its width and current follow the bends.
  float slope = (course(uv.x + 0.01) - cy) / 0.01;
  float hw = 0.075 + 0.022 * sin(uv.x * 3.1 + 2.0);
  float across = (uv.y - cy) / sqrt(1.0 + slope * slope);
  float bank = abs(across) / hw;
  // Current: warped noise stretched along the flow.
  vec2 q = vec2(uv.x * 2.6, across * 11.0);
  vec2 w = vec2(fbm(q + vec2(-t * 1.4, 0.0)), fbm(q + vec2(5.2 - t * 1.1, 1.3)));
  float n = fbm(q * 1.5 + w * 1.3 + vec2(-t * 2.0, 0.0));
  float lines = pow(1.0 - abs(sin(n * 9.0 + across * 20.0)), 6.0);
  float depth = 1.0 - bank * bank;
  float water = 0.26 + (0.1 * depth + 0.1 * n * mix(0.6, 1.0, calm) + lines * (0.12 + 0.3 * u_density) * mix(0.5, 1.0, calm)) * ink;
  // Rocks mid-stream: foam piles on their upstream side, a wake trails downstream.
  float rock = 0.0;
  for (int k = 0; k < 4; k++) {
    float fk = float(k);
    float rx = 0.3 + fk * 0.48 + 0.05 * sin(fk * 3.7);
    vec2 rc = vec2(rx, course(rx) + (mod(fk, 2.0) * 2.0 - 1.0) * (0.25 + 0.1 * fk) * 0.08);
    float rr = 0.012 + 0.006 * hash(vec2(fk, 2.0));
    vec2 dv = uv - rc;
    float dl = length(dv);
    if (dl < rr) rock = 1.0 - dl / rr;
    float foam = exp(-max(dl - rr, 0.0) * 260.0) * smoothstep(0.2, -0.6, dv.x / max(dl, 1e-4));
    float wake = step(0.0, dv.x) * exp(-dv.x * 18.0) * exp(-pow(abs(dv.y) - rr * (0.6 + dv.x * 6.0), 2.0) * 90000.0);
    water += (0.5 * foam + 0.35 * wake * (0.6 + 0.4 * sin(dv.x * 140.0 - t * 40.0))) * ink * mix(0.6, 1.0, calm);
  }
  float g = fbm(uv * 30.0);
  float moss = fbm(uv * 3.0 + 4.0);
  float land = 0.04 + (0.07 * moss + 0.13 * g) * ink;
  // A pale rim of sand and wet stone where the water meets the moss.
  float rim = exp(-pow((bank - 1.02) * 9.0, 2.0)) * (0.14 + 0.06 * g) * ink;
  float l = mix(water, land, smoothstep(0.94, 1.06, bank)) + rim;
  if (rock > 0.0) l = 0.08 + 0.18 * rock * ink;
  float glint = step(0.985, hash(cell + floor(t * 12.0 + hash(cell.yx) * 4.0))) * lines * step(bank, 0.9) * calm;
  l = max(l, glint);
  gl_FragColor = vec4(dither(l, cell), 1.0);
}`,
}
