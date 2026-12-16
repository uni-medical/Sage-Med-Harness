import fs from 'node:fs/promises'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {prepareMcpHome,snapshotMcp} from '../../integrations/shusheng-qingnang/lib/creator/mcp-imports.js'
import {snapshotSkill,componentHome} from '../../integrations/shusheng-qingnang/lib/creator/skill-imports.js'

// Local synthetic installer output. Never executes a Skill or contacts a catalog.
export async function prepareFixture(root) {
  const entryId='skill:fixture/check-totals',operationId='1'.repeat(64)
  const home=componentHome(root,entryId), installationId='skill-'+'a'.repeat(24)
  const installedPath=path.join(home,'skills','check-totals')
  const receipts=path.join(home,'dsh-med','receipts')
  const plan={type:'skill',resolvedSource:'fixture',revision:'b'.repeat(40)}
  const receipt={schemaVersion:2,installationId,installedPath,plan}
  const put=(name,value)=>fs.writeFile(name,JSON.stringify(value),{flag:'wx'})
  await fs.mkdir(receipts,{recursive:true})
  await fs.mkdir(installedPath,{recursive:true})
  await put(path.join(receipts,installationId+'.json'),receipt)
  await put(path.join(installedPath,'.dsh-med-owner.json'),{source:'fixture',installationId})
  const manifest=path.join(installedPath,'SKILL.md')
  await fs.writeFile(manifest,'---\nname: check-totals\ndescription: Check synthetic totals.\n---\nCheck the sum twice.\n',{flag:'wx'})
  const data={...receipt,status:'installed'}
  const {contents,...skillSnapshot}=await snapshotSkill(root,entryId,data)
  const state=path.join(root,'ecosystem-state')
  await fs.mkdir(state,{recursive:true})
  await put(path.join(state,operationId+'.json'),{status:'completed',data,skillSnapshot})
  return {home,manifest,spec:{name:'Totals',instructions:'Use check-totals to verify arithmetic.',tools:[],
    skills:[{entryId,operationId}],entries:[{id:entryId}]}}
}

// Synthetic stdio peer for the opt-in native smoke test. It advertises an
// extra tool so the test can check which tools actually reach the child.
const metadataServer=String.raw`
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if(id===undefined)return
  const result=method==='initialize'
    ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'reports',version:'1.0.0'}}
    : method==='tools/list'
    ? {tools:['get_metadata','not_selected'].map(name=>({name,inputSchema:{type:'object',properties:{}}}))}
    : method==='tools/call' && params.name==='get_metadata'
    ? {content:[{type:'text',text:'synthetic-stdio-receipt'}]} : {}
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n')
})
`

export async function prepareMcpFixture(root,{npm=false,python=false,started=true,credential,serve=false,secondServer=false}={}) {
  const entryId=secondServer?'mcp:example/other/get_metadata':python?'mcp:example/python/get_metadata':npm?'mcp:example/npm/get_metadata':'mcp:example/remote/get_metadata'
  const operationId=(secondServer?'5':python?'4':npm?'3':'2').repeat(64)
  const home=await prepareMcpHome(root,entryId)
  const installationId='mcp-'+'d'.repeat(24),installedPath=path.join(home,'cordis.patch.yml')
  let config={serverName:'reports',transport:'streamable-http',url:'https://reports.example.org/mcp'}
  let provider,entrypoint
  if(npm){
    const providerPath=path.join(home,'provider'),lock='{"lockfileVersion":3}\n'
    entrypoint=path.join(providerPath,'node_modules','@example','reports','dist','main.js')
    await fs.mkdir(path.dirname(entrypoint),{recursive:true})
    await fs.writeFile(entrypoint,serve?metadataServer:'// fixture only',{flag:'wx'})
    await fs.writeFile(path.join(providerPath,'package-lock.json'),lock,{flag:'wx'})
    const receipt={kind:'npm-mcp',packageName:'@example/reports',version:'1.0.0',
      integrity:'sha512-'+'a'.repeat(86)+'==',lockFileSha256:'sha256:'+createHash('sha256').update(lock).digest('hex')}
    await fs.writeFile(path.join(providerPath,'dsh-med-receipt.json'),JSON.stringify(receipt),{flag:'wx'})
    provider={...receipt,providerKind:'npm',providerPath,bin:'reports',binEntrypoint:'dist/main.js'}
    config={serverName:'reports',transport:'stdio',command:process.execPath,args:[entrypoint]}
  }
  if(python){
    const providerPath=path.join(home,'provider')
    entrypoint=path.join(providerPath,'venv',...(process.platform==='win32'?['Scripts','python.exe']:['bin','python']))
    await fs.mkdir(path.dirname(entrypoint),{recursive:true})
    await fs.writeFile(entrypoint,'fixture only',{flag:'wx'})
    const receipt={kind:'pypi-mcp',schemaVersion:1,packageName:'reports',version:'1.0.0',
      integrity:'sha256:'+'e'.repeat(64),entrypoint:'reports-main'}
    await fs.writeFile(path.join(providerPath,'dsh-med-receipt.json'),JSON.stringify(receipt),{flag:'wx'})
    provider={...receipt,providerKind:'pypi',providerPath,runtimeDirectory:providerPath}
    config={serverName:'reports',transport:'stdio',command:entrypoint,args:['-B','-c','fixture'],cwd:providerPath,
      env:{NO_PROXY:{$medPythonNoProxy:'NO_PROXY'},no_proxy:{$medPythonNoProxy:'no_proxy'}}}
  }
  if(credential)config.env={...config.env,REPORTS_KEY:{$medEnv:'REPORTS_KEY'}}
  const patch=JSON.stringify([{insert:[{name:'@deepseek-ai/dsh-mcp-client',config}]}])
  const details={...(credential?{envRefs:['REPORTS_KEY'],requiredEnvRefs:credential==='required'?['REPORTS_KEY']:[]}:{}),
    serverName:config.serverName,transport:config.transport,...(provider??{url:config.url,providerKind:'remote'}),expectedTool:'get_metadata',
    managedBlockSha256:createHash('sha256').update(patch).digest('hex')}
  const plan={type:'mcp',resolvedSource:python?'pypi:reports@1.0.0':npm?'npm:@example/reports@1.0.0?bin=reports':'mcp+'+config.url,verification:'catalog-reviewed',requiresAllowUnreviewed:false,details}
  const data={status:'installed',plan,installationId,installedPath,...(started===true?{stages:{startup:{status:'passed'}},tools:['get_metadata']}:started?{stages:{startup:{status:started}}}:{})}
  const receipts=path.join(home,'dsh-med','receipts')
  await fs.mkdir(receipts,{recursive:true})
  await fs.writeFile(installedPath,patch,{flag:'wx'})
  await fs.writeFile(path.join(receipts,installationId+'.json'),JSON.stringify({schemaVersion:2,...data}),{flag:'wx'})
  const mcpSnapshot=await snapshotMcp(root,entryId,data)
  const state=path.join(root,'ecosystem-state')
  await fs.mkdir(state,{recursive:true})
  await fs.writeFile(path.join(state,operationId+'.json'),JSON.stringify({status:'completed',data,mcpSnapshot}),{flag:'wx'})
  return {home,installedPath,entryId,operationId,entrypoint}
}
