// LOCKED: false
import assert from 'node:assert/strict'
import {readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {assertIntakePath,intakeHash,readIntakeFile} from '../../../core/shared/fs-lock.js'
import {object,parseUnambiguousJson} from '../../metaharness/manifest.js'
import {redactInstallDiagnostic} from '../../../core/installer/engine/install-execution.js'
import type {TargetAdmission} from '../entry-auto-admission.js'
import {maxRechecks,maxProposals} from './admission-loop.js'

interface ApprovedRepair {initialEntryId:string;initialEntryVersion:string;checksSha256:string}
export interface RepairCarry {
  reportSha256?:string
  entryId:string
  entryVersion:string
  used:number
  registrations:number
  proposals:number
  limit:number
}
export interface PluginReplay {carry:RepairCarry;status:string}

const count=(value:unknown,max:number)=>{
  assert(typeof value==='number' && Number.isSafeInteger(value) && value>=0 && value<=max,'invalid prior repair budget')
  return value
}

// Reopen only the parent report selected by the replay receipt. Diagnostics
// are data for editing the next proposal and cannot change the checks or budget.
export async function carriedProposalFeedback(directory:string,approved:ApprovedRepair,carry:RepairCarry,
  seen=new Set<string>()):Promise<{rejections:string[];adjudications:{status:string;reason:string}[]}> {
  const empty={rejections:[] as string[],adjudications:[] as {status:string;reason:string}[]}
  if(!carry.reportSha256)return empty
  assert(/^[a-f0-9]{64}$/.test(carry.reportSha256),'invalid carried repair digest')
  assert(!seen.has(carry.reportSha256) && seen.size<=maxRechecks,'cyclic carried repair reports')
  seen.add(carry.reportSha256)
  await assertIntakePath(directory)
  for(const name of (await readdir(directory)).filter(name=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/.test(name))){
    const bytes=(await readIntakeFile(join(directory,name),false,16*1024*1024))!
    if(intakeHash(bytes)!==carry.reportSha256)continue
    const prior=object(parseUnambiguousJson(bytes.toString('utf8')))
    assert(prior.schemaVersion===1 && prior.kind==='paper2plugin-repair' && prior.initialEntryId===approved.initialEntryId &&
      prior.initialEntryVersion===approved.initialEntryVersion && prior.checksSha256===approved.checksSha256 &&
      prior.entryId===carry.entryId && prior.ready===false && Array.isArray(prior.rounds),'carried repair changed')
    const pending=prior.rounds.at(-1)
    if(pending?.check || pending?.entryId)return empty
    const rejections=pending?.rejections??[],verdicts=pending?.verdicts??[]
    assert(Array.isArray(rejections) && rejections.length<=carry.proposals &&
      rejections.every((reason:unknown)=>typeof reason==='string'),'invalid carried rejections')
    assert(Array.isArray(verdicts) && verdicts.every(v=>v && v.previousSha256===approved.checksSha256 &&
      ['rejected','blocked'].includes(v.status) && typeof v.reason==='string'),'invalid carried check adjudications')
    let earlier=empty
    if(prior.continuedFrom && prior.actualRechecks===0){
      // A provider interruption can occur before the resumed round receives
      // another proposal. Recover the unresolved diagnostics from that same
      // round's earlier report, following its exact saved digest.
      const previous=object(prior.continuedFrom) as unknown as RepairCarry
      assert(previous.entryId===carry.entryId && previous.entryVersion===carry.entryVersion &&
        count(previous.used,maxRechecks)<=carry.used && count(previous.limit,maxRechecks)>=carry.limit &&
        count(previous.proposals,maxProposals)<=carry.proposals,'carried feedback scope changed')
      earlier=await carriedProposalFeedback(directory,approved,previous,seen)
    }
    const adjudications=[...earlier.adjudications,...verdicts.map(v=>({status:v.status,reason:redactInstallDiagnostic(v.reason).slice(0,600)}))]
    return {rejections:[...new Set([...earlier.rejections,...rejections.map((reason:string)=>redactInstallDiagnostic(reason).slice(0,400))])],
      adjudications:[...new Map(adjudications.map(v=>[JSON.stringify([v.status,v.reason]),v])).values()]}
  }
  assert.fail('carried repair report is unavailable')
}

// An explicit resume actually runs the approved original before invoking
// the repairer. Preserve that charge even if --repair was omitted, the
// original still fails, or the last attempt was a different derivative.
export function chargePluginReplay(replay:PluginReplay):PluginReplay {
  const {carry}=replay
  assert(count(carry.used,maxRechecks)<count(carry.limit,maxRechecks),'Plugin recheck limit reached')
  return {...replay,carry:{...carry,used:carry.used+1,registrations:carry.registrations+1}}
}

// A lock timeout in the shared model quota can stop a proposal before a
// usable reply is recorded. Confirm the pending round and all its rejected
// replies from the actual journal. Its original charged proposal is retained.
export function quotaLockProposalInterruption(report:Record<string,unknown>) {
  if(report.status!=='error'||report.ready!==false||report.retryable!==undefined||
    report.checksDefect||report.checksCorrections!==0||typeof report.reason!=='string'||
    !/^managed writer is busy: [^\r\n]+[\\/]quota\.lock$/.test(report.reason)||!Array.isArray(report.rounds))return false
  const pending=report.rounds.at(-1)
  if(!pending||pending.entryId||pending.check||pending.verdicts?.length||
    !Number.isSafeInteger(pending.proposals)||pending.proposals<1||pending.proposals>maxProposals)return false
  const rejected=pending.proposals-1
  const sessions=pending.sessions??[]
  return Array.isArray(sessions)&&sessions.length===rejected&&
    Array.isArray(pending.rejections??[])&&(pending.rejections??[]).length===rejected&&
    (pending.proposalRetries??0)===rejected
}

// Link by the approved check, input version, latest admission and cumulative
// spent rounds. Never pick the newest file or load code from a repair report.
export async function previousRepair(directory:string,approved:ApprovedRepair,target:TargetAdmission):Promise<PluginReplay> {
  assert(!target.available && target.entryId && target.entryVersion && target.checksSha256===approved.checksSha256,
    'previous Plugin checks changed')
  const replay=target.pluginReplay
  const charged=count(target.verification?.actualRechecks,maxRechecks)
  const expected=target.verification?.repairReportSha256
  assert(expected===undefined || /^[0-9a-f]{64}$/.test(expected),'invalid Plugin repair digest')
  const registrations=count(replay?.carry.registrations??0,charged)
  const entryId=replay?.carry.entryId??target.entryId
  const entryVersion=replay?.carry.entryVersion??target.entryVersion
  assert(entryId.startsWith('dsh-plugin:user/added/') && /^[0-9a-f]{64}$/.test(entryVersion),'invalid Plugin replay identity')
  await assertIntakePath(directory)
  const files=await readdir(directory).catch((error:NodeJS.ErrnoException)=>{
    if(error.code==='ENOENT')return []
    throw error
  })
  let matched:PluginReplay|undefined
  for(const name of files.filter(s=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/.test(s))) {
    const bytes=(await readIntakeFile(join(directory,name),false,16*1024*1024))!
    if(expected && intakeHash(bytes)!==expected)continue
    const prior=object(parseUnambiguousJson(bytes.toString('utf8')))
    if(prior.initialEntryId!==approved.initialEntryId || prior.initialEntryVersion!==approved.initialEntryVersion ||
        prior.checksSha256!==approved.checksSha256 || prior.entryId!==entryId || prior.status==='formal')continue
    assert(prior.schemaVersion===1 && prior.kind==='paper2plugin-repair' && prior.ready===false &&
      typeof prior.status==='string' && Array.isArray(prior.rounds),'invalid previous Plugin report')
    const from=prior.continuedFrom===undefined?undefined:object(prior.continuedFrom)
    const spent=from ? count(from.used,maxRechecks) : 0
    const limit=spent+count(prior.maxRounds,maxRechecks-spent)
    const done=count(prior.actualRechecks,limit-spent)
    if(spent+done+registrations!==charged)continue
    assert(!matched,'ambiguous previous Plugin repair')
    assert(prior.status!=='running' && prior.checksCorrections===0 &&
      (prior.rounds.length===done || prior.rounds.length===done+1),'previous Plugin checks or recheck count changed')
    let proposals=from && !prior.rounds.length ? count(from.proposals,maxProposals) : 0,total=0
    let input=from?.entryId??approved.initialEntryId
    for(const [i,raw] of prior.rounds.entries()){
      const attempt=object(raw)
      const carried=i===0 && from ? count(from.proposals,maxProposals) : 0
      const n=count(attempt.proposals,maxProposals-carried)
      assert(attempt.inputEntryId===input,'previous Plugin input changed')
      total+=n
      if(i<done){
        assert(n && attempt.check && typeof attempt.entryId==='string','missing previous Plugin recheck')
        const check=object(attempt.check)
        assert(check.status==='failed' && typeof check.reportSha256==='string' && /^[0-9a-f]{64}$/.test(check.reportSha256),
          'invalid previous Plugin recheck')
        if(i===done-1)assert(check.entryVersion===entryVersion,'previous Plugin version changed')
        input=attempt.entryId
      } else {
        assert(!attempt.check && !attempt.entryId,'previous pending Plugin proposal changed')
        proposals=n+carried
      }
    }
    assert(input===entryId && total===prior.proposalAttempts && charged<=limit,'previous proposal count changed')
    matched={status:quotaLockProposalInterruption(prior)?'interrupted':prior.status,
      carry:{reportSha256:intakeHash(bytes),entryId,entryVersion,used:charged,registrations,proposals,limit}}
  }
  if(!matched) {
    assert(!expected && charged===registrations && entryId===approved.initialEntryId && entryVersion===approved.initialEntryVersion,
      'missing previous Plugin repair')
    matched={status:'registered',carry:{entryId,entryVersion,used:charged,registrations,proposals:0,limit:maxRechecks}}
  }
  if(replay)assert.deepEqual(matched,replay,'Plugin replay evidence changed')
  return matched
}
