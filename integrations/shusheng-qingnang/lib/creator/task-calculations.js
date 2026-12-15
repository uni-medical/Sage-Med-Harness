import path from 'node:path'
import {ensure, safeRelative, validateDelivery} from './contracts.js'
import {runIsolatedCalc} from './base-tools-runtime.js'

const operations = ['sum','count','mean','product','difference','ratio','percent']
const pair = new Set(['difference','ratio','percent'])
const buckets = ['below','within','above','missing']
const properties = {
  field:{type:'string'}, operation:{type:'string',enum:operations},
  inputs:{type:'array',items:{anyOf:[{type:'number'},{type:'null'}]},minItems:1,maxItems:256},
  range:{type:'object',additionalProperties:false,required:['lower','upper','bucket'],
    properties:{lower:{type:'number'},upper:{type:'number'},bucket:{type:'string',enum:buckets}},
    description:'Only for count with inline inputs in the same unit. Closed interval. Use null for missing or excluded observations.'},
  inputFile:{type:'string'}, column:{type:'string'},
  tolerance:{type:'number',minimum:0,description:'Absolute tolerance in the output unit. Defaults to zero.'},
}
export const calculationSchema = {type:'array',minItems:1,maxItems:16,items:{
  type:'object',additionalProperties:false,properties,required:['field','operation'],
}}

export function calculations(items) {
  ensure(Array.isArray(items) && items.length<=16,'Expected up to 16 calculations')
  validateDelivery({format:'json',requiredFields:items.map(c=>c?.field)})
  for (const c of items) {
    ensure(Object.keys(c).every(k=>Object.hasOwn(properties,k)) && operations.includes(c.operation) &&
      (c.tolerance===undefined || Number.isFinite(c.tolerance) && c.tolerance>=0),'Invalid operation or tolerance')
    if (c.range!==undefined) {
      const r=c.range
      ensure(c.operation==='count' && Array.isArray(c.inputs) && r && typeof r==='object' &&
        Object.keys(r).every(k=>Object.hasOwn(properties.range.properties,k)) && buckets.includes(r.bucket) &&
        Number.isFinite(r.lower) && Number.isFinite(r.upper) && r.lower<=r.upper &&
        (c.tolerance??0)===0,'Range counts require inline observations and an ordered closed interval')
    }
    if (c.inputs!==undefined) {
      ensure(c.inputFile===undefined && c.column===undefined && Array.isArray(c.inputs) &&
        c.inputs.length>0 && c.inputs.length<=256 && Array.from(c.inputs).every(n=>Number.isFinite(n) || (c.range && n===null)) &&
        (!pair.has(c.operation) || c.inputs.length===2),'Use finite operands or one file column')
    } else {
      const file = safeRelative(c.inputFile)
      ensure(!file.split('/').some(p=>p.startsWith('.')) && path.basename(file).toLowerCase()!=='creator-state.json' &&
        /\.(csv|tsv|json)$/i.test(file),'Use a task-relative CSV, TSV or JSON input')
      validateDelivery({format:'json',requiredFields:[c.column]})
    }
  }
  return structuredClone(items)
}

export function inputPaths(contract) {
  const paths = [...new Set([contract.answer,...contract.files].flatMap(r=>r?.calculations ?? [])
    .map(c=>c.inputFile).filter(Boolean))]
  const outputs = new Set(contract.files.map(f=>f.path.toLowerCase()))
  ensure(paths.length<=8 && paths.every(p=>!outputs.has(p.toLowerCase())),'Use up to eight input files distinct from outputs')
  return paths
}

// Only this fixed expression runs in the med_calc isolate. No task text becomes code.
const recalculate = String.raw`
const tables = data.formats.map((format,i)=>{
  try {
    if (format==='json') return JSON.parse(files[i])
    if (format==='csv') return stats.parseCsv(files[i])
    if (format==='tsv') return stats.parseTsv(files[i])
  } catch { /* An invalid table affects only the jobs that reference it. */ }
  return null
})
return data.jobs.map(({operation,inputs,key,column,range})=>{
  if (operation==='count' && range) {
    return inputs.filter(n=>(n===null?'missing':n<range.lower?'below':n>range.upper?'above':'within')===range.bucket).length
  }
  const rows = tables[key]
  const values = inputs ?? (Array.isArray(rows) ? rows.map(r=>r && typeof r==='object' && Object.hasOwn(r,column) ? r[column] : null) : [])
  if (!values.length || !values.every(Number.isFinite)) return null
  if (operation==='count') return values.length
  if (operation==='product') return values.reduce((a,b)=>a*b,1)
  if (operation==='sum' || operation==='mean') {
    const sum = values.reduce((a,b)=>a+b,0)
    return operation==='sum' ? sum : sum/values.length
  }
  if (values.length!==2) return null
  const [a,b] = values
  if (operation==='difference') return a-b
  if (b===0) return null
  return a/b * (operation==='percent' ? 100 : 1)
})`

export async function calculationChecks(outputs,inputs,signal) {
  const jobs = outputs.flatMap(({rule,text,source})=>{
    if (!rule.calculations) return []
    let value
    try { value=JSON.parse(text) } catch { /* A malformed draft fails each target. */ }
    return rule.calculations.map(c=>({source,c,actual:value && typeof value==='object' && !Array.isArray(value) && Object.hasOwn(value,c.field) ? value[c.field] : null}))
  })
  if (!jobs.length) return []
  // Bypass batch pre-parsing: a single syntax error there would suppress all results.
  const files = inputs.map(({text},i)=>({key:String(i),text,format:'text'}))
  const data = {
    formats:inputs.map(f=>path.extname(f.path).slice(1).toLowerCase()),
    jobs:jobs.map(({c})=>({...c,key:inputs.findIndex(f=>f.path===c.inputFile)})),
  }
  const run = await runIsolatedCalc(recalculate,JSON.stringify({data,files}),10000,signal)
  signal?.throwIfAborted()
  return jobs.map(({source,c,actual},i)=>{
    const expected = run.ok ? run.result?.[i] : null
    const measured = Number.isFinite(expected)
    return {source,dimension:'calculation',kind:c.operation,name:c.field,
      ...(measured ? {expected} : {unverified:true}),actual:Number.isFinite(actual) ? actual : null,
      passed:measured && Number.isFinite(actual) && Math.abs(actual-expected)<=(c.tolerance ?? 0)}
  })
}

// Bind public run_task arithmetic to the transferred bytes before model dispatch.
// Never use task output files, private benchmark checks or a prior answer as inputs.
export function deliveryCalculations(items,materials) {
  if (items===undefined) return null
  const rules=calculations(items)
  const paths=inputPaths({answer:{calculations:rules},files:[]})
  let bytes=0
  const inputs=paths.map(path=>{
    const item=materials.find(m=>m.name===path)
    ensure(item,'Calculation requires a transferred input file')
    bytes+=item.bytes.length
    ensure(bytes<=2*1024*1024,'Calculation inputs exceed 2 MiB')
    let text
    try { text=new TextDecoder('utf-8',{fatal:true}).decode(item.bytes) }
    catch { ensure(false,'Calculation inputs must be UTF-8') }
    return {path,text}
  })
  return {rules,inputs,delivery:{format:'json',requiredFields:rules.map(c=>c.field)}}
}

export async function verifyDeliveryCalculations(plan,text,signal) {
  const {rules,inputs}=plan
  let checks
  try {
    checks=await calculationChecks([{source:'answer',rule:{calculations:rules},text}],inputs,signal)
  } catch {
    // The Target has already run. Never replay it because verification was interrupted.
    checks=rules.map(c=>({name:c.field,kind:c.operation,unverified:true,passed:false}))
  }
  const fields=checks.map(({name,kind,passed,unverified})=>({
    field:name,operation:kind,status:unverified?'not-verified':passed?'passed':'mismatch'
  }))
  const status=fields.some(f=>f.status==='mismatch')?'mismatch':
    fields.every(f=>f.status==='passed')?'passed':'not-verified'
  return {status,fields,scope:'Checks only the declared operands, operations and tolerances. Source data, units and formulas require independent confirmation.'}
}
