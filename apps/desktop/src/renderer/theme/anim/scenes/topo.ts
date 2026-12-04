import type { AnimScene } from '../types'

/**
 * A living contour map in hex halftone dots: dot size is elevation, contour lines glow, and the
 * ground between the lines steps darker with height, like a shaded relief map.
 */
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
  float ink = inkK();
  float r = c * 0.46 * mix(0.25, 1.0, h) * mix(0.7, 1.0, calm);
  // Clear of the top 12 px (the strip above the panels), fading in below it.
  float top = smoothstep(0.0, 12.0 * u_dpr, f.y);
  float a = (1.0 - smoothstep(r - 0.75, r + 0.75, length(f - ctr))) * top;
  float lv = mix(0.25, 0.6, h) * mix(1.0, 1.4, ink - 1.0);
  if (line > 0.5) lv = mix(0.85, 1.0, h);
  lv *= mix(0.6, 1.0, calm);
  float steps = floor(h * (5.0 + 6.0 * u_density)) / (5.0 + 6.0 * u_density);
  float fill = (0.04 + 0.16 * steps) * (ink - 0.4) * (ink - 0.4) * mix(0.7, 1.0, calm) * top;
  vec3 bg = mix(u_pal[0], u_pal[1], clamp(fill * float(u_levels - 1), 0.0, 1.0));
  gl_FragColor = vec4(mix(bg, ramp(lv), a), 1.0);
}`,
}
