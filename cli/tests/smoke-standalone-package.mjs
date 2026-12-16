// Smoke a standalone workbench archive without a DSH host or desktop profile.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import * as tar from 'tar'
import { checkReleaseTree } from '../scripts/standalone-audit.mjs'
import { inspectArchive, verifyStandaloneChecksum } from '../scripts/release-staging.mjs'

const { values, positionals } = parseArgs({
  options: { 'require-checksum': { type: 'boolean' } },
  allowPositionals: true,
})
assert(positionals.length === 1 && positionals[0], 'Usage: node cli/tests/smoke-standalone-package.mjs <standalone.tgz | output-directory> [--require-checksum]')
const input = path.resolve(positionals[0])
const info = await fs.lstat(input)
let archive = input
if (info.isDirectory()) {
  const archives = (await fs.readdir(input, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith('.tgz'))
  assert.equal(archives.length, 1, `Expected exactly one standalone .tgz in ${input}`)
  archive = path.join(input, archives[0].name)
} else assert(info.isFile() && input.endsWith('.tgz'), 'Supply a standalone .tgz or its output directory')

const verification = await verifyStandaloneChecksum(archive)
if (values['require-checksum']) assert(verification.checksumVerified, `Missing standalone checksum: ${archive}.sha256`)
const temporary = await fs.mkdtemp(path.join(tmpdir(), 'sagemed-standalone-smoke-'))
const home = path.join(temporary, 'home')
const extracted = path.join(temporary, 'archive')
try {
  await inspectArchive(archive, name => name === 'package' || name.startsWith('package/'))
  await fs.mkdir(extracted, { recursive: true })
  await tar.x({ file: archive, cwd: extracted, strict: true })
  await checkReleaseTree(path.join(extracted, 'package'))
  const runtime = path.join(extracted, 'package', 'runtime', 'dsh-med')
  const required = [
    'dist/bin/sagemed-cli.js', 'dist/commands/create/create-cli.js', 'dist/core/installer/engine/index.js', 'dist/core/installer/engine/types.js', 'dist/core/installer/engine/shared.js',
    'dist/core/installer/engine/python.js', 'dist/core/installer/engine/github.js', 'dist/core/installer/engine/mcp.js', 'dist/core/installer/engine/cli.js', 'dist/core/installer/engine/literature-bun.js',
    'dist/core/installer/engine/skill.js', 'dist/core/installer/engine/skill-manifest.js', 'dist/core/installer/engine/skill-manifest-repairs.js', 'dist/core/installer/engine/skill-archives.js',
    'dist/core/installer/engine/orchestrate.js', 'dist/commands/metaharness/preset-bundle.js', 'dist/commands/metaharness/mcp-scope.js', 'domain_resources/install/patches/skill-manifest-repairs.json',
  ]
  for (const file of required) assert((await fs.lstat(path.join(runtime, file))).isFile(), `Missing standalone runtime file: ${file}`)
  for (const dataFile of ['dist/indexes/catalog-index.json', 'domain_resources/entry-index.json', 'dist/indexes/search-index.json']) {
    const exists = await fs.lstat(path.join(runtime, dataFile)).then(s => s.isFile(), () => false)
      || await fs.lstat(path.join(runtime, dataFile + '.gz')).then(s => s.isFile(), () => false)
    assert(exists, `Missing standalone runtime data file: ${dataFile}[.gz]`)
  }
  const receipt = path.join(extracted, 'package', 'examples/generated/receipt.json')
  assert((await fs.lstat(receipt)).isFile(), 'Missing immutable generated Creator example')

  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:DSH_|SAGEMED|QINGNANG|MED_ECO|NODE_OPTIONS|NODE_PATH|CH_DIRNAME$|EVERYCURE_KG_)/i.test(name)))
  Object.assign(env, { DSH_HOME: home, DSH_MED_USER_INVENTORY: path.join(home, 'inventory'),
    DSH_MED_METAHARNESS_HOME: path.join(home, 'harnesses'), DSH_TEST_OFFLINE: '1', NO_COLOR: '1', CI: 'true' })
  const execute = args => {
    const result = spawnSync(process.execPath, [path.join(runtime, 'dist/bin/sagemed-cli.js'), ...args], {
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

  const presetId = 'med-standalone-smoke'
  execute(['metaharness', 'generate', '--id', 'standalone-smoke', '--query', 'Summarize the supplied text', '--preset', presetId])
  const preset = execute(['metaharness', 'assemble', '--id', 'standalone-smoke'])
  assert.equal(preset.status, 'exported')
  assert.equal(preset.presetId, presetId)
  const presetPatch = JSON.parse(await fs.readFile(path.join(preset.bundleDirectory, 'cordis.patch.yml'), 'utf8'))
  assert.equal(presetPatch[0].insert[0].name, '@deepseek-ai/dsh-agent-preset')

  const archivedSkill = execute(['install', 'skill:rrmaram2000/matlab-toolbox-skills/matlab-wavelet-toolbox-v2-7ca108ea', '--install-only', '--json'])
  assert.equal(archivedSkill.status, 'installed')
  assert.equal(archivedSkill.plan.requiresAllowUnreviewed, false)
  assert.equal(archivedSkill.plan.revision, '81b41883296bb03ab746d39cea535a1e11296cca')
  assert(archivedSkill.plan.details.skillSourceArchive?.endsWith('.zip'))
  assert.match(await fs.readFile(path.join(archivedSkill.installedPath, 'LICENSE'), 'utf8'), /Copyright \(c\) 2026 Ritish Maram/)

  const clickHouse = execute(['install', 'mcp:the-momentum/apple-health-mcp-server/get_health_summary_ch', '--dry-run', '--json'])
  assert.equal(clickHouse.status, 'planned')
  assert.equal(clickHouse.plan.revision, '3c6bf3aba687c8d02284ab8eae41b6a1e74289c9')
  if (process.platform === 'win32') {
    assert.equal(clickHouse.plan.installability, 'unsupported')
  } else {
    assert.equal(clickHouse.plan.requiresAllowUnreviewed, false)
    assert.deepEqual(clickHouse.plan.details.envRefs, ['CH_DIRNAME'])
    assert.deepEqual(clickHouse.plan.details.requiredEnvRefs, [])
    assert.match(clickHouse.plan.details.sourceBuildPolicy, /^apple-health-clickhouse-bound-queries-[a-f0-9]{64}$/)
  }

  const duckDb = execute(['install', 'mcp:the-momentum/apple-health-mcp-server/search_health_records_duckdb', '--dry-run', '--json'])
  assert.equal(duckDb.status, 'planned')
  assert.equal(duckDb.plan.details.serverName, 'apple-health-duckdb')
  assert.deepEqual(duckDb.plan.details.requiredEnvRefs, [])
  assert.match(duckDb.plan.details.installedSourceIntegrity, /^sha256:[a-f0-9]{64}$/)
  assert.notEqual(duckDb.plan.details.installedSourceIntegrity, duckDb.plan.details.sourceIntegrity)
  assert((await fs.stat(path.join(runtime, 'domain_resources/install/patches/python-overlays/apple_health_duckdb_queries.py'))).isFile())

  const elasticsearch = execute(['install', 'mcp:the-momentum/apple-health-mcp-server/search_health_records_es', '--dry-run', '--json'])
  assert.equal(elasticsearch.status, 'planned')
  assert.equal(elasticsearch.plan.details.providerKind, 'github-python')
  assert.equal(elasticsearch.plan.details.pythonObject, 'es_reader_router')
  assert.equal(elasticsearch.plan.requiresAllowUnreviewed, false)
  assert.deepEqual(elasticsearch.plan.details.envRefs, ['ES_HOST', 'ES_INDEX', 'ES_PASSWORD', 'ES_PORT', 'ES_USER'])
  assert.deepEqual(elasticsearch.plan.details.requiredEnvRefs, [])

  const search = execute(['search', 'PubMed', '--limit', '5'])
  assert(search.queryId && Number.isInteger(search.total) && search.total > 0 && search.total <= 5)
  assert(Array.isArray(search.entries) && search.entries.length === search.total)
  assert.equal(new Set(search.entries.map(entry => entry.id)).size, search.entries.length)
  assert(search.entries.every(entry => entry.id && entry.name && entry.type))
  assert(search.entries.some(entry => /pubmed/i.test([entry.id, entry.name, entry.description, ...(entry.tags ?? [])].join(' '))))

  const openGenesPrefix = 'mcp:longevity-genie/opengenes-mcp/'
  const openGenesSearch = execute(['search', 'OpenGenes', '--type', 'mcp', '--limit', '10'])
  for (const tool of ['opengenes_db_query', 'opengenes_example_queries', 'opengenes_get_schema_info']) {
    const entry = openGenesSearch.entries.find(row => row.id === openGenesPrefix + tool)
    assert.equal(entry?.inventoryOrigin.route, 'intake', tool)
    assert.equal(entry.trust, 'formal', tool)
  }
  const openGenes = execute(['install', openGenesPrefix + 'opengenes_db_query', '--dry-run', '--json'])
  assert.equal(openGenes.status, 'planned')
  assert.equal(openGenes.plan.details.providerKind, 'github-python')
  assert.equal(openGenes.plan.requiresAllowUnreviewed, false)

  const openMedId = 'mcp:maziyarpanahi/openmed/openmed_list_models'
  const openMedSearch = execute(['search', openMedId, '--limit', '1'])
  assert.equal(openMedSearch.entries[0]?.id, openMedId)
  assert.equal(openMedSearch.entries[0]?.trust, 'formal')
  const openMed = execute(['install', openMedId, '--dry-run', '--json'])
  assert.equal(openMed.plan.details.version, '2.5.0')
  assert.deepEqual(openMed.plan.details.args, ['--transport', 'stdio'])
  assert.equal(openMed.plan.requiresAllowUnreviewed, false)

  const everyCure = execute(['install', 'mcp:pascalwhoop/medical-mcps/everycure_kg_get_schema', '--dry-run', '--json'])
  assert.equal(everyCure.plan.installability, 'configure')
  assert.equal(everyCure.plan.requiresAllowUnreviewed, false)
  assert.equal(everyCure.plan.details.serverName, 'everycure-neo4j')
  assert.deepEqual(everyCure.plan.details.requiredEnvRefs, [
    'EVERYCURE_KG_DEFAULT_DATABASE', 'EVERYCURE_KG_PASSWORD', 'EVERYCURE_KG_URI', 'EVERYCURE_KG_USERNAME',
  ])

  const firstId = search.entries[0].id
  const inspected = execute(['inspect', firstId, '--json'])
  assert(inspected.items?.length > 0, 'inspect failed in compact standalone runtime')
  const rels = execute(['neighbors', firstId, '--json'])
  assert(rels.implementation?.id === firstId || Array.isArray(rels.items), 'neighbors failed in compact standalone runtime')


  const workbench = path.join(extracted, 'package')
  const {cliInstallationSupport} = await import(pathToFileURL(path.join(workbench, 'lib/creator/cli-preparation.js')).href)
  const providerPath = path.join(home, 'provider')
  assert.equal(cliInstallationSupport({type: 'cli', destination: providerPath, revision: 'a'.repeat(40),
    verification: 'catalog-reviewed', requiresAllowUnreviewed: false, details: {providerPath}}).activation, 'native-cli-launcher')
  const {Catalog, defaultDataDir} = await import(pathToFileURL(path.join(workbench, 'lib/catalog.js')).href)
  const {createReferenceMarket, loadMarketInstallEntries} = await import(pathToFileURL(path.join(workbench, 'lib/market-reference.js')).href)
  const {readDataJson} = await import(pathToFileURL(path.join(workbench, 'lib/data-file.js')).href)
  const {entries: bindings} = readDataJson(defaultDataDir(), 'market-install-bindings.json')
  const catalog = new Catalog(defaultDataDir())
  const legacy = {status: {}, detail: () => null}
  const installEntries = await loadMarketInstallEntries({ecosystemDir: runtime})
  const appleCli = installEntries.get('cli:the-momentum/apple-health-mcp-server/start-9eb5603c')
  assert.equal(appleCli.install.installability, 'ready')
  assert.equal(appleCli.install.requiresAllowUnreviewed, false)
  const market = createReferenceMarket(catalog, legacy, installEntries)
  assert(bindings.length > 0)
  for (const binding of bindings) {
    const row = market.detail(binding.referenceId)
    assert.equal(row.nativeEntryId, binding.entryId, binding.referenceId)
    assert.equal(row.install?.entryId, binding.entryId, binding.referenceId)
    assert.equal(row.revision, binding.revision, binding.referenceId)
    assert.equal(row.sourceOnly, false, binding.referenceId)
  }
  assert.equal(market.detail('mcp:dbcls/togomcp/conv').install.installability, 'configure')
  const snomed = market.detail('mcp:sidneybissoli/medical-terminologies-mcp/map_snomed_to_icd10').install
  assert.equal(snomed.installability, 'configure')
  assert.equal(snomed.requiresAllowUnreviewed, false)
  const acmSearch = market.detail('mcp:openags/paper-search-mcp/search_acm').install
  assert.equal(acmSearch.installability, 'ready')
  assert.equal(acmSearch.specifier, 'github:openags/paper-search-mcp?mcp=mcp-acm-cab1b5cc276a')
  for (const tool of ['search_ieee', 'download_ieee', 'read_ieee_paper']) {
    const ieee = market.detail('mcp:openags/paper-search-mcp/' + tool).install
    assert.equal(ieee.installability, 'ready')
    assert.equal(ieee.requiresAllowUnreviewed, false)
    assert.equal(ieee.specifier, acmSearch.specifier)
  }
  assert.match(market.detail('mcp:intersect-collaborations-llc/research-workflow-assistant--crossref-server/check_doi').install.specifier, /\?mcp=mcp-1cad0f1698a8$/)
  const deepResearch = market.detail('dsh-plugin:havingautism/dsh-deepresearch').install
  assert.equal(deepResearch.specifier, 'github:havingautism/dsh-deepresearch#addf906aae8bc5a2daa3fd660d8801b11591b4cf')
  assert.equal(deepResearch.requiresAllowUnreviewed, false)

  const paperId = 'dsh-plugin:user/added/8f60d8af4b57b6f9732b7330'
  const stalePaperId = 'dsh-plugin:user/added/c656389e0304e266a7ca638f'
  assert.equal(market.detail(paperId).localAvailability, 'inventory-required')
  assert.equal(market.detail(paperId).nativeEntryId, null)
  function paperEntry(id, role, revision, digest) {
    const key = id.split('/').at(-1)
    return {id, type: 'dsh-plugin', trust: 'formal', harness: {role},
      source: {repository: 'user-inventory:' + key, revision},
      install: {source: 'user-plugin:' + key + '@' + digest, installability: 'ready', verification: 'passed', requiresAllowUnreviewed: false}}
  }
  const matching = paperEntry(paperId, 'contextMemory', 'e5d6a7dc6e82eae2b79f2d4fb2b2f3c341cb6f64dcc047af50f34caffad8af82', 'a'.repeat(64))
  installEntries.set(paperId, matching)
  installEntries.set(stalePaperId, paperEntry(stalePaperId, 'evaluationFeedback', '0'.repeat(64), 'b'.repeat(64)))
  const scopedMarket = createReferenceMarket(catalog, legacy, installEntries)
  assert.equal(scopedMarket.detail(paperId).nativeEntryId, paperId)
  assert.equal(scopedMarket.detail(paperId).install.specifier, matching.install.source)
  assert.equal(scopedMarket.detail(stalePaperId).localAvailability, 'inventory-required')
  assert.equal(scopedMarket.detail(stalePaperId).nativeEntryId, null)

  process.stdout.write(`${JSON.stringify({
    result: 'PASS', archive: path.basename(archive),
    ...verification,
    runtimeFiles: required.length, emptyInstallList: true, emptyCreateHistory: true, pubmedHits: search.total,
    marketInstallBindings: bindings.length, archivedSkillInstalled: true, clickHouseSourcePlanned: true, creatorCliPreparationAvailable: true,
    hostRequired: false, configSupplied: false,
  }, null, 2)}\n`)
} finally {
  assert.equal(path.dirname(temporary), tmpdir())
  assert(path.basename(temporary).startsWith('sagemed-standalone-smoke-'))
  await fs.rm(temporary, { recursive: true, force: true })
}
