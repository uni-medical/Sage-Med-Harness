import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  loadUserInstallOverrides,
  matchingUserInstallOverride,
} from '../../dist/core/catalog/user-install-overrides.js'
import { Catalog } from '../../integrations/shusheng-qingnang/lib/catalog.js'
import { createMarket } from '../../integrations/shusheng-qingnang/lib/market.js'
import { loadMarketInstallEntries } from '../../integrations/shusheng-qingnang/lib/market-reference.js'
import { installationSupport } from '../../integrations/shusheng-qingnang/lib/creator/mcp-imports.js'
import { matchesMarketPlan } from '../../integrations/shusheng-qingnang/lib/creator/component-preflight.js'
import { registerServer } from '../../integrations/shusheng-qingnang/lib/server.js'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CLI_BIN = join(ROOT, 'dist', 'bin', 'sagemed-cli.js')

test('the shared Entry QA schema matches the published policy and CLI eligibility rules', async () => {
  const { Ajv2020 } = await import('ajv/dist/2020.js')
  const { entryQaRecord, parseEntryQaPolicy } = await import('../../dist/core/catalog/entry-qa-policy.js')
  const ajv = new Ajv2020({ strict: false, validateFormats: false, ownProperties: true })
  const load = path => JSON.parse(readFileSync(join(ROOT, path), 'utf8'))
  const valid = ajv.compile(load('docs/schemas/entry-qa-policy.schema.json'))
  const published = load('domain_resources/policies/entry-qa-policy.json')
  assert.ok(valid(published), ajv.errorsText(valid.errors))
  const id = 'a'.repeat(64)
  for (const status of ['installed', 'failed', 'configure']) {
    for (const verificationMode of ['installation', 'startup']) {
      for (const installation of ['passed', 'not-applicable', 'failed', 'unverified']) {
        for (const startup of ['passed', 'not-applicable', 'requires-credentials', 'not-run', 'skipped', 'failed', 'timeout']) {
          const record = entryQaRecord(id, { status, verificationMode, installation, startup,
            observedAt: '2026-12-17T00:00:00Z', evidenceSha256: 'b'.repeat(64) })
          const claim = { schemaVersion: 1, records: { [id]: { ...record, eligible: true } } }
          assert.equal(valid(claim), record.eligible, JSON.stringify(record))
          if (!record.eligible) assert.throws(() => parseEntryQaPolicy(claim))
          // A maintainer may withhold eligibility even when both stages passed.
          claim.records[id].eligible = false
          assert.ok(valid(claim), ajv.errorsText(valid.errors))
          assert.equal(parseEntryQaPolicy(claim).records[id].eligible, false)
        }
      }
    }
  }
})

test('published QA matches live Entry identities and unavailable revisions stay candidate', async () => {
  const { findEntry, loadEntryIndex } = await import('../../dist/core/catalog/entry-index.js')
  const { entryQaIdentity, entryQaRecord, validateFormalEntryQa, loadEntryQaPolicy } = await import('../../dist/core/catalog/entry-qa-policy.js')
  const { lookupUnavailableUpstream } = await import('../../dist/core/installer/engine/upstream-availability.js')
  const [index, policy] = await Promise.all([loadEntryIndex(), loadEntryQaPolicy(ROOT)])
  const ids = new Set(index.entries.map(entryQaIdentity))
  assert.equal(ids.size, index.entries.length)
  assert.equal(Object.keys(policy.records).length, ids.size)
  const gated = index.entries.filter(e => e.trust === 'formal' && policy.records[entryQaIdentity(e)].startup === 'requires-credentials')
  assert.equal(validateFormalEntryQa(index.entries, policy), gated.length)
  if (gated.length) {
    const sample = gated[0]
    assert.throws(() => validateFormalEntryQa([{...sample,install:{...sample.install,requiredEnvRefs:[]}}], policy), /required_env_refs/)
    assert.throws(() => validateFormalEntryQa([{...sample,install:{...sample.install,installability:'inspect'}}], policy), /configure/)
  }
  for (const entry of index.entries) {
    const receipt = policy.records[entryQaIdentity(entry)]
    assert.ok(receipt, entry.id)
    const observed = entryQaRecord(entryQaIdentity(entry), receipt, receipt.stableId)
    assert.deepEqual(observed,receipt,entry.id)
    if (entry.trust === 'formal') assert.equal(receipt.eligible, true, entry.id)
    const github = entry.source.repository.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)$/i)
    if (!github || !lookupUnavailableUpstream(github[1], github[2], entry.source.revision)) continue
    assert.equal(receipt.eligible, false, entry.id)
    assert.equal(receipt.installation, 'failed', entry.id)
    assert.equal(entry.trust, 'candidate', entry.id)
    assert.equal(entry.install?.requiresAllowUnreviewed, true, entry.id)
    assert.equal(entry.install?.installability, 'inspect', entry.id)
    assert.equal(entry.install?.verification, 'listed', entry.id)
  }
  // Distinct source variants retain their own fixed path, Entry ID and QA identity.
  const variants = [
    ['skill:mims-harvard/tooluniverse/mims-harvard-tooluniverse-plugin-skills-tooluniverse-d627580a', 'plugin/skills/tooluniverse'],
    ['skill:mims-harvard/tooluniverse/mims-harvard-tooluniverse-skills-tooluniverse-646ce9ed', 'skills/tooluniverse'],
    ['skill:mims-harvard/tooluniverse/mims-harvard-tooluniverse-plugins-tooluniverse-skills-tooluniverse-data-e02ce0f3', 'plugins/tooluniverse/skills/tooluniverse-data-integration-analysis'],
    ['skill:mims-harvard/tooluniverse/mims-harvard-tooluniverse-plugin-skills-tooluniverse-data-integration-an-457143a6', 'plugin/skills/tooluniverse-data-integration-analysis'],
  ]
  for (const [id, path] of variants) {
    const entry = findEntry(index, id)
    assert.equal(entry?.id, id)
    assert.equal(entry.selection, path)
    assert.ok(policy.records[entryQaIdentity(entry)])
  }
  assert.equal(findEntry(index, 'skill:anthropics/knowledge-work-plugins/anthropics-knowledge-work-plugins-bio-research-skills-scvi-tools-17d5d49b'), undefined)
})

test('sandbox blocks unavailable candidates and records a local override for a failed formal install', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sm-sandbox-home-'))
  const sandbox = join(home, 'fixed-sandbox')
  const overridesPath = join(home, 'install-overrides.json')
  const deadEntryId = 'skill:jaechang-hits/sciagent-skills/jaechang-hits-sciagent-skills-skills-scientific-writing-citation-managem-0b661c84'
  const formalOfflineSkillId = 'skill:rrmaram2000/matlab-toolbox-skills/matlab-deep-learning-v2-2fbcc505'
  const testEnv = {
    ...process.env,
    DSH_HOME: home,
    HOME: home,
    USERPROFILE: home,
    DSH_MED_USER_INVENTORY: join(home, 'user-inventory'),
    DSH_MED_USER_INSTALL_OVERRIDES: overridesPath,
  }
  try {
    // 1. Permanently 404 SciAgent-Skills is officially candidate: blocked without --allow-unreviewed, and with --allow-unreviewed fails fast while cleaning --sandbox
    let blockedWithoutFlag = false
    try {
      execFileSync(process.execPath, [CLI_BIN, 'install', deadEntryId, '--sandbox', sandbox, '--json'], {
        cwd: ROOT, env: testEnv, encoding: 'utf8', timeout: 25_000,
      })
    } catch (error) {
      blockedWithoutFlag = /--allow-unreviewed/i.test(`${error.stderr ?? ''}${error.stdout ?? ''}`)
    }
    assert.equal(blockedWithoutFlag, true, 'Expected dead-404 SciAgent-Skills to require --allow-unreviewed as official candidate')

    let failedDead404 = false
    try {
      execFileSync(process.execPath, [CLI_BIN, 'install', deadEntryId, '--allow-unreviewed', '--sandbox', sandbox, '--json'], {
        cwd: ROOT, env: testEnv, encoding: 'utf8', timeout: 25_000,
      })
    } catch (error) {
      failedDead404 = /upstream-repository-unavailable/i.test(`${error.stderr ?? ''}${error.stdout ?? ''}`)
    }
    assert.equal(failedDead404, true, 'Expected dead-404 SciAgent-Skills install with --allow-unreviewed to fail with upstream-repository-unavailable')
    assert.equal(existsSync(sandbox), false, 'Sandbox directory must be cleaned up even on dead-404 failure')

    // 2. Deterministic failure on an official formal offline skill into --sandbox cleans sandbox and auto-demotes locally in install-overrides.json
    let formalFailed = false
    try {
      execFileSync(process.execPath, [
        CLI_BIN, 'install', formalOfflineSkillId,
        '--sha256', '0'.repeat(64),
        '--sandbox', sandbox, '--json',
      ], {
        cwd: ROOT, env: testEnv, encoding: 'utf8', timeout: 25_000,
      })
    } catch {
      formalFailed = true
    }
    assert.equal(formalFailed, true, 'Expected formal skill with invalid --sha256 option to fail deterministically')
    assert.equal(existsSync(sandbox), false, 'Sandbox directory must be cleaned up even on formal failure')
    const overrides = await loadUserInstallOverrides(overridesPath)
    const recorded = overrides.entries.find(row => row.id === formalOfflineSkillId)
    assert.ok(recorded, 'Expected unified user install override row to be recorded')
    assert.equal(recorded.officialTrust, 'formal')
    assert.equal(recorded.trust, 'candidate')
    assert.equal(recorded.autoDemoted, true)
    assert(recorded.reason && recorded.reason.length > 0)
    assert.equal(
      matchingUserInstallOverride(overrides, {
        id: formalOfflineSkillId,
        source: recorded.source,
        componentId: recorded.componentId,
      })?.trust,
      'candidate',
    )
    const rawOnDisk = readFileSync(overridesPath, 'utf8')
    assert.equal(rawOnDisk.includes('dsh-med-user-install-overrides'), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('fixed Python MCP launch flags stay in args and permit workbench preflight offline', async () => {
  const { githubSourcePackagePlan } = await import('../../dist/core/installer/engine/github.js')
  for (const args of [['--transport','stdio'], ['mcp']]) {
    const pin = {
      repository: 'https://github.com/fixture/launch-test', revision: '7'.repeat(40),
      packageName: 'launch-test', kind: 'python', version: '1.0.0', bin: 'launch-test', requiredArgs: args,
    }
    const plan = githubSourcePackagePlan('mcp', pin.repository, pin, 'python', tmpdir(), {
      install: { specifier: 'pypi:launch-test@1.0.0', args: [], serverName: 'launch-test' },
    })
    // The catalog supplies the concrete protocol tool after package planning.
    plan.details.expectedTool = 'query'
    assert.deepEqual(plan.details.args, args)
    assert.equal(plan.details.requiredArgs, undefined)
    assert.equal(installationSupport(plan, { entryId: 'mcp:fixture/launch-test/query' }).supported, true)
  }
})

test('fixed launch args (--transport stdio / mcp) are placed in args, not requiredArgs, unblocking Monarch/MyGene/ClawBio',
  { skip: process.env.DSH_MED_TEST_GITHUB_PLANS !== '1' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'sm-reqargs-'))
  try {
    const ids = [
      'mcp:nickzren/monarch-mcp/autocomplete',
      'mcp:nickzren/mychem-mcp/batch_get_chemicals',
      'mcp:nickzren/mydisease-mcp/batch_get_diseases',
      'mcp:nickzren/mygene-mcp/build_complex_query',
      'mcp:clawbio/clawbio/clawbio_list_skills',
    ]
    for (const id of ids) {
      const out = execFileSync(process.execPath, [CLI_BIN, 'metaharness', 'install', id, '--dry-run', '--json'], {
        cwd: ROOT,
        env: { ...process.env, DSH_HOME: home, HOME: home, USERPROFILE: home },
        encoding: 'utf8',
        timeout: 20_000,
      })
      const parsed = JSON.parse(out)
      assert.equal(parsed.status, 'planned', `${id} should plan cleanly`)
      assert.equal(parsed.plan.details.requiredArgs, undefined, `${id} must not pollute requiredArgs with fixed launch flags`)
      assert(Array.isArray(parsed.plan.details.args) && parsed.plan.details.args.length > 0, `${id} must keep fixed flags in args`)
      const support = installationSupport(parsed.plan, { entryId: id })
      assert.equal(support.supported, true, `Expected ${id} to be supported in Workbench, got ${JSON.stringify(support)}`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('market detail exposes currentVerification and preflight aligns matchesMarketPlan + platform-unsupported without 503', async () => {
  const catalog = new Catalog(join(ROOT, 'integrations', 'shusheng-qingnang', 'data'))
  const installEntries = await loadMarketInstallEntries({ catalogDir: ROOT, ecosystemDir: ROOT })
  const market = createMarket(catalog, installEntries)

  // 1. currentVerification populated from latest entry-qa-policy.json + catalog-index.json
  const monarchDetail = market.detail('mcp:nickzren/monarch-mcp/autocomplete')
  assert(monarchDetail?.currentVerification, 'Expected currentVerification on market detail')
  assert.equal(monarchDetail.currentVerification.trust, 'formal')
  assert.equal(monarchDetail.currentVerification.qaStatus, 'installed')
  assert.equal(monarchDetail.currentVerification.installation, 'passed')

  // 2. matchesMarketPlan succeeds with fresh catalogSpecifier for Apple Health DuckDB/ES/XML & genomics-assembly
  const home = mkdtempSync(join(tmpdir(), 'sm-preflight-match-'))
  try {
    const matchTargets = [
      'mcp:the-momentum/apple-health-mcp-server/get_health_summary_duckdb',
      'mcp:the-momentum/apple-health-mcp-server/get_health_summary_es',
      'mcp:the-momentum/apple-health-mcp-server/get_xml_by_type',
      'skill:mdbabumiamssm/llms-universal-life-science-and-clinical-skills-/genomics-assembly-507df3b7',
    ]
    for (const id of matchTargets) {
      const row = market.detail(id)
      assert(row?.install?.catalogSpecifier, `Expected fresh catalogSpecifier for ${id}`)
      const baseEntry = catalog.row(row.nativeEntryId ?? id)
      const entry = { ...baseEntry, revision: row.revision ?? baseEntry.revision, install: { ...baseEntry.install, specifier: row.install.catalogSpecifier } }
      const out = execFileSync(process.execPath, [CLI_BIN, 'metaharness', 'install', id, '--dry-run', '--json'], {
        cwd: ROOT,
        env: { ...process.env, DSH_HOME: home, HOME: home, USERPROFILE: home },
        encoding: 'utf8',
        timeout: 20_000,
      })
      const data = JSON.parse(out)
      assert.equal(matchesMarketPlan(data, entry), true, `Expected matchesMarketPlan to succeed for ${id}`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }

  // 3. /market/preflight returns 200 platform-unsupported (never 503) when a Linux-only adapter fails on non-Linux
  let route = null
  const mockCtx = {
    get: () => null,
    webServer: { register: r => { route = r; return () => {} } },
  }
  const mockCreator = {
    store: { root: tmpdir() },
    ecosystem: {
      executeCli: async () => ({
        status: 'failed',
        exitCode: 1,
        data: { error: { message: 'The reviewed Boltz2 CPU engine requires Linux x86-64' } },
      }),
    },
  }
  const srv = registerServer(mockCtx, { catalogDir: ROOT, ecosystemDir: ROOT }, catalog, { list: () => [] }, {}, {
    creator: mockCreator,
    getMarket: async () => market,
  })
  try {
    assert(route, 'Expected server route to register')
    let resStatus = 0, resBody = ''
    await route.handler(
      { method: 'GET', url: '/api/qingnang-creator/market/preflight?id=' + encodeURIComponent('mcp:mims-harvard/tooluniverse/get_scvi_tools_info'), headers: {} },
      { writeHead: s => { resStatus = s }, end: b => { resBody = String(b) } },
    )
    assert.equal(resStatus, 200)
    assert.equal(JSON.parse(resBody).status, 'platform-unsupported')
  } finally {
    srv.disposer()
  }
})

test('Step 2 fixes: multi-server catalogSpecifier, NODE_ENV guard, github-pypi ?bin=, dead-404 Skill, and Windows short skill home', async () => {
  const { configurationFields } = await import('../../integrations/shusheng-qingnang/lib/creator/component-configuration.js')
  const { installationSupport } = await import('../../integrations/shusheng-qingnang/lib/creator/mcp-imports.js')
  const { componentHome } = await import('../../integrations/shusheng-qingnang/lib/creator/component-home.js')

  // NODE_ENV allowed, NODE_OPTIONS still blocked
  const allowed = configurationFields({ details: { envRefs: ['LOG_LEVEL', 'NODE_ENV'] } })
  assert.deepEqual(allowed.map(f => f.name), ['LOG_LEVEL', 'NODE_ENV'])
  assert.throws(() => configurationFields({ details: { envRefs: ['NODE_OPTIONS'] } }), /Unsupported service environment references/)

  // github-pypi with ?bin= (no ?path=) supported
  const rwaPlan = {
    type: 'mcp',
    verification: 'catalog-reviewed',
    requiresAllowUnreviewed: false,
    revision: '51dcaa8a22b8ee54cdcc864a7d3e92d63f2c4a1d',
    resolvedSource: 'github:Intersect-Collaborations-LLC/research-workflow-assistant?bin=mcp#51dcaa8a22b8ee54cdcc864a7d3e92d63f2c4a1d',
    details: {
      providerKind: 'github-pypi',
      transport: 'stdio',
      repository: 'https://github.com/Intersect-Collaborations-LLC/research-workflow-assistant',
      packageName: 'research-workflow-assistant',
      version: '2026.06.30',
      providerPath: process.platform === 'win32' ? 'C:\\tmp\\provider' : '/tmp/provider',
      expectedTool: 'export_stored_bibliography',
    },
  }
  assert.equal(installationSupport(rwaPlan).supported, true)

  // Dead-404 Skill returns unsupported cleanly
  const deadPlan = {
    type: 'skill',
    installability: 'unsupported',
    details: { unsupportedReason: 'upstream-repository-unavailable' },
  }
  assert.equal(installationSupport(deadPlan).status, 'unsupported')

  // Windows short componentHome protects skill: paths
  const winSkillHome = componentHome('C:\\Users\\demo\\AppData\\Roaming\\dsh-desktop\\deep\\creator', 'skill:demo/deep-skill', { platform: 'win32', home: 'C:\\Users\\demo' })
  assert(winSkillHome.length < 100, `Expected short Windows skill home, got ${winSkillHome}`)
})

test('Full 262-target Windows sweep fixes: stdio-MCP CLIs, clinica GBK mode, POSIX-only guard, cargo basename, and notebooklm-mcp bin', async () => {
  const { reviewedCliUsesStdioMcp, reviewedCliAvoidsPythonUtf8Mode, reviewedWindowsUnsupportedCli } = await import('../../dist/core/installer/engine/cli-source-adapters.js')
  const { reviewedPypiCliUsesStdioMcp } = await import('../../dist/core/installer/runtime/pypi-mcp-compatibility.js')
  const { pythonConsoleLaunch } = await import('../../dist/core/installer/engine/python.js')
  const { sourceCargoExecutable } = await import('../../dist/core/installer/engine/shared.js')

  // 11 stdio-MCP CLIs
  assert.equal(reviewedCliUsesStdioMcp('https://github.com/grll/pubmedmcp', 'b50dd67f949876bad0f8ffeee9aab31f8c113149', 'pubmedmcp', 'pubmedmcp'), true)
  for (const [pkg, cmd] of [
    ['bibliography-manager', 'bibliography-manager'],
    ['semantic-scholar-server', 'semantic-scholar-server'],
    ['zotero-server', 'zotero-server'],
    ['europe-pmc-server', 'europe-pmc-server'],
    ['openalex-server', 'openalex-server'],
    ['zotero-local-server', 'zotero-local-server'],
    ['pubmed-mcp-server', 'pubmed-server'],
    ['prisma-tracker', 'prisma-tracker'],
  ]) {
    assert.equal(reviewedCliUsesStdioMcp('https://github.com/Intersect-Collaborations-LLC/research-workflow-assistant', '51dcaa8a22b8ee54cdcc864a7d3e92d63f2c4a1d', pkg, cmd), true, `Expected RWA CLI ${cmd} to use stdio MCP`)
  }
  assert.equal(reviewedPypiCliUsesStdioMcp({
    type: 'cli', packageName: 'encode-toolkit', version: '0.3.4', entrypoint: 'encode-toolkit',
    integrity: 'sha256:f5c21278207f468f58716b3db678ee6447ab38123760b53a32f0bef939483760',
  }), true)
  assert.equal(reviewedPypiCliUsesStdioMcp({
    type: 'cli', packageName: 'openemr-mcp', version: '0.1.0', entrypoint: 'openemr-mcp',
    integrity: 'sha256:437aa3fce346a1e3c446458f4c64323fa1a5b3fefff75a00719e20d8d9b1dee2',
  }), true)

  // clinica Windows OEM codepage launch omits -X utf8
  assert.equal(reviewedCliAvoidsPythonUtf8Mode('https://github.com/aramis-lab/clinica', '71d014731410ae52bc7ba9192b9c3e84eff61383', 'clinica', 'clinica', 'win32'), true)
  assert.equal(reviewedCliAvoidsPythonUtf8Mode('https://github.com/aramis-lab/clinica', '71d014731410ae52bc7ba9192b9c3e84eff61383', 'clinica', 'clinica', 'linux'), false)
  const normalLaunch = pythonConsoleLaunch('/tmp/p', 'clinica', 'clinica', [], true, false)
  const noUtf8Launch = pythonConsoleLaunch('/tmp/p', 'clinica', 'clinica', [], true, true)
  assert(normalLaunch.args.includes('utf8'))
  assert(!noUtf8Launch.args.includes('utf8'))

  // POSIX-only CLIs cleanly flagged on win32 only
  assert.match(reviewedWindowsUnsupportedCli('https://github.com/genomoncology/biomcp', '867e2efea8bfb6ccd6aad2cc93ef353c1bb8c2ab', 'biomcp-news-spike', 'biomcp-news-pipeline', 'win32') ?? '', /^platform-unsupported:/)
  assert.equal(reviewedWindowsUnsupportedCli('https://github.com/genomoncology/biomcp', '867e2efea8bfb6ccd6aad2cc93ef353c1bb8c2ab', 'biomcp-news-spike', 'biomcp-news-pipeline', 'linux'), undefined)
  assert.match(reviewedWindowsUnsupportedCli('https://github.com/pwwang/immunopipe', '41bef14338c0dd1683c87ed5d58778369787d0b3', 'immunopipe', 'immunopipe', 'win32') ?? '', /^platform-unsupported:/)
  assert.equal(reviewedWindowsUnsupportedCli('https://github.com/pwwang/immunopipe', '41bef14338c0dd1683c87ed5d58778369787d0b3', 'immunopipe', 'immunopipe', 'linux'), undefined)

  // sourceCargoExecutable preserves cargo basename (never resolves rustup proxy to rustup.exe)
  const cargo = await sourceCargoExecutable()
  if (cargo !== undefined) {
    assert.match(cargo, /cargo(?:\.exe)?$/i, `Expected cargo executable basename, got ${cargo}`)
  }
})
