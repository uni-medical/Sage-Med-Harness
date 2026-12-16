import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { componentHome } from './component-home.js'
export { componentHome } from './component-home.js'
import { load } from 'js-yaml'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
// Match the native installer's file-count limit. Byte limits apply independently.
export const MAX_PORTABLE_FILES = 8192
const MAX_SKILL_BYTES = 12 * 1024 * 1024

export async function assertRegularSkillPath(path, directory = false, maxBytes = 2 * 1024 * 1024) {
  let cursor = resolve(path)
  while (true) {
    const s = await lstat(cursor)
    assert(!s.isSymbolicLink(), 'Skill import cannot follow symlinks or junctions')
    if (cursor === resolve(path)) assert(directory ? s.isDirectory() : s.isFile() && s.nlink === 1 && s.size <= maxBytes, 'Invalid or oversized Skill import file')
    const parent = dirname(cursor); if (parent === cursor) break; cursor = parent
  }
}
async function json(path) { await assertRegularSkillPath(path); return JSON.parse(await readFile(path, 'utf8')) }

function verifyManifest(content) {
  // Check the minimum DSH manifest requirements against the installed bytes,
  // after any reviewed CLI normalization. Native loading remains a run-time check.
  const match = /^---\r?\n([\s\S]*?)^---\r?$/m.exec(content)
  assert(match?.index === 0, 'Installed SKILL.md requires YAML frontmatter at the start of the file')
  let fields
  try {fields = load(match[1])} catch {throw new Error('Installed SKILL.md has invalid YAML frontmatter')}
  assert(fields && !Array.isArray(fields) && typeof fields === 'object'
    && Object.hasOwn(fields, 'name') && typeof fields.name === 'string' && fields.name.trim()
    && Object.hasOwn(fields, 'description') && typeof fields.description === 'string' && fields.description.trim(),
  'Installed SKILL.md frontmatter requires a name and description')
}

/** Snapshot the actual installer receipt and bytes. No Skill scripts are executed. */
export async function snapshotSkill(root, entryId, outcome) {
  assert(outcome.status === 'installed' && outcome.plan?.type === 'skill', 'Expected an installed Skill receipt')
  assert(/^skill-[a-f0-9]{24}$/.test(outcome.installationId), 'Invalid native Skill installation id')
  const home = componentHome(root, entryId)
  const receipt = await json(join(home, 'dsh-med', 'receipts', outcome.installationId + '.json'))
  assert(receipt.schemaVersion === 2 && receipt.installationId === outcome.installationId && receipt.plan?.type === 'skill', 'Native Skill receipt mismatch')
  assert(receipt.installedPath === outcome.installedPath && receipt.plan.resolvedSource === outcome.plan.resolvedSource && receipt.plan.revision === outcome.plan.revision, 'Native Skill identity changed')
  assert(/^[a-f0-9]{40}$/i.test(receipt.plan.revision), 'Skill requires an immutable source revision')
  const directory = resolve(receipt.installedPath), rel = relative(join(home, 'skills'), directory)
  assert(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) && !rel.includes(sep), 'Skill installation is outside its owned directory')
  const marker = await json(join(directory, '.dsh-med-owner.json'))
  assert(marker.installationId === receipt.installationId && marker.source === receipt.plan.resolvedSource, 'Skill ownership mismatch')
  const contents = Object.create(null), files = [], names = new Set(); let bytes = 0
  async function visit(folder, prefix = '') {
    await assertRegularSkillPath(folder, true)
    assert(prefix.split('/').length <= 10, 'Skill nesting exceeds bundle limits')
    for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
      const path = join(folder, entry.name), name = prefix + entry.name
      const portableName = name.normalize('NFC').toLowerCase()
      assert(!names.has(portableName), 'Skill import contains colliding portable paths')
      names.add(portableName)
      if (entry.isDirectory()) { await visit(path, name + '/'); continue }
      await assertRegularSkillPath(path, false, name === 'SKILL.md' ? undefined : MAX_SKILL_BYTES)
      if (name === '.dsh-med-owner.json' || entry.name === '.DS_Store') continue
      const data = await readFile(path); bytes += data.length
      assert(files.length < MAX_PORTABLE_FILES && bytes <= MAX_SKILL_BYTES, 'Skill exceeds portable bundle file count or 12 MiB size limit')
      if (name === 'SKILL.md') {
        const manifest = new TextDecoder('utf-8', { fatal: true }).decode(data)
        assert(!manifest.includes('\0'), 'SKILL.md must be UTF-8 text')
      }
      files.push({ path: name, size: data.length, sha256: hash(data) }); contents[name] = data
    }
  }
  await visit(directory)
  assert(Object.hasOwn(contents, 'SKILL.md'), 'Installed Skill has no SKILL.md')
  verifyManifest(contents['SKILL.md'])
  return { entryId, installationId: receipt.installationId, resolvedSource: receipt.plan.resolvedSource, revision: receipt.plan.revision, files, contents }
}

/** Resolve only completed, byte-checked receipts from this Creator's storage. */
export async function resolveSkillImports(root, selections = []) {
  const imports = []
  for (const selection of selections) {
    assert(/^[a-f0-9]{64}$/.test(selection.operationId), 'Invalid Skill operation id')
    const record = await json(join(resolve(root), 'ecosystem-state', selection.operationId + '.json'))
    assert(record.status === 'completed' && record.skillSnapshot?.entryId === selection.entryId, 'Skill has no completed preparation receipt')
    const actual = await snapshotSkill(root, selection.entryId, record.data)
    const { contents, ...snapshot } = actual
    assert(JSON.stringify(snapshot) === JSON.stringify(record.skillSnapshot), 'Installed Skill bytes changed; prepare a reviewed revision before bundling')
    imports.push({ ...snapshot, operationId: selection.operationId, contents })
  }
  return imports
}
