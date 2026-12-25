import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { componentOwnerPath, verifiedComponentHome } from './component-home.js'
export { prepareComponentHome as prepareMcpHome } from './component-home.js'
import { cliInstallationSupport } from './cli-preparation.js'
import {supportsDirectCliPlan} from './cli-imports.js'
import {configurationFields, configurationIdentity} from './component-configuration.js'
import {isFhirHydrantArtifact} from './fhirhydrant.js'
import {isReviewedLangCare,langCareBinary,matchesLangCareLaunch} from './langcare.js'
import {isOathCompactPlan, oathModeEnv} from './oath-mcp.js'
import {isReviewedBiomcpSqlitePlan,reviewedBiomcpAnalysisMode} from './biomcp-analysis.js'
import {isReviewedPancrePalFulltextDefault,pancrePalFulltextFiles} from './pancrepal-fulltext.js'
import {paperSearchSourceRevision,reviewedPaperSearchRuntime} from './paper-search.js'
import {appleHealthClickHouseAdaptedFiles,isAppleHealthClickHousePlan,isReviewedAppleHealthClickHousePlan,matchesAppleHealthClickHouseDiscovery} from './apple-health-clickhouse.js'
import {isReviewedTaiwanHealthPlan,taiwanHealthStdioRevision} from './taiwan-health-mcp.js'
import {isReviewedScholarlyPlan,scholarlyStdioBuild} from './scholarly-mcp.js'
import {isHealthClawCareGapsReviewPlan,isReviewedHealthClawBackendPlan} from './healthclaw-mcp.js'
import {isReviewedTogoKeggPlan, togoKeggOptIn} from './togo-mcp.js'
import {deepResearchEndpointEnv, deepResearchLoopbackUrl, isDeepResearchLoopbackPlan} from './deep-research-mcp.js'
import {isOmicverseRegistryPlan, isOmicverseRegistryTool, matchesOmicverseRegistryProvider} from './omicverse-mcp.js'
import {reviewedLongevityMetadataQuery} from './longevity-mcp-queries.js'
import {matchesPypiMcpProvider} from './pypi-mcp-receipt.js'
import {reviewedToolUniverseOxoConfig, toolUniverseOxoConfigSha256, toolUniverseOxoTools} from './tooluniverse-oxo.js'
import {fhirDslCliSha256, fhirDslLibrarySha256, fhirDslResourceTypesEnv, isReviewedFhirDslPlan, matchesFhirDslLaunch} from './fhir-dsl.js'
import {isReviewedPathwayCommonsPlan, matchesPathwayCommonsLaunch, pathwayCommonsModuleSha256, pathwayCommonsTarget, pathwayCommonsTools} from './tooluniverse-pathway-commons.js'
import {matchesToolUniverseDataLaunch, reviewedToolUniverseDataPlan, toolUniverseStreamedWheels, toolUniverseDataPlanTarget, toolUniverseLdscManifestSha256, toolUniverseRRuntimeFor, toolUniverseBoltzEngine} from './tooluniverse-local-data.js'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const within = (root, target) => {const r = relative(resolve(root),resolve(target)); return r === '' || r !== '..' && !r.startsWith('..'+sep) && !isAbsolute(r)}
const pythonStdioProviders = ['pypi', 'github-pypi', 'github-python']
const stdioProviders = [...pythonStdioProviders, 'npm', 'github-npm']
const maxMcpLaunchArtifactBytes = 64 * 1024 * 1024
const npmPackageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const pythonNoProxyKeys = ['NO_PROXY', 'no_proxy']
// Match only the two fixed expressions emitted by the native Python launcher.
const pythonNoProxyReferences = new Map(pythonNoProxyKeys.map((key, index) => {
  const bracketedHost = /(^|,)([ \t]*)\[([a-f\d:.]*:[a-f\d:.]+)\]([ \t]*)(?=,|$)/gi
  const fallback = pythonNoProxyKeys[1-index]
  return [`(process.env.${key} ?? process.env.${fallback} ?? "").replace(${bracketedHost}, "$1$2$3$4")`, key]
}))
// Recognize the installer's optional stdio map against the approved field
// names. Never evaluate a YAML expression or import a supplied value.
function optionalEnvironment(value, plan, fixed) {
  if (!value.startsWith('({') || plan.details.transport !== 'stdio') return
  const fields = configurationFields(plan)
  if (!fields.some(field => !field.required)) return
  const parts = [], environment = {}
  const field = (name, expression) => '[' + JSON.stringify(name) + ']: (' + expression + ')'
  for (const {name,required} of fields) {
    const item = field(name,'process.env.'+name)
    parts.push(required ? item : '...(process.env.'+name+' === undefined ? {} : {'+item+'})')
    environment[name] = {$medEnv:name}
  }
  if (pythonStdioProviders.includes(plan.details.providerKind)) {
    for (const [expression,key] of pythonNoProxyReferences) {
      parts.push(field(key,expression))
      environment[key] = {$medPythonNoProxy:key}
    }
  }
  for (const [name,literal] of Object.entries(fixed)) {
    parts.push(field(name,JSON.stringify(literal)))
    environment[name] = literal
  }
  if (value === '({'+parts.join(', ')+'})') return environment
}

async function assertMcpPreparationFile(path, limit) {
  const target = resolve(path)
  let cursor = target
  while (true) {
    const s = await lstat(cursor); assert(!s.isSymbolicLink(), 'MCP preparation cannot follow links')
    if (cursor === target) assert(s.isFile() && s.nlink === 1 && s.size <= limit, 'Invalid MCP preparation file')
    const parent=dirname(cursor);if(parent===cursor)break;cursor=parent
  }
}

async function bytes(path, limit = 4 * 1024 * 1024) {
  await assertMcpPreparationFile(path,limit)
  return readFile(path)
}

async function artifactDigest({path,sha256}) {
  const name=basename(path)
  const wheel=toolUniverseStreamedWheels.find(candidate=>candidate.filename===name && candidate.sha256===sha256)
  if(wheel===undefined)return hash(await bytes(path,maxMcpLaunchArtifactBytes))
  await assertMcpPreparationFile(path,wheel.bytes)
  const checksum=createHash('sha256')
  let size=0
  for await(const chunk of createReadStream(path)) {
    size+=chunk.length
    assert(size<=wheel.bytes,'Invalid reviewed ToolUniverse wheel size')
    checksum.update(chunk)
  }
  assert(size===wheel.bytes,'Invalid reviewed ToolUniverse wheel size')
  return checksum.digest('hex')
}
const json = async path => JSON.parse(await bytes(path))

async function snapshotToolUniverseBoltz(providerPath) {
  const isWin=process.platform==='win32'
  const expected=toolUniverseBoltzEngine
  const engine=join(providerPath,expected.directory)
  const receiptPath=join(engine,'dsh-med-receipt.json')
  const receiptBytes=await bytes(receiptPath)
  const receipt=JSON.parse(receiptBytes)
  assert(receipt.schemaVersion===1 && receipt.kind==='pypi-cli' && receipt.packageName===expected.packageName
    && receipt.version===expected.version && receipt.entrypoint==='boltz' && receipt.integrity==='sha256:'+expected.wheel.sha256
    && JSON.stringify(receipt.pythonRequirements)===JSON.stringify(expected.requirements)
    && Array.isArray(receipt.sourceBuilds) && receipt.sourceBuilds.length===expected.sourceBuilds.length,
    'Boltz2 engine receipt differs from the reviewed runtime')
  const venv=join(engine,'venv')
  const verified=[
    {path:join(providerPath,'boltz-launch',isWin?'boltz.cmd':'boltz'),sha256:isWin?expected.winLauncherSha256:expected.launcherSha256},
    {path:isWin?join(venv,'Lib','site-packages','boltz','main.py'):join(venv,'lib','python3.12','site-packages','boltz','main.py'),sha256:expected.moduleSha256},
  ]
  let observedMinor='3.12'
  const expectedPolicy=isWin?'tooluniverse-boltz-win32-x64-v1':'tooluniverse-boltz-cp312-linux-x64-v1'
  const expectedPlatform=isWin?'win32-x64':'linux-x64'
  const expectedPythonRe=isWin?/^Python (3\.(?:11|12))\.\d+$/:/^Python (3\.12)\.\d+$/
  const wheels=[expected.wheel]
  for(const [index,source] of expected.sourceBuilds.entries()) {
    const build=receipt.sourceBuilds[index]
    const pyMatch=expectedPythonRe.exec(build?.buildPython??'')
    assert(build?.policy===expectedPolicy && build.platform===expectedPlatform && pyMatch
      && build.root?.packageName===expected.packageName && build.root.version===expected.version && build.root.integrity===receipt.integrity
      && build.source?.filename===source.filename && build.source.integrity==='sha256:'+source.sha256
      && source.wheel.test(build.wheel?.filename) && /^sha256:[a-f0-9]{64}$/.test(build.wheel?.integrity),
      'Boltz2 source-build receipt differs from the reviewed runtime')
    observedMinor=pyMatch[1]
    wheels.push({filename:build.wheel.filename,sha256:build.wheel.integrity.slice('sha256:'.length)})
  }
  const expectedTorch=isWin?expected.winTorchWheels[observedMinor]:expected.torch
  assert(expectedTorch,'Boltz2 torch wheel is undefined for this Python minor')
  wheels.push(expectedTorch)
  for(const wheel of wheels) {
    assert(receipt.artifacts?.[wheel.filename]==='sha256:'+wheel.sha256,'Boltz2 wheel differs from the preparation receipt')
    verified.push({path:join(engine,'artifacts',wheel.filename),sha256:wheel.sha256})
  }
  for(const artifact of verified) {
    assert(await artifactDigest(artifact)===artifact.sha256,'Boltz2 runtime artifact differs from the reviewed installation')
  }
  const venvPy=isWin?join(venv,'Scripts','python.exe'):join(venv,'bin','python')
  for(const path of [venvPy,join(venv,'pyvenv.cfg')]) {
    verified.push({path,sha256:hash(await bytes(path,maxMcpLaunchArtifactBytes))})
  }
  return [...verified,{path:receiptPath,sha256:hash(receiptBytes)}]
}

// Both native plugin records and matched historical tools use the same Profile installation command.
function namedDshProfileSupport(entryId, review) {
  return {supported:false,status:review?'requires-review':'requires-profile',scope:'named-dsh-profile',
    command:['sagemed-cli','metaharness','install',entryId,'--profile','PROFILE_NAME'],requiresAllowUnreviewed:review,
    reason:review?'Review the fixed source, then use its native CLI command with a named DSH Profile and --allow-unreviewed if you accept that source.'
      :'Use this native CLI command with the explicit name of the DSH Profile that should load the plugin.'}
}

export function installationSupport(plan, {allowCredentialReferences=false,entryId} = {}) {
  if(plan.type==='skill') {
    if(plan.installability==='unsupported') return {supported:false,status:'unsupported',scope:'plan-only',reason:plan.details?.unsupportedReason}
    if(plan.requiresAllowUnreviewed===true) return {supported:false,status:'requires-review',scope:'plan-only',requiresAllowUnreviewed:true,
      ...(/^skill:[^\s]+$/.test(entryId??'')?{command:['sagemed-cli','metaharness','install',entryId]}:{}),
      reason:'Review the fixed Skill source, then use the native CLI with --allow-unreviewed if you accept that source.'}
    return {supported:true,activation:'bundle-skill',scope:'isolated-preparation-then-agent-preset',businessVerified:false}
  }
  if(plan.type==='cli'){
    const native=cliInstallationSupport(plan)
    const d=plan.details??{}
    if(d.runtimeExecutablePresent===false && supportsDirectCliPlan(plan)){
      const required=d.runtimeRequirements??[]
      const runtime=required.includes('bun')?'Bun':required.includes('node')?'standalone Node.js':undefined
      return {supported:false,status:'requires-configuration',scope:'isolated-preparation',required,
        reason:runtime?`Install ${runtime}, then try preparation again.`:'Install the runtime declared by this CLI, then try preparation again.'}
    }
    if(supportsDirectCliPlan(plan) && native.supported)return {
      supported:true,activation:'bound-cli-in-agent-preset',scope:'isolated-preparation-then-agent-preset',
      protocolStatus:d.cliProtocol==='argv'?'reviewed-argv':'unverified',portable:false,businessVerified:false}
    if(d.cliProtocol==='stdio-mcp'||d.cliProtocol==='http-mcp'||d.sourceEntrypointKind==='stdio-server'){
      const protocol=d.cliProtocol==='http-mcp'?'http-mcp':'stdio-mcp'
      const alternatives=plan.verification==='catalog-reviewed' && plan.requiresAllowUnreviewed===false && Array.isArray(d.mcpEntryAlternatives)
        ? d.mcpEntryAlternatives.filter(id=>typeof id==='string'&&/^mcp:[A-Za-z0-9_.@/-]+$/.test(id)) : []
      const transport=protocol==='stdio-mcp'?'stdio':'HTTP'
      const reason=`This entrypoint starts an MCP server over ${transport}. `+(alternatives.length
        ? 'Choose a tool from mcpEntryAlternatives to bind it to the preset.'
        : [d.unsupportedReason, 'Creator requires a pinned MCP Entry for the specific tool.'].filter(Boolean).join(' '))
      return {supported:false,status:alternatives.length?'select-mcp-tool':'requires-native-adapter',scope:'plan-only',protocol,reason,
        ...(alternatives.length?{mcpEntryAlternatives:alternatives}:{})}
    }
    return native
  }
  if(plan.type==='dsh-plugin' && /^[a-f0-9]{40}$/.test(plan.revision??'') &&
    /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\?path=[^#]+)?#[a-f0-9]{40}$/.test(plan.resolvedSource??'') &&
    plan.resolvedSource.endsWith('#'+plan.revision) && /^dsh-plugin:[^\s]+$/.test(entryId??'')) {
    return namedDshProfileSupport(entryId,plan.requiresAllowUnreviewed===true)
  }
  if(plan.type!=='mcp')return {supported:false,status:'requires-native-adapter',scope:'plan-only',reason:'This Creator version has no current-runtime activation adapter for '+plan.type}
  const d=plan.details??{}
  if(entryId==='mcp:aks129/healthclawguardrails/care_gaps' && isHealthClawCareGapsReviewPlan(plan)) {
    return {supported:false,status:'requires-review',scope:'plan-only',requiresAllowUnreviewed:true,
      command:['sagemed-cli','metaharness','install',entryId],
      reason:'The pinned provider starts successfully. Earlier care-gap checks returned an incorrect Immunization result. Review the source and use the native installer with --allow-unreviewed if you accept this Candidate.'}
  }
  if(plan.installability==='configure'&&!d.transport&&d.requiredEnvRefs?.length)return {supported:false,status:'requires-configuration',
    scope:'isolated-preparation',required:d.requiredEnvRefs,reason:'The native installer requires these fields before it can resolve a launch recipe.'}
  if(plan.installability==='unsupported') {
    const pin = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([a-f0-9]{40})$/.exec(plan.resolvedSource??'')
    const plugin = /^dsh-plugin:([a-z0-9_.-]+\/[a-z0-9_.-]+)\/[a-z0-9][a-z0-9._-]*$/.exec(d.dshPluginEntry??'')
    const tool = d.expectedTool
    if (pin && plugin && pin[1].toLowerCase()===plugin[1] && pin[2]===plan.revision && d.sourceEntrypointKind==='library'
      && typeof tool==='string' && entryId===`mcp:${plugin[1]}/${tool}`
      && Array.isArray(d.dshPluginTools) && d.dshPluginTools.includes(tool)) {
      const support = namedDshProfileSupport(d.dshPluginEntry,false)
      const activation = d.dshPluginActivation
      return {...support,dshPluginEntry:d.dshPluginEntry,
        ...(typeof activation?.en==='string' && typeof activation.zh==='string'
          ? {activation:{en:activation.en,zh:activation.zh},reason:support.reason+' '+activation.en} : {})}
    }
    return {supported:false,status:'unsupported',scope:'plan-only',reason:d.unsupportedReason,
      ...(typeof d.dshPluginEntry==='string'?{dshPluginEntry:d.dshPluginEntry}:{})}
  }
  const remote = d.providerKind==='remote' && d.transport==='streamable-http'
  const localDeepResearch = remote && isDeepResearchLoopbackPlan(plan)
  if(!remote && (d.transport!=='stdio'||!stdioProviders.includes(d.providerKind)))return {supported:false,status:'requires-native-adapter',scope:'plan-only',reason:'This MCP launch recipe needs another native adapter.'}
  const requiredBindings = [...(d.requiredArgs??[]),...(d.requiredHeaders??[]),...(d.requiredQueryParameters??[])]
  if((d.headerBindings??[]).length||requiredBindings.length||remote&&!localDeepResearch&&(d.envRefs??[]).length)return {supported:false,status:'requires-configuration',scope:'isolated-preparation',required:[...(d.envRefs??[]),...requiredBindings],reason:'This launch recipe requires header, query, or argument adaptation.'}
  const reviewed = plan.verification==='catalog-reviewed' && plan.requiresAllowUnreviewed===false
  const langCare = isReviewedLangCare(plan)
  if(langCare && !langCareBinary()) return {supported:false,status:'unsupported',scope:'plan-only',
    reason:'The fixed LangCare npm release has no binary for this host platform.'}
  let pinned
  switch(d.providerKind) {
    case 'pypi':
      pinned = /^sha256:[a-f0-9]{64}$/.test(d.integrity??'')
      break
    case 'github-pypi':
      pinned = reviewed &&
        typeof plan.revision==='string' && typeof d.repository==='string' &&
        /^github:[^?#]+(?:\?(?:path=[^&#]+(?:&bin=[^&#]+)?|bin=[^&#]+))?#([a-f0-9]{40})$/.exec(plan.resolvedSource)?.[1]===plan.revision &&
        /^[a-z0-9][a-z0-9._-]*$/i.test(d.packageName??'') &&
        typeof d.providerPath==='string' && isAbsolute(d.providerPath) && !d.runtimeDirectoryEnv
      break
    case 'github-python':
      pinned = reviewed && pinnedPythonSource(plan)
      break
    case 'github-npm':
      pinned = reviewed && pinnedNodeSource(plan)
      break
    case 'npm':
      pinned = /^sha512-[A-Za-z0-9+/]{86}==$/.test(d.integrity??'') &&
        /^sha256:[a-f0-9]{64}$/.test(d.lockFileSha256??'') && (langCare || npmStdioEntrypoint(d)!==undefined) &&
        !d.browserLogin && (d.npmRuntimePolicy===undefined || reviewedBiomcpAnalysisMode(plan)!==undefined) && d.runtimeDirectoryEnv===undefined
      break
    case 'remote':
      pinned = reviewed && (localDeepResearch || credentialFreeHttpsEndpoint(d.url) && plan.resolvedSource===`mcp+${d.url}`)
      break
  }
  const localArtifact = d.providerPath && (d.providerKind==='github-python' || /^\d+\.\d+\.\d+(?:[a-zA-Z0-9.+-]*)$/.test(d.version??''))
  const tool = d.expectedTool ?? d.selectedTool ?? d.catalogMcpTool ?? ''
  const fhirDsl = isReviewedFhirDslPlan(plan)
  const concreteTool = fhirDsl || (isOmicverseRegistryPlan(plan) ? isOmicverseRegistryTool(plan,tool) : /^[A-Za-z0-9_-]{1,80}$/.test(tool))
  const metadataQuery = reviewedLongevityMetadataQuery(plan)
  const invalidOxo = d.packageName==='tooluniverse' && d.serverName==='tooluniverse-oxo'
    && reviewedToolUniverseOxoConfig(plan)===undefined
  const invalidPathwayCommons = (d.serverName==='tooluniverse-pathway-commons'
    || typeof plan.requestedSource==='string' && plan.requestedSource.split('#',1)[0]===pathwayCommonsTarget)
    && !isReviewedPathwayCommonsPlan(plan)
  const toolUniverseData=reviewedToolUniverseDataPlan(plan)
  const invalidToolUniverseData=toolUniverseDataPlanTarget(plan)!==undefined && toolUniverseData===undefined
  if(!pinned||!remote&&!localArtifact||!concreteTool||metadataQuery&&tool!==metadataQuery.tool||invalidOxo||invalidPathwayCommons||invalidToolUniverseData)return {supported:false,status:'requires-native-adapter',scope:'plan-only',reason:'The MCP plan must identify a supported artifact or reviewed HTTPS endpoint and a concrete protocol tool name.'}
  let fields
  try {fields=configurationFields(plan)} catch {return {supported:false,status:'requires-native-adapter',scope:'plan-only',reason:'Unsupported service environment references; this form cannot configure launcher controls.'}}
  const required=fields.filter(field=>field.required).map(field=>field.name)
  if(required.length&&!allowCredentialReferences)return {supported:false,status:'requires-configuration',scope:'isolated-preparation',configurable:true,required,
    reason:localDeepResearch?'Enter the loopback /api/mcp URL of your running Deep Research service in component settings.'
      :fhirDsl?'Enter the FHIR base URL and comma-separated resource types in the component settings.'
        :toolUniverseData?.id==='expert'?'Enter a local TCP port for the ToolUniverse expert console in component settings.'
        :toolUniverseData?'Enter the required absolute paths for the local ToolUniverse inputs in the component settings.'
          :'Enter the required fields in the component settings. Keep credentials in that form.'}
  return {supported:true,activation:'native-mcp-in-agent-preset',scope:'isolated-preparation-then-agent-preset',...(d.envRefs?.length?{configurable:true}:{}),portable:false,businessVerified:false}
}

function safeNodeSourcePath(path) {
  return typeof path==='string' && /^[A-Za-z0-9._@+/-]+$/.test(path) && path.split('/').every(part=>part && part!=='.' && part!=='..')
}

function pinnedNodeSource(plan) {
  const d=plan.details
  const pin=/^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\?path=([^#]+))?#([a-f0-9]{40})$/.exec(plan.resolvedSource??'')
  if(!pin || pin[3]!==plan.revision || typeof d.repository!=='string' || d.repository.toLowerCase()!==`https://github.com/${pin[1].toLowerCase()}`)return false
  const atRoot=d.subpath===undefined || d.subpath==='.'
  if(atRoot ? pin[2]!==undefined : !safeNodeSourcePath(d.subpath) || pin[2]!==encodeURIComponent(d.subpath))return false
  return typeof d.providerPath==='string' && isAbsolute(d.providerPath) && npmPackageName.test(d.packageName??'') &&
    typeof d.serverName==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(d.serverName) &&
    !d.runtimeDirectoryEnv && !d.browserLogin && [undefined,'node','tsx'].includes(d.nodeRuntime) &&
    d.sourceManifest===(atRoot?'package.json':`${d.subpath}/package.json`) &&
    d.sourceEvidence!==null && typeof d.sourceEvidence==='object' && !Array.isArray(d.sourceEvidence) &&
    Object.hasOwn(d.sourceEvidence,d.sourceManifest) &&
    Object.entries(d.sourceEvidence).every(([path,digest])=>safeNodeSourcePath(path) && typeof digest==='string' && /^[a-f0-9]{64}$/.test(digest))
}

async function snapshotNodeSource(home, plan, config) {
  const d=plan.details
  const providers=join(home,'dsh-med','providers','mcp')
  assert(d.providerPath!==providers && within(providers,d.providerPath), 'GitHub Node MCP provider escaped its preparation')
  assert(safeNodeSourcePath(d.binEntrypoint) && /\.(?:[cm]?js|[cm]?ts|tsx)$/.test(d.binEntrypoint), 'Invalid GitHub Node MCP entrypoint')
  const work=d.subpath===undefined || d.subpath==='.' ? d.providerPath : join(d.providerPath,...d.subpath.split('/'))
  const entrypoint=join(work,...d.binEntrypoint.split('/'))
  const providerReceipt=await json(join(d.providerPath,'dsh-med-receipt.json'))
  assert(providerReceipt.schemaVersion===1 && providerReceipt.kind==='github-npm-mcp' && providerReceipt.repository===d.repository &&
    providerReceipt.revision===plan.revision && providerReceipt.packageName===d.packageName && providerReceipt.version===d.version &&
    providerReceipt.bin===d.bin && providerReceipt.nodeRuntime===(d.nodeRuntime??'node'), 'GitHub Node MCP provider receipt differs from the reviewed installation')
  const argv=[]
  const files=new Map()
  let sourceTree
  if(d.nodeRuntime==='tsx') {
    const manifest=join(work,'node_modules','tsx','package.json')
    const loader=join(work,'node_modules','tsx','dist','loader.mjs')
    assert(d.nodeRuntimeVersion==='4.20.5' && providerReceipt.nodeRuntimeVersion===d.nodeRuntimeVersion &&
      (await json(manifest)).version===d.nodeRuntimeVersion, 'GitHub Node MCP requires the native pinned tsx runtime')
    argv.push('--import',pathToFileURL(loader).href)
    files.set(manifest,hash(await bytes(manifest)))
    files.set(loader,hash(await bytes(loader)))
  } else if(d.nodeRuntime===undefined && entrypoint.endsWith('.ts')) {
    argv.push('--experimental-strip-types')
  }
  argv.push(entrypoint,...new Set(d.args??[]))
  assert(config.command===process.execPath && JSON.stringify(config.args)===JSON.stringify(argv) && config.cwd===d.runtimeDirectory,
    'GitHub Node MCP launcher differs from the reviewed Node entrypoint')
  for(const [relativePath,digest] of Object.entries(d.sourceEvidence)) {
    const path=join(d.providerPath,...relativePath.split('/'))
    assert(providerReceipt.sourceEvidence?.[relativePath]===digest && hash(await bytes(path))===digest,
      'GitHub Node MCP source differs from the pinned evidence')
    files.set(path,digest)
  }
  files.set(entrypoint,hash(await bytes(entrypoint)))
  if(d.sourceBuildPolicy===taiwanHealthStdioRevision || d.sourceBuildPolicy===scholarlyStdioBuild) {
    if(d.sourceBuildPolicy===taiwanHealthStdioRevision) {
      assert(isReviewedTaiwanHealthPlan(plan) && d.binEntrypoint==='dist/dsh-med-taiwan-health.mjs', 'Taiwan Health MCP requires its reviewed stdio entrypoint')
    } else {
      assert(isReviewedScholarlyPlan(plan) && d.binEntrypoint==='dist/index.js', 'Scholarly Research MCP requires its reviewed stdio build')
    }
    const buildPath=join(work,'dsh-med-node-build.json')
    const buildBytes=await bytes(buildPath)
    const build=JSON.parse(buildBytes.toString('utf8'))
    assert(build.policyId===d.sourceBuildPolicy && build.entrypoint===d.binEntrypoint && build.outputSha256===files.get(entrypoint)
      && JSON.stringify(build)===JSON.stringify(providerReceipt.generatedBuild), 'GitHub Node MCP build differs from the native receipt')
    sourceTree={root:join(work,'dist'),integrity:build.generatedTreeIntegrity}
    await verifyMcpSourceTree(sourceTree)
    files.set(buildPath,hash(buildBytes))
  }
  const installedLock=join(work,'node_modules','.package-lock.json')
  const lock=await bytes(installedLock,8*1024*1024).catch(error=>{if(error.code!=='ENOENT')throw error})
  if(lock!==undefined)files.set(installedLock,hash(lock))
  else {
    const manifest=await json(join(work,'package.json'))
    assert(d.nodeRuntime!=='tsx' && ['dependencies','optionalDependencies','peerDependencies'].every(key=>!Object.keys(manifest[key]??{}).length),
      'GitHub Node MCP dependency installation lacks a local npm lock receipt')
  }
  return {artifacts:[...files].map(([path,sha256])=>({path,sha256})),sourceTree}
}

function pinnedPythonSource(plan) {
  const d=plan.details
  const pin=/^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\?path=([^&#]+)(?:&bin=([A-Za-z_][A-Za-z0-9_]*))?)?#([a-f0-9]{40})$/.exec(plan.resolvedSource??'')
  const pythonPath=d.pythonPath
  return pin!==null && pin[4]===plan.revision && typeof d.repository==='string' &&
    d.repository.toLowerCase()===`https://github.com/${pin[1].toLowerCase()}` &&
    typeof d.providerPath==='string' && isAbsolute(d.providerPath) && !d.runtimeDirectoryEnv &&
    typeof d.serverName==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(d.serverName) &&
    /^sha256:[a-f0-9]{64}$/.test(d.sourceIntegrity??'') && Array.isArray(d.pythonRequirements) &&
    (d.installedSourceIntegrity===undefined || /^sha256:[a-f0-9]{64}$/.test(d.installedSourceIntegrity)) &&
    typeof d.pythonModule==='string' && /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(d.pythonModule) &&
    typeof d.pythonObject==='string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(d.pythonObject) &&
    (pin[3]===undefined || pin[3]===d.pythonObject) &&
    typeof pythonPath==='string' && (pythonPath==='.' ||
      !/[\\:\x00-\x1f\x7f]/.test(pythonPath) && pythonPath.split('/').every(part=>part && part!=='.' && part!=='..')) &&
    (pin[2]??'.')===encodeURIComponent(pythonPath)
}

/** Verify the regular files and directories committed to by the native providerTreeIntegrity digest.
 * Also embedded in bundles with a source-only MCP. */
// This function is embedded in generated Bundles, so its dependencies stay local.
export async function verifyMcpSourceTree({ root, integrity, kind }, signal) {
  const { default: assert } = await import('node:assert/strict')
  const { createHash } = await import('node:crypto')
  const { createReadStream } = await import('node:fs')
  const { lstat, readdir } = await import('node:fs/promises')
  const { basename, dirname, isAbsolute, join, resolve } = await import('node:path')
  assert(typeof root === 'string' && isAbsolute(root) && /^sha256:[a-f0-9]{64}$/.test(integrity), 'Invalid pinned MCP source tree')
  assert(kind === undefined || kind === 'tooluniverse-r' && basename(root) === kind, 'Invalid MCP source tree kind')
  const maxFiles = kind === undefined ? 10_000 : 16_000
  const maxBytes = (kind === undefined ? 256 : 768) * 1024 * 1024
  for (let path = resolve(root);;) {
    assert((await lstat(path)).isDirectory(), 'MCP source tree cannot follow links')
    const parent = dirname(path)
    if (parent === path) break
    path = parent
  }
  const hash = createHash('sha256')
  let files = 0
  let size = 0
  async function visit(directory, prefix = '') {
    const children = (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))
    for (const child of children) {
      signal?.throwIfAborted()
      const name = prefix + child.name
      const path = join(directory, child.name)
      const info = await lstat(path)
      assert(!child.name.includes('\\') && name !== 'dsh-med-receipt.json', 'Invalid path in pinned MCP source tree')
      if (info.isDirectory()) {
        hash.update(`d\0${name}\0`)
        await visit(path, name + '/')
      } else {
        assert(info.isFile() && info.nlink === 1, 'MCP source tree requires regular files')
        files += 1
        size += info.size
        assert(files <= maxFiles && size <= maxBytes, 'MCP source tree exceeds the native audit limit')
        hash.update(`f\0${name}\0${info.size}\0`)
        let readSize = 0
        for await (const chunk of createReadStream(path, { signal })) {
          readSize += chunk.length
          assert(readSize <= info.size, 'Pinned MCP source file changed during verification')
          hash.update(chunk)
        }
        assert(readSize === info.size, 'Pinned MCP source file changed during verification')
      }
    }
  }
  await visit(root)
  if (files === 0 || `sha256:${hash.digest('hex')}` !== integrity) {
    throw Object.assign(new Error('Pinned MCP source tree changed'), { code: 'MCP_SOURCE_CHANGED' })
  }
}

function credentialFreeHttpsEndpoint(value) {
  if(typeof value!=='string')return false
  const url = URL.parse(value)
  return url?.href===value && url.protocol==='https:' && !url.username && !url.password && !value.includes('?') && !value.includes('#')
}

function npmStdioEntrypoint(details) {
  const packageName = details.packageName
  const entrypoint = typeof details.binEntrypoint==='string' ? details.binEntrypoint.replace(/^\.\//, '') : ''
  if(typeof details.providerPath!=='string'||!isAbsolute(details.providerPath)||
    !npmPackageName.test(packageName??'')||
    !/^[A-Za-z0-9._/-]+\.[cm]?js$/.test(entrypoint??'')||
    entrypoint.split('/').some(part=>part===''||part==='.'||part==='..'))return undefined
  return join(details.providerPath,'node_modules',...packageName.split('/'),...entrypoint.split('/'))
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
  const home=await verifiedComponentHome(root,entryId), receiptPath=join(home,'dsh-med','receipts',outcome.installationId+'.json')
  const receipt=await json(receiptPath), plan=receipt.plan
  assert(receipt.schemaVersion === 2 && receipt.installationId === outcome.installationId && plan?.type === 'mcp', 'MCP receipt identity mismatch')
  assert(receipt.installedPath === outcome.installedPath && plan.resolvedSource === outcome.plan.resolvedSource, 'MCP preparation source mismatch')
  assert(resolve(receipt.installedPath) === join(home,'cordis.patch.yml'), 'MCP patch is outside the isolated component home')
  assert(!plan.requiresAllowUnreviewed && ['catalog-reviewed','provider-metadata'].includes(plan.verification), 'MCP source must have an accepted installation plan')
  const d=plan.details
  const pinnedNpm=d.providerKind==='npm' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(d.bin??'')
    && plan.resolvedSource===`npm:${d.packageName}@${d.version}?bin=${encodeURIComponent(d.bin)}`
  const sourceOnly = d.providerKind==='github-python'
  const nodeSource = d.providerKind==='github-npm'
  const clickHouse = isAppleHealthClickHousePlan(plan)
  const fixedEnvironment = {}
  if(plan.verification==='catalog-reviewed' && isFhirHydrantArtifact(d))fixedEnvironment.MCP_TRANSPORT='stdio'
  if(isOathCompactPlan(plan))fixedEnvironment[oathModeEnv]='compact'
  if(isReviewedBiomcpSqlitePlan(plan))fixedEnvironment.DB_TYPE='sqlite'
  const biomcpAnalysis = reviewedBiomcpAnalysisMode(plan)
  Object.assign(fixedEnvironment,biomcpAnalysis?.environment)
  const mirror = biomcpAnalysis?.mirror
  const mirrorPath = mirror && join(d.providerPath,mirror.filename)
  if(mirrorPath!==undefined)assert(isAbsolute(mirrorPath) && within(home,mirrorPath),'BioMCP WebR mirror escaped its preparation')
  const langCare = isReviewedLangCare(plan)
  const fhirDsl = isReviewedFhirDslPlan(plan)
  const pancrePalFulltext = isReviewedPancrePalFulltextDefault(plan)
  const omicverseRegistry = isOmicverseRegistryPlan(plan)
  const metadataQuery = reviewedLongevityMetadataQuery(plan)
  const pathwayCommons = isReviewedPathwayCommonsPlan(plan)
  const toolUniverseData = reviewedToolUniverseDataPlan(plan)
  const healthClawEnvironment = isReviewedHealthClawBackendPlan(plan) ? d.envRefs : []
  const optionalDataEnvironment = toolUniverseData?.optionalEnvironment ?? []
  const oxoConfig = reviewedToolUniverseOxoConfig(plan)
  if (d.packageName==='tooluniverse' && d.serverName==='tooluniverse-oxo') {
    assert(oxoConfig !== undefined, 'ToolUniverse OxO receipt differs from the reviewed launch')
  }
  const scopedPypi = omicverseRegistry || metadataQuery !== undefined || pathwayCommons || toolUniverseData !== undefined
  const verifiesNativePatch = nodeSource || sourceOnly || d.providerKind==='github-pypi' || d.providerKind==='remote'
    || Object.keys(fixedEnvironment).length > 0 || langCare || fhirDsl || pancrePalFulltext || scopedPypi || oxoConfig !== undefined
  if(verifiesNativePatch)assert(installationSupport(plan,{allowCredentialReferences:true}).supported, 'MCP must use its reviewed native installation plan')
  assert(pinnedNpm || d.providerKind==='remote' || plan.revision && /^[a-f0-9]{40}$/i.test(plan.revision) || /^[^@\s]+@\d+\.\d+\.\d+/.test(plan.resolvedSource), 'MCP source must be pinned')
  const parse=parseYaml??(async text=>{
    const yaml=await import('js-yaml')
    const envType=new yaml.Type('tag:yaml.org,2002:js',{kind:'scalar',construct:value=>{
      const match=/^process\.env\.([A-Z][A-Z0-9_]{1,79})$/.exec(value)
      if(match)return {$medEnv:match[1]}
      const optional = [...optionalDataEnvironment, ...healthClawEnvironment].find(name=>value===`process.env.${name} ?? ""`)
      if(optional)return {$medEnv:optional,$medFallback:''}
      if(mirror && value===`process.env.${mirror.environment} || ${JSON.stringify(mirrorPath)}`) {
        return {$medEnv:mirror.environment,$medFallback:mirrorPath}
      }
      const declared=optionalEnvironment(value,plan,fixedEnvironment)
      if(declared)return declared
      const proxyKey=pythonNoProxyReferences.get(value)
      assert(proxyKey,'Only exact native environment references are supported')
      return {$medPythonNoProxy:proxyKey}
    }})
    return yaml.load(text,{schema:yaml.DEFAULT_SCHEMA.extend([envType])})
  })
  const patchBytes=await bytes(receipt.installedPath), patchText=patchBytes.toString('utf8')
  if(verifiesNativePatch) {
    // The isolated patch contains the Entry's native managed block. Its
    // digest binds the full argv, including any reviewed Python adapter.
    assert(hash(patchText.replace(/\r\n/g,'\n').trimEnd())===d.managedBlockSha256,
      'MCP patch differs from its native installation receipt')
  }
  const patch=await parse(patchText)
  assert(Array.isArray(patch), 'MCP patch must be a sequence')
  const rows=patch.flatMap(p=>p.insert??[]).filter(p=>p.name==='@deepseek-ai/dsh-mcp-client')
  assert(rows.length===1 && rows[0].config?.serverName===plan.details.serverName, 'Expected one owned MCP client declaration')
  const config=rows[0].config
  assert(Object.keys(config).every(k=>['serverName','transport','command','args','cwd','env','url','headers','toolCallTimeoutMs'].includes(k)), 'Unsupported MCP configuration')
  assert(config.toolCallTimeoutMs===toolUniverseData?.toolCallTimeoutMs,'MCP tool call timeout differs from its reviewed plan')
  if(verifiesNativePatch)assert(config.transport===d.transport,'MCP transport differs from the reviewed plan')
  assert(!Object.keys(config.headers??{}).length, 'MCP headers require an explicit runtime adapter')
  const localDeepResearch=isDeepResearchLoopbackPlan(plan)
  const fields=configurationFields(plan), declared=localDeepResearch?[]:fields.map(f=>f.name), environment=config.env??{}
  const pythonNoProxy=config.transport==='stdio' && pythonStdioProviders.includes(d.providerKind)
    && pythonNoProxyKeys.every(key=>environment[key]?.$medPythonNoProxy===key && Object.keys(environment[key]).length===1)
  if(pythonNoProxy)for(const key of pythonNoProxyKeys)delete environment[key]
  for(const [name,value] of Object.entries(fixedEnvironment)) {
    assert(environment[name]===value && !declared.includes(name), 'MCP environment differs from the reviewed launcher setting')
    delete environment[name]
  }
  assert(Object.keys(environment).length===declared.length && declared.every(name=>{
    const value=environment[name]
    if(value?.$medEnv!==name)return false
    if(name===mirror?.environment)return value.$medFallback===mirrorPath && Object.keys(value).length===2
    if(optionalDataEnvironment.includes(name))return value.$medFallback==='' && Object.keys(value).length===2
    if(healthClawEnvironment.includes(name) && value.$medFallback==='')return Object.keys(value).length===2
    return Object.keys(value).length===1
  }),'MCP environment must contain only the exact declared native references')
  if(mirror) {
    assert(declared.includes(mirror.environment),'BioMCP WebR mirror requires the declared override')
    fixedEnvironment[mirror.environment]=mirrorPath
  }
  // Resolve service fields and Python proxy bypasses only at connection time.
  if(Object.keys(fixedEnvironment).length || declared.length || pythonNoProxy)config.env=fixedEnvironment
  const credentials=fields.length?{...configurationIdentity(root,entryId,plan),
    ...(localDeepResearch?{endpointField:deepResearchEndpointEnv}:{})}:null
  const ownerPath = componentOwnerPath(home)
  const artifacts=[{path:ownerPath,sha256:hash(await bytes(ownerPath))},{path:receiptPath,sha256:hash(await bytes(receiptPath))},{path:receipt.installedPath,sha256:hash(patchBytes)}]
  let sourceTree
  if(config.transport==='stdio') {
    assert(isAbsolute(config.command), 'MCP executable must use an absolute path')
    assert(config.cwd===undefined || isAbsolute(config.cwd)&&within(home,config.cwd), 'MCP working directory escaped its preparation')
    if(d.runtimeDirectory!==undefined)assert(config.cwd===d.runtimeDirectory, 'MCP working directory differs from the native plan')
    // Native Python console launchers use a multiline `-c` argument. This is
    // an argv array passed without a shell; newlines are legitimate bytes.
    assert(Array.isArray(config.args??[]) && (config.args??[]).length<=100 && (config.args??[]).every(a=>typeof a==='string'&&!a.includes('\0')&&Buffer.byteLength(a)<=65536) && Buffer.byteLength(JSON.stringify(config.args??[]))<=262144, 'Invalid MCP argv')
    if(nodeSource) {
      const snapshot=await snapshotNodeSource(home,plan,config)
      artifacts.push(...snapshot.artifacts)
      sourceTree=snapshot.sourceTree
    } else if(plan.details.providerKind==='npm') {
      const binary=langCare?langCareBinary():undefined
      const entrypoint=binary && d.binEntrypoint===binary.path
        ?join(d.providerPath,'node_modules','@langcare','langcare-mcp-fhir',binary.path):npmStdioEntrypoint(d)
      assert(installationSupport(plan,{allowCredentialReferences:true}).supported && entrypoint &&
        within(home,entrypoint) && config.command===process.execPath,
        'npm MCP must launch the pinned owned entrypoint with the current Node executable')
      if(langCare)assert(binary && config.cwd===undefined && matchesLangCareLaunch(config.args,entrypoint),
        'LangCare MCP launcher differs from the reviewed native argv')
      else if(fhirDsl)assert(config.cwd===undefined && matchesFhirDslLaunch(config.args,entrypoint),
        'FHIR DSL MCP launcher differs from the reviewed native argv')
      else assert(config.args?.[0]===entrypoint && JSON.stringify(config.args.slice(1))===JSON.stringify([...new Set(d.args??[])]),
        'npm MCP must launch the pinned owned entrypoint with the current Node executable')
      const lockPath=join(plan.details.providerPath,'package-lock.json')
      const providerReceipt=await json(join(d.providerPath,'dsh-med-receipt.json'))
      // The native receipt records the observed graph even if the catalog pins only the lockfile bytes.
      assert(providerReceipt.kind==='npm-mcp' && providerReceipt.packageName===d.packageName &&
        providerReceipt.version===d.version && providerReceipt.integrity===d.integrity &&
        providerReceipt.lockFileSha256===d.lockFileSha256 &&
        (d.lockIntegrity===undefined || providerReceipt.lockIntegrity===d.lockIntegrity),
        'npm MCP provider receipt changed')
      const lockBytes=await bytes(lockPath,8*1024*1024)
      const lockHash=hash(lockBytes)
      assert('sha256:'+hash(lockBytes.toString('utf8').replace(/\r\n/g,'\n'))===d.lockFileSha256,'npm MCP lock differs from its reviewed digest')
      if(process.env.ELECTRON_RUN_AS_NODE==='1'||'electron' in process.versions)config.env={...config.env,ELECTRON_RUN_AS_NODE:'1'}
      const entrypointHash=hash(await bytes(entrypoint,maxMcpLaunchArtifactBytes))
      if(binary)assert(entrypointHash===binary.sha256,'LangCare MCP binary differs from the reviewed release')
      artifacts.push({path:entrypoint,sha256:entrypointHash},{path:lockPath,sha256:lockHash})
      if(fhirDsl) {
        const path=join(d.providerPath,'node_modules','@fhir-dsl','mcp','dist','index.cjs')
        const sha256=hash(await bytes(path,maxMcpLaunchArtifactBytes))
        assert(entrypointHash===fhirDslCliSha256 && sha256===fhirDslLibrarySha256,'FHIR DSL files differ from the reviewed npm release')
        artifacts.push({path,sha256})
      }
      for(const [name,digest] of Object.entries(biomcpAnalysis?.adaptedFiles??{})) {
        const path=join(d.providerPath,'node_modules',d.packageName,...name.split('/'))
        const actual=path===entrypoint?entrypointHash:hash(await bytes(path))
        assert(actual===digest,'BioMCP analysis bundle differs from the reviewed adaptation')
        if(path!==entrypoint)artifacts.push({path,sha256:actual})
      }
      if(mirror) {
        const archive=await bytes(mirrorPath,maxMcpLaunchArtifactBytes)
        assert(archive.length===mirror.bytes && hash(archive)===mirror.sha256,'BioMCP WebR mirror differs from the published artifact')
        artifacts.push({path:mirrorPath,sha256:mirror.sha256})
      }
      if(pancrePalFulltext)for(const name of pancrePalFulltextFiles) {
        const path=join(d.providerPath,'node_modules',d.packageName,...name.split('/'))
        artifacts.push({path,sha256:hash(await bytes(path))})
      }
    } else {
      assert(isAbsolute(config.command) && within(home,config.command), 'MCP executable must be owned by the isolated preparation')
      if(scopedPypi) {
        const venv = join(d.providerPath,'venv')
        const python = process.platform==='win32' ? join(venv,'Scripts','python.exe') : join(venv,'bin','python')
        assert(within(home, d.providerPath) && config.command === python && pythonNoProxy,
          'Reviewed Python MCP must launch its owned environment')
        const provider = await json(join(d.providerPath,'dsh-med-receipt.json'))
        const discoveryDeferred = outcome.stages?.startup?.status === 'unverified'
        const reviewedTools = pathwayCommons ? pathwayCommonsTools
          : toolUniverseData ? new Set(toolUniverseData.tools) : metadataQuery && new Set([metadataQuery.tool])
        const matchesProvider = reviewedTools
          ? matchesPypiMcpProvider(plan, provider, reviewedTools, {discoveryDeferred})
          : matchesOmicverseRegistryProvider(plan, provider, {discoveryDeferred})
        assert(matchesProvider, 'Python MCP tools differ from the reviewed provider')
        const venvConfig = join(venv,'pyvenv.cfg')
        artifacts.push({path:venvConfig,sha256:hash(await bytes(venvConfig))})
        if(pathwayCommons)assert(matchesPathwayCommonsLaunch(config.args),'Pathway Commons launcher differs from the reviewed native argv')
        if(toolUniverseData)assert(matchesToolUniverseDataLaunch(config.args,toolUniverseData),'ToolUniverse data launcher differs from the reviewed native argv')
        const sourceModule=pathwayCommons
          ? {module:'tooluniverse/pathway_commons_tool.py',sha256:pathwayCommonsModuleSha256} : toolUniverseData
        if(sourceModule) {
          const lib=process.platform==='win32'?join(venv,'Lib'):join(venv,'lib')
          const pythonDirectories=process.platform==='win32'?['.']:(await readdir(lib)).filter(name=>/^python3\.\d+$/.test(name))
          assert(pythonDirectories.length===1,'Expected one ToolUniverse Python installation')
          const path=join(lib,pythonDirectories[0],'site-packages',...sourceModule.module.split('/'))
          assert(hash(await bytes(path))===sourceModule.sha256,'ToolUniverse implementation differs from the reviewed release')
          artifacts.push({path,sha256:sourceModule.sha256})
        }
        if(toolUniverseData?.id==='boltz') artifacts.push(...await snapshotToolUniverseBoltz(d.providerPath))
        if(toolUniverseData?.id==='ldsc') {
          const engine=join(d.providerPath,'ldsc-engine')
          const manifestPath=join(engine,'sagemed-source.json')
          const manifest=await bytes(manifestPath)
          assert(hash(manifest)===toolUniverseLdscManifestSha256,'LDSC engine manifest differs from the reviewed installation')
          artifacts.push({path:manifestPath,sha256:toolUniverseLdscManifestSha256})
          for(const [name,sha256] of Object.entries(JSON.parse(manifest).files)) {
            assert(/^(?:LICENSE|ldsc\.py|ldscore\/[a-z_]+\.py)$/.test(name) && /^[a-f0-9]{64}$/.test(sha256),'Invalid LDSC engine file reference')
            const path=join(engine,...name.split('/'))
            assert(hash(await bytes(path))===sha256,'LDSC engine file differs from the reviewed installation')
            artifacts.push({path,sha256})
          }
        }
        if(toolUniverseData?.id==='macs3') {
          const sources=[
            {name:'cykhash-2.0.1.tar.gz',integrity:'sha256:b4794bc9f549114d8cf1d856d9f64e08ff5f246bf043cf369fdb414e9ceb97f7',
              filename:'cykhash-2.0.1-cp313-cp313-linux_x86_64.whl'},
            {name:'macs3-3.0.4.tar.gz',integrity:'sha256:1c2c9cc219d136b026b5e517dcbc518c3f76b9c864b8b52f00c7902f11070aef',
              filename:'macs3-3.0.4-cp313-cp313-linux_x86_64.whl'},
          ]
          assert(Array.isArray(provider.sourceBuilds) && provider.sourceBuilds.length===sources.length,'MACS3 source build evidence is missing')
          for(const [index,source] of sources.entries()) {
            const build=provider.sourceBuilds[index]
            assert(build?.policy==='tooluniverse-macs3-3.0.4-cp313-linux-x64-v1' && build.platform==='linux-x64'
              && /^Python 3\.13\.\d+$/.test(build.buildPython) && build.source?.filename===source.name
              && build.source.integrity===source.integrity && build.wheel?.filename===source.filename
              && /^sha256:[a-f0-9]{64}$/.test(build.wheel.integrity)
              && provider.artifacts?.[source.filename]===build.wheel.integrity,'MACS3 source build differs from the reviewed installation')
            const path=join(d.providerPath,'artifacts',source.filename)
            const sha256=hash(await bytes(path,maxMcpLaunchArtifactBytes))
            assert(build.wheel.integrity==='sha256:'+sha256,'MACS3 built wheel differs from its installation receipt')
            artifacts.push({path,sha256})
          }
          const path=join(venv,'bin','macs3')
          artifacts.push({path,sha256:hash(await bytes(path))})
        }
        for (const wheel of toolUniverseData?.wheels??[]) {
          assert(provider.artifacts?.[wheel.filename]==='sha256:'+wheel.sha256,'ToolUniverse wheel does not match the preparation receipt')
          const artifact={path:join(d.providerPath,'artifacts',wheel.filename),sha256:wheel.sha256}
          assert(await artifactDigest(artifact)===artifact.sha256,'ToolUniverse wheel differs from the reviewed artifact')
          artifacts.push(artifact)
        }
        if(toolUniverseData?.sourceBuilds) {
          const sources=toolUniverseData.sourceBuilds
          const expectedPlatform=process.platform==='win32'?'win32-x64':'linux-x64'
          assert(Array.isArray(provider.sourceBuilds) && provider.sourceBuilds.length===sources.length,'ToolUniverse source build evidence is missing')
          for (const [index,source] of sources.entries()) {
            const build=provider.sourceBuilds[index]
            assert(build?.policy===`tooluniverse-${toolUniverseData.id}-cp313-${expectedPlatform}-v1`
              && build.platform===expectedPlatform && /^Python 3\.13\.\d+$/.test(build.buildPython)
              && build.root?.packageName===d.packageName && build.root.version===d.version && build.root.integrity===d.integrity
              && build.source?.filename===source.name && build.source.integrity===source.integrity && build.sourceEdit===source.sourceEdit
              && source.wheelFiles.includes(build.wheel?.filename) && /^sha256:[a-f0-9]{64}$/.test(build.wheel?.integrity)
              && provider.artifacts?.[build.wheel.filename]===build.wheel.integrity,'ToolUniverse source build differs from the reviewed installation')
            const path=join(d.providerPath,'artifacts',build.wheel.filename)
            const sha256=hash(await bytes(path))
            assert(build.wheel.integrity==='sha256:'+sha256,'ToolUniverse built wheel differs from its installation receipt')
            artifacts.push({path,sha256})
          }
        }
        if(toolUniverseData?.rRuntime) {
          const runtime=provider.rRuntime
          const expected=toolUniverseRRuntimeFor(toolUniverseData.id)
          assert(runtime?.policy===expected.policy && runtime.service===toolUniverseData.id
            && runtime.lockSha256===expected.lockSha256 && /^sha256:[a-f0-9]{64}$/.test(runtime.treeIntegrity??''),
            'ToolUniverse R runtime differs from the reviewed installation')
          sourceTree={root:join(d.providerPath,expected.directory),integrity:runtime.treeIntegrity,kind:expected.directory}
          await verifyMcpSourceTree(sourceTree)
        }
      }
      if(sourceOnly || d.providerKind==='github-pypi') {
        const venv=join(d.providerPath,'venv')
        const python=process.platform==='win32'?join(venv,'Scripts','python.exe'):join(venv,'bin','python')
        assert(within(home,d.providerPath) && config.command===python && pythonNoProxy,
          'GitHub Python MCP must launch its owned virtual environment')
        const providerReceipt=await json(join(d.providerPath,'dsh-med-receipt.json'))
        assert(providerReceipt.schemaVersion===1 && providerReceipt.repository===d.repository &&
          providerReceipt.revision===plan.revision, 'GitHub Python MCP provider receipt differs from the reviewed installation')
        if(sourceOnly) {
          assert(providerReceipt.kind==='github-python-mcp' && providerReceipt.sourceIntegrity===d.sourceIntegrity &&
            providerReceipt.installedSourceIntegrity===d.installedSourceIntegrity &&
            /^sha256:[a-f0-9]{64}$/.test(providerReceipt.treeIntegrity??'') &&
            JSON.stringify(providerReceipt.pythonRequirements)===JSON.stringify(d.pythonRequirements) &&
            providerReceipt.module===d.pythonModule && providerReceipt.object===d.pythonObject &&
            Array.isArray(providerReceipt.tools) && (providerReceipt.tools.length===0 || providerReceipt.tools.includes(d.expectedTool??d.selectedTool)),
            'GitHub Python MCP source or Tool differs from the reviewed installation')
          const root=join(d.providerPath,'source')
          const sourceDirectory=resolve(root,...d.pythonPath.split('/'))
          const workingDirectory=join(home,'dsh-med','mcp-work',d.serverName)
          const argv=config.args??[]
          assert(argv[0]==='-B' && argv[1]==='-c' && argv[3]===sourceDirectory && argv[4]===workingDirectory &&
            argv[5]===d.pythonModule && argv[6]===d.pythonObject &&
            JSON.stringify(argv.slice(7))===JSON.stringify([...new Set(d.args??[])]),
            'GitHub Python MCP launcher differs from the reviewed source and working directory')
          sourceTree={root,integrity:d.installedSourceIntegrity??d.sourceIntegrity}
          await verifyMcpSourceTree(sourceTree)
        } else {
          assert(providerReceipt.kind==='github-pypi-mcp' && providerReceipt.packageName===d.packageName &&
            providerReceipt.version===d.version && providerReceipt.dependencyContractProof?.declarationsPreserved===true &&
            providerReceipt.dependencyContractProof?.pipCheckPassed===true,
            'GitHub Python MCP provider receipt differs from the reviewed installation')
          if(clickHouse) {
            assert(isReviewedAppleHealthClickHousePlan(plan) && matchesAppleHealthClickHouseDiscovery(plan, providerReceipt.tools),
              'Apple Health ClickHouse runtime or selected Tool differs from the reviewed installation')
            const lib=join(venv,'lib')
            const pythonDirectories=(await readdir(lib)).filter(name=>/^python3\.\d+$/.test(name))
            assert(pythonDirectories.length===1,'Expected one Apple Health ClickHouse Python installation')
            for(const [file,sha256] of appleHealthClickHouseAdaptedFiles) {
              const path=join(lib,pythonDirectories[0],'site-packages',file)
              assert(hash(await bytes(path))===sha256,'Apple Health ClickHouse implementation differs from the reviewed bytes')
              artifacts.push({path,sha256})
            }
          }
          const paperSearch=reviewedPaperSearchRuntime(plan)
          if(paperSearch) {
            const recordPath=join(d.providerPath,paperSearch.receipt), recordBytes=await bytes(recordPath)
            const sha256=hash(recordBytes), record=JSON.parse(recordBytes)
            assert(record.schemaVersion===1 && record.policy===paperSearch.policy && record.revision===paperSearchSourceRevision
              && Array.isArray(record.files) && record.files.length===paperSearch.files.length
              && providerReceipt.dependencyContractProof.adaptationLedger?.some(row=>row.path===paperSearch.receipt && row.sha256===sha256),
              'Paper Search adaptation receipt differs from the native installation')
            artifacts.push({path:recordPath,sha256})
            for(const [index,[name,digest]] of paperSearch.files.entries()) {
              const file=record.files[index]
              assert(safeNodeSourcePath(file?.path) && file.path.startsWith('venv/') && file.path.endsWith('/'+name)
                && file.sha256===digest,'Unexpected Paper Search installation file')
              const path=join(d.providerPath,...file.path.split('/'))
              assert(hash(await bytes(path))===digest,'Paper Search implementation differs from the reviewed bytes')
              artifacts.push({path,sha256:digest})
            }
          }
        }
        const venvConfig=join(venv,'pyvenv.cfg')
        artifacts.push({path:venvConfig,sha256:hash(await bytes(venvConfig))})
      }
      artifacts.push({path:config.command,sha256:hash(await bytes(config.command,maxMcpLaunchArtifactBytes))})
    }
    for(const path of [plan.details.selectionFile,plan.details.providerPath&&join(plan.details.providerPath,'dsh-med-receipt.json')].filter(Boolean)) {
      assert(within(home,path),'MCP artifact escaped preparation');artifacts.push({path,sha256:hash(await bytes(path))})
    }
    if (oxoConfig !== undefined) {
      const args = plan.details.args
      assert(within(home,oxoConfig) && JSON.stringify(config.args?.slice(-args.length))===JSON.stringify(args),
        'ToolUniverse OxO launch does not use its reviewed configuration')
      assert(hash(await bytes(oxoConfig))===toolUniverseOxoConfigSha256, 'ToolUniverse OxO configuration differs from its reviewed digest')
      const names = (await bytes(plan.details.selectionFile)).toString('utf8').split('\n').filter(Boolean)
      assert(names.includes(plan.details.selectedTool) && names.every(tool => toolUniverseOxoTools.has(tool)),
        'ToolUniverse OxO selection contains an unexpected tool')
      if (outcome.stages?.startup?.status==='passed') {
        assert(outcome.tools?.includes(plan.details.selectedTool) && outcome.tools.every(tool => toolUniverseOxoTools.has(tool)),
          'ToolUniverse OxO discovery returned unexpected tools')
      }
      artifacts.push({path:oxoConfig,sha256:toolUniverseOxoConfigSha256})
    }
  } else {
    assert(d.providerKind==='remote' && config.transport==='streamable-http' && config.url===d.url,
      localDeepResearch?'Deep Research endpoint differs from its native receipt':'MCP must use the reviewed HTTPS endpoint from its native receipt')
    if (localDeepResearch) {
      assert(typeof config.url==='string' && deepResearchLoopbackUrl(config.url)===config.url,'Deep Research requires the prepared loopback URL')
      delete config.url
    }
  }
  const selected=plan.details.expectedTool??plan.details.selectedTool??plan.details.catalogMcpTool
  assert(selected===(outcome.plan.details.expectedTool??outcome.plan.details.selectedTool??outcome.plan.details.catalogMcpTool), 'MCP Entry Tool differs from the native receipt')
  if(pathwayCommons || toolUniverseData)assert(entryId==='mcp:mims-harvard/tooluniverse/'+selected,'ToolUniverse tool differs from the selected Entry')
  if(fhirDsl)assert(entryId==='mcp:awbx/fhir-dsl/'+selected, 'FHIR DSL Tool differs from the selected Entry')
  if((sourceOnly || nodeSource || clickHouse || fhirDsl || scopedPypi) && outcome.stages?.startup?.status==='passed')assert(outcome.tools?.includes(selected), 'Native startup did not discover the selected MCP Tool')
  const tools=selected?[selected]:(outcome.tools??plan.details.tools??[])
  assert(tools.length>0 && tools.length<=30 && tools.every(t=>typeof t==='string'&&(fhirDsl
    ? t===d.expectedTool : omicverseRegistry ? isOmicverseRegistryTool(plan,t) : /^[A-Za-z0-9_-]{1,80}$/.test(t))), 'MCP needs an explicit bounded tool selection')
  return {entryId,installationId:outcome.installationId,resolvedSource:plan.resolvedSource,config,tools,artifacts,...(credentials?{credentials}:{}),...(pythonNoProxy?{pythonNoProxy}:{}),...(sourceTree?{sourceTree}:{}),
    startupVerified:outcome.stages?.startup?.status==='passed',businessVerified:false,
    freezeScope:sourceTree?'Pinned source, launch files, configuration, tool selection and provider receipt.':'Owned launch/configuration/selection/provider-receipt files; transitive runtime dependencies are not fully attested.',portable:false}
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
    const publicEnvRefs = isReviewedTogoKeggPlan(record.data.plan) ? [togoKeggOptIn]
      : isReviewedFhirDslPlan(record.data.plan) ? [fhirDslResourceTypesEnv] : []
    const credentials = snapshot.credentials && publicEnvRefs.length ? {...snapshot.credentials,publicEnvRefs} : snapshot.credentials
    const useNativeStartupTimeout = isOmicverseRegistryPlan(record.data.plan)
      || ['borzoi','compass','chrombpnet','boltz','enformer','tangram','scanvi','cell2location','singler','slingshot','monocle3'].includes(reviewedToolUniverseDataPlan(record.data.plan)?.id)
    const config = useNativeStartupTimeout
      ? {...snapshot.config,startupTimeoutMs:process.platform==='win32'?240_000:120_000} : snapshot.config
    const catalogReviewed = record.data.plan?.verification === 'catalog-reviewed' && !record.data.plan?.requiresAllowUnreviewed
    results.push({...snapshot,config,...(credentials?{credentials}:{}),catalogReviewed,operationId:selected.operationId})
  }
  return results
}

// Called only for bindings produced by snapshotMcp, after revalidating the
// preparation. A deliberately deferred handshake is not a failed startup.
// Keep this distinction out of the serialized bundle and its stable digest.
export async function scopedStdioReady(root, mcp) {
  if (!/^[a-f0-9]{64}$/.test(mcp.operationId)) return false
  const job=await json(join(resolve(root),'ecosystem-state',mcp.operationId+'.json'))
  const startup=job.data?.stages?.startup?.status
  if (job.status!=='completed' || job.mcpSnapshot?.entryId!==mcp.entryId ||
      job.data?.installationId!==mcp.installationId || !['passed','unverified'].includes(startup)) return false
  const {config,artifacts}=mcp
  if (config.command===process.execPath) {
    // snapshotMcp already verified the entrypoint, lock and provider receipt.
    return mcp.resolvedSource.startsWith('npm:') && config.args?.length===1 &&
      isAbsolute(config.args[0]) && !config.cwd &&
      Object.entries(config.env??{}).every(([k,v])=>k==='ELECTRON_RUN_AS_NODE' && v==='1') &&
      artifacts.some(a=>a.path===config.args[0]) && artifacts.some(a=>basename(a.path)==='package-lock.json')
  }
  if (!mcp.pythonNoProxy || !artifacts.some(a=>a.path===config.command)) return false
  const home=await verifiedComponentHome(root,mcp.entryId)
  const {plan}=await json(join(home,'dsh-med','receipts',mcp.installationId+'.json'))
  const d=plan.details
  if (!pythonStdioProviders.includes(d.providerKind) || !within(home,d.providerPath) ||
      !installationSupport(plan,{allowCredentialReferences:true}).supported) return false
  const python=join(d.providerPath,'venv',...(process.platform==='win32'?['Scripts','python.exe']:['bin','python']))
  if (config.command!==python) return false
  // Source providers and specialized wheels are checked by snapshotMcp.
  // For an ordinary wheel also bind the exact native argv and wheel receipt.
  if (d.providerKind==='pypi') {
    const patch=await bytes(join(home,'cordis.patch.yml'))
    assert(hash(patch.toString('utf8').replace(/\r\n/g,'\n').trimEnd())===d.managedBlockSha256,
      'MCP launcher differs from its native installation receipt')
    const provider=await json(join(d.providerPath,'dsh-med-receipt.json'))
    assert(provider.kind==='pypi-mcp' && provider.schemaVersion===1 && provider.packageName===d.packageName &&
      provider.version===d.version && provider.integrity===d.integrity && provider.entrypoint===d.entrypoint,
      'Python MCP provider differs from its reviewed wheel')
  }
  return true
}

export async function verifyMcpArtifacts(receipts=[]) {
  for(const receipt of receipts) {
    for(const artifact of receipt.artifacts)assert(await artifactDigest(artifact)===artifact.sha256,'MCP dependency artifact changed or is missing; re-prepare the component on this machine')
    if(receipt.sourceTree)await verifyMcpSourceTree(receipt.sourceTree)
  }
}
