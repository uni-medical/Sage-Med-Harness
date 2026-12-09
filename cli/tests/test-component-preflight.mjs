import assert from 'node:assert/strict'
import test from 'node:test'
import {createHash} from 'node:crypto'
import {resolve} from 'node:path'
import {matchesComponentEntry, matchesMarketPlan} from '../../integrations/shusheng-qingnang/lib/creator/component-preflight.js'
import {configurationIdentity, createComponentConfiguration} from '../../integrations/shusheng-qingnang/lib/creator/component-configuration.js'
import {installationSupport} from '../../integrations/shusheng-qingnang/lib/creator/mcp-imports.js'
import {connectConfiguredMcp} from '../../integrations/shusheng-qingnang/lib/creator/mcp-credentials-runtime.js'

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
  const namespacePlan={...data.plan,verification:'catalog-reviewed',details:{...data.plan.details,expectedTool:'catalog_search',
    catalogMcpToolAlias:{sourceName:'search',protocolName:'catalog_search'}}}
  assert(matchesMarketPlan({...data,plan:namespacePlan},entry))
  assert(!matchesComponentEntry({...data,plan:{...namespacePlan,requiresAllowUnreviewed:true}},id))
  assert(!matchesComponentEntry({...data,plan:{...namespacePlan,details:{...namespacePlan.details,expectedTool:'catalog_export'}}},id))
  const gitEntry={...entry,install:{specifier:git+'?bin=example#'+revision}}
  const gitPlan={...data,plan:{...data.plan,revision,resolvedSource:git+'#'+revision,details:{catalogMcpTool:'search',bin:'example'}}}
  assert(matchesMarketPlan(gitPlan,gitEntry))
  assert(!matchesMarketPlan({...gitPlan,plan:{...gitPlan.plan,details:{catalogMcpTool:'search',bin:'other'}}},gitEntry))
})

test('market preflight accepts the reviewed AACT local route for the archived hosted Entry', () => {
  const repo='navisbio/AACT_clinicaltrials_MCP', sha='7999a7a03e4972bdb59bd5c7961f6a5388a28e72'
  const name='mcp-server-aact', base='github:'+repo, repository='https://github.com/'+repo
  for(const type of ['cli','mcp']){
    const tool=type==='mcp'?'database_info':undefined
    const id=type+':navisbio/aact_clinicaltrials_mcp/'+(tool??'mcp-server-aact-3979ee8a')
    const hosted='pypi:'+name+'@0.5.0?'+(type==='cli'?'kind=cli&':'')+'entrypoint='+name
    const requestedSource=base+'?'+type+'='+type+'-aact-local'
    const data={entry:{id,installSource:requestedSource,source:{repository,revision:sha},...(tool&&{catalogMcpTool:tool})},
      plan:{type,requestedSource,resolvedSource:base+(type==='cli'?'?bin='+name:'')+'#'+sha,revision:sha,
        verification:'catalog-reviewed',requiresAllowUnreviewed:false,
        details:{repository,providerKind:'github-pypi',packageName:name,version:'0.5.0',entrypoint:name,
          ...(tool&&{catalogMcpTool:tool,expectedTool:tool,transport:'stdio',serverName:'mcp-aact-local'}),
          sourceBuildPolicy:'aact-local-postgres-socket-v1',pythonRequirements:['mcp==1.30.0'],
          sourceManifest:'pyproject.toml',
          sourceEvidence:{'pyproject.toml':'15c29fb6b3480fb27d5a4521dd88b6fdbc9c089906a69d85e4f20521beae47d2'},
          envRefs:['AACT_DB_SOCKET_DIR','AACT_DB_USER'],requiredEnvRefs:['AACT_DB_SOCKET_DIR']}}}
    const entry={id,type,repo,revision:sha,name:tool??name,install:{specifier:hosted}}
    assert(matchesMarketPlan(data,entry))
    assert(!matchesMarketPlan({...data,plan:{...data.plan,requiresAllowUnreviewed:true}},entry))
    assert(!matchesMarketPlan({...data,plan:{...data.plan,resolvedSource:base+'?path=server#'+sha}},entry))
    assert(!matchesMarketPlan(data,{...entry,install:{specifier:hosted.replace('0.5.0','0.4.0')}}))
  }
})

test('market preflight accepts the original Scholarly source build for the published Entry', () => {
  const repo='aringadre76/mcp-for-research', revision='ef88bce06931512cb4aa4a63739c53b2b0db1e56'
  const packageName='scholarly-research-mcp', name='research_preferences', id=`mcp:${repo}/${name}`
  const repository=`https://github.com/${repo}`, git=`github:${repo}`
  const requestedSource=git+'?mcp=mcp-scholarly-source'
  const specifier=`npm:${packageName}@2.0.3?bin=${packageName}`
  const catalog={id,type:'mcp',repo,revision,name,install:{specifier}}
  const details={repository,packageName,version:'2.0.3',bin:packageName,providerKind:'github-npm',transport:'stdio',
    catalogMcpTool:name,expectedTool:name,serverName:'scholarly-research-source',sourceManifest:'package.json',
    sourceBuildPolicy:'scholarly-locked-stdio-v1',upstreamBinDeclared:true,sourceEvidence:{
      'package.json':'c74d76766f94ccab37c85890d3c1310068baef71ccf23b0496f2a63daf13c066',
      'package-lock.json':'54ec27499e5cf579b6c148366a3905fe2b9e19c2b95bd00ebb2bde38fdae644f',
    }}
  const plan={type:'mcp',requestedSource,resolvedSource:git+'#'+revision,revision,verification:'catalog-reviewed',
    requiresAllowUnreviewed:false,details}
  const data={entry:{id,source:{repository,revision},installSource:requestedSource,catalogMcpTool:name},plan}
  assert(matchesMarketPlan(data,catalog))
  assert(!matchesMarketPlan({...data,plan:{...plan,details:{...details,sourceBuildPolicy:undefined}}},catalog))
  assert(!matchesMarketPlan({...data,plan:{...plan,details:{...details,sourceEvidence:{'package.json':details.sourceEvidence['package.json']}}}},catalog))
  assert(!matchesMarketPlan(data,{...catalog,install:{specifier:specifier.replace('2.0.3','2.0.4')}}))
})

test('archived Firecrawl cards use the reviewed release and its per-tool configuration', () => {
  const repo='firecrawl/firecrawl-mcp-server', revision='1d0ca84e698fa6d5de98ebd452050b75906d6fb6'
  const requestedSource=`github:${repo}?mcp=mcp-search`
  const specifier='npm:firecrawl-mcp@3.25.2?bin=firecrawl-mcp'
  for (const name of ['firecrawl_search','firecrawl_research_search_papers']) {
    const id=`mcp:${repo}/${name}`
    const requiredEnvRefs=name==='firecrawl_search'?[]:['FIRECRAWL_API_URL']
    const catalog={id,type:'mcp',repo,revision,name,install:{specifier}}
    const details={packageName:'firecrawl-mcp',version:'3.37.0',bin:'firecrawl-mcp',providerKind:'npm',transport:'stdio',
      binEntrypoint:'dist/index.js',catalogMcpTool:name,expectedTool:name,serverName:'firecrawl-search',requiredEnvRefs,
      integrity:'sha512-1SVtn+sJnYKmqi8C0WmLOgiVn7UzXKQZwmnoIDGQr5/FW22eI9tHN9eWZLcc6YAtBUxcs7iGrxqbHcmCIcxS8Q==',
      lockFileSha256:'sha256:52b9f3d030574854135984324098592917a1a358dac02563bff9d68083cb0cb6'}
    const plan={type:'mcp',requestedSource,resolvedSource:'npm:firecrawl-mcp@3.37.0?bin=firecrawl-mcp',
      verification:'catalog-reviewed',requiresAllowUnreviewed:false,details}
    const data={entry:{id,source:{repository:`https://github.com/${repo}`,revision},installSource:requestedSource,catalogMcpTool:name},plan}
    assert(matchesMarketPlan(data,catalog))
    assert(!matchesMarketPlan({...data,plan:{...plan,details:{...details,lockFileSha256:undefined}}},catalog))
    assert(!matchesMarketPlan({...data,plan:{...plan,details:{...details,requiredEnvRefs:undefined}}},catalog))
    assert(!matchesMarketPlan(data,{...catalog,install:{specifier:specifier.replace('3.25.2','3.24.0')}}))
  }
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

test('a reviewed public option reaches launch while the credential remains redacted', async () => {
  const ctx={get:name=>name==='credentials'?{readRecord:()=>({kind:'api-key',env:{MODE:'1',SERVICE_KEY:'private-fixture'}})}:undefined,
    logger:{},tools:{register(definition){return definition}}}
  const binding={recordKey:'fixture',fields:[{name:'MODE',required:true},{name:'SERVICE_KEY',required:true}],publicEnvRefs:['MODE']}
  await connectConfiguredMcp(ctx,{},binding,async (scope,config)=>{
    assert.deepEqual(config.env,{MODE:'1',SERVICE_KEY:'private-fixture'})
    const definition=scope.tools.register({name:'catalog_1_lookup',description:'Mode 1',execute:()=>({value:'1 private-fixture'})})
    assert.equal(definition.name,'catalog_1_lookup')
    assert.equal(definition.description,'Mode 1')
    assert.deepEqual(definition.execute(),{value:'1 [redacted]'})
  })
})
