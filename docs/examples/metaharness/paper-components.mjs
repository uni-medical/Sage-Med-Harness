// LOCKED: false
// A local observation of one cohort. Never change the official catalog or either inventory.
import assert from 'node:assert/strict'
import {pythonVerification} from '../../../dist/commands/create/paper-graph.js'
import {dependencyRecovery} from '../../../dist/commands/create/component-status.js'
import {dirname,isAbsolute,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {readIntakeFile} from '../../../dist/core/shared/fs-lock.js'
import {snapshotDigest} from '../../../dist/core/shared/snapshot-digest.js'
import {paperResourceFiles,wheelSourcePath,writePaperResources} from './paper-resources.mjs'
import {readRequiredResources} from '../../../dist/core/catalog/required-resources.js'
import {object,parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {autoReceipt,generatedEntry,targetFiles} from '../../../dist/commands/create/entry-add-auto.js'
import {entryAddAcceptanceDigest,parseEntryAddDraft} from '../../../dist/commands/create/entry-add-draft.js'
import {checkDraft,registrationClaims} from '../../../dist/commands/create/entry-auto-admission.js'
import {flagOnlyConfig,standaloneSkill} from '../../../dist/commands/create/paper2plugin/routing.js'
import {preservesPythonProject} from '../../../dist/commands/create/paper2plugin/python-revision.js'
import {routeSources} from '../../../dist/commands/create/paper2plugin/route-sources.js'
import {buildDeterministicSkillChecks} from '../../../dist/commands/create/paper2plugin/checks-gen.js'
import {caseRevisionFields,isPaperCasePair,maxSkillCaseBytes,parseSkillCases,reviewedPaperPair,standaloneSkillIdentity} from '../../../dist/commands/create/paper2plugin/skill-cases.js'
import {jointPassed} from '../../../dist/commands/create/paper2plugin/joint.js'
import {completedReuse,maxProposals,maxRechecks} from '../../../dist/commands/create/paper2plugin/admission-loop.js'
import {taskExecutionIds,verifyPythonTargets,verifyPythonCheckResult,verifyPaperRequirements,verifyCheckFiles,verifyAuthors,verifyCaseAuthors,verifyCorrectedCases,verifyReusedCheckOrigins} from './paper-batch-checks.mjs'
import {pythonArtifact,pythonSourceManifest} from '../../../dist/commands/create/generated-python-install.js'
import {normalizeUserEntry} from '../../../dist/core/catalog/user-inventory.js'
import {paperInstallRecord,paperInstallSnapshot} from '../../../dist/commands/create/paper-install.js'
import {wheelHashes,wheelLock} from '../../../dist/commands/create/python-wheels.js'
import {assertPaperGraph,assertPaperInstall} from '../../../dist/core/graph/paper-graph-schema.js'
import {approval,checkedView,downstreamTargets,folder,hash,manifest,projection,read,readJobs,validDraft,validHash,validTarget} from './paper-batch-io.mjs'
import {latest} from './paper-batch-report.mjs'
import {candidateFacts,candidateObservations,candidatePath,pythonStartupError} from './paper-candidates.mjs'

function counters(entries) {
  const formal=entries.filter(e=>e.status==='formal').length
  return {total:entries.length,formal,candidate:entries.length-formal}
}

export function observed(node) {
  return {installationStatus:node?.installationStatus,reportSha256:node?.reportSha256,
    missingPythonModules:node?.missingPythonModules,missingResourceRefs:node?.missingResources,
    ...(node?.missingPythonDistribution?{missingPythonDistribution:node.missingPythonDistribution}:{}),
    ...(node?.pythonStartupCondition?{pythonStartupCondition:node.pythonStartupCondition}:{}),
    ...(node?.pythonStartupAnyOf?{pythonStartupAnyOf:true}:{}),
    ...(node?.pythonStartupConfigRefs?{pythonStartupConfigRefs:node.pythonStartupConfigRefs}:{})}
}

export function checkInstallManifest(config,resumed) {
  assertPaperInstall(config)
  assert(!resumed.installationError && config.digest===resumed.installation?.digest &&
    config.draftId===resumed.graph.draftId && config.reviewDigest===resumed.graph.reviewDigest &&
    config.graphDigest===resumed.graph.digest && config.entries.length===resumed.installation.entries &&
    config.entries.length===resumed.graph.nodes.filter(n=>n.origin==='generated' && n.runStatus==='formal').length,
    'invalid paper installation configuration')
}

// Read only content-addressed reports. The CLI output can contain absolute
// inventory paths. They are never followed or copied into the public ledger.
async function evidence(dir,sha,row,status,packages,archive) {
  assert(validHash(sha),'invalid installation report digest')
  const raw=await readIntakeFile(join(dir,'reports',sha+'.json'),false,16*1024*1024)
  assert(hash(raw)===sha,'installation report changed')
  const result=parseUnambiguousJson(raw.toString('utf8'))
  assert(result.kind==='dsh-med-user-entry-install-check' && result.entryId===row.entryId &&
    result.entryVersion===row.version && result.status===status && result.preconditionOnly===false,
    'expected an installation attempt for the same entry')
  // The install engine can fail before emitting a plan. In that case the
  // lock identifies the requested packages only, never a successful install.
  const integrities=result.outcome?.plan?.details?.dependencyIntegrities
  if (archive && status==='passed') {
    assert(validHash(result.receiptSha256),'missing installation receipt')
    const bytes=await readIntakeFile(join(dir,'receipts',result.receiptSha256+'.json'),false,16*1024*1024)
    assert(hash(bytes)===result.receiptSha256,'changed installation receipt')
  }
  if (!packages) {
    assert(!integrities,'unexpected packages on a standard-library entry')
  } else if (status==='passed' || integrities) {
    assert(integrities && snapshotDigest(integrities)===snapshotDigest(packages),'wheel checksums changed')
  }
  assert(typeof result.checkedAt==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(result.checkedAt),
    'invalid check timestamp')
  return result
}

function formalEvidence(node) {
  return node.installationStatus==='formal' && validHash(node.reportSha256) &&
    !node.missingResources?.length && !node.pythonProject?.missing.length
}

// Compare against a corrected declaration only for an explicit flag example
// absent from the frozen code. A real access, an uncertain reference or a
// missing source still requires the original contract and separate review.
function correctedFlags(plan,item,refs,source,modules) {
  const selected=new Set([item.id,...item.requires])
  return refs.filter(name=>{
    const owners=plan.items.filter(t=>selected.has(t.id) && t.requiredResources?.some(r=>r.configRef===name))
    return owners.length && owners.every(t=>flagOnlyConfig(t,name)) &&
      !source.includes(name) && !Object.values(modules).some(code=>code.includes(name))
  })
}

// Rebuild the registration exactly as create build does, including the
// required providers and the optional peers available at registration time.
export function reviewedPython(draft,outcome,graph,missing=[]) {
  const receipt=autoReceipt(draft),plan=receipt.routingPlan
  const item=plan.items.find(t=>t.id===outcome.id)
  assert(item?.type==='cli' && item.decision==='generate','source recheck requires a generated command')
  const entry=generatedEntry(receipt,outcome),materials=targetFiles(draft,outcome)
  assert(outcome.version===snapshotDigest({entry,files:materials}),'changed command artifact')
  const targets=draft.localInventory.targets
  const offset=targets.findIndex(t=>t.id===item.id && t.entryId===outcome.entryId)
  assert(offset>=0,'missing command admission')
  const {sources,probes}=routeSources(draft.paper,plan.candidates)
  const rechecking=draft.buildHistory?.some(build=>build.entryIds.includes(outcome.entryId)) && item.relations.some(r=>r.type==='uses')
  const registered=rechecking ? {outcomes:receipt.outcomes,uses:graph.relations
    .filter(r=>r.from===outcome.entryId && r.type==='uses').map(r=>r.to)} : undefined
  const claims=registrationClaims(plan,item,sources,targets.slice(0,offset),registered)
  const row=normalizeUserEntry({entry,...claims,materials},'paper',graph)
  const {spec,source,modules}=pythonArtifact(row)
  const {project:closure,...command}=spec
  const project=pythonSourceManifest(spec)
  assert(row.id===outcome.entryId && /^[0-9a-f]{40}$/.test(spec.revision),'unbound Python source')
  const {stable_id,...metadata}=entry
  const flags=project.missing.length ? [] : correctedFlags(plan,item,missing,source,modules ?? {})
  const corrected={...item}
  if (flags.length) {
    for (const part of [corrected,metadata]) if (part.requiredResources?.some(r=>flags.includes(r.configRef))) {
      part.requiredResources=part.requiredResources.filter(r=>!flags.includes(r.configRef))
      if (!part.requiredResources.length) delete part.requiredResources
    }
    corrected.declarations=item.declarations.filter(d=>d.kind!=='environment-ref' ||
      !flags.some(k=>d.evidence.quote.split(/[^A-Za-z0-9_]/).includes(k)))
  }
  // When a repository was supplied directly, the selected project also
  // occurs in materials. Compare it separately, like a linked repository.
  // Each remaining project already binds its files by SHA-256.
  const bin=plan.bins.find(b=>b.ref===item.binRef)
  const probe=probes[bin?.probeIndex]
  const frozen=draft.paper.materials.map(m=>{
    if (!closure || !probe || m.repoProbe!==probe || !probe.pythonProjects) return m
    const {[spec.python.path]:selected,...projects}=probe.pythonProjects.projects
    assert(selected && snapshotDigest(selected)===snapshotDigest(project),'unrelated Python source revision')
    return {...m,repoProbe:{...probe,pythonProjects:{projects}}}
  })
  const identity=snapshotDigest({item:corrected,metadata,command,source,needs:plan.needs,materials:frozen})
  return {version:row.version,project,identity,flags}
}

// Bind the fixed task to the original inputs. A rewrite may change its
// examples, never the source material, public contract or frozen assertions.
function reviewedSkillSource(draft,outcome) {
  const receipt=autoReceipt(draft)
  const plan=receipt.routingPlan, item=plan.items.find(t=>t.id===outcome.id)
  const {reviseTarget,...paper}=draft.paper
  assert(item?.type==='skill' && item.decision==='generate' && item.skill &&
    outcome.version===snapshotDigest({entry:generatedEntry(receipt,outcome),files:targetFiles(draft,outcome)}),
    'changed Skill artifact')
  if (outcome.bindings?.length) {
    // For a corrected provider name, freeze the entire consumer plan and
    // each dependency's identity, even when a dependency is optional.
    const bindings=outcome.bindings.map(({tool,...binding})=>binding)
    return {identity:snapshotDigest({paper,needs:plan.needs,item,bindings}),reviseTarget,bindings:outcome.bindings}
  }
  const identity=standaloneSkillIdentity(draft,outcome)
  return {identity,reviseTarget,review:outcome.skillReview,query:draft.query}
}

// A revised snapshot has its own approval. Never attach its success to the old
// command or carry admission from an older version onto the replacement.
function reviewedRevisions(index,resumed,verification,contexts,lineage) {
  const {graph}=resumed
  const draft=parseEntryAddDraft(resumed.draft)
  const digest=entryAddAcceptanceDigest(draft)
  assert(draft.parentDraftId && draft.additionApprovedDigest===digest &&
    graph.reviewDigest===digest && draft.status==='produced','unapproved revision')
  const receipt=autoReceipt(draft), replacements=new Map()
  const skillRevision=verification.checks.every(c=>graph.nodes.some(n=>
    n.entryId===c.entryId && n.componentType==='skill'))
  assert(receipt,'missing reviewed plan')
  if (!skillRevision) {
    const revised=new Set(verification.checks.map(c=>c.entryId))
    assert(receipt.outcomes.length===graph.nodes.length && graph.nodes.every(n=>{
      if (revised.has(n.entryId)) return true
      const prior=index.get(n.entryId)
      const peer=receipt.outcomes.find(o=>o.id===n.targetId && o.entryId===n.entryId)
      return prior?.draftId===draft.parentDraftId && prior.status==='formal' && n.runStatus==='formal' &&
        prior.version===n.version && prior.artifactVersion===peer?.version
    }),'partial revision evidence')
  }
  for (const {entryId} of verification.checks) {
    const outcome=receipt.outcomes.find(o=>o.entryId===entryId)
    const node=graph.nodes.find(n=>n.entryId===entryId)
    assert(outcome?.outcome==='generated' && !index.has(entryId) && !replacements.has(entryId) &&
      node?.targetId===outcome.id && node.runStatus==='formal','duplicate or incomplete revision')
    const origin=lineage.get(entryId)?.origin ?? draft.parentDraftId
    const parents=[...index.values()].filter(row=>row.draftId===origin && row.targetId===outcome.id)
    const parent=parents[0]
    assert(parents.length===1 && parent.type===(skillRevision?'skill':'cli') && parent.status==='candidate' && !parent.installation &&
      parent.reviewDigest!==digest && !parent.revisionOf,'unknown or already admitted revision parent')
    const facts=contexts.get(parent.entryId)
    const previous=facts?.revisionSource
    if (skillRevision) {
      const source=reviewedSkillSource(draft,outcome)
      assert(previous?.identity===source.identity,'revised Skill changed contract or source')
      if (source.bindings) {
        const changes=source.bindings.filter((b,i)=>b.tool!==previous.bindings[i].tool)
        const selected=receipt.outcomes.find(o=>o.id===source.reviseTarget)
        assert(parent.initial.installationStatus==='formal' && selected?.outcome==='reuse' &&
          changes.length===1 && changes[0].required && changes[0].entryId.startsWith('mcp:') &&
          changes[0].entryId===selected.entryId && changes[0].version===selected.version &&
          changes[0].tool===selected.tool && previous.bindings.some(b=>
            b.ref===changes[0].ref && facts.tools.includes(b.tool)),'unrelated tool revision')
      } else assert(source.query===previous.query && source.reviseTarget===parent.targetId && !parent.initial.installationStatus,
        'unrelated fixed task revision')
    } else {
      const current=reviewedPython(draft,outcome,graph)
      assert(previous && previous.version===parent.version && previous.identity===current.identity &&
        current.version===node.version && !current.project.missing.length &&
        snapshotDigest(current.project)===snapshotDigest(node.pythonProject),'revision changed the source or function contract')
      if (previous.flags.length) assert(snapshotDigest(current.project)===snapshotDigest(previous.project) &&
        previous.flags.length===parent.initial.missingResourceRefs.length,
        'resource revision changed source files or left unresolved settings')
      assert(preservesPythonProject(previous.project,current.project),
        'revision dropped or changed a reviewed Python file or declaration')
    }
    const {entryId:originalEntryId,draftId,reviewDigest,version,artifactVersion,recheck,...rest}=parent
    replacements.set(entryId,{...rest,entryId,originalEntryId,reviewDigest:digest,draftId:draft.draftId,
      version:node.version,artifactVersion:outcome.version,
      revisionOf:{draftId,reviewDigest,version,artifactVersion,...(recheck?{recheck}:{})}})
  }
  return replacements
}

// Reuse the same reviewed draft, frozen script and required bindings at each
// gate. A later install is not sufficient evidence for a failed task or host.
function reviewedSkill(resumed,row,sha) {
  const draft=parseEntryAddDraft(resumed.draft)
  const receipt=autoReceipt(draft)
  const target=receipt?.outcomes.find(o=>o.id===row.targetId)
  assert(draft.status==='produced' && draft.draftId===row.draftId && draft.additionApprovedDigest===row.reviewDigest &&
    entryAddAcceptanceDigest(draft)===row.reviewDigest && target?.outcome==='generated' &&
    target.entryId===row.entryId && target.version===row.artifactVersion && row.type==='skill' &&
    resumed.admissions.some(a=>a.id===target.id && a.available===true && a.entryId===row.entryId && a.checksSha256===sha),
    'unapproved Skill admission')
  const {input,receipt:{entries}}=checkDraft(draft,target)
  assert(sha===hash(buildDeterministicSkillChecks([entries[0].name.trim()],input)),'reviewed Skill check changed')
  return target
}

// Follow only revisions that were actually rechecked. An initial input
// redesign precedes the first run and is separate from the repair budget.
// All intermediate snapshots stay in the private recheck archive.
export async function taskRevisionChain(final,test,load) {
  const {target,entryId,replay}=test
  const origin=replay?.parentDraftId
  // A direct parent already identifies the original target. When an
  // automatic repair supplies history, verify it even for a single child.
  if (!origin || origin===final.parentDraftId && !Object.hasOwn(replay,'history')) return
  const {history:recordedHistory,proposal}=replay
  const stopped=replay.reconfirmation?.interruptedSha256&&recordedHistory?.at(-1)?.caseAudit?.status==='unresolved'
    ?recordedHistory.at(-1):undefined
  const history=stopped?recordedHistory.slice(0,-1):recordedHistory
  assert(validDraft(origin) && replay.draftId===final.draftId && replay.entryId===entryId &&
    replay.target===target && Array.isArray(recordedHistory) && recordedHistory.length===replay.rechecks+1 &&
    recordedHistory.length<=maxRechecks+1 && history[0]?.action==='initial' &&
    history.at(-1).draftId===final.draftId && history.at(-1).sessionId===replay.checks?.[0]?.sessionId &&
    history.at(-1).action!=='execute','incomplete task revision history')
  const executed=taskExecutionIds(recordedHistory)
  const reused=replay.reconfirmation?.reusedExecutionSessionId
  if(stopped)assert(stopped.action==='confirm'&&stopped.draftId===final.draftId&&!stopped.feedback&&
    !stopped.differences.length&&validHash(replay.reconfirmation.interruptedSha256),'invalid stopped confirmation')
  if(reused)assert(stopped?.sessionId===reused&&replay.checks?.[1]?.sessionId===reused&&executed.has(reused),
    'reused confirmation is not the recorded blind execution')
  else assert(!executed.has(replay.checks?.[1]?.sessionId),'repeated execution in task history')
  if (replay.checks?.[1]) executed.add(replay.checks[1].sessionId)
  const path=[origin]
  if (history[0].draftId!==origin) {
    assert(replay.original===false && !proposal?.previousSha256 && proposal?.probeRevision?.reason==='inputIssue' &&
      proposal.probeRevision.parentDraftId===origin && proposal.sourceDraftId===history[0].draftId,
      'unbound probe revision')
    assert(Array.isArray(proposal.sessions) && proposal.sessions.length>=3,'missing DSH input revision')
    verifyCaseAuthors(proposal,executed,true)
    path.push(history[0].draftId)
  }
  for (let i=1;i<history.length;i++) {
    const run=history[i],before=history[i-1]
    if (run.action!=='revise') {
      assert(['execute','confirm'].includes(run.action) && run.draftId===before.draftId,'unexpected task attempt')
      continue
    }
    assert(['plan','implementation'].includes(before.review?.cause) &&
      Array.isArray(before.proposals) && before.proposals.length<=maxProposals && before.proposals.at(-1)===run.draftId &&
      Array.isArray(before.sessions) && before.sessions.length>=3,'missing DSH revision proposal')
    verifyAuthors(before.sessions,executed,before.review.cause==='plan' ?
      ['5-04','3-02-steps','4-02','4-03'] : ['5-04','4-02','4-03'])
    path.push(run.draftId)
  }
  assert(path.every(validDraft) && new Set(path).size===path.length && path.at(-2)===final.parentDraftId,
    'broken task revision path')
  let identity,firstReview
  for (let i=1;i<path.length;i++) {
    const draft=parseEntryAddDraft(i===path.length-1 ? final : await load(path[i]))
    const outcome=autoReceipt(draft)?.outcomes.find(o=>o.id===target)
    assert(draft.draftId===path[i] && draft.parentDraftId===path[i-1] && draft.query===final.query &&
      draft.status==='produced' && draft.paper.reviseTarget===target && outcome?.outcome==='generated' &&
      outcome.skillReview && !outcome.bindings?.length && (i!==path.length-1 || outcome.entryId===entryId),
      'unrelated task revision')
    const source=reviewedSkillSource(draft,outcome)
    identity??=source.identity
    assert(identity===source.identity,'intermediate Skill changed contract or source')
    if (path[i]===history[0].draftId) firstReview=source.review
  }
  return {origin,firstReview}
}

export function taskCaseReview(facts,revision,review,replay,casesSha256,correction) {
  const first=!facts.cases, proposal=replay?.proposal
  if (first) {
    assert(['same-assertions','oracle-unclear'].includes(facts.caseIssue) &&
      replay?.original===false && proposal?.casesSha256===casesSha256 && !proposal.previousSha256 &&
      (proposal.status==='consistent' && ([1,2].includes(proposal.computations) ||
       proposal.mode==='source-rules'&&proposal.computations===0) ||
       proposal.status==='corrected' && correction),'first pair must have independent agreement')
    if (proposal.status==='consistent') return review
  } else if (!correction) {
    assert(replay?.original===true && facts.cases.sha256===casesSha256,'frozen cases changed')
    return revision ? facts.revisionSource.review : review
  }
  const {previous,next,sourceDraftId,audit}=correction
  assert(replay?.original===false && proposal?.status==='corrected' &&
    proposal.casesSha256===casesSha256 && hash(next)===casesSha256 &&
    sourceDraftId && proposal.sourceDraftId===sourceDraftId && audit?.sourceDraftId===sourceDraftId &&
    audit.status==='consistent' && audit.casesSha256===casesSha256,'unbound replacement cases')
  const cases=parseSkillCases(next.toString('utf8'))
  if (first) {
    assert(!previous && Array.isArray(proposal.disputed) && proposal.disputed.length &&
      proposal.disputed.every(k=>Object.hasOwn(cases.expected[0],k)),'missing original disagreement')
  } else {
    assert(proposal.previousSha256===facts.cases.sha256 && hash(previous)===proposal.previousSha256 &&
      proposal.previousSha256!==casesSha256 && validHash(proposal.feedbackSha256),'unbound replacement cases')
    assert.deepEqual(proposal.disputed,caseRevisionFields(parseSkillCases(previous.toString('utf8')),cases))
  }
  verifyCorrectedCases(proposal,audit,cases,replay.checks.map(c=>c.sessionId),first)
  return first ? review : correction.review
}

async function reviewedTasks(dir,index,resumed,verification,contexts,approvedChecks,revisions,batch,lineage) {
  const tasks=new Map()
  assert(batch.draftId===resumed.graph.draftId && batch.reviewDigest===resumed.graph.reviewDigest &&
    Array.isArray(batch.checks) && batch.checks.length,'unbound task checks')
  for (const test of batch.checks) {
    const {target,entryId,sha256,casesSha256,replay}=test
    const revision=revisions.get(entryId)
    const row=revision ?? index.get(entryId)
    const parentId=revision?.originalEntryId ?? entryId
    const facts=contexts.get(parentId)
    if (revision) assert(replay?.parentEntryId===parentId && replay.parentDraftId===revision.revisionOf.draftId &&
      facts?.revisionSource?.review && !approvedChecks.has(parentId),'unbound parent task or already checked')
    const ruleMode=test.caseReview?.mode==='source-rules'
    const qualification=test.caseAudit??(ruleMode?test.caseReview:undefined)
    assert(row?.targetId===target && test.mode==='task' && test.taskPassed===true && qualification?.status==='consistent' &&
      validHash(casesSha256) && validHash(sha256) && facts?.caseIssue && !row.initial.installationStatus &&
      !tasks.has(entryId) && verification.checks.some(c=>c.entryId===entryId) &&
      (!approvedChecks.has(entryId) || approvedChecks.get(entryId)===sha256),'invalid task recheck')
    const outcome=reviewedSkill(resumed,row,sha256)
    assert(replay?.audit==='consistent' && replay.casesSha256===casesSha256 &&
      (!Object.hasOwn(qualification,'casesSha256') || qualification.casesSha256===casesSha256),
      'archived audit disagrees with the frozen task')
    await verifyCheckFiles(dir,test)
    const bytes=await readIntakeFile(join(dir,'checks',target+'.cases.json'),false,maxSkillCaseBytes)
    const frozen=parseSkillCases(bytes.toString('utf8'))
    assert(Boolean(frozen.acceptance)===ruleMode,'changed paper acceptance method')
    const changed=facts.cases && replay?.original===false
    const original=changed ? await facts.originalPair() :
      !facts.cases && replay?.proposal?.status==='corrected' ?
        {sourceDraftId:replay.history?.[0]?.draftId ?? replay.draftId} : undefined
    const sourceReview=revision && !facts.cases && replay?.proposal?.sourceDraftId===revision.revisionOf.draftId ?
      facts.revisionSource.review : lineage.get(entryId)?.firstReview ?? outcome.skillReview
    let review=taskCaseReview(facts,revision,sourceReview,replay,casesSha256,
      original && {...original,next:bytes,audit:test.caseAudit})
    if (facts.cases && !changed && review &&
        !isPaperCasePair(parseSkillCases(bytes.toString('utf8')),[review.normal.input,review.boundary.input]))
      review=(await facts.originalPair()).review
    assert(hash(bytes)===casesSha256 && review && !outcome.bindings?.length &&
      isPaperCasePair(parseSkillCases(bytes.toString('utf8')),[review.normal.input,review.boundary.input]),
      'fixed inputs or assertions changed')
    assert(replay?.entryId===entryId && replay.draftId===row.draftId && replay.target===target &&
      (replay.reviewDigest===row.reviewDigest || replay.reviewDigest===null && !row.initial.graphDigest) &&
      replay.confirmed===true,
      'missing or changed fixed-case evidence')
    const runs=replay.checks
    assert(Array.isArray(runs) && (ruleMode&&runs.length===1&&[2,3].includes(test.ruleObservation?.ruleVerification?.reviews.length) ||
      runs.length===2&&runs[1].action==='confirm'&&runs[0].sessionId!==runs[1].sessionId) &&
      runs[0].action==='blind' && runs.every(r=>typeof r.sessionId==='string' && r.sessionId &&
        r.passed===true && Array.isArray(r.differences) && !r.differences.length &&
        Array.isArray(r.mismatchKinds) && !r.mismatchKinds.length),'unconfirmed Skill execution')
    tasks.set(entryId,{sha256,casesSha256,original:replay.original,evidenceSha256:snapshotDigest(test)})
  }
  return tasks
}

function reviewedJoint(resumed,row,sha,tools) {
  const target=reviewedSkill(resumed,row,sha)
  const joint=resumed.jointCheck
  const required=target.bindings.filter(b=>b.required)
  assert(joint?.status==='passed' && jointPassed(joint) && joint.participants.some(p=>
    p.entryId===row.entryId && p.entryVersion===row.version) && required.length &&
    tools.every(tool=>required.some(b=>b.tool===tool)) && required.every(b=>
      joint.bindings.some(v=>v.owner===row.entryId && v.hostVisible===true && v.required && v.tool===b.tool &&
        v.ref===b.ref && v.entryId===b.entryId && v.version===b.version) &&
      resumed.admissions.some(a=>a.entryId===b.entryId && a.entryVersion===b.version && a.available===true &&
        a.verification?.source==='installation' && completedReuse(a.verification.stages))),
    'missing joint installation or tool visibility')
  return snapshotDigest(joint)
}

// Keep the initial observation intact. Only the resumed run can promote a
// candidate, even when all its packages installed and the CLI started.
export async function applyRecheck(index,resumed,verification,explicitLock,dir,{archive,approvedChecks,contexts}={}) {
  const {graph}=resumed
  assertPaperGraph(graph)
  assert(graph.draftId===resumed.draft?.draftId && graph.reviewDigest===resumed.review?.digest,
    'resumed draft or review changed')
  if (archive) checkInstallManifest(archive,resumed)
  assert((explicitLock ? validHash(explicitLock.digest) && explicitLock.wheels.length : archive) && verification?.scope==='entry' &&
    Array.isArray(verification.interrupted) && !verification.interrupted.length && Array.isArray(verification.checks) && verification.checks.length,
    'incomplete verification')
  // A reviewed draft may contain independent Python environments. Resolve
  // the lock per entry and commit only after checking the entire dependency set.
  const batch=contexts && archive ? await read(join(dir,'task-checks.json'),true) : undefined
  const lineage=new Map()
  for (const test of batch?.checks ?? []) {
    const chain=await taskRevisionChain(resumed.draft,test,id=>read(join(dir,'parents',id+'.json')))
    if (chain) lineage.set(test.entryId,chain)
  }
  const revisions=contexts && archive && verification.checks.some(c=>!index.has(c.entryId)) ?
    reviewedRevisions(index,resumed,verification,contexts,lineage) : new Map()
  const tasks=batch ? await reviewedTasks(dir,index,resumed,verification,contexts,approvedChecks,revisions,batch,lineage) : new Map()
  const locks=new Map(),updates=new Map(),skills=[]
  const direct=[],admitted=[]
  for (const {entryId,check} of verification.checks) {
    const revision=revisions.get(entryId)
    const row=revision ?? index.get(entryId)
    const record=archive?.entries.find(e=>e.entryId===entryId)
    const digest=record?.config.wheelLockSha256
    const lock=row?.type==='cli' && (explicitLock || (digest && await wheelLock(join(dir,'locks',digest))))
    if (digest) assert(lock?.digest===digest,'archived Python lock changed')
    const task=tasks.get(entryId)
    const prior=contexts?.get(revision?.originalEntryId ?? entryId)
    const boundRevision=revision && row.type==='skill' && prior?.revisionSource?.bindings
    const tools=boundRevision ? resumed.jointCheck?.bindings?.filter(b=>b.owner===entryId && b.required).map(b=>b.tool)
      : prior?.tools
    const original=revision?.originalEntryId ?? entryId
    const checksSha=task?.sha256 ?? (boundRevision ? record?.config.checksSha256 : approvedChecks?.get(original))
    if (row?.type==='cli' && approvedChecks?.has(original)) assert(validHash(checksSha),'missing approved Python checks')
    const jointSha256=row?.type==='skill' && row.initial.installationStatus==='formal' && tools?.length && archive ?
      reviewedJoint(resumed,row,checksSha,tools) : undefined
    if (revision && row.type==='skill') assert(task || jointSha256,'unverified revised Skill')
    const downstream=!task && row?.initial.installationStatus===null && !row.initial.reportSha256
    const skill=(downstream || jointSha256 || task) && row.type==='skill' && validHash(checksSha) && archive
    const settings=row?.initial.pythonStartupConfigRefs ?? []
    const refs=row?.initial.missingResourceRefs ?? []
    const granted=ref=>record?.config.pythonGrantedRefs?.includes(ref)
    const configured=record && (refs.length || settings.length) && refs.every(granted) &&
      (row?.initial.pythonStartupAnyOf ? settings.length===2 && settings.some(granted) : settings.every(granted))
    const imported=lock && (row?.initial.missingPythonModules?.length || row?.initial.missingPythonDistribution)
    assert(row?.initial.status==='candidate' && (revision || skill || row.type==='cli' &&
      (configured || imported || downstream && (lock || record))) &&
      !row.recheck && !updates.has(entryId),'unknown, duplicate or ineligible recheck')
    const nodes=graph.nodes.filter(n=>n.entryId===entryId)
    const node=nodes[0]
    assert(graph.draftId===row.draftId && graph.reviewDigest===row.reviewDigest && nodes.length===1 &&
      node.targetId===row.targetId && node.origin==='generated' && node.componentType===row.type &&
      validHash(node.version) && check?.entryVersion===node.version && (downstream || task || node.version===row.version),
      'recheck draft, entry or version changed')
    // A target waiting for its parent has an artifact digest but no installed
    // version yet. Bind the new inventory version to that exact artifact.
    if (downstream || task) {
      assert(resumed.outcomes?.some(o=>o.id===row.targetId && o.entryId===entryId &&
        o.outcome==='generated' && o.version===row.artifactVersion) &&
        resumed.admissions?.some(a=>a.id===row.targetId && a.entryId===entryId && a.entryVersion===node.version &&
          (node.runStatus!=='formal' || a.available===true)),'unbound downstream admission')
      if (!skill) admitted.push(row.targetId)
    } else if (!skill) direct.push(row.targetId)
    if (skill) skills.push(entryId)
    assert((skill || node.pythonProject) && ['passed','failed'].includes(check.status) && check.reportSha256!==node.reportSha256 &&
      resumed.components?.some(c=>c.id===row.targetId && c.entryId===entryId && c.status===node.runStatus) &&
      (node.runStatus!=='formal' || check.status==='passed' && formalEvidence(node)) &&
      check.reportSha256!==row.initial.reportSha256 && node.reportSha256!==row.initial.reportSha256,
      'inconsistent verification result')
    const usesLock=Boolean(node.pythonProject?.dependencies?.length || digest)
    assert(!usesLock || lock,'missing Python dependency lock')
    // Pure standard-library siblings do not inherit a lock from the draft.
    const packages=usesLock?wheelHashes(lock):undefined
    if (usesLock) locks.set(lock.digest,packages)
    const first=await evidence(dir,check.reportSha256,node,check.status,packages,archive)
    const final=await evidence(dir,node.reportSha256,node,node.installationStatus==='formal'?'passed':'failed',packages,archive)
    if (skill) assert([first,final].every(r=>r.independentPolicy?.sha256===checksSha &&
      (r.status!=='passed' || r.independentCheck?.passed===true)),'independent checks changed')
    if (node.pythonProject && (first.pythonGrantedRefs || final.pythonGrantedRefs || configured)) {
      assert.deepEqual(first.pythonGrantedRefs,final.pythonGrantedRefs,'Python configuration changed during recheck')
      assert.deepEqual(first.pythonCacheFiles,final.pythonCacheFiles,'Python cache changed during recheck')
      for (const report of [first,final]) if (report.status==='passed')
        assert.deepEqual(report.pythonGrantedRefs,report.outcome.plan.details.requiredEnvRefs,'unbound Python configuration')
    }
    if (node.pythonProject && (checksSha || first.pythonPolicySha256 || final.pythonPolicySha256)) {
      const expected=checksSha ?? (!approvedChecks && first.pythonPolicySha256)
      assert(validHash(expected) && [first,final].every(r=>r.pythonPolicySha256===expected &&
        (r.status!=='passed' || r.pythonCheck?.passed===true && r.pythonCheck.sha256===expected)) &&
        (node.runStatus!=='formal' || node.pythonCheck?.passed===true && node.pythonCheck.sha256===expected),
        'unapproved or changed Python cases during recheck')
    }
    assert(first.checkedAt<=final.checkedAt,'recheck predates its verification')
    const error=pythonStartupError(final.reason)
    const installation=node.runStatus==='formal'?paperInstallRecord(graph,node,
      await readIntakeFile(join(dir,'reports',node.reportSha256+'.json'),false,16*1024*1024),
      usesLock?lock.digest:undefined).config:undefined
    if (archive && installation) {
      assert(record?.version===node.version && record.targetId===row.targetId && record.type===row.type &&
        snapshotDigest(record.config)===snapshotDigest(installation),'installation configuration differs from final report')
      if (installation.wheelLockSha256) assert.deepEqual(archive.wheelLocks[installation.wheelLockSha256],packages,'installation packages changed')
    }
    updates.set(entryId,{status:node.runStatus,version:node.version,...(installation?{installation}:{}),
      ...(task?{taskPassed:true}:{}),recheck:{downstream,
      ...(task?{task}:{}),...(jointSha256?{jointSha256}:{}),
      ...(usesLock?{lockSha256:lock.digest}:{}),verify:check.status,
      verifyReportSha256:check.reportSha256,verifiedAt:first.checkedAt,resumedAt:final.checkedAt,
      graphDigest:graph.digest,...observed(node),...(error?{startupError:error}:{})}})
  }
  assert(direct.length || !admitted.length,'recheck needs an entry with a recorded Python dependency gap')
  if (admitted.length) {
    const affected=downstreamTargets(resumed,direct)
    assert(admitted.every(id=>affected.has(id)),'unrelated downstream entry')
  }
  // Check both previously verified parents and those rechecked in this
  // submission. The order of CLI and Skill rows carries no authority.
  for (const id of new Set([...skills,...revisions.keys()])) {
    const deps=graph.relations.filter(r=>r.from===id && r.type==='requires')
    assert((!skills.includes(id) || deps.length || tasks.has(id)) && deps.every(({to})=>{
      const dep=graph.nodes.find(n=>n.entryId===to)
      const prior=updates.get(to) ?? index.get(to)
      return dep?.runStatus==='formal' && (dep.origin==='reuse' || prior?.status==='formal' && prior.version===dep.version)
    }),'unverified downstream dependency')
  }
  for (const [id,row] of revisions) {
    index.delete(row.originalEntryId)
    index.set(id,row)
  }
  for (const [id,update] of updates) Object.assign(index.get(id),update)
  return locks
}

// Keep the evidence of the selected graph out of the public batch ledger.
export function installationProof(graph,entryId,location) {
  const matches=graph.implementations.filter(impl=>impl.id===entryId)
  assert(matches.length===1,'ambiguous installation identity')
  return {node:graph.nodes.find(n=>n.entryId===entryId),implementation:matches[0],
    graphDigest:graph.digest,...location}
}

function remember(evidence,graph,entryId,location) {
  assert(!evidence.has(entryId),'ambiguous installation identity')
  evidence.set(entryId,installationProof(graph,entryId,location))
}

// A second, narrower excerpt can replace a draft that never entered validation.
// Require an explicit, pinned choice. Do not allow a previous installation or
// a different paper to disappear from an otherwise disjoint cohort.
async function selectedBatches(roots,choices) {
  assert(Array.isArray(choices),'invalid paper selection')
  const batches=[]
  for (const root of roots) {
    const batch=await read(join(root,'batch.json'))
    assert(batch.schemaVersion===2,'expected a paper batch')
    const {items,sha256}=await manifest(batch.manifestPath)
    assert.equal(sha256,batch.manifestSha256,'manifest changed')
    batches.push({root,batch,items,sha256})
  }
  const byManifest=new Map(batches.map(b=>[b.sha256,b]))
  assert(byManifest.size===batches.length,'duplicate paper number or batch manifest')
  const removed=new Set(),retained=new Set()
  for (const choice of choices) {
    const {number,from,to}=object(choice,['number','from','to'])
    const before=byManifest.get(from),after=byManifest.get(to)
    const prior=before?.items.find(i=>i.number===number)
    const next=after?.items.find(i=>i.number===number)
    assert(prior && next && prior!==next && validHash(prior.materialSha256) &&
      prior.materialSha256===next.materialSha256 && (prior.route ?? 'auto')===(next.route ?? 'auto') &&
      validHash(prior.artifact?.sha256) && validHash(next.artifact?.sha256) &&
      prior.artifact.sha256!==next.artifact.sha256,'expected two excerpts of the same material and route')
    assert(!removed.has(prior) && !removed.has(next) && !retained.has(prior),'duplicate or chained paper selection')
    const dir=folder(before.root,number)
    const g=await read(join(dir,'generate.json'))
    assert(g.number===number && g.stage==='generate' && g.finishedAt && !g.error &&
      !(await read(join(dir,'validate.json'),true)) && !g.components?.some(c=>c.status==='formal'),
      'cannot supersede an unfinished or validated paper')
    const view=await read(join(dir,'generate.output.json'),true)
    if (view) {
      checkedView(view,prior)
      assert(!view.draft.lastBuild && !view.draft.additionApprovedDigest && !view.completed &&
        view.draft.draftId===g.draftId,'cannot supersede an admitted draft')
    } else assert(!g.components?.length,'missing previous generation proof')
    removed.add(prior)
    retained.add(next)
  }
  return batches.map(b=>({...b,items:b.items.filter(i=>!removed.has(i))}))
}

export async function paperComponents(batches,rechecks=[],evidence,contexts,superseded=[]) {
  assert(batches.length,'provide --batch OUTPUT_DIRECTORY')
  const index=new Map(), papers=new Set(), locks=new Map(), approvedChecks=new Map()
  for (const {root,batch,items} of await selectedBatches(batches,superseded)) {
    for (const item of items) {
      const {number}=item, dir=folder(root,number)
      assert(!papers.has(number),'duplicate paper number')
      papers.add(number)
      const g=await read(join(dir,'generate.json'))
      const row=latest(g,await read(join(dir,'validate.json'),true))
      assert(g.number===number && g.stage==='generate' && row?.number===number && row.finishedAt &&
        !row.error && row.endpoint && row.stage===(row===g?'generate':'validate'),'incomplete paper batch for document '+number)
      if (!row.components?.length) {
        assert.equal(row.endpoint.code,'E01')
        continue
      }
      const source=await read(join(dir,'source.json'))
      const sourceSha256=item.artifact?.format==='text'?source.sha256:source.pdfSha256
      assert(source.number===number && validHash(sourceSha256) && sourceSha256===item.artifact?.sha256,'source changed')
      const view=checkedView(await read(join(dir,row.stage+'.output.json')),item)
      assert.equal(view.draft.draftId,row.draftId,'draft changed')
      verifyPythonTargets(view.draft,g.checks,batch.pythonCases)
      verifyPaperRequirements(view.draft,g.checks)
      if(g.checks.some(c=>c.reusedCheck)){
        assert(isAbsolute(batch.inventory)&&resolve(batch.inventory)===batch.inventory&&batch.inventory===view.inventoryRoot,
          'unexpected batch inventory')
        const {loadEntryAddDraft}=await import('../../../dist/commands/create/entry-add-draft.js')
        await verifyReusedCheckOrigins(view.draft,g.checks,id=>loadEntryAddDraft(id,join(batch.inventory,'drafts')))
      }
      assert(snapshotDigest(projection(view,true).components)===snapshotDigest(row.components),'components changed')
      const graph=view.graph
      let snapshot
      if (row!==g) {
        const expected=approval(number,view,g.checks)
        assert(snapshotDigest(row.approval)===snapshotDigest(expected) && snapshotDigest(g.approval)===snapshotDigest(expected),'approval changed')
        assert(graph && !row.graphError,'paper projection incomplete for document '+number+'; retry approved validation with --retry-failed errors')
        assert(graph.draftId===row.draftId && graph.reviewDigest===view.review.digest &&
          graph.digest===row.graphDigest,'graph changed')
        assert(isAbsolute(batch.inventory) && resolve(batch.inventory)===batch.inventory && batch.inventory===view.inventoryRoot,
          'unexpected batch inventory')
        snapshot=await paperInstallSnapshot(graph,batch.inventory)
        assert(!view.installationError,'paper installation export failed')
        if (row.installationDigest || view.installation) {
          assert(row.installationDigest===snapshot.digest && view.installation?.digest===snapshot.digest &&
            view.installation.entries===snapshot.entries.length,'paper installation snapshot changed')
        }
        for (const [key,packages] of Object.entries(snapshot.wheelLocks)) {
          if (locks.has(key)) assert.deepEqual(locks.get(key),packages,'wheel lock changed')
          locks.set(key,packages)
        }
      }
      for (const c of row.components) {
        if (c.origin==='reuse') continue
        const outcome=view.outcomes.find(o=>o.id===c.id)
        const node=graph?.nodes.find(n=>n.targetId===c.id)
        const repaired=c.type==='dsh-plugin' && view.repairs?.some(r=>r.initialEntryId===outcome?.entryId &&
          r.entryId===c.entryId && view.admissions?.some(a=>a.id===c.id && a.entryId===c.entryId && a.entryVersion===node?.version))
        assert(c.origin==='generated' && ['skill','cli','dsh-plugin'].includes(c.type) &&
          outcome?.outcome==='generated' && (outcome.entryId===c.entryId || repaired) && validHash(outcome.version) &&
          !index.has(c.entryId),'invalid or duplicate generated entry')
        assert(row===g ? c.status==='candidate' && !graph :
          node?.entryId===c.entryId && node.origin==='generated' && node.componentType===c.type &&
          node.runStatus===c.status && validHash(node.version) && (c.status!=='formal' || formalEvidence(node)) &&
          (node.installationStatus || node.version===outcome.version),'graph entry changed')
        const installation=snapshot?.entries.find(e=>e.entryId===c.entryId)?.config
        if (evidence && installation) remember(evidence,graph,c.entryId,{inventory:batch.inventory})
        const test=g.checks?.find(t=>t.target===c.id)
        if (test?.mode==='python') {
          assert(batch.pythonCases && c.type==='cli' && c.entryId===test.entryId,'unexpected Python case target')
          if (test.sha256) await verifyCheckFiles(dir,test)
          verifyPythonCheckResult(test,node,installation)
        }
        if (contexts && c.status==='candidate') {
          const facts=candidateFacts(view,c,node,test)
          if (facts.cases) facts.originalPair=async()=>{
            const previous=await readIntakeFile(join(dir,'checks',c.id+'.cases.json'),false,maxSkillCaseBytes)
            assert(hash(previous)===facts.cases.sha256,'original paper cases changed')
            assert(isAbsolute(batch.inventory) && batch.inventory===view.inventoryRoot,'unexpected batch inventory')
            const source=await reviewedPaperPair(view.draft,outcome,parseSkillCases(previous.toString('utf8')),join(batch.inventory,'drafts'))
            assert(source,'unreviewed paper inputs')
            const [normal,boundary]=source.inputs
            return {sourceDraftId:source.sourceDraftId,previous,review:{normal:{input:normal},boundary:{input:boundary}}}
          }
          if (node?.installationStatus) facts.qaProof=installationProof(graph,c.entryId,{inventory:batch.inventory,
            ...(!node.reportSha256 && node.missingResources.length ? {precondition:facts.check?.check} : {})})
          if (node?.pythonProject && node.installationStatus && c.type==='cli') {
            const item=view.routingPlan.items.find(t=>t.id===c.id)
            if (!item.relations.length && !item.requires.length || node.missingResources?.length)
              facts.revisionSource=reviewedPython(view.draft,outcome,graph,node.missingResources)
          }
          if (c.type==='skill' && outcome.files?.length && (facts.caseIssue || facts.tools.length)) {
            const item=view.routingPlan.items.find(t=>t.id===c.id)
            if (item?.skill && (outcome.bindings?.length || standaloneSkill(item,outcome.bindings)))
              facts.revisionSource=reviewedSkillSource(view.draft,outcome)
          }
          contexts.set(c.entryId,facts)
        }
        if (test?.mode==='python') approvedChecks.set(c.entryId,test.policySha256)
        else if (row!==g && validHash(test?.sha256)) approvedChecks.set(c.entryId,test.sha256)
        index.set(c.entryId,{paperNumber:number,sourceSha256,targetId:c.id,entryId:c.entryId,type:c.type,
          // A registered entry has an inventory version distinct from its draft artifact.
          version:node?.version ?? outcome.version,artifactVersion:outcome.version,
          ...(c.entryId!==outcome.entryId?{originalEntryId:outcome.entryId}:{}),draftId:row.draftId,reviewDigest:view.review.digest,
          initial:{status:c.status,graphDigest:row.graphDigest,...observed(node)},status:c.status,taskPassed:test?.taskPassed,
          ...(installation?{installation}:{})})
      }
    }
  }
  for (const path of rechecks) {
    const dir=resolve(path)
    const verification=await read(join(dir,'verify.json'))
    const resumed=await read(join(dir,'resume.json'))
    assert(!resumed.installationError,'installation export failed')
    const archive=resumed.installation && await read(join(dir,'paper-install.json'))
    const explicit=join(dir,'wheel-digests')
    const lock=await readIntakeFile(explicit,true,128*1024) ? await wheelLock(explicit) : undefined
    const selected=await applyRecheck(index,resumed,verification,lock,dir,{archive,approvedChecks,contexts})
    if (evidence) for (const {entryId} of verification.checks) {
      if (index.get(entryId).installation) remember(evidence,resumed.graph,entryId,{dir,lockPath:lock?.path})
      else if (contexts) contexts.get(entryId).qaProof=installationProof(resumed.graph,entryId,{dir})
    }
    for (const [digest,packages] of selected) {
      if (locks.has(digest)) assert.deepEqual(locks.get(digest),packages,'wheel lock changed')
      locks.set(digest,packages)
    }
  }
  return paperLedger(papers.size,index.values(),locks)
}

// A separately reviewed revision may fill a previously unbuilt target.
// Neither its paper nor another target in the same draft is a new source.
export function paperLedger(paperCount,rows,locks) {
  const entries=[...rows].sort((a,b)=>a.paperNumber-b.paperNumber || (a.targetId<b.targetId?-1:a.targetId>b.targetId?1:0))
  assert(Number.isSafeInteger(paperCount) && paperCount>=new Set(entries.map(e=>e.paperNumber)).size,'invalid source count')
  assert(new Set(entries.map(e=>e.entryId)).size===entries.length,'duplicate paper component')
  assert(new Set(entries.map(e=>JSON.stringify([e.paperNumber,e.targetId]))).size===entries.length,'duplicate paper target')
  for (const row of entries) {
    assert((row.status==='formal')===Boolean(row.installation),'missing or unexpected Formal installation configuration')
    if (row.installation?.wheelLockSha256) assert(locks.has(row.installation.wheelLockSha256),'missing dependency lock')
  }
  const countByType=Object.fromEntries(['skill','cli','dsh-plugin'].map(type=>[type,counters(entries.filter(e=>e.type===type))]))
  return {schemaVersion:1,source:'paper',scope:'local-verification',papers:paperCount,
    generatedPapers:new Set(entries.map(e=>e.paperNumber)).size,initial:counters(entries.map(e=>e.initial)),
    rechecked:counters(entries.filter(e=>e.recheck)),downstream:counters(entries.filter(e=>e.recheck?.downstream)),
    current:counters(entries),byType:countByType,
    wheelLocks:Object.fromEntries([...locks].sort(([a],[b])=>a.localeCompare(b))),entries}
}

// Each paper may have multiple rechecked components, including downstream
// entries without any wheels. List observed imports separately from package locks.
function recheckTable(entries) {
  const groups=Map.groupBy(entries.filter(e=>e.recheck),e=>e.paperNumber)
  if (!groups.size) return []
  const listed=values=>[...new Set(values)].sort().map(v=>'`'+v+'`').join('、') || '—'
  const lines=['<details>','<summary>逐篇查看复验结果、Python 导入缺项和所用依赖锁</summary>','',
    '| 论文编号 | 初次缺少的模块 | 复验数 | 新增 formal | 复验仍缺的模块 | 依赖锁摘要前 12 位 |',
    '|---:|---|---:|---:|---|---|']
  for (const [paper,rows] of groups) {
    const modules=stage=>listed(rows.flatMap(row=>row[stage].missingPythonModules ??
      (row[stage].missingPythonDistribution?[row[stage].missingPythonDistribution]:[])))
    const locks=listed(rows.flatMap(row=>row.recheck.lockSha256?.slice(0,12) ?? []))
    lines.push('| '+[paper,modules('initial'),rows.length,counters(rows).formal,modules('recheck'),locks].join(' | ')+' |')
  }
  return [...lines,'','缺项只列导入时实际报告的模块。没有模块报错的入口仍可能缺文件、配置或其他条件。'+
    '用锁摘要在 [组件清单](./paper-components.json) 的 `wheelLocks` 中查找所选包的文件名、版本和 SHA-256。','','</details>','']
}

// Replace only the labelled block. Everything outside it is maintainer text.
// Both initial export and later verification count one action per selected
// candidate. Follow-up attempts are evidence, never additional components.
// Group the work of identifying missing declarations only. Resource values,
// approval, versioned installation records and replays remain per entry.
export function candidateResourceGroups(entries) {
  const groups=new Map(),seen=new Set()
  for(const row of entries){
    if(row.nextAction!=='configure-resource')continue
    const declared=readRequiredResources(row.requiredResources)
    // Startup observations alone cannot establish a resource type or a grant.
    if(!declared.length)continue
    assert(typeof row.entryId==='string'&&row.entryId&&!seen.has(row.entryId)&&
      validHash(row.version)&&validHash(row.reviewDigest),'invalid or duplicate resource target')
    seen.add(row.entryId)
    const refs=row.missingResourceRefs
    assert(Array.isArray(refs)&&refs.length&&refs.length<=32&&new Set(refs).size===refs.length,
      'invalid missing resource references')
    const resources=declared.filter(r=>r.required&&refs.includes(r.configRef))
      .map(({type,configRef})=>({type,configRef})).sort((a,b)=>a.configRef<b.configRef?-1:1)
    assert(resources.length===refs.length,'missing resource must have a required declaration')
    const key=JSON.stringify(resources),group=groups.get(key)??{resources,targets:[]}
    const {entryId,version,reviewDigest}=row
    group.targets.push({entryId,version,reviewDigest})
    groups.set(key,group)
  }
  for(const group of groups.values())group.targets.sort((a,b)=>a.entryId<b.entryId?-1:1)
  return [...groups].sort(([a,x],[b,y])=>y.targets.length-x.targets.length||(a<b?-1:1)).map(([,row])=>row)
}

export function candidateActionBreakdown(entries) {
  assert(new Set(entries.map(e=>e.entryId)).size===entries.length,'duplicate candidate observation')
  const byAction={},types=['cli','skill','dsh-plugin']
  assert(entries.every(e=>types.includes(e.type)),'unknown candidate type')
  const captions={
    'configure-resource':'补齐必需资源或端点',
    'review-source':'核对固定提交、源码使用限制、打包声明、源码根目录和缺失文件',
    'review-constraints':'对照项目依赖和环境约束核对版本冲突',
    'review-platform':'核对当前 Python、平台和包索引是否提供固定版本',
    'review-rescan':'审阅重新收集的源码',
    'review-entrypoint':'核对可调用入口及工具绑定',
    'review-load':'核对 Skill 名称、加载参数和正文回执，用原用例复验',
    'review-configuration':'核对启动所需的配置',
    'review-import':'核对模块导出的接口',
    'review-lock':'核对缺失的包和适用版本',
    'review-startup':'核对启动时读取的文件或资源',
    'verify-profile':'复验安装、工具名与可见性',
    'verify-upstream':'先验收必需依赖',
    'recheck-caller':'按原条件重新验收调用方',
    'review-cases':'核对输入和预期的依据',
    'review-evidence':'核对原文是否给出判定规则和字段定义',
    'review-coverage':'核对每项输出和完成条件，补验漏掉的结果，保留原用例',
    'review-inputs':'核对冻结前的输入是否能区分核心结果',
    'review-calculation':'核对独立复算有分歧的字段与精度',
    'review-checks':'核对独立检查或固定用例的执行结果',
    'review-skill':'核对规程和执行结果',
    'prepare-checks':'重新生成及校验独立检查脚本',
    'review-plugin':'核对插件安装、加载和自测',
    'review-behavior':'对照独立检查核对插件行为',
    'review-integration':'核对插件在宿主任务中的集成表现',
    'review-report':'检查未归类的报告',
  }
  const lines=['| 下一步 | CLI | Skill | DSH 插件 | 合计 |','|---|---:|---:|---:|---:|']
  for (const [key,group] of [...Map.groupBy(entries,e=>e.nextAction)].sort(([a],[b])=>a<b?-1:1)) {
    assert(Object.hasOwn(captions,key),'unknown candidate action')
    const counts=types.map(type=>group.filter(row=>row.type===type).length)
    byAction[key]=Object.fromEntries([...types.map((t,i)=>[t,counts[i]]),['total',group.length]])
    lines.push('| '+[captions[key]+' (`'+key+'`)',...counts,group.length].join(' | ')+' |')
  }
  const resourceGroups=candidateResourceGroups(entries),shared=resourceGroups.filter(g=>g.targets.length>1)
  if(shared.length){
    const labels=new Map(entries.filter(e=>validTarget(e.targetId)&&Number.isSafeInteger(e.paperNumber)&&e.paperNumber>0)
      .map(e=>[e.entryId,'MED-AG-'+String(e.paperNumber).padStart(4,'0')+' `'+e.targetId+'`']))
    const count=shared.reduce((total,g)=>total+g.targets.length,0)
    lines.push('','共 '+resourceGroups.length+' 组缺失配置，其中 '+count+' 个组件涉及 '+shared.length+' 组重复配置。'+
      '下表按资源类型和全部缺失字段分组，仅用于批量核对。每个组件须单独确认授权、版本和验收结果。','',
      '| 需核对的必需配置 | 组件数 | 涉及的论文和组件 |','|---|---:|---|')
    for(const {resources,targets} of shared)lines.push('| '+
      resources.map(r=>r.type+' `'+r.configRef+'`').join('、')+' | '+targets.length+' | '+
      targets.map(t=>labels.get(t.entryId)??'待核对').sort().join('<br>')+' |')
  }
  return {byAction,lines,resourceGroups}
}

export function updateInstallTable(text,ledger,candidates) {
  const start='<!-- paper-components-begin -->',end='<!-- paper-components-end -->'
  const a=text.indexOf(start),b=text.indexOf(end)
  assert(!text.includes('<!-- LOCKED: true -->') && a>=0 && b>a &&
    text.lastIndexOf(start)===a && text.lastIndexOf(end)===b,'expected one editable paper component table')
  const table=[
    start,'',
    `共 ${ledger.papers} 篇论文，${ledger.generatedPapers} 篇有新建组件。复用已有入口不计入下表。`,'',
    '| 类型 | 新建 | 初次 formal | 复验 | 新增 formal | 当前 formal | 当前 candidate |',
    '|---|---:|---:|---:|---:|---:|---:|',
  ]
  for (const [type,label] of [['skill','Skill'],['cli','CLI'],['dsh-plugin','DSH 插件'],[null,'合计']]) {
    const rows=ledger.entries.filter(e=>!type || e.type===type)
    const latest=counters(rows),initial=counters(rows.map(e=>e.initial)),tested=counters(rows.filter(e=>e.recheck))
    table.push('| '+[label,rows.length,initial.formal,tested.total,tested.formal,latest.formal,latest.candidate].join(' | ')+' |')
  }
  const {downstream,rechecked}=ledger
  table.push('',`复验 ${rechecked.total} 个，${rechecked.formal} 个通过，${rechecked.candidate} 个保留为候选。`+
    `其中 ${downstream.total} 个是上游恢复后新登记的下游入口，已计入复验总数。`,'',...recheckTable(ledger.entries))
  if (candidates) {
    const entries=candidates.entries
    const accepted=ledger.entries.filter(r=>r.status==='formal')
    const registered=entries.filter(row=>row.qaIdentity).length
    const papers=new Set(accepted.map(row=>row.paperNumber)).size
    table.push('### 本轮候选缺口','',
      papers+' 篇论文有通过项。QA 共 '+(accepted.length+registered)+' 条，覆盖 '+accepted.length+
      ' 个通过项和 '+registered+' 个有安装观察的候选。另有 '+(entries.length-registered)+' 个候选没有匹配的安装观察。','',
      '按下一步操作去重计数。每个候选只列一次，具体原因见[候选记录](./observations/candidates.json)。','',
      ...candidateActionBreakdown(entries).lines)
    table.push('')
  }
  table.push(end)
  return text.slice(0,a)+table.join(text.includes('\r\n')?'\r\n':'\n')+text.slice(b+end.length)
}

export async function exportPaperComponents({batches,rechecks,superseded,out,runtimeEvidence,wheelSources,candidateEvidence,updateReadme,sourceCache,jobs}) {
  readJobs(jobs)
  const evidence=new Map()
  const contexts=new Map()
  const ledger=await paperComponents(batches,rechecks,evidence,contexts,superseded)
  return writePaperLedger({ledger,evidence,contexts,out,runtimeEvidence,wheelSources,candidateEvidence,updateReadme,sourceCache,jobs})
}

export async function writePaperLedger({ledger,evidence,contexts,out,runtimeEvidence,wheelSources,cacheSources,candidateEvidence,updateReadme,sourceCache,jobs}) {
  const candidates=await candidateObservations(ledger,contexts,
    candidateEvidence ? resolve(candidateEvidence) : join(out,candidatePath),!candidateEvidence,sourceCache,jobs)
  const previous=join(out,wheelSourcePath)
  const sources=wheelSources ?? (await readIntakeFile(previous,true,4*1024*1024) ? previous : undefined)
  const files=await paperResourceFiles(ledger,evidence,runtimeEvidence,sources,candidates,{
    root:dirname(candidateEvidence ? resolve(candidateEvidence) : join(out,candidatePath)),
    verify:Boolean(candidateEvidence),sources:wheelSources,contexts,cacheSources,
  })
  let notes
  if (updateReadme) {
    const prior=await readIntakeFile(join(out,'README.md'),false,2*1024*1024)
    const published=files.has(candidatePath) ? JSON.parse(files.get(candidatePath)) : candidates
    notes={prior,updated:updateInstallTable(new TextDecoder('utf-8',{fatal:true}).decode(prior),ledger,published)}
  }
  await writePaperResources(out,files,notes)
  const {entries,wheelLocks,...summary}=ledger
  const recovery=dependencyRecovery(candidates.entries)
  // This export counts formal proofs only. Failed executions are reported
  // by the batch summary even when no installable entry was produced.
  const {formalStartupOnly,formalWithCases}=pythonVerification([...evidence.values()].map(row=>row.node))
  const verified={formalStartupOnly,formalWithCases}
  return {...summary,pythonVerification:verified,...(recovery.length?{dependencyRecovery:recovery}:{})}
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const multi={type:'string',multiple:true}
  const {values}=parseArgs({options:{batch:multi,recheck:multi,superseded:{type:'string'},out:{type:'string'},
    'runtime-evidence':{type:'string'},'wheel-sources':multi,'candidate-evidence':{type:'string'},
    'source-cache':{type:'string'},'update-readme':{type:'boolean'},jobs:{type:'string'}}})
  assert(values.out,'provide --out DIRECTORY')
  if(values['source-cache']!==undefined)assert(values['source-cache'].trim(),'provide --source-cache DIRECTORY')
  const summary=await exportPaperComponents({batches:values.batch ?? [],rechecks:values.recheck,out:resolve(values.out),jobs:values.jobs,
    superseded:values.superseded?await read(resolve(values.superseded)):[],
    runtimeEvidence:values['runtime-evidence'],wheelSources:values['wheel-sources'],sourceCache:values['source-cache'],
    candidateEvidence:values['candidate-evidence'],updateReadme:values['update-readme']})
  console.log(JSON.stringify(summary,null,2))
}
