// LOCKED: false
import {loadCliCapabilityRegistry as loadCapabilityRegistry} from '../catalog/cli-inventory.js'
import {applyRegistryEdits} from '../entry/entry-edit-policy.js'
import { companionPlan, loadDependencyBundle } from '../dependencies/dependency-inference.js'
import { loadRelationEvidenceStore, withCompanionEvidence } from './relation-evidence.js'
import {requireDirectoryReference} from '../directory/directory-reference.js'

/** 数据：原关系查询及本地排除策略；算法：保留原始关系依据，过滤可供继续选择的候选。 */
export async function companionCommand(args: string[]): Promise<void> {
  const json = args.includes('--json'), ids = args.filter(x => x !== '--json')
  if (ids.length !== 1 || ids[0]!.startsWith('--')) throw new Error('companions requires one Entry or capability ID and optional --json')
  const registry = await loadCapabilityRegistry();requireDirectoryReference(registry,ids[0]!)
  const bundle = await loadDependencyBundle(registry)
  const store = await loadRelationEvidenceStore(registry, bundle)
  const result = withCompanionEvidence(registry, bundle, store, companionPlan(registry, bundle, ids[0]!))
  const excluded = new Set(applyRegistryEdits(registry).searchExcludedEntryIds ?? [])
  if (excluded.has(result.entry.id)) throw Error('Entry excluded from search: ' + result.entry.id)
  result.retrievalCandidates = result.retrievalCandidates.filter(candidate => !excluded.has(candidate.id))
  result.companions = result.companions.filter(candidate => !excluded.has(candidate.id))
  result.providerGroups = result.providerGroups.map(group => ({...group, tools: group.tools.filter(id => !excluded.has(id))})).filter(group => group.tools.length)
  if (json) { process.stdout.write(JSON.stringify(result, null, 2) + '\n'); return }
  process.stdout.write(`${result.entry.name}\nanalysis: ${result.analysisStatus}; executable=false\n`)
  if (result.role) process.stdout.write(`role: ${result.role}\n`)
  if (result.usageInstructions) process.stdout.write(`${result.usageInstructions}\n`)
  if (result.publication) process.stdout.write(`relations retained individually; quarantined claims=${result.quarantinedClaimCount}\n`)
  for (const d of result.proposedDependencies) {
    if(d.supportRole)process.stdout.write(`scope: ${d.supportRole}; invocation unverified; requiredness not established\n`)
    process.stdout.write(`${d.relation} [LLM proposal; ${d.basis}; ${d.necessity}]: ${d.targetId ?? d.toolHint}\n  when: ${d.condition}\n  why: ${d.reason}\n`)
    process.stdout.write(`  evidence: ${d.id}\n  verify: ${d.evidenceCommand}\n`)
    for (const e of d.evidence) process.stdout.write(`  source: ${e.source}\n  quote: ${e.quote}\n`)
    for (const q of d.searchQueries) process.stdout.write(`  search: dsh-med capabilities ${JSON.stringify(q)} --json\n`)
  }
  for (const d of result.declaredRelations) process.stdout.write(`${d.type} [source declaration]: ${d.to}\n`)
  for (const candidate of result.retrievalCandidates) process.stdout.write(`retrieval candidate: ${candidate.id}\n`)
  for (const source of result.sourceReferences) process.stdout.write(`source: ${source}\n`)
  process.stdout.write(`missing checks: ${result.missingChecks.join(', ')}\n${result.notice}\n`)
}
