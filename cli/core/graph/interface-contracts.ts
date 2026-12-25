// LOCKED: false
import {nativeRegistry} from '../catalog/user-inventory.js'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { readDataText } from '../shared/data-file.js'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CapabilityRegistry, CompositionBinding } from './capability-registry.js'
import { stableJson } from '../shared/stable-json.js'
import { repoPath } from '../shared/paths.js'

export {snapshotDigest as interfaceDigest} from '../shared/snapshot-digest.js'
import {snapshotDigest as interfaceDigest} from '../shared/snapshot-digest.js'
export const interfaceTextDigest = (value: string): string => createHash('sha256').update(value).digest('hex')
export interface InterfaceEvidence { snapshotId: string; quote: string }
export interface InterfaceSnapshot {
  id: string; source: string; repository: string; revision: string; sha256: string; content: string
}
export interface InterfaceField {
  path: string; type: 'string'|'integer'|'number'|'boolean'|'object'|'array'|'unknown'
  itemType: InterfaceField['type'] | null; nullable: boolean | null; required: boolean | null
  default?: unknown; enum?: Array<string|number|boolean|null>
  constraints?: Partial<Record<'minimum'|'maximum'|'exclusiveMinimum'|'exclusiveMaximum'|'multipleOf'|'minLength'|'maxLength'|'minItems'|'maxItems',number>> & {pattern?: string}
  unresolvedConstraints?: string[]
  evidence: InterfaceEvidence[]
}
export interface InterfaceContract {
  entryId: string; source: { repository: string; revision: string }
  channel: 'mcp-arguments'|'cli-argv'|'skill-instructions'|'plugin-resources'
  extraction: 'python-ast'|'typescript-ast'|'missing'|'ambiguous'
  inputCoverage: 'complete'|'partial'|'missing'
  parameterCoverage?: 'complete'|'partial'
  outputEnvelope?: {kind:'mcp-text-json'|'json-string'; path:string; evidence:InterfaceEvidence[]}
  inputs: InterfaceField[]
  outputs: Array<{ id: string; kind: 'non-error'|'error'|'unknown'; fields: InterfaceField[]; evidence: InterfaceEvidence[] }>
  gaps: string[]; contractDigest: string
}
export interface InterfaceContractStore {
  schemaVersion: 1; artifact: 'dsh-med-interface-contracts'; registryDigest: string
  snapshots: InterfaceSnapshot[]; interfaces: InterfaceContract[]
}
// Nested JSON arguments keep their true path. Reject unsafe keys at every depth.
const pointer = /^(?:\/(?!(?:__proto__|prototype|constructor)(?:\/|$))(?:[^~/]|~[01])+){1,16}$/
const types = new Set(['string','integer','number','boolean','object','array','unknown'])
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)

/** Captured source integrity only. No upstream code is imported or executed. */
export function parseInterfaceContractStore(raw: unknown, registry: CapabilityRegistry): InterfaceContractStore {
  if (!object(raw) || raw.schemaVersion !== 1 || raw.artifact !== 'dsh-med-interface-contracts' || raw.registryDigest !== interfaceDigest(registry) || !Array.isArray(raw.snapshots) || !Array.isArray(raw.interfaces)) throw new Error('invalid or stale interface contract store')
  const s = raw as unknown as InterfaceContractStore
  const snapshots = new Map<string, InterfaceSnapshot>()
  for (const snap of s.snapshots) {
    if (!object(snap) || typeof snap.content !== 'string' || typeof snap.source !== 'string' || !/^https:\/\/github.com\/[\w.-]+\/[\w.-]+\/?$/.test(snap.repository) || !/^[a-f0-9]{40}$/.test(snap.revision) || !snap.source.toLowerCase().startsWith(`${snap.repository.replace(/\/$/,'')}/blob/${snap.revision}/`.toLowerCase()) || snap.sha256 !== interfaceTextDigest(snap.content) || snap.id !== `iface-src:${interfaceDigest([snap.source,snap.sha256]).slice(0,40)}` || snapshots.has(snap.id)) throw new Error('invalid or tampered interface source')
    snapshots.set(snap.id, snap)
  }
  const seen = new Set<string>()
  for (const c of s.interfaces) {
    const entry = registry.implementations.find(i => i.id === c?.entryId)
    const channel = {mcp:'mcp-arguments',cli:'cli-argv',skill:'skill-instructions','dsh-plugin':'plugin-resources'} as const
    if (!entry || seen.has(c.entryId) || !object(c.source) || c.source.repository.toLowerCase() !== entry.source.repository.toLowerCase() || c.source.revision !== entry.source.revision || c.channel !== channel[entry.type] || !['python-ast','typescript-ast','missing','ambiguous'].includes(c.extraction) || !['complete','partial','missing'].includes(c.inputCoverage) || !Array.isArray(c.inputs) || !Array.isArray(c.outputs) || !Array.isArray(c.gaps) || !c.gaps.every(g=>typeof g==='string'&&g.length)) throw new Error('invalid interface identity or coverage')
    seen.add(c.entryId)
    if(c.parameterCoverage!==undefined&&!['complete','partial'].includes(c.parameterCoverage))throw Error('invalid parameter coverage')
    const checkEvidence = (e: InterfaceEvidence[]): void => {
      if (!Array.isArray(e) || !e.length) throw new Error('missing interface field evidence')
      for (const item of e) {
        const snapshot = snapshots.get(item?.snapshotId)
        if (!snapshot || typeof item.quote !== 'string' || !item.quote.length || !snapshot.content.includes(item.quote) || snapshot.repository.toLowerCase() !== c.source.repository.toLowerCase() || snapshot.revision !== c.source.revision) throw new Error('invalid interface quotation or source identity')
      }
    }
    const checkFields = (fields: InterfaceField[]): void => {
      if (!Array.isArray(fields)) throw new Error('invalid interface fields')
      const paths = new Set<string>()
      for (const f of fields) {
        if (!object(f) || typeof f.path !== 'string' || !pointer.test(f.path) || paths.has(f.path) || !types.has(f.type) || !(f.itemType === null || types.has(f.itemType)) || !(f.nullable === null || typeof f.nullable === 'boolean') || !(f.required === null || typeof f.required === 'boolean') || (f.type !== 'array' && f.itemType !== null) || (f.enum !== undefined && (!Array.isArray(f.enum) || !f.enum.every(v=>v===null||['string','number','boolean'].includes(typeof v))))) throw new Error('invalid or duplicate interface field')
        paths.add(f.path); checkEvidence(f.evidence)
        if(f.unresolvedConstraints!==undefined&&(!Array.isArray(f.unresolvedConstraints)||!f.unresolvedConstraints.every(x=>typeof x==='string'&&x.length)))throw Error('invalid unresolved constraints')
        if(f.constraints!==undefined){
          if(!object(f.constraints))throw Error('invalid field constraints')
          for(const [key,value] of Object.entries(f.constraints)){
            if(key==='pattern'){if(typeof value!=='string')throw Error('invalid pattern constraint');continue}
            if(!['minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf','minLength','maxLength','minItems','maxItems'].includes(key)||typeof value!=='number'||!Number.isFinite(value)||(['minLength','maxLength','minItems','maxItems'].includes(key)&&(!Number.isInteger(value)||value<0))||(key==='multipleOf'&&value<=0))throw Error('invalid numeric constraint')
          }
        }
      }
    }
    checkFields(c.inputs)
    if(c.outputEnvelope){
      if(!['mcp-text-json','json-string'].includes(c.outputEnvelope.kind)||c.outputEnvelope.path!==(c.outputEnvelope.kind==='mcp-text-json'?'/content/0/text':''))throw Error('invalid output envelope')
      checkEvidence(c.outputEnvelope.evidence)
    }
    const variants = new Set<string>()
    for (const v of c.outputs) {
      if (!object(v) || typeof v.id !== 'string' || !v.id || variants.has(v.id) || !['non-error','error','unknown'].includes(v.kind)) throw new Error('invalid interface output branch')
      variants.add(v.id); checkFields(v.fields); checkEvidence(v.evidence)
    }
    if (['missing','ambiguous'].includes(c.extraction) && (c.inputs.length || c.outputs.length || c.inputCoverage!=='missing')) throw new Error('unresolved extraction cannot publish fields')
    const {contractDigest: _digest,...body} = c
    if (interfaceDigest(body) !== c.contractDigest) throw new Error('interface contract digest mismatch')
  }
  return s
}

export const defaultInterfaceContractPath = (): string => repoPath('graphInterfaces')
export async function loadInterfaceContractStore(registry: CapabilityRegistry, path = defaultInterfaceContractPath()): Promise<InterfaceContractStore | undefined> {
  let content: string
  try { content = await readDataText(path) } catch (error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') return undefined; throw error }
  const published=parseInterfaceContractStore(JSON.parse(content),nativeRegistry(registry))
  const ids=new Set(registry.implementations.filter(i=>i.type==='cli' && i.userEntry?.stableId.startsWith('paper-python:')).map(i=>i.id))
  if (!ids.size) return published
  const {loadUserInventoryContents,userInventoryPath}=await import('../catalog/user-inventory.js')
  // Never read an arbitrary filesystem location from a registry document.
  if (registry.userInventory?.path!==userInventoryPath()) return published
  const rows=(await loadUserInventoryContents()).entries.filter(row=>ids.has(row.id))
  if (ids.size!==rows.length) throw Error('Python interface inventory changed')
  const {pythonInterfaceStore}=await import('./python-interfaces.js')
  return pythonInterfaceStore(registry,rows,published)
}
export function interfaceContractEvidence(store: InterfaceContractStore | undefined, entryId: string) {
  const contract = store?.interfaces.find(c=>c.entryId===entryId)
  const refs = new Set([...(contract?.inputs.flatMap(f=>f.evidence)??[]),...(contract?.outputs.flatMap(v=>v.evidence)??[])].map(e=>e.snapshotId))
  return {contract:contract??null,sourceSnapshots:store?.snapshots.filter(s=>refs.has(s.id))??[],verificationScope:'offline-captured-source-only',runtimeVerified:false}
}

function compatibility(output: InterfaceField, input: InterfaceField): 'compatible'|'conflict'|'unknown' {
  if (output.type==='unknown' || input.type==='unknown') return 'unknown'
  if (output.type!==input.type && !(output.type==='integer' && input.type==='number')) return 'conflict'
  if (output.nullable===true && input.nullable===false) return 'conflict'
  if (output.nullable===null && input.nullable===false) return 'unknown'
  if (output.type==='array') {
    if (!output.itemType || !input.itemType || output.itemType==='unknown' || input.itemType==='unknown') return 'unknown'
    if (output.itemType!==input.itemType && !(output.itemType==='integer' && input.itemType==='number')) return 'conflict'
  }
  if (input.enum && (!output.enum || output.enum.some(v=>!input.enum!.includes(v)))) return output.enum ? 'conflict' : 'unknown'
  return 'compatible'
}
const argumentPath = (value: string): string => `/${value.replaceAll('~','~0').replaceAll('/','~1')}`

/** Suggest mappings separately from reviewed Bindings; equal names/types never prove identifier identity. */
export function checkInterfaceConnection(store: InterfaceContractStore | undefined, fromEntry: string, toEntry: string, binding?: CompositionBinding) {
  const from=store?.interfaces.find(c=>c.entryId===fromEntry),to=store?.interfaces.find(c=>c.entryId===toEntry)
  const outputs=from?.outputs.filter(v=>v.kind==='non-error')??[]
  const bindingChecks=(binding?.mappings??[]).map(m=>{
    // Legacy dotted paths lack escaping/array semantics; do not guess nested field contracts.
    const path=m.outputPath.includes('.') ? null : argumentPath(m.outputPath)
    const input=to?.inputs.find(f=>f.path===argumentPath(m.inputArgument))
    const variants=outputs.filter(v=>v.fields.some(f=>f.path===path))
    const results=variants.map(v=>input?compatibility(v.fields.find(f=>f.path===path)!,input):'unknown')
    const status=results.includes('conflict')?'conflict':results.length&&results.every(x=>x==='compatible')?'compatible':'unknown'
    return {...m,status,outputVariants:variants.map(v=>v.id),requiresReturnBranchSelection:true}
  })
  const mappingCandidates=(to?.inputs??[]).flatMap(input=>outputs.flatMap(v=>v.fields.filter(output=>output.path===input.path).map(output=>({outputPath:output.path,inputPath:input.path,outputVariant:v.id,typeStatus:compatibility(output,input),status:'candidate-only',transform:'identity',identifierCompatibility:'unverified'}))))
  const covered=new Set(bindingChecks.filter(m=>m.status!=='conflict').map(m=>argumentPath(m.inputArgument)))
  const requiredExternalInputs=(to?.inputs??[]).filter(f=>f.required===true&&!covered.has(f.path)).map(f=>f.path)
  const missingChecks=[...(!from||from.extraction==='missing'||from.extraction==='ambiguous'?['producer-interface-source']:[]),...(!outputs.length?['producer-output-shape-source']:[]),...(!to||to.extraction==='missing'||to.extraction==='ambiguous'?['consumer-interface-source']:[]),...(to?.inputCoverage!=='complete'?['complete-consumer-parameter-contract']:[]),...(bindingChecks.some(m=>m.status==='unknown')?['output-field-type-or-nullability']:[]),...(!binding&&mappingCandidates.length?['mapping-candidates-need-semantic-validation']:[]),'schema-value-constraints','identifier-namespace-and-units','return-branch-and-payload-envelope','preconditions-and-runtime-verification']
  return {status:bindingChecks.some(m=>m.status==='conflict')?'conflict':binding&&bindingChecks.length&&bindingChecks.every(m=>m.status==='compatible')&&to?.inputCoverage==='complete'?'field-shape-compatible':'incomplete',
    fromContractDigest:from?.contractDigest??null,toContractDigest:to?.contractDigest??null,bindingChecks,mappingCandidates,requiredExternalInputs,
    optionalInputs:(to?.inputs??[]).filter(f=>f.required===false).map(f=>({path:f.path,...('default' in f?{default:f.default}:{})})),missingChecks,runtimeVerified:false}
}
