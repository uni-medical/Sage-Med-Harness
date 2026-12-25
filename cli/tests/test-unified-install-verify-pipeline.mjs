// LOCKED: false
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolvePublicCliRoute } from '../bin/cli-routing.js'
import {
  assertSecretFreeInstallSource,
  buildEntryInstallOptions,
  readEntryChecks,
  readVerifiedDiskReceipt,
  redactInstallDiagnostic,
  resolveCatalogMcpToolName,
  runStagedInstallAndVerify,
} from '../core/installer/engine/install-execution.js'
import { ConfigureRequiredError } from '../core/installer/engine/source-fallback.js'
import { installationDiagnostic } from '../commands/create/user-entry-install-check.js'
import { loadUserInstallOverrides, recordUserInstallDemotion } from '../core/catalog/user-install-overrides.js'
import { findEntry, loadEntryIndex } from '../core/catalog/entry-index.js'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const SAGEMED_BIN = resolve(REPO_ROOT, 'dist/bin/sagemed-cli.js')
const SAGEMED_DEV_BIN = resolve(REPO_ROOT, 'dist/bin/sagemed-cli-dev.js')
const OFFLINE_SKILL_ID = 'skill:rrmaram2000/matlab-toolbox-skills/matlab-wavelet-toolbox-v2-7ca108ea'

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

test('a missing Python path is a startup finding, without inferring a path or credential',async()=>{
  const {sourcePythonStartup,missingPathArgument}=await import('../core/installer/runtime/python-resolution.ts')
  const prefix='source CLI smoke check failed: '
  const header='Traceback (most recent call last):\n'
  const frame='  File "/private/projects/settings.py", line 7, in run\n    use(os.getenv("FAKE_SETTING"))\n'
  for(const n of [1,120]){
    const message=prefix+header+frame.repeat(n)+missingPathArgument
    const observed=sourcePythonStartup(message)
    assert.equal(observed.condition,'unset-path')
    assert.equal(observed.action,'review-startup')
    assert.equal(redactInstallDiagnostic(message,{}),observed.report)
    assert.deepEqual(sourcePythonStartup(observed.report),observed)
    assert.deepEqual(sourcePythonStartup(message.replaceAll('\n',' ')),observed)
    assert.doesNotMatch(JSON.stringify(observed),/FAKE_SETTING|private|settings\.py/)
  }
  for(const unsafe of [prefix+missingPathArgument,prefix+header+missingPathArgument,
    header+frame+missingPathArgument,prefix+header+frame+'ValueError: '+missingPathArgument+' followed by another cause',
    prefix+header+frame+missingPathArgument+'\n'+header+frame+'ValueError: missing argument'])
    assert.equal(sourcePythonStartup(unsafe),undefined)
})

test('long Python startup traces retain the terminal error without exposing the stack or suggesting an automatic install',()=>{
  const prefix='source CLI smoke check failed: '
  const trace='Traceback (most recent call last):\n'+'  File "/local/home/private/module.py", line 11\n'.repeat(112)
  const missing='libsample.so.13: cannot open shared object file: No such file or directory'
  const diagnostic=reason=>redactInstallDiagnostic(prefix+trace+reason,{})
  const detail=diagnostic('OSError: '+missing+'\nprivate path /home/user')
  assert.match(detail,/OSError.*libsample\.so\.13/)
  assert.doesNotMatch(detail,/home|private|module\.py/)
  assert.equal(diagnostic('OSError: '+missing+'\n'+trace+"ModuleNotFoundError: No module named 'sample.driver'\n"),
    prefix+'ModuleNotFoundError (module sample.driver)')
  assert.equal(diagnostic('ImportError: /home/private/libfoo.so: cannot open shared object file: No such file or directory'),prefix+'ImportError')
  assert.equal(diagnostic('RuntimeError: libsk-fixture.so: cannot open shared object file: No such file or directory'),prefix+'RuntimeError')
  assert.equal(redactInstallDiagnostic(prefix+'short diagnosis',{}),prefix+'short diagnosis')
  assert.equal(redactInstallDiagnostic('x'.repeat(4100),{}).length,4000)
})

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
  const labels='structured-task-accuracy-eval risk-level mask-rate'
  assert.equal(redactInstallDiagnostic(labels,{}),labels)
  assert.equal(redactInstallDiagnostic('Xsk-'+'a'.repeat(26),{}),'X[redacted]')
  assert.equal(redactInstallDiagnostic('Xsk-'+'test-token',{demo_key_2:'sk-'+'test-token'}),'X[redacted]')
  assert.equal(redactInstallDiagnostic('Bearer fake-value github_pat_fixture sk-fixture',{}),'[redacted] [redacted] [redacted]')

  const work = await mkdtemp(join(tmpdir(), 'sagemed-checks-guard-'))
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

  // Stage 1 immutable revision mismatch must reject before install() runs.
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
  const work = await mkdtemp(join(tmpdir(), 'sagemed-unified-pipeline-'))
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
          install: async () => ({ status: 'configure', plan: planObj, envRefs: ['REMOTE_MCP_URL', 'OPTIONAL_SETTING'],
            missingRequiredEnvRefs: ['REMOTE_MCP_URL'], error: 'REMOTE_MCP_URL is required' }),
        },
      }),
      err => err instanceof ConfigureRequiredError && err.envRefs.length === 1 && err.envRefs[0] === 'REMOTE_MCP_URL',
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

test('Unified sagemed-cli install surface: install, install verify, install repair, --repair shorthand, and maintainer boundary', async () => {
  // Public CLI routing unifies check --scope entry/metaharness and guides legacy top-level repair/check-entry
  assert.deepEqual(resolvePublicCliRoute(['check', '--scope', 'entry', '--id', OFFLINE_SKILL_ID]), {
    kind: 'install',
    args: ['verify', '--json', '--id', OFFLINE_SKILL_ID],
  })
  assert.deepEqual(resolvePublicCliRoute(['check', '--scope', 'metaharness', '--id', 'demo']), {
    kind: 'metaharness',
    args: ['check', '--id', 'demo'],
  })
  assert.throws(() => resolvePublicCliRoute(['repair', 'status']), /sagemed-cli install repair/)
  assert.throws(() => resolvePublicCliRoute(['check-entry', '--id', OFFLINE_SKILL_ID]), /sagemed-cli install verify/)

  const work = await mkdtemp(join(tmpdir(), 'sagemed-unified-cli-'))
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
    const verifyRes = runCli(SAGEMED_BIN, ['install', 'verify', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(verifyRes.status, 0, verifyRes.stderr || verifyRes.stdout)
    const verifyJson = JSON.parse(verifyRes.stdout)
    assert.equal(verifyJson.scope, 'entry')
    assert.equal(verifyJson.ready, true)
    assert.equal(verifyJson.passed, true)
    assert.equal(verifyJson.checks[0].entryKind, 'official')
    assert.equal(verifyJson.checks[0].sandboxCleaned, true)
    assert.equal(verifyJson.checks[0].stageSummary.stage1_install, 'passed')
    assert.equal(existsSync(join(dshHome, 'dsh-med', 'receipts')), false)

    // 2. `sagemed-cli install repair demote` + `sagemed-cli install <ID> --repair --sandbox ...` restores formal cleanly!
    const demoteRes = runCli(SAGEMED_BIN, ['install', 'repair', 'demote', OFFLINE_SKILL_ID, '--reason', 'local check', '--json'], env)
    assert.equal(demoteRes.status, 0, demoteRes.stderr || demoteRes.stdout)
    assert.equal(JSON.parse(demoteRes.stdout).effectiveTrust, 'candidate')

    const statusRes = runCli(SAGEMED_BIN, ['install', 'receipt', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(statusRes.status, 0, statusRes.stderr || statusRes.stdout)
    const statusJson = JSON.parse(statusRes.stdout)
    assert.equal(statusJson.effectiveTrust, 'candidate')
    assert.match(statusJson.aiRepairContext.suggestedCommands.repairRun, /sagemed-cli install repair run/)

    const repairFlagRes = runCli(SAGEMED_BIN, ['install', OFFLINE_SKILL_ID, '--repair', '--sandbox', join(work, 'sb'), '--json'], env)
    assert.equal(repairFlagRes.status, 0, repairFlagRes.stderr || repairFlagRes.stdout)
    const repairFlagJson = JSON.parse(repairFlagRes.stdout)
    assert.equal(repairFlagJson.status, 'repaired-and-promoted')
    assert.equal(repairFlagJson.effectiveTrust, 'formal')
    // Entry-level installation has no information about the rest of a creation plan.
    for (const result of [verifyJson, statusJson, repairFlagJson]) {
      assert.equal('endpoint' in result, false)
    }
    assert.equal(repairFlagJson.roundResults[0].sandboxCleaned, true)
    assert.match(repairFlagJson.qa.receiptSha256, /^[a-f0-9]{64}$/)

    // 3. `sync-official` is strictly blocked on public `sagemed-cli install repair` but allowed on `sagemed-cli-dev repair`!
    const blockedSync = runCli(SAGEMED_BIN, ['install', 'repair', 'sync-official', OFFLINE_SKILL_ID, '--json'], env)
    assert.notEqual(blockedSync.status, 0)
    assert.match(blockedSync.stderr, /maintainer-only/)

    const allowedDevSync = runCli(SAGEMED_DEV_BIN, ['repair', 'sync-official', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(allowedDevSync.status, 0, allowedDevSync.stderr || allowedDevSync.stdout)
    assert.equal(JSON.parse(allowedDevSync.stdout).status, 'preview')

    // 4. Direct `sagemed-cli install` attests the real on-disk receipt SHA-256 when auto-promoting:
    await recordUserInstallDemotion({
      entry: skillEntry,
      officialTrust: 'formal',
      reason: 'simulate previous auto-demotion',
      autoDemoted: true,
      overridesPath,
    })
    const installRes = runCli(SAGEMED_BIN, ['install', OFFLINE_SKILL_ID, '--no-user-path', '--json'], env)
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

  // Check the tracked user guide, architecture and routing contract in a clean checkout.
  const masterPath = resolve(REPO_ROOT, 'docs/cli.zh.md')
  const masterText = await readFile(masterPath, 'utf8')
  for (const token of ['create build', '--type auto', '--repair', 'install verify', 'install repair']) {
    assert.ok(masterText.includes(token), `CLI guide missing required token: ${token}`)
  }
  const architecture = await readFile(resolve(REPO_ROOT, 'docs/architecture.zh.md'), 'utf8')
  assert.match(architecture, /runStagedInstallAndVerify/)
  const routing = await readFile(resolve(REPO_ROOT, 'tests/paper2component/logic/README.md'), 'utf8')
  for (const token of ['--type cli', '--type skill', '--type auto', 'create build']) {
    assert.ok(routing.includes(token), `Paper2Component guide missing required token: ${token}`)
  }
  const linkPattern = /\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g
  for (const match of masterText.matchAll(linkPattern)) {
    const target = match[1]
    if (!target || /^https?:\/\//.test(target)) continue
    const resolvedTarget = resolve(dirname(masterPath), target)
    assert.ok(existsSync(resolvedTarget), `broken relative link '${target}' in ${masterPath} -> ${resolvedTarget}`)
  }
})
