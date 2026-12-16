import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {canonical, ensure, safeRelative} from './contracts.js'
import {guardPath} from './paths.js'

export function validateCheck(check) {
  ensure(check && typeof check === 'object' && !Array.isArray(check), 'Invalid check')
  ensure(['contains', 'equals', 'json-equals', 'min-length', 'json-field-equals', 'json-number'].includes(check.type), 'Unsupported check type')
  if (check.type === 'min-length') ensure(Number.isSafeInteger(check.value) && check.value >= 1 && check.value <= 100000, 'Invalid minimum length')
  else if (['contains', 'equals'].includes(check.type)) ensure(typeof check.value === 'string' && check.value.trim() && check.value.length <= 100000, 'Invalid check value')
  else ensure(Object.hasOwn(check, 'value'), 'JSON check requires value')
  if (['json-field-equals', 'json-number'].includes(check.type)) {
    ensure(typeof check.path === 'string' && check.path.length <= 1000 && (check.path === '' || check.path.startsWith('/')), 'Use a JSON Pointer path')
    ensure(!/~(?![01])/u.test(check.path), 'Invalid JSON Pointer escape')
    ensure(check.path.split('/').every(part => !['__proto__','prototype','constructor'].includes(part.replace(/~1/g,'/').replace(/~0/g,'~'))), 'Unsafe JSON Pointer')
  }
  if (check.type === 'json-number') {
    ensure(typeof check.value === 'number' && Number.isFinite(check.value), 'json-number requires a finite number')
    for (const key of ['absoluteTolerance','relativeTolerance']) ensure(check[key] === undefined || typeof check[key] === 'number' && Number.isFinite(check[key]) && check[key] >= 0, 'Invalid numeric tolerance')
    ensure(check.relativeTolerance === undefined || check.relativeTolerance <= 1, 'Relative tolerance must be at most 1')
  }
  ensure(check.required === undefined || typeof check.required === 'boolean', 'Invalid required check flag')
}

function pointer(value, key) {
  if (!key) return {found:true,value}
  for (const part of key.slice(1).split('/').map(p=>p.replace(/~1/g,'/').replace(/~0/g,'~'))) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value,part)) return {found:false}
    value=value[part]
  }
  return {found:true,value}
}

export function scoreText(task, text, evaluation={}) {
  let parsed, jsonOK=false
  const finiteJSON=value=>typeof value==='number'?Number.isFinite(value):!value||typeof value!=='object'||Object.values(value).every(finiteJSON)
  const tryJson = raw => { try { const v = JSON.parse(raw); if (finiteJSON(v)) { parsed = v; jsonOK = true; return true } } catch {} return false }
  if (!tryJson(text) && !evaluation.strictJson) {
    const fenced = String(text ?? '').trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
    if (fenced?.[1]) tryJson(fenced[1])
  }
  const checks=task.checks.map(c=>{
    let pass=false
    if(c.type==='contains')pass=text.includes(c.value) // Legacy presence check; deliberately not a semantic judge.
    if(c.type==='equals')pass=text.trim()===c.value.trim()
    if(c.type==='min-length')pass=text.trim().length>=c.value
    if(c.type==='json-equals')pass=jsonOK&&canonical(parsed)===canonical(c.value)
    if(c.type==='json-field-equals'||c.type==='json-number') {
      const field=jsonOK?pointer(parsed,c.path):{found:false}
      if(c.type==='json-field-equals')pass=field.found&&canonical(field.value)===canonical(c.value)
      else pass=field.found&&typeof field.value==='number'&&Number.isFinite(field.value)&&Math.abs(field.value-c.value)<=Math.max(c.absoluteTolerance??0,Math.abs(c.value)*(c.relativeTolerance??0))
    }
    return {...c,pass}
  })
  if(evaluation.protocol==='rsi-v3') {
    const qualityChecks=checks.filter(c=>c.role==='quality'),gates=checks.filter(c=>c.role==='gate')
    const requiresJSON=checks.some(c=>c.type.startsWith('json-'))
    return {valid:!!text.trim()&&(!requiresJSON||jsonOK)&&gates.every(c=>c.pass),quality:qualityChecks.length?qualityChecks.filter(c=>c.pass).length/qualityChecks.length:null,checks}
  }
  return {valid:text.trim().length>0&&checks.filter(c=>c.required).every(c=>c.pass),quality:checks.length?checks.filter(c=>c.pass).length/checks.length:null,checks}
}

/** Positive/negative fixtures are scorer tests, never Target tasks or training examples. */
export function calibrateChecks(task, strict=false, evaluation={}) {
  if(task.calibration===undefined) {ensure(!strict,'RSI v2 checks require positive and negative scorer calibration');return null}
  ensure(Array.isArray(task.calibration)&&task.calibration.length>=2&&task.calibration.length<=8,'Provide 2–8 calibration samples')
  let positive=false,negative=false
  for(const sample of task.calibration) {
    ensure(sample&&typeof sample.output==='string'&&sample.output.length<=100000&&typeof sample.valid==='boolean'&&Number.isFinite(sample.quality)&&sample.quality>=0&&sample.quality<=1,'Invalid scorer calibration sample')
    const actual=scoreText(task,sample.output,evaluation)
    ensure(actual.valid===sample.valid&&Math.abs(actual.quality-sample.quality)<1e-9,'Scorer calibration failed; correct the benchmark before measuring any Target')
    positive ||= sample.valid&&sample.quality===1
    negative ||= (evaluation.protocol==='rsi-v3'||!sample.valid)&&sample.quality<1
  }
  ensure(positive&&negative,'Calibration needs a fully correct sample and a rejected incorrect sample')
  return {status:'passed',samples:task.calibration.length,meaning:'Scorer regression fixtures only; no scientific or clinical validation'}
}

/** Read only a frozen declared UTF-8 result inside this trial; no evaluator code execution. */
export function readScoringArtifact(task,cwd) {
  safeRelative(task.outputFile)
  const target=guardPath(path.join(cwd,task.outputFile),cwd)
  const before=fs.lstatSync(target)
  ensure(before.isFile()&&before.nlink===1&&before.size<=1024*1024,'Scoring artifact must be a regular UTF-8 file of at most 1 MiB')
  const bytes=fs.readFileSync(target),after=fs.lstatSync(target)
  ensure(bytes.length===before.size&&before.ino===after.ino&&before.dev===after.dev&&before.mtimeMs===after.mtimeMs&&before.size===after.size,'Scoring artifact changed during read')
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
  return {text,bytes,source:{kind:'artifact',path:task.outputFile,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length}}
}
