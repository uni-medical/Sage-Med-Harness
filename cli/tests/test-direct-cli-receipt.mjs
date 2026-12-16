import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename, dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {activateCli,planIsolatedCliRuntime} from '../core/installer/engine/cli.ts'
import {installComponent} from '../core/installer/engine/orchestrate.ts'
import {componentHome} from '../../integrations/shusheng-qingnang/lib/creator/skill-imports.js'
import {snapshotCli, supportsDirectCliPlan, verifyCliArtifacts} from '../../integrations/shusheng-qingnang/lib/creator/cli-imports.js'
import {createEcosystem} from '../../integrations/shusheng-qingnang/lib/creator/ecosystem.js'
import {installationSupport} from '../../integrations/shusheng-qingnang/lib/creator/mcp-imports.js'
import {acceptsPreparationRevision,installationOperationId} from '../../integrations/shusheng-qingnang/lib/creator/installation-jobs.js'
import {EphemeralPresets,presetConstraints,matchesPresetTools} from '../../integrations/shusheng-qingnang/lib/creator/ephemeral-presets.js'
import {normalizeSpec} from '../../integrations/shusheng-qingnang/lib/creator/bundles.js'
import {registerServer} from '../../integrations/shusheng-qingnang/lib/server.js'

const scratch = await mkdtemp(join(tmpdir(),'sm-argv-'))
const profileVar = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
const priorHome = process.env[profileVar]
process.env[profileVar] = scratch
const put = async (file,content) => {await mkdir(dirname(file),{recursive:true});await writeFile(file,content)}
const json = (file,value) => put(file,JSON.stringify(value))
try {
  const root = join(scratch,'studio'), id = 'cli:example/fixture', installationId='cli-'+'e'.repeat(24)
  const home=componentHome(root,id), provider=join(home,'dsh-med','providers','cli','fixture')
  assert(home.startsWith(scratch),'Fixture home must belong to this test')
  const packageName='example-cli', version='1.2.3', bin='example', packageDir=join(provider,'node_modules',packageName)
  const script='console.log(JSON.stringify(process.argv.slice(2)))'
  const integrity='sha512-'+createHash('sha512').update('synthetic package').digest('base64')
  const packageShim=join(provider,'bin',bin+(process.platform==='win32'?'.cmd':''))
  const entry=join(packageDir,'main.cjs'), receiptFile=join(home,'dsh-med','receipts',installationId+'.json')
  const plan={type:'cli',requestedSource:'example',resolvedSource:'npm:example-cli@1.2.3?bin=example',verification:'catalog-reviewed',requiresAllowUnreviewed:false,
    details:{packageName,version,bin,binEntrypoint:'main.cjs',integrity,providerKind:'npm',providerPath:provider,providerId:'fixture'},warnings:[]}
  const outcome={status:'installed',installationId,installedPath:packageShim,plan}
  const receipt=()=>json(receiptFile,{schemaVersion:2,installationId,installedPath:packageShim,plan})
  const options={dshHome:home,configureUserPath:false}
  const priorPath=process.env.PATH
  try {
    process.env.PATH=scratch
    const bunPlan=structuredClone(plan)
    bunPlan.revision='a'.repeat(40)
    bunPlan.resolvedSource='github:example/tool#'+bunPlan.revision
    Object.assign(bunPlan.details,{providerKind:'github-npm',sourceEntrypointKind:'cli',nodeRuntime:'bun',sourceEvidence:{'main.cjs':'b'.repeat(64)}})
    await planIsolatedCliRuntime(bunPlan,options)
    assert.deepEqual(bunPlan.details.runtimeRequirements,['bun'])
    assert.equal(bunPlan.details.runtimeExecutablePresent,false)
    assert.equal(bunPlan.installability,'configure')
    assert.match(installationSupport(bunPlan).reason,/bun/i)
    assert.deepEqual(installationSupport(bunPlan).required,['bun'])
  } finally {
    if(priorPath===undefined)delete process.env.PATH
    else process.env.PATH=priorPath
  }
  if (process.versions.electron) {
    const keys=['PATH','ProgramFiles','ProgramFiles(x86)']
    const original=keys.map(key=>process.env[key])
    try {
      for (const key of keys) process.env[key]=scratch
      const missing=structuredClone(plan)
      await planIsolatedCliRuntime(missing,options)
      assert.equal(missing.installability,'configure')
      assert.equal(missing.details.runtimeExecutablePresent,false)
      assert(!missing.details.directNodeExecutable)
    } finally {
      keys.forEach((key,i)=>{if(original[i]===undefined)delete process.env[key];else process.env[key]=original[i]})
    }
  }
  await planIsolatedCliRuntime(plan,options)
  assert.equal(plan.details.runtimeExecutablePresent,true)
  await json(join(home,'.qingnang-component-home.json'),{schemaVersion:1,kind:'qingnang-creator-cli',creatorRoot:root,entryId:id})
  await json(join(provider,'dsh-med-receipt.json'),{schemaVersion:1,kind:'npm-cli',packageName,version,bin,integrity,treeIntegrity:'sha256:'+'d'.repeat(64)})
  await json(join(provider,'package-lock.json'),{packages:{['node_modules/'+packageName]:{version,integrity}}})
  await json(join(packageDir,'package.json'),{name:packageName,version,bin:{[bin]:'./main.cjs'}})
  await put(entry,script)
  await put(packageShim,'ordinary CLI activation wrapper')
  assert(supportsDirectCliPlan(plan))
  assert(!supportsDirectCliPlan({...plan,details:{...plan.details,binEntrypoint:'bin/script.cmd'}}))
  assert(!supportsDirectCliPlan({...plan,details:{...plan.details,integrity:'unlocked'}}))
  await activateCli(plan,packageShim,options,receipt)
  const observed=await snapshotCli(root,id,outcome)
  assert.match(observed.publicTool,/^cli_example_[0-9a-f]{12}$/)
  assert.equal(basename(observed.invocation.command),process.platform==='win32'?'node.exe':'node')
  assert.deepEqual(observed.invocation.args,[entry])
  assert.equal(observed.invocation.command,plan.details.directNodeExecutable)
  if (process.versions.electron) assert.notEqual(observed.invocation.command,process.execPath)
  assert.deepEqual(JSON.parse(execFileSync(observed.invocation.command,[...observed.invocation.args,'a & b','4.5'],{shell:false,encoding:'utf8'})),['a & b','4.5'])
  await verifyCliArtifacts(root,[observed])
  const cliOperationId='3'.repeat(64)
  await json(join(root,'ecosystem-state',cliOperationId+'.json'),{status:'completed',data:outcome,cliSnapshot:observed})
  const temp=new EphemeralPresets({selfName:'sagemed-harness',store:{root}})
  const scoped=normalizeSpec({name:'Example',instructions:'Use the prepared CLI.',tools:[],entries:[{id}],clis:[{entryId:id,operationId:cliOperationId}]})
  const preview=await temp.plan('exp-cli','v1',scoped)
  assert.equal(preview.bundle.directory,undefined)
  assert.equal(preview.plugins.some(p=>p.name.endsWith('/creator-clis')),false)
  const cliVersion={bundle:preview.bundle,ephemeral:true,promptPlan:{clis:preview.clis}}
  const {builtinLock}=presetConstraints(cliVersion,temp)
  assert.deepEqual(builtinLock.required,[observed.publicTool])
  const visible=new Map()
  const off=builtinLock.mount({tools:{register(tool){visible.set(tool.name,tool);return()=>visible.delete(tool.name)}},get:()=>undefined})
  assert.deepEqual([...visible.keys()],[observed.publicTool])
  const schema={name:observed.publicTool,schemaFingerprint:'a'.repeat(64)}
  assert.equal(matchesPresetTools(cliVersion,{toolSetFrozen:true,toolSet:[schema]},[]),true)
  assert.equal(matchesPresetTools(cliVersion,{toolSetFrozen:true,toolSet:[schema,{...schema,name:'other'}]},[]),false)
  await assert.rejects(visible.get(observed.publicTool).execute({argv:[]},{agent:{session:{id:'test'}},callId:'one',
    signal:new AbortController().signal}),e=>e.code==='CLI_AUTHORIZATION_REQUIRED')
  off()
  assert.equal(visible.size,0)
  const direct=plan.details.cliInvocation
  delete plan.details.cliInvocation
  await receipt()
  await assert.rejects(snapshotCli(root,id,outcome),/prepare again/)
  plan.details.cliInvocation={...direct,args:['-e',entry]}
  await receipt()
  await assert.rejects(snapshotCli(root,id,outcome),/Direct CLI launch proof/)
  plan.details.cliInvocation=direct
  await receipt()
  await put(entry,script+'\n// changed locally')
  await assert.rejects(snapshotCli(root,id,outcome),/CLI file changed/)
  await assert.rejects(verifyCliArtifacts(root,[observed]),/CLI dependency changed/)
  await assert.rejects(temp.plan('exp-cli','v1',scoped),/CLI file changed/)

  const pubcrawlId='cli:nickjlamb/pubcrawl/pubcrawl-f4818614'
  const toolId='mcp:nickjlamb/pubcrawl/search_pubmed'
  const inspectRegistry=(name,version,bin,entrypoint,integrity)=>async argv=>{
    assert(argv.includes('view')&&argv.includes(`${name}@${version}`),'Only the exact registry metadata lookup is expected')
    return {exitCode:0,stdout:JSON.stringify({version,bin:{[bin]:entrypoint},'dist.integrity':integrity}),stderr:''}
  }
  const pubcrawl=inspectRegistry('@pharmatools/pubcrawl','2.5.1','pubcrawl','dist/index.js',
    'sha512-3PGx0v3ebrPD62U1Uiw9lsZZ5uVMdo52hNbgtBTuS2SrA1tJnQC5d4My4qaaPXU/838SevlVa/CifGgpZx9DjA==')
  const dryRun={dryRun:true,dshHome:home,configureUserPath:false}
  const server=await installComponent('github:nickjlamb/pubcrawl?cli=cli-5aabca3429e8',{...dryRun,run:pubcrawl})
  const serverSupport=installationSupport(server.plan)
  assert.equal(serverSupport.protocol,'stdio-mcp')
  assert.equal(serverSupport.supported,false)
  assert(serverSupport.mcpEntryAlternatives.includes(toolId))
  assert(!supportsDirectCliPlan(server.plan))
  const selected=await installComponent('github:nickjlamb/pubcrawl?mcp=mcp-2327fc420413',
    {...dryRun,configureUserPath:undefined,run:pubcrawl,catalogMcpTool:'search_pubmed'})
  assert.equal(selected.plan.details.catalogMcpTool,'search_pubmed')
  assert(installationSupport(selected.plan).supported)

  const health=await installComponent('github:cicatriiz/healthcare-mcp-public?cli=cli-d90f23474543',{
    ...dryRun,run:inspectRegistry('healthcare-mcp','2.1.1','healthcare-mcp','server/index.js',
      'sha512-9TExoEfriyd05bH5ottLc4eCP0pBtbBa12osxYT8a8wS51QPfnuX0Wlkfq2UwywLhidYl8o/iF87wu8EjgYffg==')})
  const healthSupport=installationSupport(health.plan)
  assert.equal(healthSupport.supported,false)
  assert.match(health.plan.details.unsupportedReason,/dicom-parser/)
  assert(healthSupport.mcpEntryAlternatives.includes('mcp:cicatriiz/healthcare-mcp-public--healthcare-mcp/calculate_bmi'))
  assert(healthSupport.mcpEntryAlternatives.every(id=>id.startsWith('mcp:cicatriiz/healthcare-mcp-public--healthcare-mcp/')))

  const repo='wavelovey/pubmed_search', revision='f56aa71342adbc3725901532b5f0e464219d27c8'
  const gitSource='github:'+repo+'?cli=cli-1c6841310a4c'
  const gitFetch=async input=>{
    const url=new URL(input)
    if(url.hostname==='raw.githubusercontent.com'&&url.pathname===`/${repo}/${revision}/pyproject.toml`){
      return new Response('[project]\nname = "pubmed-search"\nversion = "0.1.0"\n[project.scripts]\npubmed-search = "pubmed_search:main"\n')
    }
    if(url.hostname==='api.github.com'&&url.pathname===`/repos/${repo}/git/trees/${revision}`){
      return Response.json({tree:[{path:'pyproject.toml',type:'blob'}],truncated:false})
    }
    assert.fail('Unexpected metadata URL '+url.origin+url.pathname)
  }
  const gitOptions={...dryRun,fetch:gitFetch,run:async()=>assert.fail('Preflight must not run upstream code')}
  const git=await installComponent(gitSource,gitOptions)
  assert.equal(git.plan.details.cliProtocol,'stdio-mcp')
  assert.deepEqual(installationSupport(git.plan).mcpEntryAlternatives,['mcp:wavelovey/pubmed_search/pubmed_search'])
  const unreviewed=await installComponent(gitSource,{...gitOptions,entryTrust:'candidate'})
  assert.equal(installationSupport(unreviewed.plan).mcpEntryAlternatives,undefined)

  const pythonServerPlan=async (target, publisher, commit, pkg, version, commands)=>{
    const scripts=commands.map(command=>`${command} = "fixture:main"`).join('\n')
    const fetch=async input=>{
      const url=new URL(input)
      if(url.hostname==='raw.githubusercontent.com'&&url.pathname===`/${publisher}/${commit}/pyproject.toml`){
        return new Response(`[project]\nname = "${pkg}"\nversion = "${version}"\n[project.scripts]\n${scripts}\n`)
      }
      if(url.hostname==='api.github.com'&&url.pathname===`/repos/${publisher}/git/trees/${commit}`){
        return Response.json({tree:[{path:'pyproject.toml',type:'blob'}],truncated:false})
      }
      assert.fail('Unexpected metadata URL '+url.origin+url.pathname)
    }
    return (await installComponent(`github:${publisher}?cli=${target}`,{...gitOptions,fetch})).plan
  }
  const simple=await pythonServerPlan('cli-330f9f2c721d','andybrandt/mcp-simple-pubmed',
    '117149e10614e89afc2c8725028702617320df48','mcp-simple-pubmed','0.1.16',['mcp-simple-pubmed'])
  if(process.arch==='x64'&&['linux','win32'].includes(process.platform)){
    assert.deepEqual(installationSupport(simple).mcpEntryAlternatives,[
      'mcp:andybrandt/mcp-simple-pubmed/get_paper_fulltext','mcp:andybrandt/mcp-simple-pubmed/search_pubmed',
    ])
  }
  const togoPlan=selector=>pythonServerPlan(selector,'dbcls/togomcp',
    '29ec6f8c0101259dd58047cd473f1d3674f81142','togo-mcp','2.20.0',['togo-mcp-server','togo-mcp-local'])
  const http=installationSupport(await togoPlan('cli-c485fa3f635a'))
  assert.equal(http.status,'select-mcp-tool')
  assert.equal(http.protocol,'http-mcp')
  assert(http.mcpEntryAlternatives.includes('mcp:dbcls/togomcp/convertid'))
  assert(!http.mcpEntryAlternatives.includes('mcp:dbcls/togomcp/conv'))
  const stdio=installationSupport(await togoPlan('cli-3dfec874c3ee'))
  assert.equal(stdio.status,'select-mcp-tool')
  assert.equal(stdio.protocol,'stdio-mcp')
  assert(stdio.mcpEntryAlternatives.includes('mcp:dbcls/togomcp/conv'))

  const firecrawl=await installComponent('github:firecrawl/firecrawl-mcp-server?cli=cli-c2aa6fce9f88',{
    ...dryRun,type:'cli',
    run:inspectRegistry('firecrawl-mcp','3.25.2','firecrawl-mcp','dist/index.js',
      'sha512-Z0PWA9UD757p8w1ahAh6Fyqm28uDc8ng7OkTE3NE0x1F85vAeU4/MMmx1l+xtmDm8OSpybriMjNJZavca4ijfA==')})
  const firecrawlSupport=installationSupport(firecrawl.plan)
  assert.equal(firecrawlSupport.protocol,'stdio-mcp')
  assert.deepEqual(firecrawlSupport.mcpEntryAlternatives,[
    'mcp:firecrawl/firecrawl-mcp-server/firecrawl_research_inspect_paper',
    'mcp:firecrawl/firecrawl-mcp-server/firecrawl_research_read_paper',
    'mcp:firecrawl/firecrawl-mcp-server/firecrawl_research_related_papers',
    'mcp:firecrawl/firecrawl-mcp-server/firecrawl_research_search_papers',
    'mcp:firecrawl/firecrawl-mcp-server/firecrawl_search',
    'mcp:firecrawl/firecrawl-mcp-server/firecrawl_search_feedback',
  ])

  const fakeSource=join(scratch,'source')
  await put(join(fakeSource,'dist','bin','sagemed-cli.js'),'// fixture')
  await put(join(fakeSource,'dist','install','cli.js'),`export {cliProtocol} from ${JSON.stringify(new URL('../core/installer/engine/cli.ts',import.meta.url).href)}`)
  const argv=['metaharness','install',pubcrawlId,'--json']
  const operationId=createHash('sha256').update(JSON.stringify(argv)).digest('hex')
  assert(acceptsPreparationRevision(server.plan,'select-mcp-tool'))
  assert(acceptsPreparationRevision(firecrawl.plan,'select-mcp-tool'))
  assert(!acceptsPreparationRevision({...firecrawl.plan,details:{...firecrawl.plan.details,mcpEntryAlternatives:undefined}},'select-mcp-tool'))
  assert.notEqual(installationOperationId(argv,'select-mcp-tool'),operationId)
  const oldServer=structuredClone(server)
  oldServer.status='installed'
  delete oldServer.plan.details.cliProtocol
  const selection={entryId:pubcrawlId,operationId}
  await json(join(root,'ecosystem-state',operationId+'.json'),{operationId,status:'completed',data:oldServer,cliSnapshot:{entryId:pubcrawlId}})
  const ecosystem=createEcosystem({ecosystemDir:fakeSource},{root,runner:async (_command, childArgs)=>{
    assert(childArgs.includes('--dry-run'),'Creator must stop at preflight')
    return {stdout:JSON.stringify({...server,entry:{id:pubcrawlId}}),stderr:''}
  }})
  try {
    assert.equal(await ecosystem.preparedCliProtocol(selection),'stdio-mcp')
    assert.equal(await ecosystem.preparedCliProtocol({...selection,entryId:id}),undefined)
    const prepared=await ecosystem.executeCli({args:argv})
    assert.equal(prepared.status,'select-mcp-tool')
    assert.equal(prepared.operationPerformed,false)
    assert.equal(prepared.cliBinding,undefined)
    assert(prepared.adapter.mcpEntryAlternatives.includes(toolId))

    // The market check offers the same explicit tool selection as med_cli.
    const entries=new Map([[pubcrawlId,{id:pubcrawlId,type:'cli',install:{specifier:server.plan.resolvedSource}}],[toolId,{id:toolId,type:'mcp'}]])
    let route
    const {disposer}=registerServer({webServer:{register:r=>{route=r;return ()=>{}}}}, {}, {
      row:entryId=>entries.get(entryId),
    }, {}, {}, {creator:{ecosystem},getMarket:async()=>({detail:entryId=>entries.get(entryId)??null})})
    try {
      let response
      await route.handler({method:'GET',url:'/api/qingnang-creator/market/preflight?id='+encodeURIComponent(pubcrawlId)}, {
        writeHead:status=>assert.equal(status,200),end:value=>{response=JSON.parse(value)},
      })
      assert.equal(response.status,'select-mcp-tool')
      assert.deepEqual(response.tools.find(row=>row.id===toolId),{id:toolId,listed:true})
    } finally {disposer()}
  } finally {await ecosystem.dispose()}
  console.log('Passed ('+(process.versions.electron?'Electron, including absent standalone Node':'Node')+'): direct argv, argument fidelity, modified entry, stdio MCP preflight, explicit tool choice, and legacy protocol classification.')
} finally {
  if (priorHome === undefined) delete process.env[profileVar]
  else process.env[profileVar]=priorHome
  await rm(scratch,{recursive:true,force:true})
}
