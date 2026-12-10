import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  applyUserInstallOverridesToEntry,
  loadUserInstallOverrides,
  matchingUserInstallOverride,
  parseUserInstallOverrides,
  parseUserInstallOverrideSpec,
  recordUserInstallDemotion,
  recordUserInstallPromotion,
  resolveSystemInstallRecord,
} from '../dist/entry/user-install-overrides.js'
import { findEntry, loadEntryIndex } from '../dist/entry/entry-index.js'
import { loadCatalog } from '../dist/catalog/catalog.js'
import { loadEntryQaPolicy, parseEntryQaPolicy } from '../dist/entry/entry-qa-policy.js'
import { isTransientInstallFailure, shouldDeferCredentialGatedStartup } from '../dist/cli/install-execution.js'
import { lookupUnavailableUpstream } from '../dist/install/upstream-availability.js'
import { existsSync } from 'node:fs'

const execFileAsync = promisify(execFile)
const ROOT = process.cwd()
const CLI_BIN = resolve(ROOT, 'dist/dsh-med.js')
const FORMAL_SKILL_ID = 'skill:rrmaram2000/matlab-toolbox-skills/matlab-medical-imaging-toolbox-v2-d34fe022'
const FORMAL_CLI_WITH_ENV_ID = 'cli:arcinstitute/sragent/sragent-3af3a53a'
const FORMAL_REMOTE_CONFIGURE_ID = 'mcp:u14app/deep-research/deep-research'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function runCli(args, env) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      maxBuffer: 16 * 1024 * 1024,
    })
    return { exitCode: 0, stdout, stderr }
  } catch (error) {
    return {
      exitCode: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    }
  }
}

test('system layer checks all 3 official files, user layer manages formal<->candidate, and repair loop restores formal', async () => {
  const work = await mkdtemp(join(tmpdir(), 'sage-main-two-layer-'))
  try {
    const overridesPath = join(work, 'install-overrides.json')
    const dshHome = join(work, 'dsh-home')
    const userInv = join(work, 'user-inventory')
    const env = {
      DSH_HOME: dshHome,
      DSH_MED_USER_INVENTORY: userInv,
      DSH_MED_USER_INSTALL_OVERRIDES: overridesPath,
    }

    const officialEntryIndexPath = resolve(ROOT, 'data/entry-index.json')
    const officialQaPolicyPath = resolve(ROOT, 'data/entry-qa-policy.json')
    const entryIndexBefore = sha256(await readFile(officialEntryIndexPath))
    const qaPolicyBefore = sha256(await readFile(officialQaPolicyPath))

    // 1. Direct programmatic check of all 3 official system-layer files
    const [entryIndex, catalog, qaPolicy] = await Promise.all([
      loadEntryIndex(),
      loadCatalog(),
      loadEntryQaPolicy(ROOT),
    ])
    const formalSkill = findEntry(entryIndex, FORMAL_SKILL_ID)
    assert.ok(formalSkill)
    const sysRecord = resolveSystemInstallRecord(formalSkill, catalog, qaPolicy)
    assert.equal(sysRecord.officialTrust, 'formal')
    assert.equal(sysRecord.entryIndexPresent, true)
    assert.equal(sysRecord.pluginSpecPresent, true)
    assert.equal(sysRecord.qaPolicyEligible, true)
    assert.equal(sysRecord.systemReady, true)

    // 2. CLI `receipt status` (alias of `repair status`) exposes systemLayer + aiRepairContext
    const status0 = await runCli(['receipt', 'status', FORMAL_CLI_WITH_ENV_ID, '--json'], env)
    assert.equal(status0.exitCode, 0, status0.stderr)
    const status0Json = JSON.parse(status0.stdout)
    assert.equal(status0Json.officialTrust, 'formal')
    assert.equal(status0Json.effectiveTrust, 'formal')
    assert.equal(status0Json.systemLayer.systemReady, true)
    assert.equal(status0Json.systemLayer.pluginSpecPresent, true)
    assert.equal(status0Json.systemLayer.qaPolicyEligible, true)
    assert.ok(status0Json.aiRepairContext.requiredEnvRefs.includes('OPENAI_API_KEY'))

    // 3. Dry-run install defaults to system layer and never emits repairGuidance on healthy plan
    const drySys = await runCli(['install', FORMAL_SKILL_ID, '--dry-run', '--json'], env)
    assert.equal(drySys.exitCode, 0, drySys.stderr)
    const drySysJson = JSON.parse(drySys.stdout)
    assert.equal(drySysJson.installLayer, 'system')
    assert.equal(drySysJson.systemLayer.systemReady, true)
    assert.equal(drySysJson.repairGuidance, undefined)

    // 3b. Remote-endpoint missing configuration (status=configure) must NOT auto-demote a healthy Formal entry to candidate
    const envNoRemoteUrl = { ...env, DEEP_RESEARCH_MCP_URL: '' }
    const cfgRun = await runCli(['install', FORMAL_REMOTE_CONFIGURE_ID, '--no-user-path', '--json'], envNoRemoteUrl)
    assert.equal(cfgRun.exitCode, 0, cfgRun.stderr || cfgRun.stdout)
    const cfgJson = JSON.parse(cfgRun.stdout)
    assert.equal(cfgJson.status, 'configure')
    assert.equal(cfgJson.autoDemotedToCandidate, undefined)
    assert.equal(cfgJson.credentialGatedStartupDeferred, undefined)
    assert.equal(cfgJson.entry.effectiveTrust, 'formal')
    assert.equal(cfgJson.repairGuidance, undefined)

    // 3c. Standalone gzipped data/entry-qa-policy.json.gz loads cleanly via loadEntryQaPolicy
    const gzRoot = join(work, 'standalone-gz-root')
    await mkdir(join(gzRoot, 'data'), { recursive: true })
    await writeFile(join(gzRoot, 'data', 'entry-qa-policy.json.gz'), gzipSync(await readFile(officialQaPolicyPath)))
    const gzQaPolicy = await loadEntryQaPolicy(gzRoot)
    assert.equal(gzQaPolicy.schemaVersion, 1)
    assert.ok(Object.keys(gzQaPolicy.records).length >= 9000)

    // 4. Demote Formal -> Candidate in user layer (official files stay untouched)
    const demote = await runCli(['repair', 'demote', FORMAL_SKILL_ID, '--reason', 'local network proxy blocked default source', '--json'], env)
    assert.equal(demote.exitCode, 0, demote.stderr)
    const demoteJson = JSON.parse(demote.stdout)
    assert.equal(demoteJson.officialTrust, 'formal')
    assert.equal(demoteJson.effectiveTrust, 'candidate')
    assert.equal(demoteJson.officialCatalogUnchanged, true)

    // 5. inspect --section configuration shows both officialTrust=formal and effectiveTrust=candidate
    const inspected = await runCli(['inspect', FORMAL_SKILL_ID, '--section', 'configuration', '--json'], env)
    assert.equal(inspected.exitCode, 0, inspected.stderr)
    const inspectedJson = JSON.parse(inspected.stdout)
    assert.equal(inspectedJson.officialTrust, 'formal')
    assert.equal(inspectedJson.effectiveTrust, 'candidate')
    assert.equal(inspectedJson.systemLayer.systemReady, true)
    assert.equal(inspectedJson.userInstallOverride.trust, 'candidate')

    // 6. Real install of demoted candidate is gated without --allow-unreviewed
    const gated = await runCli(['install', FORMAL_SKILL_ID], env)
    assert.notEqual(gated.exitCode, 0)
    assert.match(gated.stderr, /candidate/)

    // 7. Create a 2-round repair plan: Round 1 fails (bad source) -> Round 2 succeeds using the pinned offline archive!
    const planFile = join(work, 'repair-plan.json')
    await writeFile(planFile, JSON.stringify({
      attempts: [
        { source: 'github:nonexistent-owner/nonexistent-repo#0000000000000000000000000000000000000000', type: 'skill', reason: 'round 1 intentionally broken source' },
        { source: formalSkill.install.source, type: 'skill', requiredEnvRefs: ['LOCAL_ANALYSIS_API_KEY'], reason: 'round 2 verified offline archive' },
      ],
    }, null, 2), 'utf8')

    // 8. Run iterative repair loop: Round 1 fails -> Round 2 installs, saves local config, and promotes back to formal
    const repair = await runCli(['repair', 'run', FORMAL_SKILL_ID, '--plan-file', planFile, '--max-rounds', '3', '--no-user-path', '--json'], env)
    assert.equal(repair.exitCode, 0, repair.stderr || repair.stdout)
    const repairJson = JSON.parse(repair.stdout)
    assert.equal(repairJson.status, 'repaired')
    assert.equal(repairJson.roundsExecuted, 2)
    assert.equal(repairJson.effectiveTrust, 'formal')
    assert.equal(repairJson.roundResults[0].promoted, false)
    assert.equal(repairJson.roundResults[1].promoted, true)
    assert.equal(repairJson.savedInstall.source, formalSkill.install.source)
    assert.deepEqual(repairJson.savedInstall.requiredEnvRefs, ['LOCAL_ANALYSIS_API_KEY'])

    // 8b. Subsequent real install defaults to system layer and succeeds cleanly in a fresh DSH_HOME
    const freshInstall = await runCli(['install', FORMAL_SKILL_ID, '--no-user-path', '--json'], { ...env, DSH_HOME: join(work, 'dsh-home-fresh') })
    assert.equal(freshInstall.exitCode, 0, freshInstall.stderr || freshInstall.stdout)
    const freshJson = JSON.parse(freshInstall.stdout)
    assert.equal(freshJson.status, 'installed')
    assert.equal(freshJson.installLayer, 'system')
    assert.equal(freshJson.systemLayer.systemReady, true)

    // 9. sync-official preview works against verified user receipt without mutating official QA file
    const syncPreview = await runCli(['repair', 'sync-official', FORMAL_SKILL_ID, '--json'], env)
    assert.equal(syncPreview.exitCode, 0, syncPreview.stderr)
    const syncPreviewJson = JSON.parse(syncPreview.stdout)
    assert.equal(syncPreviewJson.status, 'preview')
    assert.equal(syncPreviewJson.next.eligible, true)

    // 10. Reset returns to pure system-layer baseline
    const reset = await runCli(['repair', 'reset', FORMAL_SKILL_ID, '--json'], env)
    assert.equal(reset.exitCode, 0, reset.stderr)
    const resetJson = JSON.parse(reset.stdout)
    assert.equal(resetJson.removed, true)
    assert.equal(resetJson.effectiveTrust, 'formal')

    // 11. Official files remained completely untouched byte-for-byte throughout all user-layer operations
    assert.equal(sha256(await readFile(officialEntryIndexPath)), entryIndexBefore)
    assert.equal(sha256(await readFile(officialQaPolicyPath)), qaPolicyBefore)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('user install overrides enforce parser boundaries, symlink rejection, env ref validation, and revision pinning', async () => {
  const work = await mkdtemp(join(tmpdir(), 'sage-main-overrides-sec-'))
  try {
    // Reject invalid env ref names (lowercase / secrets / shell chars)
    assert.throws(() => parseUserInstallOverrideSpec({ requiredEnvRefs: ['lowercase_bad'] }), /uppercase/)
    assert.throws(() => parseUserInstallOverrideSpec({ requiredEnvRefs: ['API_KEY=secret'] }), /uppercase/)
    assert.throws(() => parseUserInstallOverrideSpec({ source: 'bad\nline' }), /invalid install\.source/)
    assert.throws(() => parseUserInstallOverrideSpec({ arbitraryShell: 'rm -rf /' }), /unsupported install override field/)

    // Reject promoting candidate -> formal without passing QA evidence
    assert.throws(() => parseUserInstallOverrides({
      _locked: false,
      schemaVersion: 1,
      kind: 'dsh-med-user-install-overrides',
      entries: [{
        id: 'mcp:example/repo/tool',
        source: { repository: 'https://github.com/example/repo', revision: 'a'.repeat(40) },
        componentId: 'example/repo:mcp:pkg',
        officialTrust: 'candidate',
        trust: 'formal',
        reason: 'missing qa',
        updatedAt: '2026-12-09T00:00:00.000Z',
        attempts: 1,
      }],
      history: [],
    }), /passing local QA evidence/)

    // Reject symlinks (and directory junctions on Windows without elevated file-symlink privileges)
    const realDir = join(work, 'real-dir')
    await mkdir(realDir, { recursive: true })
    const realFile = join(realDir, 'real.json')
    const linkFile = join(work, 'link.json')
    await writeFile(realFile, '{"_locked":false,"schemaVersion":1,"kind":"dsh-med-user-install-overrides","entries":[],"history":[]}\n', 'utf8')
    let symlinkTarget = linkFile
    try {
      await symlink(realFile, linkFile)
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

    // Revision pinning: stale override for an old commit is ignored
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
    const bumpedEntry = { ...sampleEntry, source: { repository: sampleEntry.source.repository, revision: 'b'.repeat(40) } }
    assert.equal(matchingUserInstallOverride(loaded, bumpedEntry), undefined)
    assert.equal(applyUserInstallOverridesToEntry(bumpedEntry, loaded).trust, 'formal')

    // Passing promotion works once valid QA is provided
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

  // Unverified or failed startup must still be rejected for eligible:true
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

  // Promoted Formal · Configure entries are systemReady and installable without --allow-unreviewed
  const [entryIndex, catalog, qaPolicy] = await Promise.all([
    loadEntryIndex(),
    loadCatalog(),
    loadEntryQaPolicy(ROOT),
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

  // Dry-run works without --allow-unreviewed
  const dryRun = await runCli(['install', 'mcp:awslabs/mcp/create_fhir_resource', '--dry-run', '--json'], {})
  assert.equal(dryRun.exitCode, 0, dryRun.stderr)
  const parsed = JSON.parse(dryRun.stdout)
  assert.equal(parsed.entry.officialTrust, 'formal')
  assert.equal(parsed.plan.requiresAllowUnreviewed, false)
  assert.ok(parsed.entry.requiredEnvRefs.length > 0)
})

test('install rules avoid transient lockouts, honor explicit catalog overrides, support repair --sandbox, and rebind all 7 digest files', async () => {
  // 1. Transient vs deterministic error classification
  assert.equal(isTransientInstallFailure('fetch failed: ECONNRESET'), true)
  assert.equal(isTransientInstallFailure('HTTP 503 Service Unavailable'), true)
  assert.equal(isTransientInstallFailure('installation budget timed out'), true)
  assert.equal(isTransientInstallFailure('upstream-repository-unavailable: HTTP 404'), false)
  assert.equal(isTransientInstallFailure('platform-unsupported: Linux only'), false)
  assert.equal(isTransientInstallFailure('npm integrity mismatch'), false)

  // 2. Unified missing-key deferral for all local-installable Formal MCP/CLI (not remote URLs or dry-runs)
  const [entryIndex, catalog, qaPolicy] = await Promise.all([
    loadEntryIndex(),
    loadCatalog(),
    loadEntryQaPolicy(ROOT),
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

  // 3. Explicit user catalog override (--server-name on local npm MCP) is honored instead of rejected
  const overrideDry = await runCli([
    'install', 'mcp:shashankswe2020-ux/whoop-mcp/get_recovery_collection',
    '--server-name', 'custom-whoop-local', '--dry-run', '--json',
  ], {})
  assert.equal(overrideDry.exitCode, 0, overrideDry.stderr || overrideDry.stdout)
  const overrideJson = JSON.parse(overrideDry.stdout)
  assert.equal(overrideJson.installLayer, 'user-explicit')
  assert.equal(overrideJson.plan.details.serverName, 'custom-whoop-local')
  assert.equal(overrideJson.plan.verification, 'automatic-inspection')

  // 4. Auto-demoted official Formal allows direct retry without --allow-unreviewed and auto-restores formal;
  //    repair run --sandbox isolates and cleans up cleanly.
  const work = await mkdtemp(join(tmpdir(), 'sage-rules-flexible-'))
  try {
    const overridesPath = join(work, 'install-overrides.json')
    const dshHome = join(work, 'dsh-home')
    const userInv = join(work, 'user-inventory')
    const env = {
      DSH_HOME: dshHome,
      DSH_MED_USER_INVENTORY: userInv,
      DSH_MED_USER_INSTALL_OVERRIDES: overridesPath,
    }
    const formalSkill = findEntry(entryIndex, FORMAL_SKILL_ID)
    assert.ok(formalSkill)
    await recordUserInstallDemotion({
      entry: formalSkill,
      officialTrust: 'formal',
      reason: 'previous deterministic failure',
      autoDemoted: true,
      overridesPath,
    })
    const retryRun = await runCli(['install', FORMAL_SKILL_ID, '--no-user-path', '--json'], env)
    assert.equal(retryRun.exitCode, 0, retryRun.stderr || retryRun.stdout)
    const retryJson = JSON.parse(retryRun.stdout)
    assert.equal(retryJson.status, 'installed')
    assert.equal(retryJson.autoPromotedToFormal, true)
    assert.equal(retryJson.entry.effectiveTrust, 'formal')

    const sandboxDir = join(work, 'repair-sandbox')
    const repairSandbox = await runCli(['repair', 'run', FORMAL_SKILL_ID, '--sandbox', sandboxDir, '--json'], env)
    assert.equal(repairSandbox.exitCode, 0, repairSandbox.stderr || repairSandbox.stdout)
    const repairSbJson = JSON.parse(repairSandbox.stdout)
    assert.equal(repairSbJson.status, 'repaired')
    assert.equal(repairSbJson.roundResults[0].sandboxCleaned, true)
    assert.equal(existsSync(join(sandboxDir, 'round-1')), false)
  } finally {
    await rm(work, { recursive: true, force: true })
  }

  // 5. Data-driven unavailable upstream lookup & 7-file catalog rebind preview
  const unavailable = lookupUnavailableUpstream('jaechang-hits', 'SciAgent-Skills', 'fe505cae14d20b6c33be2e49666425be98f005bb')
  assert.ok(unavailable)
  assert.match(unavailable.reason, /upstream-repository-unavailable/)

  const rebindPreview = await runCli(['catalog', 'rebind', '--json'], {})
  assert.equal(rebindPreview.exitCode, 0, rebindPreview.stderr || rebindPreview.stdout)
  const rebindJson = JSON.parse(rebindPreview.stdout)
  assert.equal(rebindJson.status, 'preview')
  assert.equal(rebindJson.files.length, 7)
  for (const row of rebindJson.files) {
    assert.equal(row.beforeSha256, row.afterSha256, `digest drift on ${row.path}`)
  }
})
