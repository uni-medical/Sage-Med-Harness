// Smoke a standalone workbench archive without a DSH host or desktop profile.
// Usage: node scripts/smoke-standalone-package.mjs <standalone.tgz | output-directory>
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as tar from 'tar'
import { inspectArchive } from './release-staging.mjs'

const input = path.resolve(process.argv[2] ?? '')
assert(process.argv.length === 3, 'Usage: node scripts/smoke-standalone-package.mjs <standalone.tgz | output-directory>')
const info = await fs.stat(input)
let archive = input
if (info.isDirectory()) {
  const archives = (await fs.readdir(input, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith('.tgz'))
  assert.equal(archives.length, 1, `Expected exactly one standalone .tgz in ${input}`)
  archive = path.join(input, archives[0].name)
} else assert(info.isFile() && input.endsWith('.tgz'), 'Supply a standalone .tgz or its output directory')

const temporary = await fs.mkdtemp(path.join(tmpdir(), 'sagemed-standalone-smoke-'))
const home = path.join(temporary, 'home')
const extracted = path.join(temporary, 'archive')
try {
  await inspectArchive(archive, name => name === 'package' || name.startsWith('package/'))
  await fs.mkdir(extracted, { recursive: true })
  await tar.x({ file: archive, cwd: extracted, strict: true })
  const runtime = path.join(extracted, 'package', 'runtime', 'dsh-med')
  const required = [
    'dist/dsh-med.js', 'dist/authoring/create-cli.js', 'dist/install/index.js', 'dist/install/types.js', 'dist/install/shared.js',
    'dist/install/python.js', 'dist/install/github.js', 'dist/install/mcp.js', 'dist/install/cli.js',
    'dist/install/skill.js', 'dist/install/orchestrate.js',
  ]
  for (const file of required) assert((await fs.lstat(path.join(runtime, file))).isFile(), `Missing standalone runtime file: ${file}`)
  for (const dataFile of ['data/catalog-index.json', 'data/entry-index.json', 'data/search-index.json']) {
    const exists = await fs.lstat(path.join(runtime, dataFile)).then(s => s.isFile(), () => false)
      || await fs.lstat(path.join(runtime, dataFile + '.gz')).then(s => s.isFile(), () => false)
    assert(exists, `Missing standalone runtime data file: ${dataFile}[.gz]`)
  }
  const receipt = path.join(extracted, 'package', 'examples/generated/receipt.json')
  assert((await fs.lstat(receipt)).isFile(), 'Missing immutable generated Creator example')

  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:DSH_|SAGEMED|QINGNANG|MED_ECO|NODE_OPTIONS|NODE_PATH)/i.test(name)))
  Object.assign(env, { DSH_HOME: home, DSH_MED_USER_INVENTORY: path.join(home, 'inventory'), DSH_TEST_OFFLINE: '1', NO_COLOR: '1', CI: 'true' })
  const execute = args => {
    const result = spawnSync(process.execPath, [path.join(runtime, 'dist/dsh-med.js'), ...args], {
      cwd: runtime, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    })
    assert.equal(result.status, 0, `${args.join(' ')} failed: ${result.error?.message ?? result.stderr}`)
    return JSON.parse(result.stdout)
  }

  // No receipt directory exists yet. Listing is a normal empty state and must not create one.
  const installed = execute(['install', '--list', '--json'])
  assert.deepEqual(installed.components, [])
  assert.deepEqual(installed.unreadable, [])
  assert.equal(installed.dshHome, home)
  const history = execute(['create', 'history'])
  assert.deepEqual(history.sessions, [])

  const search = execute(['search', 'PubMed', '--limit', '5'])
  assert(search.queryId && Number.isInteger(search.total) && search.total > 0 && search.total <= 5)
  assert(Array.isArray(search.entries) && search.entries.length === search.total)
  assert.equal(new Set(search.entries.map(entry => entry.id)).size, search.entries.length)
  assert(search.entries.every(entry => entry.id && entry.name && entry.type))
  assert(search.entries.some(entry => /pubmed/i.test([entry.id, entry.name, entry.description, ...(entry.tags ?? [])].join(' '))))

  const firstId = search.entries[0].id
  const inspected = execute(['inspect', firstId, '--json'])
  assert(inspected.items?.length > 0, 'inspect failed in compact standalone runtime')
  const rels = execute(['neighbors', firstId, '--json'])
  assert(rels.implementation?.id === firstId || Array.isArray(rels.items), 'neighbors failed in compact standalone runtime')

  process.stdout.write(`${JSON.stringify({
    result: 'PASS', archive: path.basename(archive),
    sha256: createHash('sha256').update(await fs.readFile(archive)).digest('hex'),
    runtimeFiles: required.length, emptyInstallList: true, emptyCreateHistory: true, pubmedHits: search.total,
    hostRequired: false, configSupplied: false,
  }, null, 2)}\n`)
} finally {
  assert.equal(path.dirname(temporary), tmpdir())
  assert(path.basename(temporary).startsWith('sagemed-standalone-smoke-'))
  await fs.rm(temporary, { recursive: true, force: true })
}
