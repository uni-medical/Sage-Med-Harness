// LOCKED: false
import assert from 'node:assert/strict'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {pythonVerification} from '../../../dist/commands/create/paper-graph.js'
import {batchBudgetLimit,readBatchQuota,providerAction} from '../../../dist/commands/metaharness/batch-quota.js'
import {batchComponentSummary,diagnostic,digest,folder,manifest,read,save} from './paper-batch-io.mjs'

export function latest(g,v) {
  // A revised draft or changed set of checks invalidates previous validation.
  if (!g?.finishedAt || !g.approval || !v?.approval) return g
  return g.approval.draftId===v.approval.draftId && g.approval.digest===v.approval.digest &&
    g.approval.checksSha256===v.approval.checksSha256?v:g
}

export async function report(out) {
  const batch=await read(join(out,'batch.json'))
  assert(batch.schemaVersion===2,'expected a paper batch')
  const {items,sha256}=await manifest(batch.manifestPath)
  assert.equal(sha256,batch.manifestSha256,'manifest changed')
  const endpoints={E01:0,E02:0,E03:0,E04:0}
  const componentCounts={candidate:0,formal:0}
  const generatedIds=new Set(), formalIds=new Set()
  const byType={},byRoute={}
  const coverage={total:0,withPrimary:0,formalPrimary:0,pending:0}
  const tasks={eligible:0,executed:0,passed:0}
  const verification=pythonVerification([])
  const pythonCases={requested:0,prepared:0,executed:0,passed:0}
  const graphs={prepared:0,readyForReview:0,errors:0}
  const documents=[],reviewQueue=[]
  let notStarted=0,unfinished=0,errors=0
  for (const {number,route='auto'} of items) {
    const totals=byRoute[route] ??= {papers:0,generated:0,formalGenerated:0,reused:0,formalReused:0}
    totals.papers++
    const dir=folder(out,number)
    try {
      const g=await read(join(dir,'generate.json'),true)
      const v=await read(join(dir,'validate.json'),true)
      const row=latest(g,v)
      if (!row) {notStarted++; documents.push({number,route}); continue}
      assert(row.number===number && (!row.endpoint || Object.hasOwn(endpoints,row.endpoint.code)),'invalid checkpoint')
      if (g?.approval) assert(g.approval.checksSha256===digest(g.checks),'modified check list')
      if (g?.approval && (row===g || v?.retryable)) reviewQueue.push(g.approval)
      const c=row.components ?? g?.components ?? []
      const needs=row.coverage ?? g?.coverage
      const checks=g?.checks ?? []
      const {dependencyRecovery}=batchComponentSummary(c,checks)
      const probes=checks.filter(r=>r.mode==='task')
      for (const test of checks.filter(t=>t.mode==='python')) {
        pythonCases.requested++
        if (test.sha256) pythonCases.prepared++
        const result=c.find(item=>item.entryId===test.entryId)?.pythonCheck
        if (result) {
          assert(test.policySha256===result.sha256,'unexpected Python cases')
          pythonCases.executed++
          if (result.passed) pythonCases.passed++
        }
      }
      const reasons=checks.filter(r=>r.error).map(r=>({target:r.target,reason:r.error}))
      if (row.graphDigest) {
        assert(/^[0-9a-f]{64}$/.test(row.graphDigest))
        const {digest:sha,...body}=await read(join(dir,'graph-'+row.graphDigest+'.json'))
        assert(sha===row.graphDigest && body.draftId===row.draftId && body.reviewDigest===row.approval.digest &&
          body.readyForReview===row.graphReadyForReview,'graph review binding changed')
        const {assertPaperGraph}=await import('../../../dist/core/graph/paper-graph-schema.js')
        assertPaperGraph({...body,digest:sha})
        const counts=pythonVerification(body.nodes)
        for (const key of Object.keys(counts)) verification[key]+=counts[key]
        graphs.prepared++
        if (row.graphReadyForReview) graphs.readyForReview++
      }
      if (row.graphError) graphs.errors++
      if (row.error) errors++
      if (row.endpoint) endpoints[row.endpoint.code]++
      else unfinished++
      for (const component of c) {
        assert(['generated','reuse'].includes(component.origin),'unknown component origin')
        assert(['skill','cli','dsh-plugin','mcp'].includes(component.type) &&
          ['candidate','formal'].includes(component.status),'invalid component in batch result')
        componentCounts[component.status]++
        const counts=byType[component.type] ??= {generated:0,reuse:0,formal:0,candidate:0}
        counts[component.status]++
        if (component.origin==='generated') {
          counts.generated++
          totals.generated++
          if (component.status==='formal') totals.formalGenerated++
          generatedIds.add(component.entryId)
          if (component.status==='formal') formalIds.add(component.entryId)
        } else {
          counts.reuse++
          totals.reused++
          if (component.status==='formal') totals.formalReused++
        }
      }
      if (needs) for (const k of Object.keys(coverage)) coverage[k]+=needs[k]
      tasks.eligible+=probes.length
      tasks.executed+=probes.filter(p=>typeof p.taskPassed==='boolean').length
      tasks.passed+=probes.filter(p=>p.taskPassed===true).length
      documents.push({number,route,stage:row.stage,attempt:row.attempt,draftId:row.draftId,endpoint:row.endpoint ?? null,
        ready:row.ready===true,componentCounts:row.componentCounts ?? g?.componentCounts,coverage:needs,
        ...(dependencyRecovery?{dependencyRecovery}:{}),
        usableEntryIds:c.filter(r=>r.status==='formal').map(r=>r.entryId),
        candidates:c.filter(r=>r.status==='candidate').map(r=>({id:r.id,reason:r.reason})),
        graphDigest:row.graphDigest,graphReadyForReview:row.graphReadyForReview,graphError:row.graphError,checkFailures:reasons,reason:row.reason,error:row.error,retryable:row.retryable})
    } catch (error) {
      errors++; unfinished++
      documents.push({number,route,error:diagnostic(error)})
    }
  }
  const quota=await readBatchQuota(out)
  const usage=quota && {requests:quota.requests,limited:quota.limited,inputTokens:quota.inputTokens,
    outputTokens:quota.outputTokens,budget:quota.budget,concurrency:quota.limit,
    ...(quota.maxRequests!==undefined?{maxRequests:quota.maxRequests}:{})}
  const limit=batchBudgetLimit(quota),budgetReached=Boolean(limit)
  const summary={schemaVersion:2,papers:items.length,endpoints,notStarted,unfinished,errors,
    ...(limit?{budgetLimit:limit}:{}),
    ...(quota?.providerPaused?{providerPaused:true,...(quota.authenticationRequired?{authenticationRequired:true}:{}),
      next:providerAction(quota.authenticationRequired?'provider-auth':'provider-quota')+
        '恢复后用原批次和原审批继续，保留已完成的检查和已用次数。'}:{}),
    componentCounts,byType,byRoute,uniqueGenerated:generatedIds.size,uniqueFormalGenerated:formalIds.size,
    coverage,tasks,pythonVerification:verification,...(batch.pythonCases?{pythonCases}:{}),graphs,usage,budgetReached,reviewQueue,documents}
  await save(join(out,'summary.json'),summary)
  return summary
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  assert(process.argv.length===4 && process.argv[2]==='--out','usage: node paper-batch-report.mjs --out BATCH_DIRECTORY')
  const {documents,reviewQueue,...summary}=await report(resolve(process.argv[3]))
  console.log(JSON.stringify({...summary,awaitingReview:reviewQueue.length},null,2))
  if (summary.errors) process.exitCode=2
}
