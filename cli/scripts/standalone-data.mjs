// Prepare distributable copies only. The original observations, command output,
// frozen source indexes and their digests remain in the maintainer checkout.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => fs.readFile(file, 'utf8')
const json = async file => JSON.parse(await read(file))
const write = async (file, data) => {
  const bytes = JSON.stringify(data, null, 2) + '\n'
  await fs.writeFile(file, bytes)
  return hash(bytes)
}
const checked = async (file, digest) => {
  const text = await read(file)
  assert.equal(hash(text), digest, 'Unexpected input digest for ' + path.basename(file))
  return JSON.parse(text)
}

// All filenames used for writes come from the verified selection in release-staging
// or a single validated file segment. Never follow arbitrary paths from receipts.
export function publicEvidenceText(text) {
  return text.replace(/\/mnt\/disks\/[^\s"'<>\\]+/g, value => '[archived evidence]/' + path.posix.basename(value))
}

export async function publicPaperReport(core, evidence) {
  assert.match(evidence.report, /^checks\/[a-f0-9]+\/[a-f0-9-]+\/result\.json$/)
  const reportFile = path.join(core, 'runtime_controls', evidence.report)
  const receiptFile = path.join(path.dirname(reportFile), 'receipt.json')
  const report = await checked(reportFile, evidence.report_sha256)
  assert.equal(report.receiptFile, 'receipt.json')
  const receipt = await checked(receiptFile, report.receiptSha256)
  // Preserve the path relationships within this historical run, but never the
  // build machine, test profile, user inventory or deployment location.
  const prefix = report.receiptPath.split('/home/dsh-med/receipts/')[0]
  assert(prefix.endsWith('/' + path.posix.dirname(evidence.report).split('/').slice(-2).join('/')))
  const relative = value => JSON.parse(JSON.stringify(value).replaceAll(prefix + '/', './')
    .replaceAll('./home/profiles/entry-add-check/', './profile/')
    .replaceAll('./home/dsh-med/receipts/', './receipts/'))
  const projected = relative(report)
  projected.receiptSha256 = await write(receiptFile, relative(receipt))
  evidence.report_sha256 = await write(reportFile, projected)
}

async function projectObservations(data, stableJson) {
  const policyFile = path.join(data, 'policies/dev/overrides.json')
  const policy = await json(policyFile)
  const replacements = new Map()
  for (const {references: ref} of policy.support.bindings) {
    assert.match(ref.installationObservation, /^domain_resources\/policies\/dev\/evidence\/installations\/[a-z0-9-]+\.json$/)
    const file = path.join(data, 'policies/dev/evidence/installations', path.basename(ref.installationObservation))
    const observation = await checked(file, ref.installationObservationSha256)
    for (const item of observation.evidence) {
      // The stored observation describes the source tree at the time of capture.
      // Resolve only a checked evidence ID and filename under the release input root.
      const member = item.path.split('/').slice(-2).join('/')
      assert.match(member, /^[a-z0-9-]+\/package-(?:commands|check-receipt)\.json$/)
      const proof = path.join(data, 'policies/dev/evidence/installations/evidence', member)
      const record = await checked(proof, item.sha256)
      if (item.path.endsWith('/package-commands.json')) {
        // Keep outcome and provenance. Raw arguments, cwd and stdout may
        // contain host paths, registry addresses or transient environment data.
        const commands = record.map(({argv, exitCode}) => {
          assert(Array.isArray(argv) && typeof argv[0] === 'string' && Number.isInteger(exitCode))
          return {program: path.win32.basename(argv[0]), exitCode}
        })
        item.sha256 = await write(proof, {originalSha256: item.sha256, commands})
      } else {
        const {commandLog, installedPath, ...receipt} = record
        assert.equal(path.win32.basename(commandLog), 'package-commands.json')
        item.sha256 = await write(proof, {...receipt, commandLog: 'package-commands.json', originalSha256: item.sha256})
      }
    }
    const prior = ref.installationObservationSha256
    ref.installationObservationSha256 = await write(file, observation)
    replacements.set(prior, ref.installationObservationSha256)
  }
  await write(policyFile, policy)

  // Rebind only the evidence references, never the task or installation spec.
  const replacePins = text => text.replace(/("installationObservationSha256":\s*")([0-9a-f]{64})"/g,
    (_, key, pin) => { assert(replacements.has(pin), 'Unknown observation digest'); return key + replacements.get(pin) + '"' })
  const indexFile = path.join(data, 'entry-index.json')
  const index = JSON.parse(replacePins(await read(indexFile)))
  // These are examples in descriptions, never edit install specs or tools.
  for (const entry of index.entries) {
    if (typeof entry.description === 'string') entry.description = entry.description
      .replaceAll('/home/user/', '~/').replaceAll('C:\\Users\\user\\', '%USERPROFILE%\\')
  }
  index.provenance.entry_digest = 'sha256:' + hash(index.entries.map(stableJson).join(''))
  const semanticFile = path.join(data, 'semantics/entries.jsonl')
  const before = await read(semanticFile)
  const semantic = replacePins(before)
  const manifestFile = path.join(data, 'semantics/manifest.json')
  const registryFile = path.join(data, '../graph/capabilities/index.json')
  const manifest = await json(manifestFile), registry = await json(registryFile)
  assert.equal(manifest.entries_sha256, hash(before))
  assert.equal(registry.semanticsSha256, hash(before))
  assert.equal(registry.productIndexSha256, hash(await read(indexFile)))
  registry.semanticsSha256 = manifest.entries_sha256 = hash(semantic)
  await fs.writeFile(indexFile, stableJson(index))
  await fs.writeFile(semanticFile, semantic)
  await write(manifestFile, manifest)
  await fs.writeFile(registryFile, stableJson(registry))
}

async function projectWorkbenchData(stage) {
  const file = name => path.join(stage, 'data', name)
  const meta = await json(file('meta.json'))
  for (const input of Object.values(meta.inputs)) {
    if (input.path) input.path = path.win32.basename(input.path)
    delete input.catalogDir
  }
  await write(file('meta.json'), meta)
  const tasks = await json(file('eval-tasks.json'))
  delete tasks.catalogDir
  await write(file('eval-tasks.json'), tasks)
  const market = await json(file('market-metadata.json'))
  const snapshot = market.sources.semanticBindings.actualSnapshot
  delete snapshot.nativeRoot
  delete snapshot.gitBranch
  await fs.writeFile(file('market-metadata.json'), JSON.stringify(market) + '\n')
  const quality = file('quality.json')
  await fs.writeFile(quality, publicEvidenceText(await read(quality)))
  // A third-party review quotes a developer's home directory. Keep the
  // finding, not the username, without reserializing the entire card corpus.
  const cards = file('market-user-cards.json')
  await fs.writeFile(cards, (await read(cards)).replaceAll(/\/Users\/[\w.-]+\/\.\.\./g, '~/...'))
}

export async function preparePublicData(stage, temp) {
  await projectWorkbenchData(stage)
  const core = path.join(stage, 'runtime/dsh-med')
  const data = path.join(core, 'domain_resources')
  const moduleAt = name => import(pathToFileURL(path.join(core, 'dist', name)).href)
  const {stableJson} = await moduleAt('core/shared/stable-json.js')
  await projectObservations(data, stableJson)
  const auditFile = path.join(data, '../graph/relations/component-relations.audit.json')
  const activation = await json(path.join(data, '../graph/relations/component-relations.activation.json'))
  const audit = await checked(auditFile, activation.audit.sha256)
  await fs.writeFile(auditFile, JSON.stringify(audit, (_, v) =>
    typeof v === 'string' && path.win32.isAbsolute(v) && /^[a-z]:/i.test(v)
      ? '[archived evidence]/' + path.win32.basename(v) : v, 2) + '\n')
  // The CLI's own validator recomputes registry, interface, relation, paper
  // graph and activation hashes, and checks the public installation evidence.
  const {rebindCatalog} = await moduleAt('dev-commands/catalog/catalog-maintenance.js')
  await rebindCatalog(core, true)
  await fs.rename(path.join(core, 'generated'), path.join(temp, 'rebind-history'))
  const catalog = path.join(core, 'dist/indexes/catalog-index.json')
  await fs.writeFile(catalog, publicEvidenceText(await read(catalog)))
  const inventory = await json(path.join(core, 'runtime_controls/inventory.json'))
  for (const key of ['canonical_targets', 'source_lineage', 'paper_catalog']) {
    const source = inventory.snapshot[key]
    assert.equal(source.storage, 'external-evidence-not-in-git')
    assert.match(source.artifact, /^[a-z0-9.-]+$/)
    assert.equal(source.path, undefined)
  }
  for (const {evidence} of inventory.entries) await publicPaperReport(core, evidence)
  await write(path.join(core, 'runtime_controls/inventory.json'), inventory)
}
