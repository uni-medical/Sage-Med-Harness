// LOCKED: false

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { catalogResultForPlatform, loadCatalog, parseCatalogEntry } from '../../dist/core/catalog/catalog.js'
import { parse } from 'yaml'
import { catalogLocatorKey } from '../../dist/core/catalog/catalog-locator.js'
import { loadCliEntryIndex } from '../../dist/core/catalog/cli-inventory.js'
import { buildEntryIndex, entryIndexResult, entryInstallRequest, findEntry, loadEntryIndex, replaceEntryIndexEntries } from '../../dist/core/catalog/entry-index.js'
import { applyEntryQaPolicy, entryQaIdentity, loadEntryQaPolicy } from '../../dist/core/catalog/entry-qa-policy.js'
import { mergeAcceptedEntryIntake } from '../../dist/core/catalog/entry-intake-state.js'
import { APPLE_HEALTH_CLICKHOUSE, APPLE_HEALTH_CLICKHOUSE_TARGET, APPLE_HEALTH_DUCKDB, APPLE_HEALTH_ELASTICSEARCH, APPLE_HEALTH_MCP_SOURCE } from '../../dist/core/installer/adapters/apple-health-mcp-runtime.js'
import { AACT_LOCAL, aactLocalTarget, isAactLocalEntry } from '../../dist/core/installer/adapters/aact-local-runtime.js'
import { MEDIKODE_RELEASE } from '../../dist/core/installer/adapters/medikode-install.js'
import { dicomMcpConfiguredLaunch } from '../../dist/core/installer/adapters/dicom-mcp-runtime.js'
import { validToolUniverseChrombpnetModelPath } from '../../dist/core/installer/adapters/tooluniverse-chrombpnet.js'
import { bindReviewedPaperSearchRuntime } from '../../dist/core/installer/adapters/paper-search-runtime.js'
import { LANGCARE_MCP_RUNTIME, langcareMcpLaunch } from '../../dist/core/installer/adapters/langcare-mcp-runtime.js'
import { FHIR_DSL, fhirDslLaunch, isFhirDslDistribution } from '../../dist/core/installer/adapters/fhir-dsl-runtime.js'
import { readPancrePalPdfCache, validPubmedIdentifier } from '../../dist/core/installer/runtime/pancrepal-open-access.js'
import { downloadReviewedPythonArtifact } from '../../dist/core/installer/runtime/reviewed-python-wheels.js'
import { OATH_MCP } from '../../dist/core/installer/adapters/oath-mcp-runtime.js'
import { BIOMCP_ANALYSIS_RUNTIME, BIOMCP_R_MIRROR, BIOMCP_SQLITE } from '../../dist/core/installer/adapters/biomcp-analysis-runtime.js'
import { BIOMCP_WHO, isReviewedBiomcpWhoRuntime } from '../../dist/core/installer/adapters/biomcp-who-runtime.js'
import { isReviewedPubmedMcpPublicLaunch, PUBMED_MCP_PUBLIC } from '../../dist/core/installer/adapters/pubmed-mcp-runtime.js'
import { catalogMatch, githubSourcePackagePlan } from '../../dist/core/installer/engine/github.js'
import { activateCli } from '../../dist/core/installer/engine/cli.js'
import { captureInstallationEnvironment } from '../../dist/core/installer/engine/installation-evidence.js'
import { FIRECRAWL_MCP, MEDICAL_TERMINOLOGIES_SNOMED, PAPER_SEARCH_ACM_TARGET, reviewedInactiveMcpTool, reviewedPythonMcpExtras } from '../../dist/core/installer/engine/mcp-source-entrypoints.js'
import { reviewedCliMcpAlternative } from '../../dist/core/installer/engine/reviewed-mcp-alternatives.js'
import { applyReviewedInstallRoute, reviewedInstallRoutes } from '../../dist/core/installer/engine/reviewed-install-routes.js'
import { mayReplaceOwnedMcpBlock, mcpManagedBlock, mcpProviderEnvironment, npmMcpProviderPath, prepareMcpToolSelection, pypiMcpProviderPath } from '../../dist/core/installer/engine/mcp.js'
import { installComponent, uninstallComponent } from '../../dist/core/installer/engine/orchestrate.js'
import { providerTreeIntegrity, writeReceipt } from '../../dist/core/installer/engine/shared.js'
import { PAPER_SEARCH_MCP_REQUIREMENT, reviewedPypiCliArtifactRequirements, reviewedPypiCliUsesStdioMcp, reviewedPypiMcpRequirements } from '../../dist/core/installer/runtime/pypi-mcp-compatibility.js'
import { PDB_MCP } from '../../dist/core/installer/runtime/pdb-mcp-source.js'
import { OPEN_GENES_MCP, isOpenGenesMcpDistribution, openGenesTools } from '../../dist/core/installer/runtime/opengenes-mcp-source.js'
import { OPENMED_MCP, isOpenMedMcpDistribution, openMedMcpTools } from '../../dist/core/installer/runtime/openmed-mcp-source.js'
import { OMICVERSE_REGISTRY, isOmicverseRegistryDistribution, omicverseRegistryLaunch } from '../../dist/core/installer/runtime/omicverse-mcp-source.js'
import { BIOTHINGS_METADATA, GGET_DRUG_METADATA, longevityMetadataLaunch } from '../../dist/core/installer/runtime/longevity-mcp-queries.js'
import { TOOLUNIVERSE_OXO } from '../../dist/core/installer/adapters/tooluniverse-oxo-runtime.js'
import { TOOLUNIVERSE_PATHWAY_COMMONS, isPathwayCommonsDistribution, pathwayCommonsLaunch } from '../../dist/core/installer/adapters/tooluniverse-pathway-commons.js'
import { TOOLUNIVERSE_DATA_ROUTES, reviewedToolUniverseDataDistribution, toolUniverseDataLaunch } from '../../dist/core/installer/adapters/tooluniverse-local-data.js'
import { toolUniverseCpuWheels } from '../../dist/core/installer/adapters/tooluniverse-cpu-torch.js'
import { assertToolUniverseRPlatform, isToolUniverseRService } from '../../dist/core/installer/adapters/tooluniverse-r-runtime.js'
import { DEEP_RESEARCH_MCP, deepResearchLoopbackUrl } from '../../dist/core/installer/runtime/deep-research-mcp-source.js'
import { EVERYCURE_MCP, MEDICAL_MCPS_NATIVE_SOURCE, everyCureMcpTools, isEveryCureMcpDistribution } from '../../dist/core/installer/runtime/python-mcp-native-object.js'
import { AUTOSEARCH_MCP_SDK1 } from '../../dist/core/installer/runtime/python-source-dependencies.js'
import { TAIWAN_HEALTH_MCP } from '../../dist/core/installer/runtime/taiwan-health-mcp.js'
import { configurationFields, configurationIdentity, createComponentConfiguration } from '../../integrations/shusheng-qingnang/lib/creator/component-configuration.js'
import { biomcpAnalysisRevision, biomcpLegacyAnalysisEnvRefs, isLegacyBiomcpAnalysisPlan } from '../../integrations/shusheng-qingnang/lib/creator/biomcp-analysis.js'
import { prepareComponentHome } from '../../integrations/shusheng-qingnang/lib/creator/component-home.js'
import { matchesComponentEntry, matchesMarketPlan } from '../../integrations/shusheng-qingnang/lib/creator/component-preflight.js'
import { cliCanPrepareBeforeRuntimeConfiguration, snapshotCli } from '../../integrations/shusheng-qingnang/lib/creator/cli-preparation.js'
import { scanLinks } from '../../integrations/shusheng-qingnang/lib/creator/ecosystem.js'
import { langCareBinary, matchesLangCareLaunch } from '../../integrations/shusheng-qingnang/lib/creator/langcare.js'
import { acceptsPreparationRevision, installationOperationId } from '../../integrations/shusheng-qingnang/lib/creator/installation-jobs.js'
import { isLegacyPathwayCommonsPlan, matchesPathwayCommonsLaunch, pathwayCommonsPreparationRevision } from '../../integrations/shusheng-qingnang/lib/creator/tooluniverse-pathway-commons.js'
import { isLegacyToolUniverseDataPlan, matchesToolUniverseDataLaunch, reviewedToolUniverseDataPlan, toolUniverseDataPreparationRevision }
  from '../../integrations/shusheng-qingnang/lib/creator/tooluniverse-local-data.js'
import { appleHealthClickHouseRevision, isLegacyAppleHealthClickHousePlan, matchesAppleHealthClickHouseDiscovery } from '../../integrations/shusheng-qingnang/lib/creator/apple-health-clickhouse.js'
import { appleHealthElasticsearchRevision, isLegacyAppleHealthElasticsearchPlan } from '../../integrations/shusheng-qingnang/lib/creator/apple-health-elasticsearch.js'
import { everyCureNeo4jRevision, isLegacyEveryCurePlan, isLegacyMedicalMcpsGwasPlan, medicalMcpsGwasRevision, isLegacyMedicalMcpsGraphPlan, medicalMcpsGraphRevision } from '../../integrations/shusheng-qingnang/lib/creator/medical-mcps.js'
import { isLegacyPdbPlan, pdbStdioRevision } from '../../integrations/shusheng-qingnang/lib/creator/pdb-mcp.js'
import { isLegacyTaiwanHealthPlan, taiwanHealthStdioRevision, validTaiwanHealthSetting } from '../../integrations/shusheng-qingnang/lib/creator/taiwan-health-mcp.js'
import { connectConfiguredMcp } from '../../integrations/shusheng-qingnang/lib/creator/mcp-credentials-runtime.js'
import { deepResearchLoopbackRevision, isDeepResearchLoopbackPlan } from '../../integrations/shusheng-qingnang/lib/creator/deep-research-mcp.js'
import { installationSupport, prepareMcpHome, snapshotMcp, verifyMcpArtifacts, verifyMcpSourceTree } from '../../integrations/shusheng-qingnang/lib/creator/mcp-imports.js'
import { matchesOmicverseRegistryProvider } from '../../integrations/shusheng-qingnang/lib/creator/omicverse-mcp.js'
import { fhirDslStdioRevision, isLegacyFhirDslPlan, matchesFhirDslLaunch, validFhirDslSetting } from '../../integrations/shusheng-qingnang/lib/creator/fhir-dsl.js'
import { connectSelectedMcp } from '../../integrations/shusheng-qingnang/lib/creator/mcp-selection-runtime.js'
import { createLazyMcpRuntime } from '../../integrations/shusheng-qingnang/lib/creator/mcp-lazy-runtime.js'
import { reviewedToolUniverseOxoConfig, toolUniverseOxoRevision } from '../../integrations/shusheng-qingnang/lib/creator/tooluniverse-oxo.js'

const entryIndex = await loadEntryIndex()

test('OpenGenes selects the verified stdio source and classifies both fixed wheel stdio consoles', async () => {
  const pin = OPEN_GENES_MCP
  const target = (await loadCatalog()).find(row => row.id === pin.target)
  assert.ok(target && isOpenGenesMcpDistribution(target))
  assert(!isOpenGenesMcpDistribution({ ...target, install: { ...target.install, sourceIntegrity: 'sha256:' + 'a'.repeat(64) } }))
  const plan = (await installComponent(pin.target, { dryRun: true, configureUserPath: false,
    catalogMcpTool: 'opengenes_db_query', fetch: async () => assert.fail('Fixed OpenGenes plan must not fetch data'),
    run: async () => assert.fail('Fixed OpenGenes plan must not start upstream code') })).plan
  assert.equal(plan.resolvedSource,pin.specifier)
  assert.equal(plan.details.providerKind,'github-python')
  assert.equal(plan.details.installedSourceIntegrity,pin.installedSourceIntegrity)
  assert.deepEqual(plan.details.pythonRequirements,pin.pythonRequirements)
  assert.equal(installationSupport(plan).supported,true)
  for (const name of openGenesTools) {
    const entry = findEntry(entryIndex,`mcp:longevity-genie/opengenes-mcp/${name}`)
    assert.ok(entry && entry.trust === 'formal')
    assert.equal(entryInstallRequest(entry).source,pin.target)
  }
  const unknownTarget = 'github:example/unbound?mcp=unbound'
  const merged = await mergeAcceptedEntryIntake({ ...entryIndex,
    entries: entryIndex.entries.filter(entry => entry.install?.source !== pin.target),
    unmappedInstallTargets: [pin.target, unknownTarget],
  }, fileURLToPath(new URL('../..', import.meta.url)))
  assert.deepEqual(merged.unmappedInstallTargets,[unknownTarget])
  assert.equal(merged.entries.filter(entry => entry.install?.source === pin.target).length,openGenesTools.size)
  const artifact = {type:'cli',packageName:pin.packageName,version:pin.version,integrity:pin.wheelIntegrity}
  for(const entrypoint of ['opengenes-mcp','opengenes-mcp-stdio']) assert(reviewedPypiCliUsesStdioMcp({...artifact,entrypoint}))
  assert(!reviewedPypiCliUsesStdioMcp({...artifact,entrypoint:'opengenes-mcp-sse'}))
  assert(!reviewedPypiCliUsesStdioMcp({...artifact,entrypoint:'opengenes-mcp',integrity:'sha256:'+'0'.repeat(64)}))
})

test('OpenMed resolves its fixed stdio console and limits the reviewed predecessor to metadata tools', async () => {
  const pin = OPENMED_MCP
  const target = (await loadCatalog()).find(row => row.id === pin.target)
  assert(target && isOpenMedMcpDistribution(target))
  assert(!isOpenMedMcpDistribution({ ...target, install: { ...target.install, args: ['--transport', 'http'] } }))
  const plan = (await installComponent(pin.target, { dryRun: true, mcpExpectedTool: 'openmed_list_models',
    fetch: async () => assert.fail('Fixed source plan must not need network access'),
    run: async () => assert.fail('Fixed source plan must not execute upstream code') })).plan
  assert.equal(plan.revision, pin.revision)
  assert.equal(plan.details.version, pin.version)
  assert.deepEqual(plan.details.args, pin.arguments)
  assert.deepEqual(plan.details.sourceEvidence, pin.files)
  assert.equal(installationSupport(plan).supported, true)
  assert.deepEqual(reviewedPythonMcpExtras(pin.repository, pin.revision, pin.packageName, pin.version, 'mcp'), ['mcp'])
  assert.deepEqual(reviewedPythonMcpExtras(pin.repository, pin.revision, pin.packageName, pin.version, 'cli'), ['hf', 'mcp'])
  const oldPlan = { ...plan, resolvedSource: pin.specifier, details: { ...plan.details, cliProtocol: 'stdio-mcp', version: '0.0.0-src' } }
  const alternatives = reviewedCliMcpAlternative(oldPlan, target, 'linux-x64')
  assert(alternatives?.distribution(target))
  assert.deepEqual(alternatives.arguments, pin.arguments)
  for (const name of openMedMcpTools) assert(alternatives.tool({sourceName: name}))
  assert(!alternatives.tool({sourceName: 'openmed_analyze_text'}))
})

test('the historical LibGen CLI selects the bibliography tools of the actual npm release', async () => {
  const id = 'cli:jmrplens/libgen-mcp/libgen-mcp-0d0c8310'
  const names = ['get_details', 'search']
  const catalog = await loadCatalog()
  const entry = findEntry(entryIndex, id)
  const cli = catalog.find(row => row.id === entry.install.source)
  const release = catalog.find(row => row.id === 'github:jmrplens/libgen-mcp?mcp=mcp-bibliography')
  const revision = '3b6991de83c833949197a16fe23c6c88ae0dcd8d'
  assert.equal(release.source.revision, revision)
  assert.notEqual(entry.source.revision, revision)
  for (const name of names) {
    const selected = findEntry(entryIndex, 'mcp:jmrplens/libgen-mcp/' + name)
    assert.equal(selected.source.revision, revision)
    assert.equal(selected.install.source, release.id)
  }
  const run = async argv => {
    assert.ok(argv.includes('view') && argv.includes('@jmrp.io/libgen-mcp@1.7.3'))
    return {exitCode:0,stderr:'',stdout:JSON.stringify({version:'1.7.3',bin:{'libgen-mcp':'cli.js'},'dist.integrity':cli.install.integrity})}
  }
  const selected = await installComponent(cli.id, {dryRun:true, run, entryTrust:entry.trust})
  if (/^(linux|darwin|win32)-(x64|arm64)$/.test(process.platform+'-'+process.arch)) {
    assert.deepEqual(installationSupport(selected.plan).mcpEntryAlternatives, names.map(name=>'mcp:jmrplens/libgen-mcp/'+name))
  }
  const unlocked = {...release,install:{...release.install,lockSha256:undefined}}
  const alternative = reviewedCliMcpAlternative(selected.plan,cli,'linux-x64')
  assert.equal(alternative.distribution(unlocked), false)
  assert.equal(alternative.tool({source:release.source,sourceName:'download'}), false)
  assert.equal(reviewedCliMcpAlternative(selected.plan,cli,'linux-arm'), undefined)
})

test('OmicVerse preserves its dotted registry tool names through native and workbench planning', async () => {
  const pin = OMICVERSE_REGISTRY
  const catalog = await loadCatalog()
  const cli = catalog.find(row => row.id === pin.cliTarget)
  const target = catalog.find(row => row.id === pin.target)
  assert(target && isOmicverseRegistryDistribution(target))
  const cliPlan = {resolvedSource:pin.cliSpecifier,details:{providerKind:'pypi-cli',cliProtocol:'stdio-mcp',
    packageName:pin.packageName,version:pin.version,entrypoint:pin.entrypoint,integrity:pin.integrity}}
  const alternatives = reviewedCliMcpAlternative(cliPlan, cli, 'linux-x64')
  assert.equal(alternatives.distributionRevision, pin.revision)
  assert(alternatives.distribution(target))
  assert(!reviewedCliMcpAlternative({...cliPlan,details:{...cliPlan.details,integrity:'sha256:'+'0'.repeat(64)}},cli,'linux-x64'))

  const options = {dryRun:true,configureUserPath:false,
    fetch: async url => {
      assert.equal(String(url),'https://pypi.org/pypi/omicverse/2.3.1/json')
      return Response.json({info:{version:pin.version},urls:[{packagetype:'bdist_wheel',filename:'omicverse-2.3.1-py3-none-any.whl',
        url:'https://files.pythonhosted.org/omicverse-2.3.1-py3-none-any.whl',digests:{sha256:pin.integrity.slice(7)}}]})
    },
    run: async argv => {
      const command = argv.at(-1)
      if (command === '--version') return {exitCode:0,stderr:'',stdout:'Python 3.13.7\n'}
      if (command?.includes('sys.executable')) return {exitCode:0,stderr:'',stdout:process.execPath}
      assert.match(command,/sys_tags/)
      return {exitCode:0,stderr:'',stdout:'["py3-none-any"]'}
    }}
  for (const name of pin.tools) {
    const id = `mcp:omicverse/omicverse/${name}`
    const entry = findEntry(entryIndex,id)
    assert(entry && entry.trust === 'formal' && alternatives.tool(entry))
    const {source,...request} = entryInstallRequest(entry)
    const {plan} = await installComponent(source,{...options,...request,catalogMcpTool:name})
    assert.equal(plan.details.expectedTool,name)
    assert.equal(plan.details.catalogMcpTool,name)
    assert.ok(omicverseRegistryLaunch('/python',plan))
    assert(installationSupport(plan).supported)
    const data = {entry:{id,installSource:source,catalogMcpTool:name,source:entry.source},plan}
    assert(matchesComponentEntry(data,id))
    const market = {id,type:'mcp',name,install:{specifier:pin.specifier}}
    assert(matchesMarketPlan(data,market))
    assert(!matchesMarketPlan(data,{...market,name:'ov.other'}))
    assert.equal(installationSupport({...plan,revision:pin.cliRevision}).status,'requires-native-adapter')
    assert.equal(installationSupport({...plan,details:{...plan.details,expectedTool:'ov.other'}}).status,'requires-native-adapter')
    const receipt = {kind:'pypi-mcp',schemaVersion:1,packageName:pin.packageName,version:pin.version,
      entrypoint:pin.entrypoint,integrity:pin.integrity,pythonRequirements:plan.details.pythonRequirements,tools:[]}
    assert(matchesOmicverseRegistryProvider(plan,receipt,{discoveryDeferred:true}))
    assert(!matchesOmicverseRegistryProvider(plan,receipt))
    assert(matchesOmicverseRegistryProvider(plan,{...receipt,tools:[...pin.tools]}))
    assert(!matchesOmicverseRegistryProvider(plan,{...receipt,tools:['ov.other']},{discoveryDeferred:true}))
  }
  await assert.rejects(installComponent(pin.target,{...options,mcpExpectedTool:'ov.other',catalogMcpTool:'ov.other'}),/reviewed wheel/)
})

test('FHIR DSL binds the locked launcher and native configuration to the six historical tools', async () => {
  const pin = FHIR_DSL
  const catalog = await loadCatalog()
  assert(isFhirDslDistribution(catalog.find(row=>row.id===pin.target)))
  const oldLocator = 'github:awbx/fhir-dsl?path=packages%2Fmcp'
  const options = {dryRun:true,configureUserPath:false,run:async argv=>{
    assert(argv.includes('view') && argv.includes('@fhir-dsl/cli@1.2.2'))
    return {exitCode:0,stderr:'',stdout:JSON.stringify({
      version:pin.version,bin:{[pin.bin]:pin.entrypoint},'dist.integrity':pin.integrity,
    })}
  }}
  for(const tool of pin.tools) {
    const id = 'mcp:awbx/fhir-dsl/' + tool
    const entry = findEntry(entryIndex,id)
    assert(entry && entry.trust==='formal')
    assert.equal(entry.source.revision,pin.discoveryRevision)
    const {source,...selection} = entryInstallRequest(entry)
    const {plan} = await installComponent(source,{...options,...selection,catalogMcpTool:tool})
    assert.equal(plan.details.catalogMcpTool,tool)
    assert.equal(plan.details.expectedTool,tool)
    const support = installationSupport(plan)
    assert.equal(support.status,'requires-configuration')
    assert.equal(support.configurable,true)
    assert.deepEqual(support.required,pin.envRefs)
    assert(installationSupport(plan,{allowCredentialReferences:true}).supported)

    const entrypoint = join(plan.details.providerPath,'node_modules','@fhir-dsl','cli',pin.entrypoint)
    const launch = fhirDslLaunch(plan,entrypoint)
    assert(launch && matchesFhirDslLaunch(launch.args,entrypoint))
    assert(!matchesFhirDslLaunch(['-e','console.log(0)','--',entrypoint],entrypoint))
    const data = {entry:{id,installSource:source,source:entry.source,catalogMcpTool:tool},plan}
    const card = {id,type:'mcp',name:tool,repo:'awbx/fhir-dsl',revision:pin.discoveryRevision,
      install:{specifier:oldLocator+'&bin=mcp#'+pin.discoveryRevision}}
    assert(matchesMarketPlan(data,card))
    assert(!matchesMarketPlan(data,{...card,name:'fhir.other'}))
    assert(acceptsPreparationRevision(plan,fhirDslStdioRevision))
    const altered = {...plan,details:{...plan.details,lockFileSha256:'sha256:'+'0'.repeat(64)}}
    assert(!acceptsPreparationRevision(altered,fhirDslStdioRevision))
    assert(!matchesMarketPlan({...data,plan:altered},card))
    assert.equal(installationSupport(altered).status,'requires-native-adapter')
    const argv = ['metaharness','install',id,'--json']
    assert.notEqual(installationOperationId(argv),installationOperationId(argv,fhirDslStdioRevision))
    assert(isLegacyFhirDslPlan({type:'mcp',requestedSource:'github:awbx/fhir-dsl?mcp=mcp-9d827606349c',
      resolvedSource:oldLocator+'#'+pin.discoveryRevision,revision:pin.discoveryRevision,
      verification:'provider-metadata',requiresAllowUnreviewed:true,details:{
        providerKind:'github-npm',transport:'stdio',sourceEntrypointKind:'library',packageName:'@fhir-dsl/mcp',
        version:'1.2.2',subpath:'packages/mcp',requiredArgs:['mcp_server_entrypoint'],expectedTool:tool,
      }}))
  }
  assert(validFhirDslSetting('FHIR_SERVER_URL','http://127.0.0.1:8080/r4'))
  assert(!validFhirDslSetting('FHIR_SERVER_URL','https://fixture.invalid/r4?unexpected=1'))
  assert(validFhirDslSetting('FHIR_RESOURCE_TYPES','Organization, Location'))
  assert(!validFhirDslSetting('FHIR_RESOURCE_TYPES','Organization, ../'))
  await assert.rejects(installComponent(pin.target,{...options,mcpExpectedTool:'fhir.other'}),/declared FHIR DSL tool/)
})

test('the MCP connection tool accommodates each prepared provider startup budget', async () => {
  const clients = [
    {entryId:'mcp:example/fixture/ordinary',config:{transport:'stdio'},allowed:['ordinary']},
    {entryId:'mcp:example/fixture/slow',config:{transport:'stdio',startupTimeoutMs:120_000},allowed:['slow']},
  ]
  let definition
  const startup = new Map()
  const ctx = {
    tools:{register(tool){definition=tool;return ()=>{}}},
    plugin(plugin){return Object.assign(plugin.apply({}),{dispose:async()=>{}})},
  }
  const runtime = createLazyMcpRuntime(ctx,clients,{connect:async (_ctx,client)=>{
    startup.set(client.entryId,client.config.startupTimeoutMs)
    return {isReady:()=>true,available:()=>client.allowed}
  }})
  try {
    assert.equal(definition.timeoutMs,129_000)
    assert.equal(definition.isConcurrencySafe({action:'status'}),true)
    assert.equal(definition.isConcurrencySafe({action:'connect',entryId:'unknown'}),false)
    for(const {entryId} of clients){
      assert.equal(definition.isConcurrencySafe({action:'connect',entryId}),true)
      assert.equal(definition.isConcurrencySafe({action:'reconnect',entryId}),false)
    }
    for (const client of clients) assert.equal((await runtime.connect(client.entryId)).status,'ready')
    assert.deepEqual([...startup.values()],[30_000,120_000])
  } finally {await runtime.dispose()}
})

test('the three BioThings and gget HTTP consoles select the reviewed metadata Entries', async () => {
  const catalog = await loadCatalog()
  const historical = [
    {query:BIOTHINGS_METADATA, id:'github:longevity-genie/biothings-mcp?cli=sse', command:'sse'},
    {query:GGET_DRUG_METADATA, id:'github:longevity-genie/gget-mcp?cli=server', command:'server'},
    {query:GGET_DRUG_METADATA, id:'github:longevity-genie/gget-mcp?cli=cli-a553cce69f28', command:'sse', git:true},
  ]
  for (const {query,id,command,git} of historical) {
    const cli = catalog.find(row=>row.id===id)
    const target = catalog.find(row=>row.id===query.target)
    const selected = entryIndex.entries.find(row=>row.install?.source===query.target && row.sourceName===query.tool)
    assert(cli && target && selected && selected.trust==='formal')
    const details = {providerKind:git?'github-pypi':'pypi-cli',cliProtocol:'http-mcp',packageName:query.packageName,
      version:query.version,entrypoint:command,...(git?{sourceEvidence:{'pyproject.toml':'5917872bf7a5d1f0be87adf11212b486882785ef80750b1bf97baf850cb161ee'}}:{integrity:query.integrity})}
    const plan = {resolvedSource:cli.install.specifier,details,...(git?{revision:query.revision}:{})}
    const alternate = reviewedCliMcpAlternative(plan,cli,'linux-x64')
    assert(alternate?.distribution(target))
    assert(alternate.tool(selected))
    assert(!alternate.tool({...selected,sourceName:'unreviewed_tool'}))
    const drift = git ? {sourceEvidence:{}} : {integrity:'sha256:'+'0'.repeat(64)}
    assert.equal(reviewedCliMcpAlternative({...plan,details:{...details,...drift}},cli,'linux-x64'),undefined)
  }

  for (const query of [BIOTHINGS_METADATA,GGET_DRUG_METADATA]) {
    const options = {dryRun:true,configureUserPath:false,
      fetch:async url=>{
        assert.equal(String(url),`https://pypi.org/pypi/${query.packageName}/${query.version}/json`)
        return Response.json({info:{version:query.version},urls:[{
          packagetype:'bdist_wheel',filename:`${query.packageName.replaceAll('-','_')}-${query.version}-py3-none-any.whl`,
          url:'https://files.pythonhosted.org/fixture.whl',digests:{sha256:query.integrity.slice(7)},
        }]})
      },
      run:async argv=>{
        const command=argv.at(-1)
        if(command==='--version')return {exitCode:0,stderr:'',stdout:'Python 3.13.7\n'}
        if(command?.includes('sys.executable'))return {exitCode:0,stderr:'',stdout:process.execPath}
        assert.match(command,/sys_tags/)
        return {exitCode:0,stderr:'',stdout:'["py3-none-any"]'}
      }}
    const {plan} = await installComponent(query.target,{...options,mcpExpectedTool:query.tool,catalogMcpTool:query.tool})
    assert.equal(plan.revision,query.revision)
    assert.match(plan.details.providerPath,/-metadata$/)
    assert(plan.details.pythonRequirements.includes('fastmcp==4.1.0'))
    assert.equal(plan.details.catalogMcpTool,query.tool)
    assert(longevityMetadataLaunch('/python',plan))
    assert(installationSupport(plan).supported)
    assert.equal(installationSupport({...plan,details:{...plan.details,expectedTool:'unreviewed_tool'}}).status,'requires-native-adapter')
    await assert.rejects(installComponent(query.target,{...options,mcpExpectedTool:'unreviewed_tool'}),/requires the reviewed wheel/)
  }
})

test('historical Pathway Commons tools bind the fixed stdio route and preserve the shared ToolUniverse locator', async () => {
  const pin=TOOLUNIVERSE_PATHWAY_COMMONS
  const catalog=await loadCatalog()
  const distribution=catalog.find(row=>row.id===pin.target)
  assert(isPathwayCommonsDistribution(distribution))
  const shared='github:mims-harvard/ToolUniverse?mcp=mcp-7d627abe7545'
  const legacy='pypi:tooluniverse@1.5.1?entrypoint=tooluniverse'
  for(const locator of ['mcp:mims-harvard/tooluniverse','github:mims-harvard/tooluniverse','https://github.com/mims-harvard/tooluniverse']) {
    assert.equal(catalogLocatorKey(catalogMatch(catalog,locator)?.id),catalogLocatorKey(shared))
  }
  const options={dryRun:true,configureUserPath:false,
    fetch:async url=>{
      assert.equal(String(url),'https://pypi.org/pypi/tooluniverse/1.5.1/json')
      return Response.json({info:{version:pin.version},urls:[{packagetype:'bdist_wheel',filename:'tooluniverse-1.5.1-py3-none-any.whl',
        url:'https://files.pythonhosted.org/tooluniverse-1.5.1-py3-none-any.whl',digests:{sha256:pin.integrity.slice(7)}}]})
    },
    run:async argv=>{
      const command=argv.at(-1)
      if(command==='--version')return {exitCode:0,stderr:'',stdout:'Python 3.13.7\n'}
      if(command?.includes('sys.executable'))return {exitCode:0,stderr:'',stdout:process.execPath}
      assert.match(command,/sys_tags/)
      return {exitCode:0,stderr:'',stdout:'["py3-none-any"]'}
    }}
  for(const tool of pin.tools) {
    const id='mcp:mims-harvard/tooluniverse/'+tool
    const entry=findEntry(entryIndex,id)
    assert(entry?.trust==='formal')
    const {source,...selection}=entryInstallRequest(entry)
    assert.equal(source,pin.target)
    assert.equal(selection.mcpExpectedTool,tool)
    assert.equal(selection.mcpToolSelection,undefined)
    const {plan}=await installComponent(source,{...options,...selection,catalogMcpTool:tool})
    assert.equal(plan.details.expectedTool,tool)
    assert.equal(plan.details.catalogMcpTool,tool)
    const launch=pathwayCommonsLaunch('/fixture/python',plan)
    assert(launch && matchesPathwayCommonsLaunch(launch.args))
    assert(!matchesPathwayCommonsLaunch([...launch.args.slice(0,5),'print(0)']))
    assert(installationSupport(plan).supported && acceptsPreparationRevision(plan,pathwayCommonsPreparationRevision))
    const card={id,type:'mcp',name:tool,repo:'mims-harvard/tooluniverse',revision:pin.revision,install:{specifier:legacy}}
    const data={entry:{id,source:entry.source,installSource:source,catalogMcpTool:tool},plan}
    assert(matchesMarketPlan(data,card))
    assert(!matchesMarketPlan(data,{...card,name:'PathwayCommons_search'}))
    const changed={...plan,details:{...plan.details,pythonRequirements:[]}}
    assert(!installationSupport(changed).supported && !acceptsPreparationRevision(changed,pathwayCommonsPreparationRevision))
    assert.notEqual(installationOperationId(['metaharness','install',id,'--json']),
      installationOperationId(['metaharness','install',id,'--json'],pathwayCommonsPreparationRevision))
    const runtimeDirectory=join(tmpdir(),'tooluniverse-7d627abe')
    const selectionFile=join(runtimeDirectory,'selected-tools.txt')
    assert(isLegacyPathwayCommonsPlan({...plan,requestedSource:legacy,resolvedSource:legacy,verification:'provider-metadata',
      requiresAllowUnreviewed:true,details:{...plan.details,entrypoint:'tooluniverse',serverName:'tooluniverse-7d627abe',
        selectionAdapter:'tooluniverse-structured-config-v1',launchEntrypoint:'tooluniverse-smcp-stdio',selectedTool:tool,
        args:['--tools-file',selectionFile],runtimeDirectory,selectionFile}}))
  }
  await assert.rejects(installComponent(pin.target,{...options,mcpExpectedTool:'PathwayCommons_search'}),/declared Pathway Commons tool/)
})

test('a segmented Python artifact requires exact byte ranges and verifies the assembled digest', async () => {
  const home=await mkdtemp(join(tmpdir(),'reviewed-python-ranges-'))
  const content=Buffer.from('reviewed artifact fixture bytes')
  const artifact={filename:'fixture.whl',url:'https://files.pythonhosted.org/fixture.whl',
    bytes:content.length,integrity:'sha256:'+createHash('sha256').update(content).digest('hex'),downloadParts:3}
  const requests=[]
  const ranged=(invalid=false)=>async (url,options)=>{
    assert.equal(url,artifact.url)
    const match=/^bytes=(\d+)-(\d+)$/.exec(options.headers.Range)
    assert(match)
    const start=Number(match[1]),end=Number(match[2])
    requests.push(start)
    return new Response(content.subarray(start,end+1),{status:206,headers:{
      'content-range':'bytes '+(invalid?start+1:start)+'-'+end+'/'+content.length,
    }})
  }
  try {
    const output=await downloadReviewedPythonArtifact(artifact,home,ranged())
    assert.deepEqual(await readFile(output),content)
    assert.deepEqual(requests.sort((a,b)=>a-b),[0,Math.floor(content.length/3),Math.floor(2*content.length/3)])
    const fallback=await downloadReviewedPythonArtifact({...artifact,filename:'full.whl'},home,async()=>new Response(content))
    assert.deepEqual(await readFile(fallback),content)
    await assert.rejects(downloadReviewedPythonArtifact({...artifact,filename:'range.whl'},home,ranged(true)),/unexpected byte range/)
    await assert.rejects(downloadReviewedPythonArtifact({...artifact,filename:'digest.whl',integrity:'sha256:'+'0'.repeat(64)},
      home,ranged()),/SHA-256 mismatch/)
    await assert.rejects(stat(join(home,'digest.whl')),{code:'ENOENT'})
    await assert.rejects(downloadReviewedPythonArtifact({...artifact,filename:'fallback.whl',integrity:'sha256:'+'0'.repeat(64)},
      home,async()=>new Response(content)),/SHA-256 mismatch/)
    await assert.rejects(stat(join(home,'fallback.whl')),{code:'ENOENT'})
  }finally{
    await rm(home,{recursive:true,force:true})
  }
})

test('the local ToolUniverse data services bind distinct registrations to an exact wheel and declared settings', async () => {
  const catalog=await loadCatalog()
  const legacy='pypi:tooluniverse@1.5.1?entrypoint=tooluniverse'
  for(const {route,tool} of TOOLUNIVERSE_DATA_ROUTES.flatMap(route=>route.tools.map(tool=>({route,tool})))) {
    const id='mcp:mims-harvard/tooluniverse/'+tool
    const distribution=catalog.find(row=>row.id===route.target)
    assert.equal(reviewedToolUniverseDataDistribution(distribution),route)
    const filename='mims-harvard__tooluniverse__mcp-'+route.id+'.yml'
    const document=parse(await readFile(new URL('../../domain_resources/install/specs/'+filename,import.meta.url),'utf8'))
    assert.throws(()=>parseCatalogEntry({...document,install:{...document.install,server_name:'different'}},filename),/serverName must match/)
    const entry=findEntry(entryIndex,id)
    assert(entry?.trust==='formal')
    assert.equal(entry.install.installability, route.requiredEnvRefs.length ? 'configure' : 'ready')
    const {source,...request}=entryInstallRequest(entry)
    assert.equal(source,route.target)
    assert.equal(request.mcpExpectedTool,tool)
    assert.equal(request.mcpToolSelection,undefined)
    const options={dryRun:true,configureUserPath:false,verificationMode:'installation',
      fetch:async url=>{
        assert.equal(String(url),'https://pypi.org/pypi/tooluniverse/1.5.1/json')
        return Response.json({info:{version:route.version},urls:[{packagetype:'bdist_wheel',filename:'tooluniverse-1.5.1-py3-none-any.whl',
          url:'https://files.pythonhosted.org/tooluniverse-1.5.1-py3-none-any.whl',digests:{sha256:route.integrity.slice(7)}}]})
      },
      run:async argv=>{
        if(argv.at(-1)==='--version')return {exitCode:0,stderr:'',stdout:'Python 3.13.7\n'}
        if(argv.at(-1)?.includes('sys.executable'))return {exitCode:0,stderr:'',stdout:process.execPath}
        assert.match(argv.at(-1),/sys_tags/)
        return {exitCode:0,stderr:'',stdout:process.platform==='win32'
          ? '["cp313-cp313-win_amd64","py3-none-any"]'
          : '["cp313-cp313-linux_x86_64","cp313-cp313-manylinux_2_28_x86_64","cp313-cp313-manylinux_2_27_x86_64","py3-none-any"]'}
      }}
    const requestOptions={...options,...request,catalogMcpTool:tool}
    const supportedX64=(process.platform==='linux'||process.platform==='win32')&&process.arch==='x64'
    if(isToolUniverseRService(route.id)) {
      try { assertToolUniverseRPlatform() }
      catch {
        await assert.rejects(installComponent(source,requestOptions),/requires Linux x86-64 with glibc 2\.39 or later and dpkg-deb/)
        continue
      }
    }
    if(route.id==='macs3') {
      await assert.rejects(installComponent(source,{...requestOptions,run:async argv=>argv.at(-1)?.includes('sys_tags')
        ? {exitCode:0,stderr:'',stdout:'["cp311-cp311-linux_x86_64","py3-none-any"]'} : options.run(argv)}),
      /requires? Linux x86-64 with CPython 3.13/)
      if(process.platform!=='linux' || process.arch!=='x64') {
        await assert.rejects(installComponent(source,requestOptions),/requires? Linux x86-64 with CPython 3.13/)
        continue
      }
    }
    if(route.id==='milo') {
      await assert.rejects(installComponent(source,{...requestOptions,run:async argv=>argv.at(-1)?.includes('sys_tags')
        ? {exitCode:0,stderr:'',stdout:'["cp311-cp311-linux_x86_64","cp311-cp311-win_amd64","py3-none-any"]'} : options.run(argv)}),
      /requires? Linux x86-64 or Windows x64 with CPython 3\.13/)
      if(!supportedX64) {
        await assert.rejects(installComponent(source,requestOptions),/requires? Linux x86-64 or Windows x64 with CPython 3\.13/)
        continue
      }
    }
    if(route.id==='boltz' && !supportedX64) {
      await assert.rejects(installComponent(source,requestOptions),/Boltz2 CPU engine requires Linux x86-64 or Windows x64/)
      continue
    }
    if(route.id==='chrombpnet' || toolUniverseCpuWheels(route.id).length>0) {
      const wrongRuntime=route.id==='chrombpnet'
        ? /requires Linux x86-64 \(glibc 2\.27\+\) or Windows x64 with CPython 3\.13/
        : /requires Linux x86-64 \(glibc 2\.28\+\) or Windows x64 with CPython 3\.13/
      await assert.rejects(installComponent(source,{...requestOptions,run:async argv=>argv.at(-1)?.includes('sys_tags')
        ? {exitCode:0,stderr:'',stdout:'["cp313-cp313-manylinux_2_17_x86_64","py3-none-any"]'} : options.run(argv)}),wrongRuntime)
      if(!supportedX64) {
        await assert.rejects(installComponent(source,requestOptions),wrongRuntime)
        continue
      }
    }
    const {plan}=await installComponent(source,requestOptions)
    assert.equal(plan.details.expectedTool,tool)
    assert.equal(plan.details.serverName,route.serverName)
    assert.equal(plan.resolvedSource,route.resolvedSource)
    if(route.id==='chrombpnet') {
      assert(validToolUniverseChrombpnetModelPath(join(tmpdir(),'model.keras')))
      assert(!validToolUniverseChrombpnetModelPath(join(tmpdir(),'model.KERAS')))
      assert(!validToolUniverseChrombpnetModelPath('relative/model.keras'))
    }
    if(isToolUniverseRService(route.id)) {
      assert(plan.actions.some(action=>action.includes('pinned R 4.3.3 runtime and Bioconductor packages')))
    }
    assert.equal(reviewedToolUniverseDataPlan(plan)?.id,route.id)
    const launch=toolUniverseDataLaunch('/fixture/python',plan)
    assert(launch && matchesToolUniverseDataLaunch(launch.args,{id:route.id}))
    assert(!matchesToolUniverseDataLaunch(launch.args,{id:'different'}))
    const rendered=mcpManagedBlock(plan,launch)
    if(['milo','enformer','borzoi'].includes(route.id)) assert.equal(rendered.config.toolCallTimeoutMs,300_000)
    if(route.id==='boltz') {
      assert.equal(rendered.config.toolCallTimeoutMs,1_220_000)
      assert(plan.actions.some(action=>action.includes('CPython 3.12')))
    }
    if(route.id==='expert') {
      assert.equal(rendered.config.toolCallTimeoutMs,3_660_000)
      assert.deepEqual(route.requiredEnvRefs,['TOOLUNIVERSE_EXPERT_PORT'])
      assert.match(installationSupport(plan).reason,/local TCP port/)
    }
    for(const name of route.requiredEnvRefs)assert.equal(rendered.config.env[name].value,'process.env.'+name)
    for(const name of route.optionalEnvRefs)assert.equal(rendered.config.env[name].value,'process.env.'+name+' ?? ""')
    const support=installationSupport(plan)
    if (route.requiredEnvRefs.length) {
      assert.equal(support.status,'requires-configuration')
      assert(support.configurable && installationSupport(plan,{allowCredentialReferences:true}).supported)
      assert.deepEqual(support.required,route.requiredEnvRefs)
    } else {
      assert(support.supported)
      assert.equal(support.configurable,undefined)
    }
    assert.deepEqual(plan.details.envRefs??[],route.envRefs)
    assert(acceptsPreparationRevision(plan,toolUniverseDataPreparationRevision))
    const card={id,type:'mcp',name:tool,repo:'mims-harvard/tooluniverse',revision:route.revision,install:{specifier:legacy}}
    const data={entry:{id,source:entry.source,installSource:source,catalogMcpTool:tool},plan}
    assert(matchesMarketPlan(data,card))
    const wrong={...plan,details:{...plan.details,requiredEnvRefs:['UNDECLARED_TOOLUNIVERSE_INPUT']}}
    assert(!installationSupport(wrong).supported && !acceptsPreparationRevision(wrong,toolUniverseDataPreparationRevision))
    assert(!matchesMarketPlan({...data,plan:wrong},card))
    const sibling=route.tools.find(name=>name!==tool)
    if(sibling!==undefined)assert(!matchesMarketPlan(data,{...card,name:sibling}))
    const runtimeDirectory=join(tmpdir(),'tooluniverse-7d627abe')
    const selectionFile=join(runtimeDirectory,'selected-tools.txt')
    assert(isLegacyToolUniverseDataPlan({...plan,requestedSource:legacy,resolvedSource:legacy,verification:'provider-metadata',
      requiresAllowUnreviewed:true,details:{...plan.details,entrypoint:'tooluniverse',serverName:'tooluniverse-7d627abe',
        selectionAdapter:'tooluniverse-structured-config-v1',launchEntrypoint:'tooluniverse-smcp-stdio',selectedTool:tool,
        args:['--tools-file',selectionFile],runtimeDirectory,selectionFile}}))
    const argv=['metaharness','install',id,'--json']
    assert.notEqual(installationOperationId(argv),installationOperationId(argv,toolUniverseDataPreparationRevision))
  }
})

test('a Bundle can verify the managed ToolUniverse R tree without importing Creator state', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'tooluniverse-r-bundle-'))
  try {
    const root = join(home, 'tooluniverse-r')
    const launcher = join(root, 'rscript')
    await mkdir(root)
    await writeFile(launcher, 'fixture launcher\n')
    const integrity = await providerTreeIntegrity(root)
    const module = Buffer.from('export default ' + verifyMcpSourceTree.toString()).toString('base64')
    const { default: verifyEmbedded } = await import('data:text/javascript;base64,' + module)
    const tree = { root, integrity, kind: 'tooluniverse-r' }
    await verifyEmbedded(tree)
    await writeFile(launcher, 'changed launcher\n')
    await assert.rejects(verifyEmbedded(tree), /Pinned MCP source tree changed/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('the fixed ToolUniverse OxO tools use a separate configuration and the same pinned wheel', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tooluniverse-oxo-'))
  const { version, integrity, packageName, serverName, configName, configSha256, names } = TOOLUNIVERSE_OXO
  const source = `pypi:${packageName}@${version}?entrypoint=tooluniverse`
  const options = {
    type: 'mcp', dryRun: true, dshHome: home, configureUserPath: false,
    fetch: async url => {
      assert.equal(String(url), `https://pypi.org/pypi/${packageName}/${version}/json`)
      return Response.json({info: {version}, urls: [{
        packagetype: 'bdist_wheel', filename: `${packageName}-${version}-py3-none-any.whl`,
        url: 'https://files.pythonhosted.org/fixture.whl', digests: {sha256: integrity.slice(7)},
      }]})
    },
    run: async argv => {
      const command = argv.at(-1)
      if (command === '--version') return {exitCode: 0, stderr: '', stdout: 'Python 3.13.7\n'}
      if (command?.includes('sys.executable')) return {exitCode: 0, stderr: '', stdout: process.execPath}
      assert.match(command, /sys_tags/)
      return {exitCode: 0, stderr: '', stdout: '["py3-none-any"]'}
    },
  }
  const selectedPlan = async name => (await installComponent(source, {...options,
    mcpToolSelection: {adapter: 'tooluniverse-structured-config-v1', name}, catalogMcpTool: name, entryTrust: 'formal',
  })).plan
  try {
    const ordinary = await selectedPlan('PubMed_search_articles')
    const [first, second] = await Promise.all(names.map(selectedPlan))
    const configuration = join(first.details.runtimeDirectory, configName)
    assert.equal(first.details.serverName, serverName)
    assert.equal(first.details.providerPath, ordinary.details.providerPath)
    assert.notEqual(first.details.selectionFile, ordinary.details.selectionFile)
    assert.deepEqual(ordinary.details.args, ['--tools-file', ordinary.details.selectionFile])
    for (const plan of [first, second]) {
      const argv = ['metaharness', 'install', 'mcp:mims-harvard/tooluniverse/'+plan.details.selectedTool.toLowerCase(), '--json']
      assert.notEqual(installationOperationId(argv, toolUniverseOxoRevision), installationOperationId(argv))
      assert(acceptsPreparationRevision(plan, toolUniverseOxoRevision))
      assert.equal(plan.revision, TOOLUNIVERSE_OXO.revision)
      assert.equal(reviewedToolUniverseOxoConfig(plan), configuration)
      const installed = {...plan, details: {...plan.details, entrypoint: TOOLUNIVERSE_OXO.launchEntrypoint}}
      assert.equal(reviewedToolUniverseOxoConfig(installed), configuration)
      assert(installationSupport(plan).supported)
      await prepareMcpToolSelection(plan, {dshHome: home})
    }
    assert.equal(createHash('sha256').update(await readFile(configuration)).digest('hex'), configSha256)
    assert.deepEqual((await readFile(first.details.selectionFile, 'utf8')).trim().split('\n').sort(), [...names].sort())
    await writeFile(configuration, '{}')
    await assert.rejects(prepareMcpToolSelection(first, {dshHome: home}), /registration differs/)
    assert.equal(installationSupport({...first, details: {...first.details, integrity: 'sha256:'+'0'.repeat(64)}}).status,
      'requires-native-adapter')
  } finally { await rm(home, {recursive: true, force: true}) }
})

test('EveryCure requires the graph configuration and uses a separate pinned provider', async () => {
  const target = (await loadCatalog()).find(row => row.id === EVERYCURE_MCP.target)
  assert(target && isEveryCureMcpDistribution(target))
  const options = { dryRun: true, mcpExpectedTool: 'everycure_kg_get_schema',
    fetch: async () => assert.fail('Fixed graph plan must not resolve another source'),
    run: async () => assert.fail('Fixed graph plan must not execute upstream code') }
  const plan = (await installComponent(EVERYCURE_MCP.target, options)).plan
  assert.equal(plan.revision, MEDICAL_MCPS_NATIVE_SOURCE.revision)
  assert.equal(plan.details.sourceBuildPolicy, EVERYCURE_MCP.policy)
  assert.deepEqual(plan.details.envRefs, EVERYCURE_MCP.environment)
  assert.deepEqual(plan.details.requiredEnvRefs, EVERYCURE_MCP.environment)
  assert.equal(plan.details.transport, 'stdio')
  assert.equal(installationSupport(plan).status, 'requires-configuration')
  assert(installationSupport(plan, {allowCredentialReferences: true}).supported)
  const oldSource = githubSourcePackagePlan('mcp', 'test', MEDICAL_MCPS_NATIVE_SOURCE, 'python', tmpdir(), undefined)
  assert.notEqual(plan.details.providerPath, oldSource.details.providerPath)
  assert.notEqual(plan.details.serverName, oldSource.details.serverName)
  const previous = { ...oldSource, details: { ...oldSource.details, expectedTool: plan.details.expectedTool, serverName: 'medical-mcps-4b8f20e2' } }
  assert(isLegacyEveryCurePlan(previous))
  assert(!isLegacyEveryCurePlan({ ...previous, details: { ...previous.details, expectedTool: 'everycure_kg_get_supported_metapaths' } }))
  assert(acceptsPreparationRevision(plan, everyCureNeo4jRevision))
  assert(!acceptsPreparationRevision({ ...plan, details: { ...plan.details, requiredEnvRefs: [] } }, everyCureNeo4jRevision))

  const repository = 'pascalwhoop/medical-mcps'
  const {repository: source, revision, packageName: distribution} = MEDICAL_MCPS_NATIVE_SOURCE
  const tools = [...everyCureMcpTools, 'gwas_get_study']
  const inventory = {artifact: 'dsh-med-component-inventory', schema_version: 8, repositories: [{repository, source, revision,
    components: {skill: [], cli: [], 'dsh-plugin': [], mcp: [{type: 'mcp', distribution, component_id: 'mcp:python:medical-mcps',
      evidence: ['pyproject.toml'], tool_inventory: {observed_tool_count: tools.length, tool_names: tools}}]},
  }]}
  const catalog = JSON.parse(await readFile(new URL('../../dist/indexes/catalog-index.json', import.meta.url), 'utf8'))
  const documents = catalog.entries.filter(row => row.file.startsWith('pascalwhoop__medical-mcps__mcp-'))
  const digest = 'sha256:' + 'a'.repeat(64)
  const rebuilt = buildEntryIndex(inventory, {source: 'data/plugins', schema_version: 1, source_digest: digest, entries: documents},
    {artifact: 'dsh-med-candidate-index', repositories: []}, digest)
  assert(!rebuilt.unmappedInstallTargets.includes(EVERYCURE_MCP.target))
  assert.deepEqual(rebuilt.entries.filter(entry => entry.install?.source === EVERYCURE_MCP.target).map(entry => entry.sourceName).sort(), [...everyCureMcpTools].sort())
  assert.equal(rebuilt.entries.find(entry => entry.sourceName === 'gwas_get_study').install.source,
    'github:pascalwhoop/medical-mcps?mcp=mcp-4b8f20e2267c')
})

test('the fixed Autosearch MCP selects SDK 1 and retains a checked predecessor route', async () => {
  const source = AUTOSEARCH_MCP_SDK1
  const target = (await loadCatalog()).find(row => row.id === 'github:0xmariowu/Autosearch?mcp=mcp-8db0105695d4')
  assert.ok(target)
  const pin = { repository: target.source.repository, revision: source.revision, packageName: source.packageName,
    version: source.version, bin: source.entrypoint, sourceManifest: 'pyproject.toml',
    sourceEvidence: { 'pyproject.toml': source.manifestSha256 }, pythonRequirements: ['mcp'],
  }
  const home = join(tmpdir(), 'sage-autosearch-fixture')
  const plan = githubSourcePackagePlan('mcp', target.id, pin, 'python', home, target)
  assert.deepEqual(plan.details.pythonRequirements, ['mcp', source.requirement])
  assert.notEqual(plan.details.providerPath, plan.details.previousProviderPath)
  assert(acceptsPreparationRevision(plan, source.policy))
  assert(!acceptsPreparationRevision({ ...plan, details: { ...plan.details, pythonRequirements: ['mcp'] } }, source.policy))
  const generalCommand = githubSourcePackagePlan('cli', 'test', { ...pin, bin: 'autosearch' }, 'python', home, undefined)
  assert.equal(generalCommand.details.sourceBuildPolicy, undefined)
})

test('PyOMOP pins the version declared for its reviewed archive before workbench preparation', async () => {
  const catalog = (await loadCatalog()).find(row => row.id === 'github:dermatologist/pyomop?mcp=mcp-9b32515a6b8f')
  assert.ok(catalog)
  const manifest = 'pyproject.toml'
  const pin = { repository: 'dermatologist/pyomop', revision: catalog.source.revision, kind: 'python',
    packageName: 'pyomop', version: '0.0.0-src', bin: 'pyomop-mcp-server', sourceManifest: manifest,
    sourceEvidence: { [manifest]: '1f0e1a65e93ec6ea6b049d2ba5512434082cdb724d5224ca83c4f75428f86137' },
  }
  const home = join(tmpdir(), 'sage-pyomop-fixture')
  const plan = githubSourcePackagePlan('mcp', catalog.id, pin, 'python', home, catalog)
  const unverifiedManifest = githubSourcePackagePlan('mcp', catalog.id, { ...pin, sourceEvidence: {} }, 'python', home, catalog)
  assert.equal(plan.details.version, '0.1.0')
  assert.equal(unverifiedManifest.details.version, '0.0.0-src')
  assert.equal(plan.details.providerPath, unverifiedManifest.details.providerPath)
})

test('catalog revalidation retains selected distributions when startup evidence is missing', async () => {
  const bindings = reviewedInstallRoutes().filter(binding => binding.catalogSource !== undefined)
  const catalog = new Map((await loadCatalog()).map(target => [catalogLocatorKey(target.id), target]))
  const index = new Map(entryIndex.entries.map(entry => [entry.id, entry]))
  const policy = await loadEntryQaPolicy(fileURLToPath(new URL('../..', import.meta.url)))
  assert.ok(bindings.some(binding => binding.entryIds.includes('cli:the-momentum/apple-health-mcp-server/start-9eb5603c')))
  assert.ok(bindings.some(binding => binding.entryIds.includes('cli:tiangzlab/omicsclaw/oc-chat-19774e8d')))
  for (const route of bindings) {
    const target = catalog.get(catalogLocatorKey(route.catalogSource))
    assert.ok(target)
    assert.equal(target.source.revision, route.revision)
    assert.equal(catalogLocatorKey(target.source.repository), catalogLocatorKey(route.repository))
    const bin = locator => new URLSearchParams(locator.split('#', 1)[0].split('?', 2)[1]).get('bin')
    assert.equal(bin(target.install.specifier), bin(route.source))
    for (const id of route.entryIds) {
      const previous = index.get(id)
      assert.equal(previous.trust, 'formal')
      delete policy.records[entryQaIdentity(previous)]
    }
  }
  const demoted = applyEntryQaPolicy(entryIndex, policy)
  assert.deepEqual(demoted.cliMigrations, entryIndex.cliMigrations)
  assert.throws(() => findEntry(demoted, 'cli:tiangzlab/omicsclaw/oc-chat-4573c66f'), /Select explicitly: cli:tiangzlab\/omicsclaw\/oc-chat-19774e8d/)
  const next = new Map(demoted.entries.map(entry => [entry.id, entry]))
  for (const route of bindings) for (const id of route.entryIds) {
    const entry = next.get(id)
    assert.equal(entry.trust, 'candidate')
    assert.equal(entry.install.source, index.get(id).install.source)
    assert.equal(entry.install.requiresAllowUnreviewed, true)
    assert.deepEqual(applyReviewedInstallRoute(entry), entry)
    assert.throws(() => applyReviewedInstallRoute({ ...entry, evidence: [] }), /conflicts with current source facts/)
    const unknownTarget = entry.install.source.split('?')[0] + '?cli=unreviewed-target'
    assert.throws(() => applyReviewedInstallRoute({ ...entry, install: { ...entry.install, source: unknownTarget } }), /conflicts with current source facts/)
    const legacy = applyReviewedInstallRoute({ ...entry, install: { ...entry.install, source: route.registrySource } })
    assert.equal(legacy.install.source, route.source)
  }
  assert.deepEqual(applyEntryQaPolicy(demoted, policy), demoted)
  const stale = { ...entryIndex, counts: { ...entryIndex.counts, mcp: { ...entryIndex.counts.mcp, formalProviders: 0 } } }
  const rebuilt = replaceEntryIndexEntries(stale, entryIndex.entries, {
    sourceDigest: entryIndex.provenance.catalogSourceDigest,
    installTargets: entryIndex.counts.installTargets,
    installTargetsByType: entryIndex.counts.installTargetsByType,
  })
  assert.equal(rebuilt.counts.mcp.formalProviders, entryIndex.counts.mcp.formalProviders)
})

test('BioMCP WHO commands bind their fixed source overlay and retain the prior provider identity', async () => {
  const command = 'who-vaccines-regression-control'
  const targets = await loadCatalog()
  const catalog = targets.find(target => target.type === 'cli' && target.source.revision === BIOMCP_WHO.revision && target.name === command)
  assert.ok(catalog)
  const pin = { repository: 'genomoncology/biomcp', revision: BIOMCP_WHO.revision, bin: command,
    packageName: BIOMCP_WHO.packageName, version: BIOMCP_WHO.version, directory: BIOMCP_WHO.directory,
    sourceManifest: BIOMCP_WHO.manifest, sourceEvidence: { [BIOMCP_WHO.manifest]: BIOMCP_WHO.manifestSha256 } }
  const home = join(tmpdir(), 'sage-who-plan')
  const plan = githubSourcePackagePlan('cli', catalog.id, pin, 'python', home, catalog)
  assert.equal(isReviewedBiomcpWhoRuntime(plan), true)
  assert.equal(acceptsPreparationRevision(plan, BIOMCP_WHO.policy), true)
  assert.equal(plan.destination, plan.details.providerPath)
  assert.match(plan.details.previousProviderPath, /github-pypi-who-vaccines-and-apis-spike-[0-9a-f]{16}$/)
  assert.notEqual(plan.details.providerPath, plan.details.previousProviderPath)
  const other = githubSourcePackagePlan('cli', catalog.id, { ...pin, bin: 'unreviewed-command' }, 'python', home, catalog)
  assert.equal(isReviewedBiomcpWhoRuntime(other), false)
  assert.equal(acceptsPreparationRevision(other, BIOMCP_WHO.policy), false)
})

test('OathMCP compact Entries and direct installs have independent launch plans', async () => {
  const { target, packageName, version, bin, binEntrypoint, integrity, modeEnv, compactServerName } = OATH_MCP
  const tools = ['calculate', 'calculate_panel', 'describe_calculator', 'find_calculator']
  const metadata = async argv => {
    assert.ok(argv.includes('view') && argv.includes(`${packageName}@${version}`))
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({ version, bin: { [bin]: binEntrypoint }, 'dist.integrity': integrity }) }
  }
  const settings = { type: 'mcp', dryRun: true, run: metadata }
  const previous = process.env[modeEnv]
  try {
    process.env[modeEnv] = 'full'
    const direct = (await installComponent(target, settings)).plan
    assert.equal(direct.details.serverName, 'oath-adf2d0e7')
    assert.equal(mcpProviderEnvironment(direct)[modeEnv], 'full')
    for (const tool of tools) {
      const entry = entryIndex.entries.find(row => row.id === `mcp:oath-md/oathmcp/${tool}`)
      assert.equal(entry.install.installability, 'ready')
      assert.equal(entry.install.serverName, compactServerName)
      const request = entryInstallRequest(entry)
      const outcome = await installComponent(request.source, { ...settings, ...request, verificationMode: 'installation' })
      const { plan } = outcome
      assert.equal(outcome.status, 'planned')
      assert.equal(plan.details.serverName, compactServerName)
      assert.notEqual(plan.details.providerPath, direct.details.providerPath)
      assert.equal(plan.details.expectedTool, tool)
      assert.deepEqual(plan.details.requiredEnvRefs, [])
      assert.deepEqual(plan.details.envRefs, [])
      assert.equal(installationSupport(plan).supported, true)
      assert.equal(mcpProviderEnvironment(plan)[modeEnv], 'compact')
      assert.deepEqual(mcpManagedBlock(plan, { command: process.execPath, args: [], tools: [] }).config.env, { [modeEnv]: 'compact' })
      assert.equal(acceptsPreparationRevision(plan, 'oath-mcp-reviewed-compact'), true)
      const argv = ['metaharness', 'install', entry.id, '--json']
      assert.notEqual(installationOperationId(argv, 'oath-mcp-reviewed-compact'), installationOperationId(argv))
      assert.equal(acceptsPreparationRevision({ ...plan, details: { ...plan.details, lockFileSha256: '' } }, 'oath-mcp-reviewed-compact'), false)
    }
    await assert.rejects(installComponent(target, { ...settings, mcpExpectedTool: 'calculate',
      mcpEnvironmentBinding: { type: 'mcp', source: target, envRefs: [modeEnv] },
    }), /uses compact mode/)
    const directTool = (await installComponent(target, { ...settings, mcpExpectedTool: 'calculate_bmi' })).plan
    assert.equal(directTool.details.serverName, direct.details.serverName)
  } finally {
    if (previous === undefined) delete process.env[modeEnv]
    else process.env[modeEnv] = previous
  }
})

test('the BioMCP database Entry needs only a local SQLite path', async () => {
  const id = 'mcp:yeyuan98/biomcp-ts/db_query'
  const { packageName, version, bin, integrity, reviewedLockSha256 } = BIOMCP_ANALYSIS_RUNTIME
  const { target, pathEnv, serverName } = BIOMCP_SQLITE
  const metadata = async argv => {
    assert.ok(argv.includes('view') && argv.includes(`${packageName}@${version}`))
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({ version, bin: { [bin]: 'dist/cli.js' }, 'dist.integrity': integrity }) }
  }
  const originalEnvironment = new Map(['DB_TYPE', pathEnv].map(name => [name, process.env[name]]))
  const settings = { type: 'mcp', dryRun: true, run: metadata }
  try {
    delete process.env[pathEnv]
    process.env.DB_TYPE = 'mysql'
    const entry = entryIndex.entries.find(row => row.id === id)
    assert.equal(entry.install.installability, 'configure')
    assert.equal(entry.install.serverName, serverName)
    const request = entryInstallRequest(entry)
    const missing = await installComponent(request.source, { ...settings, ...request, dryRun: false })
    assert.equal(missing.status, 'configure')
    assert.deepEqual(missing.envRefs, [pathEnv])
    const plan = (await installComponent(request.source, { ...settings, ...request, verificationMode: 'installation' })).plan
    assert.equal(plan.details.expectedTool, 'db_query')
    assert.deepEqual(plan.details.envRefs, [pathEnv])
    assert.deepEqual(plan.details.requiredEnvRefs, [pathEnv])
    assert.ok(plan.details.runtimeDirectory.endsWith(serverName))
    assert.equal(plan.details.npmRuntimeRequirements, undefined)
    assert.notEqual(plan.details.lockFileSha256, reviewedLockSha256)
    assert.deepEqual(installationSupport(plan).required, [pathEnv])
    assert.equal(installationSupport(plan, { allowCredentialReferences: true }).supported, true)
    const revision = 'biomcp-reviewed-sqlite'
    const argv = ['metaharness', 'install', id, '--json']
    assert.equal(acceptsPreparationRevision(plan, revision), true)
    assert.notEqual(installationOperationId(argv, revision), installationOperationId(argv))
    assert.equal(acceptsPreparationRevision({ ...plan, details: { ...plan.details, lockFileSha256: reviewedLockSha256 } }, revision), false)
    assert.equal(mcpProviderEnvironment(plan).DB_TYPE, 'sqlite')
    const { config } = mcpManagedBlock(plan, { command: process.execPath, args: [], tools: [] })
    assert.equal(config.env.DB_TYPE, 'sqlite')
    assert.equal(config.env[pathEnv].value, `process.env.${pathEnv}`)
    const direct = (await installComponent(target, settings)).plan
    assert.equal(direct.details.lockFileSha256, reviewedLockSha256)
    assert.notEqual(direct.details.providerPath, plan.details.providerPath)
  } finally {
    for (const [name, value] of originalEnvironment) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('BioMCP analysis Entries select independent runtimes and preserve existing optional settings', async () => {
  const { packageName, version, bin, integrity, reviewedLockSha256 } = BIOMCP_ANALYSIS_RUNTIME
  const metadata = async argv => {
    assert.ok(argv.includes('view') && argv.includes(`${packageName}@${version}`))
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({ version, bin: { [bin]: 'dist/cli.js' }, 'dist.integrity': integrity }) }
  }
  const env = { ANALYSIS_BIOWASM: '1', ANALYSIS_R: '1', DB_TYPE: 'mysql', DB_SQLITE_PATH: '/unused.sqlite' }
  const original = new Map([...Object.keys(env), BIOMCP_R_MIRROR.environment].map(name => [name, process.env[name]]))
  Object.assign(process.env, env)
  delete process.env[BIOMCP_R_MIRROR.environment]
  try {
    for (const [tool, serverName, bioFlag, rFlag, refs] of [
      ['analysis_bed_op', 'biomcp-biowasm', '1', '0', ['ANALYSIS_BIOWASM_DATA_DIR', 'ANALYSIS_BIOWASM_MIRROR_URL', 'BIOMCP_CACHE_DIR']],
      ['analysis_r_session_info', 'biomcp-r', '0', '1', ['ANALYSIS_R_MIRROR_URL', 'BIOMCP_CACHE_DIR']],
    ]) {
      const entry = findEntry(entryIndex, `mcp:yeyuan98/biomcp-ts/${tool}`)
      const request = entryInstallRequest(entry)
      const flags = { dryRun: true, run: metadata }
      const outcome = await installComponent(request.source, { ...request, ...flags })
      assert.equal(outcome.status, 'planned')
      const { plan } = outcome
      assert.equal(entry.install.serverName, serverName)
      assert.equal(plan.details.expectedTool, tool)
      assert.equal(plan.details.serverName, serverName)
      assert.equal(plan.details.lockFileSha256 === reviewedLockSha256, rFlag === '1')
      assert.deepEqual(plan.details.envRefs, refs)
      assert.deepEqual(plan.details.requiredEnvRefs, [])
      assert.deepEqual(plan.details.npmRuntimeRequirements, rFlag === '1' ? ['webr@0.6.0'] : undefined)
      assert.equal(installationSupport(plan).supported, true)
      assert.equal(acceptsPreparationRevision(plan, biomcpAnalysisRevision), true)
      assert.notEqual(installationOperationId(['install', entry.id], biomcpAnalysisRevision), installationOperationId(['install', entry.id]))
      const legacy = { ...plan, details: { ...plan.details, serverName: 'biomcp-analysis-1-5-0',
        lockFileSha256: reviewedLockSha256, requiredEnvRefs: undefined, envRefs: biomcpLegacyAnalysisEnvRefs } }
      assert.equal(isLegacyBiomcpAnalysisPlan(legacy), true)
      assert.equal(acceptsPreparationRevision(legacy, biomcpAnalysisRevision), false)
      assert.equal(configurationIdentity(tmpdir(), entry.id, plan).recordKey, configurationIdentity(tmpdir(), entry.id, legacy).recordKey)
      const runtime = mcpProviderEnvironment(plan)
      const { config } = mcpManagedBlock(plan, { command: process.execPath, args: [], tools: [] })
      for (const [name, value] of Object.entries({ ANALYSIS_BIOWASM: bioFlag, ANALYSIS_R: rFlag, DB_TYPE: '' })) {
        assert.equal(runtime[name], value)
        assert.equal(config.env[name], value)
      }
      assert.equal(runtime.DB_SQLITE_PATH, undefined)
      if (rFlag === '1') {
        const mirror = join(plan.details.providerPath, BIOMCP_R_MIRROR.filename)
        assert.equal(runtime[BIOMCP_R_MIRROR.environment], mirror)
        assert.equal(config.env[BIOMCP_R_MIRROR.environment].value, `process.env.${BIOMCP_R_MIRROR.environment} || ${JSON.stringify(mirror)}`)
      }
      await assert.rejects(installComponent(request.source, { ...request, ...flags,
        mcpEnvironmentBinding: { type: 'mcp', source: request.source, envRefs: ['ANALYSIS_R'] } }), /fixed biomcp-.* runtime settings/)
    }
  } finally {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('prepares an exact reviewed PubMed CLI before requiring the contact email at launch', () => {
  const revision = '117149e10614e89afc2c8725028702617320df48'
  const repository = 'andybrandt/mcp-simple-pubmed'
  const details = {
    providerKind: 'github-pypi', repository: `https://github.com/${repository}`,
    bin: 'mcp-simple-pubmed', entrypoint: 'mcp-simple-pubmed', packageName: 'mcp-simple-pubmed', version: '0.1.16',
    sourceManifest: 'pyproject.toml', sourceEvidence: { 'pyproject.toml': 'ec6d613ba64f8667fd9345fe8cfa33da1853c8d7db428c915c6aeb9013e86610' },
    requiredEnvRefs: ['PUBMED_EMAIL'],
  }
  const plan = {
    type: 'cli', installability: 'configure', verification: 'catalog-reviewed', requiresAllowUnreviewed: false,
    resolvedSource: `github:${repository}?bin=mcp-simple-pubmed#${revision}`, revision, details,
  }
  const preparationRevision = 'pubmed-cli-contact-at-launch'
  assert.equal(cliCanPrepareBeforeRuntimeConfiguration(plan), true)
  assert.equal(acceptsPreparationRevision({ ...plan, installability: undefined }, preparationRevision), true)
  for (const invalid of [
    { ...plan, requiresAllowUnreviewed: true },
    { ...plan, resolvedSource: `github:other/project?bin=mcp-simple-pubmed#${revision}` },
    { ...plan, details: { ...details, sourceEvidence: {} } },
    { ...plan, details: { ...details, requiredEnvRefs: ['PUBMED_EMAIL', 'PUBMED_API_KEY'] } },
  ]) {
    assert.equal(cliCanPrepareBeforeRuntimeConfiguration(invalid), false)
    assert.equal(acceptsPreparationRevision(invalid, preparationRevision), false)
  }
})

test('Apple Health prepares its reviewed DuckDB CLI before requiring a local database', () => {
  const revision = '638e05a2451a6fb6e5e619e9f49a3052e0e99985'
  const plan = {
    type: 'cli', revision, installability: 'configure', verification: 'catalog-reviewed', requiresAllowUnreviewed: false,
    resolvedSource: `github:the-momentum/apple-health-mcp-server?bin=start#${revision}`,
    details: {
      repository: 'https://github.com/the-momentum/apple-health-mcp-server', providerKind: 'github-pypi',
      packageName: 'apple-health-mcp-server', version: '0.1.0', bin: 'start', entrypoint: 'start',
      sourceManifest: 'pyproject.toml', sourceEvidence: { 'pyproject.toml': 'bfdddd38e5c7f4d935d61cb26019b555d9cdcb840da9756a03c355f479a16fd5' },
      requiredEnvRefs: ['DUCKDB_FILENAME'],
    },
  }
  assert.equal(cliCanPrepareBeforeRuntimeConfiguration(plan), true)
  assert.equal(cliCanPrepareBeforeRuntimeConfiguration({ ...plan, requiresAllowUnreviewed: true }), false)
  assert.equal(cliCanPrepareBeforeRuntimeConfiguration({ ...plan, details: { ...plan.details, requiredEnvRefs: ['CH_DIRNAME'] } }), false)
  assert.equal(acceptsPreparationRevision({ ...plan, installability: undefined }, 'apple-health-duckdb-cli-reviewed'), true)
})

test('the reviewed LangCare MCP binds its platform binary and the exact native configuration launcher', () => {
  const { packageName, version, integrity, configEnvironment } = LANGCARE_MCP_RUNTIME
  const details = {
    providerKind: 'npm', transport: 'stdio', providerPath: join(tmpdir(), 'langcare-owned-provider'),
    packageName, version, integrity, bin: 'langcare-mcp-fhir', binEntrypoint: 'bin/langcare-mcp-fhir', expectedTool: 'fhir_read',
    serverName: 'langcare-mcp-fhir-82ab3b88', args: [], envRefs: [configEnvironment], requiredEnvRefs: [configEnvironment],
    lockFileSha256: 'sha256:88ea914186156eba850d4813364d28108a727cb6564e74f41b1cbf2d54a034af',
  }
  const plan = { type: 'mcp', verification: 'catalog-reviewed', requiresAllowUnreviewed: false, details,
    resolvedSource: `npm:${packageName}@${version}?bin=${details.bin}` }
  assert.equal(acceptsPreparationRevision(plan, 'langcare-configured-stdio'), true)
  const binary = langCareBinary()
  const adapter = installationSupport(plan)
  if (binary === undefined) assert.equal(adapter.status, 'unsupported')
  else {
    assert.equal(adapter.status, 'requires-configuration')
    assert.deepEqual(adapter.required, [configEnvironment])
    const installed = { ...plan, details: { ...details, binEntrypoint: binary.path } }
    assert.equal(installationSupport(installed, { allowCredentialReferences: true }).supported, true)
    const entrypoint = join(details.providerPath, 'node_modules', ...packageName.split('/'), binary.path)
    const launch = langcareMcpLaunch(details, entrypoint, details.args)
    assert.equal(matchesLangCareLaunch(launch.args, entrypoint), true)
    assert.equal(matchesLangCareLaunch(['-e', 'console.log(0)', '--', entrypoint], entrypoint), false)
  }
  assert.equal(installationSupport({ ...plan, details: { ...details, binEntrypoint: 'bin/unreviewed' } },
    { allowCredentialReferences: true }).supported, false)
})

test('the fixed PubMed Search source uses SDK 1 for both launch types and retains the previous provider paths', () => {
  const pin = {
    repository: 'wavelovey/pubmed_search', revision: 'f56aa71342adbc3725901532b5f0e464219d27c8',
    packageName: 'pubmed-search', version: '0.1.0', bin: 'pubmed-search', pythonRequirements: ['mcp>=1.0.0'],
  }
  for (const [type, legacyHash] of [['cli', '99487e93b663721d'], ['mcp', '63c057bf3d602a2a']]) {
    const home = join(tmpdir(), 'pubmed-plan-only')
    const plan = githubSourcePackagePlan(type, 'github:wavelovey/pubmed_search', pin, 'python', home)
    assert.deepEqual(plan.details.pythonRequirements, ['mcp>=1.0.0', 'mcp==1.30.0'])
    assert.equal(plan.details.sourceBuildPolicy, 'pubmed-search-sdk1-stderr')
    assert.equal(plan.details.previousProviderPath, join(home, 'dsh-med', 'providers', type, 'github-pypi-pubmed-search-' + legacyHash))
    assert.notEqual(plan.details.providerPath, plan.details.previousProviderPath)
    const other = githubSourcePackagePlan(type, 'github:wavelovey/pubmed_search', { ...pin, revision: 'a'.repeat(40) }, 'python', home)
    assert.deepEqual(other.details.pythonRequirements, pin.pythonRequirements)
    assert.equal(other.details.previousProviderPath, undefined)
  }
})

test('the fixed chrismannina PubMed install uses SDK 1 and only requires a contact address', async () => {
  const source = PUBMED_MCP_PUBLIC
  const pin = { repository: 'chrismannina/pubmed-mcp', revision: source.revision, packageName: source.packageName,
    version: source.version, bin: source.entrypoint, sourceManifest: 'pyproject.toml',
    sourceEvidence: { 'pyproject.toml': source.manifestSha256 } }
  const catalog = await loadCatalog()
  const home = join(tmpdir(), 'pubmed-contact-plan-only')
  const cli = catalog.find(target => target.type === 'cli' && target.source.revision === source.revision && target.source.repository === source.repository)
  const mcp = catalog.find(target => target.type === 'mcp' && target.source.revision === source.revision && target.source.repository === source.repository)
  assert.ok(cli && mcp)
  for (const target of [cli, mcp]) {
    const plan = githubSourcePackagePlan(target.type, target.id, pin, 'python', home, target)
    assert.equal(isReviewedPubmedMcpPublicLaunch(plan.details), true)
    assert.deepEqual(plan.details.pythonRequirements, [source.sdk])
    assert.match(plan.details.previousProviderPath, /github-pypi-pubmed-mcp-server-[a-f0-9]{16}$/)
    assert.notEqual(plan.details.providerPath, plan.details.previousProviderPath)
    assert.equal(isReviewedPubmedMcpPublicLaunch({ ...plan.details, revision: 'a'.repeat(40) }), false)
    if (target.type === 'cli') {
      plan.installability = 'configure'
      plan.details.envRefs = [source.emailEnv, source.optionalKeyEnv]
      plan.details.requiredEnvRefs = [source.emailEnv]
      assert.equal(cliCanPrepareBeforeRuntimeConfiguration(plan), true)
      assert.equal(cliCanPrepareBeforeRuntimeConfiguration({ ...plan, details: { ...plan.details, sourceBuildPolicy: 'unreviewed' } }), false)
    } else {
      plan.details.expectedTool = 'search_pubmed'
      assert.deepEqual(installationSupport(plan).required, [source.emailEnv])
      assert.equal(installationSupport(plan, { allowCredentialReferences: true }).supported, true)
    }
    assert.equal(acceptsPreparationRevision(plan, source.policy), true)
    assert.equal(acceptsPreparationRevision({ ...plan, details: { ...plan.details, requiredEnvRefs: [source.optionalKeyEnv] } }, source.policy), false)
  }
})

test('the AACT Entries bind the fixed local socket distribution and retain the hosted selection', async () => {
  const aact = AACT_LOCAL
  const catalog = await loadCatalog()
  const entries = entryIndex.entries.filter(isAactLocalEntry)
  assert.equal(entries.length, 8)
  const pin = { repository: 'navisbio/AACT_clinicaltrials_MCP', revision: aact.revision, packageName: aact.packageName,
    version: aact.version, bin: aact.packageName, sourceManifest: 'pyproject.toml',
    sourceEvidence: { 'pyproject.toml': aact.manifestSha256 } }
  for (const type of ['cli', 'mcp']) {
    const target = catalog.find(row => row.id === aactLocalTarget(type))
    assert.ok(target)
    assert.equal(target.verification.status, 'runtime-tested')
    assert.ok(catalog.some(row => row.type === type && row.source.repository === aact.repository
      && row.install.selector === aact.originalSelector[type] && row.install.specifier.startsWith('pypi:mcp-server-aact@0.5.0')))
    for (const entry of entries.filter(row => row.type === type)) {
      assert.equal(entry.trust, 'formal')
      assert.equal(entryInstallRequest(entry).source, target.id)
    }
    const plan = githubSourcePackagePlan(type, target.id, pin, 'python', tmpdir(), target)
    assert.deepEqual(plan.details.pythonRequirements, ['mcp==1.30.0'])
    if (type === 'cli') {
      plan.details.envRefs = [aact.socketEnv, aact.roleEnv]
      plan.details.requiredEnvRefs = [aact.socketEnv]
      plan.installability = 'configure'
      assert.equal(cliCanPrepareBeforeRuntimeConfiguration(plan), true)
    } else {
      plan.details.expectedTool = 'database_info'
      assert.deepEqual(installationSupport(plan).required, [aact.socketEnv])
      assert.equal(installationSupport(plan, { allowCredentialReferences: true }).supported, true)
    }
    assert.equal(acceptsPreparationRevision(plan, aact.policy), true)
    assert.equal(acceptsPreparationRevision({ ...plan, details: { ...plan.details, requiredEnvRefs: [aact.roleEnv] } }, aact.policy), false)
  }
})

test('the Medikode Entry installs the reviewed npm release and retains its discovery identity', async () => {
  const release = MEDIKODE_RELEASE
  const entry = entryIndex.entries.find(row => row.id === 'cli:open-medica/open-medical-skills/medikode-mcp-server-5f3367b7')
  assert.equal(entry?.source.revision, '0275541192e5875baa17085483586dd76b26c84e')
  assert.equal(entry.trust, 'formal')
  const request = entryInstallRequest(entry)
  assert.equal(request.source, 'github:medikode/mcp-server?cli=cli-medikode-1-2-8')
  const run = async argv => {
    assert.ok(argv.includes('view') && argv.includes('@medikode/mcp-server@1.2.8'))
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({ version: release.version,
      bin: { [release.bin]: 'mcp-server-stdio.js' }, 'dist.integrity': release.integrity }) }
  }
  const { source, ...options } = request
  const result = await installComponent(source, { ...options, dryRun: true, run })
  assert.equal(result.plan.resolvedSource, 'npm:@medikode/mcp-server@1.2.8?bin=medikode-mcp-server')
  assert.equal(acceptsPreparationRevision(result.plan, 'medikode-published-1.2.8'), true)
  const demoted = applyReviewedInstallRoute({ ...entry, trust: 'candidate' })
  assert.equal(demoted.install.source, request.source)
  assert.equal(demoted.install.requiresAllowUnreviewed, true)
  assert.equal(demoted.install.verification, 'listed')
})

test('fixed FHIR Hydrant preserves unauthenticated endpoint settings for the selected tool', async () => {
  const envKeys = ['FHIR_AUTH', 'FHIR_SERVER_URL', 'FHIR_BASE_URL', 'FHIR_CLIENT_ID', 'FHIR_ACTIVE_KEY', 'FHIR_TERMINOLOGY_BASE_URL', 'MCP_TRANSPORT']
  const original = new Map(envKeys.map(name => [name, process.env[name]]))
  const source = 'npm:fhirhydrant@0.17.3?bin=fhirhydrant'
  const integrity = 'sha512-dHolSX7gDnmV0BxdQC/aJbMWjAmtCpjiv4TrWYnV+KpFym6V1BBlK+sbla4AVDEo5r/yi1k7JkGf9m/AgP2h+Q=='
  const metadata = digest => async argv => {
    assert.ok(argv.includes('view') && argv.includes('fhirhydrant@0.17.3'))
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({ version: '0.17.3',
      bin: { fhirhydrant: 'bin/server.js' }, 'dist.integrity': digest }) }
  }
  const settings = { type: 'mcp', allowUnreviewed: true, mcpExpectedTool: 'capabilities', run: metadata(integrity) }
  try {
    for (const key of envKeys) delete process.env[key]
    const smart = await installComponent(source, { ...settings, dryRun: true })
    assert.deepEqual(smart.plan.details.requiredEnvRefs.toSorted(), ['FHIR_ACTIVE_KEY', 'FHIR_CLIENT_ID', 'FHIR_SERVER_URL'])
    process.env.FHIR_AUTH = 'none'
    let outcome = await installComponent(source, settings)
    assert.equal(outcome.status, 'configure')
    assert.deepEqual(outcome.envRefs, ['FHIR_SERVER_URL'])

    process.env.FHIR_BASE_URL = 'http://127.0.0.1:9999'
    process.env.MCP_TRANSPORT = 'http'
    outcome = await installComponent(source, { ...settings, dryRun: true })
    assert.deepEqual(outcome.plan.details.requiredEnvRefs, ['FHIR_BASE_URL'])
    assert.equal(mcpProviderEnvironment(outcome.plan).MCP_TRANSPORT, 'stdio')
    assert.equal(mcpProviderEnvironment(outcome.plan).FHIR_BASE_URL, process.env.FHIR_BASE_URL)
    const { block } = mcpManagedBlock(outcome.plan, { command: process.execPath, args: ['/example/bin/server.js'], tools: [] })
    assert.match(block, /\["MCP_TRANSPORT"\]: \("stdio"\)/)
    assert.match(block, /process\.env\.FHIR_BASE_URL/)
    assert.ok(!block.includes(process.env.FHIR_BASE_URL))

    outcome = await installComponent(source, { ...settings, mcpExpectedTool: 'code_search' })
    assert.equal(outcome.status, 'configure')
    assert.deepEqual(outcome.envRefs, ['FHIR_TERMINOLOGY_BASE_URL'])
    outcome = await installComponent(source, { ...settings, mcpExpectedTool: 'bundle' })
    assert.equal(outcome.status, 'configure')
    assert.deepEqual(outcome.envRefs, ['FHIR_BUNDLE_CAPABILITIES'])
    outcome = await installComponent(source, { type: 'cli', dryRun: true, run: metadata(integrity) })
    assert.deepEqual(outcome.plan.details.requiredEnvRefs, ['FHIR_BASE_URL'])
    assert.equal(mcpProviderEnvironment(outcome.plan).MCP_TRANSPORT, 'stdio')

    const entry = entryIndex.entries.find(row => row.id === 'mcp:faulkj/fhirhydrant/bundle')
    const request = entryInstallRequest(entry)
    outcome = await installComponent(request.source, {
      ...request, dryRun: true, verificationMode: 'installation', run: metadata(integrity),
    })
    assert.equal(outcome.plan.verification, 'catalog-reviewed')
    assert.deepEqual(outcome.plan.details.requiredEnvRefs.toSorted(), ['FHIR_AUTH', 'FHIR_BUNDLE_CAPABILITIES', 'FHIR_SERVER_URL'])
    assert.ok(!outcome.plan.details.envRefs.includes('MCP_TRANSPORT'))
    assert.deepEqual(installationSupport(outcome.plan).required.toSorted(), outcome.plan.details.requiredEnvRefs.toSorted())
    const revision = 'fhirhydrant-reviewed-stdio'
    assert.equal(acceptsPreparationRevision(outcome.plan, revision), true)
    assert.equal(acceptsPreparationRevision({
      ...outcome.plan, details: {...outcome.plan.details, lockFileSha256: 'sha256:' + 'a'.repeat(64)},
    }, revision), false)
    await assert.rejects(installComponent(request.source, {
      ...request, dryRun: true, run: metadata('sha512-' + 'a'.repeat(86) + '=='),
    }), /integrity no longer matches/)
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('reviewed npm locks remove the inspection gate for the pinned MCP Entries', async () => {
  const ids = [
    'mcp:cicatriiz/healthcare-mcp-public--healthcare-mcp/calculate_bmi',
    'mcp:open-medica/open-medical-skills/calculate_bmi',
    'mcp:cyanheads/clinicaltrialsgov-mcp-server/clinicaltrials_get_study_record',
    'mcp:cyanheads/pubmed-mcp-server/pubmed_convert_ids',
    'mcp:sidneybissoli/medical-terminologies-mcp/cid10_lookup',
    'mcp:yeyuan98/biomcp-ts/article_get',
    'mcp:neiltron/apple-health-mcp/health_schema',
  ]
  const catalog = new Map((await loadCatalog()).map(target => [target.id, target]))
  for (const id of ids) {
    const entry = entryIndex.entries.find(item => item.id === id)
    const target = catalog.get(entry.install.source)
    assert.equal(entryIndexResult(entry).installability, 'ready', id)
    assert.equal(entryIndexResult(entry).requiresAllowUnreviewed, false, id)
    assert.equal(catalogResultForPlatform(target, 'linux-x64', new Set()).installability, 'ready', id)
    assert.match(target.install.lockSha256, /^sha256:[a-f0-9]{64}$/, id)
  }
})

test('DICOM configuration and job migration are scoped to the reviewed wheel', async () => {
  const entry = entryIndex.entries.find(row => row.id === 'mcp:christianhinge/dicom-mcp/list_dicom_nodes')
  const target = (await loadCatalog()).find(row => row.id === entry.install.source)
  assert.equal(entry.trust, 'formal')
  assert.equal(entry.install.installability, 'configure')
  assert.deepEqual(target.verification.testedPlatforms, ['linux-x64'])
  const details = {
    providerKind: 'pypi', packageName: 'dicom-mcp', version: '0.1.1', entrypoint: 'dicom-mcp',
    integrity: target.install.integrities['linux-x64'], serverName: target.install.serverName,
    envRefs: target.install.envRefs, requiredEnvRefs: target.install.requiredEnvRefs,
    pythonRequirements: target.install.pythonRequirements,
  }
  const plan = { type: 'mcp', verification: 'catalog-reviewed', requiresAllowUnreviewed: false, details }
  const launch = dicomMcpConfiguredLaunch('/example/python', details, [])
  assert.equal(launch.command, '/example/python')
  assert.deepEqual(launch.args.slice(0, 5), ['-B', '-I', '-X', 'utf8', '-c'])
  assert.deepEqual(details.requiredEnvRefs, ['DICOM_MCP_CONFIG_PATH'])
  assert.equal(dicomMcpConfiguredLaunch('/example/python', details, ['/example/legacy.yml']), undefined)
  const otherWheel = { ...details, integrity: 'sha256:' + 'a'.repeat(64) }
  assert.equal(dicomMcpConfiguredLaunch('/example/python', otherWheel, []), undefined)
  const revision = 'dicom-mcp-config-path'
  assert.equal(acceptsPreparationRevision(plan, revision), true)
  assert.equal(acceptsPreparationRevision({ ...plan, details: otherWheel }, revision), false)
  assert.equal(acceptsPreparationRevision({ ...plan, details: { ...details, pythonRequirements: [] } }, revision), false)
  assert.equal(acceptsPreparationRevision({ ...plan, requiresAllowUnreviewed: true }, revision), false)
})

test('HealthClaw service settings are optional and reuse the existing configuration identity', async () => {
  const entry = entryIndex.entries.find(row => row.id === 'mcp:aks129/healthclawguardrails/context_get')
  const target = (await loadCatalog()).find(row => row.id === entry.install.source)
  const manifest = 'services/agent-orchestrator/package.json'
  const stdioSource = 'services/agent-orchestrator/src/stdio.ts'
  const details = {
    providerKind: 'github-npm', repository: target.source.repository, packageName: 'fhir-mcp-guardrails',
    version: '1.10.0', serverName: target.install.serverName, sourceManifest: manifest, transport: 'stdio',
    sourceBuildPolicy: 'healthclaw-locked-stdio-v2',
    sourceEvidence: { [manifest]: '99c8ba26726b08b3b25f6604219545f7a8c652966d7617ba01bc3d57c7c076d8',
      [stdioSource]: '4af2921a8d563b8d151ccf53d1e3e43588d4770471f92d5580deb79bd917ced5' },
    envRefs: target.install.envRefs, requiredEnvRefs: target.install.requiredEnvRefs,
  }
  const plan = { type: 'mcp', verification: 'catalog-reviewed', requiresAllowUnreviewed: false,
    revision: target.source.revision, resolvedSource: target.install.specifier, details }
  const previous = { ...plan, details: { ...details, requiredEnvRefs: undefined,
    envRefs: details.envRefs.filter(name => name !== 'FHIR_BASE_URL') } }
  const oldConfig = configurationIdentity('/tmp/fixture', entry.id, previous)
  const config = configurationIdentity('/tmp/fixture', entry.id, plan)
  assert.equal(config.recordKey, oldConfig.recordKey)
  assert.ok(oldConfig.fields.every(field => !field.required))
  assert.ok(config.fields.every(field => !field.required))
  assert.deepEqual(config.fields.find(field => field.name === 'FHIR_BASE_URL'), {name:'FHIR_BASE_URL',required:false})
  assert.equal(acceptsPreparationRevision(plan, 'healthclaw-optional-service-settings'), true)
  const revision = 'healthclaw-backend-url'
  assert.equal(acceptsPreparationRevision(plan, revision), true)
  assert.equal(acceptsPreparationRevision(previous, revision), false)
  assert.equal(acceptsPreparationRevision({ ...plan, details: { ...details, sourceEvidence: {} } }, revision), false)
  const prepared = { command: process.execPath, args: ['/fixture/stdio.js'], tools: [] }
  const { config: launch } = mcpManagedBlock(plan, prepared)
  for (const name of details.envRefs) assert.equal(launch.env[name].value, 'process.env.' + name + ' ?? ""')
})

test('BioMCP uses a core lock by default and retains the reviewed lock for explicit native opt-in', async () => {
  const entry = entryIndex.entries.find(row => row.id === 'mcp:yeyuan98/biomcp-ts/article_get')
  const request = entryInstallRequest(entry)
  const options = { ...request, dryRun: true, verificationMode: 'installation', run: async argv => {
    assert.ok(argv.includes('view') && argv.includes('biomcp@1.5.0'))
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({ version: '1.5.0', bin: { biomcp: 'dist/cli.js' },
      'dist.integrity': 'sha512-4WeV7VzRg7qMszPEwF4QNKkY7KdBT7+5ee6WGq5QBbI5XDDe1mjWcrpfcYzU9gTsAICzQU5YgUcw5/2mvc8H2w==' }) }
  } }
  const original = Object.fromEntries(['ANALYSIS_R', 'ANALYSIS_BIOWASM'].map(name => [name, process.env[name]]))
  try {
    for (const name of Object.keys(original)) delete process.env[name]
    const standard = await installComponent(request.source, options)
    assert.equal(standard.status, 'planned')
    assert.match(standard.plan.details.lockFilePath, /1\.5\.0\.package-lock\.json$/)
    assert.equal(standard.plan.details.npmRuntimeRequirements, undefined)
    assert.deepEqual(standard.plan.details.requiredEnvRefs, [])
    assert.equal(installationSupport(standard.plan).supported, true)
    const revision = 'biomcp-core-reviewed-lock'
    assert.equal(acceptsPreparationRevision(standard.plan, revision), true)
    assert.equal(acceptsPreparationRevision({ ...standard.plan, details: { ...standard.plan.details, serverName: 'another-server' } }, revision), false)

    process.env.ANALYSIS_R = '1'
    const analysis = await installComponent(request.source, options)
    assert.equal(analysis.status, 'planned')
    assert.match(analysis.plan.details.lockFilePath, /1\.5\.0-analysis\.package-lock\.json$/)
    assert.deepEqual(analysis.plan.details.npmRuntimeRequirements, ['webr@0.6.0'])
    assert.equal(analysis.plan.details.serverName, standard.plan.details.serverName)
    assert.notEqual(analysis.plan.details.providerPath, standard.plan.details.providerPath)
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('Medical Terminologies can be prepared without service or launcher configuration', async () => {
  const entry = entryIndex.entries.find(row => row.id === 'mcp:sidneybissoli/medical-terminologies-mcp/cid10_lookup')
  const request = entryInstallRequest(entry)
  const result = await installComponent(request.source, { ...request, dryRun: true, verificationMode: 'installation',
    run: async argv => {
      assert.ok(argv.includes('view') && argv.includes('medical-terminologies-mcp@1.12.1'))
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ version: '1.12.1', bin: { 'medical-terminologies-mcp': 'dist/index.js' },
        'dist.integrity': 'sha512-QExfb1nO+CLlkkfFrScotr8SopKC6bDdjyPuZtDqsfMWxiCrY8w3QqqR4PjOwAKqt67sp17+Vd5RRu/+VV50uA==' }) }
    } })
  assert.equal(result.status, 'planned')
  assert.equal(result.plan.details.envRefs, undefined)
  assert.equal(installationSupport(result.plan).supported, true)
})

test('Firecrawl applies endpoint configuration only to the selected research and feedback tools', async () => {
  const pin = FIRECRAWL_MCP
  const home = join(tmpdir(), 'firecrawl-reviewed-stdio')
  const run = async argv => {
    assert.ok(argv.includes('view') && argv.includes(`${pin.packageName}@${pin.version}`))
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({ version: pin.version,
      bin: { [pin.packageName]: 'dist/index.js' }, 'dist.integrity': pin.integrity }) }
  }
  for (const tool of ['firecrawl_search', 'firecrawl_research_inspect_paper', 'firecrawl_search_feedback']) {
    const entry = entryIndex.entries.find(row => row.id === `mcp:firecrawl/firecrawl-mcp-server/${tool}`)
    assert.equal(entry.trust, 'formal')
    const request = entryInstallRequest(entry)
    const { status, plan } = await installComponent(request.source, { ...request, dryRun: true, dshHome: home, verificationMode: 'installation', run })
    assert.equal(status, 'planned')
    assert.equal(plan.details.lockFileSha256, pin.lockFileSha256)
    assert.equal(plan.details.expectedTool, tool)
    assert.equal(plan.details.runtimeDirectory, join(home, 'dsh-med', 'runtime', 'mcp', 'firecrawl-search'))
    assert.equal(acceptsPreparationRevision(plan, 'firecrawl-reviewed-stdio'), true)
    if (tool === 'firecrawl_search') assert.equal(installationSupport(plan).supported, true)
    else {
      assert.deepEqual(installationSupport(plan).required, [pin.urlEnv])
      assert.equal(installationSupport(plan, { allowCredentialReferences: true }).supported, true)
    }
  }
})

test('Creator points a fixed native plugin to a named DSH Profile', () => {
  const revision = 'b'.repeat(40)
  const entryId = 'dsh-plugin:owner/project/plugin'
  const plan = { type: 'dsh-plugin', revision, resolvedSource: `github:owner/project?path=plugin#${revision}`, requiresAllowUnreviewed: false }
  const adapter = installationSupport(plan, { entryId })
  assert.equal(adapter.status, 'requires-profile')
  assert.deepEqual(adapter.command, ['sagemed-cli', 'metaharness', 'install', entryId, '--profile', 'PROFILE_NAME'])
  assert.equal(installationSupport({ ...plan, requiresAllowUnreviewed: true }, { entryId }).status, 'requires-review')
  assert.equal(installationSupport({ ...plan, resolvedSource: 'github:owner/project#main' }, { entryId }).command, undefined)
})

test('reviewed universal wheels expose Windows install routes independently of runtime observations', async () => {
  const reviewed = new Map([
    ['pypi:pubmed-search-mcp@0.7.4', 4],
    ['pypi:nature-academic-search@0.3.1', 3],
    ['pypi:opentargets-mcp@0.6.0', 2],
    ['pypi:paper-search-mcp@0.1.4', 2],
  ])
  const catalog = await loadCatalog()
  for (const [packageVersion, count] of reviewed) {
    const targets = catalog.filter(target => target.install.specifier.split('?')[0] === packageVersion)
    assert.equal(targets.length, count, packageVersion)
    for (const target of targets) {
      const status = catalogResultForPlatform(target, 'win32-x64', new Set())
      assert.equal(status.installability, 'ready', target.id)
      assert.equal(target.install.integrities['win32-x64'], target.install.integrities['linux-x64'], target.id)
      assert.ok(!target.verification.testedPlatforms?.includes('win32-x64'), target.id)
    }
  }
})

test('the fixed Paper Search wheel resolves SDK v1 before isolated preparation', () => {
  const artifact = { packageName: 'paper-search-mcp', version: '0.1.4', entrypoint: 'paper-search-mcp',
    integrity: 'sha256:3942b91391093d6b818ac3e15878adc80cb72a7c61c33152c1e57e5eefee6676' }
  const mcp = { ...artifact, type: 'mcp' }
  const cli = { ...artifact, type: 'cli' }
  assert.deepEqual(reviewedPypiMcpRequirements(mcp), ['mcp==1.30.0'])
  assert.deepEqual(reviewedPypiMcpRequirements({ ...mcp, version: '0.1.5' }), [])
  assert.deepEqual(reviewedPypiCliArtifactRequirements({ ...cli, entrypoint: 'paper-search' }), ['mcp==1.30.0'])
  assert.equal(reviewedPypiCliUsesStdioMcp(cli), true)
  assert.equal(reviewedPypiCliUsesStdioMcp({ ...cli, entrypoint: 'paper-search' }), false)
})

test('a Paper Search SDK upgrade replaces only a block matching its original managed receipt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sage-paper-sdk-binding-'))
  try {
    const artifact = { packageName: 'paper-search-mcp', version: '0.1.4', entrypoint: 'paper-search-mcp',
      integrity: 'sha256:3942b91391093d6b818ac3e15878adc80cb72a7c61c33152c1e57e5eefee6676' }
    const destination = join(home, 'cordis.patch.yml')
    const content = '# Original Paper Search block'
    const old = { type: 'mcp', resolvedSource: 'pypi:paper-search-mcp@0.1.4?entrypoint=paper-search-mcp', destination,
      details: { ...artifact, providerKind: 'pypi', providerPath: pypiMcpProviderPath(home, artifact), serverName: 'paper-search',
        managedBlockSha256: createHash('sha256').update(content).digest('hex') } }
    await writeReceipt(home, old, destination)
    const pythonRequirements = [PAPER_SEARCH_MCP_REQUIREMENT]
    const plan = { ...old, details: { ...old.details, pythonRequirements, providerPath: pypiMcpProviderPath(home, artifact, pythonRequirements) } }
    assert.equal(await mayReplaceOwnedMcpBlock(plan, { dshHome: home }, { content }), true)
    assert.equal(await mayReplaceOwnedMcpBlock(plan, { dshHome: home }, { content: content + '\n# user change' }), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Paper Search ACM upgrades only its original managed binding and allows only the reviewed runtime revision', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sage-paper-acm-binding-'))
  try {
    const content = '# Original ACM binding'
    const destination = join(home, 'cordis.patch.yml')
    const revision = 'cab1b5cc276a0cd004a0044003926a6440088049'
    const providerPath = join(home, 'dsh-med', 'providers', 'mcp', 'github-pypi-paper-search-mcp-069068f5c23640f9')
    const old = { type: 'mcp', resolvedSource: `github:openags/paper-search-mcp#${revision}`, revision, destination,
      verification: 'catalog-reviewed', requiresAllowUnreviewed: false,
      details: { providerKind: 'github-pypi', transport: 'stdio', repository: 'https://github.com/openags/paper-search-mcp',
        packageName: 'paper-search-mcp', version: '0.1.4', entrypoint: 'paper-search-mcp', serverName: 'paper-search-mcp',
        expectedTool: 'search_acm', sourceManifest: 'pyproject.toml',
        sourceEvidence: { 'pyproject.toml': '667114720469984a0a3c6b92ac9e5289432b41b9f860b7b09e0aa7a7239e056e' },
        providerPath, managedBlockSha256: createHash('sha256').update(content).digest('hex') } }
    await writeReceipt(home, old, destination)
    const plan = structuredClone(old)
    bindReviewedPaperSearchRuntime(plan, home)
    assert.equal(plan.details.previousProviderPath, providerPath)
    assert.equal(plan.details.providerPath, providerPath + '-acm-stdio-v1')
    assert.equal(plan.details.serverName, old.details.serverName)
    assert.equal(acceptsPreparationRevision(plan, 'paper-search-acm-stdio-v1'), true)
    assert.equal(acceptsPreparationRevision(old, 'paper-search-acm-stdio-v1'), false)
    assert.equal(await mayReplaceOwnedMcpBlock(plan, { dshHome: home }, { content }), true)
    assert.equal(await mayReplaceOwnedMcpBlock(plan, { dshHome: home }, { content: content + '\n# user change' }), false)
    const other = { ...plan, details: { ...plan.details, sourceEvidence: old.details.sourceEvidence } }
    assert.equal(acceptsPreparationRevision(other, 'paper-search-acm-stdio-v1'), false)
    assert.equal(await mayReplaceOwnedMcpBlock(other, { dshHome: home }, { content }), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('fixed PubMed Search and Nature MCP consoles require protocol startup checks', async () => {
  const catalog = await loadCatalog()
  const commands = new Set(['pubmed-search-mcp', 'nature-academic-search-mcp'])
  const targets = catalog.filter(target => target.type === 'cli'
    && /^pypi:(pubmed-search-mcp@0\.7\.4|nature-academic-search@0\.3\.1)\?/.test(target.install.specifier))
  assert.equal(targets.length, 5)
  for (const target of targets) {
    const [release, query] = target.install.specifier.slice('pypi:'.length).split('?')
    const [packageName, version] = release.split('@')
    const entrypoint = new URLSearchParams(query).get('entrypoint')
    const artifact = { type: 'cli', packageName, version, entrypoint, integrity: target.install.integrities['linux-x64'] }
    assert.equal(reviewedPypiCliUsesStdioMcp(artifact), commands.has(entrypoint), target.id)
    assert.equal(reviewedPypiCliUsesStdioMcp({ ...artifact, integrity: 'sha256:' + '0'.repeat(64) }), false, target.id)
    assert.deepEqual(reviewedPypiCliArtifactRequirements(artifact, 'win32', 'x64'), [], target.id)
  }
})

test('a reviewed npm lock can replace only the unchanged binding of the same unlocked release', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sage-npm-reviewed-lock-'))
  try {
    const artifact = { packageName: 'example-mcp', version: '1.2.3', integrity: 'sha512-example', bin: 'example-mcp' }
    const destination = join(home, 'cordis.patch.yml')
    const content = '# Existing managed block\n'
    const legacy = { type: 'mcp', resolvedSource: 'npm:example-mcp@1.2.3?bin=example-mcp', destination,
      details: { ...artifact, providerKind: 'npm', providerPath: npmMcpProviderPath(home, artifact), serverName: 'example-mcp',
        managedBlockSha256: createHash('sha256').update(content).digest('hex') } }
    await writeReceipt(home, legacy, destination)
    const lockFileSha256 = 'sha256:' + 'a'.repeat(64)
    const updated = { ...legacy, details: { ...legacy.details, lockFileSha256,
      providerPath: npmMcpProviderPath(home, artifact, lockFileSha256) } }
    assert.notEqual(updated.details.providerPath, legacy.details.providerPath)
    assert.equal(await mayReplaceOwnedMcpBlock(updated, { dshHome: home }, { content }), true)
    assert.equal(await mayReplaceOwnedMcpBlock(updated, { dshHome: home }, { content: content + '# User edit\n' }), false)
    const otherVersion = { ...updated, resolvedSource: 'npm:example-mcp@1.2.4?bin=example-mcp',
      details: { ...updated.details, version: '1.2.4' } }
    assert.equal(await mayReplaceOwnedMcpBlock(otherVersion, { dshHome: home }, { content }), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

const wheelHash = '2820c2ab5c3bea78e394ff3932c5b3e25140e75b9155aa14611f9bc6e34d68a0'
const metadata = {
  info: { version: '0.6.0' },
  urls: [{
    filename: 'opentargets_mcp-0.6.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/opentargets_mcp-0.6.0-py3-none-any.whl',
    packagetype: 'bdist_wheel',
    digests: { sha256: wheelHash },
  }],
}

test('Creator verifies a native CLI launcher installed outside the command search path', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sage-creator-cli-'))
  const entryId = 'cli:fixture/bibliography/catalog-query'
  let home
  try {
    home = await prepareComponentHome(root, entryId)
    const providerId = 'fixture-bibliography-cli'
    const providerPath = join(home, 'dsh-med', 'providers', 'cli', providerId)
    const targetPath = join(providerPath, 'catalog-query')
    await mkdir(providerPath, {recursive: true})
    await writeFile(targetPath, 'fixture')
    const revision = 'a'.repeat(40)
    const plan = {
      type: 'cli', resolvedSource: 'github:fixture/bibliography#' + revision, revision,
      destination: providerPath, verification: 'catalog-reviewed', requiresAllowUnreviewed: false,
      actions: [], warnings: [],
      details: {providerId, providerPath, providerKind: 'github-npm', packageName: 'bibliography', version: '1.0.0', bin: 'catalog-query'},
    }
    assert.equal(installationSupport({...plan, requiresAllowUnreviewed: true}).supported, false)
    assert.equal(installationSupport({...plan, installability: 'configure'}).status, 'requires-configuration')
    assert.ok(installationSupport(plan).supported)
    let installationId
    await activateCli(plan, targetPath, {dshHome: home, configureUserPath: false}, async () => {
      installationId = await writeReceipt(home, plan, targetPath)
    })
    assert.equal(plan.details.activationScope, 'absolute-path')
    const outcome = {status: 'installed', installationId, plan, installedPath: targetPath}
    const verified = await snapshotCli(root, entryId, outcome)
    assert.equal(verified.launcherPath, plan.details.shimPath)
    assert.equal(verified.startup, 'unverified')
    assert.equal(verified.targetSha256, createHash('sha256').update('fixture').digest('hex'))
    await writeFile(verified.launcherPath, 'changed')
    await assert.rejects(snapshotCli(root, entryId, outcome), /launcher bytes changed/)
  } finally {
    if (home !== undefined) await rm(home, {recursive: true, force: true})
    await rm(root, {recursive: true, force: true})
  }
})

test('uninstalls a receipt-owned GitHub Python MCP using its source identity', async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'sage-source-mcp-uninstall-'))
  const previousDsh = process.env.DSH_FORGE_DSH_ENTRY
  try {
    process.env.DSH_FORGE_DSH_ENTRY = import.meta.filename
    const revision = 'a'.repeat(40)
    const repository = 'https://github.com/example/reports'
    const plan = githubSourcePackagePlan('mcp', 'reports', { repository, revision, packageName: 'reports', version: '1.0.0' }, 'python', home, undefined)
    const { providerPath } = plan.details
    const { block } = mcpManagedBlock(plan, {command: join(providerPath, 'venv', 'python'), args: [], tools: []})
    plan.details.managedBlockSha256 = createHash('sha256').update(block.trimEnd()).digest('hex')
    await mkdir(providerPath, {recursive: true})
    await writeFile(plan.destination, block)
    const id = await writeReceipt(home, plan, plan.destination)
    const options = {dshHome: home, run: async argv => {
      assert.deepEqual(argv.slice(0, 2), [process.execPath, import.meta.filename])
      assert.ok(argv.includes('--dump-config'))
      return {exitCode: 0, stdout: '[]\n', stderr: ''}
    }}
    const providerReceiptPath = join(providerPath, 'dsh-med-receipt.json')
    const providerReceipt = {schemaVersion: 1, kind: 'github-pypi-mcp', packageName: 'reports', version: '1.0.0', repository, revision}
    await writeFile(providerReceiptPath, JSON.stringify({...providerReceipt, revision: 'b'.repeat(40)}))
    await assert.rejects(uninstallComponent(id, options), /provider receipt does not match/)
    assert.equal(await readFile(plan.destination, 'utf8'), block)
    assert.ok((await stat(providerReceiptPath)).isFile())

    await writeFile(providerReceiptPath, JSON.stringify(providerReceipt))
    assert.equal((await uninstallComponent(id, options)).status, 'uninstalled')
    assert.equal((await readFile(plan.destination, 'utf8')).trim(), '[]')
    await assert.rejects(stat(providerPath), {code: 'ENOENT'})
  } finally {
    if (previousDsh === undefined) delete process.env.DSH_FORGE_DSH_ENTRY
    else process.env.DSH_FORGE_DSH_ENTRY = previousDsh
    await rm(home, {recursive: true, force: true})
  }
})

test('only registered Search Boost tools direct historical MCP entries to the pinned native DSH Plugin', async () => {
  const repository = 'https://github.com/Mr-remon219/dsh-search-boost'
  const revision = 'be1c151741dee5844daf75c3b4b93dbc6bb85c57'
  const plugin = 'dsh-plugin:mr-remon219/dsh-search-boost/dsh-search-boost-aed82c2c'
  const plan = githubSourcePackagePlan('mcp', 'dsh-search-boost', {
    repository, revision, packageName: 'dsh-search-boost', version: '0.1.3',
  }, 'npm', tmpdir(), undefined)
  assert.equal(plan.installability, 'unsupported')
  assert.equal(plan.details.requiredArgs, undefined)
  assert.equal(plan.details.dshPluginEntry, plugin)
  assert.equal(installationSupport(plan).status, 'unsupported')
  assert.match(installationSupport(plan).reason, /dsh-plugin:mr-remon219\/dsh-search-boost/)

  const target = findEntry(await loadCliEntryIndex(), plugin)
  assert.ok(target)
  assert.equal(target.source.revision, revision)
  assert.equal(target.trust, 'formal')
  const records = entryIndex.entries.filter(entry => entry.id.startsWith('mcp:mr-remon219/dsh-search-boost/'))
  assert.equal(records.length, 0)
  const fetch = async input => {
    const url = new URL(input)
    assert.equal(url.origin, 'https://raw.githubusercontent.com')
    const prefix = `/mr-remon219/dsh-search-boost/${revision}/`
    assert.ok(url.pathname.toLowerCase().startsWith(prefix))
    if (url.pathname.endsWith('/pyproject.toml')) return new Response(null, {status: 404})
    assert.ok(url.pathname.endsWith('/package.json'))
    return Response.json({name: 'dsh-search-boost', version: '0.1.3', main: 'index.js', type: 'module'})
  }
  for (const toolName of ['debug_shell', 'search_stats']) {
    const entryId = `mcp:mr-remon219/dsh-search-boost/${toolName}`
    const outcome = await installComponent(`github:Mr-remon219/dsh-search-boost#${revision}`, {
      type: 'mcp', mcpExpectedTool: toolName, dryRun: true, verificationMode: 'installation', entryTrust: 'candidate',
      dshHome: tmpdir(), fetch, run: async () => assert.fail('Search Boost preflight must not run the package'),
    })
    const historical = outcome.plan
    assert.equal(historical.installability, 'unsupported')
    const adapter = installationSupport(historical, {entryId})
    assert.equal(adapter.status, 'requires-profile')
    assert.equal(adapter.supported, false)
    assert.equal(historical.details.dshPluginEntry, plugin)
    assert.deepEqual(adapter.command, ['sagemed-cli', 'metaharness', 'install', plugin, '--profile', 'PROFILE_NAME'])
    assert.equal(installationSupport(historical, {entryId: 'mcp:other/user/search_stats'}).command, undefined)
    assert.equal(installationSupport({...historical, resolvedSource: 'github:Mr-remon219/dsh-search-boost#main'}, {entryId}).command, undefined)
    if (toolName === 'debug_shell') {
      assert.match(adapter.reason, /0\.2\.2-rc\.2.*config\.debugShell: true/)
      assert.deepEqual(adapter.activation,historical.details.dshPluginActivation)
      assert.match(adapter.activation.zh,/config\.debugShell: true/)
      assert(historical.actions.includes(historical.details.dshPluginActivation.en))
    } else {
      assert.equal(historical.details.dshPluginActivation, undefined)
    }
  }
})

test('Apple Health ClickHouse Entries prepare the mounted historical revision before database configuration', async () => {
  const entries = entryIndex.entries.filter(entry => entry.provider === 'mcp:the-momentum/apple-health-mcp-server' && entry.sourceName?.endsWith('_ch'))
  assert.equal(entries.length, 5)
  const duckdb = entryIndex.entries.find(entry => entry.provider === 'mcp:the-momentum/apple-health-mcp-server' && entry.sourceName === 'get_health_summary_duckdb')
  assert.notEqual(duckdb.install.source, APPLE_HEALTH_CLICKHOUSE_TARGET)
  const keepEnv = { CH_DIRNAME: process.env.CH_DIRNAME, DUCKDB_FILENAME: process.env.DUCKDB_FILENAME }
  for (const key of Object.keys(keepEnv)) delete process.env[key]
  const noNetwork = async () => assert.fail('Configuration checks should stay offline')
  try {
    for (const entry of entries) {
      assert.equal(entry.source.revision, APPLE_HEALTH_MCP_SOURCE.revision)
      assert.equal(entry.trust, 'formal')
      assert.equal(entryIndexResult(entry).installability, 'ready')
      const request = entryInstallRequest(entry)
      assert.equal(request.source, APPLE_HEALTH_CLICKHOUSE_TARGET)
      assert.equal(request.mcpExpectedTool, entry.sourceName)
      const outcome = await installComponent(request.source, { ...request, dryRun: true, entryTrust: entry.trust, fetch: noNetwork, run: noNetwork })
      assert.equal(outcome.plan.revision, APPLE_HEALTH_CLICKHOUSE.revision)
      if (process.platform === 'win32') {
        assert.equal(outcome.plan.installability, 'unsupported')
        continue
      }
      const { plan } = outcome
      assert.equal(plan.requiresAllowUnreviewed, false)
      assert.deepEqual(configurationFields(plan), [{ name: 'CH_DIRNAME', required: false }])
      assert.equal(installationSupport(plan).supported, true)
      assert.equal(acceptsPreparationRevision(plan, appleHealthClickHouseRevision), true)
      const argv = ['install', entry.id]
      assert.notEqual(installationOperationId(argv, appleHealthClickHouseRevision), installationOperationId(argv))
      assert.equal(matchesAppleHealthClickHouseDiscovery(plan, []), true)
      assert.equal(matchesAppleHealthClickHouseDiscovery(plan, [entry.sourceName]), true)
      assert.equal(matchesAppleHealthClickHouseDiscovery(plan, ['other_tool']), false)
      assert.equal(acceptsPreparationRevision({ ...plan, details: { ...plan.details, sourceBuildPolicy: 'other' } }, appleHealthClickHouseRevision), false)
      const old = { ...plan, verification: 'provider-metadata', requiresAllowUnreviewed: true,
        details: { ...plan.details, sourceBuildPolicy: undefined, requiredEnvRefs: ['CH_DIRNAME'] } }
      assert.equal(isLegacyAppleHealthClickHousePlan(old), true)
      assert.equal(installationSupport(old).status, 'requires-native-adapter')
      assert.equal(configurationIdentity('/fixture', entry.id, plan).recordKey, configurationIdentity('/fixture', entry.id, old).recordKey)
    }
  } finally {
    for (const [key, value] of Object.entries(keepEnv)) if (value !== undefined) process.env[key] = value
  }

  for (const entry of entries) {
    const currentSource = `github:${APPLE_HEALTH_MCP_SOURCE.repository}?mcp=mcp-1f0d8d6d33f8#${APPLE_HEALTH_MCP_SOURCE.revision}`
    const outcome = await installComponent(currentSource, {
      type: 'mcp', mcpExpectedTool: entry.sourceName, dryRun: true, entryTrust: entry.trust, fetch: noNetwork, run: noNetwork,
    })
    assert.equal(outcome.plan.installability, 'unsupported')
    assert.equal(outcome.plan.details.expectedTool, entry.sourceName)
    assert.match(outcome.plan.details.unsupportedReason, /ClickHouse router unmounted/)
  }
})

test('a ClickHouse update only replaces the unchanged owned binding for the earlier provider', async () => {
  if (process.platform === 'win32') return
  const home = await mkdtemp(join(tmpdir(), 'sage-clickhouse-binding-'))
  try {
    const noNetwork = async () => assert.fail('The fixed ClickHouse source plan should stay offline')
    const { plan } = await installComponent(APPLE_HEALTH_CLICKHOUSE_TARGET, { dshHome: home, dryRun: true, fetch: noNetwork, run: noNetwork })
    const content = '# Original ClickHouse block'
    const old = { ...plan, details: { ...plan.details, providerPath: plan.details.previousProviderPath, sourceBuildPolicy: undefined,
      managedBlockSha256: createHash('sha256').update(content).digest('hex') } }
    assert.notEqual(old.details.providerPath, plan.details.providerPath)
    await writeReceipt(home, old, plan.destination)
    assert.equal(await mayReplaceOwnedMcpBlock(plan, { dshHome: home }, { content }), true)
    assert.equal(await mayReplaceOwnedMcpBlock(plan, { dshHome: home }, { content: content + '\n# user change' }), false)
    const other = { ...plan, details: { ...plan.details, sourceBuildPolicy: 'other' } }
    assert.equal(await mayReplaceOwnedMcpBlock(other, { dshHome: home }, { content }), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('native Windows rejects the exact Apple Health ClickHouse route before configuration or fetching', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const catalog = await loadCatalog()
  const target = catalog.find(row => row.id === APPLE_HEALTH_CLICKHOUSE_TARGET)
  assert.equal(catalogResultForPlatform(target, 'linux-x64', new Set()).installability, 'ready')
  assert.equal(catalogResultForPlatform(target, 'win32-x64', new Set()).installability, 'unsupported')
  const noNetwork = async () => assert.fail('unsupported platform checks should stay offline')
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const settings = { type: 'mcp', dryRun: true, fetch: noNetwork, run: noNetwork }
    for (const source of [target.id, target.install.specifier]) {
      const outcome = await installComponent(source, settings)
      assert.equal(outcome.plan.installability, 'unsupported')
      assert.match(outcome.plan.details.unsupportedReason, /chdb-core 26\.11\.1/)
    }
    await assert.rejects(installComponent(target.id, { ...settings, dryRun: false, verificationMode: 'installation' }), /native-windows-missing-dependency-artifact/)
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('Apple Health XML Entries use the fixed router without requiring a database', async () => {
  const { repository, revision } = APPLE_HEALTH_MCP_SOURCE
  const target = `github:${repository}?mcp=mcp-xml-638e05a2`
  const preparationRevision = 'apple-health-xml-standalone'
  const tools = ['get_xml_structure', 'search_xml_content', 'get_xml_by_type']
  const noNetwork = async () => assert.fail('The fixed XML install plan should stay offline')
  for (const tool of tools) {
    const entry = findEntry(entryIndex, `mcp:${repository}/${tool}`)
    const request = entryInstallRequest(entry)
    assert.equal(entry.trust, 'formal')
    assert.equal(request.source, target)
    const { plan } = await installComponent(request.source, { ...request, dryRun: true, entryTrust: entry.trust, fetch: noNetwork, run: noNetwork })
    assert.equal(plan.revision, revision)
    assert.equal(plan.requiresAllowUnreviewed, false)
    assert.equal(plan.details.expectedTool, tool)
    assert.equal(plan.details.providerKind, 'github-python')
    assert.deepEqual(configurationFields(plan), [{ name: 'RAW_XML_PATH', required: false }])
    assert.ok(installationSupport(plan).supported)
    assert.ok(acceptsPreparationRevision(plan, preparationRevision))
    assert.ok(!acceptsPreparationRevision({ ...plan, details: { ...plan.details, expectedTool: 'search_values_duckdb' } }, preparationRevision))
    const argv = ['metaharness', 'install', entry.id, '--json']
    assert.notEqual(installationOperationId(argv, preparationRevision), installationOperationId(argv))
  }

  const digest = 'sha256:' + 'a'.repeat(64)
  const catalog = JSON.parse(await readFile(new URL('../../dist/indexes/catalog-index.json', import.meta.url), 'utf8'))
  const documents = catalog.entries.filter(document => document.file.startsWith('the-momentum__apple-health-mcp-server__mcp-'))
  const names = [...tools, 'get_health_summary_duckdb', 'get_health_summary_es']
  const inventory = { artifact: 'dsh-med-component-inventory', schema_version: 8, repositories: [{
    repository, revision, source: `https://github.com/${repository}`,
    components: { skill: [], cli: [], 'dsh-plugin': [], mcp: [{
      type: 'mcp', distribution: APPLE_HEALTH_MCP_SOURCE.packageName, component_id: 'mcp:python:apple-health-mcp-server',
      evidence: ['pyproject.toml'], tool_inventory: { observed_tool_count: names.length, tool_names: names },
    }] },
  }] }
  const rebuilt = buildEntryIndex(inventory, { source: 'data/plugins', schema_version: 1, source_digest: digest, entries: documents },
    { artifact: 'dsh-med-candidate-index', repositories: [] }, digest)
  assert.deepEqual(rebuilt.entries.filter(entry => entry.install?.source === target).map(entry => entry.sourceName).sort(), tools.sort())
  assert.equal(rebuilt.entries.find(entry => entry.sourceName === 'get_health_summary_duckdb').install.source,
    `github:${repository}?mcp=${APPLE_HEALTH_DUCKDB.selector}`)
  assert.equal(rebuilt.entries.find(entry => entry.sourceName === 'get_health_summary_es').install.source,
    `github:${repository}?mcp=${APPLE_HEALTH_ELASTICSEARCH.selector}`)
})

test('Apple Health DuckDB prepares without a file and keeps the original configuration identity', async () => {
  const { repository, revision } = APPLE_HEALTH_MCP_SOURCE
  const source = APPLE_HEALTH_DUCKDB
  const target = `github:${repository}?mcp=${source.selector}`
  const preparationRevision = 'apple-health-duckdb-standalone'
  const noNetwork = async () => assert.fail('The reviewed DuckDB install plan should stay offline')
  const entries = entryIndex.entries.filter(entry => entry.provider === `mcp:${repository}` && entry.sourceName?.endsWith('_duckdb'))
  assert.equal(entries.length, 5)
  for (const entry of entries) {
    const request = entryInstallRequest(entry)
    assert.equal(entry.trust, 'formal')
    assert.equal(request.source, target)
    const { plan } = await installComponent(request.source, { ...request, dryRun: true, entryTrust: entry.trust, fetch: noNetwork, run: noNetwork })
    assert.equal(plan.resolvedSource, source.specifier)
    assert.equal(plan.details.sourceIntegrity, source.sourceIntegrity)
    assert.equal(plan.details.installedSourceIntegrity, source.installedSourceIntegrity)
    assert.equal(plan.details.expectedTool, entry.sourceName)
    assert.deepEqual(configurationFields(plan), [{ name: 'DUCKDB_FILENAME', required: false }])
    assert.ok(installationSupport(plan).supported)
    assert.ok(acceptsPreparationRevision(plan, preparationRevision))
    const argv = ['metaharness', 'install', entry.id, '--json']
    assert.notEqual(installationOperationId(argv, preparationRevision), installationOperationId(argv))
    const legacy = { ...plan, resolvedSource: `github:${repository}#${revision}`, details: { ...plan.details, requiredEnvRefs: ['DUCKDB_FILENAME'] } }
    assert.equal(configurationIdentity(tmpdir(), entry.id, plan).recordKey, configurationIdentity(tmpdir(), entry.id, legacy).recordKey)
    assert.ok(!acceptsPreparationRevision({ ...plan, details: { ...plan.details, installedSourceIntegrity: undefined } }, preparationRevision))
  }
  const locator = await installComponent(source.specifier, { type: 'mcp', dryRun: true, fetch: noNetwork, run: noNetwork })
  assert.equal(locator.plan.details.serverName, source.serverName)
  const xml = await installComponent(`github:${repository}?path=.#${revision}`, { type: 'mcp', dryRun: true, fetch: noNetwork, run: noNetwork })
  assert.equal(xml.plan.details.serverName, 'apple-health-xml')
  assert.equal(xml.plan.details.installedSourceIntegrity, undefined)
})

test('Apple Health Elasticsearch prepares independently and migrates only its old database preflight', async () => {
  const { repository, revision } = APPLE_HEALTH_MCP_SOURCE
  const route = APPLE_HEALTH_ELASTICSEARCH
  const target = `github:${repository}?mcp=${route.selector}`
  const expectedTools = ['get_health_summary_es', 'get_statistics_by_type_es', 'get_trend_data_es', 'search_health_records_es', 'search_values_es']
  const optionalSettings = ['ES_HOST', 'ES_INDEX', 'ES_PASSWORD', 'ES_PORT', 'ES_USER']
  const noNetwork = async () => assert.fail('The reviewed Elasticsearch install plan should stay offline')
  const entries = entryIndex.entries.filter(entry => entry.provider === `mcp:${repository}` && entry.sourceName?.endsWith('_es'))
  assert.deepEqual(entries.map(entry => entry.sourceName).sort(), expectedTools)
  for (const entry of entries) {
    const request = entryInstallRequest(entry)
    assert.equal(entry.trust, 'formal')
    assert.equal(request.source, target)
    const { plan } = await installComponent(request.source, { ...request, dryRun: true, entryTrust: entry.trust, fetch: noNetwork, run: noNetwork })
    assert.equal(plan.resolvedSource, route.specifier)
    assert.equal(plan.details.sourceIntegrity, route.sourceIntegrity)
    assert.equal(plan.details.installedSourceIntegrity, undefined)
    assert.equal(plan.details.expectedTool, entry.sourceName)
    assert.deepEqual(configurationFields(plan), optionalSettings.map(name => ({ name, required: false })))
    assert.equal(installationSupport(plan).supported, true)
    assert.equal(acceptsPreparationRevision(plan, appleHealthElasticsearchRevision), true)
    assert.equal(acceptsPreparationRevision({ ...plan, details: { ...plan.details, sourceIntegrity: 'sha256:' + '0'.repeat(64) } }, appleHealthElasticsearchRevision), false)
    const argv = ['metaharness', 'install', entry.id, '--json']
    assert.notEqual(installationOperationId(argv, appleHealthElasticsearchRevision), installationOperationId(argv))
    const old = { ...plan, resolvedSource: `github:${repository}#${revision}`, verification: 'provider-metadata', requiresAllowUnreviewed: true,
      details: { ...plan.details, providerKind: 'github-pypi', envRefs: ['DUCKDB_FILENAME'], requiredEnvRefs: ['DUCKDB_FILENAME'] } }
    assert.equal(isLegacyAppleHealthElasticsearchPlan(old), true)
    assert.equal(isLegacyAppleHealthElasticsearchPlan({ ...old, details: { ...old.details, expectedTool: 'search_values_duckdb' } }), false)
    assert.notEqual(configurationIdentity('/fixture', entry.id, plan).recordKey, configurationIdentity('/fixture', entry.id, old).recordKey)
  }
})

test('the reviewed GWAS and Pathway Commons graph Entries prepare without the shared NCI credential', async () => {
  const prefix = 'mcp:pascalwhoop/medical-mcps/'
  const entries = entryIndex.entries.filter(entry => entry.id.startsWith(prefix + 'gwas_'))
  assert.equal(entries.length, 8)
  const graph = entryIndex.entries.find(entry => entry.id === prefix + 'pathwaycommons_graph')
  assert.ok(graph)
  const revision = '227d13e450e91c38ad225e28229a23b1a15642b3'
  const manifest = '[project]\nname = "medical-mcps"\nversion = "0.1.27"\ndependencies = ["mcp>=1.0.0"]\n\n[project.scripts]\nmedical-mcps = "medical_mcps.http_server:entry_point"\n'
  const fetch = async input => {
    const url = new URL(input)
    if (url.hostname === 'raw.githubusercontent.com' && url.pathname === `/pascalwhoop/medical-mcps/${revision}/pyproject.toml`) return new Response(manifest)
    if (url.hostname === 'api.github.com' && url.pathname === `/repos/pascalwhoop/medical-mcps/git/trees/${revision}`) {
      return Response.json({ tree: [{ path: 'pyproject.toml', type: 'blob' }], truncated: false })
    }
    assert.fail(`Unexpected pinned-source request to ${url.origin}${url.pathname}`)
  }
  const run = async () => assert.fail('Planning the fixed Medical MCPs installation must not start a process')
  for (const entry of [...entries, graph]) {
    const request = entryInstallRequest(entry)
    assert.equal(entry.trust, 'formal')
    const { plan } = await installComponent(request.source, { ...request, dryRun: true, entryTrust: entry.trust, fetch, run })
    assert.equal(plan.details.expectedTool, entry.sourceName)
    assert.deepEqual(configurationFields(plan), [{ name: 'NCI_API_KEY', required: false }])
    assert.equal(installationSupport(plan, { entryId: entry.id }).supported, true)
    const preparationRevision = entry === graph ? medicalMcpsGraphRevision : medicalMcpsGwasRevision
    assert.equal(acceptsPreparationRevision(plan, preparationRevision), true)
    assert.equal(acceptsPreparationRevision({ ...plan, details: { ...plan.details, requiredEnvRefs: undefined } }, preparationRevision), false)
    const isLegacyPlan = entry === graph ? isLegacyMedicalMcpsGraphPlan : isLegacyMedicalMcpsGwasPlan
    const legacy = { ...plan, verification: 'provider-metadata', requiresAllowUnreviewed: true,
      details: { ...plan.details, sourceBuildPolicy: undefined, requiredEnvRefs: undefined } }
    assert.equal(isLegacyPlan(legacy), true)
    if (entry === graph) {
      assert.equal(isLegacyPlan({ ...legacy, details: { ...legacy.details, sourceBuildPolicy: medicalMcpsGwasRevision } }), true)
      assert.equal(acceptsPreparationRevision({ ...plan, details: { ...plan.details, sourceBuildPolicy: medicalMcpsGwasRevision } }, preparationRevision), false)
    }
    assert.equal(isLegacyPlan({ ...legacy, details: { ...legacy.details, expectedTool: 'nci_search_trials' } }), false)
  }
})

test('Protein Data Bank Entries select the pinned stdio provider and accept its preparation from legacy SSE plans', async () => {
  const prefix = 'mcp:dogeplusplus/bio-agents-mcp--protein_data_bank_mcp/'
  const entries = entryIndex.entries.filter(entry => entry.id.startsWith(prefix))
  assert.equal(entries.length, 17)
  const fetch = async () => assert.fail('Planning the fixed stdio source must not fetch from the network')
  const run = async () => assert.fail('Planning the fixed stdio source must not start a process')
  const target = (await loadCatalog()).find(entry => entry.id === PDB_MCP.target)
  assert.deepEqual(target?.verification.runtimeToolNames, entries.map(entry => entry.sourceName).sort())
  for (const entry of entries) {
    const request = entryInstallRequest(entry)
    assert.equal(entry.trust, 'formal')
    assert.equal(request.source, PDB_MCP.target)
    const { plan } = await installComponent(request.source, { ...request, dryRun: true, entryTrust: entry.trust, fetch, run })
    assert.equal(plan.resolvedSource, PDB_MCP.specifier)
    assert.equal(plan.details.expectedTool, entry.sourceName)
    assert.equal(plan.details.installedSourceIntegrity, PDB_MCP.installedSourceIntegrity)
    assert.ok(plan.details.pythonRequirements.includes('mcp==1.30.0'))
    assert.deepEqual(configurationFields(plan), [])
    assert.equal(installationSupport(plan, { entryId: entry.id }).supported, true)
    assert.equal(acceptsPreparationRevision(plan, pdbStdioRevision), true)
    assert.equal(acceptsPreparationRevision({ ...plan, details: { ...plan.details, installedSourceIntegrity: undefined } }, pdbStdioRevision), false)
    const legacy = { ...plan,
      resolvedSource: `github:dogeplusplus/bio-agents-mcp?path=protein_data_bank_mcp#${PDB_MCP.revision}`,
      verification: 'provider-metadata', requiresAllowUnreviewed: true,
      details: { ...plan.details, providerKind: 'github-pypi', transport: 'http', serverName: 'mcp-74a2f3b6',
        packageName: 'protein_data_bank_mcp', version: '0.1.0', bin: 'mcp',
        envRefs: ['PDB_MCP_HOST', 'PDB_MCP_PORT'], requiredArgs: ['endpoint_url'] },
    }
    assert.equal(isLegacyPdbPlan(legacy), true)
    assert.equal(isLegacyPdbPlan({ ...legacy, details: { ...legacy.details, expectedTool: 'configured_other_service' } }), false)
    const argv = ['metaharness', 'install', entry.id, '--json']
    assert.notEqual(installationOperationId(argv, pdbStdioRevision), installationOperationId(argv))
  }
})

test('Taiwan Health tool Entries select the reviewed local build and preserve the deployed HTTP source', async () => {
  const pin = TAIWAN_HEALTH_MCP
  const entries = entryIndex.entries.filter(entry => entry.source.repository === pin.repository && entry.type === 'mcp')
  assert.equal(entries.length, 49)
  const target = (await loadCatalog()).find(entry => entry.id === pin.target)
  assert.deepEqual(target?.verification.runtimeToolNames, entries.map(entry => entry.sourceName).sort())
  const fetch = async () => assert.fail('Planning the fixed stdio component must not fetch upstream files')
  const run = async () => assert.fail('Planning the fixed stdio component must not start a process')
  for (const entry of entries) {
    const request = entryInstallRequest(entry)
    assert.equal(entry.trust, 'formal')
    assert.equal(request.source, pin.target)
    const { plan } = await installComponent(request.source, {
      ...request, dryRun: true, verificationMode: 'installation', entryTrust: entry.trust, fetch, run,
    })
    assert.equal(plan.details.sourceBuildPolicy, pin.buildPolicy)
    const { plan: startup } = await installComponent(request.source, { ...request, dryRun: true, entryTrust: entry.trust, fetch, run })
    assert.equal(startup.details.sourceBuildPolicy, pin.buildPolicy)
    assert.equal(plan.details.expectedTool, entry.sourceName)
    assert.equal(installationSupport(plan, { entryId: entry.id }).status, 'requires-configuration')
    assert.equal(installationSupport(plan, { entryId: entry.id, allowCredentialReferences: true }).supported, true)
    assert.deepEqual(configurationFields(plan), [
      {name:'TAIWAN_HEALTH_DATABASE_URL',required:true}, {name:'TAIWAN_HEALTH_REDIS_URL',required:false},
    ])
    assert.equal(acceptsPreparationRevision(plan, taiwanHealthStdioRevision), true)
    assert.equal(acceptsPreparationRevision({ ...plan, details: { ...plan.details, sourceBuildPolicy: undefined } }, taiwanHealthStdioRevision), false)
    const legacySource = `github:healthymind-tech/taiwan-health-mcp?path=node-server#${pin.revision}`
    const legacy = githubSourcePackagePlan('mcp', legacySource, {
      repository:pin.repository, revision:pin.revision, directory:pin.directory, packageName:pin.packageName,
      version:pin.version, sourceManifest:pin.manifest,
    }, 'npm', '/fixture', undefined)
    legacy.details.expectedTool = entry.sourceName
    assert.equal(legacy.details.transport, 'http')
    assert.deepEqual(legacy.details.requiredArgs, ['endpoint_url'])
    assert.equal(legacy.details.sourceBuildPolicy, undefined)
    assert.equal(isLegacyTaiwanHealthPlan(legacy), true)
    assert.equal(isLegacyTaiwanHealthPlan(plan), false)
    const argv = ['metaharness', 'install', entry.id, '--json']
    assert.notEqual(installationOperationId(argv, taiwanHealthStdioRevision), installationOperationId(argv))
  }
  assert.equal(validTaiwanHealthSetting('TAIWAN_HEALTH_DATABASE_URL','postgresql:///fixture?host=/tmp'), true)
  assert.equal(validTaiwanHealthSetting('TAIWAN_HEALTH_DATABASE_URL','https://example.invalid'), false)
  assert.equal(validTaiwanHealthSetting('TAIWAN_HEALTH_REDIS_URL','rediss://example.invalid/0'), true)
})

test('a pinned npm source with an empty runtime graph can record dependency evidence without a lock', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sage-empty-npm-source-'))
  const subpath = 'npm/fixture'
  const providerPath = join(root, 'provider')
  const manifest = join(providerPath, subpath, 'package.json')
  const sourceManifest = `${subpath}/package.json`
  const plan = {
    type: 'cli', resolvedSource: 'github:fixture/project',
    details: { providerPath, providerKind: 'github-npm', subpath, sourceManifest, sourceEvidence: {}, packageName: 'fixture', version: '1.0.0' },
  }
  const writeManifest = async fields => {
    const body = JSON.stringify({ name: 'fixture', version: '1.0.0', ...fields })
    await writeFile(manifest, body)
    plan.details.sourceEvidence[sourceManifest] = createHash('sha256').update(body).digest('hex')
  }
  try {
    await mkdir(join(providerPath, subpath), { recursive: true })
    await writeManifest({})
    const evidence = []
    const environment = await captureInstallationEnvironment(plan, {dshHome: root}, 'passed', evidence)
    assert.match(environment.dependencyDigest, /^sha256:[a-f0-9]{64}$/)
    assert.equal(JSON.parse(await readFile(evidence[0], 'utf8')).kind, 'npm-dependency-free-source')

    await writeManifest({ dependencies: { example: '1.0.0' } })
    await assert.rejects(captureInstallationEnvironment(plan, {dshHome: root}, 'passed', []), /requires a dependency lock/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ordinary OpenTargets Tool Entries share a wheel and keep distinct selections', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sage-mcp-selection-'))
  try {
    const plans = []
    for (const name of ['get_api_metadata', 'graphql_schema']) {
      const request = entryInstallRequest(entryIndex.entries.find(entry => entry.id === 'mcp:nickzren/opentargets-mcp/' + name))
      const outcome = await installComponent(request.source, {
        ...request, dryRun: true, dshHome: root, verificationMode: 'installation',
        fetch: async url => {
          assert.equal(String(url), 'https://pypi.org/pypi/opentargets-mcp/0.6.0/json')
          return Response.json(metadata)
        },
        run: async argv => {
          const last = argv.at(-1)
          if (last === '--version') return { exitCode: 0, stdout: 'Python 3.12.8', stderr: '' }
          if (last?.includes('sys.executable')) return { exitCode: 0, stdout: process.execPath, stderr: '' }
          assert.ok(last?.includes('sys_tags'))
          return { exitCode: 0, stdout: '["py3-none-any"]', stderr: '' }
        },
      })
      assert.equal(outcome.status, 'planned')
      assert.equal(outcome.plan.details.expectedTool, name)
      assert.deepEqual(outcome.plan.details.requiredEnvRefs, [])
      assert.ok(installationSupport(outcome.plan).supported)
      plans.push(outcome.plan)
    }
    assert.equal(plans[0].details.providerPath, plans[1].details.providerPath)
    assert.equal(plans[0].details.integrity, plans[1].details.integrity)
    const special = entryIndex.entries.find(entry => entry.mcpInventory?.adapter === 'tooluniverse-structured-config-v1')
    const specialRequest = entryInstallRequest(special)
    assert.equal(specialRequest.mcpExpectedTool, undefined)
    assert.equal(specialRequest.mcpToolSelection.adapter, 'tooluniverse-structured-config-v1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reviewed namespace aliases resolve to the exact exposed MCP Tool name', async () => {
  const entry = entryIndex.entries.find(entry => entry.id === 'mcp:dbcls/togomcp/convertid')
  const request = entryInstallRequest(entry)
  const outcome = await installComponent(request.source, {
    ...request, dryRun: true, verificationMode: 'installation',
    sourceFallback: {
      repository: entry.source.repository, revision: entry.source.revision,
      kind: 'python', packageName: 'togo-mcp', version: '2.20.0', bin: 'togo-mcp-local',
    },
    fetch: async () => assert.fail('dry-run fetched source for an already fixed manifest'),
  })
  assert.equal(request.mcpExpectedTool, 'convertId')
  assert.equal(outcome.plan.verification, 'catalog-reviewed')
  assert.equal(outcome.plan.details.expectedTool, 'togoid_convertId')
})

test('TogoMCP KEGG Entries use the upstream stdio opt-in and protocol namespace', async () => {
  const env = 'TOGOMCP_ENABLE_KEGG'
  const original = process.env[env]
  try {
    for (const tool of ['conv', 'find', 'get_entry', 'link', 'pathway_cycles', 'pathway_graph', 'pathway_neighborhood', 'pathway_paths']) {
      const entry = entryIndex.entries.find(row => row.id === `mcp:dbcls/togomcp/${tool}`)
      assert.equal(entry.trust, 'formal')
      assert.equal(entry.install.installability, 'configure')
      const request = entryInstallRequest(entry)
      const options = { ...request, entryTrust: entry.trust, verificationMode: 'startup',
        sourceFallback: { repository: entry.source.repository, revision: entry.source.revision, kind: 'python',
          packageName: 'togo-mcp', version: '2.20.0', bin: 'togo-mcp-local', sourceManifest: 'pyproject.toml',
          sourceEvidence: {'pyproject.toml':'cebf6e02439318417c7cbbebdc970e74e4769ea2cb10eb793672cb3eb9bfdf5f'} },
        fetch: async () => assert.fail('the fixed plan must not fetch source') }
      process.env[env] = 'false'
      const { status, plan, envRefs } = await installComponent(request.source, options)
      assert.equal(status, 'configure')
      assert.deepEqual(envRefs, [env])
      assert.equal(plan.details.expectedTool, 'kegg_' + tool)
      assert.equal(plan.details.serverName, 'togo-mcp-kegg')
      assert.match(plan.details.providerPath, /-kegg$/)
      process.env[env] = ' Yes '
      const configured = await installComponent(request.source, { ...options, dryRun: true })
      assert.equal(configured.status, 'planned')
      assert.notEqual(configured.plan.installability, 'configure')
      assert.equal(configured.plan.requiresAllowUnreviewed, false)
      assert.deepEqual(configured.plan.details.catalogMcpToolAlias,{sourceName:tool,protocolName:'kegg_'+tool})
      assert.equal(acceptsPreparationRevision(configured.plan, 'togo-kegg-reviewed-opt-in'), true)
    }
  } finally {
    if (original === undefined) delete process.env[env]
    else process.env[env] = original
  }
})

test('PancrePal PubMed defaults its three reviewed full-text Entries to the Node download provider', async () => {
  const env = 'FULLTEXT_MODE'
  const original = process.env[env]
  const run = async argv => {
    assert.ok(argv.includes('view') && argv.includes('mcp-pubmed-llm-server@3.0.0'))
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({ version: '3.0.0',
      bin: { 'mcp-pubmed-llm-server': 'dist/index.js' },
      'dist.integrity': 'sha512-CB/UuDJMuv16kN96ugVDJ6KYzG08RpCLji54GYR4iCFMovyhHZuvCcWIAwf3uvX0GZeA0Gtu9IFFzIzTaazjTw==',
    }) }
  }
  try {
    for (const tool of ['pubmed_detect_fulltext', 'pubmed_download_fulltext', 'pubmed_system_status']) {
      const entry = entryIndex.entries.find(row => row.id === `mcp:pancrepal-xiaoyibao/mcp-pubmed-server-pancrpal/${tool}`)
      assert.equal(entry.install.installability, 'ready')
      assert.equal(entry.install.serverName, 'mcp-pubmed-fulltext')
      const request = entryInstallRequest(entry)
      const options = { ...request, entryTrust: entry.trust, allowUnreviewed: true, verificationMode: 'startup', run }
      process.env[env] = 'disabled'
      const outcome = await installComponent(request.source, options)
      assert.equal(outcome.status, 'configure')
      assert.deepEqual(outcome.envRefs, [env])
      assert.equal(outcome.plan.details.serverName, 'mcp-pubmed-fulltext')
      assert.equal(outcome.plan.details.expectedTool, tool)
      assert.match(outcome.plan.details.previousProviderPath, /-fulltext$/)
      assert.match(outcome.plan.details.providerPath, /-fulltext-node-oa-v1$/)
      assert.ok(outcome.plan.details.runtimeDirectory.endsWith(join('runtime', 'mcp', 'mcp-pubmed-fulltext')))
      delete process.env[env]
      const planned = await installComponent(request.source, { ...options, dryRun: true })
      assert.equal(planned.status, 'planned')
      assert.deepEqual(planned.plan.details.envRefs, [env])
      assert.deepEqual(planned.plan.details.requiredEnvRefs, [])
      assert.equal(installationSupport(planned.plan).supported, true)
      const argv = ['metaharness', 'install', entry.id, '--json']
      assert.equal(acceptsPreparationRevision(planned.plan, 'pancrepal-node-fulltext'), true)
      assert.notEqual(installationOperationId(argv, 'pancrepal-node-fulltext'), installationOperationId(argv))
      process.env[env] = 'auto'
      assert.equal(mcpProviderEnvironment(planned.plan)[env], 'auto')
    }
    const entry = entryIndex.entries.find(row => row.id === 'mcp:pancrepal-xiaoyibao/mcp-pubmed-server-pancrpal/pubmed_search')
    const request = entryInstallRequest(entry)
    const ordinary = await installComponent(request.source, { ...request, verificationMode: 'startup', dryRun: true, run })
    assert.equal(ordinary.plan.details.mcpToolOptInEnv, undefined)
    assert.equal(ordinary.plan.details.serverName, 'mcp-pubmed-llm-28487fd5')
    assert.ok(ordinary.plan.details.runtimeDirectory.endsWith(join('runtime', 'mcp', 'mcp-pubmed-llm-28487fd5')))
  } finally {
    if (original === undefined) delete process.env[env]
    else process.env[env] = original
  }
})

test('PancrePal applies the cache contract to numeric PMIDs and actual PDF bytes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pancrepal-pdf-cache-'))
  try {
    const directory = join(home, 'fulltext')
    await mkdir(directory)
    const pmid = '24204232'
    assert.equal(validPubmedIdentifier(pmid), true)
    assert.equal(validPubmedIdentifier('not-a-pmid'), false)
    const pdf = join(directory, pmid + '.pdf')
    await writeFile(pdf, '<html>Article landing page</html>')
    assert.deepEqual(readPancrePalPdfCache(directory, pmid, 60_000), { cached: false })
    const bytes = '%PDF-1.4 test fixture'
    await writeFile(pdf, bytes)
    const cached = readPancrePalPdfCache(directory, pmid, 60_000)
    assert.equal(cached.cached, true)
    assert.equal(cached.fileSize, Buffer.byteLength(bytes))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Medical Terminologies MCP gates only the six SNOMED Entries and keeps the standard provider', async () => {
  const { env, urlEnv, packageName, version, integrity } = MEDICAL_TERMINOLOGIES_SNOMED
  const original = { [env]: process.env[env], [urlEnv]: process.env[urlEnv] }
  const run = async argv => {
    assert.ok(argv.includes('view') && argv.includes(packageName + '@' + version))
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({
      version, bin: { [packageName]: 'dist/index.js' }, 'dist.integrity': integrity,
    }) }
  }
  const find = name => entryIndex.entries.find(entry => entry.id === 'mcp:sidneybissoli/medical-terminologies-mcp/' + name)
  const options = { run, verificationMode: 'startup', allowUnreviewed: true }
  const resolve = (name, overrides = {}) => {
    const entry = find(name)
    const request = entryInstallRequest(entry)
    return installComponent(request.source, { ...request, ...options, ...overrides, entryTrust: entry.trust })
  }
  try {
    const tools = ['map_snomed_to_icd10', 'snomed_search', 'snomed_concept', 'snomed_hierarchy', 'snomed_descriptions', 'snomed_ecl']
    process.env[env] = 'True'
    delete process.env[urlEnv]
    for (const tool of tools) {
      assert.equal(find(tool).install.installability, 'configure')
      assert.equal(find(tool).trust, 'formal')
      const outcome = await resolve(tool)
      assert.equal(outcome.status, 'configure')
      assert.deepEqual(new Set(outcome.envRefs), new Set([env, urlEnv]))
      assert.equal(outcome.plan.details.expectedTool, tool)
      assert.equal(outcome.plan.details.serverName, 'medical-terminologies-snomed')
      assert.match(outcome.plan.details.providerPath, /-snomed$/)
      assert.ok(outcome.plan.details.envRefs.includes('SNOMED_LANGUAGE'))
    }
    process.env[env] = 'true'
    for (const value of ['file:///tmp/snowstorm', 'https:example.test', 'https://user:pass@example.test', 'https://example.test/?token=demo', 'https://example.test/\n']) {
      process.env[urlEnv] = value
      const outcome = await resolve(tools[0])
      assert.equal(outcome.status, 'configure')
      assert.deepEqual(outcome.envRefs, [urlEnv])
      assert.ok(!JSON.stringify(outcome).includes(value))
    }
    process.env[urlEnv] = 'http://127.0.0.1:8080/snowstorm/snomed-ct'
    const configured = await resolve(tools[0], { dryRun: true })
    assert.equal(configured.status, 'planned')
    assert.notEqual(configured.plan.installability, 'configure')
    assert.equal(configured.plan.verification, 'catalog-reviewed')
    assert.equal(acceptsPreparationRevision(configured.plan, 'medical-terminologies-snomed-reviewed-lock'), true)
    assert.equal(acceptsPreparationRevision({ ...configured.plan, details: { ...configured.plan.details, lockFileSha256: undefined } },
      'medical-terminologies-snomed-reviewed-lock'), false)
    let saved
    const componentConfiguration = createComponentConfiguration({ root: tmpdir(), provider: {
      readRecord: async () => saved,
      modifyRecord: async (_key, update) => { saved = update(saved) },
    } })
    const entryId = find(tools[0]).id
    const { digest } = await componentConfiguration.describe(entryId, configured.plan)
    await assert.rejects(componentConfiguration.save(entryId, configured.plan, { digest, values: { [env]: 'false', [urlEnv]: process.env[urlEnv] } }),
      /Set ENABLE_SNOMED_TOOLS to true/)
    await assert.rejects(componentConfiguration.save(entryId, configured.plan, { digest, values: { [env]: 'true', [urlEnv]: 'https://user:pass@example.test' } }),
      /Snowstorm HTTP/)
    assert.equal(saved, undefined)
    const settings = await componentConfiguration.save(entryId, configured.plan, { digest, values: { [env]: 'true', [urlEnv]: process.env[urlEnv] } })
    assert.equal(settings.ready, true)
    const ordinary = await resolve('atc_classify', { dryRun: true })
    assert.equal(ordinary.plan.details.mcpToolOptInEnv, undefined)
    assert.notEqual(ordinary.plan.details.serverName, configured.plan.details.serverName)
    assert.notEqual(ordinary.plan.details.providerPath, configured.plan.details.providerPath)
    delete process.env[env]
    delete process.env[urlEnv]
    const filesOnly = await resolve(tools[0], { verificationMode: 'installation', dryRun: true })
    assert.notEqual(filesOnly.plan.installability, 'configure')
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('Paper Search retains wheel diagnostics and resolves IEEE and ACM catalog IDs to the fixed source', async () => {
  for (const tool of ['download_ieee', 'read_ieee_paper', 'search_ieee']) {
    const entry = entryIndex.entries.find(row => row.id === `mcp:openags/paper-search-mcp/${tool}`)
    assert.equal(entryIndexResult(entry).installability, entry.trust === 'formal' ? 'ready' : 'inspect')
    const request = entryInstallRequest(entry)
    assert.equal(request.source, PAPER_SEARCH_ACM_TARGET)
    assert.equal(request.mcpExpectedTool, tool)
    const outcome = await installComponent('pypi:paper-search-mcp@0.1.4?entrypoint=paper-search-mcp', {
      type: 'mcp', mcpExpectedTool: tool, dryRun: true,
      fetch: async () => new Response(JSON.stringify({ info: { version: '0.1.4' }, urls: [{
        filename: 'paper_search_mcp-0.1.4-py3-none-any.whl', packagetype: 'bdist_wheel',
        url: 'https://files.pythonhosted.org/paper_search_mcp-0.1.4-py3-none-any.whl',
        digests: { sha256: '3942b91391093d6b818ac3e15878adc80cb72a7c61c33152c1e57e5eefee6676' },
      }] })) })
    assert.equal(outcome.plan.installability, 'unsupported')
    assert.match(outcome.plan.details.unsupportedReason, new RegExp(`${tool} as a stub`))
  }
  const acm = entryIndex.entries.find(entry => entry.id === 'mcp:openags/paper-search-mcp/search_acm')
  assert.match(reviewedInactiveMcpTool(acm.source.repository, acm.source.revision, acm.sourceName), /search_acm as a stub/)
  assert.equal(entryIndexResult(acm).installability, 'ready')
  assert.equal(entryIndexResult(acm).metadata.unsupportedReason, undefined)
  assert.equal(acm.trust, 'formal')
  assert.equal(entryInstallRequest(acm).source, PAPER_SEARCH_ACM_TARGET)
  assert.equal(entryInstallRequest(acm).mcpExpectedTool, 'search_acm')
})

test('Research Workflow Assistant tools use their own pinned subpackage instead of a sibling catalog filename', async () => {
  const published = {
    'crossref-server/check_doi': '1cad0f1698a8',
    'europe-pmc-server/draft_europepmc_search': 'fcb23336c199',
    'openalex-server/draft_openalex_search': '44b03787d0b7',
    'pubmed-server/build_search_query': '7e4a098e4150',
    'semantic-scholar-server/draft_semantic_scholar_search': 'ae1e8fc81ca5',
    'zotero-local-server/bbt_auto_pin': 'af6684bb1d76',
    'zotero-server/add_item': '1fa105daab04',
  }
  for (const [tool, suffix] of Object.entries(published)) {
    const entry = entryIndex.entries.find(row => row.id === `mcp:intersect-collaborations-llc/research-workflow-assistant--${tool}`)
    assert.ok(entryInstallRequest(entry).source.endsWith(`?mcp=mcp-${suffix}`))
  }
  const repository = 'Intersect-Collaborations-LLC/research-workflow-assistant'
  const revision = '51dcaa8a22b8ee54cdcc864a7d3e92d63f2c4a1d'
  const source = `https://github.com/${repository}`
  const componentId = 'mcp:pypi:crossref-server'
  const digest = 'sha256:' + 'a'.repeat(64)
  const historicalFilename = createHash('sha256').update(`${repository}:${componentId}`).digest('hex').slice(0, 12)
  const prefix = 'intersect-collaborations-llc__research-workflow-assistant__mcp-'
  const catalog = JSON.parse(await readFile(new URL('../../dist/indexes/catalog-index.json', import.meta.url), 'utf8'))
  const documents = catalog.entries.filter(document => [`${prefix}1cad0f1698a8.yml`, `${prefix}59bf9c5cccb5.yml`].includes(document.file))
    .map(document => document.file.endsWith('59bf9c5cccb5.yml') ? { ...document, file: `${prefix}${historicalFilename}.yml` } : document)
  const inventory = { artifact: 'dsh-med-component-inventory', schema_version: 8, repositories: [{ repository, source, revision,
    components: { skill: [], cli: [], 'dsh-plugin': [], mcp: [{ type: 'mcp', distribution: 'crossref-server', component_id: componentId,
      evidence: ['mcp-servers/crossref-server/pyproject.toml'], tool_inventory: { observed_tool_count: 1, tool_names: ['check_doi'] },
    }] },
  }] }
  const rebuilt = buildEntryIndex(inventory, { source: 'data/plugins', schema_version: 1, source_digest: digest, entries: documents }, {
    artifact: 'dsh-med-candidate-index', repositories: [],
  }, digest)
  assert.equal(rebuilt.entries[0].trust, 'formal')
  assert.ok(rebuilt.entries[0].install.source.endsWith('?mcp=mcp-1cad0f1698a8'))
})


test('the fixed DeepCell plan keeps shared source without selecting the incompatible sibling distribution', async () => {
  const entry = entryIndex.entries.find(row => row.id === 'mcp:lynnlangit/precision-medicine-mcp--mcp-deepcell/segment_cells')
  const request = entryInstallRequest(entry)
  const plan = githubSourcePackagePlan('mcp', request.source, {
    repository: entry.source.repository, revision: entry.source.revision, kind: 'python',
    packageName: 'mcp-deepcell', version: '0.2.0', directory: 'servers/mcp-deepcell', localUnits: ['shared'],
  }, 'python', tmpdir(), undefined)
  assert.equal(plan.revision, entry.source.revision)
  assert.equal(plan.installability, undefined)
  assert.equal(plan.details.pythonModule, 'mcp_deepcell.__main__')
  assert.ok(plan.details.sourcePaths.includes('shared'))
  assert.ok(!plan.details.localUnits?.includes('shared'))
})

test('optional Creator fields keep the previous record key and required fields still gate preparation', async () => {
  const legacy = {
    type: 'mcp', resolvedSource: 'pypi:reports@1.0.0',
    details: { providerPath: '/fixture/provider', providerKind: 'pypi', transport: 'stdio', version: '1.0.0',
      integrity: 'sha256:' + 'a'.repeat(64), expectedTool: 'get_metadata', envRefs: ['REPORTS_API_KEY', 'REPORTS_URL'] },
  }
  const optional = { ...legacy, details: { ...legacy.details, requiredEnvRefs: [] } }
  const mixed = { ...legacy, details: { ...legacy.details, requiredEnvRefs: ['REPORTS_API_KEY'] } }
  const entry = 'mcp:example/reports/get_metadata'
  const legacyIdentity = configurationIdentity(process.cwd(), entry, legacy)
  const optionalIdentity = configurationIdentity(process.cwd(), entry, optional)
  assert.equal(optionalIdentity.recordKey, legacyIdentity.recordKey)
  assert.ok(optionalIdentity.fields.every(field => !field.required))
  assert.ok(installationSupport(legacy).supported)
  assert.deepEqual(installationSupport(mixed).required, ['REPORTS_API_KEY'])
  assert.ok(installationSupport(optional).supported)
  let connected = false
  const ctx = { get: () => undefined, logger: {}, tools: {} }
  await connectConfiguredMcp(ctx, { transport: 'stdio' }, optionalIdentity, async (_ctx, config) => {
    assert.equal(config.env, undefined)
    connected = true
  })
  assert.ok(connected)
  await assert.rejects(
    connectConfiguredMcp(ctx, { transport: 'stdio' }, configurationIdentity(process.cwd(), entry, mixed),
      async () => assert.fail('required credentials were skipped')),
    { code: 'MCP_CONFIGURATION_REQUIRED' },
  )
})

test('Creator imports only fixed Python proxy references and resolves them on connect', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sage-mcp-python-proxy-'))
  const previousNoProxy = process.env.NO_PROXY
  const previousLowercase = process.env.no_proxy
  try {
    const id = 'mcp:example/reports/get_metadata'
    const home = await prepareMcpHome(root, id)
    const command = join(home, 'python')
    const installedPath = join(home, 'cordis.patch.yml')
    const installationId = 'mcp-' + 'a'.repeat(24)
    const receiptDirectory = join(home, 'dsh-med', 'receipts')
    const plan = {
      type: 'mcp', resolvedSource: 'pypi:reports@1.0.0', verification: 'catalog-reviewed',
      details: { serverName: 'reports', providerKind: 'pypi', transport: 'stdio', expectedTool: 'get_metadata',
        envRefs: ['REPORTS_API_KEY'], requiredEnvRefs: [] },
    }
    const outcome = { status: 'installed', plan, installationId, installedPath }
    const { block } = mcpManagedBlock(plan, { command, args: [], tools: [] })
    await mkdir(receiptDirectory, { recursive: true })
    await writeFile(join(receiptDirectory, installationId + '.json'), JSON.stringify({ schemaVersion: 2, ...outcome }))
    await writeFile(command, 'fixture')
    await writeFile(installedPath, block)
    const snapshot = await snapshotMcp(root, id, outcome)
    assert.equal(snapshot.pythonNoProxy, true)
    assert.deepEqual(snapshot.config.env, {})
    assert.deepEqual(snapshot.tools, ['get_metadata'])

    delete process.env.no_proxy
    process.env.NO_PROXY = 'localhost, [::1], example.org:8443'
    const ctx = { effect() {}, tools: { register: () => () => {}, guard() {} } }
    const selected = 'mcp__reports__get_metadata'
    const connected = await connectSelectedMcp(ctx, snapshot.config, [selected], async (scope, config) => {
      const noProxy = 'localhost, ::1, example.org:8443'
      assert.deepEqual(config.env, { NO_PROXY: noProxy, no_proxy: noProxy, FASTMCP_CHECK_FOR_UPDATES: 'off' })
      assert.deepEqual(snapshot.config.env, {})
      scope.tools.register({ name: selected })
    }, { pythonNoProxy: snapshot.pythonNoProxy })
    assert.deepEqual(connected.available(), [selected])

    const tampered = block.replace('process.env.REPORTS_API_KEY === undefined', 'process.env.PATH === undefined')
    assert.notEqual(tampered, block)
    await writeFile(installedPath, tampered)
    await assert.rejects(snapshotMcp(root, id, outcome), /Only exact native environment references are supported/)
    await writeFile(installedPath, block.replace('process.env.NO_PROXY ??', 'process.env.PATH ??'))
    await assert.rejects(snapshotMcp(root, id, outcome), /Only exact native environment references are supported/)
  } finally {
    if (previousNoProxy === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = previousNoProxy
    if (previousLowercase === undefined) delete process.env.no_proxy
    else process.env.no_proxy = previousLowercase
    await rm(root, { recursive: true, force: true })
  }
})

test('Creator imports a locked scoped npm MCP and freezes a large JavaScript entrypoint', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sage-mcp-npm-'))
  try {
    const id = 'mcp:example/reports/get_metadata'
    const home = await prepareMcpHome(root, id)
    const providerPath = join(home, 'provider')
    const packageDirectory = join(providerPath, 'node_modules', '@example', 'reports', 'dist')
    const entrypoint = join(packageDirectory, 'main.js')
    const installedPath = join(home, 'cordis.patch.yml')
    const installationId = 'mcp-' + 'b'.repeat(24)
    const receiptDirectory = join(home, 'dsh-med', 'receipts')
    const receiptPath = join(receiptDirectory, installationId + '.json')
    const lock = '{"lockfileVersion":3}\n'
    const entrypointBytes = Buffer.alloc(5 * 1024 * 1024, ' ')
    const details = {
      serverName: 'reports', providerKind: 'npm', transport: 'stdio', expectedTool: 'get_metadata',
      providerPath, bin: 'reports', binEntrypoint: 'dist/main.js', packageName: '@example/reports', version: '1.0.0',
      integrity: 'sha512-'+'a'.repeat(86)+'==', lockFileSha256: 'sha256:'+createHash('sha256').update(lock).digest('hex'),
    }
    const plan = { type: 'mcp', resolvedSource: 'npm:@example/reports@1.0.0?bin=reports', verification: 'catalog-reviewed', details }
    const outcome = { status: 'installed', plan, installationId, installedPath }
    await mkdir(receiptDirectory, { recursive: true })
    await mkdir(packageDirectory, { recursive: true })
    await writeFile(receiptPath, JSON.stringify({ schemaVersion: 2, ...outcome }))
    await writeFile(entrypoint, entrypointBytes)
    await writeFile(join(providerPath, 'package-lock.json'), lock)
    await writeFile(join(providerPath, 'dsh-med-receipt.json'), JSON.stringify({
      kind: 'npm-mcp', packageName: details.packageName, version: details.version,
      integrity: details.integrity, lockFileSha256: details.lockFileSha256, lockIntegrity: 'sha256:'+'c'.repeat(64),
    }))
    const patch = args => mcpManagedBlock(plan, { command: process.execPath, args, tools: [] }).block
    await writeFile(installedPath, patch([entrypoint]))
    const snapshot = await snapshotMcp(root, id, outcome)
    assert.deepEqual(snapshot.tools, ['get_metadata'])
    assert.equal(snapshot.artifacts.find(artifact => artifact.path === entrypoint)?.sha256,
      createHash('sha256').update(entrypointBytes).digest('hex'))
    assert.ok(!installationSupport({ ...plan, details: { ...details, lockFileSha256: undefined } }).supported)

    const reviewedGraph = { ...outcome, plan: { ...plan, details: { ...details, lockIntegrity: 'sha256:'+'d'.repeat(64) } } }
    await writeFile(receiptPath, JSON.stringify({ schemaVersion: 2, ...reviewedGraph }))
    await assert.rejects(snapshotMcp(root, id, reviewedGraph), /npm MCP provider receipt changed/)
    await writeFile(receiptPath, JSON.stringify({ schemaVersion: 2, ...outcome }))

    await writeFile(installedPath, patch(['--require', entrypoint]))
    await assert.rejects(snapshotMcp(root, id, outcome), /npm MCP must launch the pinned owned entrypoint/)
    await writeFile(installedPath, patch([entrypoint]))
    await writeFile(join(providerPath, 'package-lock.json'), '{}')
    await assert.rejects(snapshotMcp(root, id, outcome), /lock differs from its reviewed digest/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Creator imports the pinned GitHub Node launcher, source evidence and installed dependency lock', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sage-github-npm-creator-'))
  const sha256 = value => createHash('sha256').update(value).digest('hex')
  try {
    const id = 'mcp:example/reports/get_metadata'
    const home = await prepareMcpHome(root, id)
    const providerPath = join(home, 'dsh-med', 'providers', 'mcp', 'reports')
    const work = join(providerPath, 'packages', 'reports')
    const installedPath = join(home, 'cordis.patch.yml')
    const installationId = 'mcp-' + 'b'.repeat(24)
    const receiptDirectory = join(home, 'dsh-med', 'receipts')
    const sourceManifest = 'packages/reports/package.json'
    const manifest = '{"name":"@example/reports","version":"1.0.0","dependencies":{"tsx":"4.20.5"}}\n'
    const entrypointText = '// reviewed TypeScript source\n'
    const entrypoint = join(work, 'server.ts')
    const installedLock = join(work, 'node_modules', '.package-lock.json')
    const tsx = join(work, 'node_modules', 'tsx')
    const loader = join(tsx, 'dist', 'loader.mjs')
    await mkdir(dirname(loader), { recursive: true })
    await mkdir(receiptDirectory, { recursive: true })
    await writeFile(join(tsx, 'package.json'), '{"version":"4.20.5"}\n')
    await writeFile(loader, '// tsx loader fixture\n')
    await writeFile(entrypoint, entrypointText)
    await writeFile(join(work, 'package.json'), manifest)
    await writeFile(installedLock, '{"lockfileVersion":3}\n')
    const revision = 'a'.repeat(40)
    const details = { providerPath, serverName: 'reports', providerKind: 'github-npm', transport: 'stdio',
      repository: 'https://github.com/example/reports', packageName: '@example/reports', version: '1.0.0', bin: 'reports',
      expectedTool: 'get_metadata', subpath: 'packages/reports', sourceManifest, binEntrypoint: 'server.ts',
      sourceEvidence: { [sourceManifest]: sha256(manifest), 'packages/reports/server.ts': sha256(entrypointText) },
      nodeRuntime: 'tsx', nodeRuntimeVersion: '4.20.5' }
    const plan = { type: 'mcp', resolvedSource: `github:example/reports?path=packages%2Freports#${revision}`, revision,
      verification: 'catalog-reviewed', requiresAllowUnreviewed: false, details }
    const provider = { schemaVersion: 1, kind: 'github-npm-mcp', repository: details.repository, revision, bin: details.bin,
      packageName: details.packageName, version: details.version, nodeRuntime: details.nodeRuntime,
      nodeRuntimeVersion: details.nodeRuntimeVersion, sourceEvidence: details.sourceEvidence }
    await writeFile(join(providerPath, 'dsh-med-receipt.json'), JSON.stringify(provider))
    const args = ['--import', pathToFileURL(loader).href, entrypoint]
    const patch = mcpManagedBlock(plan, { command: process.execPath, args, tools: [] }).block
    details.managedBlockSha256 = sha256(patch.trimEnd())
    const outcome = { status: 'installed', plan, installationId, installedPath }
    await writeFile(installedPath, patch)
    await writeFile(join(receiptDirectory, installationId + '.json'), JSON.stringify({ schemaVersion: 2, ...outcome }))
    assert.ok(installationSupport(plan).supported)
    assert.equal(installationSupport({ ...plan, requiresAllowUnreviewed: true }).supported, false)
    assert.equal(installationSupport({ ...plan, details: { ...details, subpath: 'packages/../reports' } }).supported, false)
    const snapshot = await snapshotMcp(root, id, outcome)
    assert.deepEqual(snapshot.config.args, args)
    assert.deepEqual(snapshot.tools, ['get_metadata'])
    await verifyMcpArtifacts([snapshot])
    await writeFile(installedLock, '{}\n')
    await assert.rejects(verifyMcpArtifacts([snapshot]), /artifact changed/)
    await writeFile(entrypoint, '// modified file\n')
    await assert.rejects(snapshotMcp(root, id, outcome), /source differs from the pinned evidence/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Creator binds a reviewed GitHub Python MCP from its native isolated receipt', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sage-github-python-creator-'))
  try {
    const id = 'mcp:example/reports/get_metadata'
    const home = await prepareMcpHome(root, id)
    const providerPath = join(home, 'dsh-med', 'providers', 'mcp', 'reports')
    const venv = join(providerPath, 'venv')
    const pythonDirectory = join(venv, process.platform === 'win32' ? 'Scripts' : 'bin')
    const command = join(pythonDirectory, process.platform === 'win32' ? 'python.exe' : 'python')
    const venvConfig = join(venv, 'pyvenv.cfg')
    const nativeReceipt = join(providerPath, 'dsh-med-receipt.json')
    const installationId = 'mcp-' + 'b'.repeat(24)
    const installedPath = join(home, 'cordis.patch.yml')
    const receiptDirectory = join(home, 'dsh-med', 'receipts')
    const revision = 'a'.repeat(40)
    const details = {providerPath, serverName: 'reports', providerKind: 'github-pypi', transport: 'stdio',
      expectedTool: 'get_metadata', repository: 'https://github.com/example/reports',
      packageName: 'reports', version: '1.0.0', envRefs: ['REPORTS_API_KEY'], requiredEnvRefs: []}
    const plan = {type: 'mcp', resolvedSource: `github:example/reports?path=server#${revision}`, revision,
      verification: 'catalog-reviewed', requiresAllowUnreviewed: false, details}
    const args = ['-I', '-c', 'import reports\nreports.main()']
    const patch = mcpManagedBlock(plan, {command, args, tools: []}).block
    details.managedBlockSha256 = createHash('sha256').update(patch.trimEnd()).digest('hex')
    const outcome = {status: 'installed', plan, installationId, installedPath}
    const provider = {schemaVersion: 1, kind: 'github-pypi-mcp', repository: details.repository,
      packageName: details.packageName, version: details.version, revision,
      dependencyContractProof: {declarationsPreserved: true, pipCheckPassed: true}}
    await mkdir(pythonDirectory, {recursive: true})
    await mkdir(receiptDirectory, {recursive: true})
    await writeFile(command, 'python interpreter fixture\n')
    await writeFile(venvConfig, 'include-system-site-packages = false\n')
    await writeFile(nativeReceipt, JSON.stringify(provider))
    await writeFile(installedPath, patch)
    await writeFile(join(receiptDirectory, installationId + '.json'), JSON.stringify({schemaVersion: 2, ...outcome}))

    assert.ok(installationSupport(plan).supported)
    assert.equal(installationSupport({...plan, revision: 'c'.repeat(40)}).supported, false)
    assert.equal(installationSupport({...plan, requiresAllowUnreviewed: true}).supported, false)
    const snapshot = await snapshotMcp(root, id, outcome)
    assert.deepEqual(snapshot.tools, ['get_metadata'])
    assert.deepEqual(snapshot.config.args, args)
    assert.deepEqual(snapshot.credentials.fields, [{name: 'REPORTS_API_KEY', required: false}])
    assert.equal(snapshot.pythonNoProxy, true)
    await verifyMcpArtifacts([snapshot])

    await writeFile(venvConfig, 'include-system-site-packages = true\n')
    await assert.rejects(verifyMcpArtifacts([snapshot]), /artifact changed/)
    await writeFile(installedPath, patch.replace('reports.main()', 'reports.other()'))
    await assert.rejects(snapshotMcp(root, id, outcome), /patch differs from its native installation receipt/)
    await writeFile(installedPath, patch)
    await writeFile(nativeReceipt, JSON.stringify({...provider, version: '2.0.0'}))
    await assert.rejects(snapshotMcp(root, id, outcome), /provider receipt differs/)
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})

test('Creator binds a reviewed source-only Python MCP and verifies the raw source tree', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sage-creator-raw-source-'))
  try {
    const entryId = 'mcp:example/trials/list_trials'
    const home = await prepareMcpHome(root, entryId)
    const providerPath = join(home, 'dsh-med', 'providers', 'mcp', 'trials')
    const sourceRoot = join(providerPath, 'source')
    const sourceDirectory = join(sourceRoot, 'service')
    const workingDirectory = join(home, 'dsh-med', 'mcp-work', 'trials')
    const venv = join(providerPath, 'venv')
    const command = process.platform === 'win32' ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python')
    await mkdir(sourceDirectory, { recursive: true })
    await mkdir(dirname(command), { recursive: true })
    await writeFile(command, 'Python interpreter fixture\n')
    await writeFile(join(venv, 'pyvenv.cfg'), 'include-system-site-packages = false\n')
    await writeFile(join(sourceDirectory, 'server.py'), '# Fixed source-only MCP fixture\n')
    const integrity = await providerTreeIntegrity(sourceRoot)
    const revision = 'a'.repeat(40)
    const details = {
      providerKind: 'github-python', transport: 'stdio', serverName: 'trials', providerPath,
      repository: 'https://github.com/example/trials', sourceIntegrity: integrity, expectedTool: 'list_trials',
      pythonPath: 'service', pythonModule: 'server', pythonObject: 'mcp', pythonRequirements: ['fastmcp==2.14.3'],
    }
    const destination = join(home, 'cordis.patch.yml')
    const plan = { type: 'mcp', resolvedSource: `github:example/trials?path=service#${revision}`, revision, destination,
      verification: 'catalog-reviewed', requiresAllowUnreviewed: false, details }
    const args = ['-B', '-c', '# Launcher fixture', sourceDirectory, workingDirectory, 'server', 'mcp']
    const { block } = mcpManagedBlock(plan, { command, args, tools: ['list_trials'] })
    details.managedBlockSha256 = createHash('sha256').update(block.trimEnd()).digest('hex')
    await writeFile(destination, block)
    await writeFile(join(providerPath,'dsh-med-receipt.json'), JSON.stringify({ schemaVersion: 1,kind: 'github-python-mcp',
      repository: details.repository,revision,sourceIntegrity: integrity,pythonRequirements: details.pythonRequirements,
      module: 'server',object: 'mcp',tools: [],treeIntegrity: `sha256:${'f'.repeat(64)}` }))
    const installationId = await writeReceipt(home, plan, destination)
    const outcome = { status: 'installed', installationId, installedPath: destination, plan }

    assert.equal(installationSupport(plan).supported,true)
    assert.equal(installationSupport({ ...plan, requiresAllowUnreviewed: true }).supported,false)
    assert.equal(installationSupport({ ...plan, details: { ...details,pythonPath: '..' } }).supported,false)
    const snapshot = await snapshotMcp(root,entryId,outcome)
    assert.deepEqual(snapshot.sourceTree, { root: sourceRoot, integrity })
    assert.deepEqual(snapshot.tools, ['list_trials'])
    assert.deepEqual(snapshot.config.args, args)
    assert.equal(snapshot.startupVerified, false)
    await verifyMcpArtifacts([snapshot])
    await writeFile(join(sourceDirectory, 'added.py'), '# New unpinned source\n')
    await assert.rejects(verifyMcpArtifacts([snapshot]), { code: 'MCP_SOURCE_CHANGED' })
    await assert.rejects(snapshotMcp(root,entryId,outcome), /Pinned MCP source tree changed/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Creator state scans accept native virtualenv links without accepting linked state or cache roots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sage-creator-cache-'))
  try {
    const state = join(root, 'ecosystem-state')
    const nativePackageCache = join(state, 'component-homes')
    const venv = join(nativePackageCache, 'fixture', 'venv')
    const library = join(venv, 'lib')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(library, {recursive: true})
    await symlink(library, join(venv, 'lib64'), linkType)
    await assert.rejects(scanLinks(state), /cannot contain symlinks or junctions/)
    await scanLinks(state, {nativePackageCache})

    const invalidState = join(state, 'unsafe-state')
    await symlink(library, invalidState, linkType)
    await assert.rejects(scanLinks(state, {nativePackageCache}), /cannot contain symlinks or junctions/)
    await rm(invalidState, {force: true})
    await rm(nativePackageCache, {recursive: true, force: true})
    await symlink(root, nativePackageCache, linkType)
    await assert.rejects(scanLinks(state, {nativePackageCache}), /cannot contain symlinks or junctions/)
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})

test('Deep Research binds the selected tool to its configured loopback MCP endpoint', async () => {
  const source = DEEP_RESEARCH_MCP
  const endpoint = 'http://127.0.0.1:3100/api/mcp'
  const invalid = ['http://127.0.0.1:3100/', 'http://127.0.0.1:3100/api/mcp?token=x',
    'http://127.0.0.1:3100/api/mcp#ref', 'http://user@127.0.0.1:3100/api/mcp',
    'http://127.0.0.1:65536/api/mcp', 'http://10.0.0.10:3100/api/mcp', 'https://example.test/api/mcp']
  const savedEnv = process.env[source.endpointEnv]
  const offline = async () => assert.fail('Deep Research planning must not contact the service')
  const home = await mkdtemp(join(tmpdir(), 'sage-deep-research-plan-'))
  try {
    delete process.env[source.endpointEnv]
    const entries = entryIndex.entries.filter(entry => entry.id.startsWith('mcp:u14app/deep-research/'))
    assert.equal(entries.length, 5)
    for (const entry of entries) {
      const options = {...entryInstallRequest(entry), dshHome: home, entryTrust: 'formal', fetch: offline, run: offline}
      const preflight = await installComponent(source.target, {...options, verificationMode: 'installation', dryRun: true})
      const {plan} = preflight
      assert.equal(isDeepResearchLoopbackPlan(plan), true)
      assert.equal(acceptsPreparationRevision(plan, deepResearchLoopbackRevision), true)
      assert.equal(plan.details.url, undefined)
      assert.equal(plan.details.expectedTool, entry.sourceName)
      assert.equal(plan.installability, undefined)
      const adapter = installationSupport(plan, {entryId: entry.id})
      assert.deepEqual(adapter.required, [source.endpointEnv])
      assert.equal(adapter.configurable, true)
      assert.equal(installationSupport(plan, {allowCredentialReferences: true}).supported, true)
      const missing = await installComponent(source.target, {...options, verificationMode: 'installation'})
      assert.equal(missing.status, 'configure')

      process.env[source.endpointEnv] = endpoint
      const valid = await installComponent(source.target, {...options, dryRun: true})
      assert.equal(valid.plan.details.url, endpoint)
      assert.equal(valid.plan.details.expectedTool, entry.sourceName)
      delete process.env[source.endpointEnv]
    }

    assert.equal(deepResearchLoopbackUrl('http://[::1]:3100/api/mcp'), 'http://[::1]:3100/api/mcp')
    const binding = {recordKey: 'test', fields: [{name: source.endpointEnv, required: true}], endpointField: source.endpointEnv}
    const connected = []
    let current = endpoint
    const ctx = {get: () => ({readRecord: async () => ({kind: 'api-key', env: {[source.endpointEnv]: current}})})}
    const config = {serverName: source.serverName, transport: 'streamable-http'}
    const connect = async (_ctx, target) => connected.push(target)
    await connectConfiguredMcp(ctx, config, binding, connect)
    assert.deepEqual(connected, [{...config, url: endpoint}])
    for (const value of invalid) {
      current = value
      assert.equal(deepResearchLoopbackUrl(value), undefined)
      await assert.rejects(connectConfiguredMcp(ctx, config, binding, connect), {code: 'MCP_CONFIGURATION_REQUIRED'})
    }
    assert.equal(connected.length, 1)
    await assert.rejects(stat(join(home, 'cordis.patch.yml')), {code: 'ENOENT'})
  } finally {
    if (savedEnv === undefined) delete process.env[source.endpointEnv]
    else process.env[source.endpointEnv] = savedEnv
    await rm(home, {recursive: true, force: true})
  }
})

test('Creator binds only the reviewed credential-free HTTPS MCP endpoint and selected tool', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sage-remote-mcp-creator-'))
  try {
    const id = 'mcp:example/remote/get_metadata'
    const home = await prepareMcpHome(root, id)
    const installedPath = join(home, 'cordis.patch.yml')
    const installationId = 'mcp-' + 'd'.repeat(24)
    const receiptDirectory = join(home, 'dsh-med', 'receipts')
    const receiptPath = join(receiptDirectory, installationId + '.json')
    const details = {serverName: 'reports', providerKind: 'remote', transport: 'streamable-http',
      url: 'https://reports.example.org/mcp', expectedTool: 'get_metadata'}
    const plan = {type: 'mcp', resolvedSource: 'mcp+' + details.url, verification: 'catalog-reviewed',
      requiresAllowUnreviewed: false, details}
    const patch = mcpManagedBlock(plan, {args: [], tools: []}).block
    details.managedBlockSha256 = createHash('sha256').update(patch.trimEnd()).digest('hex')
    const outcome = {status: 'installed', plan, installationId, installedPath}
    const writeReceipt = () => writeFile(receiptPath, JSON.stringify({schemaVersion: 2, ...outcome}))
    await mkdir(receiptDirectory, {recursive: true})
    await writeFile(installedPath, patch)
    await writeReceipt()

    assert.ok(installationSupport(plan).supported)
    assert.equal(installationSupport({...plan, verification: 'provider-metadata'}).supported, false)
    const urlWithQuery = details.url + '?tenant=x'
    assert.equal(installationSupport({...plan, resolvedSource: 'mcp+' + urlWithQuery, details: {...details, url: urlWithQuery}}).supported, false)
    assert.equal(installationSupport({...plan, details: {...details, requiredHeaders: ['Authorization']}}).status, 'requires-configuration')
    const snapshot = await snapshotMcp(root, id, outcome)
    assert.equal(snapshot.config.url, details.url)
    assert.deepEqual(snapshot.tools, ['get_metadata'])

    const changedPatch = patch.replace(details.url, 'https://other.example.org/mcp')
    details.managedBlockSha256 = createHash('sha256').update(changedPatch.trimEnd()).digest('hex')
    await writeFile(installedPath, changedPatch)
    await writeReceipt()
    await assert.rejects(snapshotMcp(root, id, outcome), /reviewed HTTPS endpoint/)
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})

test('startup rejects a remote server that does not expose the selected Entry Tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sage-mcp-tool-mismatch-'))
  try {
    const methods = []
    await assert.rejects(installComponent('mcp+https://example.org/mcp', {
      type: 'mcp', serverName: 'legacy-fixture', allowUnreviewed: true, mcpExpectedTool: 'required_tool', dshHome: root,
      lookup: async () => ['93.184.216.34'],
      fetch: async (_url, init) => {
        const request = JSON.parse(init.body)
        methods.push(request.method)
        if (request.method === 'notifications/initialized') return new Response(null, { status: 202 })
        if (request.method === 'initialize') return Response.json({
          jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } },
        })
        assert.equal(request.method, 'tools/list')
        return Response.json({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'different_tool', inputSchema: { type: 'object' } }] } })
      },
      run: async () => assert.fail('mismatched remote Tool reached profile activation'),
    }), /MCP server did not expose expected Entry Tool required_tool/)
    assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list'])
    await assert.rejects(stat(join(root, 'cordis.patch.yml')), { code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('MCP activation validates the assembly Profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sage-mcp-profile-'))
  const previousDsh = process.env.DSH_FORGE_DSH_ENTRY
  try {
    process.env.DSH_FORGE_DSH_ENTRY = import.meta.filename
    const instance = 'profile-fixture'
    const url = 'https://example.org/mcp'
    const profile = 'assembly-fixture'
    const checks = []
    const outcome = await installComponent('mcp+' + url, {
      type: 'mcp', serverName: instance, allowUnreviewed: true, mcpExpectedTool: 'get_metadata',
      dshHome: root, mcpValidationProfile: profile,
      lookup: async () => ['93.184.216.34'],
      fetch: async (_url, init) => {
        const request = JSON.parse(init.body)
        if (request.method === 'notifications/initialized') return new Response(null, { status: 202 })
        const result = request.method === 'initialize'
          ? { protocolVersion: '2025-03-26', serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } }
          : { tools: [{ name: 'get_metadata', inputSchema: { type: 'object' } }] }
        return Response.json({ jsonrpc: '2.0', id: request.id, result })
      },
      run: async argv => {
        if (!argv.includes('--dump-config')) return { exitCode: 0, stdout: '', stderr: '' }
        checks.push(argv.slice(-3))
        const config = { serverName: instance, transport: 'streamable-http', url }
        const row = { id: 'mcp-' + instance, name: '@deepseek-ai/dsh-mcp-client', config }
        return { exitCode: 0, stdout: JSON.stringify([row]), stderr: '' }
      },
    })
    assert.equal(outcome.status, 'installed')
    assert.equal(outcome.stages.activation.status, 'passed')
    assert.deepEqual(checks, [['--profile', profile, '--dump-config']])
  } finally {
    if (previousDsh === undefined) delete process.env.DSH_FORGE_DSH_ENTRY
    else process.env.DSH_FORGE_DSH_ENTRY = previousDsh
    await rm(root, { recursive: true, force: true })
  }
})

for(const [native,expected] of [
  ['CONNECTION_CLOSED','MCP_TRANSPORT_CLOSED'],
  ['MCP_CONNECTION_CLOSED','MCP_TRANSPORT_CLOSED'],
  ['MCP_TIMEOUT','MCP_CONNECTION_TIMEOUT'],
])test('MCP startup failure stays local until explicit reconnect: '+native,async()=>{
  const {observeToolResult}=await import('../../integrations/shusheng-qingnang/lib/creator/observations.js')
  let attempts=0,permissions=0
  const ctx={tools:{register(){return ()=>{}}},plugin(p){return Object.assign(p.apply({}),{dispose:async()=>{}})}}
  const entryId='mcp:test/local/lookup'
  const runtime=createLazyMcpRuntime(ctx,[{entryId,config:{transport:'stdio'},allowed:['lookup']}],{
    beforeConnect:()=>{permissions++;return true},
    connect:async()=>{
      if(!attempts++)throw new Error('private launcher',{cause:Object.assign(new Error('private path'),{code:native})})
      return {isReady:()=>true,available:()=>['lookup']}
    }
  })
  try {
    assert.equal((await runtime.connect(entryId)).error.code,expected)
    assert.equal((await runtime.connect(entryId)).status,'failed')
    assert.equal(attempts,1)
    const receipt={status:'ok',components:runtime.status()}
    assert.doesNotMatch(JSON.stringify(receipt),/private/)
    const observation=observeToolResult({name:'medical_mcp_connect',observation:{mcpEntryId:entryId,connectionAction:'status'}},
      {content:[{type:'text',text:JSON.stringify(receipt)}]})
    assert.equal(observation.connectionCode,expected)
    assert.equal((await runtime.reconnect(entryId)).status,'ready')
    assert.equal(attempts,2)
    assert.equal(permissions,2)
  } finally {await runtime.dispose()}
})

test('uncertain native cleanup blocks only that component even when the DSH fiber resolves',async()=>{
  const {observeToolResult}=await import('../../integrations/shusheng-qingnang/lib/creator/observations.js')
  const ids=['mcp:test/one','mcp:test/two']
  const clients=ids.map(entryId=>({entryId,config:{transport:'stdio'},allowed:['selected']}))
  for(const signal of ['logger','cause','code','dispose']){
    let opened=0,closed=0,observed
    const logger=Object.assign(()=>logger,{warn(){},error(){}})
    const ctx={tools:{register:()=>()=>{}},plugin(plugin){
      const child={logger},first=++opened===1
      return Object.assign(plugin.apply(child),{dispose:async()=>{
        if(first)closed++
        if(first&&(signal==='logger'||signal==='dispose'))observed.get('logger')('mcp').error('mcp-client(private): cleanup incomplete')
      }})
    }}
    const runtime=createLazyMcpRuntime(ctx,clients,{requireCleanDisposal:true,connect:async(child,client)=>{
      if(client.entryId===ids[0]){
        observed=child
        if(signal==='cause')throw new Error('private startup timed out',{cause:new Error('mcp-client(private): previous connection cleanup is incomplete; restart the Host')})
        if(signal==='code')throw Object.assign(new Error('private'),{code:'MCP_CLEANUP_UNCONFIRMED'})
      }else child.logger.warn('mcp-client(other): provider stderr: database cleanup incomplete')
      return {isReady:()=>true,available:()=>['selected']}
    }})
    const initial=await runtime.connect(ids[0])
    if(signal==='dispose'){
      assert.equal(initial.status,'ready')
      await assert.rejects(runtime.dispose(),{code:'MCP_CLEANUP_UNCONFIRMED'})
      assert.equal(closed,1)
      continue
    }
    if(signal==='logger')assert.equal(initial.status,'ready')
    for(const value of [signal==='logger'?await runtime.reconnect(ids[0]):initial,await runtime.reconnect(ids[0]),await runtime.connect(ids[0])]){
      assert.equal(value.status,'cleanup-incomplete')
      assert.equal(value.error.code,'MCP_CLEANUP_UNCONFIRMED')
      assert.deepEqual(value.availableTools,[])
      assert.doesNotMatch(JSON.stringify(value),/private/)
    }
    assert.equal(opened,1)
    const observation=observeToolResult({name:'medical_mcp_connect',observation:{mcpEntryId:ids[0],connectionAction:'status'}},
      {content:[{type:'text',text:JSON.stringify({status:'ok',components:runtime.status()})}]})
    assert.equal(observation.connectionCode,'MCP_CLEANUP_UNCONFIRMED')
    assert.equal((await runtime.connect(ids[1])).status,'ready')
    assert.equal((await runtime.reconnect(ids[1])).status,'ready')
    await assert.rejects(runtime.dispose(),{code:'MCP_CLEANUP_UNCONFIRMED'})
    assert.equal(closed,1)
  }
})

test('MCP connection failures preserve safe causes without exposing transport details',async()=>{
  const {observeToolResult}=await import('../../integrations/shusheng-qingnang/lib/creator/observations.js')
  const {taskDiagnostics}=await import('../../integrations/shusheng-qingnang/lib/creator/diagnostics.js')
  const ctx={tools:{register(){return ()=>{}}},plugin(plugin){return Object.assign(plugin.apply({}),{dispose:async()=>{}})}}
  const ids=['mcp:example/test/one','mcp:example/test/two']
  const clients=ids.map(entryId=>({entryId,config:{transport:'stdio'},allowed:['selected']}))
  const runtime=createLazyMcpRuntime(ctx,clients,{connect:async()=>{
    throw new Error('private transport detail',{cause:Object.assign(new Error('private path'),{code:'ENOENT'})})
  }})
  try {
    const failure=await runtime.connect(ids[0])
    assert.equal(failure.error.code,'MCP_RUNTIME_MISSING')
    assert.doesNotMatch(JSON.stringify(failure),/private/)
    const name='medical_mcp_connect'
    const observation=observeToolResult({name,observation:{mcpEntryId:ids[0],connectionAction:'connect'}},
      {content:[{type:'text',text:JSON.stringify(failure)}]})
    const diag=taskDiagnostics({entries:ids.map(id=>({id})),mcps:clients},{toolCalls:[{name,status:'completed',observation}],
      evidence:{toolSet:[{name}]}},{mcps:ids.map(entryId=>({entryId,activation:'lazy-native-discovery',publicTools:['selected']}))})
    assert.deepEqual(diag.bindings.map(b=>b.status),['mcp-connection-failed','mcp-not-connected'])
    assert.equal(diag.bindings[0].connectionCode,'MCP_RUNTIME_MISSING')
  } finally {await runtime.dispose()}
})
