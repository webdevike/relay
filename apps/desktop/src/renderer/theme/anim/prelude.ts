/**
 * The shared fragment prelude every animated scene's `main()` follows. Uniform names and the
 * dither and glyph helpers mirror the effect pass (theme/effects.ts: u_res, u_time, u_pixel,
 * u_cell, u_dmode, u_levels, u_pal[8], u_atlas, u_glyphs). Besides: u_density, u_calm and u_col
 * (the calm column behind the chat), u_noise (64x64 blue noise), and u_rip[8] / u_obj[8] /
 * u_obj2[8], a scene's small CPU-driven state (ripples, swimmers).
 */

export const VERT = `
attribute vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }
`

export const PRELUDE = `
precision highp float;
uniform vec2 u_res;
uniform float u_time;
uniform float u_dpr;
uniform float u_pixel;
uniform float u_cell;
uniform float u_density;
uniform int u_levels;
uniform vec3 u_pal[8];
uniform int u_dmode;
uniform sampler2D u_noise;
uniform sampler2D u_atlas;
uniform float u_glyphs;
uniform vec2 u_col;
uniform float u_calm;
uniform vec3 u_rip[8];
uniform vec4 u_obj[8];
uniform vec4 u_obj2[8];

// Top-left origin, like the effect pass.
vec2 fragPx() { return vec2(gl_FragCoord.x, u_res.y - gl_FragCoord.y); }
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) {
  float s = 0.0; float a = 0.5;
  for (int i = 0; i < 3; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; }
  return s / 0.875;
}
float bayer2(vec2 a) { a = floor(a); return fract(a.x / 2.0 + a.y * a.y * 0.75); }
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float bayer8(vec2 a) { return bayer4(0.5 * a) * 0.25 + bayer2(a); }
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
float blue(vec2 cell) { return texture2D(u_noise, (mod(cell, 64.0) + 0.5) / 64.0).r; }
float threshold(vec2 cell) { return u_dmode == 0 ? bayer8(cell) : (u_dmode == 1 ? blue(cell) : ign(cell)); }
vec3 pal(float idx) { vec3 c = u_pal[0]; for (int i = 1; i < 8; i++) { if (float(i) == idx) c = u_pal[i]; } return c; }
// More ink in a light scheme (the quiet end is light): the same level reads fainter on a pale page.
float inkK() { return 1.0 + 0.7 * step(0.5, dot(u_pal[0], vec3(0.299, 0.587, 0.114))); }
// The deepest level a scheme draws: a light scheme stops at a deep green short of the near-black
// text color, so its strongest marks read as color rather than grey smudges.
float inkMax() { return 1.0 - 0.2 * (inkK() - 1.0) / 0.7; }
// The window's top band (tab strip and a text-layout chat header): the art and its noise fade in
// below it, so the strip's icons and the header's words sit on the page color, as glyph rain's.
float topBand(float y) { return smoothstep(36.0 * u_dpr, 96.0 * u_dpr, y); }
// Ordered dither of a 0..1 level into the palette (the effect pass's dither math), its noise scaled
// by amp, faded in below the top band.
vec3 ditherAmp(float l, vec2 cell, float amp) {
  float n = float(u_levels);
  float top = topBand(cell.y * u_pixel);
  float v = clamp(min(l, inkMax()) * top + amp * top * (threshold(cell) - 0.5) / (n - 1.0), 0.0, 1.0);
  return pal(floor(v * (n - 1.0) + 0.5));
}
vec3 dither(float l, vec2 cell) { return ditherAmp(l, cell, 1.0); }
vec3 ramp(float l) { float n = float(u_levels); return pal(floor(clamp(l, 0.0, inkMax()) * (n - 1.0) + 0.5)); }
// A glyph scene's color, faded to the page over the top band.
vec3 topFade(vec3 c, vec2 f) { return mix(u_pal[0], c, topBand(f.y)); }
// 0 in the middle of the chat column (scaled by u_calm), 1 outside it, feathered.
float calmAt(float x) {
  float side = smoothstep(u_col.y, u_col.y + 160.0 * u_dpr, abs(x - u_col.x));
  return mix(1.0 - u_calm, 1.0, side);
}
float glyph(float gi, vec2 local) { return texture2D(u_atlas, vec2((gi + local.x) / u_glyphs, local.y)).a; }
`
