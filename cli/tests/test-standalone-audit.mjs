import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { checkReleaseText, checkReleaseTree } from '../scripts/standalone-audit.mjs'
import { publicEvidenceText } from '../scripts/standalone-data.mjs'
import { runtimeDependencyFile } from '../scripts/release-staging.mjs'

test('standalone checks flag local paths and keys without printing sensitive values', () => {
  for (const value of [
    'C:\\Users\\sample\\Documents', 'D:/work/builds/sample', '/home/demo/project', '/Users/dev/source',
    '/mnt/disks/example/runs', 'sk-' + '0'.repeat(35), '-----BEGIN PRIVATE KEY-----',
  ]) {
    assert.throws(() => checkReleaseText('metadata.json', JSON.stringify({value})), error =>
      /Local build|Possible credential/.test(error.message) && !error.message.includes(value))
  }
  checkReleaseText('catalog.json', 'https://github.com/example/tools/issues/1')
  assert.equal(publicEvidenceText('QA: /mnt/disks/archive/users/test/status.json'), 'QA: [archived evidence]/status.json')
})

test('release audit checks compressed payloads, stray files and genuine runtime self-checks', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'standalone-audit-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const data = path.join(root, 'data')
  await mkdir(data)
  await writeFile(path.join(data, 'tests.mjs'), 'import test from "node:test"')
  await writeFile(path.join(data, 'cards.json.gz'), gzipSync('{"file":"/Users/demo/builds"}'))
  await assert.rejects(checkReleaseTree(root), /Local build/)
  await writeFile(path.join(data, 'cards.json.gz'), gzipSync('{}'))
  assert.equal((await checkReleaseTree(root)).length, 2)
  await writeFile(path.join(root, 'README.md'), '[details](../experiments/results.md)')
  await assert.rejects(checkReleaseTree(root), /Missing local link/)
  await writeFile(path.join(root, 'README.md'), '[details](data/tests.mjs)')
  for (const name of ['.env.local', '.npmrc', 'debug.log', 'sample.test.js', 'temporary.bak', 'key.pem']) {
    const file = path.join(data, name)
    await writeFile(file, '')
    await assert.rejects(checkReleaseTree(root), /Unexpected development/)
    await rm(file)
  }
})

test('standalone runtime keeps modules and license notices, drops dependency development material', () => {
  for (const [name, file] of [['fast-uri','.gitattributes'],['fast-uri','.github'],['fast-uri','test/uri.test.js'],['json-schema-traverse','spec'],
    ['pend','test.js'],['tar','dist/commonjs/index.js.map'],['yaml','index.d.ts'],['undici','scripts/strip-comments.js']])
    assert.equal(runtimeDependencyFile(name, file), false)
  for (const [name, file] of [['pend','index.js'],['yaml','dist/test-events.js'],['tar','LICENSE.md'],['undici','NOTICE']])
    assert.equal(runtimeDependencyFile(name, file), true)
})
