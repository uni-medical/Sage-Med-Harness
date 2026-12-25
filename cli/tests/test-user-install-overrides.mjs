// LOCKED: false
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  applyUserInstallOverridesToEntry,
  completedInstallOnly,
  isPassingUserInstallQa,
  loadUserInstallOverrides,
  matchingUserInstallOverride,
  parseUserInstallOverrides,
  parseUserInstallOverrideSpec,
  recordUserInstallDemotion,
  recordUserInstallPromotion,
  resolveSystemInstallRecord,
} from '../core/catalog/user-install-overrides.js'
import { loadCatalog } from '../core/catalog/catalog.js'
import { loadEntryQaPolicy, parseEntryQaPolicy } from '../core/catalog/entry-qa-policy.js'
import { loadCliEntryIndex, loadOfficialCliEntryIndex } from '../core/catalog/cli-inventory.js'
import { findEntry, loadEntryIndex } from '../core/catalog/entry-index.js'
import { buildInstallQaObservation, isTransientInstallFailure, shouldDeferCredentialGatedStartup } from '../core/installer/engine/install-execution.js'
import { lookupUnavailableUpstream } from '../core/installer/engine/upstream-availability.js'
import { providerProcessEnvironment } from '../core/installer/runtime/provider-process-environment.js'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const SAGEMED_BIN = resolve(REPO_ROOT, 'dist/bin/sagemed-cli.js')
const SAGEMED_DEV_BIN = resolve(REPO_ROOT, 'dist/bin/sagemed-cli-dev.js')
const OFFICIAL_INDEX = resolve(REPO_ROOT, 'domain_resources/entry-index.json')
const OFFICIAL_QA_POLICY = resolve(REPO_ROOT, 'domain_resources/policies/entry-qa-policy.json')
const OFFLINE_SKILL_ID = 'skill:rrmaram2000/matlab-toolbox-skills/matlab-wavelet-toolbox-v2-7ca108ea'
const FORMAL_CLI_WITH_ENV_ID = 'cli:arcinstitute/sragent/sragent-3af3a53a'
const FORMAL_REMOTE_CONFIGURE_ID = 'mcp:u14app/deep-research/deep-research'

function sha256File(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function runCli(bin, args, env) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  })
}

test('two-file formal<->candidate lifecycle, saved install reuse, and iterative repair loop', async () => {
  const work = await mkdtemp(join(tmpdir(), 'sagemed-repair-test-'))
  const dshHome = join(work, 'dsh-home')
  const userInventory = join(work, 'user-inventory')
  const overridesPath = join(userInventory, 'install-overrides.json')
  const officialBeforeSha = sha256File(await readFile(OFFICIAL_INDEX))
  const qaBeforeSha = sha256File(await readFile(OFFICIAL_QA_POLICY))

  const env = {
    DSH_HOME: dshHome,
    DSH_MED_USER_INVENTORY: userInventory,
    DSH_MED_USER_INSTALL_OVERRIDES: overridesPath,
    DSH_TEST_OFFLINE: '1',
    NO_COLOR: '1',
  }

  try {
    const [officialIndex, catalog, qaPolicy] = await Promise.all([
      loadOfficialCliEntryIndex(),
      loadCatalog(),
      loadEntryQaPolicy(REPO_ROOT),
    ])
    const officialSkill = findEntry(officialIndex, OFFLINE_SKILL_ID)
    assert(officialSkill && officialSkill.trust === 'formal' && officialSkill.install?.source, 'offline formal skill fixture must exist')
    const sysRecord = resolveSystemInstallRecord(officialSkill, catalog, qaPolicy)
    assert.equal(sysRecord.systemReady, true)
    assert.equal(sysRecord.pluginSpecPresent, true)
    assert.equal(sysRecord.qaPolicyEligible, true)

    // 1. Demote formal -> candidate in user file only; official catalog must stay untouched.
    const demoteRes = runCli(SAGEMED_DEV_BIN, ['repair', 'demote', OFFLINE_SKILL_ID, '--reason', 'local DSH check failed', '--json'], env)
    assert.equal(demoteRes.status, 0, demoteRes.stderr)
    const demoteJson = JSON.parse(demoteRes.stdout)
    assert.equal(demoteJson.status, 'demoted')
    assert.equal(demoteJson.officialTrust, 'formal')
    assert.equal(demoteJson.effectiveTrust, 'candidate')
    assert.equal(demoteJson.officialCatalogUnchanged, true)
    assert.equal(demoteJson.userOverridesPath, overridesPath)

    // 2. Inspect and CLI inventory immediately observe effectiveTrust=candidate while officialTrust stays formal.
    const inspectRes = runCli(SAGEMED_BIN, ['inspect', OFFLINE_SKILL_ID, '--section', 'configuration', '--json'], env)
    assert.equal(inspectRes.status, 0, inspectRes.stderr)
    const inspectJson = JSON.parse(inspectRes.stdout)
    assert.equal(inspectJson.officialTrust, 'formal')
    assert.equal(inspectJson.effectiveTrust, 'candidate')
    assert.equal(inspectJson.userInstallOverride.trust, 'candidate')

    // 3. Direct install refuses manually demoted candidate without --allow-unreviewed and hints repair run.
    const blockedInstall = runCli(SAGEMED_BIN, ['install', OFFLINE_SKILL_ID, '--install-only', '--json'], env)
    assert.notEqual(blockedInstall.status, 0)
    assert.match(blockedInstall.stderr, /repair run/)

    // 4. Promote without passing QA fails closed.
    const blockedPromote = runCli(SAGEMED_DEV_BIN, ['repair', 'promote', OFFLINE_SKILL_ID, '--reason', 'manual guess', '--json'], env)
    assert.notEqual(blockedPromote.status, 0)
    assert.match(blockedPromote.stderr, /verified passing installation/)

    // A stage-one request succeeds without advancing trust or replacing prior evidence.
    const beforeProbe = await readFile(overridesPath)
    const probe = runCli(SAGEMED_BIN, ['install', 'repair', 'run', OFFLINE_SKILL_ID,
      '--install-only', '--no-user-path', '--env-ref', 'LOCAL_ANALYSIS_API_KEY', '--sandbox', join(work, 'probe'), '--json'], env)
    assert.equal(probe.status, 0, probe.stderr || probe.stdout)
    const probeJson = JSON.parse(probe.stdout)
    assert.equal(probeJson.promoted, false)
    assert.equal(probeJson.effectiveTrust, 'candidate')
    assert.equal(probeJson.roundResults[0].promoted, false)
    assert.equal(probeJson.roundResults[0].sandboxCleaned, true)
    assert.ok(!existsSync(join(dshHome, 'skills', 'matlab-wavelet-toolbox-v2')))
    assert.equal(completedInstallOnly(probeJson.qa), true)
    assert.equal(isPassingUserInstallQa(probeJson.qa), false)
    const stage = runCli(SAGEMED_BIN, ['install', 'verify', OFFLINE_SKILL_ID, '--install-only', '--json'], env)
    assert.equal(stage.status, 0, stage.stderr || stage.stdout)
    const checked = JSON.parse(stage.stdout)
    assert.equal(checked.passed, true)
    assert.equal(checked.ready, false)
    assert.equal(checked.checks[0].sandboxCleaned, true)
    assert.equal(isPassingUserInstallQa(checked.checks[0].qa), false)
    assert.deepEqual(await readFile(overridesPath), beforeProbe)

    // 5. Iterative repair loop via --plan-file: round 1 fails fast (nonexistent source), round 2 succeeds (offline skill source) and restores formal!
    const planFile = join(work, 'repair-plan.json')
    await writeFile(planFile, JSON.stringify({
      attempts: [
        { source: 'github:nonexistent-owner/nonexistent-repo#0000000000000000000000000000000000000000', type: 'skill', reason: 'round 1 bad source' },
        { source: officialSkill.install.source, type: 'skill', requiredEnvRefs: ['LOCAL_ANALYSIS_API_KEY'], notes: 'verified offline archive', reason: 'round 2 working offline archive' },
      ],
    }, null, 2))

    const repairRes = runCli(SAGEMED_DEV_BIN, ['repair', 'run', OFFLINE_SKILL_ID, '--plan-file', planFile, '--max-rounds', '3', '--no-user-path', '--json'], env)
    assert.equal(repairRes.status, 0, repairRes.stderr || repairRes.stdout)
    const repairJson = JSON.parse(repairRes.stdout)
    assert.equal(repairJson.status, 'repaired-and-promoted')
    assert.equal(repairJson.effectiveTrust, 'formal')
    assert.equal(repairJson.roundsExecuted, 2)
    assert.equal(repairJson.totalAttempts, 2)
    assert.equal(repairJson.roundResults[0].status, 'failed')
    assert.equal(repairJson.roundResults[0].promoted, false)
    assert.equal(repairJson.roundResults[1].status, 'installed')
    assert.equal(repairJson.roundResults[1].promoted, true)
    assert.deepEqual(repairJson.savedInstall.requiredEnvRefs, ['LOCAL_ANALYSIS_API_KEY'])
    assert.match(repairJson.qa.receiptSha256, /^[a-f0-9]{64}$/)

    // 6. Subsequent `sagemed-cli install <ID>` in a fresh DSH_HOME defaults to the healthy system layer first and succeeds!
    const freshHomeEnv = { ...env, DSH_HOME: join(work, 'dsh-home-reuse') }
    const reuseInstall = runCli(SAGEMED_BIN, ['install', OFFLINE_SKILL_ID, '--no-user-path', '--json'], freshHomeEnv)
    assert.equal(reuseInstall.status, 0, reuseInstall.stderr || reuseInstall.stdout)
    const reuseJson = JSON.parse(reuseInstall.stdout)
    assert.equal(reuseJson.status, 'installed')
    assert.equal(reuseJson.installLayer, 'system')
    assert.equal(reuseJson.systemLayer.systemReady, true)
    assert.equal(reuseJson.entry.trust, 'formal')

    // 6b. `receipt status` alias exposes all 3 system files + user override + aiRepairContext
    const receiptStatus = runCli(SAGEMED_DEV_BIN, ['receipt', 'status', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(receiptStatus.status, 0, receiptStatus.stderr)
    const receiptStatusJson = JSON.parse(receiptStatus.stdout)
    assert.equal(receiptStatusJson.systemLayer.systemReady, true)
    assert.equal(receiptStatusJson.systemLayer.qaPolicyEligible, true)
    assert.equal(receiptStatusJson.aiRepairContext.needsRepair, false)

    // 6c. Remote-endpoint missing configuration (status=configure) must NOT auto-demote a healthy Formal entry to candidate
    const envNoRemoteUrl = { ...env, DEEP_RESEARCH_MCP_URL: '' }
    const cfgRun = runCli(SAGEMED_BIN, ['install', FORMAL_REMOTE_CONFIGURE_ID, '--no-user-path', '--json'], envNoRemoteUrl)
    assert.equal(cfgRun.status, 0, cfgRun.stderr || cfgRun.stdout)
    const cfgJson = JSON.parse(cfgRun.stdout)
    assert.equal(cfgJson.status, 'configure')
    assert.equal(cfgJson.autoDemotedToCandidate, undefined)
    assert.equal(cfgJson.credentialGatedStartupDeferred, undefined)
    assert.equal(cfgJson.entry.effectiveTrust, 'formal')
    assert.equal(cfgJson.repairGuidance, undefined)

    // 6d. Standalone gzipped domain_resources/policies/entry-qa-policy.json.gz loads cleanly via loadEntryQaPolicy
    const gzRoot = join(work, 'standalone-gz-root')
    await mkdir(join(gzRoot, 'domain_resources/policies'), { recursive: true })
    await writeFile(join(gzRoot, 'domain_resources/policies/entry-qa-policy.json.gz'), gzipSync(await readFile(OFFICIAL_QA_POLICY)))
    const gzQaPolicy = await loadEntryQaPolicy(gzRoot)
    assert.equal(gzQaPolicy.schemaVersion, 1)
    assert.ok(Object.keys(gzQaPolicy.records).length >= 9000)

    // 7. sync-official preview works against verified user receipt without mutating official QA file
    const syncPreview = runCli(SAGEMED_DEV_BIN, ['repair', 'sync-official', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(syncPreview.status, 0, syncPreview.stderr || syncPreview.stdout)
    const syncPreviewJson = JSON.parse(syncPreview.stdout)
    assert.equal(syncPreviewJson.status, 'preview')
    assert.equal(syncPreviewJson.next.eligible, true)

    // 8. When a formal install breaks deterministically via explicit user override, `sagemed-cli install` auto-demotes to candidate in user file.
    const savedPolicy = await loadUserInstallOverrides(overridesPath)
    savedPolicy.entries[0].install.source = 'github:nonexistent-owner/broken-at-runtime#0000000000000000000000000000000000000000'
    await writeFile(overridesPath, JSON.stringify(savedPolicy, null, 2) + '\n')

    const brokenInstall = runCli(SAGEMED_BIN, ['install', OFFLINE_SKILL_ID, '--skill', 'nonexistent-skill-subpath', '--json'], { ...env, DSH_HOME: join(work, 'dsh-home-broken') })
    assert.notEqual(brokenInstall.status, 0)
    assert.match(brokenInstall.stderr, /demoted to candidate/)
    assert.match(brokenInstall.stderr, /sagemed-cli-dev repair run/)

    const afterBroken = await loadUserInstallOverrides(overridesPath)
    assert.equal(afterBroken.entries[0].trust, 'candidate')
    assert.equal(afterBroken.entries[0].autoDemoted, true)
    assert.equal(afterBroken.entries[0].qa.status, 'failed')

    // 9. Reset removes user override and returns cleanly to official baseline.
    const resetRes = runCli(SAGEMED_DEV_BIN, ['repair', 'reset', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(resetRes.status, 0, resetRes.stderr)
    const resetJson = JSON.parse(resetRes.stdout)
    assert.equal(resetJson.status, 'reset')
    assert.equal(resetJson.effectiveTrust, 'formal')

    const statusAfterReset = runCli(SAGEMED_DEV_BIN, ['repair', 'status', '--json'], env)
    assert.equal(statusAfterReset.status, 0, statusAfterReset.stderr)
    assert.equal(JSON.parse(statusAfterReset.stdout).totalOverrides, 0)

    // Official catalog files stayed byte-for-byte identical throughout all operations.
    assert.equal(sha256File(await readFile(OFFICIAL_INDEX)), officialBeforeSha)
    assert.equal(sha256File(await readFile(OFFICIAL_QA_POLICY)), qaBeforeSha)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('user install overrides enforce parser boundaries, symlink rejection, env ref validation, and revision pinning', async () => {
  const work = await mkdtemp(join(tmpdir(), 'sagemed-override-sec-'))
  try {
    // Windows & headless CI safety: providerProcessEnvironment unconditionally disables Git / GCM interactive credential prompts.
    const provEnv = providerProcessEnvironment({}, 'win32')
    assert.equal(provEnv.GIT_TERMINAL_PROMPT, '0')
    assert.equal(provEnv.GCM_INTERACTIVE, 'never')
    assert.equal(provEnv.GIT_CONFIG_COUNT, '1')
    assert.equal(provEnv.GIT_CONFIG_KEY_0, 'credential.helper')
    assert.equal(provEnv.GIT_CONFIG_VALUE_0, '')

    assert.throws(() => parseUserInstallOverrideSpec({ requiredEnvRefs: ['lowercase_bad'] }), /uppercase/)
    assert.throws(() => parseUserInstallOverrideSpec({ requiredEnvRefs: ['API_KEY=secret'] }), /uppercase/)
    assert.throws(() => parseUserInstallOverrideSpec({ source: 'bad\nline' }), /invalid install\.source/)
    assert.throws(() => parseUserInstallOverrideSpec({ arbitraryShell: 'rm -rf /' }), /unsupported install override field/)

    // Symlinked overrides file (and directory junctions on Windows without elevated file-symlink privileges) must fail closed.
    const realDir = join(work, 'real-dir')
    await mkdir(realDir, { recursive: true })
    const realFile = join(realDir, 'real.json')
    const linkedFile = join(work, 'linked.json')
    await writeFile(realFile, JSON.stringify({ _locked: false, schemaVersion: 1, kind: 'dsh-med-user-install-overrides', entries: [], history: [] }))
    let symlinkTarget = linkedFile
    try {
      await symlink(realFile, linkedFile)
    } catch (error) {
      if (process.platform === 'win32' && error?.code === 'EPERM') {
        const linkDir = join(work, 'link-dir')
        await symlink(realDir, linkDir, 'junction')
        symlinkTarget = join(linkDir, 'real.json')
      } else {
        throw error
      }
    }
    await assert.rejects(() => loadUserInstallOverrides(symlinkTarget), /symlink|symbolic/i)

    // Forging candidate -> formal without passing QA must fail parser validation.
    assert.throws(() => parseUserInstallOverrides({
      _locked: false,
      schemaVersion: 1,
      kind: 'dsh-med-user-install-overrides',
      entries: [{
        id: 'mcp:example/repo/tool',
        source: { repository: 'https://github.com/example/repo', revision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        componentId: 'comp:1',
        officialTrust: 'candidate',
        trust: 'formal',
        reason: 'forged without qa',
        updatedAt: '2026-12-09T00:00:00.000Z',
        attempts: 1,
      }],
      history: [],
    }), /without passing local QA/)

    // Revision-mismatched override must not apply to an updated official entry.
    const officialIndex = await loadCliEntryIndex()
    const officialSkill = findEntry(officialIndex, OFFLINE_SKILL_ID)
    assert(officialSkill)
    const stalePolicy = parseUserInstallOverrides({
      _locked: false,
      schemaVersion: 1,
      kind: 'dsh-med-user-install-overrides',
      entries: [{
        id: officialSkill.id,
        source: { repository: officialSkill.source.repository, revision: '0000000000000000000000000000000000000000' },
        componentId: officialSkill.componentId,
        officialTrust: 'formal',
        trust: 'candidate',
        reason: 'stale revision demotion',
        updatedAt: '2026-12-09T00:00:00.000Z',
        attempts: 1,
      }],
      history: [],
    })
    const projected = applyUserInstallOverridesToEntry(officialSkill, stalePolicy)
    assert.equal(projected.trust, 'formal')

    const overridesPath = join(work, 'pinned.json')
    const sampleEntry = {
      schemaVersion: 1,
      id: 'cli:example/tool/run',
      type: 'cli',
      provider: 'cli:example/tool',
      name: 'run',
      description: 'demo',
      source: { repository: 'https://github.com/example/tool', revision: 'a'.repeat(40) },
      evidence: [],
      categories: [],
      trust: 'formal',
      componentId: 'formal:cli:example/tool',
    }
    await recordUserInstallDemotion({
      entry: sampleEntry,
      officialTrust: 'formal',
      reason: 'broken on rev A',
      overridesPath,
    })
    const loaded = await loadUserInstallOverrides(overridesPath)
    assert.ok(matchingUserInstallOverride(loaded, sampleEntry))
    const promoted = await recordUserInstallPromotion({
      entry: sampleEntry,
      officialTrust: 'formal',
      reason: 'local verified',
      qa: {
        layer: 'user',
        status: 'installed',
        observedAt: '2026-12-09T10:00:00.000Z',
        verificationMode: 'startup',
        installation: 'passed',
        activation: 'passed',
        startup: 'passed',
        receiptSha256: 'c'.repeat(64),
      },
      install: { requiredEnvRefs: ['EXAMPLE_API_KEY'] },
      overridesPath,
    })
    assert.equal(promoted.row.trust, 'formal')
    assert.deepEqual(promoted.row.install?.requiredEnvRefs, ['EXAMPLE_API_KEY'])
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('only a declared credential deferral can qualify an installation without startup evidence', () => {
  const sample={entryId:'cli:example/tool/run',layer:'user',verificationMode:'installation',
    outcome:{status:'installed',plan:{resolvedSource:'pypi:tool@1.0.0'}},
    missingEnvRefs:['SERVICE_KEY'],credentialGatedStartupDeferred:false}
  const own=buildInstallQaObservation(sample)
  assert.equal(own.startup,'not-run')
  assert.equal(completedInstallOnly(own),true)
  for (const startup of ['not-run','skipped','unverified','timeout','failed','not-applicable','passed']) {
    assert.equal(isPassingUserInstallQa({...own,startup}),false)
  }
  assert.equal(isPassingUserInstallQa({...own,verificationMode:'startup'}),false)
  assert.equal(isPassingUserInstallQa(buildInstallQaObservation({...sample,
    missingEnvRefs:[],credentialGatedStartupDeferred:true})),false)
  const deferred=buildInstallQaObservation({...sample,credentialGatedStartupDeferred:true})
  assert.equal(deferred.startup,'requires-credentials')
  assert.equal(isPassingUserInstallQa(deferred),true)
  assert.equal(completedInstallOnly(deferred),false)
})

test('entry QA policy and system layer decouple verified installability from runtime user credentials', async () => {
  const identity = 'a'.repeat(64)
  const evidence = 'b'.repeat(64)
  const accepted = parseEntryQaPolicy({
    schemaVersion: 1,
    records: {
      [identity]: {
        stableId: 'entry:example/repo:mcp:pypi:pkg:tool',
        status: 'installed',
        observedAt: '2026-12-10T09:50:56.000Z',
        verificationMode: 'installation',
        installation: 'passed',
        startup: 'requires-credentials',
        evidenceSha256: evidence,
        eligible: true,
      },
    },
  })
  assert.equal(accepted.records[identity]?.eligible, true)
  assert.equal(accepted.records[identity]?.startup, 'requires-credentials')

  for (const badStartup of ['unverified', 'failed', 'timeout']) {
    assert.throws(() => parseEntryQaPolicy({
      schemaVersion: 1,
      records: {
        [identity]: {
          stableId: 'entry:example/repo:mcp:pypi:pkg:tool',
          status: 'installed',
          observedAt: '2026-12-10T09:50:56.000Z',
          verificationMode: 'installation',
          installation: 'passed',
          startup: badStartup,
          evidenceSha256: evidence,
          eligible: true,
        },
      },
    }), /cannot authorize unverified/)
  }

  const [entryIndex, catalog, qaPolicy] = await Promise.all([
    loadEntryIndex(),
    loadCatalog(),
    loadEntryQaPolicy(REPO_ROOT),
  ])
  for (const entryId of [
    'mcp:awslabs/mcp/create_fhir_resource',
    'mcp:mims-harvard/tooluniverse/addgene_get_plasmid',
    'mcp:shashankswe2020-ux/whoop-mcp/get_recovery_collection',
    'cli:jimmc414/kosmos/scientific-writer-d131c6f5',
  ]) {
    const entry = findEntry(entryIndex, entryId)
    assert.ok(entry, `missing promoted entry ${entryId}`)
    assert.equal(entry.trust, 'formal', `${entryId} should be formal`)
    assert.equal(entry.install?.installability, 'configure', `${entryId} should be configure`)
    assert.equal(entry.install?.requiresAllowUnreviewed, false, `${entryId} should not require --allow-unreviewed`)
    assert.ok((entry.install?.requiredEnvRefs?.length ?? 0) > 0, `${entryId} should declare requiredEnvRefs`)
    const sys = resolveSystemInstallRecord(entry, catalog, qaPolicy)
    assert.equal(sys.systemReady, true, `${entryId} should be systemReady`)
    assert.equal(sys.pluginSpecPresent, true, `${entryId} should match a plugin YAML`)
    assert.equal(sys.qaPolicyRecord?.startup, 'requires-credentials', `${entryId} QA startup should be requires-credentials`)
  }

  const dryRun = runCli(SAGEMED_BIN, ['install', 'mcp:awslabs/mcp/create_fhir_resource', '--dry-run', '--json'], {})
  assert.equal(dryRun.status, 0, dryRun.stderr)
  const parsed = JSON.parse(dryRun.stdout)
  assert.equal(parsed.entry.officialTrust, 'formal')
  assert.equal(parsed.plan.requiresAllowUnreviewed, false)
  assert.ok(parsed.entry.requiredEnvRefs.length > 0)
})

test('install rules avoid transient lockouts, honor explicit catalog overrides, support repair --sandbox, and rebind all 6 graph digest files', async () => {
  assert.equal(isTransientInstallFailure('fetch failed: ECONNRESET'), true)
  assert.equal(isTransientInstallFailure('HTTP 503 Service Unavailable'), true)
  assert.equal(isTransientInstallFailure('installation budget timed out'), true)
  assert.equal(isTransientInstallFailure('upstream-repository-unavailable: HTTP 404'), false)
  assert.equal(isTransientInstallFailure('platform-unsupported: Linux only'), false)
  assert.equal(isTransientInstallFailure('npm integrity mismatch'), false)

  const [entryIndex, catalog, qaPolicy] = await Promise.all([
    loadEntryIndex(),
    loadCatalog(),
    loadEntryQaPolicy(REPO_ROOT),
  ])
  const sragent = findEntry(entryIndex, FORMAL_CLI_WITH_ENV_ID)
  assert.ok(sragent)
  const srSys = resolveSystemInstallRecord(sragent, catalog, qaPolicy)
  assert.equal(shouldDeferCredentialGatedStartup({
    dryRun: false,
    installOnly: false,
    entry: sragent,
    pluginSpecSpecifier: srSys.pluginSpecSpecifier ?? undefined,
    resolvedSource: sragent.install?.source,
    missingEnvRefs: ['OPENAI_API_KEY'],
  }), true)
  assert.equal(shouldDeferCredentialGatedStartup({
    dryRun: true,
    installOnly: false,
    entry: sragent,
    pluginSpecSpecifier: srSys.pluginSpecSpecifier ?? undefined,
    resolvedSource: sragent.install?.source,
    missingEnvRefs: ['OPENAI_API_KEY'],
  }), false)
  assert.equal(shouldDeferCredentialGatedStartup({
    dryRun: false,
    installOnly: false,
    entry: sragent,
    pluginSpecSpecifier: 'mcp+https://example.com/mcp',
    resolvedSource: 'mcp+https://example.com/mcp',
    missingEnvRefs: ['OPENAI_API_KEY'],
  }), false)

  const overrideDry = runCli(SAGEMED_BIN, [
    'install', 'mcp:shashankswe2020-ux/whoop-mcp/get_recovery_collection',
    '--server-name', 'custom-whoop-local', '--dry-run', '--json',
  ], {})
  assert.equal(overrideDry.status, 0, overrideDry.stderr || overrideDry.stdout)
  const overrideJson = JSON.parse(overrideDry.stdout)
  assert.equal(overrideJson.installLayer, 'user-explicit')
  assert.equal(overrideJson.plan.details.serverName, 'custom-whoop-local')
  assert.equal(overrideJson.plan.verification, 'automatic-inspection')

  const work = await mkdtemp(join(tmpdir(), 'sage-rules-flexible-'))
  try {
    const overridesPath = join(work, 'install-overrides.json')
    const dshHome = join(work, 'dsh-home')
    const userInv = join(work, 'user-inventory')
    const env = {
      DSH_HOME: dshHome,
      DSH_MED_USER_INVENTORY: userInv,
      DSH_MED_USER_INSTALL_OVERRIDES: overridesPath,
      DSH_TEST_OFFLINE: '1',
    }
    const formalSkill = findEntry(entryIndex, OFFLINE_SKILL_ID)
    assert.ok(formalSkill)
    await recordUserInstallDemotion({
      entry: formalSkill,
      officialTrust: 'formal',
      reason: 'previous deterministic failure',
      autoDemoted: true,
      overridesPath,
    })
    const retryRun = runCli(SAGEMED_BIN, ['install', OFFLINE_SKILL_ID, '--no-user-path', '--json'], env)
    assert.equal(retryRun.status, 0, retryRun.stderr || retryRun.stdout)
    const retryJson = JSON.parse(retryRun.stdout)
    assert.equal(retryJson.status, 'installed')
    assert.equal(retryJson.autoPromotedToFormal, true)
    assert.equal(retryJson.entry.effectiveTrust, 'formal')

    const sandboxDir = join(work, 'repair-sandbox')
    const repairSandbox = runCli(SAGEMED_DEV_BIN, ['repair', 'run', OFFLINE_SKILL_ID, '--sandbox', sandboxDir, '--json'], env)
    assert.equal(repairSandbox.status, 0, repairSandbox.stderr || repairSandbox.stdout)
    const repairSbJson = JSON.parse(repairSandbox.stdout)
    assert.equal(repairSbJson.status, 'repaired-and-promoted')
    assert.equal(repairSbJson.roundResults[0].sandboxCleaned, true)
    assert.equal(existsSync(join(sandboxDir, 'round-1')), false)
  } finally {
    await rm(work, { recursive: true, force: true })
  }

  const unavailable = lookupUnavailableUpstream('jaechang-hits', 'SciAgent-Skills', 'fe505cae14d20b6c33be2e49666425be98f005bb')
  assert.ok(unavailable)
  assert.match(unavailable.reason, /upstream-repository-unavailable/)

  const rebindPreview = runCli(SAGEMED_DEV_BIN, ['catalog', 'rebind', '--json'], {})
  assert.equal(rebindPreview.status, 0, rebindPreview.stderr || rebindPreview.stdout)
  const rebindJson = JSON.parse(rebindPreview.stdout)
  assert.equal(rebindJson.status, 'preview')
  assert.equal(rebindJson.files.length, 6)
  for (const row of rebindJson.files) {
    assert.equal(row.beforeSha256, row.afterSha256, `digest drift on ${row.path}`)
  }
})
