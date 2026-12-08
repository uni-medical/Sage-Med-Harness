import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {constants,createReadStream} from 'node:fs'
import {access,lstat,readFile,realpath} from 'node:fs/promises'
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path'
import {componentHome} from './skill-imports.js'
import {guardPath} from './paths.js'

const hash = data => createHash('sha256').update(data).digest('hex')
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const safeRelative = value => typeof value === 'string' && value.split('/').every(part => /^[A-Za-z0-9_@.+-]+$/.test(part) && part !== '.' && part !== '..')
const pkgName = value => typeof value === 'string' && /^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/i.test(value)
const commandName = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value)
const toolName = (entry, bin) => 'cli_' + bin.toLowerCase().replace(/[^a-z0-9_-]/g,'_').slice(0,47) + '_' + hash(entry).slice(0,12)

/** Eligibility only. The installer must still produce an attested, usable direct argv. */
export function supportsDirectCliPlan(plan) {
  const d = plan?.details
  if (plan?.type !== 'cli' || plan.verification !== 'catalog-reviewed' || plan.requiresAllowUnreviewed !== false ||
      (d?.cliProtocol !== undefined && !['argv','unverified'].includes(d.cliProtocol)) || d?.sourceEntrypointKind === 'stdio-server' ||
      !d?.providerPath || !pkgName(d.packageName) || !commandName(d.bin) || d.unsupportedReason ||
      !/^\d+\.\d+\.\d+(?:[-+][a-z\d.+-]+)?$/i.test(d.version ?? '') ||
      d.browserLogin || d.npmRuntimePolicy || (d.requiredArgs ?? []).length) return false
  if (d.providerKind === 'github-npm') {
    return /^[a-f0-9]{40}$/.test(plan.revision ?? '') && plan.resolvedSource?.endsWith('#' + plan.revision) === true &&
      d.sourceEntrypointKind === 'cli' && ['node','bun'].includes(d.nodeRuntime) && !!d.sourceEvidence && Object.values(d.sourceEvidence).length > 0
  }
  return d.providerKind === 'npm' && d.packageName !== 'create-medplum' &&
    plan.resolvedSource === 'npm:' + d.packageName + '@' + d.version + '?bin=' + encodeURIComponent(d.bin) &&
    /^sha512-[a-zA-Z0-9+/]{86}==$/.test(d.integrity ?? '') && safeRelative(d.binEntrypoint) && /\.(?:cjs|mjs|js)$/i.test(d.binEntrypoint)
}

async function fileBytes(path, root, limit = 64 * 1024 * 1024) {
  guardPath(path, root)
  const info = await lstat(path)
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size <= limit, 'Invalid CLI preparation file')
  return await readFile(path)
}

async function verifyRuntime({path, sha256: expected}, kind) {
  assert(isAbsolute(path) && resolve(path) === path && !/^[/\\]{2}/.test(path) &&
    basename(path).toLowerCase() === kind + (process.platform === 'win32' ? '.exe' : ''), 'Invalid native CLI interpreter')
  assert(await realpath(path) === path, 'CLI interpreter must use its canonical path')
  const info = await lstat(path)
  assert(info.isFile() && info.size > 0 && info.size <= 512 * 1024 * 1024 && sha256(expected), 'Invalid native CLI executable proof')
  if (process.platform !== 'win32') await access(path,constants.X_OK)
  const digest = createHash('sha256')
  let header
  for await (const chunk of createReadStream(path)) {
    if (header === undefined) header = chunk.subarray(0,4).toString('hex')
    digest.update(chunk)
  }
  const native = process.platform === 'win32' ? header?.startsWith('4d5a') : process.platform === 'darwin'
    ? ['feedface','cefaedfe','feedfacf','cffaedfe','cafebabe','bebafeca','cafebabf','bfbafeca'].includes(header)
    : header === '7f454c46'
  assert(native,'CLI requires a native interpreter executable')
  assert.equal(digest.digest('hex'), expected, 'CLI interpreter changed; prepare the component again')
}

export async function snapshotCli(root, entryId, outcome) {
  assert(entryId.startsWith('cli:') && outcome.status === 'installed' && outcome.plan?.type === 'cli', 'Expected an installed CLI receipt')
  assert(/^cli-[a-f0-9]{24}$/.test(outcome.installationId), 'Invalid native CLI installation id')
  const home = componentHome(root, entryId)
  const receiptPath = join(home, 'dsh-med', 'receipts', outcome.installationId + '.json')
  const receiptBytes = await fileBytes(receiptPath, home, 4 * 1024 * 1024)
  const receipt = JSON.parse(receiptBytes)
  assert(receipt.schemaVersion === 2 && receipt.installationId === outcome.installationId, 'CLI receipt identity mismatch')
  assert.deepEqual(receipt.plan, outcome.plan, 'CLI plan changed after installation')
  assert(supportsDirectCliPlan(receipt.plan), 'This reviewed CLI launch recipe has no direct argv adapter')
  assert(receipt.installedPath === outcome.installedPath, 'CLI installation path changed')
  const options = receipt.plan.details
  assert(options.activationScope === 'absolute-path' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(options.commandName), 'CLI requires an isolated native command')
  const launcher = join(home, 'dsh-med', 'bin', options.commandName + (process.platform === 'win32' ? '.cmd' : ''))
  assert(options.shimPath === launcher, 'CLI launcher is outside its managed location')
  const provider = guardPath(options.providerPath, join(home, 'dsh-med', 'providers', 'cli'))
  assert.equal(dirname(provider), join(home,'dsh-med','providers','cli'), 'Invalid CLI provider location')
  const target = guardPath(receipt.installedPath, provider)
  assert(target === resolve(options.targetPath), 'CLI target differs from the launcher receipt')
  const direct = options.cliInvocation
  assert(direct && typeof direct.command === 'string' && Array.isArray(direct.args) && direct.args.length === 1 &&
    sha256(direct.entrySha256) && sha256(direct.executableSha256), 'Direct CLI launch proof unavailable; prepare again using an updated sagemed-cli')
  const artifacts = new Map([[receiptPath, hash(receiptBytes)]])
  async function attest(path, expected, limit) {
    const data = await fileBytes(path, home, limit)
    const digest = hash(data)
    if (expected !== undefined) assert.equal(digest, expected, 'CLI file changed: ' + basename(path))
    artifacts.set(path, digest)
    return data
  }
  const marker = JSON.parse(await attest(join(home,'.qingnang-component-home.json'), undefined, 8192))
  assert.deepEqual(marker,{schemaVersion:1,kind:'qingnang-creator-cli',creatorRoot:resolve(root),entryId},'CLI component home belongs to another entry or Creator')
  await attest(launcher, options.shimSha256, 1024 * 1024)
  const providerReceipt = JSON.parse(await attest(join(provider,'dsh-med-receipt.json'), undefined, 1024 * 1024))
  assert(providerReceipt.schemaVersion === 1 && providerReceipt.packageName === options.packageName &&
    providerReceipt.version === options.version && providerReceipt.bin === options.bin, 'CLI provider receipt identity changed')
  const entry = guardPath(direct.args[0],provider)
  assert(entry === direct.args[0], 'CLI entrypoint must be a canonical absolute path')
  const runtimeKind = options.providerKind === 'npm' ? 'node' : options.nodeRuntime
  if (options.providerKind === 'github-npm') {
    assert(providerReceipt.kind === 'github-npm-mcp' && providerReceipt.revision === receipt.plan.revision &&
      providerReceipt.nodeRuntime === runtimeKind && providerReceipt.repository === options.repository, 'CLI Git provider identity changed')
    assert.deepEqual(providerReceipt.sourceEvidence,options.sourceEvidence,'CLI Git source proof changed')
    assert(entry === target && safeRelative(options.binEntrypoint) &&
      entry === join(provider, options.subpath ?? '', options.binEntrypoint), 'CLI entrypoint differs from the reviewed source')
    const key = relative(provider, entry).split(sep).join('/')
    assert.equal(options.sourceEvidence[key],direct.entrySha256,'CLI entrypoint is missing a matching source digest')
    const review = Object.entries(options.sourceEvidence)
    assert(review.length <= 100, 'CLI source proof exceeds the supported file count')
    for (const [name,digest] of review) {
      assert(safeRelative(name) && sha256(digest), 'Invalid pinned CLI source file')
      await attest(join(provider,name),digest,16*1024*1024)
    }
  } else {
    assert(providerReceipt.kind === 'npm-cli' && providerReceipt.integrity === options.integrity &&
      /^sha256:[0-9a-f]{64}$/.test(providerReceipt.treeIntegrity), 'CLI npm provider identity changed')
    assert.equal(target,join(provider,'bin',options.bin + (process.platform === 'win32' ? '.cmd' : '')), 'Invalid npm provider launcher')
    const packageDir = join(provider,'node_modules',options.packageName)
    const manifest = JSON.parse(await attest(join(packageDir,'package.json'),undefined,2*1024*1024))
    assert(manifest.name === options.packageName && manifest.version === options.version, 'Installed npm CLI manifest differs from its plan')
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[options.bin]
    assert(typeof bin === 'string' && bin.replace(/^\.\//,'') === options.binEntrypoint && entry === join(packageDir,options.binEntrypoint), 'Invalid npm CLI entrypoint')
    const lock=JSON.parse(await attest(join(provider,'package-lock.json'),undefined,16*1024*1024))
    assert.equal(lock.packages?.['node_modules/'+options.packageName]?.integrity,options.integrity,'Installed npm CLI lock differs from its source')
    await attest(entry,direct.entrySha256)
    await attest(target)
  }
  const runtimeExecutable = {path:direct.command,sha256:direct.executableSha256}
  for (const owned of [root,home]) {
    const rel = relative(owned,direct.command)
    assert(isAbsolute(rel) || rel === '..' || rel.startsWith('..'+sep),'CLI interpreter must be installed outside the Creator workspace')
  }
  await verifyRuntime(runtimeExecutable,runtimeKind)
  return {entryId, installationId: receipt.installationId, resolvedSource: receipt.plan.resolvedSource,
    commandName: options.commandName, publicTool:toolName(entryId, options.commandName), launcher, provider, runtimeExecutable,
    invocation:{command:direct.command,args:[entry]}, artifacts:[...artifacts].map(([path,sha256])=>({path,sha256})),
    portable: false, businessVerified: false}
}

export async function resolveCliImports(root, selections = []) {
  return await Promise.all(selections.map(async selection => {
    assert(/^[a-f0-9]{64}$/.test(selection.operationId), 'Invalid CLI preparation operation id')
    const file = join(root, 'ecosystem-state', selection.operationId + '.json')
    const record = JSON.parse(await fileBytes(file, root, 4 * 1024 * 1024))
    assert(record.status === 'completed' && record.cliSnapshot?.entryId === selection.entryId, 'CLI has no completed preparation receipt')
    const snapshot = await snapshotCli(root, selection.entryId, record.data)
    assert.deepEqual(snapshot, record.cliSnapshot, 'CLI preparation changed; reconcile before assembling it')
    return {...snapshot, operationId: selection.operationId}
  }))
}

export async function verifyCliArtifacts(root, receipts = []) {
  for (const receipt of receipts) {
    const home = componentHome(root, receipt.entryId)
    assert(receipt.runtimeExecutable && receipt.invocation?.command === receipt.runtimeExecutable.path &&
      receipt.publicTool === toolName(receipt.entryId, receipt.commandName), 'Legacy CLI binding requires fresh preparation and assembly')
    const runtime = basename(receipt.runtimeExecutable.path).toLowerCase().replace(/\.exe$/,'')
    assert(['node','bun'].includes(runtime), 'Unknown native CLI interpreter')
    await verifyRuntime(receipt.runtimeExecutable,runtime)
    for (const artifact of receipt.artifacts) assert.equal(hash(await fileBytes(artifact.path, home)), artifact.sha256, 'CLI dependency changed; prepare it again before use')
  }
}
