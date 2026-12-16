import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs, {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename, join} from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {publishStandalone, verifyStandaloneChecksum} from '../scripts/release-staging.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sagemed-checksum-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const source = join(root, 'staged.tgz')
  const archive = join(root, 'sagemed-harness-0.1.5.tgz')
  await writeFile(source, 'candidate')
  return {source, archive, checksum: archive + '.sha256'}
}

test('standalone checksum binds the published filename and bytes before extraction', async t => {
  const {source, archive, checksum} = await fixture(t)
  const sha256 = createHash('sha256').update('candidate').digest('hex')
  assert.deepEqual(await verifyStandaloneChecksum(source), {sha256, checksumVerified: false})
  assert.deepEqual(await publishStandalone(source, archive), {archive, checksum, sha256})
  assert.equal(await readFile(checksum, 'utf8'), sha256 + '  ' + basename(archive) + '\n')
  assert.deepEqual(await verifyStandaloneChecksum(archive), {sha256, checksumVerified: true})
  await writeFile(archive, 'different candidate')
  await assert.rejects(verifyStandaloneChecksum(archive), /checksum or filename mismatch/)
  await writeFile(archive, 'candidate')
  await writeFile(checksum, sha256 + '  other.tgz\n')
  await assert.rejects(verifyStandaloneChecksum(archive), /checksum or filename mismatch/)
})

test('standalone publication preserves conflicting files and permits a retry from the same source', async t => {
  for (const collision of ['archive', 'checksum']) {
    const {source, archive, checksum} = await fixture(t)
    const [existing, absent] = collision === 'archive' ? [archive, checksum] : [checksum, archive]
    await writeFile(existing, 'prior release')
    await assert.rejects(publishStandalone(source, archive), {code: 'EEXIST'})
    assert.equal(await readFile(existing, 'utf8'), 'prior release')
    await assert.rejects(readFile(absent), {code: 'ENOENT'})
    await rm(existing)
    await publishStandalone(source, archive)
    assert.equal((await verifyStandaloneChecksum(archive)).checksumVerified, true)
    await assert.rejects(readFile(source + '.sha256'), {code: 'ENOENT'})
  }
})

test('standalone publication leaves an existing staging file intact', async t => {
  const {source, archive} = await fixture(t)
  const staged = source + '.sha256'
  await writeFile(staged, 'other build')
  await assert.rejects(publishStandalone(source, archive), {code: 'EEXIST'})
  assert.equal(await readFile(staged, 'utf8'), 'other build')
})

for (const replaced of [false, true]) {
  test(`archive link error survives a concurrent checksum ${replaced ? 'replacement' : 'removal'}`, async t => {
    const {source, archive, checksum} = await fixture(t)
    const failure = new Error('archive link failed')
    const link = fs.link
    t.mock.method(fs, 'link', async (from, to) => {
      if (to !== archive) return link(from, to)
      await rm(checksum)
      if (replaced) await writeFile(checksum, 'other build')
      throw failure
    })
    await assert.rejects(publishStandalone(source, archive), error => error === failure)
    if (replaced) assert.equal(await readFile(checksum, 'utf8'), 'other build')
    await assert.rejects(readFile(source + '.sha256'), {code: 'ENOENT'})
  })
}

test('strict standalone smoke rejects a missing checksum before inspecting the archive', async t => {
  const {source} = await fixture(t)
  const script = fileURLToPath(new URL('./smoke-standalone-package.mjs', import.meta.url))
  const smoke = spawnSync(process.execPath, [script, source, '--require-checksum'], {encoding: 'utf8', windowsHide: true})
  assert.equal(smoke.status, 1)
  assert.match(smoke.stderr, /Missing standalone checksum/)
})
