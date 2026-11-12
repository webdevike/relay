import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createConfigStore } from './config-store'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('config store file modes', () => {
  it('creates the directory 0700 and a secret file 0600 even under a permissive umask', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'config-store-'))
    roots.push(root)
    const dir = path.join(root, 'relay')
    const before = process.umask(0)
    try {
      const store = createConfigStore(dir)
      store.writeJson('remote.json', { secretHex: 'ab' }, 0o600)
    } finally {
      process.umask(before)
    }
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path.join(dir, 'remote.json')).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(dir)).toEqual(['remote.json'])
  })
})
