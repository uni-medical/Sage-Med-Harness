import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {lstat, readFile} from 'node:fs/promises'
import {isAbsolute, join, resolve} from 'node:path'
import {guardPath} from './paths.js'
import {snapshotCli as snapshotBoundCli, supportsDirectCliPlan} from './cli-imports.js'
import {readComponentReceipt, verifiedComponentHome} from './component-home.js'
import {isFhirHydrantArtifact} from './fhirhydrant.js'
import {isAactLocalPlan} from './aact-local.js'
import {verifyBiomcpWhoArtifacts} from './biomcp-who.js'

const sha256 = /^[a-f0-9]{64}$/

const pubmedContactSources = new Map([
  ['117149e10614e89afc2c8725028702617320df48', {
    repository: 'andybrandt/mcp-simple-pubmed', packageName: 'mcp-simple-pubmed', version: '0.1.16',
    contact: 'PUBMED_EMAIL', manifestDigest: 'ec6d613ba64f8667fd9345fe8cfa33da1853c8d7db428c915c6aeb9013e86610',
  }],
  ['f56aa71342adbc3725901532b5f0e464219d27c8', {
    repository: 'wavelovey/pubmed_search', packageName: 'pubmed-search', version: '0.1.0',
    contact: 'ENTREZ_EMAIL', manifestDigest: 'b83980af8a422d3b56b4bd12f2479232cf4d69fbee12f37e62f4e4992f29d995',
  }],
  ['dc33e3c301aeafb817aea99825e1d74e9ae81f6f', {
    repository: 'chrismannina/pubmed-mcp', packageName: 'pubmed-mcp-server', command: 'pubmed-mcp', version: '1.0.0',
    contact: 'PUBMED_EMAIL', manifestDigest: 'b5a73e4046244b243718384393103caad966402fbd40afd0226e2436fc06e498',
    policy: 'pubmed-mcp-public-eutilities-v1',
  }],
])

function isReviewedCli(plan) {
  return plan?.type === 'cli' && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
}

export function reviewedPubmedContactCli(plan) {
  if (!isReviewedCli(plan)) return false
  const source = pubmedContactSources.get(plan.revision)
  const details = plan.details
  if (!source || details?.providerKind !== 'github-pypi') return false
  const {repository, packageName, command=packageName, version, contact, manifestDigest, policy} = source
  const required = details.requiredEnvRefs
  return plan.resolvedSource === `github:${repository}?bin=${command}#${plan.revision}`
    && details.repository === `https://github.com/${repository}` && details.bin === command
    && details.entrypoint === command && details.packageName === packageName && details.version === version
    && details.sourceManifest === 'pyproject.toml' && details.sourceEvidence?.['pyproject.toml'] === manifestDigest
    && Array.isArray(required) && required.length === 1 && required[0] === contact
    && (policy === undefined || details.sourceBuildPolicy === policy && details.pythonRequirements?.includes('mcp==1.30.0'))
}

export function isAppleHealthDuckDbCli(plan) {
  const revision = '638e05a2451a6fb6e5e619e9f49a3052e0e99985'
  const d = plan?.details
  return plan?.type === 'cli' && plan.revision === revision
    && plan.resolvedSource === `github:the-momentum/apple-health-mcp-server?bin=start#${revision}`
    && d?.providerKind === 'github-pypi' && d.repository === 'https://github.com/the-momentum/apple-health-mcp-server'
    && d.packageName === 'apple-health-mcp-server' && d.version === '0.1.0' && d.bin === 'start' && d.entrypoint === 'start'
    && d.sourceManifest === 'pyproject.toml'
    && d.sourceEvidence?.['pyproject.toml'] === 'bfdddd38e5c7f4d935d61cb26019b555d9cdcb840da9756a03c355f479a16fd5'
    && Array.isArray(d.requiredEnvRefs) && d.requiredEnvRefs.length === 1 && d.requiredEnvRefs[0] === 'DUCKDB_FILENAME'
}

export function cliCanPrepareBeforeRuntimeConfiguration(plan) {
  return isReviewedCli(plan) && plan.installability === 'configure'
    && (isFhirHydrantArtifact(plan.details) || reviewedPubmedContactCli(plan) || isAppleHealthDuckDbCli(plan) || isAactLocalPlan(plan))
}

export function cliInstallationSupport(plan) {
  const details = plan.details ?? {}
  if (plan.installability === 'unsupported') return {supported: false, status: 'unsupported', scope: 'plan-only', reason: details.unsupportedReason}
  if (plan.installability === 'configure') return {supported: false, status: 'requires-configuration', scope: 'isolated-preparation',
    required: details.requiredEnvRefs ?? [], reason: 'Complete the native CLI configuration listed in its installation plan.'}
  const pinned = /^[a-f0-9]{40}$/.test(plan.revision ?? '') || sha256.test(details.sha256 ?? '')
    || /^(?:sha256:[a-f0-9]{64}|sha512-[A-Za-z0-9+/]{86}==)$/.test(details.integrity ?? '')
  if (plan.type !== 'cli' || plan.verification !== 'catalog-reviewed' || plan.requiresAllowUnreviewed !== false
    || !pinned || typeof details.providerPath !== 'string' || !isAbsolute(details.providerPath)
    || plan.destination !== details.providerPath) return {supported: false, status: 'requires-native-adapter',
    scope: 'plan-only', reason: 'Creator requires a reviewed CLI with a fixed source or artifact and an isolated provider directory.'}
  return {supported: true, activation: 'native-cli-launcher', scope: 'local-absolute-path', portable: false, businessVerified: false}
}

async function targetDigest(target, provider) {
  guardPath(target, provider)
  assert(target !== provider && (await lstat(target)).isFile(), 'CLI target must be a regular provider file')
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(target)) digest.update(chunk)
  return digest.digest('hex')
}

/** Check the native installation receipt and the two actual launch files. */
export async function snapshotCli(root, entryId, outcome) {
  assert(outcome.status === 'installed' && /^cli-[a-f0-9]{24}$/.test(outcome.installationId), 'Expected an installed CLI receipt')
  const home = await verifiedComponentHome(root, entryId)
  const receiptPath = join(home, 'dsh-med', 'receipts', outcome.installationId + '.json')
  const receipt = await readComponentReceipt(receiptPath, home)
  const plan = receipt.plan, actual = outcome.plan
  assert(receipt.schemaVersion === 2 && receipt.installationId === outcome.installationId && cliInstallationSupport(plan).supported,
    'Native CLI receipt mismatch')
  assert(actual?.type === 'cli' && plan.resolvedSource === actual.resolvedSource && plan.revision === actual.revision
    && plan.destination === actual.destination && receipt.installedPath === outcome.installedPath, 'Native CLI installation identity changed')
  const {commandName, providerId, providerPath, shimPath, shimSha256, targetPath, activationScope} = plan.details
  assert(activationScope === 'absolute-path' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(commandName ?? '')
    && /^[a-z0-9._-]{1,240}$/.test(providerId ?? '') && sha256.test(shimSha256 ?? ''), 'Expected a native absolute-path CLI launcher')
  const bin = join(home, 'dsh-med', 'bin')
  assert(shimPath === join(bin, process.platform === 'win32' ? commandName + '.cmd' : commandName)
    && shimPath === actual.details.shimPath && shimSha256 === actual.details.shimSha256, 'CLI launcher path or digest differs from its native receipt')
  const providers = join(home, 'dsh-med', 'providers', 'cli')
  assert(providerPath !== providers && guardPath(providerPath, providers) === providerPath, 'CLI provider escaped its preparation')
  assert(typeof targetPath === 'string' && isAbsolute(targetPath) && resolve(targetPath) === targetPath
    && targetPath === receipt.installedPath && targetPath === actual.details.targetPath, 'CLI target differs from its native receipt')
  guardPath(shimPath, bin)
  const shim = await lstat(shimPath)
  assert(shim.isFile() && shim.size <= 1024 * 1024 && (process.platform === 'win32' || (shim.mode & 0o111) !== 0), 'Invalid CLI launcher file')
  const bytes = await readFile(shimPath)
  assert(createHash('sha256').update(bytes).digest('hex') === shimSha256, 'Installed CLI launcher bytes changed')
  const marker = (process.platform === 'win32' ? 'rem' : '#') + ' dsh-med owner: ' + providerId
  assert(bytes.toString('utf8').split(/\r?\n/, 3).includes(marker), 'CLI launcher owner differs from its native receipt')
  await verifyBiomcpWhoArtifacts(plan)
  return {entryId, installationId: receipt.installationId, resolvedSource: plan.resolvedSource,
    ...(plan.revision !== undefined ? {revision: plan.revision} : {}), commandName, launcherPath: shimPath, launcherSha256: shimSha256,
    targetPath, targetSha256: await targetDigest(targetPath, providerPath), startup: outcome.stages?.startup?.status ?? 'unverified'}
}

/** Keep verified launchers for recipes that have no direct Creator argv binding. */
export function snapshotPreparedCli(root, entryId, outcome) {
  return supportsDirectCliPlan(outcome.plan) && outcome.plan.details.cliInvocation
    ? snapshotBoundCli(root, entryId, outcome)
    : snapshotCli(root, entryId, outcome)
}
