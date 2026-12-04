import type { AnimScene } from '../types'

/**
 * A living contour map in hex halftone dots: dot size is elevation, contour lines glow, and the
 * ground between the lines steps darker with height, like a shaded relief map. The hero: a summit
 * under the lower middle of the window (the chat column), its terraces stepping up in rings.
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
  // The summit: a broad, slightly lopsided hill whose peak drifts a little around the lower middle.
  vec2 peak = vec2(u_col.x / u_res.y + 0.08 * sin(t * 3.0), 0.68 + 0.03 * cos(t * 2.3));
  vec2 dp = (uv - peak) * vec2(0.75, 1.1);
  float hill = exp(-dot(dp, dp) / 0.11);
  h = clamp(mix(h * 0.8, 0.97, hill) + 0.05 * (vnoise(uv * 6.0 + t) - 0.5) * hill, 0.0, 1.0);
  float bands = 5.0 + 6.0 * u_density;
  float k = fract(h * bands);
  float line = 1.0 - smoothstep(0.0, 0.1, min(k, 1.0 - k));
  float ink = inkK();
  float r = c * 0.46 * mix(0.25, 1.0, h) * mix(0.7, 1.0, calm);
  // Clear of the window's top band, fading in below it.
  float top = topBand(f.y);
  float a = (1.0 - smoothstep(r - 0.75, r + 0.75, length(f - ctr))) * top;
  float lv = mix(0.25, 0.6, h) * mix(1.0, 1.4, ink - 1.0);
  if (line > 0.5) lv = mix(0.85, 1.0, h);
  lv *= mix(0.6, 1.0, calm);
  // Terraces: the ground between the lines steps darker with height, every other band a shade
  // apart (rings around the summit that read through the frosted column), over a body gradient.
  float band = floor(h * bands);
  float steps = band / bands;
  float alt = mod(band, 2.0) * (0.35 + 0.65 * hill);
  float fill = ((0.05 + 0.3 * steps * steps) * (ink - 0.4) * (ink - 0.4) + 0.2 * alt) * mix(0.85, 1.0, calm) * top + 0.05 * uv.y * top;
  vec3 bg = mix(u_pal[0], u_pal[1], clamp(fill * float(u_levels - 1), 0.0, 1.0));
  gl_FragColor = vec4(mix(bg, ramp(lv), a), 1.0);
}`,
}
