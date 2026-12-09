// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir, rm, writeFile} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'
import {homedir} from 'node:os'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {assertIntakePath, readIntakeFile} from '../../core/shared/fs-lock.js'
import {selectPythonInterpreter, type PythonMinor} from '../../core/installer/runtime/python-interpreter-selection.js'
import {probeStdioMcpTools} from '../../core/installer/runtime/mcp.js'
import {run} from '../../core/shared/process.js'
import {loadSettings} from '../metaharness/settings.js'
import {runtimePaths} from '../metaharness/runtime.js'
import type {UserEntry} from '../../core/catalog/user-inventory.js'
import type {InstallOptions, InstallPlan} from '../../core/installer/engine/index.js'

export interface GeneratedMcpArtifact {
  schemaVersion:1; entryId:string; entryVersion:string; digest:string
  files:Array<{path:string;content:string}>
  launch:{schemaVersion:1;python:PythonMinor;script:string;requirements:string;tools:string[]}
}
/** 数据：固定文本文件路径；算法：拒绝绝对路径、父目录穿越和保留的安装状态文件。 */
function pathOK(path:string):boolean{return typeof path==='string'&&path.length<=1000&&!/[\\:\u0000-\u001f]/.test(path)&&path.split('/').every(p=>p&&p!=='.'&&p!=='..'&&!p.startsWith('.dsh-med')&&p!=='.venv')}
/** 数据：生成 MCP 的完整材料；算法：验证声明、固定文件和可审阅的哈希依赖锁，建立可移植制品。 */
export function generatedMcpArtifact(row:Pick<UserEntry,'id'|'version'|'entry'|'materials'>):GeneratedMcpArtifact {
  assert(row.entry.type==='mcp'&&/^mcp:user\/added\/[a-f0-9]{24}$/.test(row.id)&&/^[a-f0-9]{64}$/.test(row.version),'invalid generated MCP identity')
  const files=row.materials.map(f=>{assert(!f.encoding,'MCP source files must be text');return {path:f.source,content:f.content}}).sort((a,b)=>a.path.localeCompare(b.path))
  assert(files.length>1&&files.length<=200&&new Set(files.map(f=>f.path)).size===files.length,'invalid generated MCP file set')
  for(const f of files)assert(pathOK(f.path)&&typeof f.content==='string'&&Buffer.byteLength(f.content)<=8*1024*1024,'invalid generated MCP material')
  assert(Buffer.byteLength(JSON.stringify(files))<=16*1024*1024,'generated MCP bundle too large')
  const manifest=files.find(f=>f.path==='mcp.json');assert(manifest,'generated MCP requires mcp.json')
  const launch=JSON.parse(manifest.content) as GeneratedMcpArtifact['launch']
  assert(launch.schemaVersion===1&&Object.keys(launch).every(k=>['schemaVersion','python','script','requirements','tools'].includes(k)),'invalid MCP launch manifest')
  assert(/^3\.(10|11|12|13|14)$/.test(launch.python)&&pathOK(launch.script)&&launch.script.endsWith('.py')&&pathOK(launch.requirements),'unsupported MCP launch contract')
  assert(files.some(f=>f.path===launch.script)&&files.some(f=>f.path===launch.requirements),'MCP launch files are missing')
  assert(Array.isArray(launch.tools)&&launch.tools.length>0&&launch.tools.length<=100&&new Set(launch.tools).size===launch.tools.length&&launch.tools.every(t=>typeof t==='string'&&/^[A-Za-z0-9_.-]{1,128}$/.test(t)),'invalid MCP tool declarations')
  // No arbitrary pip directives, floating versions, nested requirement files or URLs.
  const requirements=files.find(f=>f.path===launch.requirements)!.content.replace(/\\\r?\n/g,' ')
  for(const line of requirements.split(/\r?\n/).map(s=>s.trim()).filter(s=>s&&!s.startsWith('#')))assert(/^[A-Za-z0-9_.-]+(?:\[[A-Za-z0-9_,.-]+\])?==[A-Za-z0-9_.+!-]+(?:\s+--hash=sha256:[a-f0-9]{64})+$/.test(line),'MCP dependencies require exact versions and SHA-256 hashes')
  const body={schemaVersion:1 as const,entryId:row.id,entryVersion:row.version,files,launch}
  return {...body,digest:snapshotDigest(body)}
}
export const generatedMcpSource=(a:GeneratedMcpArtifact):string=>'user-mcp:'+a.entryId.split('/').at(-1)+'@'+a.digest
/** 数据：安装来源与携带制品；算法：重建声明及摘要，防止搬移时替换材料。 */
export function validateGeneratedMcpArtifact(source:string,a:GeneratedMcpArtifact):GeneratedMcpArtifact {
  const rebuilt=generatedMcpArtifact({id:a.entryId,version:a.entryVersion,entry:{type:'mcp'} as UserEntry['entry'],materials:a.files.map(f=>({source:f.path,content:f.content}))})
  assert(snapshotDigest(a)===snapshotDigest(rebuilt)&&source===generatedMcpSource(rebuilt),'generated MCP source/artifact digest mismatch');return rebuilt
}
/** 数据：固定来源；算法：使用交付制品或当前集合，绝不把本地包装冒充远端发布。 */
export async function resolveGeneratedMcp(source:string,options:InstallOptions):Promise<GeneratedMcpArtifact> {
  const match=/^user-mcp:([a-f0-9]{24})@([a-f0-9]{64})$/.exec(source);assert(match,'invalid generated MCP source')
  let artifact=options.generatedMcpArtifact
  if(!artifact){const row=(await (await import('../../core/catalog/user-inventory.js')).loadUserInventory()).entries.find(r=>r.id==='mcp:user/added/'+match[1]);assert(row,'generated MCP is missing; supply its pinned artifact');artifact=generatedMcpArtifact(row)}
  return validateGeneratedMcpArtifact(source,artifact)
}
/** 数据：固定制品和安装选项；算法：复用原 MCP 全局挂载、提供者目录与检查回执路线。 */
export async function planGeneratedMcp(source:string,options:InstallOptions):Promise<InstallPlan> {
  assert(!options.type||options.type==='mcp','generated MCP requires type mcp')
  assert(options.profile&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.profile),'generated MCP requires an explicit Profile')
  assert(!options.bin&&!options.asset&&!options.entrypoint&&!options.skill&&!options.mcpToolSelection&&!options.headerBindings,'unsupported generated MCP selection option')
  const a=await resolveGeneratedMcp(source,options),home=resolve(options.dshHome??process.env.DSH_HOME??join(homedir(),'.dsh'))
  const serverName='entry-'+a.digest.slice(0,24),providerPath=join(home,'dsh-med/providers/mcp',serverName)
  return {type:'mcp',requestedSource:source,resolvedSource:source,profile:options.profile,destination:join(home,'cordis.patch.yml'),installability:'ready',verification:'provider-metadata',requiresAllowUnreviewed:true,actions:['install frozen Python MCP sources and hash-locked dependencies','reuse native stdio MCP registration and startup checks'],warnings:['First installation downloads pinned Python dependencies; scientific validity requires separate evaluation.'],details:{providerKind:'generated-mcp',providerPath,serverName,transport:'stdio',runtimeDirectory:providerPath,sha256:a.digest,version:a.entryVersion}}
}
/** 数据：明确的原生 Profile；算法：仅初始化缺失的基线，已有宿主配置保持，并使用已配置的固定 DSH。 */
export async function generatedMcpDsh(plan:InstallPlan):Promise<string[]> {
  const profile=join(dirname(plan.destination!),'profiles',plan.profile!),manifest=join(profile,'package.json')
  await assertIntakePath(profile)
  if(!(await readIntakeFile(manifest,true))) {
    await mkdir(profile,{recursive:true})
    await writeFile(manifest,JSON.stringify({name:'dsh-profile-'+plan.profile,private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-sdk-app']}}})+'\n',{flag:'wx'})
  }
  return [process.execPath,(await runtimePaths(await loadSettings())).bin]
}
/** 数据：已装目录和原计划；算法：核对固定制品及每个源码字节，复用与卸载不能认领未知目录。 */
export async function verifyGeneratedMcpProvider(directory:string,plan:InstallPlan):Promise<GeneratedMcpArtifact> {
  await assertIntakePath(directory)
  const artifact=validateGeneratedMcpArtifact(plan.resolvedSource,JSON.parse((await readIntakeFile(join(directory,'.dsh-med-artifact.json'),false,16*1024*1024))!.toString()))
  for(const f of artifact.files)assert((await readIntakeFile(join(directory,f.path),false,8*1024*1024))!.toString()===f.content,'installed MCP source changed: '+f.path)
  return artifact
}
/** 数据：已审阅 MCP 包；算法：创建隔离 Python 环境，按哈希安装依赖，再真实 initialize/tools-list，不调用生成模型。 */
export async function prepareGeneratedMcp(plan:InstallPlan,options:InstallOptions):Promise<{command:string;args:string[];tools:string[];createdProvider?:string}> {
  const artifact=await resolveGeneratedMcp(plan.resolvedSource,options),directory=plan.details.providerPath!,runner=options.run??run
  await assertIntakePath(directory)
  const existing=await readIntakeFile(join(directory,'.dsh-med-artifact.json'),true,16*1024*1024)
  const python=join(directory,'.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python')
  let created=false
  try {
    if(existing)await verifyGeneratedMcpProvider(directory,plan)
    else {
      await mkdir(dirname(directory),{recursive:true});await mkdir(directory);created=true
      for(const f of artifact.files){const path=join(directory,f.path);await mkdir(dirname(path),{recursive:true});await writeFile(path,f.content,{flag:'wx'})}
      await writeFile(join(directory,'.dsh-med-artifact.json'),JSON.stringify(artifact)+'\n',{flag:'wx'})
      const env={PATH:process.env.PATH,LANG:'C.UTF-8',...(process.env.DSH_MED_PYTHON?{DSH_MED_PYTHON:process.env.DSH_MED_PYTHON}:{})}
      const base=await selectPythonInterpreter({run:runner,cwd:directory,env,prefer:artifact.launch.python,requiresPython:'=='+artifact.launch.python+'.*'})
      const venv=await runner([...base,'-m','venv','--copies',join(directory,'.venv')],{cwd:directory,env,timeoutMs:600000})
      assert(venv.exitCode===0,'generated MCP environment failed: '+venv.stderr.slice(-1500))
      const installed=await runner([python,'-m','pip','install','--disable-pip-version-check','--no-input','--require-hashes','--only-binary=:all:','-r',join(directory,artifact.launch.requirements)],{cwd:directory,env,timeoutMs:1800000,maxOutputBytes:2*1024*1024})
      assert(installed.exitCode===0,'generated MCP dependency installation failed: '+installed.stderr.slice(-2000))
    }
    const args=[join(directory,artifact.launch.script)],probe=await probeStdioMcpTools(python,args,{cwd:directory,env:{PATH:process.env.PATH,LANG:'C.UTF-8'},timeoutMs:60000})
    assert.deepEqual([...probe.tools].sort(),[...artifact.launch.tools].sort(),'installed MCP tool set differs from frozen declaration')
    return {command:python,args,tools:probe.tools,...(created?{createdProvider:directory}:{})}
  }catch(error){if(created)await rm(directory,{recursive:true,force:true});throw error}
}
