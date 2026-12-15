// LOCKED: false
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  assertSecretFreeInstallSource,
  buildEntryInstallOptions,
  readEntryChecks,
  readVerifiedDiskReceipt,
  redactInstallDiagnostic,
  resolveCatalogMcpToolName,
  runStagedInstallAndVerify,
} from '../dist/cli/install-execution.js'
import { ConfigureRequiredError } from '../dist/install/source-fallback.js'
import { installationDiagnostic } from '../dist/authoring/user-entry-install-check.js'
import { loadUserInstallOverrides, recordUserInstallDemotion } from '../dist/entry/user-install-overrides.js'
import { findEntry, loadEntryIndex } from '../dist/entry/entry-index.js'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI_BIN = resolve(REPO_ROOT, 'dist/dsh-med.js')
const OFFLINE_SKILL_ID = 'skill:rrmaram2000/matlab-toolbox-skills/matlab-medical-imaging-toolbox-v2-d34fe022'

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  })
}

function makeFixtureStages() {
  return {
    schemaVersion: 1,
    subject: { type: 'mcp', requestedSource: 'github:org/repo#1111111111111111111111111111111111111111', resolvedSource: 'github:org/repo#1111111111111111111111111111111111111111' },
    environment: { platform: `${process.platform}-${process.arch}` },
    checkedAt: '2026-12-11T09:00:00.000Z',
    installation: { status: 'passed', evidence: ['/tmp/receipt.json'] },
    activation: { status: 'passed', evidence: ['/tmp/receipt.json'] },
    startup: { status: 'passed', evidence: ['tools/list'] },
    business: { status: 'unverified', evidence: [] },
  }
}

test('Stage 1: secret-free source guard, diagnostic redaction, readEntryChecks, option merging, and immutable revision precheck', async () => {
  const fakeEnv = {
    UNIT_TEST_API_KEY: 'super-secret-value-12345',
    NORMAL_VAR: 'public-value',
  }
  assert.doesNotThrow(() => assertSecretFreeInstallSource('github:owner/repo#aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', fakeEnv))
  assert.throws(
    () => assertSecretFreeInstallSource('https://example.com/?key=super-secret-value-12345', fakeEnv),
    /reference credentials rather than contain their values/,
  )

  const rawErr = new Error('auth failed with super-secret-value-12345 and sk-abcdef1234567890\nline2\u0007')
  const redacted = redactInstallDiagnostic(rawErr, fakeEnv)
  assert.ok(!redacted.includes('super-secret-value-12345'))
  assert.ok(!redacted.includes('sk-abcdef1234567890'))
  assert.ok(!redacted.includes('\u0007'))
  assert.match(redacted, /\[redacted\]/)
  assert.equal(installationDiagnostic, redactInstallDiagnostic)

  const work = await mkdtemp(join(tmpdir(), 'sagemed-main-checks-guard-'))
  try {
    const cleanChecks = join(work, 'clean.mjs')
    const leakedChecks = join(work, 'leaked.mjs')
    await writeFile(cleanChecks, 'export async function runtimeCheck() {}\nexport async function integrationCheck() {}\n')
    await writeFile(leakedChecks, 'const token = "super-secret-value-12345"\n')
    assert.ok((await readEntryChecks(cleanChecks, fakeEnv)).length > 0)
    await assert.rejects(() => readEntryChecks(leakedChecks, fakeEnv), /must not embed credentials/)
  } finally {
    await rm(work, { recursive: true, force: true })
  }

  const sampleMcpEntry = {
    schemaVersion: 1,
    id: 'mcp:owner/repo/query_variants',
    type: 'mcp',
    provider: 'mcp:owner/repo',
    name: 'query_variants',
    sourceName: 'query_variants',
    description: 'fixture',
    source: { repository: 'https://github.com/owner/repo', revision: '1'.repeat(40) },
    evidence: [],
    categories: [],
    trust: 'formal',
    componentId: 'formal:mcp:owner/repo',
    install: {
      source: `github:owner/repo#${'1'.repeat(40)}`,
      installability: 'configure',
      verification: 'runtime-tested',
      requiresAllowUnreviewed: false,
      requiredEnvRefs: ['VARIANT_API_KEY'],
    },
  }
  assert.equal(resolveCatalogMcpToolName(sampleMcpEntry), 'query_variants')

  const built = buildEntryInstallOptions({
    resolvedSource: sampleMcpEntry.install.source,
    layer: 'user',
    entry: sampleMcpEntry,
    officialEntry: sampleMcpEntry,
    entryRequest: { source: sampleMcpEntry.install.source, type: 'mcp', mcpExpectedTool: 'query_variants' },
    savedSpec: { serverName: 'local-variants', headerEnvs: ['Authorization=VARIANT_API_KEY'], headerPrefixes: ['Authorization=Bearer '] },
    deferCredentialGatedStartup: true,
    allowCatalogOverride: true,
  })
  assert.equal(built.verificationMode, 'installation')
  assert.equal(built.catalogMcpTool, 'query_variants')
  assert.equal(built.installOptions.serverName, 'local-variants')
  assert.equal(built.installOptions.allowCatalogOverride, true)
  assert.deepEqual(built.headerBindings, [{ name: 'Authorization', valueFromEnv: 'VARIANT_API_KEY', prefix: 'Bearer ' }])

  let installCalled = false
  await assert.rejects(
    () => runStagedInstallAndVerify({
      entryId: sampleMcpEntry.id,
      targetSource: sampleMcpEntry.install.source,
      installOptions: { type: 'mcp', verificationMode: 'startup' },
      expectedPlanRevision: '1'.repeat(40),
      services: {
        plan: async source => ({
          type: 'mcp',
          requestedSource: source,
          resolvedSource: source,
          revision: '2'.repeat(40),
          verification: 'catalog-reviewed',
          requiresAllowUnreviewed: false,
          actions: [],
          warnings: [],
          details: {},
        }),
        install: async () => {
          installCalled = true
          throw new Error('should not be reached')
        },
      },
    }),
    /does not match the declared immutable source revision/,
  )
  assert.equal(installCalled, false)
})

test('Stage 2 & Stage 3: disk receipt SHA-256 attestation, MCP tool assertion, symlink rejection, and contractCheck scientific boundary', async () => {
  const work = await mkdtemp(join(tmpdir(), 'sagemed-main-unified-pipeline-'))
  try {
    const dshHome = join(work, 'dsh-home')
    const receiptsDir = join(dshHome, 'dsh-med', 'receipts')
    await mkdir(receiptsDir, { recursive: true })

    const requestedSource = `github:org/repo#${'1'.repeat(40)}`
    const installationId = 'mcp-fixture-001'
    const installedPath = join(dshHome, 'mcp', installationId)
    const receiptDoc = {
      schemaVersion: 2,
      installationId,
      installedPath,
      plan: { requestedSource, resolvedSource: requestedSource, type: 'mcp' },
    }
    const receiptBytes = Buffer.from(JSON.stringify(receiptDoc, null, 2) + '\n', 'utf8')
    const expectedSha = createHash('sha256').update(receiptBytes).digest('hex')
    await writeFile(join(receiptsDir, `${installationId}.json`), receiptBytes)

    const planObj = {
      type: 'mcp',
      requestedSource,
      resolvedSource: requestedSource,
      revision: '1'.repeat(40),
      verification: 'catalog-reviewed',
      requiresAllowUnreviewed: false,
      actions: [],
      warnings: [],
      details: {},
    }

    const mockServices = {
      plan: async () => planObj,
      install: async () => ({
        status: 'installed',
        plan: planObj,
        installationId,
        installedPath,
        tools: ['alpha_tool', 'beta_tool'],
        stages: makeFixtureStages(),
      }),
    }

    let observedReceiptSha = ''
    const res = await runStagedInstallAndVerify({
      entryId: 'mcp:org/repo/alpha_tool',
      targetSource: requestedSource,
      installOptions: { type: 'mcp', dshHome, verificationMode: 'startup' },
      expectedPlanRevision: '1'.repeat(40),
      strictReceipt: true,
      expectedMcpTools: ['alpha_tool'],
      services: mockServices,
      onDiskReceipt: r => { observedReceiptSha = r.sha256 },
      contractCheck: async ctx => {
        assert.equal(ctx.installedPath, installedPath)
        assert.equal(ctx.diskReceipt?.sha256, expectedSha)
        return { passed: true, value: { runtimeAssertions: 4, integrationTurns: 1 } }
      },
    })

    assert.equal(observedReceiptSha, expectedSha)
    assert.equal(res.qa.receiptSha256, expectedSha)
    assert.equal(res.stageSummary.stage1_install, 'passed')
    assert.equal(res.stageSummary.stage2_probe, 'passed')
    assert.equal(res.stageSummary.stage3_contract, 'passed')
    assert.deepEqual(res.contract, { runtimeAssertions: 4, integrationTurns: 1 })
    assert.equal(res.outcome.stages?.business.status, 'unverified')

    await assert.rejects(
      () => runStagedInstallAndVerify({
        entryId: 'mcp:org/repo/missing_tool',
        targetSource: requestedSource,
        installOptions: { type: 'mcp', dshHome, verificationMode: 'startup' },
        strictReceipt: true,
        expectedMcpTools: ['nonexistent_tool'],
        services: mockServices,
      }),
      /did not expose the declared Entry tool/,
    )

    let capturedConfigureOutcome = null
    await assert.rejects(
      () => runStagedInstallAndVerify({
        entryId: 'mcp:org/repo/cfg',
        targetSource: requestedSource,
        installOptions: { type: 'mcp', dshHome, verificationMode: 'startup' },
        strictReceipt: true,
        onOutcome: o => { capturedConfigureOutcome = o },
        services: {
          plan: async () => planObj,
          install: async () => ({ status: 'configure', plan: planObj, error: 'REMOTE_MCP_URL is required' }),
        },
      }),
      err => err instanceof ConfigureRequiredError,
    )
    assert.equal(capturedConfigureOutcome?.status, 'configure')

    const realOutside = join(work, 'outside-receipt.json')
    await writeFile(realOutside, receiptBytes)
    const symlinkId = 'mcp-symlink-002'
    const symlinkPath = join(receiptsDir, `${symlinkId}.json`)
    let createdLink = false
    try {
      await symlink(realOutside, symlinkPath)
      createdLink = true
    } catch (error) {
      if (!(process.platform === 'win32' && error?.code === 'EPERM')) throw error
    }
    if (createdLink) {
      await assert.rejects(
        () => readVerifiedDiskReceipt({
          dshHomePath: dshHome,
          installationId: symlinkId,
          installedPath,
          expectedRequestedSource: requestedSource,
          strict: true,
        }),
        /symlink|symbolic/i,
      )
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('Unified sagemed-cli install surface on main: install, install verify, install repair, --repair shorthand, and maintainer boundary', async () => {
  const work = await mkdtemp(join(tmpdir(), 'sagemed-main-unified-cli-'))
  try {
    const dshHome = join(work, 'dsh-home')
    const userInv = join(work, 'user-inv')
    const overridesPath = join(userInv, 'install-overrides.json')
    const env = {
      DSH_HOME: dshHome,
      DSH_MED_USER_INVENTORY: userInv,
      DSH_MED_USER_INSTALL_OVERRIDES: overridesPath,
      DSH_TEST_OFFLINE: '1',
      NO_COLOR: '1',
    }
    const index = await loadEntryIndex()
    const skillEntry = findEntry(index, OFFLINE_SKILL_ID)
    assert.ok(skillEntry)

    // 1. `sagemed-cli install verify <OFFICIAL_ID> --json` runs in zero-residue sandbox without touching active dshHome!
    const verifyRes = runCli(['install', 'verify', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(verifyRes.status, 0, verifyRes.stderr || verifyRes.stdout)
    const verifyJson = JSON.parse(verifyRes.stdout)
    assert.equal(verifyJson.scope, 'entry')
    assert.equal(verifyJson.ready, true)
    assert.equal(verifyJson.passed, true)
    assert.equal(verifyJson.checks[0].entryKind, 'official')
    assert.equal(verifyJson.checks[0].sandboxCleaned, true)
    assert.equal(verifyJson.checks[0].stageSummary.stage1_install, 'passed')
    assert.equal(existsSync(join(dshHome, 'dsh-med', 'receipts')), false)

    // 1b. `sagemed-cli check --scope entry --id <OFFICIAL_ID>` routes to the same unified verifier!
    const checkCompatRes = runCli(['check', '--scope', 'entry', '--id', OFFLINE_SKILL_ID], env)
    assert.equal(checkCompatRes.status, 0, checkCompatRes.stderr || checkCompatRes.stdout)
    assert.equal(JSON.parse(checkCompatRes.stdout).passed, true)

    // 2. `sagemed-cli install repair demote` + `sagemed-cli install <ID> --repair --sandbox ...` restores formal cleanly!
    const demoteRes = runCli(['install', 'repair', 'demote', OFFLINE_SKILL_ID, '--reason', 'local check', '--json'], env)
    assert.equal(demoteRes.status, 0, demoteRes.stderr || demoteRes.stdout)
    assert.equal(JSON.parse(demoteRes.stdout).effectiveTrust, 'candidate')

    const statusRes = runCli(['install', 'receipt', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(statusRes.status, 0, statusRes.stderr || statusRes.stdout)
    const statusJson = JSON.parse(statusRes.stdout)
    assert.equal(statusJson.effectiveTrust, 'candidate')
    assert.match(statusJson.aiRepairContext.suggestedCommands.repairRun, /sagemed-cli install repair run/)

    const repairFlagRes = runCli(['install', OFFLINE_SKILL_ID, '--repair', '--sandbox', join(work, 'sb'), '--json'], env)
    assert.equal(repairFlagRes.status, 0, repairFlagRes.stderr || repairFlagRes.stdout)
    const repairFlagJson = JSON.parse(repairFlagRes.stdout)
    assert.equal(repairFlagJson.status, 'repaired')
    assert.equal(repairFlagJson.effectiveTrust, 'formal')
    assert.equal(repairFlagJson.roundResults[0].sandboxCleaned, true)
    assert.match(repairFlagJson.qa.receiptSha256, /^[a-f0-9]{64}$/)

    // 3. `sync-official` is blocked on user `sagemed-cli install repair` but allowed on maintainer `sagemed-cli repair sync-official`!
    const blockedSync = runCli(['install', 'repair', 'sync-official', OFFLINE_SKILL_ID, '--json'], env)
    assert.notEqual(blockedSync.status, 0)
    assert.match(blockedSync.stderr, /maintainer-only/)

    const allowedMaintainerSync = runCli(['repair', 'sync-official', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(allowedMaintainerSync.status, 0, allowedMaintainerSync.stderr || allowedMaintainerSync.stdout)
    assert.equal(JSON.parse(allowedMaintainerSync.stdout).status, 'preview')

    // 4. Direct `sagemed-cli install` attests the real on-disk receipt SHA-256 when auto-promoting:
    await recordUserInstallDemotion({
      entry: skillEntry,
      officialTrust: 'formal',
      reason: 'simulate previous auto-demotion',
      autoDemoted: true,
      overridesPath,
    })
    const installRes = runCli(['install', OFFLINE_SKILL_ID, '--no-user-path', '--json'], env)
    assert.equal(installRes.status, 0, installRes.stderr || installRes.stdout)
    const parsedInstall = JSON.parse(installRes.stdout)
    assert.equal(parsedInstall.status, 'installed')
    const diskReceiptBytes = await readFile(join(dshHome, 'dsh-med', 'receipts', `${parsedInstall.installationId}.json`))
    const diskSha = createHash('sha256').update(diskReceiptBytes).digest('hex')
    const overrides = await loadUserInstallOverrides(overridesPath)
    assert.equal(overrides.entries[0]?.qa?.receiptSha256, diskSha)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})
