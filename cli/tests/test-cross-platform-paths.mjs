import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assertIntakePath, assertIntakePathSync } from '../../dist/core/catalog/entry-intake-state.js'
import { loadEntryEditPolicySync } from '../../dist/core/catalog/entry-edit-policy.js'
import { openComponentRelationReader } from '../../dist/core/graph/component-relations-reader.js'

const temp = await fs.mkdtemp(path.join(tmpdir(), 'sagemed path test '))
try {
  const realDir = path.join(temp, 'real')
  const targetFile = path.join(realDir, 'sample.json')
  await fs.mkdir(realDir, { recursive: true })
  await fs.writeFile(targetFile, '{"ok":true}\n', 'utf8')

  // 1. Regular paths pass both async and sync checks (including macOS /var -> /private/var).
  await assertIntakePath(targetFile)
  assertIntakePathSync(targetFile)
  const emptyPolicy = loadEntryEditPolicySync(path.join(realDir, 'missing-edits.json'))
  assert.deepEqual(emptyPolicy.entries, [])

  // 2. Directory junctions/symlinks in the ancestor chain must still be rejected.
  const linkDir = path.join(temp, 'linked')
  await fs.symlink(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
  const linkedFile = path.join(linkDir, 'sample.json')
  await assert.rejects(
    () => assertIntakePath(linkedFile, 'custom symlink rejection'),
    /custom symlink rejection/,
  )
  assert.throws(
    () => assertIntakePathSync(linkedFile, 'Entry policy refuses symlinks'),
    /Entry policy refuses symlinks/,
  )
  assert.throws(
    () => loadEntryEditPolicySync(linkedFile),
    /Entry policy refuses symlinks/,
  )

  // 3. Windows 8.3 short paths (such as C:\Users\RUNNER~1\... on GitHub Actions) must NOT be misclassified as symlinks.
  const registry = { implementations: [], capabilities: [], relations: [] }
  await fs.writeFile(path.join(realDir, 'component-relations.json'), '{}', 'utf8')
  const symlinkRel = path.join(linkDir, 'component-relations.json')
  await assert.rejects(
    () => openComponentRelationReader(registry, symlinkRel),
    /component relation publication must use regular files without symlinks/,
  )
  if (process.platform === 'win32') {
    const shortTemp = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${temp.replace(/'/g, "''")}').ShortPath`],
      { encoding: 'utf8' },
    ).trim()
    if (shortTemp && shortTemp.toLowerCase() !== temp.toLowerCase()) {
      const shortFile = path.join(shortTemp, 'real', 'sample.json')
      await assertIntakePath(shortFile)
      assertIntakePathSync(shortFile)
      const shortRel = path.join(shortTemp, 'real', 'component-relations.json')
      // Reading an existing file through an 8.3 short path must pass the symlink check and reach the missing activation/audit check (ENOENT).
      await assert.rejects(
        () => openComponentRelationReader(registry, shortRel),
        error => error?.code === 'ENOENT' && !/without symlinks/i.test(String(error?.message ?? '')),
      )
    }
  }

  console.log('PASS test-cross-platform-paths')
} finally {
  await fs.rm(temp, { recursive: true, force: true })
}
