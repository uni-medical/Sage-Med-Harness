// LOCKED: false
import {loadCliCapabilityRegistry as loadCapabilityRegistry} from '../catalog/cli-inventory.js'
import { composeCapabilities, } from './capability-registry.js'
import { loadDependencyBundle } from '../dependencies/dependency-inference.js'
import { compositionEvidence, loadRelationEvidenceStore, verifyRelationEvidence } from './relation-evidence.js'
import {loadCompositionCandidates,compositionCandidateView} from './composition-candidates.js'

export async function relationEvidenceCommand(args: string[]): Promise<void> {
  const json = args.includes('--json'), ids = args.filter(x => x !== '--json')
  if (ids.length < 1 || ids.length > 2 || ids.some(x => x.startsWith('--'))) throw new Error('evidence requires one relation/dependency/binding ID, or two capability/Entry IDs, and optional --json')
  const registry = await loadCapabilityRegistry()
  if(ids.length===1&&ids[0]!.startsWith('composition:')){
    const candidates=await loadCompositionCandidates(registry),candidate=candidates?.candidates.find(c=>c.id===ids[0])
    if(!candidate||!candidates)throw Error('unknown composition candidate')
    const view=compositionCandidateView(candidate,candidates,registry)
    const qualityRefs=new Set([...(view.qualityReview?[view.qualityReview]:[]),...view.qualityHoldReviews].flatMap(q=>q.origin.kind==='llm-source-review'?[q.origin.inputRef,q.origin.resultRef]:[]))
    const result={...view,integrityStatus:'passed',verificationScope:'offline-source-and-model-artifact-integrity',modelArchives:candidates.artifacts.filter(a=>[candidate.actorInputRef,candidate.actorResultRef,candidate.reviewerInputRef,candidate.reviewerResultRef].includes(a.digest)),qualityModelArchives:candidates.artifacts.filter(a=>qualityRefs.has(a.digest))}
    if(json)process.stdout.write(JSON.stringify(result,null,2)+'\n')
    else{process.stdout.write(`${view.id}: ${view.relationKind}; applicability=${view.applicability.status}; source/model archives passed; executable=false; runtimeVerified=false\n${view.reason}\n`);for(const c of view.sourceCitations)process.stdout.write(`source: ${c.source}; line ${c.startLine}\nquote: ${c.quote}\n`)}
    return
  }
  const bundle = await loadDependencyBundle(registry), store = await loadRelationEvidenceStore(registry, bundle)
  const result = ids.length === 1 ? await verifyRelationEvidence(registry, bundle, store, ids[0]!) : await (async () => {
    const composition = composeCapabilities(registry, ids), trace = compositionEvidence(registry, store, composition)[0]!
    return { ...trace, claimEvidence: await Promise.all(trace.claimEvidence.map(p => verifyRelationEvidence(registry, bundle, store, p.id))),
      bindingEvidence: trace.bindingEvidence ? await verifyRelationEvidence(registry, bundle, store, trace.bindingEvidence.id) : null }
  })()
  const proofs = 'integrityStatus' in result ? [result] : [...result.claimEvidence, ...(result.bindingEvidence ? [result.bindingEvidence] : [])]
  if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  else {
    for (const proof of proofs) {
      process.stdout.write(`${proof.id}: ${proof.integrityStatus}; ${proof.kind}\n  ${proof.generation.method}\n  reason: ${proof.generation.rationale}\n`)
      for (const c of proof.sourceCitations) process.stdout.write(`  source: ${c.sourceUrl}\n  snapshot: ${c.snapshotId}; lines ${c.snapshotLocation?.startLine ?? '?'}-${c.snapshotLocation?.endLine ?? '?'} (captured text)\n  quote: ${c.quote}\n`)
      for (const check of proof.checks) process.stdout.write(`  check: ${check.name}=${check.status}\n`)
    }
    process.stdout.write('Verification covers local artifact integrity; source entailment and functional pair execution remain unverified.\n')
  }
  if (proofs.some(p => p.integrityStatus !== 'passed')) process.exitCode = 2
}
