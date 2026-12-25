// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir,writeFile} from 'node:fs/promises'
import {dirname,resolve} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {userEntryId} from '../../../core/catalog/user-inventory.js'
import {assertIntakePath,intakeHash,readIntakeFile} from '../../../core/shared/fs-lock.js'
import {pythonFieldTypes} from '../../../core/graph/python-interfaces.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {assertSecretFreeInstallSource} from '../../../core/installer/engine/install-execution.js'
import {object,parseUnambiguousJson,text} from '../../metaharness/manifest.js'
import {autoReceipt,generatedEntry,targetFiles} from '../entry-add-auto.js'
import type {EntryAddDraft} from '../entry-add-draft.js'
import {parsePythonCases} from '../python-checks.js'
import {authorReply} from './plan.js'
import {sourceReviewRule} from './plan-review.js'
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import {pythonComponentScope,pythonContractDescription,pythonInputs,pythonInputAnnotation,readPythonArgumentAdapters,type PythonArgumentAdapter,type PythonEntry,type PythonParameter} from './python-entries.js'
import {validateResultModel} from './python-result-model.js'
import {checkNativeInput,returnsRecords} from './python-json-types.js'
import type {AuthorSession} from './dsh-session.js'
import {mapBatches} from './planning-batches.js'
import {mechanismMaterials} from './case-source.js'
import type {Need,Proof,RoutingPlan,Target} from './routing.js'

type Citation=Proof & {functionIds:string[]}

// Keep only the original quotations for this command's requirements.
// A repo material may contain source or tests, even under a paper: ref.
function pythonCitations(paper:NonNullable<EntryAddDraft['paper']>,plan:RoutingPlan,item:Target,needs:Need[]) {
  const materials=mechanismMaterials(paper.materials,paper.ruleSupplement)
  const verified=new Set<string>(),citations=new Map<string,Citation>()
  function add({sourceRef,quote}:Proof,ids:string[]) {
    if(!sourceRef.startsWith('paper:'))return
    assert(/^paper:[1-9]\d*$/.test(sourceRef),'invalid paper evidence reference')
    const source=materials[Number(sourceRef.slice(6))-1]
    assert(source && !source.referenceOnly,'missing reviewed Python paper source')
    if(source.repoProbe)return
    if(!verified.has(sourceRef)){
      assert(plan.sourceDigests[sourceRef]===snapshotDigest(source.text),'Python paper source changed')
      verified.add(sourceRef)
    }
    assert(typeof quote==='string' && quote.trim() && source.text.includes(quote),'Python paper citation changed')
    const key=JSON.stringify([sourceRef,quote])
    const row=citations.get(key)??{sourceRef,quote,functionIds:[]}
    for(const id of ids)if(!row.functionIds.includes(id))row.functionIds.push(id)
    citations.set(key,row)
  }
  for(const need of needs)for(const part of need.parts??[need]){
    add(part.evidence,[need.id])
    for(const proof of part.supplementaryEvidence??[])add(proof,[need.id])
  }
  for(const proof of item.evidence)add(proof,item.functionIds)
  return [...citations.values()]
}

interface Subject {
  python:PythonEntry; entryId:string; target?:string; requirements:unknown[]
  argumentAdapters?:PythonArgumentAdapter[]
  component?:ReturnType<typeof pythonComponentScope>
  citations?:Citation[]
}

// Only the reviewed public contract goes to DSH. Never send the source tree,
// installed paths, test observations or implementation to a case author.
export async function pythonSubject(draft:EntryAddDraft,selector?:string):Promise<Subject|undefined> {
  const auto=autoReceipt(draft)
  let files:{filename:string;content:string}[],entryId:string,target:string|undefined
  let component:Subject['component']
  let citations:Citation[]=[]
  const requirements:unknown[]=[]
  if (auto) {
    const outcome=auto.outcomes.find(o=>o.id===selector && o.outcome==='generated')
    if (!outcome?.entryId || !outcome.entryId.startsWith('cli:') ||
        !generatedEntry(auto,outcome).stable_id.startsWith('paper-python:')) return
    entryId=outcome.entryId
    target=outcome.id
    const item=auto.routingPlan.items.find(t=>t.id===target)!
    component=pythonComponentScope(item,auto.routingPlan.items)
    const needs=auto.routingPlan.needs.filter(n=>item.functionIds.includes(n.id))
    assert(draft.paper && needs.length && needs.length===item.functionIds.length,'missing original Python requirements')
    citations=pythonCitations(draft.paper,auto.routingPlan,item,needs)
    for (const n of needs) {
      const {id,input,operation,output,success,constraints}=n
      requirements.push({id,input,operation,output,success,constraints})
    }
    files=targetFiles(draft,outcome)
  } else {
    const list=(draft.receipt as {entries?:{type:string;stable_id:string}[]}|undefined)?.entries
    const entry=list?.length===1 && list[0]
    if (!entry || entry.type!=='cli' || !entry.stable_id?.startsWith('paper-python:')) return
    entryId=userEntryId('cli',entry.stable_id)
    files=draft.input as typeof files
  }
  assert(draft.status==='produced' && Array.isArray(files),'review the produced Python command first')
  const meta=files.find(f=>f.filename==='paper.json'),source=files.find(f=>f.filename==='source.py')
  assert(meta && source,'missing Python command materials')
  const spec=object(parseUnambiguousJson(meta.content))
  const python=spec.python as PythonEntry
  assert(python?.name,'Python JSON checks require a named function or method. A script has only its reviewed startup check.')
  validateResultModel(python)
  const description=await pythonContractDescription(python,source.content)
  const argumentAdapters=readPythonArgumentAdapters(python,spec.argumentAdapters)
  return {python:{...python,description},entryId,requirements,...(argumentAdapters?{argumentAdapters}:{}),
    ...(target&&component?{target,component}:{}),...(citations.length?{citations}:{})}
}

function publicData(data:unknown) {
  const json=JSON.stringify(data)
  assertSecretFreeInstallSource(json)
  assert(Buffer.byteLength(json)<=128*1024 && !/(?:\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{20,}|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|https?:\/\/[^\s/"@]+:[^\s/"@]+@)/i.test(json),
    'use small public inputs without credentials')
}

// Match only the JSON types already understood by the interface registry.
// Unknown annotations remain the responsibility of the reviewed callable.
function checkAnnotation(value:unknown,annotation:string,label:string) {
  if (!annotation) return
  const {type,itemType,nullable}=pythonFieldTypes(annotation)
  if (value===null && nullable) return
  function matches(x:unknown,t:string) {
    if (t==='unknown') return true
    if (t==='integer') return Number.isSafeInteger(x)
    if (t==='array') return Array.isArray(x)
    if (t==='object') return x!==null && typeof x==='object' && !Array.isArray(x)
    return typeof x===t
  }
  assert(matches(value,type) && (!itemType || Array.isArray(value) && value.every(x=>matches(x,itemType))),
    label+' 需要与公开类型注解一致 '+annotation.slice(0,120))
}

function argumentsFor(params:PythonParameter[],raw:unknown,label:string,adapters?:PythonArgumentAdapter[],prefix='') {
  const values=object(raw,params.map(p=>p.name))
  for (const {name,required,annotation} of params) {
    if (required) assert(Object.hasOwn(values,name),label+' 缺少必填参数 '+name)
    if (!Object.hasOwn(values,name))continue
    const adapter=adapters?.find(a=>a.path===prefix+name)
    if(adapter&&'nativeType' in adapter)checkNativeInput(adapter.nativeType,values[name],label+'.'+name)
    else checkAnnotation(values[name],pythonInputAnnotation(prefix+name,annotation,adapters),label+'.'+name)
  }
}

export function checkPythonInputs(python:PythonEntry,inputs:unknown,adapters?:PythonArgumentAdapter[]) {
  assert(Array.isArray(inputs) && inputs.length===2,'inputs 需要正常、边界两行参数对象')
  publicData(inputs)
  for (const [i,input] of inputs.entries()) {
    const label='inputs['+i+']'
    if (python.method?.kind==='instance') {
      const {init,args}=object(input,['init','args'])
      argumentsFor(python.method.constructorParameters,init===undefined?{}:init,label+'.init',adapters,'init/')
      argumentsFor(python.parameters,args,label+'.args',adapters,'args/')
    } else argumentsFor(python.parameters,input,label,adapters)
  }
  // Use the same size/uniqueness checks as install verify.
  return parsePythonCases({schemaVersion:1,cases:inputs.map(input=>({input,expected:null}))}).map(c=>c.input)
}

type Author=(stage:'5-02-python'|'5-02-python-expected')=>ReturnType<typeof authorReply>
function unavailable(raw:Record<string,unknown>) {
  object(raw,['unavailable'])
  publicData(raw)
  return {unavailable:text(raw.unavailable,'unavailable',400)}
}

type PythonCaseDesign={unavailable:string} | {data:{schemaVersion:1;cases:{input:Record<string,unknown>;expected:unknown}[]}}
export async function derivePythonChecks(subject:Subject,author:Author):Promise<PythonCaseDesign> {
  const {python,requirements}=subject
  validateResultModel(python)
  // Docstrings can contain code examples where a credential is embedded
  // in another token. Never trim or redact a contract to fit the prompt.
  assert(!/(?:sk-|gh[pousr]_|github_pat_|hf_)[\w-]{20,}/i.test(python.description),
    'review the public Python contract for possible credentials')
  const arrays=subject.argumentAdapters?.filter(a=>'collection' in a)
  const native=subject.argumentAdapters?.flatMap(a=>'nativeType' in a?[{path:a.path,format:a.nativeType==='pathlib.Path'?
    '已有工作目录内的相对路径，须有可复验的文件或目录，不能猜路径':'非空 JSON 对象数组，各行列名相同，单元格为标量或 null'}]:[])
  const contract={name:python.name,description:python.description,parameters:pythonInputs(python).map(({signature,...field})=>field),
    ...(arrays?.length?{jsonArrays:arrays}:{}),
    ...(native?.length?{jsonArguments:native}:{}),
    ...(returnsRecords(python)?{jsonResult:'按行输出 JSON 对象数组。缺失数值为 null，仅支持默认行索引，列名必须是不重复的非空字符串'}:{}),
    instance:python.method?.kind==='instance',returns:python.returns,
    ...(python.resultModel?{resultFields:python.resultModel.fields.map(({name,annotation})=>({name,annotation}))}:{}),
    ...(subject.component?{component:subject.component}:{}),requirements,...(subject.citations?{citations:subject.citations}:{})}
  publicData(contract)
  const basis=section('python_contract',contract)+'\n'+sourceReviewRule
  const design=await author('5-02-python')(basis+'\n'+paperPrompts['5-02-python'],raw=>{
    if (Object.hasOwn(raw,'unavailable')) return unavailable(raw)
    return {inputs:checkPythonInputs(python,object(raw,['inputs']).inputs,subject.argumentAdapters)}
  })
  if ('unavailable' in design) return {unavailable:'设计两组输入时缺少依据。'+design.unavailable}
  const {inputs}=design
  const calculate=async (values:typeof inputs)=>author('5-02-python-expected')(
    [basis,section('inputs',values),paperPrompts['5-02-python-expected']].join('\n'),raw=>{
      if (Object.hasOwn(raw,'unavailable')) return unavailable(raw)
      const {expected}=object(raw,['expected'])
      assert(Array.isArray(expected) && expected.length===2,'expected 按输入顺序提供两个 JSON 结果')
      publicData(expected)
      expected.forEach((value,i)=>{
        const label='expected['+i+']'
        if(returnsRecords(python))return checkNativeInput('pandas.DataFrame',value,label,true)
        if(!python.resultModel)return checkAnnotation(value,python.returns,label)
        const fields=python.resultModel.fields
        const result=object(value,fields.map(f=>f.name))
        for(const {name,annotation} of fields){
          assert(Object.hasOwn(result,name),label+' 缺少返回字段 '+name)
          checkAnnotation(result[name],annotation,label+'.'+name)
        }
      })
      return {expected}
    })
  // Two fresh, blind sessions. Neither sees the other response, or stdout.
  const results=await mapBatches([inputs,[...inputs].reverse()],calculate)
  const a=results[0]!,b=results[1]!
  if ('unavailable' in a || 'unavailable' in b) {
    const gaps=new Set([a,b].flatMap(result=>'unavailable' in result?[result.unavailable]:[]))
    return {unavailable:'已设计两组输入。独立复算缺少依据。'+[...gaps].join(' / ')}
  }
  // Compare in the original order. Diagnostics never disclose either
  // answer or pass a prediction from one blind session into the other.
  const restored=[...b.expected].reverse()
  const mismatch=a.expected.flatMap((value,i)=>isDeepStrictEqual(value,restored[i])?[]:[i+1])
  if (mismatch.length)
    return {unavailable:'已设计两组输入。第 '+mismatch.join('、')+' 例独立复算不一致。请核对适用条件、返回格式、精度和确定性。'}
  if (isDeepStrictEqual(a.expected[0],a.expected[1]))
    return {unavailable:'独立复算一致，但两例返回值相同。请让边界输入触发可核对的结果差异。'}
  const data={schemaVersion:1 as const,cases:inputs.map((input,i)=>({input,expected:a.expected[i]}))}
  parsePythonCases(data)
  return {data}
}

export async function generatePythonChecks(subject:Subject,path:string) {
  const out=resolve(path)
  assert(path.endsWith('.json') && !path.split(/[\\/]/).includes('..'),'use --out FILE.json for Python checks')
  await assertIntakePath(out)
  assert(!await readIntakeFile(out,true,192*1024),'choose a new file for Python checks')
  const sessions:AuthorSession[]=[]
  const result=await derivePythonChecks(subject,stage=>authorReply(stage,sessions))
  if ('unavailable' in result) return {...result,sessions}
  assert(sessions.length>=3 && new Set(sessions.map(s=>s.sessionId)).size===sessions.length,'independent DSH checks required')
  const bytes=Buffer.from(JSON.stringify(result.data,null,2)+'\n')
  assert(bytes.length<=192*1024,'Python cases exceed 192 KiB')
  await mkdir(dirname(out),{recursive:true,mode:0o700})
  await assertIntakePath(out)
  await writeFile(out,bytes,{flag:'wx',mode:0o600})
  return {out,entryId:subject.entryId,...(subject.target?{target:subject.target}:{}),
    sha256:intakeHash(bytes),policySha256:snapshotDigest(result.data),format:'python-json',sessions}
}
