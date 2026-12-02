import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { componentHome } from './skill-imports.js'
import {configurationFields, configurationIdentity} from './component-configuration.js'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const within = (root, target) => {const r = relative(resolve(root),resolve(target)); return r === '' || r !== '..' && !r.startsWith('..'+sep) && !isAbsolute(r)}
async function bytes(path, limit = 4 * 1024 * 1024) {
  let cursor = resolve(path)
  while (true) {
    const s = await lstat(cursor); assert(!s.isSymbolicLink(), 'MCP preparation cannot follow links')
    if (cursor === resolve(path)) assert(s.isFile() && s.nlink === 1 && s.size <= limit, 'Invalid MCP preparation file')
    const parent=dirname(cursor);if(parent===cursor)break;cursor=parent
  }
  return await readFile(path)
}
const json = async path => JSON.parse(await bytes(path))
const ownerFile = home => join(home,'.qingnang-component-home.json')
const owner = (root,entryId) => ({schemaVersion:1,kind:'qingnang-creator-mcp',creatorRoot:resolve(root),entryId})
async function verifyHome(root,entryId) {
  const home=componentHome(root,entryId)
  assert(JSON.stringify(await json(ownerFile(home)))===JSON.stringify(owner(root,entryId)), 'MCP component home belongs to another Creator or Entry')
  return home
}
/** A short, stable Windows runtime cache. Ownership is checked before the
 * original installer can write; no existing unowned environment is adopted. */
export async function prepareMcpHome(root,entryId) {
  const home=componentHome(root,entryId)
  assert(process.platform!=='win32'||home.length<=140, 'MCP cache path exceeds the Windows launcher budget; a shorter Windows home is required')
  for(let cursor=home;;cursor=dirname(cursor)) {
    const s=await lstat(cursor).catch(e=>{if(e.code!=='ENOENT')throw e})
    assert(!s?.isSymbolicLink(), 'MCP cache cannot follow symlinks or junctions')
    if(dirname(cursor)===cursor)break
  }
  await mkdir(home,{recursive:true})
  if(!(await lstat(ownerFile(home)).catch(e=>{if(e.code!=='ENOENT')throw e}))) {
    assert((await readdir(home)).length===0, 'Refusing to adopt an unowned MCP directory')
    try {await writeFile(ownerFile(home),JSON.stringify(owner(root,entryId))+'\n',{flag:'wx',mode:0o600})}
    catch(e) {if(e.code!=='EEXIST')throw e}
  }
  return await verifyHome(root,entryId)
}

export function installationSupport(plan, {allowCredentialReferences=false} = {}) {
  if(plan.type==='skill')return {supported:true,activation:'bundle-skill',scope:'isolated-preparation-then-agent-preset',businessVerified:false}
  if(plan.type!=='mcp')return {supported:false,status:'requires-native-adapter',scope:'plan-only',reason:'This Creator version has no current-runtime activation adapter for '+plan.type}
  const d=plan.details??{}
  if(d.transport!=='stdio'||d.providerKind!=='pypi')return {supported:false,status:'requires-native-adapter',scope:'plan-only',reason:'MCP preparation currently supports reviewed PyPI stdio distributions; other launch recipes need a native adapter.'}
  if((d.headerBindings??[]).length||(d.requiredArgs??[]).length)return {supported:false,status:'requires-configuration',scope:'isolated-preparation',required:[...(d.envRefs??[]),...(d.requiredArgs??[])],reason:'This launch recipe requires header/argument adaptation; entering an API key alone cannot activate it.'}
  if(!/^\d+\.\d+\.\d+(?:[a-zA-Z0-9.+-]*)$/.test(d.version??'')||!/^sha256:[a-f0-9]{64}$/.test(d.integrity??'')||!d.providerPath||!/^[A-Za-z0-9_-]{1,80}$/.test(d.expectedTool??d.selectedTool??''))return {supported:false,status:'requires-native-adapter',scope:'plan-only',reason:'The MCP plan must pin an integrity-checked wheel and a concrete supported selected tool name.'}
  try {configurationFields(plan)} catch {return {supported:false,status:'requires-native-adapter',scope:'plan-only',reason:'Unsupported service environment references; this form cannot configure launcher controls.'}}
  if((d.envRefs??[]).length&&!allowCredentialReferences)return {supported:false,status:'requires-configuration',scope:'isolated-preparation',configurable:true,required:d.envRefs,reason:'Configure this component in the plugin API form. Never paste credentials into the conversation.'}
  return {supported:true,activation:'native-mcp-in-agent-preset',scope:'isolated-preparation-then-agent-preset',...(d.envRefs?.length?{configurable:true}:{}),portable:false,businessVerified:false}
}

/** Exact alpha.2 mcp-client naming seam (64 chars, identity hash on truncation). */
export function publicMcpName(serverName,rawName) {
  const joined=`mcp__${serverName}__${rawName}`,normalized=joined.replace(/[^A-Za-z0-9_-]/g,'_')
  return normalized===joined&&normalized.length<=64?normalized:normalized.slice(0,51)+'_'+hash(`${serverName}\0${rawName}`).slice(0,12)
}

/** A narrow bridge over a real DSH-Med receipt, not another package installer.
 * Credentials and arbitrary Loader expressions are deliberately not imported. */
export async function snapshotMcp(root, entryId, outcome, parseYaml) {
  assert(outcome.status === 'installed' && outcome.plan?.type === 'mcp', 'Expected a completed native MCP installation')
  assert(/^mcp-[a-f0-9]{24}$/.test(outcome.installationId), 'Invalid MCP installation id')
  const home=await verifyHome(root,entryId), receiptPath=join(home,'dsh-med','receipts',outcome.installationId+'.json')
  const receipt=await json(receiptPath), plan=receipt.plan
  assert(receipt.schemaVersion === 2 && receipt.installationId === outcome.installationId && plan?.type === 'mcp', 'MCP receipt identity mismatch')
  assert(receipt.installedPath === outcome.installedPath && plan.resolvedSource === outcome.plan.resolvedSource, 'MCP preparation source mismatch')
  assert(resolve(receipt.installedPath) === join(home,'cordis.patch.yml'), 'MCP patch is outside the isolated component home')
  assert(!plan.requiresAllowUnreviewed && ['catalog-reviewed','provider-metadata'].includes(plan.verification), 'MCP source must have an accepted installation plan')
  assert(plan.revision && /^[a-f0-9]{40}$/i.test(plan.revision) || /^[^@\s]+@\d+\.\d+\.\d+/.test(plan.resolvedSource), 'MCP source must be pinned')
  const parse=parseYaml??(async text=>{
    const yaml=await import('js-yaml')
    const envType=new yaml.Type('tag:yaml.org,2002:js',{kind:'scalar',construct:value=>{
      const match=/^process\.env\.([A-Z][A-Z0-9_]{1,79})$/.exec(value)
      assert(match,'Only exact native environment references are supported')
      return {$medEnv:match[1]}
    }})
    return yaml.load(text,{schema:yaml.DEFAULT_SCHEMA.extend([envType])})
  })
  const patchBytes=await bytes(receipt.installedPath), patch=await parse(patchBytes.toString('utf8'))
  assert(Array.isArray(patch), 'MCP patch must be a sequence')
  const rows=patch.flatMap(p=>p.insert??[]).filter(p=>p.name==='@deepseek-ai/dsh-mcp-client')
  assert(rows.length===1 && rows[0].config?.serverName===plan.details.serverName, 'Expected one owned MCP client declaration')
  const config=rows[0].config
  assert(Object.keys(config).every(k=>['serverName','transport','command','args','cwd','env','url','headers'].includes(k)), 'Unsupported MCP configuration')
  assert(!Object.keys(config.headers??{}).length, 'MCP headers require an explicit runtime adapter')
  const fields=configurationFields(plan), declared=fields.map(f=>f.name), environment=config.env??{}
  assert(Object.keys(environment).length===declared.length && declared.every(name=>environment[name]?.$medEnv===name && Object.keys(environment[name]).length===1),'MCP environment must contain only the exact declared native references')
  // Replace Loader expressions with a private native record reference, never values.
  if(declared.length)config.env={}
  const credentials=declared.length?{...configurationIdentity(root,entryId,plan)}:null
  const artifacts=[{path:ownerFile(home),sha256:hash(await bytes(ownerFile(home)))},{path:receiptPath,sha256:hash(await bytes(receiptPath))},{path:receipt.installedPath,sha256:hash(patchBytes)}]
  if(config.transport==='stdio') {
    assert(isAbsolute(config.command) && within(home,config.command), 'MCP executable must be owned by the isolated preparation')
    assert(config.cwd===undefined || isAbsolute(config.cwd)&&within(home,config.cwd), 'MCP working directory escaped its preparation')
    // Native Python console launchers use a multiline `-c` argument. This is
    // an argv array passed without a shell; newlines are legitimate bytes.
    assert(Array.isArray(config.args??[]) && (config.args??[]).length<=100 && (config.args??[]).every(a=>typeof a==='string'&&!a.includes('\0')&&Buffer.byteLength(a)<=65536) && Buffer.byteLength(JSON.stringify(config.args??[]))<=262144, 'Invalid MCP argv')
    artifacts.push({path:config.command,sha256:hash(await bytes(config.command,64*1024*1024))})
    for(const path of [plan.details.selectionFile,plan.details.providerPath&&join(plan.details.providerPath,'dsh-med-receipt.json')].filter(Boolean)) {
      assert(within(home,path),'MCP artifact escaped preparation');artifacts.push({path,sha256:hash(await bytes(path))})
    }
  } else {
    assert(config.transport==='streamable-http','Unsupported MCP transport')
    const url=new URL(config.url);assert(url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash,'Remote MCP requires a credential-free HTTPS endpoint')
  }
  const selected=plan.details.expectedTool??plan.details.selectedTool
  const tools=selected?[selected]:(outcome.tools??plan.details.tools??[])
  assert(tools.length>0 && tools.length<=30 && tools.every(t=>typeof t==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(t)), 'MCP needs an explicit bounded tool selection')
  return {entryId,installationId:outcome.installationId,resolvedSource:plan.resolvedSource,config,tools,artifacts,...(credentials?{credentials}:{}),
    startupVerified:outcome.stages?.startup?.status==='passed',businessVerified:false,
    freezeScope:'Owned launch/configuration/selection/provider-receipt files; transitive runtime dependencies are not fully attested.',portable:false}
}

export async function resolveMcpImports(root,selections=[],parseYaml) {
  const results=[]
  for(const selected of selections) {
    assert(/^[a-f0-9]{64}$/.test(selected.operationId),'Invalid MCP operation id')
    const record=await json(join(resolve(root),'ecosystem-state',selected.operationId+'.json'))
    assert(record.status==='completed'&&record.mcpSnapshot?.entryId===selected.entryId,'MCP has no completed preparation receipt')
    const snapshot=await snapshotMcp(root,selected.entryId,record.data,parseYaml)
    assert(JSON.stringify(snapshot)===JSON.stringify(record.mcpSnapshot),'MCP preparation changed; reconcile before assembling or running it')
    results.push({...snapshot,operationId:selected.operationId})
  }
  return results
}

export async function verifyMcpArtifacts(receipts=[]) {
  for(const receipt of receipts)for(const artifact of receipt.artifacts)assert(hash(await bytes(artifact.path,64*1024*1024))===artifact.sha256,'MCP dependency artifact changed or is missing; re-prepare the component on this machine')
}
