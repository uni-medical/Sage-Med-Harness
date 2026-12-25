// LOCKED: false
import {loadCliCapabilityRegistry as loadCapabilityRegistry} from '../catalog/cli-inventory.js'
import { searchCapabilities, inspectRelations, composeCapabilities } from './capability-registry.js'
import { companionPlan, loadDependencyBundle } from './dependency-inference.js'
import { compositionEvidence, loadRelationEvidenceStore, relationEvidence, withCompanionEvidence } from './relation-evidence.js'
import { loadInterfaceContractStore, interfaceContractEvidence } from './interface-contracts.js'
import {loadCompositionCandidates,findCompositionCandidates,composeCandidateChain} from './composition-candidates.js'
import {findCompositionPaths} from './composition-paths.js'
import {composeDependencyContext} from './dependency-composition.js'
import {requireDirectoryReference} from './directory-reference.js'
import {openComponentRelationReader} from './component-relations-reader.js'
import {loadGeneratedComponentsGraph, withGeneratedComponents} from './generated-components-graph.js'
import {loadRuntimeControlsGraph, withRuntimeControls} from './runtime-controls-graph.js'

export async function capabilityCommand(command: 'capabilities'|'relations'|'compose', args: string[]): Promise<void> {
  const positional: string[] = [],candidateIds:string[]=[]; let json=false,limit=20,type:string|undefined,from:string|undefined,to:string|undefined,maxHops=4,pathLimit=5,dependencyRoot:string|undefined,maxDepth=1,maxEntries=12,maxEdges=64
  const routeFlags=new Set<string>()
  const dependencyFlags=new Set<string>()
  for(let index=0;index<args.length;index++){
    const value=args[index]!
    if(value==='--json'){json=true;continue}
    if(['--dependencies','--max-depth','--max-entries','--max-edges'].includes(value)){
      if(command!=='compose'||dependencyFlags.has(value))throw Error(`invalid or duplicate ${value}`)
      dependencyFlags.add(value);const next=args[++index];if(!next||next.startsWith('--'))throw Error(`${value} requires a value`)
      if(value==='--dependencies')dependencyRoot=next;else if(value==='--max-depth')maxDepth=Number(next);else if(value==='--max-entries')maxEntries=Number(next);else maxEdges=Number(next)
      continue
    }
    if(['--from','--to','--max-hops','--max-paths'].includes(value)){
      if(command!=='compose')throw Error(`${command} does not accept ${value}`)
      if(routeFlags.has(value))throw Error(`duplicate ${value}`);routeFlags.add(value)
      const next=args[++index];if(!next||next.startsWith('--'))throw Error(`${value} requires a value`)
      if(value==='--from'){if(from!==undefined)throw Error('duplicate --from');from=next}else if(value==='--to'){if(to!==undefined)throw Error('duplicate --to');to=next}else if(value==='--max-hops')maxHops=Number(next);else pathLimit=Number(next)
      continue
    }
    if(value==='--candidate'){
      if(command!=='compose')throw Error(`${command} does not accept --candidate`)
      const next=args[++index];if(!next||next.startsWith('--'))throw Error('--candidate requires an ID');candidateIds.push(next);continue
    }
    if(value==='--limit'||value==='--type'){
      const next=args[++index];if(next===undefined||next.startsWith('--'))throw new Error(`${value} requires a value`)
      if(command!=='capabilities')throw new Error(`${command} does not accept ${value}`)
      if(value==='--limit'){limit=Number(next);if(!Number.isInteger(limit)||limit<1||limit>100)throw new Error('--limit must be 1–100')}
      else {if(!['skill','mcp','cli','dsh-plugin'].includes(next))throw new Error('invalid capability type');type=next}
    }else if(value.startsWith('--'))throw new Error(`unknown ${command} option: ${value}`)
    else positional.push(value)
  }
  if(command==='capabilities'&&positional.length!==1)throw new Error('capabilities requires one quoted query')
  if(command==='relations'&&positional.length!==1)throw new Error('relations requires one Entry or capability ID')
  const baseRegistry=await loadCapabilityRegistry()
  const generatedGraph=command==='relations'?await loadGeneratedComponentsGraph():undefined
  const withGenerated=generatedGraph?withGeneratedComponents(baseRegistry,generatedGraph):baseRegistry
  const runtimeControlsGraph=command==='relations'?await loadRuntimeControlsGraph():undefined
  const registry=runtimeControlsGraph?withRuntimeControls(withGenerated,runtimeControlsGraph):withGenerated
  if(dependencyFlags.size&&!dependencyRoot)throw Error('dependency limits require --dependencies')
  if(dependencyRoot){
    if(positional.length||candidateIds.length||routeFlags.size)throw Error('compose --dependencies cannot be mixed with capability, path or candidate arguments')
    const bundle=await loadDependencyBundle(registry),evidence=await loadRelationEvidenceStore(registry,bundle)
    const result={...composeDependencyContext(registry,bundle,dependencyRoot,{maxDepth,maxEntries,maxEdges}),evidenceArchive:{status:evidence?'available-current':'not-present',claimVerification:'use-individual-evidence-commands'}}
    if(json)process.stdout.write(JSON.stringify(result,null,2)+'\n')
    else{process.stdout.write(`Dependency composition context: ${result.nodes.length} Entries; ${result.edges.length} claims; truncated=${result.truncated}; executable=false\n`);for(const node of result.nodes)process.stdout.write(`  ${node.entry.id}: ${node.role??node.entry.name}\n`);for(const edge of result.edges)process.stdout.write(`  ${edge.relation} [${edge.origin}; ${edge.basis}]: ${edge.from} -> ${edge.to}\n  when: ${edge.condition??'task-specific applicability must be checked'}\n  verify: ${edge.evidenceCommand}\n`);process.stdout.write(`Remaining prerequisites: ${result.requirements.length}; execution order and parameter mappings are not inferred.\n`)}
    return
  }
  if(command!=='capabilities'&&!candidateIds.length)for(const id of [...positional,...(from?[from]:[]),...(to?[to]:[])])requireDirectoryReference(registry,id)
  if(from!==undefined||to!==undefined){
    if(!from||!to||positional.length||candidateIds.length)throw Error('compose paths require both --from and --to, without positional arguments or --candidate')
    const result=findCompositionPaths(from,to,await loadCompositionCandidates(registry),registry,{maxHops,limit:pathLimit})
    if(json)process.stdout.write(JSON.stringify(result,null,2)+'\n')
    else{process.stdout.write(`Composition paths: ${result.routes.length}; ${result.status}; truncated=${result.truncated}; executable=false\n`);for(const r of result.routes)process.stdout.write(`  ${r.draft.steps.map(s=>s.entryId).join(' -> ')}\n  candidates: ${r.edges.map(e=>e.candidateId).join(', ')}\n  ${r.draft.status}\n`)}
    return
  }
  if(routeFlags.size)throw Error('--max-hops and --max-paths require --from and --to')
  if(candidateIds.length){
    if(positional.length)throw Error('compose --candidate cannot be mixed with capability or Entry arguments')
    const result=composeCandidateChain(candidateIds,await loadCompositionCandidates(registry),registry)
    if(json)process.stdout.write(JSON.stringify(result,null,2)+'\n')
    else{process.stdout.write(`Source composition draft; executable=false; runtimeVerified=false\n`);for(const s of result.steps){process.stdout.write(`${s.id}: ${s.entryId}\n`);for(const a of s.arguments)process.stdout.write(`  ${a.path}: ${a.assignment.kind}\n`)}for(const c of result.connections)process.stdout.write(`evidence: ${c.verifyCommand}\n`);for(const g of result.gaps)process.stdout.write(`gap: ${g}\n`)}
    return
  }
  if(command==='capabilities'){
    const results=searchCapabilities(registry,positional[0]!,limit,type)
    if(json)process.stdout.write(JSON.stringify({query:positional[0],results},null,2)+'\n')
    else for(const c of results)process.stdout.write(`${c.name}: ${c.task}${c.planned?' [planned]':''}\n  capability: ${c.id}\n  entry: ${c.implementationId}\n  inputs: ${c.inputs.map(x=>x.type+(x.format?` (${x.format})`:'')).join(', ')||'unspecified'}\n  outputs: ${c.outputs.map(x=>x.type+(x.format?` (${x.format})`:'')).join(', ')||'unspecified'}\n`)
    return
  }
  if(command==='relations'){
    const base=inspectRelations(registry,positional[0]!)
    const bundle=await loadDependencyBundle(registry),store=await loadRelationEvidenceStore(registry,bundle)
    const guidance=withCompanionEvidence(registry,bundle,store,companionPlan(registry,bundle,positional[0]!))
    const interfaces=await loadInterfaceContractStore(registry)
    const compositions=await loadCompositionCandidates(registry)
    const componentReader=await openComponentRelationReader(registry)
    const result={...base,relations:base.relations.map(r=>({...r,evidenceTrace:relationEvidence(registry,store,r)})),dependencyGuidance:guidance,interface:interfaceContractEvidence(interfaces,base.implementation!.id),compositionCandidates:findCompositionCandidates(compositions,registry,base.implementation!.id),componentRelations:componentReader.relations(base.implementation!.id)}
    await componentReader.checkSnapshot()
    if(json)process.stdout.write(JSON.stringify(result,null,2)+'\n')
    else {
      process.stdout.write(`${result.implementation!.name}\n`)
      for(const r of result.relations){process.stdout.write(`${r.type}: ${r.from} -> ${r.to}\n  source: ${r.evidence.source}\n  evidence: ${r.evidenceTrace.id}\n  verify: ${r.evidenceTrace.verifyCommand}\n${r.condition?`  condition: ${r.condition}\n`:''}`);for(const c of r.evidenceTrace.sourceCitations)process.stdout.write(`  quote: ${c.quote}\n`)}
      process.stdout.write(`Unresolved tool declarations: ${result.unresolved.length}; relations describe source declarations, not observed executions.\n`)
      process.stdout.write(`Companion analysis: ${guidance.analysisStatus}; ${guidance.proposedDependencies.length} LLM proposals. Inspect: dsh-med companions '${result.implementation!.id}' --json\n`)
      for(const c of result.compositionCandidates)process.stdout.write(`composition candidate (${c.relationKind}; ${c.applicability.status}): ${c.from} -> ${c.to}\n  ${c.reason}\n  verify: ${c.verifyCommand}\n  executable=false; runtimeVerified=false\n`)
      for(const r of result.componentRelations)process.stdout.write(`component relation (${r.type}${r.kind?'; '+r.kind:''}; ${r.evidenceStatus}): ${r.from} -> ${r.to}\n  source relation: ${r.sourceRelationId}\n  executable=false; runtimeVerified=false\n`)
    }
    return
  }
  const interfaces=await loadInterfaceContractStore(registry)
  const base=composeCapabilities(registry,positional,interfaces)
  const bundle=await loadDependencyBundle(registry)
  const store=await loadRelationEvidenceStore(registry,bundle),traces=compositionEvidence(registry,store,base)
  const implementations=[...new Map(base.steps.map(x=>[x.implementation!.id,x.implementation!])).values()]
  const compositions=await loadCompositionCandidates(registry)
  const result={...base,connections:base.connections.map((c,i)=>({...c,evidenceTrace:traces[i],modelCandidates:findCompositionCandidates(compositions,registry,base.steps[i]!.implementation!.id,base.steps[i+1]!.implementation!.id)})),interfaceContracts:implementations.map(x=>interfaceContractEvidence(interfaces,x.id)),companionGuidance:implementations.map(x=>withCompanionEvidence(registry,bundle,store,companionPlan(registry,bundle,x.id)))}
  if(json)process.stdout.write(JSON.stringify(result,null,2)+'\n')
  else {
    process.stdout.write(`Composition ${result.status}; executable=${result.executable}\n`)
    result.steps.forEach((step,index)=>process.stdout.write(`${index+1}. ${step.implementation!.name}: ${step.capability.task}\n  ${step.capability.id}\n`))
    for(const c of result.connections){process.stdout.write(`connection: ${c.contractStatus}; exact semantic candidates=${c.semanticMatches.length}; field check=${c.interfaceCheck.status}\n  verify: ${c.evidenceTrace!.verifyCommand}\n  missing: ${c.missingChecks.join(', ')}\n`);for(const m of c.binding?.mappings??[])process.stdout.write(`  mapping: output.${m.outputPath} -> argument.${m.inputArgument}\n`);for(const source of c.evidenceTrace!.bindingEvidence?.sourceCitations??[])process.stdout.write(`  source: ${source.sourceUrl}\n  quote: ${source.quote}\n`)}
    for(const input of result.externalInputs)process.stdout.write(`external input: ${input.argument} for ${input.step}\n`)
    for(const c of result.connections)for(const m of c.modelCandidates)process.stdout.write(`source-reviewed model candidate (${m.relationKind}; ${m.applicability.status}): ${m.id}\n  ${m.reason}\n  conditions: ${m.preconditions.join('; ')}\n  verify: ${m.verifyCommand}\n`)
    for(const issue of result.issues)process.stdout.write(`issue: ${issue}\n`)
  }
}
