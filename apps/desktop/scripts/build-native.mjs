// Builds resources/native/float-panel.node from native/float-panel.m on macOS: the floating
// assistants' fix that keeps a click in their panel from bringing Relay to the front
// (src/main/float/native.ts). Other platforms have nothing to build. Skips an up-to-date build.
import { execFileSync } from 'node:child_process'
import { mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'native/float-panel.m')
const out = join(root, 'resources/native/float-panel.node')

const mtime = (file) => {
  try {
    return statSync(file).mtimeMs
  } catch {
    return -1
  }
}

if (
  process.platform === 'darwin' &&
  mtime(out) < Math.max(mtime(src), mtime(import.meta.filename))
) {
  mkdirSync(dirname(out), { recursive: true })
  execFileSync(
    'clang',
    [
      '-bundle',
      '-undefined',
      'dynamic_lookup',
      '-fobjc-arc',
      '-O2',
      '-framework',
      'AppKit',
      src,
      '-o',
      out,
    ],
    { stdio: 'inherit' },
  )
  process.stdout.write(`built ${out}\n`)
}
