import type { AnimScene } from '../types'

/** A living contour map in hex halftone dots: dot size is elevation, contour lines glow. */
export const topo: AnimScene = {
  id: 'topo',
  sizeLabel: 'Dot pitch',
  sizeRange: [4, 18],
  dither: false,
  lowres: false,
  defaults: { speed: 1, density: 0.5, size: 7, levels: 5, dither: 'bayer', calm: 0.45 },
  frag: `
void main() {
  vec2 f = fragPx();
  float c = u_cell;
  float rh = c * 0.8660254;
  float row = floor(f.y / rh);
  float off = mod(row, 2.0) * 0.5 * c;
  vec2 ctr = vec2((floor((f.x - off) / c) + 0.5) * c + off, (row + 0.5) * rh);
  float calm = calmAt(ctr.x);
  vec2 uv = ctr / u_res.y;
  float t = u_time * 0.03;
  float h = fbm(uv * 2.2 + vec2(t, -t * 0.6)) * 0.7 + vnoise(uv * 4.1 - vec2(t * 0.7, t * 0.2)) * 0.3;
  float k = fract(h * (5.0 + 6.0 * u_density));
  float line = 1.0 - smoothstep(0.0, 0.1, min(k, 1.0 - k));
  float r = c * 0.46 * mix(0.2, 1.0, h) * mix(0.5, 1.0, calm);
  float a = 1.0 - smoothstep(r - 0.75, r + 0.75, length(f - ctr));
  float lv = mix(0.25, 0.6, h);
  if (line > 0.5) lv = mix(0.85, 1.0, h);
  lv *= mix(0.55, 1.0, calm);
  gl_FragColor = vec4(mix(u_pal[0], ramp(lv), a), 1.0);
}`,
}
