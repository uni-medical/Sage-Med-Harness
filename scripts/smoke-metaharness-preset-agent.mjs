// LOCKED: false
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

assert.equal(process.argv.length, 3, 'Usage: node scripts/smoke-metaharness-preset-agent.mjs <DSH runtime directory>')
const cli = fileURLToPath(new URL('../dist/dsh-med.js', import.meta.url))
const result = spawnSync(process.execPath, [cli, 'check', '--scope', 'metaharness', '--runtime', process.argv[2]], {
  stdio: 'inherit', windowsHide: true,
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
