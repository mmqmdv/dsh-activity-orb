import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

test('manifest targets the verified DSH 0.4 runtime', () => {
  assert.equal(manifest.version, '1.1.0')
  assert.equal(manifest.engines.dsh, '^0.4.0-rc.1')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.main, 'index.js')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
})

test('packed runtime files exist and include the reducer module', () => {
  const required = [
    'index.js',
    'src/state.js',
    'native/orb.ps1',
    'cordis.patch.yml',
    'locale/zh.json',
    'locale/en.json',
    'icon.svg',
    'README.md',
  ]
  for (const relative of required) {
    assert.ok(statSync(join(root, relative)).isFile(), relative)
  }
  assert.ok(manifest.files.includes('src'))
  for (const relative of ['index.js', 'src', 'native/orb.ps1', 'native/images', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md']) {
    assert.ok(manifest.files.includes(relative), `files missing ${relative}`)
  }
  for (const face of ['think', 'running', 'wait', 'error', 'done', 'idle', 'offline']) {
    assert.ok(statSync(join(root, 'native', 'images', `${face}.png`)).size > 0, face)
  }
})

test('orb.ps1 stays ASCII-only for Windows PowerShell 5.1', () => {
  const bytes = readFileSync(join(root, 'native', 'orb.ps1'))
  assert.equal(bytes.some((byte) => byte > 0x7f), false)
})
