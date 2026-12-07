import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {guardPath} from './paths.js'

export const contentHash = value => createHash('sha256').update(value).digest('hex')

// Inspect native write targets and explicit successful tool output candidates.
// A reported path only nominates a file: native fences, actual bytes and all
// declared checkers still determine coverage. Chat claims nominate nothing.
export function auditArtifacts(cwd, calls, inputs = [], declared = []) {
  const key=file=>process.platform==='win32'?file.toLowerCase():file
  const outputs = new Map(), inputNames = new Set(inputs.map(item => key(path.resolve(cwd, item.name))))
  const nominate=(file,callId,origin)=>{
    const absolute=path.resolve(cwd,file),existing=outputs.get(key(absolute))
    // A JSON candidate cannot replace the provenance of a native write target.
    if (existing && origin === 'checker-path') return
    if (existing && origin === 'tool-reported-output' && existing.origin === 'native-tool-input') return
    outputs.set(key(absolute),{file:absolute,callId,origin})
  }
  for (const call of calls) {
    if(call.status!=='completed')continue
    const file = call.observation?.artifactPath
    if(typeof file==='string')nominate(file,call.callId,call.observation?.artifactOrigin??'native-tool-input')
    const files=call.observation?.artifactPaths
    if(Array.isArray(files)&&files.length<=100)for(const candidate of files)if(typeof candidate==='string'&&candidate.trim()&&candidate.length<=4096&&!candidate.includes('\0'))nominate(candidate,call.callId,'tool-reported-output')
    const check=call.observation?.artifactCheck
    if(check?.path&&check.sha256)nominate(check.path,call.callId,'checker-path')
    const selfCheck = call.observation?.fileSelfCheck
    if (selfCheck && !outputs.has(key(path.resolve(cwd, selfCheck.path)))) nominate(selfCheck.path, call.callId, 'child-self-check')
  }
  const checks = calls.filter(c => c.observation?.artifactCheck).map(c => ({
    callId: c.callId, tool: c.name, ...c.observation.artifactCheck, completed: c.status === 'completed',
  }))
  const selfChecks = calls.filter(c => c.status === 'completed' && c.observation?.fileSelfCheck).map(c => ({
    callId: c.callId, tool: c.name, ...c.observation.fileSelfCheck,
  }))
  return [...outputs.values()].map(({file,callId,origin}, index) => {
    const base = {path: path.relative(cwd, file).replaceAll('\\', '/'), callId, origin, checkedAt: new Date().toISOString()}
    if (index >= 100) return {...base, status:'not-inspected', reason:'inspection-file-limit', checkerPassed:false}
    try {
      guardPath(file, cwd)
      if (inputNames.has(key(file))) return {...base, status: 'input-modified', checkerPassed: false}
      const info = fs.statSync(file)
      if (!info.isFile() || info.size > 32 * 1024 * 1024) return {...base, status: 'not-inspected', checkerPassed: false}
      const sha256 = contentHash(fs.readFileSync(file))
      const reported = selfChecks.filter(check => key(path.resolve(cwd, check.path)) === key(file))
      const lastSelfCheck = reported.at(-1)
      const applicable = reported.filter(check => check.sha256 === sha256)
      const selfCheckStatus = lastSelfCheck?.sha256 !== sha256 ? 'file-changed'
        : applicable.some(check => check.passed !== lastSelfCheck.passed) ? 'conflicting'
          : lastSelfCheck.passed ? 'matched' : 'failed'
      const relevant = checks.filter(c => !c.path || key(path.resolve(cwd,c.path)) === key(file))
      const matches = relevant.filter(c => c.sha256 === sha256)
      const byTool = new Map(matches.map(check => [check.tool, check]))
      const latestChecks = [...byTool.values()]
      const latest = latestChecks.find(c => !c.completed || c.passed !== true) ?? latestChecks.at(-1)
      const missingCheckers = declared.filter(check => !byTool.has(check.tool)).map(check => check.tool)
      // A completed checker with no machine-readable boolean is unverified.
      // A plain-text "pass" is never guessed into a structured result.
      return {...base, size: info.size, sha256,
        ...(lastSelfCheck ? {selfCheck: {...lastSelfCheck, status: selfCheckStatus}} : {}),
        status: !latest ? relevant.length ? 'no-check-for-final-bytes' : 'not-checked'
          : !latest.completed ? 'checker-error' : latest.passed === true ? 'checker-passed'
            : latest.passed === false ? 'checker-failed' : 'checker-outcome-unverified',
        ...(latest?.passed === true && missingCheckers.length ? {status: 'required-checkers-missing'} : {}),
        checkerPassed: latest?.completed === true && latest.passed === true && !missingCheckers.length,
        missingCheckers,
        checks: matches, evidenceScope: 'declared-checker-on-exact-bytes', scientificValidation: false}
    } catch (error) {return {...base, status: 'unavailable', error: error.message, checkerPassed: false}}
  })
}

export function deliverySummary(artifacts, declared = []) {
  const pending = declared.length ? artifacts.filter(a => !a.checkerPassed)
    .map(a => ({path: a.path, status: a.status, missingCheckers: a.missingCheckers ?? []})) : []
  const status = !artifacts.length ? 'not-covered'
    : !declared.length ? 'no-checker-declared'
      : pending.length ? 'needs-review' : 'declared-checks-passed'
  return {status,
    observedFiles: artifacts.length, checkedFiles: artifacts.filter(a => a.checkerPassed).length, pending,
    checkersDeclared: declared.map(c => c.tool), scope: 'declared checks on observed final file bytes; not task quality or medical correctness',
    next: pending.length ? 'repair-or-check-final-files; do not claim final validation' : null}
}
