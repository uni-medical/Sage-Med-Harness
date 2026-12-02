import { readFile, mkdir, writeFile, stat } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { loadCliNativeRegistry as loadCapabilityRegistry } from '../catalog/cli-inventory.js'
import { parseWorkflowTrajectory } from './workflow-trajectory.js'
import { evolveRelations, evolutionAgentPlans, evolutionDiscoveryQueue, parseEvolutionLedger } from '../relations/relation-evolution.js'
import { stableJson } from '../shared/stable-json.js'

async function boundedJson(path:string){if((await stat(path)).size>20*1024*1024)throw Error('trajectory/ledger file exceeds 20 MiB');return JSON.parse(await readFile(path,'utf8')) as unknown}
/** Local batch compiler: no model, network, installation or active catalog mutation. */
export async function trajectoryCommand(args:string[]):Promise<void>{
  if(args.shift()!=='analyze')throw Error('usage: dsh-med trajectory analyze --trace <trace-or-workflow.json> [--trace file ...] [--prior ledger.json] --out <new-directory> [--model name] [--json]')
  const paths:string[]=[],options=new Map<string,string>();let json=false
  while(args.length){const key=args.shift()!;if(key==='--json'){json=true;continue}if(!['--trace','--prior','--out','--model'].includes(key)||!args[0]||args[0].startsWith('--'))throw Error(`invalid trajectory option: ${key}`);const value=args.shift()!;if(key==='--trace')paths.push(value);else{if(options.has(key))throw Error(`duplicate trajectory option: ${key}`);options.set(key,value)}}
  if(!paths.length||paths.length>20||!options.has('--out'))throw Error('trajectory analyze requires 1-20 --trace files and --out new-directory')
  const registry=await loadCapabilityRegistry(),traces=[]
  for(const path of paths){const raw=await boundedJson(resolve(path));const input=raw&&typeof raw==='object'&&'kind'in raw&&raw.kind==='dsh-profile-workflow'?(raw as {trajectory?:unknown}).trajectory:raw;if(!input)throw Error('workflow has only stage logs; no normalized call-level trajectory is available');traces.push(parseWorkflowTrajectory(input))}
  const prior=options.has('--prior')?parseEvolutionLedger(await boundedJson(resolve(options.get('--prior')!))):undefined
  const ledger=evolveRelations(traces,registry,prior),queue=evolutionDiscoveryQueue(ledger,registry),plans=evolutionAgentPlans(ledger,registry,options.get('--model')??'gpt-5.6-luna')
  const report={status:'staging',ledgerDigest:ledger.ledgerDigest,inputTraces:traces.length,archivedTraces:ledger.traces.length,relations:ledger.relations.length,newChanges:ledger.changes.length-(prior?.changes.length??0),readyJobs:queue.filter(j=>j.status==='ready').length,waitingJobs:queue.filter(j=>j.status==='waiting').length,agentPlans:plans.length,gaps:ledger.traces.some(t=>t.trace.calls.length)?[]:['no-call-level-observations'],captureCounts:Object.fromEntries(['instrumented','reported','replay','synthetic'].map(c=>[c,ledger.traces.filter(t=>t.trace.capture===c).length])),modelCalls:0,newReviewedBindings:0,runtimeVerified:false,externalPublication:false}
  const out=resolve(options.get('--out')!);await mkdir(out,{recursive:false})
  const write=(name:string,value:unknown)=>writeFile(join(out,name),stableJson(value),{flag:'wx'})
  await write('ledger.json',ledger);await write('queue.json',queue)
  for(const [index,plan]of plans.entries())await write(`agent-plan-${String(index+1).padStart(3,'0')}.json`,plan)
  await write('report.json',report)
  process.stdout.write(json?stableJson(report):`trajectory: ${ledger.traces.length} archived traces; ${ledger.relations.length} candidate relations; ${report.newChanges} changes; ${report.readyJobs} source-review jobs\nwritten: ${out}\n`)
}
