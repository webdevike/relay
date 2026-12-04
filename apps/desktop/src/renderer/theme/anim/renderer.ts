import { blueNoise } from './bluenoise'
import { PRELUDE, VERT } from './prelude'
import type { AnimScene, AnimUniforms } from './types'

/**
 * One WebGL1 context per canvas, one full-screen triangle, one program per scene, compiled the
 * first time that scene is asked for. No texture upload per frame: each scene computes its art in
 * the fragment shader, which keeps it well under a millisecond at 1440p. A cold scene compiles in
 * the GPU process while frames go on (KHR_parallel_shader_compile): `ready` says when it can draw,
 * so switching to it never blocks a frame on the compile.
 */

/** One row of glyph cells, white on transparent (as the effect pass's atlas). */
function glyphAtlas(charset: string, cell: number): HTMLCanvasElement {
  const glyphs = [...charset]
  const c = document.createElement('canvas')
  const px = Math.max(8, Math.round(cell * 2))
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

interface Program {
  prog: WebGLProgram
  aPos: number
  /** One setter per active uniform the scene's shader uses. */
  setters: ((u: AnimUniforms) => void)[]
}

export class AnimRenderer {
  private gl: WebGLRenderingContext
  private programs = new Map<string, Program>()
  /** Programs compiling, by scene id. */
  private compiling = new Map<string, WebGLProgram>()
  private parallel: { COMPLETION_STATUS_KHR: number } | null
  private noise: WebGLTexture
  private atlas: WebGLTexture
  private atlasKey = ''
  private pixel = new Uint8Array(4)

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'low-power',
      preserveDrawingBuffer: false,
    })
    if (!gl) throw new Error('WebGL is unavailable')
    this.gl = gl
    this.parallel = gl.getExtension('KHR_parallel_shader_compile') as {
      COMPLETION_STATUS_KHR: number
    } | null
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    this.noise = this.texture(gl.NEAREST)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.LUMINANCE,
      64,
      64,
      0,
      gl.LUMINANCE,
      gl.UNSIGNED_BYTE,
      blueNoise(),
    )
    this.atlas = this.texture(gl.LINEAR)
  }

  private texture(filter: number): WebGLTexture {
    const gl = this.gl
    const t = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
    return t
  }

  /** Starts compiling `scene`'s program (once); its status is read only when it is done. */
  private start(scene: AnimScene): WebGLProgram {
    const known = this.compiling.get(scene.id)
    if (known) return known
    const gl = this.gl
    const prog = gl.createProgram()!
    for (const [type, text] of [
      [gl.VERTEX_SHADER, VERT],
      [gl.FRAGMENT_SHADER, PRELUDE + scene.frag],
    ] as const) {
      const s = gl.createShader(type)!
      gl.shaderSource(s, text)
      gl.compileShader(s)
      gl.attachShader(prog, s)
    }
    gl.linkProgram(prog)
    this.compiling.set(scene.id, prog)
    return prog
  }

  /**
   * True once `scene` can draw without waiting on its compile: starts the compile the first time.
   * Without the parallel compile extension the compile finishes here, at once.
   */
  ready(scene: AnimScene): boolean {
    if (this.programs.has(scene.id)) return true
    const prog = this.start(scene)
    if (this.parallel && !this.gl.getProgramParameter(prog, this.parallel.COMPLETION_STATUS_KHR)) {
      return false
    }
    this.program(scene)
    return true
  }

  private program(scene: AnimScene): Program {
    const known = this.programs.get(scene.id)
    if (known) return known
    const gl = this.gl
    const prog = this.start(scene)
    this.compiling.delete(scene.id)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const logs = gl.getAttachedShaders(prog)?.map((s) => gl.getShaderInfoLog(s) ?? '') ?? []
      throw new Error(`${scene.id}: ${[gl.getProgramInfoLog(prog) ?? '', ...logs].join(' ')}`)
    }
    gl.useProgram(prog)
    // The samplers' units never change: noise on 0, the glyph atlas on 1.
    gl.uniform1i(gl.getUniformLocation(prog, 'u_noise'), 0)
    gl.uniform1i(gl.getUniformLocation(prog, 'u_atlas'), 1)
    const setters: Program['setters'] = []
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS) as number
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(prog, i)
      if (!info) continue
      const name = info.name.replace(/\[0\]$/, '') as keyof AnimUniforms
      const loc = gl.getUniformLocation(prog, info.name)
      const num = (u: AnimUniforms): number => u[name] as number
      const arr = (u: AnimUniforms): Float32Array => u[name] as Float32Array
      switch (info.type) {
        case gl.FLOAT:
          setters.push((u) => gl.uniform1f(loc, num(u)))
          break
        case gl.INT:
          setters.push((u) => gl.uniform1i(loc, num(u)))
          break
        case gl.FLOAT_VEC2:
          setters.push((u) => gl.uniform2fv(loc, arr(u)))
          break
        case gl.FLOAT_VEC3:
          setters.push((u) => gl.uniform3fv(loc, arr(u)))
          break
        case gl.FLOAT_VEC4:
          setters.push((u) => gl.uniform4fv(loc, arr(u)))
          break
      }
    }
    const p = { prog, aPos: gl.getAttribLocation(prog, 'a_pos'), setters }
    this.programs.set(scene.id, p)
    return p
  }

  /** Draws the scene over the whole canvas (or only its first pixel, for timing). */
  draw(scene: AnimScene, u: AnimUniforms, tiny = false): void {
    const gl = this.gl
    const p = this.program(scene)
    gl.useProgram(p.prog)
    gl.enableVertexAttribArray(p.aPos)
    gl.vertexAttribPointer(p.aPos, 2, gl.FLOAT, false, 0, 0)
    gl.viewport(0, 0, tiny ? 1 : gl.canvas.width, tiny ? 1 : gl.canvas.height)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.noise)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.atlas)
    if (scene.charset) {
      const key = `${scene.charset}|${u.u_cell}`
      if (key !== this.atlasKey) {
        const atlas = glyphAtlas(scene.charset, u.u_cell)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas)
        this.atlasKey = key
      }
    }
    for (const set of p.setters) set(u)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  /**
   * Draws and returns the frame's cost in ms: (draw + a 1-pixel readback, which waits for the
   * GPU) minus the same for a draw of one pixel, so the submit and readback round trip cancel.
   */
  timed(scene: AnimScene, u: AnimUniforms): number {
    const gl = this.gl
    let t0 = performance.now()
    this.draw(scene, u)
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.pixel)
    const full = performance.now() - t0
    t0 = performance.now()
    // Repaints that one pixel with the value it already has.
    this.draw(scene, u, true)
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.pixel)
    return Math.max(0, full - (performance.now() - t0))
  }
}
