import type { AnimScene } from '../types'

/** Pixel-art night sea: three parallax star layers, moon, drifting clouds, waves and sparkles. */
export const nightSea: AnimScene = {
  id: 'night-sea',
  sizeLabel: 'Pixel size',
  sizeRange: [2, 10],
  dither: true,
  lowres: true,
  defaults: { speed: 1, density: 0.5, size: 4, levels: 6, dither: 'bayer', calm: 0.45 },
  frag: `
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_pixel);
  vec2 res = floor(u_res / u_pixel);
  float calm = calmAt((cell.x + 0.5) * u_pixel);
  float t = u_time;
  float hz = floor(res.y * 0.56);
  vec2 moon = vec2(floor(res.x * 0.78), floor(res.y * 0.2));
  float mr = max(3.0, floor(res.y * 0.05));
  float l;
  if (cell.y < hz) {
    float g = cell.y / hz;
    l = 0.05 + 0.24 * g * g;
    for (int k = 0; k < 3; k++) {
      float fk = float(k);
      vec2 c = vec2(cell.x + floor(t * (0.5 + fk * 1.1)), cell.y + fk * 131.0);
      float s = hash(c);
      if (s > 1.0 - (0.002 + 0.003 * fk) * (0.3 + 1.4 * u_density)) {
        float tw = 0.6 + 0.4 * sin(t * 2.0 + s * 90.0);
        l = max(l, (0.35 + fk * 0.22) * tw * mix(0.35, 1.0, calm));
      }
    }
    float dm = length(cell - moon);
    if (dm < mr) l = hash(floor(cell / 2.0)) < 0.18 ? 0.74 : 0.92;
    else l += 0.14 * exp(-(dm - mr) / (mr * 1.4));
    float cl = vnoise(vec2((cell.x + t * 1.2) / 30.0, cell.y / 3.5));
    if (cl > 0.7 && cell.y > hz * 0.15 && cell.y < hz * 0.7) l = mix(l, 0.2, 0.85);
  } else {
    float row = cell.y - hz;
    float d = row / max(res.y - hz, 1.0);
    float band = vnoise(vec2((cell.x + t * (1.5 + 5.0 * d) * (mod(row, 2.0) * 2.0 - 1.0)) / (5.0 + 22.0 * d), row * 0.7));
    float path = 1.0 - smoothstep(mr * (0.4 + 2.0 * d), mr * (0.9 + 4.0 * d), abs(cell.x - moon.x));
    l = 0.07 + 0.12 * d;
    if (band > 0.62) l += (0.1 + 0.4 * path) * calm;
    float sp = hash(cell + floor(t * 3.0 + hash(cell) * 3.0) * 7.1);
    if (sp > 1.0 - (0.004 + 0.06 * path) * (0.3 + u_density) * calm) l = 0.95;
  }
  gl_FragColor = vec4(dither(l, cell), 1.0);
}`,
}
