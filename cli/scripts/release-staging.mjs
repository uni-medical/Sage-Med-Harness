// Shared local-only release staging: never install or execute catalog components.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import * as tar from 'tar'
import { parse as parseYaml } from 'yaml'

const json = async file => JSON.parse(await fs.readFile(file, 'utf8'))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function checksumLine(archive, sha256) {
  const name = path.basename(archive)
  assert(!/[\\\r\n]/.test(name), 'Invalid checksum filename')
  return `${sha256}  ${name}\n`
}

// Another process may have removed or replaced a link before rollback.
async function unlinkOwned(file, owner) {
  try {
    const current = await fs.lstat(file, {bigint: true})
    if (current.dev === owner.dev && current.ino === owner.ino) await fs.unlink(file)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

// Both files are staged on the destination filesystem. Publish the archive
// last so a consumer discovering a new .tgz can already verify its bytes.
export async function publishStandalone(source, archive) {
  const sha256 = hash(await fs.readFile(source))
  const staged = source + '.sha256', checksum = archive + '.sha256'
  const line = checksumLine(archive, sha256)
  await using file = await fs.open(staged, 'wx')
  const owner = await file.stat({bigint: true})
  try {
    await file.writeFile(line)
    // Close before linking so Windows directory listings see the final size.
    await file.close()
    await fs.link(staged, checksum)
    try {
      await fs.link(source, archive)
    } catch (error) {
      await unlinkOwned(checksum, owner)
      throw error
    }
  } finally {
    await unlinkOwned(staged, owner)
  }
  return {archive, checksum, sha256}
}

export async function verifyStandaloneChecksum(archive) {
  const checksum = archive + '.sha256'
  const info = await fs.lstat(checksum).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  const sha256 = hash(await fs.readFile(archive))
  // Older and separately downloaded archives may have no companion file.
  if (info) {
    assert(info.isFile(), 'Expected a regular checksum file')
    const expected = checksumLine(archive, sha256)
    const message = 'Standalone checksum or filename mismatch'
    assert(info.size <= Buffer.byteLength(expected) + 1, message)
    const actual = await fs.readFile(checksum, 'utf8')
    assert(actual === expected || actual === expected.replace(/\n$/, '\r\n'), message)
  }
  return {sha256, checksumVerified: Boolean(info)}
}

function safeName(name) {
  const clean = name.replace(/\/$/, '')
  assert(clean && !clean.includes('\\') && !clean.includes(':') && !path.posix.isAbsolute(clean), `Unsafe archive path: ${name}`)
  assert(clean.split('/').every(part => part && part !== '.' && part !== '..'), `Unsafe archive path: ${name}`)
  return clean
}
export async function inspectArchive(file, allowed) {
  const seen = new Set()
  await tar.t({ file, strict: true, onReadEntry(entry) {
    assert(['File', 'Directory'].includes(entry.type), `Archive links/special files are forbidden: ${entry.path}`)
    const name = safeName(entry.path)
    assert(!seen.has(name), `Duplicate archive entry: ${name}`)
    seen.add(name)
    assert(allowed(name), `Archive entry outside release contract: ${name}`)
  } })
  return seen
}

// Only the standalone DSH runtime is pruned. Preserve licenses and all
// module entry points, including yaml/dist/test-events.js.
export function runtimeDependencyFile(name, file) {
  if (/(?:\.map|\.d\.[cm]?ts)$/i.test(file)) return false
  if (/(?:^|\/)(?:\.gitkeep|\.gitattributes|\.github|\.eslintrc\.yml|readme\.md|changelog\.md)$/i.test(file)) return false
  if (/^(?:__tests__|tests?|spec|fixtures?)(?:\/|$)/i.test(file)) return false
  if (name === 'pend' && file === 'test.js') return false
  return name !== 'undici' || !/^(?:docs|scripts)\//.test(file)
}

export async function stageDependencies(root, core, corePackage, lockType = 'pnpm', {runtimeOnly = false} = {}) {
  const dependencies = new Map()
  async function locatePackage(name, parent) {
    const require = createRequire(path.join(parent, 'package.json'))
    let candidate
    try { candidate = require.resolve(name + '/package.json') }
    catch { candidate = require.resolve(name) }
    let directory = path.dirname(candidate)
    for (;;) {
      try { if ((await json(path.join(directory, 'package.json'))).name === name) return directory } catch {}
      const next = path.dirname(directory)
      assert(next !== directory, `Cannot locate dependency package: ${name}`)
      directory = next
    }
  }
  async function copyFiles(name, source, destination, prefix = '') {
    await fs.mkdir(destination, { recursive: true })
    for (const entry of (await fs.readdir(source, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (['node_modules', '.git'].includes(entry.name)) continue
      assert(!entry.isSymbolicLink(), `Dependency contains a link: ${entry.name}`)
      if (runtimeOnly && !runtimeDependencyFile(name, prefix + entry.name)) continue
      if (entry.isDirectory()) await copyFiles(name, path.join(source, entry.name), path.join(destination, entry.name), prefix + entry.name + '/')
      else { assert(entry.isFile(), 'Only regular dependency files are allowed'); await fs.copyFile(path.join(source, entry.name), path.join(destination, entry.name)) }
    }
  }
  const lock = lockType === 'npm' ? await json(path.join(root, 'package-lock.json')) : parseYaml(await fs.readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8'))
  async function dependency(name, parent) {
    assert(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name), `Invalid dependency name: ${name}`)
    const source = await locatePackage(name, parent)
    const pkg = await json(path.join(source, 'package.json'))
    if (dependencies.has(name)) { assert.equal(dependencies.get(name).version, pkg.version, `Dependency collision: ${name}`); return }
    assert(lockType === 'npm' ? lock.packages[`node_modules/${name}`]?.version === pkg.version : Object.hasOwn(lock.packages, `${name}@${pkg.version}`), `Dependency is not in the lock: ${name}@${pkg.version}`)
    assert(!pkg.os && !pkg.cpu && !pkg.scripts?.install && !pkg.scripts?.postinstall && !pkg.scripts?.preinstall, `Dependency needs a platform build: ${name}`)
    const licenses = (await fs.readdir(source)).filter(file => /^(?:licen[cs]e|copying|notice)(?:\..*)?$/i.test(file))
    assert(licenses.length, `Missing dependency license text: ${name}`)
    dependencies.set(name, { name, version: pkg.version, license: pkg.license ?? 'SEE LICENSE', licenseFiles: licenses })
    await copyFiles(name, source, path.join(core, 'node_modules', ...name.split('/')))
    assert(!Object.keys(pkg.optionalDependencies ?? {}).length, `Review optional dependencies first: ${name}`)
    for (const child of Object.keys(pkg.dependencies ?? {}).sort()) await dependency(child, source)
  }
  for (const name of Object.keys(corePackage.dependencies).sort()) await dependency(name, root)
  return dependencies
}

export async function stagePaperReferences(out, core, gitHead, run) {
  const paperTar = path.join(out, 'paper-reference.tar')
  run('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=tar', `--output=${paperTar}`, gitHead, '--', 'runtime_controls/plugins', 'runtime_controls/checks', 'runtime_controls/README.md'])
  await inspectArchive(paperTar, name => name === 'runtime_controls' || name.startsWith('runtime_controls/'))
  const inventory = await json(path.join(core, 'runtime_controls/inventory.json'))
  assert.equal(inventory.schema_version, 'dsh-med-paper-plugin-inventory-v1')
  assert.equal(inventory.entries.length, 432, 'Review changes to the public paper component cohort')
  const paperFiles = new Set(['runtime_controls/README.md'])
  for (const entry of inventory.entries) {
    for (const name of [entry.locator.manifest, entry.locator.definition_file, path.posix.join(path.posix.dirname(entry.locator.manifest), 'tests.mjs'), entry.evidence.report, entry.evidence.independent_policy]) {
      paperFiles.add('runtime_controls/' + safeName(name))
    }
    // The published admission report binds its companion receipt. The QC
    // converter checks this receipt even in published-subset mode.
    paperFiles.add('runtime_controls/' + path.posix.join(path.posix.dirname(safeName(entry.evidence.report)), 'receipt.json'))
  }
  await tar.x({ file: paperTar, cwd: core, strict: true, filter: name => paperFiles.has(name) })
  let checkedReferences = 0
  let checkedReceipts = 0
  for (const entry of inventory.entries) {
    const manifest = await json(path.join(core, 'runtime_controls', safeName(entry.locator.manifest)))
    for (const item of manifest.files.filter(item => /(?:^|\/)(?:index|tests)\.mjs$/.test(item.path))) {
      const definition = path.join(core, 'runtime_controls', path.dirname(entry.locator.manifest), safeName(item.path))
      assert.equal(hash(await fs.readFile(definition)), item.sha256, `Paper source hash mismatch: ${entry.id}/${item.path}`)
      checkedReferences++
    }
    for (const key of ['report', 'independent_policy']) {
      const reference = entry.evidence[key]
      assert.equal(hash(await fs.readFile(path.join(core, 'runtime_controls', safeName(reference)))), entry.evidence[key + '_sha256'], `Paper QC hash mismatch: ${entry.id}/${key}`)
      checkedReferences++
    }
    const reportPath = path.join(core, 'runtime_controls', safeName(entry.evidence.report))
    const report = await json(reportPath)
    assert.equal(report.receiptFile, 'receipt.json', `Unexpected paper receipt path: ${entry.id}`)
    assert.match(report.receiptSha256, /^[a-f0-9]{64}$/, `Invalid paper receipt digest: ${entry.id}`)
    assert.equal(hash(await fs.readFile(path.join(path.dirname(reportPath), 'receipt.json'))), report.receiptSha256, `Paper receipt hash mismatch: ${entry.id}`)
    checkedReceipts++
  }
  assert.equal(checkedReferences, 1728)
  assert.equal(checkedReceipts, 432)
  return { inventory, checkedReferences, checkedReceipts }
}

/** Package the existing Formal format for an explicitly supplied local transfer. */
export async function stagePaperFormalTransfer(out, source, inventory) {
  const {readIntakeFile, intakeChild, assertIntakePath} = await import('../../dist/core/shared/fs-lock.js')
  const {loadUserInventory, parseUserInventory, userInventoryView} = await import('../../dist/core/catalog/user-inventory.js')
  const {materializeUserPlugin} = await import('../../dist/commands/create/user-plugin-files.js')
  const {validateGeneratedPluginArtifact} = await import('../../dist/commands/create/generated-plugin-install.js')
  async function pinned(relative, digest, maximum) {
    assert(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest), `Missing Formal digest: ${relative}`)
    const bytes = await readIntakeFile(intakeChild(source, relative), false, maximum)
    assert.equal(hash(bytes), digest, `Formal source digest mismatch: ${relative}`)
    return bytes
  }
  const sourceIndex = parseUserInventory(JSON.parse(await pinned('index.json', inventory.snapshot.formal_inventory.sha256, 256 * 1024 * 1024)))
  const sourceInstall = JSON.parse(await pinned('install.json', inventory.snapshot.formal_install_manifest.sha256, 16 * 1024 * 1024))
  assert.equal(sourceIndex.digest, inventory.snapshot.formal_inventory.inventory_digest)
  assert.equal(sourceInstall.inventoryDigest, sourceIndex.digest)
  assert.equal(sourceInstall.schemaVersion, 1)
  assert.equal(sourceInstall.kind, 'dsh-med-formal-install')
  const cohort = new Map(inventory.entries.map(item => [item.id, item]))
  assert.equal(cohort.size, inventory.entries.length, 'Duplicate published Formal identity')
  const rows = sourceIndex.entries.filter(row => cohort.has(row.id))
  const installRows = sourceInstall.entries.filter(row => cohort.has(row.entryId))
  const installs = new Map(installRows.map(row => [row.entryId, row]))
  assert.equal(rows.length, cohort.size, 'Incomplete Formal index cohort')
  assert.equal(installRows.length, cohort.size, 'Incomplete Formal install cohort')
  assert.equal(installs.size, cohort.size, 'Duplicate Formal install identity')

  await assertIntakePath(out)
  const temporary = await fs.mkdtemp(path.join(out, '.paper-formal-'))
  try {
    const bundle = path.join(temporary, 'paper-formal-transfer'), formal = path.join(bundle, 'formal-inventory')
    await fs.mkdir(formal, { recursive: true })
    const copy = async (relative, digest, maximum) => {
      const bytes = await pinned(relative, digest, maximum)
      const target = intakeChild(formal, relative)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, bytes, { flag: 'wx' })
      return bytes
    }
    for (const row of rows) {
      const item = cohort.get(row.id), descriptor = installs.get(row.id)
      const shortId = /^dsh-plugin:user\/added\/([a-f0-9]{24})$/.exec(row.id)?.[1]
      assert(shortId && row.origin === 'paper' && row.entry.trust === 'formal' && row.version === item.entry_version, `Formal identity differs from publication: ${row.id}`)
      const check = row.installationCheck
      assert(check?.admissionVersion === 2 && check.status === 'passed', `Formal admission is incomplete: ${row.id}`)
      const artifact = `artifacts/${shortId}/${row.version}.json`, report = check.report
      const policy = safeName(item.evidence.independent_policy).replace(/^formal-inventory\//, '')
      assert.equal(safeName(item.evidence.report).replace(/^formal-inventory\//, ''), report)
      assert(policy.startsWith(`checks/${shortId}/independent/`), `Unexpected Formal policy path: ${row.id}`)
      assert.equal(safeName(item.installation.artifact).replace(/^formal-inventory\//, ''), artifact)
      assert.deepEqual(descriptor, {entryId: row.id, entryVersion: row.version, type: 'dsh-plugin',
        source: item.installation.source, artifact, evidence: report})
      assert.equal(row.entry.install.source, descriptor.source)
      const archived = validateGeneratedPluginArtifact(descriptor.source, JSON.parse(await copy(artifact, item.installation.artifact_sha256, 32 * 1024 * 1024)))
      assert.equal(archived.entryId, row.id)
      assert.equal(archived.entryVersion, row.version)
      assert.equal(archived.digest, item.installation.artifact_digest)
      // The public QC report has its own digest. The pinned Formal index binds the original report.
      const observation = JSON.parse(await copy(report, check.reportSha256, 16 * 1024 * 1024))
      assert.equal(observation.receiptFile, 'receipt.json')
      await copy(path.posix.join(path.posix.dirname(report), observation.receiptFile), observation.receiptSha256, 16 * 1024 * 1024)
      await copy(policy, item.evidence.independent_policy_sha256, 2 * 1024 * 1024)
      await materializeUserPlugin(row, formal)
    }
    const { _commit, ...indexBody } = userInventoryView({...sourceIndex, entries: rows}, 'formal')
    await fs.writeFile(path.join(formal, 'index.json'), JSON.stringify(indexBody, null, 2) + '\n')
    await fs.writeFile(path.join(formal, 'install.json'), JSON.stringify({...sourceInstall, inventoryDigest: indexBody.digest, entries: installRows}, null, 2) + '\n')
    const staged = await loadUserInventory(path.join(temporary, 'empty-user-inventory'), {formalRoot: formal})
    assert.equal(staged.digest, indexBody.digest, 'Staged Formal inventory changed')

    await fs.copyFile(new URL('./verify-ecosystem-release.mjs', import.meta.url), path.join(bundle, 'verify.mjs'))
    const files = await filesUnder(bundle), sums = []
    for (const name of files) sums.push(`${hash(await fs.readFile(path.join(bundle, name)))}  ${name}`)
    await fs.writeFile(path.join(bundle, 'SHA256SUMS'), sums.join('\n') + '\n')
    const filename = 'paper-formal-transfer.tar.gz', archive = path.join(temporary, filename)
    const names = [...files, 'SHA256SUMS'].sort()
    await tar.c({ file: archive, cwd: bundle, prefix: 'paper-formal-transfer', gzip: true, portable: true, noMtime: true, strict: true }, names)
    const expected = new Set(names.map(name => `paper-formal-transfer/${name}`))
    assert.deepEqual(await inspectArchive(archive, name => expected.has(name)), expected)
    await fs.chmod(archive, 0o600)
    const bytes = await fs.readFile(archive)
    await fs.link(archive, path.join(out, filename))
    return {filename, bytes: bytes.length, sha256: hash(bytes), entries: staged.entries.length,
      inventoryDigest: staged.digest, sourceInventoryDigest: sourceIndex.digest}
  } finally {
    await fs.rm(temporary, { recursive: true, force: true })
  }
}

export async function filesUnder(directory, prefix = '') {
  const result = []
  for (const item of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const relative = prefix + item.name
    assert(!item.isSymbolicLink(), `Release contains a link: ${relative}`)
    if (item.isDirectory()) result.push(...await filesUnder(path.join(directory, item.name), relative + '/'))
    else { assert(item.isFile()); result.push(relative) }
  }
  return result
}
