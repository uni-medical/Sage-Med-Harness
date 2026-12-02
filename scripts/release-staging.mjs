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

export async function stageDependencies(root, core, corePackage, lockType = 'pnpm') {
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
  async function copyFiles(source, destination) {
    await fs.mkdir(destination, { recursive: true })
    for (const entry of (await fs.readdir(source, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (['node_modules', '.git'].includes(entry.name)) continue
      assert(!entry.isSymbolicLink(), `Dependency contains a link: ${entry.name}`)
      if (entry.isDirectory()) await copyFiles(path.join(source, entry.name), path.join(destination, entry.name))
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
    await copyFiles(source, path.join(core, 'node_modules', ...name.split('/')))
    assert(!Object.keys(pkg.optionalDependencies ?? {}).length, `Review optional dependencies first: ${name}`)
    for (const child of Object.keys(pkg.dependencies ?? {}).sort()) await dependency(child, source)
  }
  for (const name of Object.keys(corePackage.dependencies).sort()) await dependency(name, root)
  return dependencies
}

export async function stagePaperReferences(out, core, gitHead, run) {
  const paperTar = path.join(out, 'paper-reference.tar')
  run('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=tar', `--output=${paperTar}`, gitHead, '--', 'data/formal-inventory'])
  await inspectArchive(paperTar, name => name === 'data' || name === 'data/formal-inventory' || name.startsWith('data/formal-inventory/'))
  const inventory = await json(path.join(core, 'data/paper-plugin-inventory.json'))
  assert.equal(inventory.schema_version, 'dsh-med-paper-plugin-inventory-v1')
  assert.equal(inventory.entries.length, 432, 'Review changes to the public paper component cohort')
  const paperFiles = new Set(['data/formal-inventory/README.md'])
  for (const entry of inventory.entries) {
    for (const name of [entry.locator.manifest, entry.locator.definition_file, path.posix.join(path.posix.dirname(entry.locator.manifest), 'tests.mjs'), entry.evidence.report, entry.evidence.independent_policy]) {
      paperFiles.add('data/' + safeName(name))
    }
    // The published admission report binds its companion receipt. The QC
    // converter checks this receipt even in published-subset mode.
    paperFiles.add('data/' + path.posix.join(path.posix.dirname(safeName(entry.evidence.report)), 'receipt.json'))
  }
  await tar.x({ file: paperTar, cwd: core, strict: true, filter: name => paperFiles.has(name) })
  let checkedReferences = 0
  let checkedReceipts = 0
  for (const entry of inventory.entries) {
    const manifest = await json(path.join(core, 'data', safeName(entry.locator.manifest)))
    for (const item of manifest.files.filter(item => /(?:^|\/)(?:index|tests)\.mjs$/.test(item.path))) {
      const definition = path.join(core, 'data', path.dirname(entry.locator.manifest), safeName(item.path))
      assert.equal(hash(await fs.readFile(definition)), item.sha256, `Paper source hash mismatch: ${entry.id}/${item.path}`)
      checkedReferences++
    }
    for (const key of ['report', 'independent_policy']) {
      const reference = entry.evidence[key]
      assert.equal(hash(await fs.readFile(path.join(core, 'data', safeName(reference)))), entry.evidence[key + '_sha256'], `Paper QC hash mismatch: ${entry.id}/${key}`)
      checkedReferences++
    }
    const reportPath = path.join(core, 'data', safeName(entry.evidence.report))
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
