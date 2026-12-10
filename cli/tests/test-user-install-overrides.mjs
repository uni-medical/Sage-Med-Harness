// LOCKED: false
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  applyUserInstallOverridesToEntry,
  loadUserInstallOverrides,
  parseUserInstallOverrides,
} from '../core/catalog/user-install-overrides.js'
import { loadEntryQaPolicy } from '../core/catalog/entry-qa-policy.js'
import { loadCliEntryIndex, loadOfficialCliEntryIndex } from '../core/catalog/cli-inventory.js'
import { findEntry } from '../core/catalog/entry-index.js'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const SAGEMED_BIN = resolve(REPO_ROOT, 'dist/bin/sagemed-cli.js')
const SAGEMED_DEV_BIN = resolve(REPO_ROOT, 'dist/bin/sagemed-cli-dev.js')
const OFFICIAL_INDEX = resolve(REPO_ROOT, 'domain_resources/entry-index.json')
const OFFICIAL_QA_POLICY = resolve(REPO_ROOT, 'domain_resources/policies/entry-qa-policy.json')
const OFFLINE_SKILL_ID = 'skill:rrmaram2000/matlab-toolbox-skills/matlab-wavelet-toolbox-v2-7ca108ea'
const FORMAL_CLI_WITH_ENV_ID = 'cli:arcinstitute/sragent/sragent-3af3a53a'

function sha256File(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function runCli(bin, args, env) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd: REPO_ROOT,
    env,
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

  const env = {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_MED_USER_INVENTORY: userInventory,
    DSH_MED_USER_INSTALL_OVERRIDES: overridesPath,
    DSH_TEST_OFFLINE: '1',
    NO_COLOR: '1',
  }

  try {
    const officialIndex = await loadOfficialCliEntryIndex()
    const officialSkill = findEntry(officialIndex, OFFLINE_SKILL_ID)
    assert(officialSkill && officialSkill.trust === 'formal' && officialSkill.install?.source, 'offline formal skill fixture must exist')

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

    // 3. Direct install refuses demoted candidate without --allow-unreviewed and hints repair run.
    const blockedInstall = runCli(SAGEMED_BIN, ['install', OFFLINE_SKILL_ID, '--install-only', '--json'], env)
    assert.notEqual(blockedInstall.status, 0)
    assert.match(blockedInstall.stderr, /repair run/)

    // 4. Promote without passing QA fails closed.
    const blockedPromote = runCli(SAGEMED_DEV_BIN, ['repair', 'promote', OFFLINE_SKILL_ID, '--reason', 'manual guess', '--json'], env)
    assert.notEqual(blockedPromote.status, 0)
    assert.match(blockedPromote.stderr, /verified passing installation/)

    // 5. Iterative repair loop via --plan-file: round 1 fails (bad source), round 2 succeeds (offline skill source) and restores formal!
    const planFile = join(work, 'repair-plan.json')
    await writeFile(planFile, JSON.stringify({
      attempts: [
        { source: 'github:nonexistent-owner/nonexistent-repo#0000000000000000000000000000000000000000', installOnly: true, reason: 'round 1 bad source' },
        { source: officialSkill.install.source, installOnly: true, notes: 'verified offline archive', reason: 'round 2 working offline archive' },
      ],
    }, null, 2))

    const repairRes = runCli(SAGEMED_DEV_BIN, ['repair', 'run', OFFLINE_SKILL_ID, '--plan-file', planFile, '--max-rounds', '3', '--json'], env)
    assert.equal(repairRes.status, 0, repairRes.stderr || repairRes.stdout)
    const repairJson = JSON.parse(repairRes.stdout)
    assert.equal(repairJson.status, 'repaired-and-promoted')
    assert.equal(repairJson.effectiveTrust, 'formal')
    assert.equal(repairJson.roundsExecuted, 2)
    assert.equal(repairJson.totalAttempts, 2)
    assert.equal(repairJson.roundResults[0].status, 'failed')
    assert.equal(repairJson.roundResults[1].status, 'installed')
    assert.equal(repairJson.savedInstallOverride.installOnly, true)
    assert.match(repairJson.qa.receiptSha256, /^[a-f0-9]{64}$/)

    // 6. Subsequent `sagemed-cli install <ID>` in a fresh DSH_HOME defaults to the healthy system layer first and succeeds!
    const freshHomeEnv = { ...env, DSH_HOME: join(work, 'dsh-home-reuse') }
    const reuseInstall = runCli(SAGEMED_BIN, ['install', OFFLINE_SKILL_ID, '--json'], freshHomeEnv)
    assert.equal(reuseInstall.status, 0, reuseInstall.stderr || reuseInstall.stdout)
    const reuseJson = JSON.parse(reuseInstall.stdout)
    assert.equal(reuseJson.status, 'installed')
    assert.equal(reuseJson.installLayer, 'system')
    assert.equal(reuseJson.systemLayer.systemReady, true)
    assert.equal(reuseJson.entry.trust, 'formal')
    assert.equal(reuseJson.userInstallOverride.install.installOnly, true)

    // 6b. `receipt status` alias exposes all 3 system files + user override + aiRepairContext
    const receiptStatus = runCli(SAGEMED_DEV_BIN, ['receipt', 'status', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(receiptStatus.status, 0, receiptStatus.stderr)
    const receiptStatusJson = JSON.parse(receiptStatus.stdout)
    assert.equal(receiptStatusJson.systemLayer.systemReady, true)
    assert.equal(receiptStatusJson.systemLayer.qaPolicyEligible, true)
    assert.equal(receiptStatusJson.aiRepairContext.needsRepair, false)

    // 6c. Missing API key (status=configure) must NOT auto-demote a healthy Formal entry to candidate
    const envNoLlmKeys = { ...env, OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', GOOGLE_API_KEY: '' }
    const cfgRun = runCli(SAGEMED_BIN, ['install', FORMAL_CLI_WITH_ENV_ID, '--no-user-path', '--json'], envNoLlmKeys)
    assert.equal(cfgRun.status, 0, cfgRun.stderr || cfgRun.stdout)
    const cfgJson = JSON.parse(cfgRun.stdout)
    assert.equal(cfgJson.status, 'configure')
    assert.equal(cfgJson.demotedToCandidate, undefined)
    assert.equal(cfgJson.entry.trust, 'formal')

    // 6d. Standalone gzipped domain_resources/policies/entry-qa-policy.json.gz loads cleanly via loadEntryQaPolicy
    const gzRoot = join(work, 'standalone-gz-root')
    await mkdir(join(gzRoot, 'domain_resources/policies'), { recursive: true })
    await writeFile(join(gzRoot, 'domain_resources/policies/entry-qa-policy.json.gz'), gzipSync(await readFile(OFFICIAL_QA_POLICY)))
    const gzQaPolicy = await loadEntryQaPolicy(gzRoot)
    assert.equal(gzQaPolicy.schemaVersion, 1)
    assert.ok(Object.keys(gzQaPolicy.records).length >= 9000)

    // 7. When a formal install breaks at runtime via explicit user override, `sagemed-cli install` auto-demotes back to candidate in user file.
    const savedPolicy = await loadUserInstallOverrides(overridesPath)
    savedPolicy.entries[0].install.source = 'github:nonexistent-owner/broken-at-runtime#0000000000000000000000000000000000000000'
    await writeFile(overridesPath, JSON.stringify(savedPolicy, null, 2) + '\n')

    const brokenInstall = runCli(SAGEMED_BIN, ['install', OFFLINE_SKILL_ID, '--skill', 'nonexistent-skill-subpath', '--json'], { ...env, DSH_HOME: join(work, 'dsh-home-broken') })
    assert.notEqual(brokenInstall.status, 0)
    assert.match(brokenInstall.stderr, /demoted to candidate/)
    assert.match(brokenInstall.stderr, /sagemed-cli-dev repair run/)

    const afterBroken = await loadUserInstallOverrides(overridesPath)
    assert.equal(afterBroken.entries[0].trust, 'candidate')
    assert.equal(afterBroken.entries[0].qa.status, 'failed')

    // 8. Reset removes user override and returns cleanly to official baseline.
    const resetRes = runCli(SAGEMED_DEV_BIN, ['repair', 'reset', OFFLINE_SKILL_ID, '--json'], env)
    assert.equal(resetRes.status, 0, resetRes.stderr)
    const resetJson = JSON.parse(resetRes.stdout)
    assert.equal(resetJson.status, 'reset')
    assert.equal(resetJson.effectiveTrust, 'formal')

    const statusAfterReset = runCli(SAGEMED_DEV_BIN, ['repair', 'status', '--json'], env)
    assert.equal(statusAfterReset.status, 0, statusAfterReset.stderr)
    assert.equal(JSON.parse(statusAfterReset.stdout).totalOverrides, 0)

    // Official catalog file stayed byte-for-byte identical throughout all operations.
    const officialAfterSha = sha256File(await readFile(OFFICIAL_INDEX))
    assert.equal(officialAfterSha, officialBeforeSha)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('user install overrides enforce parser boundaries, symlink rejection, and revision pinning', async () => {
  const work = await mkdtemp(join(tmpdir(), 'sagemed-override-sec-'))
  try {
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
    await assert.rejects(() => loadUserInstallOverrides(symlinkTarget))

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
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})
