// LOCKED: false
import { mergeAcceptedEntryIntake, readIntakeFile } from './entry-intake-state.js'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { replaceEntryIndexEntries, type CatalogUnitEntry, type EntryIndex } from './entry-index.js'
import { REPO_PATHS } from '../shared/paths.js'

export interface EntryQaRecord {
  stableId: string
  status: string
  observedAt: string
  verificationMode: string
  installation: string
  startup: string
  evidenceSha256: string
  eligible: boolean
}
export interface EntryQaPolicy {
  schemaVersion: 1
  records: Record<string, EntryQaRecord>
}

/** 数据：产品组件及固定来源；算法：绑定类型、组件、具体工具/命令与选择器，不按显示名跨组件复用QA。 */
export function entryQaIdentity(entry: CatalogUnitEntry): string {
  return createHash('sha256').update(JSON.stringify([
    entry.source.repository.toLowerCase().replace(/\.git\/?$/, '').replace(/\/$/, ''),
    entry.source.revision, entry.type, entry.componentId,
    entry.sourceName ?? entry.name, entry.selection ?? null,
  ])).digest('hex')
}

type QaStages = Pick<EntryQaRecord, 'status' | 'verificationMode' | 'installation' | 'startup'>

/** Shared by the policy reader, official repair writer and paper materializer. */
export function entryQaOutcome(qa: QaStages): 'verified' | 'requires-credentials' | 'unverified' {
  if (qa.status !== 'installed') return 'unverified'
  if (qa.verificationMode === 'startup'
      && ['passed', 'not-applicable'].includes(qa.installation)
      && ['passed', 'not-applicable'].includes(qa.startup)) return 'verified'
  if (['installation', 'startup'].includes(qa.verificationMode)
      && qa.installation === 'passed' && qa.startup === 'requires-credentials') return 'requires-credentials'
  return 'unverified'
}

export function entryQaRecord(identity: string, observation: QaStages & Pick<EntryQaRecord, 'observedAt' | 'evidenceSha256'>,
  stableId = 'entry:' + identity.slice(0, 24)): EntryQaRecord {
  const {status, observedAt, verificationMode, installation, startup, evidenceSha256} = observation
  return {stableId, status, observedAt, verificationMode, installation, startup, evidenceSha256,
    eligible: entryQaOutcome(observation) !== 'unverified'}
}

/** Validate the published trust and the declared installation contract together. */
export function validateFormalEntryQa(entries: readonly CatalogUnitEntry[], policy: EntryQaPolicy): number {
  const rejected: string[] = []
  let gated = 0
  for (const entry of entries) {
    if (entry.trust !== 'formal') continue
    const qa = policy.records[entryQaIdentity(entry)]
    if (!qa?.eligible || entryQaOutcome(qa) === 'unverified') {
      rejected.push(entry.id)
    } else if (qa.startup === 'requires-credentials') {
      if (!entry.install?.requiredEnvRefs?.length || entry.install.installability !== 'configure') {
        throw new Error('Formal Entry ' + entry.id + ' uses requires-credentials QA without required_env_refs and configure installability')
      }
      gated++
    }
  }
  if (rejected.length) throw new Error('Entry QA policy rejected ' + rejected.length + ' Formal entries (e.g. ' + rejected.slice(0, 3).join(', ') + ')')
  return gated
}

/** 数据：未知策略JSON；算法：验证完整身份摘要与观察类型，未验证不能自行声明可保留Formal。 */
export function parseEntryQaPolicy(raw: unknown): EntryQaPolicy {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Entry QA policy must be an object')
  const doc = raw as Record<string, unknown>
  if (doc.schemaVersion !== 1 || doc.records === null || typeof doc.records !== 'object' || Array.isArray(doc.records)) throw new Error('Entry QA policy schema is invalid')
  const records: Record<string, EntryQaRecord> = {}
  for (const [identity, value] of Object.entries(doc.records)) {
    if (!/^[a-f0-9]{64}$/.test(identity) || value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Entry QA record identity is invalid')
    const row = value as EntryQaRecord
    for (const key of ['stableId', 'status', 'observedAt', 'verificationMode', 'installation', 'startup', 'evidenceSha256'] as const) {
      if (typeof row[key] !== 'string' || /[\0\r\n]/.test(row[key])) throw new Error('Entry QA record contains an invalid field')
    }
    if (!row.stableId.startsWith('entry:') || !/^[a-f0-9]{64}$/.test(row.evidenceSha256) || !Number.isFinite(Date.parse(row.observedAt))) throw new Error('Entry QA evidence is invalid')
    if (typeof row.eligible !== 'boolean' || (row.eligible && entryQaOutcome(row) === 'unverified')) {
      throw new Error('Entry QA policy cannot authorize unverified installation or startup')
    }
    records[identity] = { ...row }
  }
  return { schemaVersion: 1, records }
}

/** 数据：产品根目录；算法：仅读取固定的普通策略文件（兼容独立包 .gz 压缩副本）；缺失或损坏时阻止发布，不回退到历史Formal。 */
export async function loadEntryQaPolicy(root: string): Promise<EntryQaPolicy> {
  const path = resolve(root, REPO_PATHS.qaPolicy)
  const bytes = await readIntakeFile(path, false, 32 * 1024 * 1024)
  if (bytes === undefined) throw new Error('Entry QA policy file is missing')
  return parseEntryQaPolicy(JSON.parse(bytes.toString('utf8')))
}

/** 数据：已审核产品目录与最新QA；算法：只撤销无当前通过证据的Formal，不自动晋级Candidate，不删来源/组件。 */
export function applyEntryQaPolicy(index: EntryIndex, policy: EntryQaPolicy): EntryIndex {
  const entries = index.entries.map(entry => {
    const qa = policy.records[entryQaIdentity(entry)]
    if (entry.trust !== 'formal' || qa?.eligible === true) return entry
    return { ...entry, trust: 'candidate' as const,
      ...(entry.install === undefined ? {} : { install: { ...entry.install,
        requiresAllowUnreviewed: true, verification: 'listed' as const,
        installability: qa?.status === 'configure' ? 'configure' as const : 'inspect' as const,
      } }),
    }
  })
  return replaceEntryIndexEntries(index, entries, {
    sourceDigest: index.provenance.catalogSourceDigest,
    installTargets: index.counts.installTargets,
    installTargetsByType: index.counts.installTargetsByType,
  })
}

/** 数据：准备发布的索引与产品根目录；算法：所有维护写入入口共用同一个最新QA门禁。 */
export async function enforceEntryQaPolicy(index: EntryIndex, root: string): Promise<EntryIndex> {
  return applyEntryQaPolicy(await mergeAcceptedEntryIntake(index, root), await loadEntryQaPolicy(root))
}
