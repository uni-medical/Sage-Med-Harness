import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { componentHome } from './skill-imports.js'
import {supportsDirectCliPlan} from './cli-imports.js'
import {configurationFields, configurationIdentity} from './component-configuration.js'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const digestHex = value => /^(?:sha256:)?[a-f0-9]{64}$/.test(value??'') ? value.replace(/^sha256:/,'') : null
const pythonProxyNames = ['NO_PROXY', 'no_proxy']
// Exact expressions emitted by src/runtime/provider-process-environment.ts.
// Parse them as data; never evaluate Loader expressions from a receipt.
const pythonProxyExpressions = new Map(pythonProxyNames.map((name, i) => [
  '(process.env.' + name + ' ?? process.env.' + pythonProxyNames[1-i] +
    ' ?? "").replace(' + /(^|,)([ \t]*)\[([a-f\d:.]*:[a-f\d:.]+)\]([ \t]*)(?=,|$)/gi + ', "$1$2$3$4")',
  name,
]))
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
const owner = (root,entryId) => ({schemaVersion:1,kind:'qingnang-creator-'+entryId.split(':')[0],creatorRoot:resolve(root),entryId})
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
  const d=plan.details??{}
  const unsupported = reason => ({supported:false,status:'requires-native-adapter',scope:'plan-only',reason})
  const configured = reason => ({supported:false,status:'requires-configuration',scope:'isolated-preparation',required:d.requiredEnvRefs??[],reason})
  if(plan.type==='cli'){
    if(d.cliProtocol==='stdio-mcp'||d.cliProtocol==='http-mcp'||d.sourceEntrypointKind==='stdio-server'){
      const protocol=d.cliProtocol==='http-mcp'?'http-mcp':'stdio-mcp'
      const transport=protocol==='http-mcp'?'HTTP':'stdio'
      const alternatives=(Array.isArray(d.mcpEntryAlternatives)?d.mcpEntryAlternatives:[])
        .filter(id=>typeof id==='string'&&/^mcp:[A-Za-z0-9_.@/-]+$/.test(id))
      const reason=`This entrypoint starts an MCP server over ${transport}. `+(alternatives.length
        ? 'Choose a specific tool from mcpEntryAlternatives and prepare its MCP Entry.'
        : [d.unsupportedReason, 'Creator has no matching pinned MCP preparation recipe for a selected tool.'].filter(Boolean).join(' '))
      return {...unsupported(reason),protocol,...(alternatives.length?{mcpEntryAlternatives:alternatives}:{})}
    }
    const pinned = /^[a-f0-9]{40}$/i.test(plan.revision??'') || /^sha(?:256|512)[-:]/.test(d.integrity??'') || /^[a-f0-9]{64}$/i.test(d.sha256??'')
    if(plan.verification!=='catalog-reviewed'||plan.requiresAllowUnreviewed||!pinned||!d.providerPath)return unsupported('CLI preparation requires an immutable reviewed source with a native launcher.')
    if(!supportsDirectCliPlan(plan))return unsupported('No reviewed direct argument-vector launcher is available for this CLI recipe.')
    if(d.runtimeExecutablePresent===false){
      const runtime = d.runtimeRequirements?.includes('bun') ? 'Bun' : d.runtimeRequirements?.includes('node') ? 'standalone Node.js' : undefined
      return {...configured(runtime ? `Install ${runtime}, then try preparation again.` : 'Install the runtime declared by this CLI, then try again.'),required:d.runtimeRequirements??[]}
    }
    if(d.requiredEnvRefs?.length)return configured('This CLI needs explicit runtime configuration before it can be bound.')
    return {supported:true,activation:'bound-cli-in-agent-preset',scope:'isolated-preparation-then-agent-preset',
      protocolStatus:d.cliProtocol==='argv'?'reviewed-argv':'unverified',portable:false,businessVerified:false}
  }
  if(plan.type!=='mcp')return unsupported('This Creator version has no current-runtime activation adapter for '+plan.type)
  if(plan.installability==='configure'&&!d.transport&&d.requiredEnvRefs?.length)
    return configured('The native installer requires these fields before it can resolve a launch recipe.')
  const npm=d.providerKind==='npm'
  if(d.transport!=='stdio'||(!npm&&d.providerKind!=='pypi'))return unsupported('MCP preparation supports reviewed PyPI stdio and lockfile-pinned npm stdio distributions.')
  if(!npm&&(d.envRefs??[]).some(name=>pythonProxyNames.includes(name)))return unsupported('Python MCP proxy defaults cannot be supplied as service credentials.')
  if((d.headerBindings??[]).length||(d.requiredArgs??[]).length)return {...configured('This launch recipe requires header/argument adaptation; entering an API key alone cannot activate it.'),required:[...(d.requiredEnvRefs??[]),...(d.requiredArgs??[])]}
  const pinned = npm ? plan.verification==='catalog-reviewed' && !plan.requiresAllowUnreviewed && /^sha512-[A-Za-z0-9+/=]+$/.test(d.integrity??'') &&
    !!digestHex(d.lockFileSha256) && /^sha256:[a-f0-9]{64}$/.test(d.lockIntegrity??'') && !(d.npmRuntimePolicy||d.browserLogin)
    : /^sha256:[a-f0-9]{64}$/.test(d.integrity??'')
  if(!/^\d+\.\d+\.\d+(?:[a-zA-Z0-9.+-]*)$/.test(d.version??'')||!pinned||!d.providerPath||!/^[A-Za-z0-9_-]{1,80}$/.test(d.expectedTool??d.selectedTool??d.catalogMcpTool??''))return unsupported('The MCP plan must pin the reviewed package and a concrete selected tool name.')
  try {configurationFields(plan)} catch {return unsupported('Unsupported service environment references; this form cannot configure launcher controls.')}
  if(d.requiredEnvRefs?.length&&!allowCredentialReferences)return {...configured('Configure the required fields in the plugin API form. Never paste credentials into the conversation.'),configurable:true}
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
  if(plan.details.providerKind==='npm'){
    const {packageName,version,bin}=plan.details
    assert(installationSupport(plan,{allowCredentialReferences:true}).supported,'Unreviewed npm MCP receipt')
    assert(plan.resolvedSource===`npm:${packageName}@${version}?bin=${encodeURIComponent(bin)}`,'MCP source must match the pinned npm package')
  }else{
    assert(plan.revision && /^[a-f0-9]{40}$/i.test(plan.revision) || /^[^@\s]+@\d+\.\d+\.\d+/.test(plan.resolvedSource), 'MCP source must be pinned')
  }
  const parse=parseYaml??(async text=>{
    const yaml=await import('js-yaml')
    const envType=new yaml.Type('tag:yaml.org,2002:js',{kind:'scalar',construct:value=>{
      const match=/^process\.env\.([A-Z][A-Z0-9_]{1,79})$/.exec(value)
      if(pythonProxyExpressions.has(value))return {$medPythonNoProxy:pythonProxyExpressions.get(value)}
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
  const normalizePythonNoProxy=pythonProxyNames.some(name=>environment[name]?.$medPythonNoProxy!==undefined)
  if(normalizePythonNoProxy){
    assert(plan.details.providerKind==='pypi'&&config.transport==='stdio'&&pythonProxyNames.every(name=>
      !declared.includes(name)&&environment[name]?.$medPythonNoProxy===name&&Object.keys(environment[name]).length===1),
    'Unexpected Python MCP proxy defaults')
    for(const name of pythonProxyNames)delete environment[name]
  }
  assert(Object.keys(environment).length===declared.length && declared.every(name=>environment[name]?.$medEnv===name && Object.keys(environment[name]).length===1),'MCP environment must contain only the exact declared native references')
  // Replace Loader expressions with a private native record reference, never values.
  if(declared.length)config.env={}
  else if(normalizePythonNoProxy)delete config.env
  const credentials=declared.length?{...configurationIdentity(root,entryId,plan)}:null
  const artifacts=[{path:ownerFile(home),sha256:hash(await bytes(ownerFile(home)))},{path:receiptPath,sha256:hash(await bytes(receiptPath))},{path:receipt.installedPath,sha256:hash(patchBytes)}]
  if(config.transport==='stdio') {
    assert(isAbsolute(config.command), 'MCP executable must use an absolute path')
    assert(config.cwd===undefined || isAbsolute(config.cwd)&&within(home,config.cwd), 'MCP working directory escaped its preparation')
    // Native Python console launchers use a multiline `-c` argument. This is
    // an argv array passed without a shell; newlines are legitimate bytes.
    assert(Array.isArray(config.args??[]) && (config.args??[]).length<=100 && (config.args??[]).every(a=>typeof a==='string'&&!a.includes('\0')&&Buffer.byteLength(a)<=65536) && Buffer.byteLength(JSON.stringify(config.args??[]))<=262144, 'Invalid MCP argv')
    if(plan.details.providerKind==='npm'){
      const d=plan.details
      assert(resolve(config.command)===resolve(process.execPath),'npm MCP must use the installer Node runtime')
      assert(typeof d.packageName==='string'&&/^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/.test(d.packageName),'Invalid npm MCP package identity')
      const entry=resolve(d.providerPath,'node_modules',d.packageName,d.binEntrypoint)
      assert(within(home,entry)&&within(d.providerPath,entry)&&/\.(?:mjs|cjs|js)$/.test(entry)&&config.args?.[0]===entry,'npm MCP entrypoint escaped its reviewed provider')
      assert.deepEqual(config.args.slice(1),d.args??[],'npm MCP startup arguments differ from the native plan')
      const providerReceipt=await json(join(d.providerPath,'dsh-med-receipt.json'))
      assert(providerReceipt.kind==='npm-mcp'&&providerReceipt.packageName===d.packageName&&providerReceipt.version===d.version&&providerReceipt.integrity===d.integrity&&providerReceipt.lockFileSha256===d.lockFileSha256&&providerReceipt.lockIntegrity===d.lockIntegrity,'npm MCP provider receipt changed')
      const lock=join(d.providerPath,'package-lock.json')
      const lockBytes=await bytes(lock,8*1024*1024)
      // The installer compares LF-normalized text. Freeze the installed bytes.
      assert.equal(hash(lockBytes.toString('utf8').replace(/\r\n/g,'\n')),digestHex(d.lockFileSha256),'npm MCP lockfile changed')
      artifacts.push({path:entry,sha256:hash(await bytes(entry,64*1024*1024))},{path:lock,sha256:hash(lockBytes)})
      if(process.versions.electron!==undefined)config.env={...config.env,ELECTRON_RUN_AS_NODE:'1'}
    }else{
      assert(within(home,config.command),'MCP executable must be owned by the isolated preparation')
      artifacts.push({path:config.command,sha256:hash(await bytes(config.command,64*1024*1024))})
    }
    for(const path of [plan.details.selectionFile,plan.details.providerPath&&join(plan.details.providerPath,'dsh-med-receipt.json')].filter(Boolean)) {
      assert(within(home,path),'MCP artifact escaped preparation');artifacts.push({path,sha256:hash(await bytes(path))})
    }
  } else {
    assert(config.transport==='streamable-http','Unsupported MCP transport')
    const url=new URL(config.url);assert(url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash,'Remote MCP requires a credential-free HTTPS endpoint')
  }
  const selected=plan.details.expectedTool??plan.details.selectedTool??plan.details.catalogMcpTool
  const tools=selected?[selected]:(outcome.tools??plan.details.tools??[])
  assert(tools.length>0 && tools.length<=30 && tools.every(t=>typeof t==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(t)), 'MCP needs an explicit bounded tool selection')
  return {entryId,installationId:outcome.installationId,resolvedSource:plan.resolvedSource,config,tools,artifacts,...(credentials?{credentials}:{}),
    ...(normalizePythonNoProxy?{normalizePythonNoProxy:true}:{}),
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
    const previous = record.mcpSnapshot
    const legacy = record.data.plan.details?.requiredEnvRefs === undefined && snapshot.credentials
      ? {...snapshot,credentials:{...snapshot.credentials,fields:snapshot.credentials.fields.map(field=>({...field,required:true}))}}
      : null
    assert(JSON.stringify(snapshot)===JSON.stringify(previous) || legacy && JSON.stringify(legacy)===JSON.stringify(previous),
      'MCP preparation changed; reconcile before assembling or running it')
    results.push({...snapshot,operationId:selected.operationId})
  }
  return results
}

export async function verifyMcpArtifacts(receipts=[]) {
  for(const receipt of receipts)for(const artifact of receipt.artifacts)assert(hash(await bytes(artifact.path,64*1024*1024))===artifact.sha256,'MCP dependency artifact changed or is missing; re-prepare the component on this machine')
}
