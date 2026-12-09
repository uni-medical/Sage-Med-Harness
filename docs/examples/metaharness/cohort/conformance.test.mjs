// LOCKED: false
import assert from 'node:assert/strict'
import test from 'node:test'
import {pathToFileURL} from 'node:url'
assert(process.env.DSH_MED_PLUGIN_PATH,'run through create draft --paper FILE --role ROLE --self-checks FILE, then create build')
const m=await import(pathToFileURL(process.env.DSH_MED_PLUGIN_PATH).href),tools=[]
await m.apply({tools:{register(t){tools.push(t)}}},{})
assert.equal(tools.length,1)
const admission={patient_id:'p',admission:'2026-01-01T00:00:00Z',discharge:'2026-01-02T00:00:00Z',age:30,discharge_status:'alive'}
const lab=(id,value,overrides={})=>({lab_id:id,patient_id:'p',time:'2026-01-01T01:00:00Z',value,unit:'mg/dL',...overrides})
const compute=async(admissions,labs)=>tools[0].execute({admissions,labs})

test('independent audit: null/string/zero/negative/unknown unit/bad time are counted, not fatal',async()=>{
 const r=await compute([admission],[lab('a',null),lab('b','1'),lab('c',0),lab('d',-1),lab('e',1,{unit:'other'}),lab('f',1,{time:'invalid'}),lab('g',88.4,{unit:'umol/L'})])
 assert.equal(r.invalid_lab_rows,6);assert.deepEqual(r.baseline_mg_dl,{p:1});assert.equal(r.baseline_mean_mg_dl,1)
})
test('independent audit: missing baseline must be explicit null',async()=>{
 const r=await compute([admission],[]);assert.deepEqual(r.baseline_mg_dl,{p:null});assert.deepEqual(r.missing_baseline_ids,['p']);assert.equal(r.baseline_mean_mg_dl,null)
})
test('independent audit: dedup precedes validation and exact 24h boundary is included',async()=>{
 const r=await compute([admission],[lab('a',null),lab('a',5),lab('b',176.8,{unit:'umol/L',time:'2026-01-02T00:00:00Z'})])
 assert.equal(r.duplicate_lab_rows,1);assert.equal(r.invalid_lab_rows,1);assert.deepEqual(r.baseline_mg_dl,{p:2})
})
test('independent audit: discharge cap excludes a later but within-24h result',async()=>{
 const r=await compute([{...admission,discharge:'2026-01-01T02:00:00Z'}],[lab('a',1,{time:'2026-01-01T03:00:00Z'})]);assert.deepEqual(r.baseline_mg_dl,{p:null});assert.equal(r.invalid_lab_rows,0)
})
test('independent audit: exact 30d readmission and empty denominator',async()=>{
 const r=await compute([admission,{...admission,admission:'2026-02-01T00:00:00Z',discharge:'2026-02-02T00:00:00Z'}],[]);assert.equal(r.readmission_rate,1)
 const e=await compute([],[]);assert.equal(e.readmission_rate,null);assert.deepEqual(e.eligible_ids,[])
})
