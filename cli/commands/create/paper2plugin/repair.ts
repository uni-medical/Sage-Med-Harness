// LOCKED: false
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {generatedPluginArtifact} from '../generated-plugin-install.js'
import {parsePaperInput} from '../entry-add-paper.js'
import {checkUserEntryInstallations, installationDiagnostic, type PluginRepairStage} from '../user-entry-install-check.js'
import {independentCheckPolicy} from '../user-entry-independent-check.js'
import {loadCliCapabilityRegistry} from '../../../core/catalog/cli-inventory.js'
import {intakeChild, intakeHash, readIntakeFile, withManagedProcessLock} from '../../../core/shared/fs-lock.js'
import {formalInventoryRoot, isFormalAdmission} from '../../../core/catalog/formal-inventory.js'
import {addUserEntries, loadUserInventoryContents, userEntryId, type UserEntry, type UserInstallationCheck} from '../../../core/catalog/user-inventory.js'
import {object, text} from '../../metaharness/manifest.js'
import {callHarnessModel, loadSettings, type ModelUsage} from '../../metaharness/settings.js'
import {atomicWrite} from '../../metaharness/store.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {paperPluginPrompt} from './index.js'

export const maxPaperRepairRounds = 5
type Status = 'running' | 'formal' | 'blocked' | 'exhausted' | 'no-progress' | 'error'
interface Round {
  inputEntryId: string; failureReport: string; stage: PluginRepairStage
  reason?: string; usage?: ModelUsage; entryId?: string; check?: UserInstallationCheck
}
interface RepairRecord {
  schemaVersion: 1; kind: 'paper2plugin-repair'; initialEntryId: string; initialEntryVersion: string
  entryId: string; maxRounds: number; status: Status; ready: boolean; reportPath: string
  checksSha256?: string; reason?: string; rounds: Round[]
}

export function isPaperPlugin(row: UserEntry): boolean {
  return row.origin === 'paper' && row.entry.type === 'dsh-plugin' && row.materials.some(file => file.source === 'paper.json')
}

function entryOf(entries: UserEntry[], id: string): UserEntry {
  const row = entries.find(value => value.id === id)
  assert(row && isPaperPlugin(row), 'unknown paper Plugin Entry: ' + id)
  return row
}

function implementation(source: string): string {
  return source.replace(/^(?:\/\/ LOCKED: false\r?\n)+/, '').trim()
}

export async function readPaperAdmission(row: UserEntry, root: string) {
  const check = row.installationCheck
  if (!check) return undefined
  const path = intakeChild(isFormalAdmission(row) ? formalInventoryRoot(root) : root, check.report)
  const bytes = (await readIntakeFile(path, false, 16 * 1024 * 1024))!
  assert(intakeHash(bytes) === check.reportSha256, 'paper Plugin admission report changed')
  const report = object(JSON.parse(bytes.toString('utf8')))
  assert(report.entryId === row.id && report.entryVersion === row.version && report.status === check.status, 'paper Plugin admission report identity mismatch')
  const stage = (['plugin-verification', 'independent-behavior', 'independent-integration'] as const).find(value => report.repairStage === value)
  const policy = report.independentPolicy === undefined ? undefined : object(report.independentPolicy)
  return {path, stage, checksSha256: policy?.sha256, subjectEntryId: policy?.subjectEntryId ?? row.id}
}

/** 生成模型只提交源码，登记和准入由宿主使用已有库存与检查器执行。 */
export async function repairPaperPlugin(entryId: string, root: string, maxRounds: number, approvedChecksSha256?: string): Promise<RepairRecord> {
  assert(/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(entryId), 'repair requires a generated Plugin Entry ID')
  assert(Number.isSafeInteger(maxRounds) && maxRounds >= 1 && maxRounds <= maxPaperRepairRounds, 'invalid paper repair round limit')
  const directory = join(root, 'repairs', entryId.split('/').at(-1)!)
  return withManagedProcessLock(join(directory, '.repair.lock'), async assertOwned => {
    const {entries} = await loadUserInventoryContents(root)
    const initial = entryOf(entries, entryId)
    const record: RepairRecord = {schemaVersion: 1, kind: 'paper2plugin-repair', initialEntryId: entryId, initialEntryVersion: initial.version,
      entryId, maxRounds, status: 'running', ready: false, reportPath: join(directory, randomUUID() + '.json'), rounds: []}
    const save = () => atomicWrite(record.reportPath, JSON.stringify(record, null, 2) + '\n', assertOwned)
    const finish = async (status: Exclude<Status, 'running'>, reason?: string) => {
      record.status = status
      record.ready = status === 'formal'
      if (reason) record.reason = reason
      await save()
      return record
    }

    try {
      if (isFormalAdmission(initial)) {
        if (approvedChecksSha256 && (await readPaperAdmission(initial, root))?.checksSha256 !== approvedChecksSha256) return finish('blocked', 'Formal Entry was not checked with the approved module')
        return finish('formal')
      }
      const checkRoot = join(root, 'checks', entryId.split('/').at(-1)!)
      const policy = await independentCheckPolicy(checkRoot, initial)
      if (!policy) return finish('blocked', 'No independent check is bound. Run sagemed-cli check --scope entry --id ' + entryId + ' --checks FILE first.')
      if (approvedChecksSha256 && policy.sha256 !== approvedChecksSha256) return finish('blocked', 'The bound independent check differs from the approved build input.')
      const checks = (await readIntakeFile(intakeChild(checkRoot, policy.file), false, 2 * 1024 * 1024))!
      assert(intakeHash(checks) === policy.sha256, 'paper Plugin independent check source changed')
      record.checksSha256 = policy.sha256
      await save()

      const subjectEntryId = policy.subjectEntryId ?? entryId
      const lineage = {entryId, entryVersion: initial.version, checksSha256: policy.sha256, subjectEntryId}
      const known = entries.filter(row => isPaperPlugin(row) && isFormalAdmission(row) && snapshotDigest(row.raw.paperRepair ?? null) === snapshotDigest(lineage))
      for (const row of known) {
        const previous = await readPaperAdmission(row, root)
        if (previous?.checksSha256 === policy.sha256 && previous.subjectEntryId === subjectEntryId) {
          record.entryId = row.id
          return finish('formal')
        }
      }

      let current = initial, evidence = await readPaperAdmission(initial, root)
      // Recheck older reports and interrupted admissions under their existing policy before diagnosing the implementation.
      if (evidence?.checksSha256 !== policy.sha256 || evidence.subjectEntryId !== subjectEntryId) {
        await checkUserEntryInstallations([entryId], root, undefined, {force: true})
        current = entryOf((await loadUserInventoryContents(root)).entries, entryId)
        evidence = await readPaperAdmission(current, root)
      }

      const original = generatedPluginArtifact(initial)
      const file = (name: string) => original.files.find(value => value.path === name)!.content
      const materials = parsePaperInput({materials: object(JSON.parse(file('paper.json'))).materials}).materials
      let plugin = implementation(file('index.mjs'))
      const tested = new Set([intakeHash(plugin)])
      const registry = initial.relations.length ? await loadCliCapabilityRegistry() : undefined
      for (const relation of initial.relations) {
        const target = registry?.implementations.find(value => value.id === relation.to)
        assert(target && snapshotDigest({source: target.source, componentId: target.componentId}) === snapshotDigest(relation.target), 'a related Entry changed since this paper Plugin was produced')
      }

      for (let round = 0; ; round++) {
        if (evidence?.checksSha256 !== policy.sha256 || evidence.subjectEntryId !== subjectEntryId) return finish('blocked', 'Admission evidence does not match the frozen independent check.')
        if (isFormalAdmission(current)) return finish('formal')
        const check = current.installationCheck!, stage = evidence.stage
        if (!stage || /independent checks must export|independent runtimeCheck must call real DSH host services|integrationCheck must complete a real Agent task/.test(check.reason)) {
          return finish('blocked', check.reason)
        }
        if (round === maxRounds) return finish('exhausted', check.reason)

        const attempt: Round = {inputEntryId: current.id, failureReport: evidence.path, stage}
        record.rounds.push(attempt)
        await save()
        const prompt = paperPluginPrompt(initial.entry.description, materials, initial.entry.harness,
          {plugin, tests: file('tests.mjs'), failure: check.reason})
        const settings = await loadSettings()
        const reply = await callHarnessModel(prompt, {...settings, maxTokens: Math.max(settings.maxTokens, 16384)})
        attempt.usage = reply.usage
        const proposal = object(JSON.parse(reply.content.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')), ['plugin', 'reason'])
        attempt.reason = installationDiagnostic(text(proposal.reason, 'paper repair reason', 2000))
        if (proposal.plugin === null) return finish('blocked', attempt.reason)
        plugin = implementation(text(proposal.plugin, 'repaired index.mjs', 300000))
        assert(plugin, 'repair returned an empty implementation')
        const hash = intakeHash(plugin)
        if (tested.has(hash)) return finish('no-progress', 'The repair returned source that was already checked.')
        tested.add(hash)

        const stableId = 'paper-plugin:repair:' + snapshotDigest({lineage, hash})
        const nextId = userEntryId('dsh-plugin', stableId)
        attempt.entryId = nextId
        await save()
        // Every round preserves the original metadata, tests and paper bytes. The existing inventory writer and verifier own trust changes.
        const entry = {entry: {...initial.raw, stable_id: stableId, paperRepair: lineage}, capabilities: initial.capabilities,
          relations: initial.relations, materials: initial.materials.map(value => value.source === 'index.mjs' ? {...value, content: '// LOCKED: false\n' + plugin + '\n'} : value)}
        const added = await addUserEntries(entry, {apply: true, root, origin: 'paper', ...(registry ? {registry} : {})})
        assert(added.entryIds.length === 1 && added.entryIds[0] === nextId, 'unexpected repaired Entry identity')
        record.entryId = nextId
        await save()
        const [checked] = await checkUserEntryInstallations([nextId], root, undefined, {checks, checksSubjectEntryId: subjectEntryId})
        assert(checked, 'repair did not produce an admission check')
        attempt.check = checked.check
        await save()
        current = entryOf((await loadUserInventoryContents(root)).entries, nextId)
        evidence = await readPaperAdmission(current, root)
      }
    } catch (error) {
      return finish('error', installationDiagnostic(error))
    }
  })
}
