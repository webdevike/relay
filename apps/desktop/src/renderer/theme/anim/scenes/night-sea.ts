import type { AnimScene } from '../types'

/**
 * Pixel-art night sea: three parallax star layers and drifting cloud wisps over a sea that rolls
 * across the whole window. The hero: a large moon resting on the horizon right of the middle, its
 * glitter road widening down across the lower middle of the window, under the chat column.
 */
export const nightSea: AnimScene = {
  id: 'night-sea',
  sizeLabel: 'Pixel size',
  sizeRange: [2, 10],
  dither: true,
  lowres: true,
  defaults: { speed: 1, density: 0.55, size: 4, levels: 6, dither: 'bayer', calm: 0.45 },
  frag: `
void main() {
  vec2 f = fragPx();
  vec2 cell = floor(f / u_pixel);
  vec2 res = floor(u_res / u_pixel);
  float calm = calmAt((cell.x + 0.5) * u_pixel);
  float ink = inkK();
  float light = ink - 1.0;
  float t = u_time;
  float hz = floor(res.y * 0.6);
  float mr = max(4.0, floor(res.y * 0.075));
  // On the horizon just past the chat column's right shoulder, clear of the words; its glitter
  // road widens back under the column.
  vec2 moon = vec2(floor(min(u_col.x + u_col.y + 170.0 * u_dpr, u_res.x * 0.8) / u_pixel), hz - floor(mr * 0.45));
  // The dither fades out over the right 18% (the Pinned rail and Files pane sit there).
  float amp = 1.0 - smoothstep(0.82, 1.0, cell.x / res.x);
  float l;
  if (cell.y < hz) {
    float g = cell.y / hz;
    l = 0.05 + (0.2 * g * g + 0.1 * smoothstep(0.7, 1.0, g)) * ink;
    for (int k = 0; k < 3; k++) {
      float fk = float(k);
      vec2 c = vec2(cell.x + floor(t * (0.5 + fk * 1.1)), cell.y + fk * 131.0);
      float s = hash(c);
      if (s > 1.0 - (0.002 + 0.003 * fk) * (0.3 + 1.4 * u_density)) {
        float tw = 0.6 + 0.4 * sin(t * 2.0 + s * 90.0);
        l = max(l, (0.35 + fk * 0.22) * tw * mix(0.35, 1.0, calm) * (1.0 - 0.6 * smoothstep(0.6, 0.95, g)));
      }
    }
    vec2 dv = cell - moon;
    float dm = length(dv);
    // The moon, flat (no dither): a pale disc with a brighter crescent rim on its lit side and two
    // soft maria; in a light scheme a light accent tint with a paler rim.
    if (dm < mr) {
      float rim = smoothstep(0.55, 0.95, length(dv / mr - vec2(0.28, 0.18)) );
      float mare = step(length(dv - vec2(-0.3, -0.25) * mr), 0.3 * mr) + step(length(dv - vec2(0.2, 0.3) * mr), 0.2 * mr);
      float lv = mix(0.78, 0.4, light / 0.7) - (mare > 0.5 ? mix(0.12, -0.08, light / 0.7) : 0.0);
      lv = mix(lv, mix(0.95, 0.22, light / 0.7), rim * step(mare, 0.5));
      gl_FragColor = vec4(ramp(mix(0.45, 1.0, mix(0.75, 1.0, calm)) * lv), 1.0);
      return;
    }
    l += (0.2 * exp(-(dm - mr) / (mr * 0.9)) + 0.08 * exp(-(dm - mr) / (mr * 4.0))) * ink;
    float cl = vnoise(vec2((cell.x + t * 1.2) / 30.0, cell.y / 3.5));
    if (cl > 0.72 && cell.y > hz * 0.12 && cell.y < hz * 0.6) l = mix(l, 0.18, 0.7);
  } else {
    float row = cell.y - hz;
    float d = row / max(res.y - hz, 1.0);
    // Perspective swells: rows bunch near the horizon and open toward the front.
    float z = 1.0 / (d + 0.06);
    float swell = 0.5 + 0.5 * sin(z * 5.0 - t * 0.8 + 0.8 * sin(cell.x * 0.015 + t * 0.2));
    float chop = vnoise(vec2((cell.x + t * (2.0 + 6.0 * d)) / (4.0 + 18.0 * d), z * 1.8));
    float horizon = exp(-d * 14.0);
    l = 0.07 + (0.1 * d + 0.07 * swell * (0.4 + d) + 0.18 * horizon) * ink;
    // The glitter road: broken bright dashes under the moon, widening toward the front; in the
    // calm column the dashes melt to a soft glow so words over it stay clear.
    float spread = abs(cell.x - moon.x) / (mr * (0.7 + 4.5 * d));
    float road = exp(-spread * spread * 1.6);
    float dash = smoothstep(0.5, 0.75, chop) * (0.6 + 0.4 * swell);
    l += road * ink * (0.16 + 0.3 * mix(0.55, dash, calm)) * mix(1.0, 0.75, light / 0.7);
    l += 0.05 * smoothstep(0.62, 0.8, chop) * ink * mix(0.4, 1.0, calm) * (1.0 - road);
    float sp = hash(cell + floor(t * 3.0 + hash(cell) * 3.0) * 7.1);
    if (sp > 1.0 - (0.003 + 0.05 * road) * (0.3 + u_density) * calm) l = 0.95;
    // Calmer water dithers softer, so no hard streaks run along the rows.
    amp *= 0.7;
  }
  gl_FragColor = vec4(ditherAmp(l, cell, amp), 1.0);
}`,
}
