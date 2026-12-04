import type { ShellLook } from './look'

/**
 * Background effects: one WebGL fragment shader over the background picture or scene (never the
 * UI). Dither (ordered Bayer 8x8, or an interleaved-noise threshold that reads like error
 * diffusion), ASCII glyphs from a charset atlas, pixelate and CRT. The backdrop calls `render`
 * once for a still picture and on its throttled clock for scenes or animated glyphs.
 */

const VERT = `
attribute vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }
`

const FRAG = `
precision mediump float;
uniform sampler2D u_src;
uniform sampler2D u_atlas;
uniform vec2 u_res;
uniform int u_mode;
uniform float u_pixel;
uniform float u_time;
uniform int u_dmode;
uniform int u_levels;
uniform vec3 u_pal[8];
uniform float u_cell;
uniform float u_glyphs;
uniform int u_color;
uniform int u_animate;
uniform int u_invert;
uniform vec3 u_fg;
uniform vec3 u_bg;
uniform float u_scan;

float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec3 src(vec2 px) { return texture2D(u_src, clamp(px, vec2(0.5), u_res - 0.5) / u_res).rgb; }
float bayer2(vec2 a) { a = floor(a); return fract(a.x / 2.0 + a.y * a.y * 0.75); }
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float bayer8(vec2 a) { return bayer4(0.5 * a) * 0.25 + bayer2(a); }
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

void main() {
  vec2 frag = vec2(gl_FragCoord.x, u_res.y - gl_FragCoord.y);
  vec3 col;
  if (u_mode == 1) {
    vec2 cell = floor(frag / u_pixel);
    float l = luma(src((cell + 0.5) * u_pixel));
    float t = (u_dmode == 0 ? bayer8(cell) : ign(cell)) - 0.5;
    float n = float(u_levels);
    float v = clamp(l + t / (n - 1.0), 0.0, 1.0);
    float idx = floor(v * (n - 1.0) + 0.5);
    col = u_pal[0];
    for (int i = 1; i < 8; i++) { if (float(i) == idx) col = u_pal[i]; }
  } else if (u_mode == 2) {
    vec2 cell = floor(frag / u_cell);
    vec3 c = src((cell + 0.5) * u_cell);
    // Stretched, so mid-dark art still reaches the denser glyphs.
    float l = smoothstep(0.02, 0.7, luma(c));
    if (u_invert == 1) l = 1.0 - l;
    float gi = floor(l * (u_glyphs - 1.0) + 0.5);
    if (u_animate == 1 && gi > 0.0) {
      float h = hash(cell);
      float flick = step(0.93, fract(h * 7.31 + u_time * (0.15 + h * 0.2)));
      gi = mod(gi + flick * (1.0 + floor(h * 3.0)), u_glyphs - 1.0) + 1.0;
    }
    vec2 local = fract(frag / u_cell);
    float a = texture2D(u_atlas, vec2((gi + local.x) / u_glyphs, local.y)).a;
    vec3 fg = u_color == 1 ? min(c * 1.7 + 0.14, 1.0) : u_fg;
    col = mix(u_bg + c * 0.06, fg, a);
  } else {
    vec2 px = u_pixel > 1.0 ? (floor(frag / u_pixel) + 0.5) * u_pixel : frag;
    if (u_mode == 4) {
      col = vec3(src(px + vec2(1.0, 0.0)).r, src(px).g, src(px - vec2(1.0, 0.0)).b);
      float line = 0.5 + 0.5 * sin(frag.y * 3.14159 / 1.5);
      col *= 1.0 - u_scan * 0.45 * line;
      vec2 q = frag / u_res - 0.5;
      col *= 1.0 - dot(q, q) * 0.9;
      col *= 1.0 + u_scan * 0.12;
    } else {
      col = src(px);
    }
  }
  gl_FragColor = vec4(col, 1.0);
}
`

const MODES = { none: 0, dither: 1, ascii: 2, pixelate: 3, crt: 4 } as const

/** What the shader needs besides the look: the scheme's colors and the accent, resolved. */
export interface EffectColors {
  accent: string
  text: string
  body: string
}

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}
const lumaOf = ([r, g, b]: [number, number, number]): number => 0.299 * r + 0.587 * g + 0.114 * b

/** The dither palette, darkest first: a ramp through the accent, grey, or his own colors. */
export function ditherPalette(look: ShellLook, accent: string): [number, number, number][] {
  const d = look.effect.dither
  if (d.palette === 'custom') return d.colors.map(rgb).sort((a, b) => lumaOf(a) - lumaOf(b))
  const n = d.levels
  const mid = d.palette === 'mono' ? ([0.5, 0.5, 0.5] as const) : rgb(accent)
  return Array.from({ length: n }, (_, i) => {
    const t = n === 1 ? 0 : i / (n - 1)
    // Black to the middle color to white: the accent sits at the ramp's center.
    return mid.map((m) =>
      t < 0.5 ? 0.04 + (m - 0.04) * (t * 2) : m + (0.97 - m) * ((t - 0.5) * 2),
    ) as [number, number, number]
  })
}

function glyphAtlas(charset: string, cell: number): HTMLCanvasElement {
  const glyphs = [...charset]
  const c = document.createElement('canvas')
  const px = Math.max(8, cell * 2)
  c.width = px * glyphs.length
  c.height = px
  const g = c.getContext('2d')!
  g.fillStyle = '#fff'
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.font = `600 ${Math.round(px * 0.9)}px "IBM Plex Mono", ui-monospace, Menlo, monospace`
  glyphs.forEach((ch, i) => g.fillText(ch, i * px + px / 2, px / 2 + px * 0.04))
  return c
}

export class EffectRenderer {
  private gl: WebGLRenderingContext
  private program: WebGLProgram
  private src: WebGLTexture
  private atlas: WebGLTexture
  private atlasKey = ''
  private uniforms = new Map<string, WebGLUniformLocation | null>()

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      powerPreference: 'low-power',
      preserveDrawingBuffer: true,
    })
    if (!gl) throw new Error('WebGL is unavailable')
    this.gl = gl
    const compile = (type: number, text: string): WebGLShader => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, text)
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
        throw new Error(gl.getShaderInfoLog(s) ?? '')
      return s
    }
    const program = gl.createProgram()!
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERT))
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAG))
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) ?? '')
    }
    gl.useProgram(program)
    this.program = program
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    const loc = gl.getAttribLocation(program, 'a_pos')
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
    this.src = this.texture()
    this.atlas = this.texture()
    gl.uniform1i(this.u('u_src'), 0)
    gl.uniform1i(this.u('u_atlas'), 1)
  }

  private texture(): WebGLTexture {
    const gl = this.gl
    const t = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    return t
  }

  private u(name: string): WebGLUniformLocation | null {
    if (!this.uniforms.has(name))
      this.uniforms.set(name, this.gl.getUniformLocation(this.program, name))
    return this.uniforms.get(name)!
  }

  /** Draws `source` (already fitted to the canvas size) through the look's effect. */
  render(source: TexImageSource, look: ShellLook, colors: EffectColors, time: number): void {
    const gl = this.gl
    const { width, height } = gl.canvas
    const fx = look.effect
    gl.viewport(0, 0, width, height)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.src)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, source)
    if (fx.kind === 'ascii') {
      const key = `${fx.ascii.charset}|${fx.ascii.cell}`
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, this.atlas)
      if (key !== this.atlasKey) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          glyphAtlas(fx.ascii.charset, fx.ascii.cell),
        )
        this.atlasKey = key
      }
    }
    const fg = rgb(colors.text)
    const bg = rgb(colors.body)
    gl.uniform2f(this.u('u_res'), width, height)
    gl.uniform1i(this.u('u_mode'), MODES[fx.kind])
    gl.uniform1f(this.u('u_pixel'), fx.kind === 'crt' ? Math.max(1, fx.pixel - 1) : fx.pixel)
    gl.uniform1f(this.u('u_time'), time)
    gl.uniform1i(this.u('u_dmode'), fx.dither.mode === 'bayer' ? 0 : 1)
    const palette = ditherPalette(look, colors.accent)
    gl.uniform1i(this.u('u_levels'), palette.length)
    const flat = new Float32Array(24)
    palette.forEach((c, i) => flat.set(c, i * 3))
    gl.uniform3fv(this.u('u_pal'), flat)
    gl.uniform1f(this.u('u_cell'), fx.ascii.cell)
    gl.uniform1f(this.u('u_glyphs'), [...fx.ascii.charset].length)
    gl.uniform1i(this.u('u_color'), fx.ascii.color ? 1 : 0)
    gl.uniform1i(this.u('u_animate'), fx.ascii.animate ? 1 : 0)
    gl.uniform1i(this.u('u_invert'), lumaOf(bg) > lumaOf(fg) ? 1 : 0)
    gl.uniform3f(this.u('u_fg'), ...fg)
    gl.uniform3f(this.u('u_bg'), ...bg)
    gl.uniform1f(this.u('u_scan'), fx.crt.scanlines)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }
}
