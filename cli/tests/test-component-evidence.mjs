import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {cliProtocol} from '../core/installer/engine/cli.ts'
import {assertCliHelpOutput} from '../core/installer/engine/cli-smoke.ts'
import {createInstallStageReport} from '../core/installer/engine/install-stage-tracker.ts'
import {observeToolResult} from '../../integrations/shusheng-qingnang/lib/creator/observations.js'
import {taskDiagnostics} from '../../integrations/shusheng-qingnang/lib/creator/diagnostics.js'
import {componentHome, snapshotSkill} from '../../integrations/shusheng-qingnang/lib/creator/skill-imports.js'
import {connectSelectedMcp} from '../../integrations/shusheng-qingnang/lib/creator/mcp-selection-runtime.js'

test('an unknown executable keeps protocol and startup unverified until there is evidence', () => {
  const plan = {type:'cli',requestedSource:'fixture',resolvedSource:'fixture',details:{packageName:'novel-fixture',providerKind:'npm'}}
  assert.equal(cliProtocol(plan),'unverified')
  assert.equal(assertCliHelpOutput('novel-fixture','Fixture service is waiting for requests'),false)
  assert.equal(assertCliHelpOutput('novel-fixture','{"error":"Dependency missing"}'),false)
  assert.equal(assertCliHelpOutput('novel-fixture','{"error":"Dependency missing, use --help"}'),false)
  assert.equal(assertCliHelpOutput('novel-fixture','Usage: fixture [options]\n  --help   Show help'),true)
  const installed = createInstallStageReport(plan,{status:'installed',installedPath:'/fixture/cli',receiptPath:'/fixture/receipt'})
  assert.equal(installed.installation.status,'passed')
  assert.equal(installed.startup.status,'unverified')
  assert.equal(installed.business.status,'unverified')
})

test('a completed transport can still explicitly report a failed MCP operation',()=>{
  const name='mcp__fixture__lookup',entryId='mcp:fixture/lookup'
  const observed=value=>observeToolResult({name},{isError:false,content:[{type:'text',text:JSON.stringify(value)}]})
  for(const output of [{error:'private details'},{status:'error'},{status:'failed'},{success:false},{ok:false}]){
    const observation=observed(output)
    assert.deepEqual(observation,{reportedOutcome:'failure',businessVerified:false})
    const diagnostic=taskDiagnostics({entries:[{id:entryId}]},{evidence:{toolSet:[{name}]},toolCalls:[{name,status:'completed',observation}]},
      {mcps:[{entryId,publicTools:[name]}]})
    assert.equal(diagnostic.bindings[0].status,'mcp-tool-failure')
    assert.equal(diagnostic.toolCoverage[0].reportedFailures,1)
  }
  assert.equal(observed({status:'ok',error:null,data:[{status:'failed'}]}),undefined)
  assert.equal(observed({note:'error, failed'}),undefined)
  for (const content of [{},false,[null],undefined]) assert.equal(observeToolResult({name},{content}),undefined)
})

test('native errors outrank tool content and unverified CLI output stays unverified throughout the receipt', () => {
  const toolCall = {name:'mcp__fixture__lookup'}
  const output = value => [{type:'text',text:JSON.stringify(value)}]
  const failed = observeToolResult(toolCall,{isError:true,content:output({ok:true,items:[1]})})
  assert.equal(failed.reportedOutcome,'failure')
  const name = 'cli_fixture_0123456789ab', entryId = 'cli:fixture/fresh/command'
  const obs = observeToolResult({name},{isError:false,content:output({entryId,ok:null,exitCode:0,signal:null,stdout:'',outputStatus:'not-returned'})})
  const run = {evidence:{toolSet:[{name}]},toolCalls:[{name,status:'completed',observation:obs}]}
  const result = taskDiagnostics({entries:[{id:entryId}]},run,{clis:[{entryId,publicTool:name}]})
  assert.equal(result.toolCoverage[0].status,'outcome-unverified')
  assert.equal(result.bindings[0].status,'cli-outcome-unverified')
})

test('a service must register the selected MCP tool, even if it discovers other tools', async () => {
  const ctx = {effect() {},tools:{register:() => () => {}}}
  const config = {serverName:'fixture'}
  const target = 'mcp__fixture__lookup'
  await assert.rejects(connectSelectedMcp(ctx,config,[target],async scoped => {
    scoped.tools.register({name:'mcp__fixture__another'})
  }),{code:'MCP_SELECTION_MISSING'})
  const bridge = await connectSelectedMcp(ctx,config,[target],async scoped => scoped.tools.register({name:target}))
  assert.deepEqual(bridge.available(),[target])
  assert.equal(bridge.isReady(),true)
})

test('a fresh Skill needs valid frontmatter after installation and before bundling', async t => {
  const root = await mkdtemp(join(tmpdir(),'sagemed-skill-fixture-'))
  const id = 'skill:fixture/new-skill', home = componentHome(root,id)
  t.after(async () => { await rm(home,{recursive:true,force:true}); await rm(root,{recursive:true,force:true}) })
  const installationId = 'skill-'+'a'.repeat(24), plan = {type:'skill',resolvedSource:'fixture',revision:'a'.repeat(40)}
  const installedPath = join(home,'skills','fixture'), receipts = join(home,'dsh-med','receipts')
  await mkdir(receipts,{recursive:true})
  await mkdir(installedPath,{recursive:true})
  const receipt = {schemaVersion:2,installationId,plan,installedPath}
  await writeFile(join(receipts,installationId+'.json'),JSON.stringify(receipt))
  await writeFile(join(installedPath,'.dsh-med-owner.json'),JSON.stringify({installationId,source:'fixture'}))
  const manifest = join(installedPath,'SKILL.md')
  const snapshot = () => snapshotSkill(root,id,{...receipt,status:'installed'})
  await writeFile(manifest,'')
  await assert.rejects(snapshot,/frontmatter/)
  await writeFile(manifest,'---\r\nname: fixture\r\ndescription: # unquoted\r\n---\r\n# Instructions')
  await assert.rejects(snapshot,/name and description/)
  const valid = '---\r\nname: fixture\r\ndescription: "# A literal heading"\r\n---\r\n# Instructions'
  await writeFile(manifest,valid)
  assert.deepEqual((await snapshot()).contents['SKILL.md'], Buffer.from(valid))
})
