// LOCKED: false
import assert from 'node:assert/strict'
import {accessSync, constants, lstatSync, realpathSync} from 'node:fs'
import {isAbsolute, normalize, sep} from 'node:path'

export const resourceTypes = ['model','dataset','knowledge-base','service','software'] as const

/** Only the interface's configuration name belongs in a component or receipt. */
export interface RequiredResource {
  type: typeof resourceTypes[number]
  name: string
  required: boolean
  configRef: string
}

export function readRequiredResources(value: unknown): RequiredResource[] {
  if (value === undefined) return []
  assert(Array.isArray(value) && value.length <= 32, 'requiredResources must be an array of at most 32 resources')
  const seen = new Set<string>()
  return value.map(raw => {
    assert(raw && typeof raw === 'object' && !Array.isArray(raw) &&
      Object.keys(raw).every(k => ['type','name','required','configRef'].includes(k)) &&
      resourceTypes.includes(raw.type) && typeof raw.required === 'boolean' &&
      typeof raw.name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._+()-]{0,119}$/u.test(raw.name) &&
      typeof raw.configRef === 'string' && /^[A-Z][A-Z0-9_]{1,127}$/.test(raw.configRef),
    'invalid requiredResources entry: expected type, name, required and uppercase configRef only')
    assert(!seen.has(raw.configRef), 'duplicate resource configRef ' + raw.configRef)
    seen.add(raw.configRef)
    return {type:raw.type, name:raw.name, required:raw.required, configRef:raw.configRef}
  })
}

// For existing services the installer may only know a configuration name.
export function withServiceRefs(resources: RequiredResource[] = [], configRefs: readonly string[]) {
  const fields = readRequiredResources(resources)
  for (const configRef of configRefs) {
    const known = fields.find(r => r.configRef === configRef)
    if (known) known.required = true
    else fields.push({type:'service', name:configRef.slice(0,120), required:true, configRef})
  }
  return readRequiredResources(fields)
}

// An optional 'uses' relation never makes its provider a prerequisite.
export function mergeResources(own: RequiredResource[] = [], ...requiredProviders: (RequiredResource[] | undefined)[]) {
  const merged = new Map<string, RequiredResource>()
  for (const r of [...own, ...requiredProviders.flatMap(list => list ?? [])]) {
    const prior = merged.get(r.configRef)
    assert(!prior || prior.type === r.type, 'conflicting resource types for ' + r.configRef)
    merged.set(r.configRef, prior ? {...prior, required: prior.required || r.required} : r)
  }
  return readRequiredResources([...merged.values()])
}

export function resourceFields(requiredResources?: RequiredResource[]) {
  return requiredResources?.length ? {requiredResources} : {}
}

// Configuration is a prerequisite only. Never return the value, load weights,
// run the configured executable, or pass credentials to generated code.
function resourceIssue(resource:RequiredResource,env:NodeJS.ProcessEnv) {
  const value=env[resource.configRef]
  if (!value?.trim()) return '未设置'
  if (resource.type==='service') return
  if (!isAbsolute(value) || value.split(sep).includes('..')) return '需要绝对路径'
  try {
    if (realpathSync(value)!==normalize(value).replace(/[\\/]$/,'')) return '请使用实际路径，避开符号链接'
    const info=lstatSync(value)
    if (resource.type==='software' ? !info.isFile() : !info.isFile() && !info.isDirectory()) return '文件类型不符'
    accessSync(value,resource.type==='software' ? constants.X_OK : constants.R_OK)
  } catch (error) {
    const code=(error as NodeJS.ErrnoException).code
    if (code==='ENOENT' || code==='ENOTDIR') return '路径不存在'
    return resource.type==='software'?'文件不可执行':'无法读取'
  }
}

export function missingResources(resources: readonly RequiredResource[], env: NodeJS.ProcessEnv = process.env) {
  return resources.filter(r=>r.required && resourceIssue(r,env)).map(r=>r.configRef)
}

export function resourceHint(refs: readonly string[], resources:readonly RequiredResource[]=[],env?:NodeJS.ProcessEnv) {
  const notes=refs.map(ref=>{
    const field=resources.find(r=>r.configRef===ref)
    if (!field) return ref
    const input=field.type==='service'?'服务配置或凭据，仅在本机设置':
      field.type==='software'?'可执行文件的绝对路径':'可读文件或目录的绝对路径'
    const issue=env && resourceIssue(field,env)
    return ref+'（'+field.name+'，'+input+(issue?'，'+issue:'')+'）'
  })
  return (env?'上次验收待补齐的资源 ':'缺少或无法访问必需资源 ') + notes.join(', ') + '。在本机配置后重新验收原组件。'
}
