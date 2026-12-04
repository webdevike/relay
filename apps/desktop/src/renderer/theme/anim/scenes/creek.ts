import type { AnimScene } from '../types'

/** A creek from above: water flows left to right between mossy banks, glints ride the current. */
export const creek: AnimScene = {
  id: 'creek',
  sizeLabel: 'Pixel size',
  sizeRange: [2, 12],
  dither: true,
  lowres: true,
  defaults: { speed: 1, density: 0.5, size: 3, levels: 4, dither: 'blue', calm: 0.4 },
  frag: `
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_pixel);
  vec2 p = (cell + 0.5) * u_pixel;
  vec2 uv = p / u_res.y;
  float t = u_time * 0.12;
  float calm = calmAt(p.x);
  float centre = 0.5 + 0.12 * sin(uv.x * 1.3 + 0.6);
  float width = 0.30 + 0.05 * sin(uv.x * 2.1 + 2.0);
  float bank = abs(uv.y - centre) / width;
  vec2 q = uv * vec2(2.2, 4.5);
  vec2 w = vec2(fbm(q + vec2(-t, 0.0)), fbm(q + vec2(5.2 - t * 0.8, 1.3)));
  float n = fbm(q * 1.6 + w * 1.4 + vec2(-t * 1.6, 0.0));
  float lines = pow(1.0 - abs(sin(n * 9.0)), 6.0);
  float ink = inkK();
  float water = 0.2 + (0.2 * n * mix(0.5, 1.0, calm) + lines * (0.12 + 0.4 * u_density) * mix(0.45, 1.0, calm)) * ink;
  float g = fbm(uv * vec2(30.0, 30.0));
  float land = 0.05 + 0.16 * g * ink;
  float l = mix(water, land, smoothstep(0.92, 1.08, bank));
  gl_FragColor = vec4(dither(l, cell), 1.0);
}`,
}
