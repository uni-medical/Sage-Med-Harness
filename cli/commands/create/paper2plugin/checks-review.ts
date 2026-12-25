// LOCKED: false
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import assert from 'node:assert/strict'
import {dirname, join, resolve} from 'node:path'
import {mkdir} from 'node:fs/promises'
import {intakeHash, readIntakeFile, assertIntakePath, withManagedProcessLock} from '../../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {redactInstallDiagnostic} from '../../../core/installer/engine/install-execution.js'
import {defaultUserInventoryRoot} from '../../../core/catalog/user-inventory.js'
import {object, parseUnambiguousJson, text} from '../../metaharness/manifest.js'
import {atomicWrite} from '../../metaharness/store.js'
import {loadSettings} from '../../metaharness/settings.js'
import {callDshAuthor,createReasoningEffort,DshTaskInterruption, type AuthorSession} from './dsh-session.js'
import {checkAuthorEvidence,maxCheckSourceBytes} from './check-preparation.js'
import {extractJsonObject, promptMaterials, type PaperMaterial} from './index.js'
import {checkGenerationPrompts,generateChecksForDraft,lintChecksHostApi, verifyChecksSyntax,type GeneratedChecks} from './checks-gen.js'
import {syntheticSessionEvent} from './tool-contract.js'
import {independentCheckContext} from './module-references.js'

export const correctionLimit = 2
// The receipt is outside the supplied module. Neither a filename nor a source comment
// establishes that the current draft produced these exact bytes.
function provenance(digest: string, file: string, sha256: string) {
  const key = snapshotDigest({acceptance: digest, file: resolve(file), sha256})
  const dir = join(defaultUserInventoryRoot(), 'generated-checks')
  return {dir, path: join(dir, key + '.json'), identity: {acceptance: digest, sha256, key}}
}
type GenerationProof={request:string; result:Omit<GeneratedChecks,'out'|'sha256'>}
export async function recordGeneratedChecks(digest: string, file: string, sha256: string, proof?:GenerationProof) {
  const receipt = provenance(digest, file, sha256)
  await assertIntakePath(receipt.dir)
  await mkdir(receipt.dir, {recursive: true})
  await atomicWrite(receipt.path, JSON.stringify({...receipt.identity,
    ...(proof?{proof,proofSha256:snapshotDigest(proof)}:{})}))
}
async function generatedCheckReceipt(digest:string,file:string,sha256:string) {
  const receipt=provenance(digest,file,sha256)
  const raw=await readIntakeFile(receipt.path,true,128*1024)
  if(!raw)return
  try {
    const row=object(parseUnambiguousJson(raw.toString('utf8')),['acceptance','sha256','key','proof','proofSha256'])
    if(Object.entries(receipt.identity).some(([key,value])=>row[key]!==value))return
    if(row.proof===undefined ? row.proofSha256!==undefined : row.proofSha256!==snapshotDigest(row.proof))return
    return row
  } catch {return}
}
export async function canCorrectChecks(digest: string, file: string, sha256: string, frozen: boolean) {
  if (frozen) return false
  return Boolean(await generatedCheckReceipt(digest,file,sha256))
}

async function savedGeneration(raw:unknown,request:string,draftId:string,profile:string,model:string,directory:string) {
  const proof=object(raw,['request','result'])
  if(proof.request!==request)return
  const result=object(proof.result,['draftId','roles','usage','sessions','revised'])
  assert(result.draftId===draftId && Array.isArray(result.roles) && result.roles.length>0 &&
    result.roles.every(role=>typeof role==='string' && role.length>0 && role.length<=80) &&
    new Set(result.roles).size===result.roles.length && typeof result.revised==='boolean' &&
    Array.isArray(result.sessions) && result.sessions.length>0 && result.sessions.length<=64,
    'invalid generated checks author receipt')
  await checkAuthorEvidence(result.sessions,result.usage,profile,model,directory)
  return result as unknown as GenerationProof['result']
}

// The output and its existing provenance form a resumable preparation
// step. A broken caller can recover the exact completed authoring receipt
// without another model request. Different source, feedback, author
// configuration or output bytes must go through normal authoring again.
export async function prepareGeneratedChecks(digest:string,draft:Parameters<typeof generateChecksForDraft>[0],
    file:string,revision?:Parameters<typeof generateChecksForDraft>[2]) {
  const entries=(draft.receipt as {entries?:Array<{type?:string}>}|undefined)?.entries
  if(!entries?.some(entry=>entry?.type==='dsh-plugin')) {
    const generated=await generateChecksForDraft(draft,file,revision)
    await recordGeneratedChecks(digest,generated.out,generated.sha256)
    return generated
  }
  const out=resolve(file)
  const settings=await loadSettings()
  const request=snapshotDigest({draftId:draft.draftId,profile:settings.profile,model:settings.model,
    reasoning:createReasoningEffort(settings.model,process.env.DSH_MED_CREATE_REASONING)??null,
    maxTokens:settings.maxTokens,contextWindow:settings.contextWindow??null,
    prompts:checkGenerationPrompts,
    ...(revision?{previous:intakeHash(revision.previous),feedback:revision.feedback,replaceUnapproved:revision.replaceUnapproved===true}:{})})
  const lock=join(defaultUserInventoryRoot(),'generated-checks','output-'+snapshotDigest(out)+'.lock')
  return withManagedProcessLock(lock,async owned=>{
    const bytes=await readIntakeFile(out,true,maxCheckSourceBytes)
    if(bytes) {
      const sha256=intakeHash(bytes)
      const receipt=await generatedCheckReceipt(digest,out,sha256)
      if(receipt?.proof!==undefined) {
        const saved=await savedGeneration(receipt.proof,request,draft.draftId,settings.profile,settings.model,dirname(out))
        if(saved)return {...saved,out,sha256}
      }
    }
    const generated=await generateChecksForDraft(draft,out,revision)
    const {out:written,sha256,...result}=generated
    assert(written===out,'generated checks output changed')
    await owned()
    assert(intakeHash((await readIntakeFile(written,false,maxCheckSourceBytes))!)===sha256,'generated checks output changed')
    await recordGeneratedChecks(digest,written,sha256,{request,result})
    return generated
  },10000)
}

export interface Dispute {line: number; input: string; expected: string; actual: string; basis: string}
export function validateDispute(value:unknown,checks:string):Dispute {
  const r=object(value,['line','input','expected','actual','basis'])
  const line=r.line
  assert(typeof line==='number' && Number.isSafeInteger(line) && line>0 && checks.split('\n')[line-1]?.trim(),
    'checksDefect.line must identify a nonempty line of numberedFrozenIndependentChecks')
  return {line,input:text(r.input,'checksDefect.input',500),expected:text(r.expected,'checksDefect.expected',500),
    actual:text(r.actual,'checksDefect.actual',500),basis:text(r.basis,'checksDefect.basis',1000)}
}
export function readDispute(value: unknown, checks: string): Dispute | undefined {
  if (!value || typeof value !== 'object') return
  try {return validateDispute(value,checks)} catch {return}
}

interface ReviewRequest {
  entryId: string; role: string; checks: Buffer; failure: string; dispute?: Dispute; materials: PaperMaterial[]
  evidence?:unknown
}
export interface Verdict {
  status: 'accepted' | 'rejected' | 'blocked'; reason: string; previousSha256: string; nextSha256?: string; evidence: string
}
export interface ChecksReview {
  used: number; seen: Set<string>; sessions?: AuthorSession[]
  allowCorrections?:boolean; adjudications?:number
  judge(prompt: string): Promise<unknown>
}
export function newChecksReview(allowCorrections=true): ChecksReview {
  const sessions:AuthorSession[]=[]
  return {used: 0, seen: new Set(), sessions, allowCorrections, adjudications:0, async judge(prompt) {
    const result = await callDshAuthor('5-06',prompt, await loadSettings(),sessions)
    const answer=extractJsonObject(result.content)
    result.session.jsonSha256=snapshotDigest(answer)
    return answer
  }}
}

// Only change the named host invocation, never the assertion, expected data, role
// dispatch or control flow. Broader changes require an explicitly reviewed new file.
const hostEdits = [
  ['ctx.tools.list()', 'ctx.tools.definitions()'],
  ['ctx.tools.definitions.', 'ctx.tools.definitions().'],
  ['ctx.agents.createAgent(', 'ctx.agents.create('],
  ['ctx.sessionQuery.getSession(', 'ctx.sessionQuery.readSession('],
  ['ctx.sessionQuery.read(', 'ctx.sessionQuery.readSession('],
  ['runTask({input:', 'runTask({prompt:'],
] as const

export function hostCheckFailure(checks: string, failure: string) {
  return lintChecksHostApi(checks).length > 0 || failure.includes(syntheticSessionEvent) || /SyntaxError|independent checks must export/.test(failure)
    || hostEdits.some(([bad]) => checks.includes(bad) && failure.includes(bad.replace(/[.()]+$/, '')))
}

export async function reviewChecks(review: ChecksReview, request: ReviewRequest): Promise<{verdict: Verdict; checks?: Buffer} | undefined> {
  const {checks, entryId, role, failure, dispute, materials} = request
  const original = checks.toString('utf8'), previousSha256 = intakeHash(checks)
  const evidence = snapshotDigest({entryId, previousSha256, failure, dispute: dispute ?? null})
  if (review.seen.has(evidence)) return
  review.seen.add(evidence)
  const verdict: Verdict = {status: 'blocked', previousSha256, evidence, reason: '检查勘误额度已用完'}
  if (review.used >= correctionLimit || (review.adjudications??0)>=correctionLimit) return {verdict}
  review.adjudications=(review.adjudications??0)+1
  const lines = original.split('\n')
  try {
    const {numbered,locations}=independentCheckContext(original,failure,dispute?.line)
    const prompt = [
      section('referee_case',{role,failure:failure.slice(0,2000),failureTruncated:failure.length>2000,
        dispute:dispute ?? null,allowCorrection:review.allowCorrections!==false,...locations}),
      section('host_edits_allowlist',hostEdits), section('numbered_checks',numbered),
      paperPrompts['5-02-host-identity'],
      paperPrompts['5-02-probe-tool'],
      paperPrompts['4-05-signals'],
      section('materials',promptMaterials(materials,12000,request.evidence,'review')),paperPrompts['5-06'],
    ].join('\n')
    const answer = object(await review.judge(prompt), ['decision', 'reason', 'line', 'before', 'after'])
    verdict.reason = text(answer.reason, 'review reason', 1200)
    if (answer.decision === 'reject') return {verdict: {...verdict, status: 'rejected'}}
    const {line, before, after} = answer
    if (answer.decision === 'disputed') {
      assert(dispute && line === dispute.line && before === undefined && after === undefined, 'expected the disputed assertion line only')
      return {verdict: {...verdict, reason:'第 ' + dispute.line + ' 行的验收预期有争议，请核实本次输入并另行复核。' + verdict.reason}}
    }
    assert(answer.decision === 'correct' && typeof line === 'number' && Number.isSafeInteger(line) && line > 0 && (!dispute || line === dispute.line), 'invalid review location')
    const current = lines[line - 1]
    assert(typeof before === 'string' && typeof after === 'string' && hostEdits.some(([a,b]) => before === a && after === b), 'requires manual review outside the DSH invocation contract')
    assert(current && current.split(before).length === 2 && !/^\s*(?:\/\/|\*)/.test(current), 'no unique matching check line')
    if(review.allowCorrections===false){
      return {verdict:{...verdict,reason:'第 '+line+' 行的验收预期有争议，请核实本次输入并另行复核。冻结检查的宿主接口勘误：'+verdict.reason}}
    }
    lines[line - 1] = current.replace(before, after)
    const corrected = lines.join('\n')
    await verifyChecksSyntax(corrected)
    const updated = Buffer.from(corrected)
    review.used++
    return {verdict: {...verdict, status: 'accepted', nextSha256: intakeHash(updated)}, checks: updated}
  } catch (error) {
    if(error instanceof DshTaskInterruption && error.retryable){
      // A provider pause gives no verdict. Retry the same frozen check
      // rather than recording a substantive disagreement or consuming it.
      review.seen.delete(evidence)
      review.adjudications--
      throw error
    }
    verdict.reason = '独立裁决或勘误版校验未通过。' + redactInstallDiagnostic(error).slice(0, 500)
    return {verdict}
  }
}
