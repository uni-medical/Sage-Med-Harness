// Maintainer-only, local release assembly. No install, publication, or Host mutation.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import * as tar from 'tar'
import { inspectArchive, stageDependencies, stagePaperReferences, stagePaperFormalTransfer, filesUnder } from './release-staging.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const plugin = path.join(root, 'integrations/shusheng-qingnang')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'))
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n')
const { values: args, tokens } = parseArgs({ options: { out: { type: 'string' }, 'formal-inventory': { type: 'string' } }, tokens: true })
assert(new Set(tokens.map(token => token.name)).size === tokens.length, 'Release options must be unique')
assert(args.out && path.isAbsolute(args.out), 'Use npm run release:prepare -- --out <NEW absolute output directory>')
assert(args['formal-inventory'] === undefined || path.isAbsolute(args['formal-inventory']), '--formal-inventory must be absolute')
const out = path.resolve(args.out)
const relativeOutput = path.relative(root, out)
assert(relativeOutput.startsWith('..' + path.sep) || path.isAbsolute(relativeOutput), 'Output must be outside the source checkout')
assert(path.parse(out).root !== out, 'Output cannot be a volume root')
// Never recursively delete or overwrite a previous release.
await fs.mkdir(path.dirname(out), { recursive: true })
await fs.mkdir(out)
const npmCli = process.env.npm_execpath
assert(npmCli && path.isAbsolute(npmCli), 'Run using npm run release:prepare (npm_execpath required)')

function run(exe, argv, cwd = root, encoding = 'utf8') {
  const result = spawnSync(exe, argv, { cwd, encoding, windowsHide: true, maxBuffer: 80 * 1024 * 1024 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `${path.basename(exe)} ${argv[0]} failed: ${String(result.stderr).slice(-4000)}`)
  return result.stdout
}
const gitHead = run('git', ['rev-parse', 'HEAD']).trim()
const [corePackage, pluginPackage] = await Promise.all([json(path.join(root, 'package.json')), json(path.join(plugin, 'package.json'))])
assert.equal(corePackage.license, 'CC0-1.0')
assert.equal(pluginPackage.license, 'MIT')
async function buildSources(directory = path.join(root, 'src'), prefix = 'src/') {
  const records = []
  for (const item of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    assert(!item.isSymbolicLink(), `Build source must not be a link: ${prefix + item.name}`)
    if (item.isDirectory()) records.push(...await buildSources(path.join(directory, item.name), prefix + item.name + '/'))
    else records.push({ path: prefix + item.name, sha256: hash(await fs.readFile(path.join(directory, item.name))) })
  }
  return records
}
const sourceSnapshot = await buildSources()
sourceSnapshot.push(...await buildSources(path.join(root, 'assets/readme'), 'assets/readme/'))
for (const name of ['README.md', 'README.zh.md']) sourceSnapshot.push({ path: name, sha256: hash(await fs.readFile(path.join(root, name))) })
for (const name of ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'scripts/build.mjs', 'scripts/prepare-ecosystem-release.mjs', 'scripts/release-staging.mjs', 'scripts/verify-ecosystem-release.mjs', 'integrations/qc-kit/release.json', 'data/evaluation-kit.json', 'docs/ecosystem-release.zh.md', 'docs/ecosystem-release.md', 'docs/ecosystem-qc.zh.md', 'docs/ecosystem-qc.md', 'docs/ecosystem-licenses.md']) sourceSnapshot.push({ path: name, sha256: hash(await fs.readFile(path.join(root, name))) })
async function assertSourceSnapshot() {
  for (const record of sourceSnapshot) assert.equal(hash(await fs.readFile(path.join(root, record.path))), record.sha256, `Source changed during release build: ${record.path}`)
}
run(process.execPath, ['scripts/build.mjs'])
// Exercise the consumer-facing installation contract against the real package,
// so a rename cannot produce a searchable but non-installable CLI handoff.
const { describeHarnessCliInstallation } = await import(pathToFileURL(path.join(root, 'dist/metaharness/meta-harness-cli-install.js')).href)
const cliInstallation = await describeHarnessCliInstallation(out, root)
assert.equal(cliInstallation.package, corePackage.name, 'CLI installation identity differs from the release package')
await assertSourceSnapshot()
const packs = path.join(out, 'packages')
await fs.mkdir(packs)
// Assemble the root package from its explicit public files contract. Avoid npm's
// project-tree scan through a maintainer's linked development dependency tree.
async function packCore() {
  const selected = new Set(['package.json'])
  for await (const file of fs.glob(corePackage.files, { cwd: root })) {
    const stat = await fs.lstat(path.join(root, file))
    assert(!stat.isSymbolicLink(), `Package source must not be a link: ${file}`)
    if (stat.isFile()) selected.add(file.replaceAll('\\', '/'))
  }
  for (const name of await fs.readdir(root)) if (/^(?:readme|licen[cs]e|copying|notice)(?:\..*)?$/i.test(name) && (await fs.lstat(path.join(root, name))).isFile()) selected.add(name)
  const filename = corePackage.name.replace(/^@/, '').replaceAll('/', '-') + '-' + corePackage.version + '.tgz'
  const file = path.join(packs, filename)
  await tar.c({ file, cwd: root, prefix: 'package', gzip: true, portable: true, noMtime: true, strict: true }, [...selected].sort())
  return { file, metadata: { filename, files: selected.size, contract: 'package.files plus standard package documentation/license files' } }
}
async function pack(cwd) {
  const result = JSON.parse(run(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', packs], cwd))
  assert.equal(result.length, 1)
  return { file: path.join(packs, result[0].filename), metadata: result[0] }
}
const corePack = await packCore()
const pluginPack = await pack(plugin)
run(process.execPath, ['scripts/verify-package.mjs', pluginPack.file], plugin)
await assertSourceSnapshot()

const forbidden = /(?:^|\/)(?:\.git|\.env(?:\.[^/]*)?|runs|profiles?|sessions?|credentials?|secrets?|logs?|backups?|\.design-backups)(?:\/|$)/i
const coreNames = await inspectArchive(corePack.file, name => name.startsWith('package/') && !forbidden.test(name))
assert(coreNames.has('package/dist/dsh-med.js'))
await inspectArchive(pluginPack.file, name => name.startsWith('package/') && !forbidden.test(name))

const portable = path.join(out, 'dsh-med-ecosystem')
const core = path.join(portable, 'dsh-med')
await fs.mkdir(core, { recursive: true })
await tar.x({ file: corePack.file, cwd: core, strip: 1, strict: true })
await fs.mkdir(path.join(portable, 'plugin'))
await fs.copyFile(pluginPack.file, path.join(portable, 'plugin', path.basename(pluginPack.file)))

// Copy the installed, locked production closure as plain files, never pnpm links.
// Fail on version collisions rather than silently substituting a different package.
const dependencies = await stageDependencies(root, core, corePackage)

// Keep the public source and QC subset separate from the optional local transfer.
// Export Git blobs: Windows autocrlf must not break the published evidence hashes.
const { inventory, checkedReferences, checkedReceipts } = await stagePaperReferences(out, core, gitHead, run)
for (const [source, target] of [['docs/ecosystem-release.zh.md', 'README.zh.md'], ['docs/ecosystem-release.md', 'README.md']]) {
  const guide = await fs.readFile(path.join(root, source), 'utf8')
  // These guides live under docs/ in source, but at the portable root after assembly.
  const relocated = guide.replace(/\]\((ecosystem-qc(?:\.zh)?\.md|metaharness-reference\.zh\.md|\.\.\/README\.metaharness\.zh\.md)(#[^)]*)?\)/g,
    (_, file, anchor = '') => `](${file.startsWith('../') ? 'dsh-med/' + file.slice(3) : 'dsh-med/docs/' + file}${anchor})`)
  await fs.writeFile(path.join(portable, target), relocated)
}
await fs.copyFile(path.join(root, 'scripts/verify-ecosystem-release.mjs'), path.join(portable, 'verify.mjs'))
await fs.mkdir(path.join(portable, 'LICENSES'))
await fs.copyFile(path.join(root, 'LICENSE'), path.join(portable, 'LICENSES/DSH-Med-CC0.txt'))
await fs.copyFile(path.join(plugin, 'LICENSE'), path.join(portable, 'LICENSES/Shusheng-Qingnang-MIT.txt'))
await fs.copyFile(path.join(plugin, 'NOTICE'), path.join(portable, 'LICENSES/plugin-NOTICE.txt'))
await fs.copyFile(path.join(root, 'docs/ecosystem-licenses.md'), path.join(portable, 'LICENSES/README.md'))
const qc = await json(path.join(root, 'integrations/qc-kit/release.json'))
assert.deepEqual(await json(path.join(root, 'data/evaluation-kit.json')), qc, 'Packaged evaluation descriptor differs from its release source')
assert.equal(qc.schema, 'dsh-med-optional-qc-release-v1')
assert.equal(qc.installByDefault, false)
assert.match(qc.artifact.sha256, /^[a-f0-9]{64}$/)
assert.equal(path.basename(qc.artifact.filename), qc.artifact.filename)
await fs.mkdir(path.join(portable, 'optional'))
await fs.copyFile(path.join(root, 'integrations/qc-kit/release.json'), path.join(portable, 'optional/qc-kit.json'))
// Sensitive filenames are rejected above, but that is not a content credential scan.
// `credentialsIncluded: null` means unknown; a later scanner can bind actual scan evidence.
const manifest = {
  schema: 'dsh-med-ecosystem-release-v1', sourceRevision: gitHead, sourceContainsUncommittedChanges: true,
  buildSourceFiles: sourceSnapshot,
  cli: { name: corePackage.name, version: corePackage.version, license: corePackage.license, entrypoint: 'dsh-med/dist/dsh-med.js', installationTarget: cliInstallation.installation },
  plugin: { name: pluginPackage.name, version: pluginPackage.version, license: pluginPackage.license, archive: 'plugin/' + path.basename(pluginPack.file), engines: pluginPackage.engines },
  requirements: { node: '>=24.9.0 for the combined ecosystem', harness: pluginPackage.engines.dsh, credentialsIncluded: null, credentialContentScan: 'not-run', credentialFilenameScreen: 'sensitive-names-rejected', embeddingRequired: false },
  platforms: { windows: 'local verification recorded separately', linux: 'not executed in this build', macos: 'not executed in this build' },
  dependencies: [...dependencies.values()].sort((a, b) => a.name.localeCompare(b.name, 'en')),
  paperComponents: { count: inventory.entries.length, sourceAndQcOnly: true, checkedReferences, checkedReceipts, qualification: 'inventory-required; source/QC is not an installed Formal inventory' },
  optionalTools: [{ name: qc.name, descriptor: 'optional/qc-kit.json', includedArchive: false, filename: qc.artifact.filename, bytes: qc.artifact.bytes, sha256: qc.artifact.sha256 }],
  buildArtifacts: await Promise.all([corePack, pluginPack].map(async item => ({ buildOutputRelativePath: 'packages/' + path.basename(item.file), includedAtThisPathInPortableArchive: false, bytes: (await fs.stat(item.file)).size, sha256: hash(await fs.readFile(item.file)) }))),
}
await writeJson(path.join(portable, 'release-manifest.json'), manifest)
const files = await filesUnder(portable)
const sums = []
// A public catalog contains thousands of small files. Bound open handles for
// Windows/macOS defaults instead of opening the whole catalog at once.
for (let start = 0; start < files.length; start += 32) {
  sums.push(...await Promise.all(files.slice(start, start + 32).map(async name => `${hash(await fs.readFile(path.join(portable, name)))}  ${name}`)))
}
await fs.writeFile(path.join(portable, 'SHA256SUMS'), sums.join('\n') + '\n')
const archive = path.join(out, 'dsh-med-ecosystem-' + pluginPackage.version + '.tar.gz')
await tar.c({ file: archive, cwd: out, gzip: true, portable: true, noMtime: true, strict: true }, ['dsh-med-ecosystem'])
await inspectArchive(archive, name => (name === 'dsh-med-ecosystem' || name.startsWith('dsh-med-ecosystem/')) && !forbidden.test(name))
const transfer = args['formal-inventory'] === undefined ? {} : { paperFormalTransfer: await stagePaperFormalTransfer(out, args['formal-inventory'], inventory) }
await writeJson(path.join(out, 'release-result.json'), { archive: path.basename(archive), bytes: (await fs.stat(archive)).size, sha256: hash(await fs.readFile(archive)), files: files.length + 1, manifest, ...transfer })
console.log(JSON.stringify({ archive, bytes: (await fs.stat(archive)).size, files: files.length + 1, sourceRevision: gitHead, pluginVersion: pluginPackage.version, ...transfer }))
