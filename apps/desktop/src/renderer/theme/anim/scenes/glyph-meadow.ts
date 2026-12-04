import type { AnimScene } from '../types'

/**
 * A field of | / \ blades over rolling hills under a low glow in the sky: a far ridge, and the
 * hero, a near hill whose crest rolls through the lower middle of the window (under the chat
 * column), the ground deepening toward the front. Gusts sweep across as lit bands that flatten the
 * blades; a few flowers.
 */
export const glyphMeadow: AnimScene = {
  id: 'glyph-meadow',
  sizeLabel: 'Cell size',
  sizeRange: [8, 28],
  dither: false,
  lowres: false,
  charset: " .,'|/\\-*",
  defaults: { speed: 1, density: 0.75, size: 13, levels: 5, dither: 'bayer', calm: 0.4 },
  frag: `
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_cell);
  vec2 local = fract(f / u_cell);
  vec2 p = (cell + 0.5) * u_cell;
  vec2 uv = p / u_res.y;
  vec2 fu = f / u_res.y;
  float t = u_time;
  float calm = calmAt(p.x);
  float ink = inkK();
  float light = (ink - 1.0) / 0.7;
  // A far ridge, and the near hill's crest rising through the lower middle.
  float cx = u_col.x / u_res.y;
  float r1 = 0.44 + 0.05 * sin(fu.x * 1.6 + 0.8) + 0.025 * sin(fu.x * 4.3 + 2.0);
  float r2 = 0.7 + 0.06 * sin(fu.x * 1.3 + 3.1) + 0.02 * sin(fu.x * 3.7) - 0.07 * exp(-pow((fu.x - cx) * 1.8, 2.0));
  float far = smoothstep(r1 - 0.003, r1 + 0.003, fu.y);
  float near = smoothstep(r2 - 0.003, r2 + 0.003, fu.y);
  float hill = max(far * 0.5, near);
  float gust = smoothstep(0.35, 0.8, fbm(vec2(uv.x * 2.2 - t * 0.35, uv.y * 3.0 + t * 0.05)));
  // Ground tone: the sky faint, the far ridge a soft green, the near hill deeper toward the front,
  // gusts sweeping across it as lit bands; it reads through the frosted column.
  float ground = far * (0.18 + 0.08 * smoothstep(r1, r1 + 0.3, fu.y)) + near * (0.32 + 0.3 * smoothstep(r2, 1.0, fu.y));
  // A low glow in the sky behind the far ridge, over the middle, so the ridges stand out against it.
  vec2 gq = (fu - vec2(cx, r1)) / vec2(0.6, 0.26);
  float glow = exp(-dot(gq, gq)) * (1.0 - far);
  float shade = (0.06 + 0.55 * glow) * smoothstep(0.08, r1, fu.y) + ground * (0.7 + 0.8 * gust) * mix(0.85, 1.0, calm);
  shade = clamp(shade * mix(2.0, 2.2, light), 0.0, 1.5);
  // Past the first step the glow and the lit ground lean on toward the accent.
  vec3 bg = shade < 1.0 ? mix(u_pal[0], u_pal[1], shade) : mix(u_pal[1], u_pal[2], (shade - 1.0) * 0.6);
  float depth = max(uv.y, 0.25 + 0.75 * hill);
  float h = hash(cell);
  float sway = sin(t * 1.6 + uv.x * 3.0 + h * 6.28) * 0.25;
  float lean = gust * 1.2 * calm + sway * mix(0.4, 1.0, calm);
  float present = step(hash(cell.yx + 3.1), u_density * mix(0.3, 1.0, depth) * mix(0.45, 1.0, calm));
  float gi = 0.0;
  float lv = (0.25 + 0.3 * depth + 0.35 * gust * calm) * mix(1.0, 1.5, light);
  if (present > 0.5) {
    if (lean > 0.85) gi = 7.0;
    else if (lean > 0.3) gi = 5.0;
    else if (lean < -0.3) gi = 6.0;
    else gi = h < 0.3 ? (h < 0.15 ? 2.0 : 3.0) : 4.0;
    if (hash(cell + 7.7) > 0.985 && calm > 0.9 && hill > 0.4) { gi = 8.0; lv = 1.0; }
  } else if (h < 0.08) {
    gi = 1.0; lv = 0.15;
  }
  // The grass tips along each crest catch the light.
  float tip = max(exp(-abs(fu.y - r1) * 260.0) * 0.6, exp(-abs(fu.y - r2) * 200.0));
  if (tip > 0.4 && hash(cell + 2.3) < 0.75) { gi = h < 0.5 ? 3.0 : 2.0; lv = max(lv, 0.75 * mix(1.0, 1.2, light)); }
  lv *= mix(0.65, 1.0, calm);
  gl_FragColor = vec4(topFade(mix(bg, ramp(lv), glyph(gi, local)), f), 1.0);
}`,
}
