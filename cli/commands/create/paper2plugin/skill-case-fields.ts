// LOCKED: false
import assert from 'node:assert/strict'
import {isDeepStrictEqual} from 'node:util'
import {object,parseUnambiguousJson,text} from '../../metaharness/manifest.js'
// Bound each generation separately. The final receipt binds the complete
// pair even if the public fields span more than one batch.
export const fieldBatchSize=8
export const maxFieldBatches=3
export const maxCaseFields=fieldBatchSize*maxFieldBatches
// A public test input may need several complete records or a source table.
// Both inputs and their field contracts still share the case-file limit.
export const maxPaperProbeChars=24_576

interface FieldBase {nullable:boolean;description:string}
export type CaseField =
  | (FieldBase & {type:'number'|'boolean'|'string'})
  | (FieldBase & {type:'enum';values:string[]})
  | (FieldBase & {type:'array';items:CaseField})
  | (FieldBase & {type:'object';properties:Record<string,CaseField>})

const schemaPrefix='json-schema '
const maxFieldDescription=600
const maxScalarDescription=4096
const maxStructuredDescription=16384
// Bound recursive schemas independently of each field's serialized size.
export const maxStructuredDepth=6
const structured=(field:CaseField)=>field.type==='array' || field.type==='object' || field.type==='string'

export class CaseFieldFormatError extends assert.AssertionError {
  constructor(message:string){super({message})}
}

// Records use named properties with a fixed contract. When the number of
// objects depends on the input, an array can retain every object's result.
export function fieldNames(fields:unknown,limit=maxCaseFields,label='fields') {
  try{
    assert(fields && typeof fields==='object'&&!Array.isArray(fields),
      label+' 需要以字段名为键的对象，每个值都是完整字段定义。')
    const definitions=object(fields)
    assert(!Object.hasOwn(definitions,'ruleIds'),'ruleIds 必须是与 fields 同级的原文引用对象，不属于字段表或嵌套 properties。')
    const names=Object.keys(definitions)
    assert(names.length && names.length<=limit,label+' 需要 1 至 '+limit+' 个核心字段，实际为 '+names.length+' 个。')
    for(const [index,name] of names.entries()) {
      assert(/^[a-z][a-z0-9_]{0,47}$/.test(name),label+' 第 '+(index+1)+' 个字段名需以小写字母开头，仅含小写字母、数字或下划线，最长 48 字符。')
    }
    return definitions
  }catch(error){
    if(error instanceof assert.AssertionError)throw new CaseFieldFormatError(error.message)
    throw error
  }
}

export function readCaseField(raw:unknown,label:string,depth=0):CaseField {
  assert(depth<=maxStructuredDepth,label+' 的结构层级最多为 '+maxStructuredDepth+'。')
  assert(raw && typeof raw==='object' && !Array.isArray(raw),
    label+' 需要包含 type、nullable 和 description 的字段定义对象。数组的 items 也须使用完整定义。')
  const shape=object(raw)
  const allowed=['type','nullable','description','values','items','properties']
  const unknown=Object.keys(shape).filter(key=>!allowed.includes(key))
  assert(!unknown.length,label+' 含未声明字段 '+unknown.slice(0,8).map(key=>key.slice(0,48)).join(', ')+'。仅使用本次字段规格，不附加其他 JSON Schema 关键字。')
  const {type,nullable,description,values,items,properties}=shape
  assert(typeof nullable==='boolean',label+'.nullable 须明确是否允许 null。')
  assert(typeof description==='string'&&description.trim(),label+'.description 必须是说明本字段含义的非空字符串。')
  assert(description.length<=maxFieldDescription,label+'.description 最多 '+maxFieldDescription+' 个字符，本次为 '+description.length+' 个字符。保留条件、单位和统计口径，把各子项的含义放入对应字段。')
  const base={nullable,description:text(description,label+'.description',maxFieldDescription)}
  switch(type){
    case 'enum':
      assert(items===undefined && properties===undefined,label+' enum 只能定义 values。')
      assert(Array.isArray(values) && values.length>=2 && values.length<=16 && values.length===new Set(values).size &&
        values.every(v=>typeof v==='string' && v.trim()===v && v.length && v.length<=100),label+'.values 需要 2 到 16 个不重复的短枚举值。')
      return {type,...base,values:values as string[]}
    case 'array':
      assert(values===undefined && properties===undefined,label+' array 需要 items。')
      return {type,...base,items:readCaseField(items,label+'.items',depth+1)}
    case 'object':
      assert(values===undefined && items===undefined,label+' object 需要 properties。')
      return {type,...base,properties:Object.fromEntries(Object.entries(fieldNames(properties,16,label+'.properties')).map(
        ([name,field])=>[name,readCaseField(field,label+'.properties.'+name,depth+1)]))}
    case 'number':
    case 'boolean':
    case 'string':
      assert(values===undefined && items===undefined && properties===undefined,label+' 标量不允许 values、items 或 properties。')
      return {type,...base}
    default:
      throw Error(label+'.type 只允许 number、boolean、enum、string、array 或 object。')
  }
}

export function caseFieldDescription(field:CaseField,label:string) {
  const format=field.type+(field.type==='enum'?' '+JSON.stringify(field.values):'')+(field.nullable?' | null':'')
  const value=structured(field)?schemaPrefix+JSON.stringify(field):format+'。'+field.description
  const limit=structured(field)?maxStructuredDescription:maxScalarDescription
  assert(value.length<=limit,label+' 序列化后的公开定义最多 '+limit+' 字符，本次为 '+value.length+'。保留真实结果字段，缩短重复的父级说明。')
  return text(value,label,limit)
}

export function paperFields(fields:unknown) {
  const definitions=fieldNames(fields)
  for(const [name,value] of Object.entries(definitions)) {
    const label='fields.'+name
    const field=text(value,label,typeof value==='string'&&value.startsWith(schemaPrefix)?maxStructuredDescription:maxScalarDescription)
    if(field.startsWith(schemaPrefix)){
      const schema=readCaseField(parseUnambiguousJson(field.slice(schemaPrefix.length)),label)
      assert(structured(schema) && caseFieldDescription(schema,label)===field,label+' 结构化字段定义不一致。')
    }
  }
  return definitions as Record<string,string>
}

// Reconstruct only explicit public types. Older free-text field descriptions
// continue to use the original scalar assertions.
export function publishedFieldDefinitions(fields:Record<string,string>) {
  const typed:Record<string,CaseField>={}
  for(const [name,field] of Object.entries(fields)) {
    const label='fields.'+name
    if(field.startsWith(schemaPrefix)){
      const schema=readCaseField(parseUnambiguousJson(field.slice(schemaPrefix.length)),label)
      assert(structured(schema) && caseFieldDescription(schema,label)===field,label+' 结构化字段定义不一致。')
      typed[name]=schema
      continue
    }
    // Match serialized enum strings, including delimiters inside a value.
    const match=/^(number|boolean|enum (\[\s*"(?:[^"\\]|\\.)*"(?:\s*,\s*"(?:[^"\\]|\\.)*")*\s*\]))( \| null)?。([\s\S]+)$/.exec(field)
    if(!match)continue
    typed[name]=readCaseField({type:match[2]?'enum':match[1]!,nullable:!!match[3],description:match[4]!,
      ...(match[2]?{values:parseUnambiguousJson(match[2])}:{})},label)
  }
  return typed
}

// Resolve a public column name without inspecting either answer. The only
// array step is [] so row identifiers can never become part of the contract.
export function declaredCaseField(definitions:Record<string,CaseField>,path:string):CaseField|undefined {
  const name=/^[a-z][a-z0-9_]{0,47}/.exec(path)?.[0]
  if(!name||!Object.hasOwn(definitions,name))return
  let field=definitions[name]!,suffix=path.slice(name.length)
  while(suffix){
    if(field.type==='array'&&suffix.startsWith('[]')){
      field=field.items
      suffix=suffix.slice(2)
    }else{
      const property=/^\.([a-z][a-z0-9_]{0,47})/.exec(suffix)
      if(!property||field.type!=='object'||!Object.hasOwn(field.properties,property[1]!))return
      field=field.properties[property[1]!]!
      suffix=suffix.slice(property[0].length)
    }
  }
  return field
}

// Values in a new structured contract must satisfy the entire typed shape.
// Short strings can only identify or select literal content from this input;
// derived labels require an explicit enum, not a free-form reference answer.
export function validateCaseField(field:CaseField,value:unknown,label:string,input?:string):void {
  if(value===null){
    assert(field.nullable,label+' 不允许 null。')
    return
  }
  switch(field.type){
    case 'number':
      assert(typeof value==='number' && Number.isFinite(value),label+' 需要数字。')
      return
    case 'boolean':
      assert(typeof value==='boolean',label+' 需要布尔值。')
      return
    case 'enum':
      assert(typeof value==='string' && field.values.includes(value),label+' 不在已定义的枚举中。')
      return
    case 'string':
      assert(typeof value==='string' && value.trim()===value && value.length>0 && value.length<=100 &&
        typeof input==='string' && input.includes(value),label+' 需要本条输入中逐字出现的短字符串。')
      return
    case 'array':
      assert(Array.isArray(value) && value.length<=100,label+' 需要至多 100 项的有序数组。')
      value.forEach((item,i)=>validateCaseField(field.items,item,label+'['+i+']',input))
      return
    case 'object': {
      const names=Object.keys(field.properties),row=object(value,names)
      for(const name of names) {
        assert(Object.hasOwn(row,name),label+' 缺少 '+name+'。')
        validateCaseField(field.properties[name]!,row[name],label+'.'+name,input)
      }
      return
    }
  }
}

export function sameCaseValue(left:unknown,right:unknown) {
  return left===right || left!==null && typeof left==='object' && isDeepStrictEqual(left,right)
}

// A typed value rejected at a known public field is a format diagnosis.
// Keep the field name and parser message, never the candidate value.
export class CaseValueFormatError extends Error {
  constructor(readonly field:string,message:string) {super(message)}
}

// Keep the original partial assertion format for legacy fields. Only a
// typed structured schema can authorize arrays or records in paper cases.
export function paperResultRow(value:unknown,fields:Record<string,string>,input:string,label:string) {
  const names=Object.keys(fields),typed=publishedFieldDefinitions(fields)
  const row=object(value,names)
  for(const name of names){
    const field=typed[name],v=row[name],at=label+'.'+name
    assert(Object.hasOwn(row,name),at+' 必须存在。')
    try {
      if(field && structured(field))validateCaseField(field,v,at,input)
      else assert(v===null || typeof v==='boolean' || Number.isFinite(v) || typeof v==='string' && v.trim() && v.length<=100,
        at+' 必须为数字、布尔值、1 至 100 字符的短枚举或 null。结构化结果需要明确的公开字段定义。')
    }catch(error){
      if(!(error instanceof assert.AssertionError))throw error
      throw new CaseValueFormatError(name,error.message)
    }
  }
  return row
}

export function paperResultRows(values:unknown,fields:Record<string,string>,inputs:readonly string[],label:string) {
  assert(Array.isArray(values) && values.length===2 && inputs.length===2,label+' 只含两行对象，按本次 inputs 顺序逐行对应。')
  return values.map((value,i)=>paperResultRow(value,fields,inputs[i]!,label+'['+i+']'))
}
