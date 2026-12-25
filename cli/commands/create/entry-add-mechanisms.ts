// LOCKED: false
import {paperPrompts} from './paper2plugin/prompt-text.js'
import {section} from './paper2plugin/prompt-section.js'
import assert from 'node:assert/strict'
import {knownHook, mechanismHooks, mechanismPlugins, mechanismNames, parseEntryHarness, type MechanismName} from './entry-harness.js'
import {callDshAuthor,DshTaskInterruption,type AuthorSession} from './paper2plugin/dsh-session.js'
import {extractJsonObject, type PaperMaterial} from './paper2plugin/index.js'
import {loadSettings, type ModelUsage} from '../metaharness/settings.js'
import {object, parseUnambiguousJson, text} from '../metaharness/manifest.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {intakeHash} from '../../core/shared/fs-lock.js'
import {makeRoutingPlan, type Need, type RoutingPlan, type ProposalItem} from './paper2plugin/routing.js'
import {assignTypes, type TypeAssessment} from './paper2plugin/assess-types.js'
import {mechanismMaterials,excerptBreak,type RuleSupplement} from './paper2plugin/case-source.js'
import {locateQuote,materialWindow,uncoveredMaterialWindows} from './paper2plugin/evidence.js'
import {controlPair,methodPassageSpans} from './paper2plugin/paper-scope.js'
import {collectBatches,passageBatches} from './paper2plugin/planning-batches.js'
import {routeSources} from './paper2plugin/route-sources.js'
import {my_logger} from '../../core/shared/my-logger.js'
import type {EntryAddDraft} from './entry-add-draft.js'
import {paperMaterialSource, type PaperInput} from './entry-add-paper.js'

interface MechanismAssessment {
  role: MechanismName; status: 'supported' | 'unsupported'; reason: string; description: string
  evidence: Array<{sha256: string; quote: string}>; replaces: string[]
  hook?: string; state?: string; intervention?: string; observableEffect?: string
  separation?: {onlyThis:string; withoutThis:string}
}
interface DocumentAnalysis {documentType: 'paper' | 'report' | 'product-release' | 'other'; summary: string; mechanisms: MechanismAssessment[]; evidenceDowngrades?: string[]}
interface RejectedSplit {role:MechanismName; error:string; previous:unknown}
type ReadCitation=(raw:unknown)=>{sha256:string;quote:string}
// The unified routing schema permits forty function needs. Budget
// supplemental proposals per request, across roles within that same plan.
const maxMechanismTargets=40
const additionalActionsPerBatch=4
const maxTraceFindingsPerBatch=12
const remainingTargetSlots=(analysis:DocumentAnalysis)=>maxMechanismTargets-analysis.mechanisms.filter(row=>row.status==='supported').length
export interface MechanismOutcome extends MechanismAssessment {targetId?:string; outcome?: 'generated' | 'failed' | 'blocked'; entryId?: string; error?: string; precheckWarning?: string}
export function mechanismProgress(outcomes: MechanismOutcome[]) {
  const planned = outcomes.filter(item => item.status === 'supported' || item.outcome === 'blocked')
  const generated = planned.filter(item => item.outcome === 'generated')
  const blocked = planned.filter(item => item.outcome === 'blocked').length
  return {planned: planned.length, generated: generated.length, warnings: generated.filter(item => item.precheckWarning).length,
    failed: planned.length - generated.length - blocked, blocked}
}

export interface PluginFiles {filename: string; content: string}
type PreviousAnalysis = Omit<DocumentAnalysis,'mechanisms'> & {mechanisms:MechanismOutcome[]}

// Reuse the evidence parser for parent records as well. Installation outcomes
// belong to their own receipts and cannot be copied into an assessment.
function previousAssessments(parent:PreviousAnalysis) {
  const mechanisms=parent.mechanisms.map(({outcome,targetId,entryId,error,precheckWarning,...row})=>{
    if(targetId!==undefined)assert(targetId===mechanismTarget(row),'mechanism target identity changed')
    return row
  })
  return {documentType:parent.documentType,summary:parent.summary,mechanisms}
}

/** The assessor is blind to the old verdict for the role under review. Only
 * interventions already claimed elsewhere are needed to avoid double counting. */
export function mechanismRevision(parent:DocumentAnalysis, targetRole?:MechanismName) {
  if (!targetRole) return {targetRole:null,priorAssessments:parent.mechanisms}
  return {targetRole,otherControls:parent.mechanisms
    .filter(row=>row.role!==targetRole && row.status==='supported')
    .map(({role,hook,state,intervention,observableEffect})=>({role,hook,state,intervention,observableEffect}))}
}

export function mechanismAssessmentRules(targetRole?:MechanismName) {
  const roles=targetRole?[targetRole]:mechanismNames
  const rootFields=targetRole?['mechanisms']:['documentType','summary','mechanisms']
  return [section('response_contract',{roles,rootFields}),paperPrompts['3-03'],
    paperPrompts[targetRole?'3-03-role':'3-03-document']].join('\n')
}

export function readRoleRevision(raw:unknown,materials:PaperMaterial[],parent:DocumentAnalysis,
  targetRole:MechanismName, downgradeUnverifiedEvidence=false, rejected?:RejectedSplit[],cite?:ReadCitation) {
  const {mechanisms}=object(raw,['mechanisms'])
  assert(Array.isArray(mechanisms) && mechanisms.length>=1 && mechanisms.length<=maxMechanismTargets && mechanisms.every(m=>m?.role===targetRole),
    'return only the requested mechanism role: '+targetRole)
  const position=parent.mechanisms.findIndex(row=>row.role===targetRole)
  assert(position>=0,'missing revision target')
  const rows=parent.mechanisms.filter(row=>row.role!==targetRole)
  rows.splice(position,0,...mechanisms)
  return parseDocumentAnalysis({documentType:parent.documentType,summary:parent.summary,mechanisms:rows},
    materials,{downgradeUnverifiedEvidence,checkActions:targetRole,...(rejected?{rejected}:{}),
      ...(cite?{proposal:{cite,rows:mechanisms}}:{})})
}

// Only the first citation identifies the intervention. A passage cited to
// explain another action's inputs can also describe a control in its own right.
export function remainingControlTraces(analysis:DocumentAnalysis,role:MechanismName,
  traces:ReturnType<typeof readControlTraces>) {
  const controls=analysis.mechanisms.filter(m=>m.role===role)
  if(remainingTargetSlots(analysis)<=0 || !controls.length)return []
  // One unclaimed intervention is enough to justify a second look. The
  // accepted primary can come from the mapper's own reading of the source.
  const distinct=new Map<string,(typeof traces)[number]>()
  for(const t of traces)if(t.role===role)
    distinct.set(JSON.stringify([t.whenId,t.changeId,t.change]),t)
  return [...distinct.values()].filter(t=>!analysis.mechanisms.some(m=>{
    const action=m.evidence[0]
    return action?.sha256===t.sha256 && (action.quote.includes(t.change) || t.change.includes(action.quote))
  }))
}

export function mechanismReviewBatches(analysis:DocumentAnalysis,role:MechanismName,
  traces:ReturnType<typeof readControlTraces>,expand:boolean) {
  const unused=remainingControlTraces(analysis,role,traces)
  // An explicit expansion can revisit a role even when the first reader
  // found only the existing action.
  const explicitRevisit=expand&&!unused.length
  const pending=explicitRevisit?traces.filter(trace=>trace.role===role):unused
  const batches:typeof traces[]=[]
  for(let start=0;start<pending.length;start+=additionalActionsPerBatch)batches.push(pending.slice(start,start+additionalActionsPerBatch))
  if(expand&&!batches.length)batches.push([])
  return {batches,explicitRevisit}
}

export function appendRoleActions(raw:unknown,materials:PaperMaterial[],verified:DocumentAnalysis,
  role:MechanismName,cite:ReadCitation,rejected:RejectedSplit[]) {
  const {mechanisms}=object(raw,['mechanisms'])
  const peers=verified.mechanisms.filter(m=>m.role===role)
  assert(peers[0]?.status==='supported' && remainingTargetSlots(verified)>0,'role needs an existing supported action and a free slot')
  assert(Array.isArray(mechanisms) && mechanisms.length<=Math.min(additionalActionsPerBatch,remainingTargetSlots(verified)) && mechanisms.every(m=>
    m?.role===role && m.status==='supported' && Object.hasOwn(m,'separation')),
    'only additional supported actions with separation may be proposed for '+role)
  if(!mechanisms.length)return verified
  const result=parseDocumentAnalysis({documentType:verified.documentType,summary:verified.summary,
    mechanisms:[...verified.mechanisms,...mechanisms]},materials,{rejected,proposal:{cite,rows:mechanisms}})
  assert.deepEqual(result.mechanisms.slice(0,verified.mechanisms.length),verified.mechanisms,
    'an additional action cannot change an existing control')
  return {...verified,mechanisms:result.mechanisms}
}
/**
 * 数据：四维分析与模型实际读到的文档；算法：验证各角色的主项、独立效果、逐字引文和合法替换范围。
 * downgradeUnverifiedEvidence=true 时（仅用于修复重试后的最终尝试），无法逐字核对的引文被丢弃；
 * 若某个 supported 维度因此没有任何可核对引文，则只把该维度降级为 unsupported，不再连带丢弃整篇文档。
 */
export function parseDocumentAnalysis(raw: unknown, materials: PaperMaterial[],
  options: {downgradeUnverifiedEvidence?: boolean; checkActions?:MechanismName|'all'; rejected?:RejectedSplit[];
    proposal?:{cite:ReadCitation;rows?:unknown[]}} = {}): DocumentAnalysis {
  const row = object(raw, ['documentType', 'summary', 'mechanisms'])
  assert(['paper', 'report', 'product-release', 'other'].includes(String(row.documentType)), 'invalid document type')
  assert(Array.isArray(row.mechanisms) && row.mechanisms.length >= 4 && row.mechanisms.length <= maxMechanismTargets+mechanismNames.length, 'document analysis must cover all four mechanisms')
  const downgrades: string[] = []
  // Only live responses use passage IDs. A signed parent or verified sibling
  // must still prove its exact stored quote against the frozen document.
  const evidenceFor=(owner:unknown,value:unknown,role:string)=>{
    const proposal=options.proposal
    const proof=proposal && (!proposal.rows || proposal.rows.includes(owner)) ? proposal.cite(value) : value
    return verifyQuote(proof,role,materials)
  }
  const assessment = (value:unknown,owner:unknown=value): MechanismAssessment => {
    const m = object(value, ['role', 'status', 'reason', 'description', 'evidence', 'replaces', 'hook', 'state', 'intervention', 'observableEffect'])
    assert(mechanismNames.includes(m.role as MechanismName), 'invalid mechanism role')
    assert(m.status === 'supported' || m.status === 'unsupported', 'invalid mechanism evidence status')
    const harness = parseEntryHarness({role: m.role, ...(m.replaces === undefined ? {} : {replaces: m.replaces})})
    assert(Array.isArray(m.evidence) && m.evidence.length <= 6, 'invalid mechanism evidence')
    const verified = m.evidence.map((value): {sha256: string; quote: string} | undefined => {
      try {return evidenceFor(owner,value,String(m.role))}
      catch (error) {
        if (!options.downgradeUnverifiedEvidence) throw error
        downgrades.push((error instanceof Error ? error.message : String(error)).slice(0, 300))
        return undefined
      }
    })
    const evidence = verified.filter((e): e is {sha256: string; quote: string} => e !== undefined)
      .filter((e,i,all) => all.findIndex(p => p.sha256 === e.sha256 && p.quote === e.quote) === i)
    let status = m.status as 'supported' | 'unsupported', reason = text(m.reason, 'mechanism rationale', 2000), replaces = harness.replaces ?? []
    if (options.downgradeUnverifiedEvidence) {
      if (status === 'supported' && !evidence.length) {
        status = 'unsupported'; replaces = []
        reason = ('原文引文未能逐字核对，已降级为 unsupported（不生成插件）。原判断：' + reason).slice(0, 2000)
        downgrades.push('downgraded ' + String(m.role) + ' to unsupported: no verbatim quote could be verified')
      } else if (status === 'unsupported' && (evidence.length || replaces.length)) {
        evidence.length = 0; replaces = []
      }
    }
    assert(status === 'supported' ? evidence.length > 0 : evidence.length === 0 && !replaces.length, 'unsupported mechanism cannot claim evidence or replacements')
    for (const key of ['hook', 'state', 'intervention', 'observableEffect']) {
      assert(m[key] === undefined || m[key] === null || typeof m[key] === 'string', 'invalid mechanism field ' + key)
    }
    const optStr = (v: unknown, label: string) => (typeof v === 'string' && v.trim() ? text(v.trim().slice(0, 600), label, 600) : undefined)
    const hook = optStr(m.hook, 'mechanism hook')
    const state = optStr(m.state, 'mechanism state')
    const intervention = optStr(m.intervention, 'mechanism intervention')
    const observableEffect = optStr(m.observableEffect, 'mechanism observableEffect')
    if (status === 'supported' && (!hook || !knownHook(hook) || !state || !intervention || !observableEffect)) {
      const gap = String(m.role) + ': mechanism requires a known host hook, state, intervention and observableEffect'
      assert(options.downgradeUnverifiedEvidence, gap)
      downgrades.push(gap)
      status = 'unsupported'
      reason = gap
      replaces = []
    }
    return {
      role: m.role as MechanismName, status, reason,
      description: text(m.description, 'mechanism scope', 2000), evidence: status === 'supported' ? evidence : [], replaces,
      ...(hook ? {hook} : {}), ...(state ? {state} : {}), ...(intervention ? {intervention} : {}), ...(observableEffect ? {observableEffect} : {}),
    }
  }
  const primary:MechanismAssessment[]=[],additional:unknown[]=[]
  for(const value of row.mechanisms) {
    if(Object.hasOwn(object(value),'separation'))additional.push(value)
    else primary.push(assessment(value))
  }
  for(const role of mechanismNames) {
    const count=primary.filter(m=>m.role===role).length
    assert(count===1,role+' 必须恰有一个主项，当前有 '+count+' 个。主项省略 separation。'+
      '仅当同角色的额外动作有独立原文依据和可单独核对的效果时，才为它填写 separation.onlyThis 与 separation.withoutThis。')
  }
  const mechanisms=[...primary]
  // Run this only on a new proposal. Loading an older signed plan must not
  // change it. A new role cannot take over an intervention owned by a peer.
  if (options.checkActions) {
    const claims=new Map<string,MechanismAssessment[]>()
    for (const m of mechanisms) {
      if (m.status!=='supported') continue
      const key=JSON.stringify([m.state!,m.intervention!,m.observableEffect!]
        .map(normalizeAction))
      claims.set(key,[...claims.get(key)??[],m])
    }
    for (const group of claims.values()) {
      if (group.length<2) continue
      const conflicts=group.filter(m=>options.checkActions==='all'||options.checkActions===m.role)
      if (!conflicts.length) continue
      const reason=group.map(m=>m.role).join('、')+' 的状态、干预和结果相同。核对原文，把相同操作只交给一个角色，其他角色须有不同的控制效果。'
      assert(options.downgradeUnverifiedEvidence,reason)
      downgrades.push(reason)
      for (const m of conflicts) {
        m.status='unsupported'
        m.reason=reason
        m.evidence=[]
        m.replaces=[]
      }
    }
  }
  // Each additional action has an independent counterfactual and a distinct
  // source anchor. A bad optional split must never erase an accepted control.
  const focused=options.checkActions!=='all' ? options.checkActions : undefined
  if (focused) additional.sort((a,b)=>Number(object(a).role===focused)-Number(object(b).role===focused))
  for(const value of additional) {
    const {separation,...rawControl}=object(value)
    try {
      const control=assessment(rawControl,value)
      const siblings=mechanisms.filter(m=>m.role===control.role)
      assert(control.status==='supported' && siblings[0]?.status==='supported' &&
        mechanisms.filter(m=>m.status==='supported').length<maxMechanismTargets,
        'additional controls require a supported primary and an available function slot')
      const pair=object(separation,['onlyThis','withoutThis'])
      const onlyThis=text(pair.onlyThis,'onlyThis',400),withoutThis=text(pair.withoutThis,'withoutThis',400)
      assert([onlyThis,withoutThis].every(s=>Array.from(s.trim()).length>=6) && normalizeAction(onlyThis)!==normalizeAction(withoutThis),
        'provide distinct outcomes with only this control enabled and only this control disabled')
      const first=control.evidence[0]!
      assert(Array.isArray(rawControl.evidence) && evidenceFor(value,rawControl.evidence[0],control.role).quote===first.quote,
        'first intervention quote must be verified')
      for(const peer of mechanisms.filter(m=>m.status==='supported')){
        const conflict=splitConflict(control,peer,materials)
        if (!conflict) continue
        // Process preserved actions first. A replacement primary may be the
        // conflicting proposal, even though its row was read before this peer.
        if (options.downgradeUnverifiedEvidence && focused===peer.role && control.role!==focused) {
          peer.status='unsupported'
          peer.reason=conflict
          peer.evidence=[]
          peer.replaces=[]
          downgrades.push(peer.role+': '+conflict)
        } else assert.fail(conflict)
      }
      mechanisms.push({...control,separation:{onlyThis,withoutThis}})
    } catch (error) {
      const role=mechanismNames.find(r=>r===rawControl.role)
      if(options.rejected && role && (!focused || role===focused)) {
        options.rejected.push({role,error:String(error).slice(0,1200),previous:value})
        continue
      }
      if(!options.downgradeUnverifiedEvidence || focused && rawControl.role!==focused)throw error
      downgrades.push(('unverified additional control: '+String(error)).slice(0,300))
    }
  }
  return {documentType: row.documentType as DocumentAnalysis['documentType'], summary: text(row.summary, 'document summary', 4000), mechanisms, ...(downgrades.length ? {evidenceDowngrades: downgrades} : {})}
}

// Only the rejected additional actions may change on this retry. Reuse the
// strict verifier for each one, including conflicts with earlier corrections.
export function repairControlSplits(verified:DocumentAnalysis,materials:PaperMaterial[],rejected:readonly RejectedSplit[],content:string,
  cite?:ReadCitation) {
  const held=[...verified.evidenceDowngrades??[]]
  let corrections:unknown[]=[]
  try {
    const {replacements}=object(extractJsonObject(content),['replacements'])
    if(Array.isArray(replacements) && replacements.length===rejected.length)corrections=replacements
  } catch {
    // No usable proposal. Keep the verified rows and account for every omission.
  }
  let mechanisms=verified.mechanisms
  for(const [index,issue] of rejected.entries()){
    try {
      const row=object(corrections[index])
      assert(row.role===issue.role && Object.hasOwn(row,'separation'),'only the rejected additional action can change')
      mechanisms=parseDocumentAnalysis({documentType:verified.documentType,summary:verified.summary,
        mechanisms:[...mechanisms,row]},materials,cite?{proposal:{cite,rows:[row]}}:{}).mechanisms
    } catch (error) {
      const reason=corrections[index]==null?issue.error:String(error)
      held.push(('unverified additional control for '+issue.role+': '+reason).slice(0,300))
    }
  }
  return {...verified,mechanisms,...(held.length?{evidenceDowngrades:held}:{})}
}

// A supplemental batch can have malformed envelope fields even when the
// verified source and its existing mechanism are sound. Retry that batch's
// structure once. A valid response with rejected splits still uses the
// existing per-action correction and never reopens any accepted action.
export async function reviewAdditionalControls(
  {analysis,materials,role,cite,proposal,supported}:{analysis:DocumentAnalysis;materials:PaperMaterial[];
    role:MechanismName;cite:ReadCitation;proposal:string;supported:boolean},
  request:(prompt:string,retry:boolean)=>Promise<string>) {
  let prompt=proposal
  const diagnostics:string[]=[]
  const held=(messages:string[],interrupted=false)=>({analysis:{...analysis,
    evidenceDowngrades:[...analysis.evidenceDowngrades??[],...messages]},interrupted})
  for(let attempt=0;attempt<2;attempt++){
    let content:string
    try{content=await request(prompt,attempt>0)}
    catch(error){
      if(!(error instanceof DshTaskInterruption)||!error.retryable)throw error
      return held([...diagnostics,role+' additional actions incomplete: '+error.kind],true)
    }
    const issues:RejectedSplit[]=[]
    let next:DocumentAnalysis
    try{
      if(supported)next=appendRoleActions(extractJsonObject(content),materials,analysis,role,cite,issues)
      else {
        const reviewed=readRoleRevision(extractJsonObject(content),materials,analysis,role,false,issues,cite)
        next={...reviewed,evidenceDowngrades:[...analysis.evidenceDowngrades??[],...reviewed.evidenceDowngrades??[]]}
      }
    }catch(error){
      diagnostics.push(role+' additional actions: '+String(error).slice(0,300))
      if(attempt)return held(diagnostics)
      prompt=[proposal,section('validation',{mode:supported?'append':'role',problems:diagnostics,previous:content.slice(0,16000)}),
        paperPrompts['3-03-additional-retry']].join('\n')
      continue
    }
    if(!issues.length)return {analysis:next,interrupted:false}
    // The batch did parse. Preserve its valid additions even when the
    // remaining correction fails or its DSH request is interrupted.
    const feedback=section('split_review',{verified:next.mechanisms.filter(m=>m.status==='supported'),rejected:issues})
    try{
      const fix=await request([proposal,feedback,paperPrompts['3-03-splits']].join('\n'),true)
      return {analysis:repairControlSplits(next,materials,issues,fix,cite),interrupted:false}
    }catch(error){
      if(!(error instanceof DshTaskInterruption)||!error.retryable)throw error
      return {analysis:{...next,evidenceDowngrades:[...next.evidenceDowngrades??[],
        ...issues.map(issue=>role+' split review incomplete: '+issue.error)]},interrupted:true}
    }
  }
  throw new Error('missing additional mechanism review')
}

function normalizeAction(value:string) {
  return value.normalize('NFC').replace(/\s+/gu,' ').trim().toLowerCase()
}

function splitConflict(action:MechanismAssessment,peer:MechanismAssessment,materials:PaperMaterial[]) {
  const first=action.evidence[0]!,other=peer.evidence[0]!
  const a=normalizeAction(first.quote),b=normalizeAction(other.quote)
  const quoteConflict='separate actions need distinct, non-overlapping first intervention quotes'
  if (a.includes(b) || b.includes(a)) return quoteConflict
  if (first.sha256===other.sha256) {
    const source=materials.find(m=>!m.referenceOnly && m.sha256===first.sha256)!.text
    let start=source.indexOf(first.quote),peerStart=source.indexOf(other.quote)
    while(start>=0 && peerStart>=0) {
      if(start<peerStart+other.quote.length && peerStart<start+first.quote.length)return quoteConflict
      if(start<peerStart)start=source.indexOf(first.quote,start+1)
      else peerStart=source.indexOf(other.quote,peerStart+1)
    }
  }
  if (normalizeAction(peer.intervention!)===normalizeAction(action.intervention!) ||
      normalizeAction(peer.observableEffect!)===normalizeAction(action.observableEffect!) ||
      action.replaces.some(name=>peer.replaces.includes(name))) {
    return 'additional control repeats an intervention, effect or replacement'
  }
}

/** 数据：单条引文与冻结材料；算法：仅容忍空白、独占一行的页码/行号与软连字符换行，返回材料中的真实原文片段。 */
function verifyQuote(value: unknown, role: string, materials: PaperMaterial[]): {sha256: string; quote: string} {
  const e = object(value, ['sha256', 'quote']), quote = text(e.quote, 'mechanism evidence quote', 4000)
  const material = materials.find(p => !p.referenceOnly && p.sha256 === e.sha256)
  // 仅忽略空白和独占一行的页码/行号，回填完整原文，不接受改词、改数或跨栏拼接。
  const separator = '(?:\\s*\\n[ \\t]*\\d{1,4}[ \\t]*\\n\\s*|\\s+)'
  // 模型偶尔把 JSON 中的换行再次转义。仅恢复空白，仍须匹配并保存真实原文。
  const literal = quote.replace(/\\[nrt]/g, ' ')
  // PDF 的软连字符可能紧跟换行。只允许该处的排版换行，不删除字符或修改词义。
  const pattern = literal.trim().split(/\s+/u).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('\u00ad', '\u00ad(?:\\r?\\n[ \\t]*)?')).join(separator)
  const span = material && locateQuote(material.text, quote)
  const matched = span ? material!.text.slice(span.start, span.end) : material?.text.match(new RegExp(pattern, 'u'))?.[0]
  if (!matched || !material!.text.split(excerptBreak).some(part=>part.includes(matched))) {
    const terms = new Set(literal.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    const nearby = material?.text.split(/\r?\n/).filter(line => line.trim().length >= 20 && line.length <= 300)
      .map(line => ({line, score: [...new Set(line.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter(word => terms.has(word)).length}))
      .filter(row => row.score >= 3).sort((a, b) => b.score - a.score).slice(0, 3).map(row => row.line) ?? []
    assert.fail('mechanism quote is absent from the supplied visible document: role=' + role + ', quote=' + JSON.stringify(quote) + ', source=' + (material ? 'matched hash' : 'unknown hash') + ', nearby literal source lines=' + JSON.stringify(nearby))
  }
  assert(Array.from(matched.trim()).length >= 12 && matched.length <= 1200 && typeof e.sha256 === 'string', '机制引文须为 12 到 1200 字的连续原文')
  return {sha256: e.sha256 as string, quote: matched}
}
// Use the same passage numbering as the auto route. The model never
// needs to retype the source hash, mathematical symbols or PDF line breaks.
export function controlCitations(materials:PaperMaterial[]) {
  const sources=new Map<string,string>()
  for (const m of materials) if (!m.referenceOnly) sources.set(m.sha256,m.text)
  const windows=[...sources].map(([ref,source])=>{
    const window=materialWindow(ref,source,'',90000)
    if(!source.includes(excerptBreak))return window
    const ranges=[]
    let start=0
    for(const part of source.split(excerptBreak)){
      for(const selected of window.ranges){
        const a=Math.max(start,selected.start),b=Math.min(start+part.length,selected.end)
        if(a<b)ranges.push({start:a,end:b})
      }
      start+=part.length+excerptBreak.length
    }
    return {sourceRef:ref,length:source.length,ranges}
  })
  // Keep the original preferred windows first, then index every remaining
  // continuous excerpt. This preserves the original passage identities
  // while exposing evidence that used to be outside the planning window.
  const extras=uncoveredMaterialWindows(windows,sources,excerptBreak)
  const primaryRangeCount=windows.reduce((sum,window)=>sum+window.ranges.length,0)
  const spans=methodPassageSpans([...windows,...extras],sources)
  const refs=new Map(materials.map((m,i)=>[m.sha256,i+1]))
  const passages=spans.map(({sourceRef,quote,range},passageId)=>({passageId,source:refs.get(sourceRef),range,quote}))
  // A rejected citation may have used the right words with a stale ID.
  // Only suggest a unique, fully visible literal. Never move it on behalf of the author.
  const citationHint=(part:string)=>{
    const fallback='recheck materials, omit quote to cite a full passageId or use endId within the same range'
    if(part.length<12 || part.includes(excerptBreak))return fallback
    let suggestion:{passageId:number;endId?:number}|undefined
    for(const [passageId,first] of spans.entries()){
      const source=sources.get(first.sourceRef)!
      const start=source.slice(first.start,first.end+part.length-1).indexOf(part)
      if(start<0)continue
      const end=first.start+start+part.length
      let endId=passageId
      while(spans[endId]!.end<end && spans[endId+1]?.range===first.range)endId++
      const last=spans[endId]!
      if(end>last.end || end<=last.start)continue
      if(suggestion || source.indexOf(part,first.start+start+1)!==-1 || source.indexOf(part)!==first.start+start)return fallback
      suggestion={passageId,...(endId>passageId?{endId}:{})}
    }
    return suggestion?'check the exact text at '+JSON.stringify(suggestion)+' in materials before resubmitting':fallback
  }
  const lookup=(id:unknown)=>{
    assert(typeof id==='number' && Number.isSafeInteger(id) && id>=0 && id<spans.length,
      'choose a visible integer passageId in materials')
    return spans[id]!
  }
  const cite:ReadCitation=raw=>{
    const {passageId,endId=passageId,quote}=object(raw,['passageId','endId','quote'])
    const first=lookup(passageId),last=lookup(endId)
    assert(first.range===last.range && first.sourceRef===last.sourceRef && first.start<=last.start,
      'cite passages in order within a single visible range')
    const source=sources.get(first.sourceRef)!.slice(first.start,last.end)
    let selected=source
    if(quote!==undefined){
      const part=text(quote,'quoted portion',1200)
      const match=locateQuote(source,part)
      if(!match || match.start>=first.quote.length || match.end<=last.start-first.start){
        throw new Error('quote must start and end in the specified passages, '+citationHint(part))
      }
      selected=source.slice(match.start,match.end)
    }
    assert(Array.from(selected.trim()).length>=12 && selected.length<=1200 && !selected.includes(excerptBreak),
      'cite 12 to 1200 consecutive characters, shorten the range or quote a smaller part')
    return {sha256:first.sourceRef,quote:selected}
  }
  return {passages,cite,spans,primaryPassages:passages.filter(p=>p.range<=primaryRangeCount)}
}

export function controlPassages(materials:PaperMaterial[]) {
  return controlCitations(materials).spans.map(({sourceRef,quote})=>({sourceRef,quote}))
}

/** A source-only reading precedes the mapping to DSH. The mapper sees
 * exact excerpts, never the first reader's generated rationale or verdict. */
function reviewedTraceDocument(materials:PaperMaterial[],supplement?:RuleSupplement) {
  if(!supplement)return
  assert.deepEqual(materials,mechanismMaterials([materials[0]!],supplement),
    'mechanism trace supplement must reproduce the reviewed original and additional source')
  return {documentSha256:supplement.documentSha256,sources:[1,2],refs:materials.map(m=>m.sha256)}
}
type ReviewedTraceDocument=NonNullable<ReturnType<typeof reviewedTraceDocument>>
const sameDocumentSection=(doc:ReviewedTraceDocument)=>section('same_document',{documentSha256:doc.documentSha256,sources:doc.sources})

export function readControlTraces(raw:unknown, materials:PaperMaterial[], roles:readonly MechanismName[],supplement?:RuleSupplement) {
  return parseTraces(raw,materials,roles,false,undefined,reviewedTraceDocument(materials,supplement)).traces
}

function parseTraces(raw:unknown,materials:PaperMaterial[],roles:readonly MechanismName[],allowPartial=false,
  scope?:{visible:ReadonlySet<number>;core:ReadonlySet<number>;passages:ReturnType<typeof controlPassages>},document?:ReviewedTraceDocument) {
  const {traces}=object(raw,['traces'])
  assert(Array.isArray(traces) && traces.length<=maxTraceFindingsPerBatch,'too many mechanism traces')
  const seen=new Map<string,Array<{start:number;end:number}>>()
  const passages=scope?.passages??controlPassages(materials)
  // The additional excerpts have their own material hash, but the reviewed
  // range receipt proves that they came from the same original document.
  const indexed=document?passages.map(p=>document.refs.includes(p.sourceRef)?{...p,sourceRef:document.documentSha256}:p):passages
  const read=(value:unknown)=>{
    const row=object(value,['role','whenId','changeId','changeQuote'])
    const role=mechanismNames.find(r=>r===row.role)
    assert(role,'unknown trace role')
    const {when,change}=controlPair(indexed,row.whenId,row.changeId)
    const whenSha256=passages[Number(row.whenId)]!.sourceRef,sha256=passages[Number(row.changeId)]!.sourceRef
    if(scope)assert(scope.visible.has(Number(row.whenId))&&scope.core.has(Number(row.changeId)),
      'trace must use the current reading batch')
    // A passage can contain several actions with the same trigger. Accept
    // only disjoint excerpts reconstructed from this exact numbered passage.
    const part=row.changeQuote===undefined ? change.quote : text(row.changeQuote,'changeQuote',360)
    const span=locateQuote(change.quote,part)
    assert(span && Array.from(part.trim()).length>=12,'changeQuote must cite 12..360 characters in changeId')
    const excerpt=change.quote.slice(span.start,span.end)
    assert(change.quote.indexOf(excerpt,span.start+1)===-1,'ambiguous changeQuote in changeId')
    const key=JSON.stringify([role,row.whenId,row.changeId])
    const prior=seen.get(key)??[]
    assert(prior.every(s=>s.end<=span.start || span.end<=s.start),'repeated mechanism trace')
    seen.set(key,[...prior,span])
    return {role,whenId:Number(row.whenId),changeId:Number(row.changeId),
      sha256,...(whenSha256===sha256?{}:{whenSha256}),when:when.quote,change:excerpt,...(excerpt===change.quote?{}:{changeQuote:excerpt})}
  }
  let invalid=false
  const verified:ReturnType<typeof read>[]=[]
  for (const value of traces) {
    try {
      const trace=read(value)
      if(roles.includes(trace.role))verified.push(trace)
    } catch(error) {
      if (!allowPartial) throw error
      invalid=true
    }
  }
  return {traces:verified,invalid}
}

// The mapper reads the same numbered source. Keep equal sentences in
// different locations distinct, but send each location only once.
export function groupControlTraces(traces:ReturnType<typeof readControlTraces>) {
  const groups:{changeId:number;changeQuote?:string;signals:{whenId:number;roles:MechanismName[]}[]}[]=[]
  for(const {changeId,changeQuote,whenId,role} of traces) {
    let group=groups.find(g=>g.changeId===changeId && g.changeQuote===changeQuote)
    if(!group){
      group={changeId,...(changeQuote?{changeQuote}:{}),signals:[]}
      groups.push(group)
    }
    let signal=group.signals.find(s=>s.whenId===whenId)
    if(!signal){
      signal={whenId,roles:[]}
      group.signals.push(signal)
    }
    if(!signal.roles.includes(role))signal.roles.push(role)
  }
  return groups
}

// The mapping call sees the usual source context plus exact neighborhoods of
// the trace subset under review. Citation IDs remain global across calls.
function controlMappingScope(citations:ReturnType<typeof controlCitations>,traces:ReturnType<typeof readControlTraces>) {
  const visible=new Set(citations.primaryPassages.map(p=>p.passageId))
  for(const trace of traces)for(const id of [trace.whenId,trace.changeId]){
    const span=citations.spans[id]!
    for(let i=Math.max(0,id-2);i<=Math.min(citations.spans.length-1,id+2);i++)
      if(citations.spans[i]!.range===span.range)visible.add(i)
  }
  const passages=citations.passages.filter(p=>visible.has(p.passageId))
  const cite:ReadCitation=raw=>{
    const row=object(raw,['passageId','endId','quote'])
    const first=row.passageId,last=row.endId??first
    assert(typeof first==='number' && typeof last==='number' && Number.isSafeInteger(first) &&
      Number.isSafeInteger(last) && first>=0 && last>=first && last<citations.spans.length,
      'choose an integer passage range')
    for(let id=first;id<=last;id++)assert(visible.has(id),'citation must use passages visible in the current mapping request')
    return citations.cite(raw)
  }
  return {passages,cite}
}

export function controlTracePrompt(materials:PaperMaterial[],roles:readonly MechanismName[],supplement?:RuleSupplement) {
  const {passages}=controlCitations(materials)
  const document=reviewedTraceDocument(materials,supplement)
  return [section('roles',roles),section('passages',passages),...(document?[sameDocumentSection(document)]:[]),paperPrompts['3-03-observe']].join('\n')
}

export function controlTraceIdentity({role,sha256,whenSha256,when,change}:ReturnType<typeof readControlTraces>[number]) {
  return {role,sha256,...(whenSha256?{whenSha256}:{}),when,change}
}

export interface MechanismReading {
  kind:'mechanism-reading'
  roles:MechanismName[]
  prompt:string
  response:string
  session:AuthorSession
  selected:string[]
  batchItem?:number
}

// Batch source reading is an authoring receipt for several independent
// documents. Extract the requested row only after checking the recorded
// full prompt and response. The ordinary source/citation checks below
// apply to this row, including its role and visible numbered passages.
function mechanismReadingRow(prompt:string,response:string,item:number) {
  assert(Number.isSafeInteger(item) && item>0,'invalid mechanism reading batch item')
  const batch=/^<trace_batch>\n([\s\S]*?)\n<\/trace_batch>\n/.exec(prompt)
  assert(batch,'missing mechanism reading batch')
  const inputs=parseUnambiguousJson(batch[1]!)
  assert(Array.isArray(inputs) && inputs.length>0,'invalid mechanism reading batch')
  const byId=new Map<number,string>()
  for(const input of inputs){
    const {id,prompt}=object(input,['id','prompt'])
    assert(typeof id==='number' && Number.isSafeInteger(id) && id>0 && !byId.has(id) &&
      typeof prompt==='string','invalid or duplicate mechanism reading batch input')
    byId.set(id,prompt)
  }
  const scoped=byId.get(item)
  const {items}=object(extractJsonObject(response),['items'])
  assert(scoped && Array.isArray(items),'mechanism reading batch item missing')
  const matches=items.filter(row=>row && typeof row==='object' && row.id===item)
  assert(matches.length===1,'missing or duplicate mechanism reading batch response')
  const {traces}=object(matches[0],['id','traces'])
  return {prompt:scoped,raw:{traces}}
}

// A completed source-only observation can be handed to a later mapper.
// Rebuild its numbered input and selected citations from the same originals.
// The mapper will still make the independent role and effect decisions.
export function restoreMechanismReading(reading:MechanismReading,materials:PaperMaterial[],
    role:MechanismName,settings:{profile:string;model?:string},supplement?:RuleSupplement) {
  const {kind,roles,prompt,response,session,selected,batchItem}=object(reading,
    ['kind','roles','prompt','response','session','selected','batchItem'])
  assert(kind==='mechanism-reading' && Array.isArray(roles) && roles.length>0 &&
    new Set(roles).size===roles.length && roles.every(r=>mechanismNames.includes(r)) && roles.includes(role) &&
    materials.length>0 && materials.every(m=>!m.referenceOnly&&intakeHash(m.text)===m.sha256),
    'mechanism reading requires the original sources and requested role')
  assert(typeof prompt==='string' && prompt.length<=2*1024*1024 &&
    typeof response==='string' && response.length<=(batchItem===undefined?128:512)*1024,'invalid mechanism reading text')
  const receipt=object(session,['stage','sessionId','profile','model','reasoningEffort','attempts',
    'promptSha256','responseSha256','jsonSha256'])
  const recordedModel=text(receipt.model,'mechanism reading session model',200)
  assert(receipt.stage==='3-03-observe' && receipt.profile===settings.profile &&
    (settings.model===undefined || recordedModel===settings.model) &&
    typeof receipt.sessionId==='string' && receipt.sessionId.length>0 && receipt.sessionId.length<=200 &&
    (receipt.reasoningEffort===undefined || ['off','high'].includes(String(receipt.reasoningEffort))) &&
    (receipt.jsonSha256===undefined || typeof receipt.jsonSha256==='string' && /^[a-f0-9]{64}$/.test(receipt.jsonSha256)) &&
    Number.isSafeInteger(receipt.attempts) && Number(receipt.attempts)>0 && Number(receipt.attempts)<=6 &&
    receipt.promptSha256===intakeHash(prompt) && receipt.responseSha256===intakeHash(response),
    'mechanism reading session or response changed')
  assert(batchItem===undefined || typeof batchItem==='number','invalid mechanism reading batch item')
  const scope=batchItem===undefined?{prompt,raw:extractJsonObject(response)}:mechanismReadingRow(prompt,response,batchItem)
  const source= /^<roles>\n([\s\S]*?)\n<\/roles>\n<passages>\n([\s\S]*?)\n<\/passages>\n(?=[\s\S])/.exec(scope.prompt)
  assert(source && snapshotDigest(parseUnambiguousJson(source[1]!))===snapshotDigest(roles),
    'mechanism reading numbered source changed')
  const document=reviewedTraceDocument(materials,supplement)
  const linked=/^<same_document>\n[\s\S]*?\n<\/same_document>\n/.exec(scope.prompt.slice(source[0].length))
  assert(!linked || document && linked[0]===sameDocumentSection(document)+'\n','mechanism trace document changed')
  // A reading made before reviewing additional ranges can still support
  // the original passages. Verify it against the original extract first.
  const readingMaterials=document && !linked ? [materials[0]!] : materials
  const {passages,spans}=controlCitations(readingMaterials)
  const observed=parseUnambiguousJson(source[2]!)
  assert(Array.isArray(observed) && observed.length>0 && observed.length<=passages.length,
    'mechanism reading numbered source changed')
  const visible=new Set<number>()
  let last=-1
  for (const raw of observed) {
    const row=object(raw,['passageId','source','range','quote'])
    const id=row.passageId
    assert(typeof id==='number' && Number.isSafeInteger(id) && id>last && id<passages.length,
      'mechanism reading numbered source changed')
    const current=passages[id]!
    assert(row.source===current.source && row.quote===current.quote &&
      (row.range===undefined || row.range===current.range),'mechanism reading numbered source changed')
    visible.add(id)
    last=id
  }
  assert(Array.isArray(selected) && selected.length>0 && selected.length<=maxTraceFindingsPerBatch &&
    new Set(selected).size===selected.length && selected.every(s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s)),
    'invalid selected mechanism traces')
  const raw=scope.raw
  const traces=object(raw,['traces']).traces
  assert(Array.isArray(traces) && traces.every(trace=>{
    const row=object(trace,['role','whenId','changeId','changeQuote'])
    return typeof row.whenId==='number' && typeof row.changeId==='number' &&
      visible.has(row.whenId) && visible.has(row.changeId)
  }),'mechanism reading cited a passage outside its recorded scope')
  const chosen=readControlTraces(raw,readingMaterials,roles,linked?supplement:undefined)
    .filter(t=>t.role===role && selected.includes(snapshotDigest(controlTraceIdentity(t))))
  assert(chosen.length===selected.length,'selected mechanism traces do not match the recorded reading')
  if(readingMaterials===materials)return chosen
  // Supplementary passages can shift the IDs of the original extra
  // windows. Use the exact source offsets to locate each verified citation
  // in the current mapping table.
  const location=({sourceRef,start,end}:typeof spans[number])=>JSON.stringify([sourceRef,start,end])
  const current=new Map(controlCitations(materials).spans.map((span,id)=>[location(span),{span,id}]))
  const mappingId=(id:number)=>{
    const span=spans[id]!,mapped=current.get(location(span))
    assert(mapped && mapped.span.quote===span.quote,'original mechanism passage is absent from the mapping source')
    return mapped.id
  }
  return chosen.map(trace=>({...trace,whenId:mappingId(trace.whenId),changeId:mappingId(trace.changeId)}))
}

type MechanismObservation<T> =
  {role:MechanismName;observed:T;traces:ReturnType<typeof readControlTraces>;invalid:boolean} |
  {role:MechanismName;observed:undefined;traces:[];invalid:true;interruption:DshTaskInterruption}

// Each reader searches the same source for one kind of intervention. Never
// merge hints into an assessment: readers may describe the very same action.
export async function observeMechanismRoles<T extends {content:string}>(materials:PaperMaterial[],
    roles:readonly MechanismName[],ask:(prompt:string,role:MechanismName)=>Promise<T>,supplement?:RuleSupplement) {
  assert(roles.length && roles.length===new Set(roles).size && roles.every(role=>mechanismNames.includes(role)))
  const citations=controlCitations(materials)
  const document=reviewedTraceDocument(materials,supplement)
  const passages=citations.spans.map(({sourceRef,quote})=>({sourceRef,quote}))
  const order=new Map(materials.map((m,i)=>[m.sha256,i]))
  const numbered=citations.spans.map((p,passageId)=>({...p,passageId})).sort((a,b)=>
    order.get(a.sourceRef)!-order.get(b.sourceRef)!||a.start-b.start)
  const batches=passageBatches(numbered,90_000)
  const jobs=roles.flatMap(role=>batches.map(({start,end})=>({role,start,end})))
  const read=async ({role,start,end}:(typeof jobs)[number]):Promise<MechanismObservation<T>[]>=>{
    const visible=numbered.slice(Math.max(0,start-2),Math.min(numbered.length,end+2))
      .map(p=>citations.passages[p.passageId]!)
    const core=new Set(numbered.slice(start,end).map(p=>p.passageId))
    const prompt=[section('roles',[role]),...(start>0||end<numbered.length?[section('batch',{changePassageIds:[...core]})]:[]),
      section('passages',visible),...(document?[sameDocumentSection(document)]:[]),paperPrompts['3-03-observe']].join('\n')
    let observed:T
    try {observed=await ask(prompt,role)}
    catch(error){
      if(!(error instanceof DshTaskInterruption)||!error.retryable)throw error
      return [{role,observed:undefined,traces:[],invalid:true,interruption:error}]
    }
    let hints:ReturnType<typeof parseTraces>
    try {
      hints=parseTraces(extractJsonObject(observed.content),materials,[role],true,
        {visible:new Set(visible.map(p=>p.passageId)),core,passages},document)
    } catch {
      // Reject a malformed envelope for this reader only. A transport failure
      // still propagates, so that the batch can retry the interrupted read.
      return [{role,observed,traces:[],invalid:true}]
    }
    const result:MechanismObservation<T>[]=[{role,observed,...hints}]
    if(hints.traces.length===maxTraceFindingsPerBatch && end-start>1){
      // Reaching a response limit is evidence that this part may be
      // incomplete. Split its core, keep all validated parent hints, and
      // retain global passage IDs and adjacent context in the subreads.
      const mid=Math.floor((start+end)/2)
      result.push(...await collectBatches([{role,start,end:mid},{role,start:mid,end}],read))
    }
    return result
  }
  return collectBatches(jobs,read)
}

// The document route and an auto-plan expansion compare the same public
// intervention contract. The actual component author cannot decide that
// its own proposal is distinct.
export interface ControlEffectView {
  target:string;role:MechanismName;hook?:string|undefined;state?:string|undefined;
  intervention?:string|undefined;effect?:string|undefined;quotes:string[]
}
type ControlEffectDecision={index:number;verdict:'uncertain'} |
  {index:number;verdict:'covered';peer:string;action:string} |
  {index:number;verdict:'distinct';quote:string;lost:string;preserved:string}

export function controlEffectPrompt(existing:readonly ControlEffectView[],proposed:readonly ControlEffectView[]) {
  return [section('existing_controls',existing),section('proposed_controls',proposed),paperPrompts['3-03-effects']].join('\n')
}

export function readControlEffectDecision(value:unknown,index:number,item:ControlEffectView,
    peers:readonly ControlEffectView[]):ControlEffectDecision {
  const row=object(value)
  assert(row.index===index,'use the zero-based proposed_controls index in order')
  if(row.verdict==='uncertain'){
    object(row,['index','verdict'])
    return {index,verdict:'uncertain'}
  }
  if(row.verdict==='covered'){
    const {peer,action}=object(row,['index','verdict','peer','action'])
    const other=peers.find(m=>m.target===peer)
    const match=text(action,'covering intervention',600)
    assert(other&&match.trim().length>=4&&other.intervention?.includes(match),
      'covered requires a retained peer target and an exact excerpt of its intervention, not its state')
    return {index,verdict:'covered',peer:other.target,action:match}
  }
  const {verdict,quote,lost,preserved}=object(row,['index','verdict','quote','lost','preserved'])
  assert(verdict==='distinct','verdict must be distinct, covered or uncertain')
  const cited=text(quote,'effect quote',1200),loss=text(lost,'lost',400),remaining=text(preserved,'preserved',400)
  assert(cited.trim().length>=8&&item.quotes.some(q=>q.includes(cited)),
    'cite the proposed intervention verbatim from its own quote')
  const delta=normalizeAction(loss),rest=normalizeAction(remaining)
  assert(delta.length>=6&&rest.length>=6&&delta!==rest,'describe the lost and preserved behavior separately')
  return {index,verdict,quote:cited,lost:loss,preserved:remaining}
}

// A different quote or name is not evidence of a different host effect.
// Do not show the independent reader the author's explanation of why the
// split should pass. It cannot edit controls, code, or previously kept rows.
export async function reviewNewControlEffects(analysis:DocumentAnalysis,retained:ReadonlySet<string>,
    ask:(prompt:string)=>Promise<string>):Promise<DocumentAnalysis> {
  const active=analysis.mechanisms.filter(m=>m.status==='supported')
  const unreviewed=active.filter(m=>m.separation && !retained.has(mechanismTarget(m)))
  if(!unreviewed.length)return analysis
  const proposed=unreviewed.slice(0,additionalActionsPerBatch)
  const kept=active.filter(m=>!unreviewed.includes(m))
  const view=(m:MechanismAssessment):ControlEffectView=>({target:mechanismTarget(m),role:m.role,hook:m.hook,
    state:m.state,intervention:m.intervention,effect:m.observableEffect,quotes:m.evidence.map(r=>r.quote)})
  const prompt=controlEffectPrompt(kept.map(view),proposed.map(view))
  const reject=(held:Map<MechanismAssessment,string>)=>held.size ? {...analysis,
    mechanisms:analysis.mechanisms.filter(m=>!held.has(m)),
    evidenceDowngrades:[...analysis.evidenceDowngrades??[],...[...held].map(([m,why])=>
      mechanismTarget(m)+' effect review: '+why)]} : analysis
  const held=new Map<MechanismAssessment,string>()
  const distinct=new Set<MechanismAssessment>()
  const finish=()=>{
    const reviewed=reject(held)
    if(unreviewed.length<=proposed.length)return reviewed
    const nextRetained=new Set([...retained,...[...distinct].map(mechanismTarget)])
    return reviewNewControlEffects(reviewed,nextRetained,ask)
  }
  let retry=''
  for(let attempt=0;;attempt++){
    let reply:string
    try{reply=await ask(prompt+retry)}
    catch(error){
      if(!(error instanceof DshTaskInterruption)||!error.retryable)throw error
      // An interrupted independent reader cannot prove new effects.
      // Preserve prior decisions, and record the scope still needing review.
      for(const item of unreviewed)if(!distinct.has(item)&&!held.has(item))
        held.set(item,'interrupted '+error.kind)
      return reject(held)
    }
    try{
      const {decisions}=object(extractJsonObject(reply),['decisions'])
      assert(Array.isArray(decisions) && decisions.length===proposed.length,'one decision for each proposed control')
      const errors:{index:number;error:string}[]=[]
      for(const [i,item] of proposed.entries()){
        if(held.has(item) || distinct.has(item))continue
        try{
          const verdict=readControlEffectDecision(decisions[i],i,view(item),[...kept,...proposed.slice(0,i).filter(m=>distinct.has(m))].map(view))
          if(verdict.verdict==='distinct')distinct.add(item)
          else held.set(item,verdict.verdict==='covered'?'covered by '+verdict.peer:verdict.verdict)
        }catch(error){errors.push({index:i,error:String(error).slice(0,300)})}
      }
      if(errors.length) {
        retry='\n'+section('validation',{errors})
        if(!attempt)continue
        for(const {index} of errors)held.set(proposed[index]!,'unverified response')
      }
      return finish()
    }catch(error){
      if(attempt){
        for(const m of proposed)if(!distinct.has(m) && !held.has(m))held.set(m,'unverified response')
        return finish()
      }
      retry='\n'+section('validation',{error:String(error).slice(0,300)})
    }
  }
}

/** 数据：PDF、任务及反馈；算法：先形成四维证据表，再逐维生成独立制品，复用已有草稿与 Entry 准入。 */
export async function researchDocumentMechanisms(draft: EntryAddDraft, input: PaperInput, resumeTarget?: string,
  expand=false,reading?:MechanismReading,revision?:import('./entry-add-auto.js').PluginRevision) {
  if(revision)assert(resumeTarget===revision.id && !expand && !reading,'expected only the supplied implementation')
  if(input.ruleSupplement)input={...input,materials:mechanismMaterials(input.materials,input.ruleSupplement)}
  const settings = await loadSettings(), materials = input.materials, logger = new my_logger('document_mechanisms')
  const usage: Array<{stage: string; usage: ModelUsage}> = []
  const parent = draft.parentDraftId ? await (await import('./entry-add-draft.js')).loadEntryAddDraft(draft.parentDraftId) : undefined
  const parentFiles = [parent?.input].flat(16) as Array<PluginFiles | undefined>
  const parentMechFile = parentFiles.find(f => f?.filename === 'mechanisms.json')?.content
  const parentAnalysis: PreviousAnalysis | undefined = parentMechFile ? JSON.parse(parentMechFile) : undefined

  let analysis: DocumentAnalysis | undefined
  let readingRecord: {session:AuthorSession;sources:string[];selected:string[];traces:ReturnType<typeof readControlTraces>;batchItem?:number}|undefined
  assert(!reading || input.reviseRole && !resumeTarget,'source reading requires a role assessment')
  if (input.reviseRole) assert(parentAnalysis, 'role revision requires a previous analysis')
  const previous=parentAnalysis && previousAssessments(parentAnalysis)
  const priorAnalysis=previous && input.reviseRole ? parseDocumentAnalysis(previous,materials) : undefined
  if(expand) {
    assert(input.reviseRole && priorAnalysis && !resumeTarget,'--expand requires --role on a mechanism draft')
    const peers=priorAnalysis.mechanisms.filter(m=>m.role===input.reviseRole)
    assert(peers[0]?.status==='supported' && remainingTargetSlots(priorAnalysis)>0,
      'use --expand for a supported role with a remaining function slot')
  }
  const {autoReceipt, produceAutoTargets} = await import('./entry-add-auto.js')
  if (resumeTarget) {
    assert(parent && parentAnalysis && priorAnalysis && input.reviseRole,
      'missing mechanism retry target')
    const prior = mechanismForTarget(parentAnalysis.mechanisms,resumeTarget,input.reviseRole)
    assert(prior && (prior.outcome === 'failed' || prior.outcome === 'generated') &&
      autoReceipt(parent)?.outcomes.some(o => o.id === resumeTarget && o.outcome === prior.outcome && o.entryId === prior.entryId),
    'mechanism retry requires an exact reviewed target and matching receipt')
    // The generation error is diagnostic data for 4-05, never source evidence for 3-03.
    analysis = priorAnalysis
    if (parentAnalysis.evidenceDowngrades) analysis.evidenceDowngrades = parentAnalysis.evidenceDowngrades
  } else {
    const reviseMode = previous ? mechanismRevision(priorAnalysis ?? previous,input.reviseRole) : null
    const originals=materials.filter(m=>!m.referenceOnly)
    const roles=input.reviseRole?[input.reviseRole]:mechanismNames
    let traces:ReturnType<typeof readControlTraces>=[]
    const interruptedReadings:string[]=[]
    const citations=controlCitations(originals)
    const traceDocument=reviewedTraceDocument(originals,input.ruleSupplement)
    const {spans}=citations
    if(reading){
      // The source observation retains its recorded model. This mapping
      // uses the current model under the same explicit DSH Profile.
      traces=restoreMechanismReading(reading,originals,input.reviseRole!,{profile:settings.profile},input.ruleSupplement)
      readingRecord={session:reading.session,sources:originals.map(m=>m.sha256),selected:reading.selected,traces,
        ...(reading.batchItem===undefined?{}:{batchItem:reading.batchItem})}
    } else if (originals.length && (input.reviseRole || new Set(spans.map(s=>s.quote)).size>=2)) {
      const readings=await observeMechanismRoles(originals,roles,prompt=>callDshAuthor('3-03-observe',prompt,settings),input.ruleSupplement)
      const unfinished=readings.filter(reading=>'interruption' in reading)
      if(unfinished.length===readings.length && unfinished[0])throw unfinished[0].interruption
      for (const reading of readings) {
        if(reading.observed)usage.push({stage:'analysis-observe',usage:reading.observed.usage})
        if('interruption' in reading)interruptedReadings.push(reading.role+' observation incomplete: '+reading.interruption.kind)
        if(reading.invalid)logger.warning('analysis_trace_invalid',{draftId:draft.draftId,role:reading.role})
      }
      traces=[...new Map(readings.flatMap(r=>r.traces).map(trace=>
        [JSON.stringify([trace.role,trace.whenId,trace.changeId,trace.change]),trace])).values()]
    }
    const initialTraces=roles.flatMap(role=>traces.filter(trace=>trace.role===role).slice(0,additionalActionsPerBatch))
    const sourceScope=(hints:typeof traces)=>{
      const {passages,cite}=controlMappingScope(citations,hints)
      return {cite,sourceContext:[
      section('host_contract',{hookRoots:mechanismHooks, allowedReplacements:mechanismPlugins}),
      paperPrompts['4-05-signals'],
      section('materials',{documents:originals.map(({name,text},i)=>({source:i+1,name,truncated:text.length>90000})),passages}),
      ...(traceDocument?[sameDocumentSection(traceDocument)]:[]),
      ]}
    }
    const {sourceContext,cite}=sourceScope(initialTraces)
    const analysisPrompt = [
      section('request',{query:draft.query, feedback:draft.feedback, reviseMode,
        ...(input.ruleSupplement?{supplementSha256:materials[1]!.sha256}:{})}),
      ...(initialTraces.length?[section('source_traces',groupControlTraces(initialTraces))]:[]),
      ...sourceContext, mechanismAssessmentRules(input.reviseRole),
    ].join('\n')
    logger.info('analyzing', {draftId: draft.draftId, documents: materials.length})
    const parseResponse=(content:string, downgrade=false, rejected?:RejectedSplit[])=>{
      const body=extractJsonObject(content)
      return priorAnalysis && input.reviseRole ?
        readRoleRevision(body,materials,priorAnalysis,input.reviseRole,downgrade,rejected,cite) :
        parseDocumentAnalysis(body,materials,{downgradeUnverifiedEvidence:downgrade,checkActions:'all',proposal:{cite},...(rejected?{rejected}:{})})
    }
    let prompt = analysisPrompt
    const rejected:RejectedSplit[]=[]
    if(expand)analysis=priorAnalysis
    for (let attempt = 0; !expand && attempt < 2; attempt++) {
      let analyzed:Awaited<ReturnType<typeof callDshAuthor>>
      try{analyzed=await callDshAuthor('3-03',prompt,settings)}
      catch(error){
        if(!analysis||!(error instanceof DshTaskInterruption)||!error.retryable)throw error
        analysis={...analysis,evidenceDowngrades:[...analysis.evidenceDowngrades??[],
          ...rejected.map(issue=>issue.role+' split review incomplete: '+issue.error)]}
        break
      }
      usage.push({stage: attempt ? 'analysis-repair' : 'analysis', usage: analyzed.usage})
      if(analysis && rejected.length) {
        analysis=repairControlSplits(analysis,materials,rejected,analyzed.content,cite)
        break
      }
      try {
        analysis=parseResponse(analyzed.content,false,attempt?undefined:rejected)
        if(!rejected.length)break
        const verified=analysis.mechanisms.filter(m=>m.status==='supported')
          .map(({role,intervention,observableEffect,evidence,replaces})=>({role,intervention,observableEffect,first:evidence[0],replaces}))
        prompt=[analysisPrompt,section('split_review',{verified,rejected}),
          paperPrompts['3-03-splits']].join('\n')
      }
      catch (error) {
        rejected.length=0
        if (attempt) {
          // 最终尝试：只丢弃无法逐字核对的引文并降级对应维度，保留其余已核对维度；结构错误仍抛出。
          analysis = parseResponse(analyzed.content,true)
          logger.warning('analysis_evidence_downgraded', {draftId: draft.draftId, downgrades: analysis.evidenceDowngrades?.length ?? 0})
          break
        }
        logger.warning('analysis_repair', {draftId: draft.draftId, reason: error instanceof Error ? error.message : String(error)})
        prompt = [analysisPrompt,section('validation',{error:String(error),previous:analyzed.content}),
          paperPrompts['3-03-retry']].join('\n')
      }
    }
    assert(analysis,'missing verified document analysis')
    if(interruptedReadings.length)analysis={...analysis,evidenceDowngrades:[...analysis.evidenceDowngrades??[],...interruptedReadings]}
    // Revisit each batch of unclaimed source actions. A role initially
    // unsupported can gain its primary from a later source window. Once it
    // has a primary, additional actions must be independently disableable.
    for(const role of roles) {
      const {batches,explicitRevisit}=mechanismReviewBatches(analysis,role,traces,expand)
      for(const batch of batches){
        const room=Math.min(additionalActionsPerBatch,remainingTargetSlots(analysis))
        if(room<=0)break
        const unclaimed=remainingControlTraces(analysis,role,batch)
        if(!explicitRevisit&&!unclaimed.length)continue
        const hints=unclaimed.length?unclaimed:batch
        const local=sourceScope(hints)
        const accepted=analysis.mechanisms.filter(m=>m.status==='supported')
        const supported=accepted.some(m=>m.role===role)
        const previousGap=analysis.mechanisms.find(m=>m.role===role && m.status==='unsupported')?.reason
        const proposal=supported?
          [section('request',{query:draft.query,feedback:draft.feedback,targetRole:role,room}),
            section('accepted',accepted),section('source_traces',groupControlTraces(hints)),
            section('response_contract',{roles:[role],rootFields:['mechanisms']}),
            ...local.sourceContext,paperPrompts['3-03-additional']].join('\n'):
          [section('request',{query:draft.query,feedback:draft.feedback,reviseMode:mechanismRevision(analysis,role),
            ...(previousGap?{previousGap:previousGap.slice(0,1000)}:{})}),
            section('source_traces',groupControlTraces(hints)),...local.sourceContext,mechanismAssessmentRules(role)].join('\n')
        const reviewed=await reviewAdditionalControls({analysis,materials,role,cite:local.cite,proposal,supported},async(message,retry)=>{
          const result=await callDshAuthor('3-03',message,settings)
          usage.push({stage:retry?'analysis-additional-repair':'analysis-additional',usage:result.usage})
          return result.content
        })
        analysis=reviewed.analysis
        if(reviewed.interrupted)break
      }
    }
    const kept=new Set((priorAnalysis?.mechanisms??[]).filter(m=>m.status==='supported' &&
      (expand || m.role!==input.reviseRole)).map(mechanismTarget))
    analysis=await reviewNewControlEffects(analysis,kept,async prompt=>{
      const response=await callDshAuthor('3-03-effects',prompt,settings)
      usage.push({stage:'analysis-effects',usage:response.usage})
      return response.content
    })
  }
  assert(analysis, 'missing verified document analysis')
  const verifiedAnalysis = analysis

  const plan = mechanismRoutingPlan(verifiedAnalysis.mechanisms, input)
  if (resumeTarget) assert(parent && snapshotDigest(plan) === snapshotDigest(autoReceipt(parent)?.routingPlan),
    'mechanism plan changed, use --role to reassess the source')
  const retained=expand && parent ? autoReceipt(parent)?.routingPlan.items : undefined
  if(expand) {
    assert(retained,'missing approved routing plan')
    for(const previous of retained)assert.deepEqual(plan.items.find(item=>item.id===previous.id),previous,
      'additional action changed a previous target')
  }
  const changed = retained ? new Set(plan.items.filter(item=>!retained.some(r=>r.id===item.id)).map(item=>item.id)) :
    resumeTarget ? new Set([resumeTarget]) :
    input.reviseRole ? new Set(plan.items.filter(item=>item.role===input.reviseRole).map(item=>item.id)) : undefined
  const generated = await produceAutoTargets(draft, input, plan, parent, changed,revision)
  const outcomes = verifiedAnalysis.mechanisms.map((assessment): MechanismOutcome => {
    if (assessment.status === 'unsupported') return assessment.role === input.reviseRole ||
      (input.reviseRole && parentAnalysis?.mechanisms.some(p => p.role === assessment.role && p.outcome === 'blocked'))
      ? {...assessment, outcome:'blocked', error:assessment.reason} : assessment
    const targetId = mechanismTarget(assessment)
    const result = generated.receipt.outcomes.find(o => o.id === targetId)
    assert(result, 'missing mechanism result ' + targetId)
    if (result.outcome === 'generated') {
      assert(result.entryId, 'missing generated mechanism identity')
      return {...assessment, targetId, outcome:'generated', entryId:result.entryId,
        ...(result.precheckWarning ? {precheckWarning:result.precheckWarning} : {})}
    }
    assert(result.reason, 'missing mechanism failure reason')
    return {...assessment, targetId, outcome:'failed', error:result.reason}
  })
  const progress = mechanismProgress(outcomes)
  const report = {...verifiedAnalysis, mechanisms:outcomes}
  if (!plan.items.length) generated.missing.push('没有可核实的宿主机制。查看 mechanisms.json 的四项依据和缺口，再补充原文或反馈。')
  return {...generated, summary:verifiedAnalysis.summary + '。生成 ' + progress.generated + '/' + progress.planned + ' 个机制插件，待独立验收。',
    sources:materials.map(m => ({kind:verifiedAnalysis.documentType === 'paper' ? 'paper' : 'documentation',title:m.name,url:paperMaterialSource(m)})),
    input:[{filename:'mechanisms.json',content:JSON.stringify(report,null,2)},
      ...(readingRecord?[{filename:'mechanism-reading.json',content:JSON.stringify(readingRecord,null,2)}]:[]),...generated.input], usage}
}

function roleId(role: MechanismName) {
  return role.replace(/[A-Z]/g, c => '-' + c.toLowerCase())
}

// Keep the original ID for the primary action. A separate action is identified
// by its verified passage, independent of ordering or model wording.
export function mechanismTarget(row:MechanismAssessment) {
  const id=roleId(row.role)
  return row.separation ? id+'-'+snapshotDigest(row.evidence[0]!).slice(0,12) : id
}

/** Resolve the exact action from the recorded source, never by role alone. */
export function mechanismForTarget(rows:readonly MechanismOutcome[],target:string,role:MechanismName) {
  const matches=rows.filter(row=>row.status==='supported' && row.role===role && mechanismTarget(row)===target)
  const [match]=matches
  assert(matches.length===1 && match && (match.targetId===undefined || match.targetId===target),
    'mechanism target must match exactly one reviewed action')
  return match
}

// The document route restricts selection to plugins. Only supported roles
// become functions. An unsupported role is not a failed delivery obligation.
export function mechanismRoutingPlan(assessments: MechanismAssessment[], input: PaperInput): RoutingPlan {
  const {sources} = routeSources(input)
  const snapshotId = snapshotDigest({mode:'mechanisms',materials:input.materials.map(m => m.sha256)})
  const needs: Need[] = [], items: ProposalItem[] = [], typeAssessments: TypeAssessment[] = []
  for (const row of assessments) {
    if (row.status !== 'supported') continue
    const {hook,state,intervention,observableEffect,role} = row
    assert(hook && state && intervention && observableEffect && row.evidence.length, 'incomplete mechanism ' + role)
    const id = mechanismTarget(row)
    const evidence = row.evidence.map(e => {
      const index = input.materials.findIndex(m => !m.referenceOnly && m.sha256 === e.sha256 && m.text.includes(e.quote))
      assert(index >= 0, 'unknown mechanism source ' + role)
      return {sourceRef:'paper:' + (index + 1),quote:e.quote}
    })
    const primary = evidence[0]!
    needs.push({id,input:state,operation:intervention,output:observableEffect,success:observableEffect,
      constraints:[hook],evidence:primary,...(evidence.length > 1 ? {supplementaryEvidence:evidence.slice(1)} : {})})
    const excluded = {newRefs:[],reuseRefs:[],reason:'本次只提取宿主机制，不选择其他类型。'}
    typeAssessments.push({functionId:id,cli:excluded,mcp:excluded,skill:excluded,
      'dsh-plugin':{newRefs:[role],reuseRefs:[],reason:row.reason.slice(0,1000)}})
    items.push({id,functionIds:[id],type:'dsh-plugin',decision:'generate',role,reason:[row.description,row.reason].join('。').slice(0,2000),evidence,
      binRef:null,reuseRef:null,skill:null,relations:[],declarations:[],gaps:[],
      mechanism:{hook,state,intervention,observableEffect,replaces:row.replaces,
        negativeControl:row.separation ?
          '固定相同输入和宿主状态。只开启本项时，'+row.separation.onlyThis+'。只关闭本项时，'+row.separation.withoutThis :
          '固定相同输入和宿主状态，关闭本机制，核对基线不含本机制引入的行为变化。'},
      capabilities:[{domain:'harness',subdomain:roleId(role),task:id,inputs:[{type:'host-event'}],outputs:[{type:'host-intervention'}],
        database:[],evidence:primary}]})
  }
  if (!items.length) return {schemaVersion:1,needs:[],items:[],bins:[],candidates:[],pending:[],snapshotId,
    sourceDigests:Object.fromEntries([...sources].map(([ref,body]) => [ref,snapshotDigest(body)]))}
  const plan = makeRoutingPlan({schemaVersion:1,items},{needs,sources,candidates:[],bins:[],typeAssessments,snapshotId})
  return {...plan,typeAssessments:assignTypes(typeAssessments,plan.items)}
}
