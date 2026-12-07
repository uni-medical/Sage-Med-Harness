import assert from 'node:assert/strict'
import test from 'node:test'
import {createHash} from 'node:crypto'
import {resolve} from 'node:path'
import {matchesComponentEntry, matchesMarketPlan} from '../integrations/shusheng-qingnang/lib/creator/component-preflight.js'
import {configurationIdentity, createComponentConfiguration} from '../integrations/shusheng-qingnang/lib/creator/component-configuration.js'
import {installationSupport} from '../integrations/shusheng-qingnang/lib/creator/mcp-imports.js'
import {connectConfiguredMcp} from '../integrations/shusheng-qingnang/lib/creator/mcp-credentials-runtime.js'

const revision = 'a'.repeat(40), repository = 'a/b'
const git = 'github:'+repository, source = {repository,revision}

test('preflight verifies the exact Skill subpath even when the repository and revision match', () => {
  const id='skill:a/b/search', requestedSource=git+'?path=skills%2Fsearch'
  const entry = {id,type:'skill',repo:repository,revision,install:{specifier:requestedSource+'#'+revision}}
  const data = {entry:{id,source,installSource:requestedSource},plan:{type:'skill',requestedSource,resolvedSource:git+'#'+revision,revision,details:{subpath:'skills/search'}}}
  assert(matchesMarketPlan(data,entry))
  assert(!matchesMarketPlan({...data,entry:{...data.entry,id:'skill:a/b/export'}},entry))
  const wrongSubpath={...data, plan:{...data.plan,details:{subpath:'skills/export'}}}
  assert(!matchesComponentEntry(wrongSubpath,id))
  assert(!matchesMarketPlan(wrongSubpath,entry))
})

test('preflight cannot borrow a different MCP tool from the same package', () => {
  const id='mcp:a/b/search', canonical='npm:example@1.0.0?bin=example'
  const entry={id,type:'mcp',name:'search',repo:repository,revision,install:{specifier:canonical}}
  const data={entry:{id,source,installSource:git+'?mcp=one',catalogMcpTool:'search'},
    plan:{type:'mcp',requestedSource:git+'?mcp=one',resolvedSource:canonical,details:{catalogMcpTool:'search'}}}
  assert(matchesMarketPlan(data,entry))
  assert(!matchesComponentEntry({...data,plan:{...data.plan,requestedSource:git+'?mcp=other'}},id))
  const wrongTool={...data,plan:{...data.plan,details:{catalogMcpTool:'export'}}}
  assert(!matchesComponentEntry(wrongTool,id))
  assert(!matchesMarketPlan({...wrongTool,entry:{id,source}},entry))
  assert(!matchesMarketPlan({...data,plan:{...data.plan,resolvedSource:'npm:example@2.0.0?bin=example'}},entry))
  assert(!matchesComponentEntry({...data,plan:{...data.plan,details:{catalogMcpTool:'search',expectedTool:'export'}}},id))
  const aliased={...data,plan:{...data.plan,verification:'catalog-reviewed',details:{catalogMcpTool:'search',selectedTool:'search',expectedTool:'search_v2',selectionAdapter:'tooluniverse-structured-config-v1'}}}
  assert(matchesMarketPlan(aliased,entry))
  assert(!matchesComponentEntry({...aliased,plan:{...aliased.plan,details:{...aliased.plan.details,selectedTool:'export'}}},id))
  const gitEntry={...entry,install:{specifier:git+'?bin=example#'+revision}}
  const gitPlan={...data,plan:{...data.plan,revision,resolvedSource:git+'#'+revision,details:{catalogMcpTool:'search',bin:'example'}}}
  assert(matchesMarketPlan(gitPlan,gitEntry))
  assert(!matchesMarketPlan({...gitPlan,plan:{...gitPlan.plan,details:{catalogMcpTool:'search',bin:'other'}}},gitEntry))
})

const root = resolve('fixture'), entryId='mcp:a/b/search'
const plan = {type:'mcp',resolvedSource:'pypi:example@1.0.0?entrypoint=example',details:{
  providerKind:'pypi',transport:'stdio',providerPath:root,version:'1.0.0',integrity:'sha256:'+revision+'b'.repeat(24),catalogMcpTool:'search',
  envRefs:['SERVICE_DEFAULT','SERVICE_KEY'],
}}

test('unspecified and explicit-empty requirements allow preparation and preserve the old credential key', async () => {
  const legacy={root,entryId,source:plan.resolvedSource,revision:null,integrity:plan.details.integrity,
    fields:plan.details.envRefs.map(name=>({name,required:true}))}
  assert.equal(configurationIdentity(root,entryId,plan).digest,createHash('sha256').update(JSON.stringify(legacy)).digest('hex'))
  for(const candidate of [plan,{...plan,details:{...plan.details,requiredEnvRefs:[]}}]) {
    const support=installationSupport(candidate)
    assert.equal(support.supported,true)
    assert.equal(support.configurable,true)
    const config=await createComponentConfiguration({root}).describe(entryId,candidate)
    assert.equal(config.ready,true)
    assert.deepEqual(config.missingFields,[])
    assert(config.fields.every(field=>!field.required))
    for(const credentials of [undefined,{readRecord(){throw new Error('fixture credential store unavailable')}}]) {
      let connected=false
      await connectConfiguredMcp({get:()=>credentials},{command:'fixture'},configurationIdentity(root,entryId,candidate),
        (_ctx, options)=>{assert.deepEqual(options,{command:'fixture'});connected=true})
      assert(connected)
    }
  }
})

test('only the explicitly required fields block preparation and managed startup', async () => {
  const required={...plan,details:{...plan.details,requiredEnvRefs:['SERVICE_KEY']}}
  assert.deepEqual(installationSupport(required).required,['SERVICE_KEY'])
  assert.equal(installationSupport(required,{allowCredentialReferences:true}).supported,true)
  let record
  const provider={readRecord:()=>record,modifyRecord:(_key,modify)=>{record=modify(record)}}
  const configuration=createComponentConfiguration({root,provider})
  const before=await configuration.describe(entryId,required)
  assert.equal(before.ready,false)
  assert.deepEqual(before.missingFields.map(f=>f.name),['SERVICE_KEY'])
  await assert.rejects(connectConfiguredMcp({get:()=>provider},{},configurationIdentity(root,entryId,required),()=>assert.fail()),
    {code:'MCP_CONFIGURATION_REQUIRED',missingFields:['SERVICE_KEY']})
  const after=await configuration.save(entryId,required,{digest:before.digest,values:{SERVICE_KEY:'synthetic-placeholder'}})
  assert.equal(after.ready,true)
  assert.deepEqual(after.missingFields,[])
  assert.equal(after.fields.find(field=>field.name==='SERVICE_DEFAULT').configured,false)
  assert(!JSON.stringify(after).includes('synthetic-placeholder'))
})
