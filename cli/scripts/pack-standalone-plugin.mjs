// Standalone workbench assembly, local only. Usage: npm run release:standalone -- --out <absolute-directory>
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs, constants } from 'node:fs'
import { gzipSync } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as tar from 'tar'
import { checkReleaseTree } from './standalone-audit.mjs'
import { preparePublicData } from './standalone-data.mjs'
import { npmArgv } from '../../dist/core/shared/process.js'
import { filesUnder, inspectArchive, publishStandalone, stageDependencies, stagePaperReferences } from './release-staging.mjs'

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
const plugin = path.join(root, 'integrations/shusheng-qingnang')
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'))
const args = process.argv.slice(2)
assert(args.length === 2 && args[0] === '--out' && path.isAbsolute(args[1]), 'Use npm run release:standalone -- --out <absolute directory outside checkout>')
const outside = (base, child) => path.isAbsolute(path.relative(base, child)) || path.relative(base, child).startsWith('..' + path.sep)
const out = path.resolve(args[1])
assert(outside(root, out) && path.parse(out).root !== out, 'Use an output directory outside the source checkout')
await fs.mkdir(out, { recursive: true })
assert.equal(await fs.realpath(out), out, 'Output directory cannot traverse links')
const run = (exe, argv, cwd = root) => execFileSync(exe, argv, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 80 * 1024 * 1024 })
const temp = await fs.mkdtemp(path.join(out, '.pack-'))
const stage = path.join(temp, 'package')
const runtime = 'runtime/dsh-med'
const core = path.join(stage, runtime)
const sharedWorkbenchData = [
  ['graph/atlas/atlas.json', 'atlas.json', true],
  ['cards/market-snapshots/catalog.json', 'catalog.json', true],
  ['cards/quality.json', 'quality.json', true],
  ['cards/display-metadata.json', 'display-metadata.json', true],
  ['cards/market-snapshots/market-metadata.json', 'market-metadata.json', true],
  ['cards/market-snapshots/market-v6-capabilities.json', 'market-v6-capabilities.json', true],
  ['cards/user-cards.zh.json', 'market-user-cards.json', true],
  ['cards/user-cards.en.json.gz', 'market-user-cards.en.json.gz', false],
  ['cards/reference.json.gz', 'market-reference.json.gz', false],
  ['cards/market-snapshots/market-card-bindings.json', 'market-card-bindings.json', false],
  ['cards/market-snapshots/market-duplicate-bindings.json', 'market-duplicate-bindings.json', false],
  ['cards/market-snapshots/market-install-bindings.json', 'market-install-bindings.json', false],
  ['cards/market-snapshots/meta.json', 'meta.json', false],
]
const compressedRuntimeData = [
  'dist/indexes/search-index.json',
  'dist/indexes/catalog-index.json',
  'domain_resources/entry-index.json',
  'domain_resources/policies/entry-qa-policy.json',
  'domain_resources/semantics/entries.jsonl',
  'graph/capabilities/index.json',
  'graph/capabilities/interfaces.json',
  'graph/capabilities/retrieval-quality.json',
  'graph/relations/component-relations.json',
  'graph/compositions/compositions.json',
]
const MIRROR_LIMIT = 256 * 1024 * 1024
const digest = async files => Promise.all(files.map(async name => createHash('sha256').update(await fs.readFile(path.join(root,name))).digest('hex')))
try {
  // Broad npm directory entries and catalog globs must never include a
  // maintainer's untracked local files. Only two indexes are generated.
  const tracked = new Set(run('git', ['ls-files', '-z', '--', 'integrations/shusheng-qingnang', 'domain_resources', 'runtime_controls', 'graph', 'cards', 'docs/schemas', 'cli', 'integrations/qc-kit']).split('\0'))
  const corePackage = await json(path.join(root, 'package.json'))
  const inputs = async () => [
    ...(await filesUnder(path.join(root, 'cli/bin'), 'cli/bin/')),
    ...(await filesUnder(path.join(root, 'cli/commands'), 'cli/commands/')),
    ...(await filesUnder(path.join(root, 'cli/dev-commands'), 'cli/dev-commands/')),
    ...(await filesUnder(path.join(root, 'cli/core'), 'cli/core/')),
    'package.json', 'tsconfig.json', 'pnpm-lock.yaml',
  ]
  const before = await inputs()
  for (const name of before) if (name.startsWith('cli/')) assert(tracked.has(name), 'Untracked CLI input: ' + name)
  const sourceHashes = await digest(before)
  await fs.mkdir(core, { recursive: true })
  // Compile directly into our unique build directory: never consume stale dist or clean a shared checkout.
  const compiled = path.join(temp, 'compiled')
  run(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json', '--outDir', compiled])
  // Keep production JS byte-identical to `npm run build`, without shipping maps or types.
  for (const name of (await filesUnder(compiled)).filter(file => file.endsWith('.js'))) {
    const target = path.join(core, 'dist', name)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.copyFile(path.join(compiled, name), target, constants.COPYFILE_EXCL)
  }
  for (const file of ['dist/bin/sagemed-cli.js', 'dist/bin/sagemed-cli-dev.js']) await fs.chmod(path.join(core, file), 0o755)
  // catalog-index / search-index are build outputs (gitignored). The release script runs `build`
  // first; refuse to ship a stale or missing copy rather than silently omitting the search index.
  for (const [name, source] of [['dist/indexes/catalog-index.json', 'domain_resources/install/specs'], ['dist/indexes/search-index.json', 'domain_resources/entry-index.json + domain_resources/semantics/entries.jsonl']]) {
    await fs.access(path.join(root, name)).catch(() => { throw new Error(`${name} is missing; run \`pnpm run build\` (rebuilds it from ${source}) before packing`) })
  }
  const publicInputs = corePackage.files.filter(item =>
    (item.startsWith('domain_resources/') || item.startsWith('runtime_controls/') || item.startsWith('graph/') || item.startsWith('docs/schemas/') || item.startsWith('dist/indexes/') || item === 'integrations/qc-kit/release.json') &&
    // specs/ are already compiled into dist/indexes/catalog-index.json. Omitting ~6,450
    // small YAML files keeps standalone install fast (<15s) below DSH Desktop's timeout.
    item !== 'domain_resources/install/specs/*.yml'
  )
  const selected = new Set(['package.json', 'LICENSE'])
  for await (const item of fs.glob(publicInputs, { cwd: root })) {
    const name = item.replaceAll('\\', '/')
    assert(tracked.has(name) || ['dist/indexes/catalog-index.json', 'dist/indexes/search-index.json'].includes(name), 'Untracked runtime input: ' + name)
    const source = path.resolve(root, item)
    assert(!outside(root, source) && await fs.realpath(source) === source, `Unexpected link/path: ${item}`)
    if ((await fs.lstat(source)).isFile()) selected.add(item)
  }
  for (const name of selected) {
    const target = path.join(core, name)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.copyFile(path.join(root, name), target, constants.COPYFILE_EXCL)
  }
  const cliDependencies = await stageDependencies(root, core, corePackage, 'pnpm', {runtimeOnly: true})
  const head = run('git', ['rev-parse', 'HEAD']).trim()
  const { checkedReferences, checkedReceipts } = await stagePaperReferences(temp, core, head, run)
  // Use npm's existing plugin contract, including automatic metadata; verify every byte against source.
  const [npm, ...packArgs] = npmArgv('pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', temp)
  const [pack] = JSON.parse(run(npm, packArgs, plugin))
  assert.equal(path.basename(pack.filename), pack.filename)
  for (const {path: name} of pack.files) assert(tracked.has('integrations/shusheng-qingnang/' + name), 'Untracked plugin input: ' + name)
  const thin = path.join(temp, pack.filename)
  run(process.execPath, ['scripts/verify-package.mjs', thin], plugin)
  await tar.x({ file: thin, cwd: stage, strip: 1, strict: true })
  const manifestPath = path.join(stage, 'package.json')
  const manifest = await json(manifestPath)
  const pluginDependencies = await stageDependencies(plugin, stage, manifest, 'npm', {runtimeOnly: true})
  delete manifest.scripts
  const cliManifest = await json(path.join(core, 'package.json'))
  for (const field of ['_locked', 'files', 'scripts', 'devDependencies', 'publishConfig', 'packageManager']) delete cliManifest[field]
  cliManifest.private = true
  await fs.writeFile(path.join(core, 'package.json'), JSON.stringify(cliManifest, null, 2) + '\n')
  manifest.bundleDependencies = Object.keys(manifest.dependencies).sort()
  manifest.files.push(runtime + '/')
  for (const [srcRel, destName] of sharedWorkbenchData) {
    const source = path.resolve(root, srcRel)
    assert(!outside(root, source) && await fs.realpath(source) === source, `Unexpected workbench asset path: ${srcRel}`)
    assert(tracked.has(srcRel), `Untracked workbench asset: ` + srcRel)
    const raw = await fs.readFile(source)
    const outRel = `data/${destName}`
    const target = path.join(stage, outRel)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, raw, { flag: 'wx' })
    if (!manifest.files.includes(outRel)) manifest.files.push(outRel)
  }
  await preparePublicData(stage, temp)
  // Registry mirrors refuse packages above 256 MiB unpacked (npmmirror); the plugin reads `<name>.gz` (lib/data-file.js).
  for (const [, name, compress] of sharedWorkbenchData) {
    if (!compress) continue
    const plain = path.join(stage, 'data', name)
    await fs.writeFile(plain + '.gz', gzipSync(await fs.readFile(plain), { level: 9 }), { flag: 'wx' })
    await fs.rm(plain)
    const listed = manifest.files.indexOf('data/' + name)
    assert(listed >= 0, `data/${name} is not in the plugin files list`)
    manifest.files[listed] = 'data/' + name + '.gz'
  }
  for (const rel of compressedRuntimeData) {
    const plain = path.join(core, rel)
    if (await fs.access(plain).then(() => true, () => false)) {
      await fs.writeFile(plain + '.gz', gzipSync(await fs.readFile(plain), { level: 9 }), { flag: 'wx' })
      await fs.rm(plain)
    }
  }
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const names = (await checkReleaseTree(stage)).sort()
  const unpacked = (await Promise.all(names.map(async name => (await fs.stat(path.join(stage, name))).size))).reduce((a, b) => a + b, 0)
  assert(unpacked < MIRROR_LIMIT, `Standalone package unpacks to ${unpacked} bytes; registry mirrors refuse ${MIRROR_LIMIT} or more`)
  const expected = new Set(names.map(name => 'package/' + name))
  for (const file of ['package.json', 'dist/bin/sagemed-cli.js', 'dist/bin/sagemed-cli-dev.js', 'dist/core/installer/engine/index.js', 'dist/core/installer/engine/shared.js', 'dist/core/installer/engine/orchestrate.js', 'dist/indexes/catalog-index.json.gz', 'domain_resources/entry-index.json.gz', 'dist/indexes/search-index.json.gz', 'docs/schemas/entry.schema.json', ...[...cliDependencies.keys()].map(n => `node_modules/${n}/package.json`)]) assert(expected.has(`package/${runtime}/${file}`), `Missing runtime file: ${file}`)
  for (const name of pluginDependencies.keys()) assert(expected.has(`package/node_modules/${name}/package.json`))
  const result = path.join(temp, 'standalone.tgz')
  // npm pack normally prunes nested node_modules. Write the reviewed, explicit file set instead.
  await tar.c({ file: result, cwd: stage, prefix: 'package', gzip: true, portable: true, noMtime: true, strict: true }, names)
  assert.deepEqual(await inspectArchive(result, name => expected.has(name)), expected)
  assert.deepEqual(await inputs(), before, 'Compiler inputs changed during pack')
  assert.deepEqual(await digest(before), sourceHashes, 'Compiler inputs changed during pack')
  const archive = path.join(out, pack.filename)
  const published = await publishStandalone(result, archive)
  console.log(JSON.stringify({ ...published, bytes: (await fs.stat(archive)).size, unpacked, files: names.length, pluginDependencies: [...pluginDependencies.keys()], cliDependencies: [...cliDependencies.keys()], checkedReferences, checkedReceipts }))
} finally {
  assert(path.dirname(temp) === out && path.basename(temp).startsWith('.pack-') && await fs.realpath(temp) === temp)
  await fs.rm(temp, { recursive: true, force: true })
}
