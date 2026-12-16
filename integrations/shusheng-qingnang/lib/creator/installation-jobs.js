import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFile} from 'node:child_process'
import {mkdir, readdir, lstat, readFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {promisify} from 'node:util'
import {componentHome} from './component-home.js'
import {snapshotSkill, resolveSkillImports} from './skill-imports.js'
import {cliInstallationSupport, isAppleHealthDuckDbCli, reviewedPubmedContactCli} from './cli-preparation.js'
import {installationSupport, snapshotMcp, resolveMcpImports} from './mcp-imports.js'
import {isFhirHydrantArtifact} from './fhirhydrant.js'
import {isSnomedMode} from './snomed.js'
import {isReviewedLangCare} from './langcare.js'
import {isLegacyOathPlan, isOathCompactPlan, oathCompactRevision} from './oath-mcp.js'
import {biomcpAnalysisRevision, biomcpSqliteRevision, isLegacyBiomcpAnalysisPlan, isLegacyBiomcpDatabasePlan, isReviewedBiomcpSqlitePlan, reviewedBiomcpAnalysisMode} from './biomcp-analysis.js'
import {isLegacyPancrePalFulltextPlan, isReviewedPancrePalFulltextDefault, pancrePalFulltextDefaultRevision} from './pancrepal-fulltext.js'
import {isLegacyPaperSearchAcm,isLegacyPaperSearchIeee,isPaperSearchAcmPlan,isReviewedPaperSearchAcm,isReviewedPaperSearchIeee,paperSearchAcmStdioRevision,paperSearchIeeeRevision} from './paper-search.js'
import {biomcpWhoRevision,isLegacyBiomcpWhoPlan,isReviewedBiomcpWhoPlan} from './biomcp-who.js'
import {aactLocalRevision,isAactLocalPlan,isHostedAactPlan} from './aact-local.js'
import {appleHealthDuckDbRevision,isLegacyAppleHealthDuckDbPlan,isReviewedAppleHealthDuckDbPlan} from './apple-health-duckdb.js'
import {appleHealthClickHouseRevision,isLegacyAppleHealthClickHousePlan,isReviewedAppleHealthClickHousePlan} from './apple-health-clickhouse.js'
import {appleHealthElasticsearchRevision,isLegacyAppleHealthElasticsearchPlan,isReviewedAppleHealthElasticsearchPlan} from './apple-health-elasticsearch.js'
import {medicalMcpsGwasRevision,isLegacyMedicalMcpsGwasPlan,isReviewedMedicalMcpsGwasPlan,medicalMcpsGraphRevision,isLegacyMedicalMcpsGraphPlan,isReviewedMedicalMcpsGraphPlan,everyCureNeo4jRevision,isLegacyEveryCurePlan,isReviewedEveryCurePlan} from './medical-mcps.js'
import {isLegacyPdbPlan,isReviewedPdbPlan,pdbStdioRevision} from './pdb-mcp.js'
import {isLegacyTaiwanHealthPlan,isReviewedTaiwanHealthPlan,taiwanHealthStdioRevision} from './taiwan-health-mcp.js'
import {deepResearchLoopbackRevision,isDeepResearchLoopbackPlan,isLegacyDeepResearchPlan} from './deep-research-mcp.js'
import {healthClawBackendRevision, isHealthClawCareGapsReviewPlan, isLegacyHealthClawPlan, isReviewedHealthClawBackendPlan} from './healthclaw-mcp.js'
import {isLegacyTogoKeggPlan, isReviewedTogoKeggPlan, togoKeggRevision} from './togo-mcp.js'
import {isLegacyFirecrawlPlan, isReviewedFirecrawlPlan} from './firecrawl.js'
import {isLegacyToolUniverseOxoPlan, reviewedToolUniverseOxoConfig, toolUniverseOxoRevision} from './tooluniverse-oxo.js'
import {fhirDslStdioRevision, isLegacyFhirDslPlan, isReviewedFhirDslPlan} from './fhir-dsl.js'
import {pathwayCommonsPreparationRevision, isLegacyPathwayCommonsPlan, isReviewedPathwayCommonsPlan} from './tooluniverse-pathway-commons.js'
import {toolUniverseDataPreparationRevision, isLegacyToolUniverseDataPlan, reviewedToolUniverseDataPlan} from './tooluniverse-local-data.js'
import {resolveCliImports} from './cli-imports.js'
import {snapshotPreparedCli} from './cli-preparation.js'
import {guardPath} from './paths.js'

const execFileP = promisify(execFile)
const hash = value => createHash('sha256').update(value).digest('hex')
const paperSearchRevision = 'paper-search-mcp-sdk1'
const dicomConfigRevision = 'dicom-mcp-config-path'
const healthClawConfigRevision = 'healthclaw-optional-service-settings'
const catalogMcpAliasRevision = 'reviewed-catalog-mcp-alias'
const mcpToolSelectionRevision = 'select-mcp-tool'
const legacyDeepCellRevision = 'deepcell-configured-source'
const deepCellConfigRevision = 'deepcell-overlay-compatibility'
const deepCellBuildPolicy = 'deepcell-overlay-compatibility-v2'
const fhirHydrantRevision = 'fhirhydrant-reviewed-stdio'
const pancrePalFulltextRevision = 'pancrepal-reviewed-fulltext'
const medplumInitializerRevision = 'medplum-reviewed-initializer'
const pubmedContactCliRevision = 'pubmed-cli-contact-at-launch'
const pubmedSearchSdkRevision = 'pubmed-search-sdk1-stderr'
const autosearchMcpSdkRevision = 'autosearch-mcp-sdk1'
const pubmedPublicRevision = 'pubmed-mcp-public-eutilities-v1'
const medikodeReleaseRevision = 'medikode-published-1.2.8'
const medicalDeviceCdkRevision = 'medical-device-cdk-synthesis'
const paperSearchAcmRevision = 'paper-search-acm-reviewed-source'
const snomedLockRevision = 'medical-terminologies-snomed-reviewed-lock'
const appleHealthCliRevision = 'apple-health-duckdb-cli-reviewed'
const appleHealthXmlRevision = 'apple-health-xml-standalone'
const appleHealthXmlCommit = '638e05a2451a6fb6e5e619e9f49a3052e0e99985'
const appleHealthXmlRepository = 'the-momentum/apple-health-mcp-server'
const appleHealthXmlTools = new Set(['get_xml_by_type', 'get_xml_structure', 'search_xml_content'])
const archivedMatlabSkillRevision = 'matlab-archived-skills-reviewed'
const matlabCommit = '81b41883296bb03ab746d39cea535a1e11296cca'
const matlabRepository = 'rrmaram2000/matlab-toolbox-skills'
const matlabSkills = new Set(['skills/matlab-deep-learning-v2', 'skills/matlab-image-processing-toolbox-v2',
  'skills/matlab-medical-imaging-toolbox-v2', 'skills/matlab-wavelet-toolbox-v2'])
const langCareRevision = 'langcare-configured-stdio'
const firecrawlRevision = 'firecrawl-reviewed-stdio'
const pythonCliReviewRevision = 'python-cli-reviewed-source'
const reviewedPythonCliSources = new Map([
  ['github:mdbabumiamssm/llms-universal-life-science-and-clinical-skills-?path=Skills%2FGenomics%2FSingle_Cell%2Fscverse_Ecosystem%2Fscanpy%2Frepo&bin=scanpy#9b94a3cde1d03e30639d2469d3d8672749898a8a', {
    command:'scanpy', manifest:'Skills/Genomics/Single_Cell/scverse_Ecosystem/scanpy/repo/pyproject.toml',
    digest:'75b935dda933ef62c10bc6bcb6fe097c81d1c42168c2f0b0e8a1c0878304db3b',
  }],
  ['github:pwwang/immunopipe?bin=immunopipe#41bef14338c0dd1683c87ed5d58778369787d0b3', {
    command:'immunopipe', manifest:'pyproject.toml',digest:'c3792ba6d51a2f3c6968d25c2797dd95138f05f80e9024b98538b8ee1b0a03b5',
  }],
  ['github:tiangzlab/omicsclaw?bin=oc#6fbd79f262e3fd3552efe9f675574ffb165019ab', {
    command:'oc', packageName:'omicsclaw', manifest:'pyproject.toml',digest:'ffa0b96c97f89477eff58d895f87165c8b3a0dcc4ec6363e6db73e1ebe4dcc6b',
  }],
  ['github:tiangzlab/omicsclaw?bin=omicsclaw#6fbd79f262e3fd3552efe9f675574ffb165019ab', {
    command:'omicsclaw', packageName:'omicsclaw', manifest:'pyproject.toml',digest:'ffa0b96c97f89477eff58d895f87165c8b3a0dcc4ec6363e6db73e1ebe4dcc6b',
  }],
  ['github:tiangzlab/omicsclaw?bin=oc-chat#6fbd79f262e3fd3552efe9f675574ffb165019ab', {
    command:'oc-chat', packageName:'omicsclaw', manifest:'pyproject.toml',digest:'ffa0b96c97f89477eff58d895f87165c8b3a0dcc4ec6363e6db73e1ebe4dcc6b',
  }],
  ['github:tiangzlab/omicsclaw?bin=omicsclaw-chat#6fbd79f262e3fd3552efe9f675574ffb165019ab', {
    command:'omicsclaw-chat', packageName:'omicsclaw', manifest:'pyproject.toml',digest:'ffa0b96c97f89477eff58d895f87165c8b3a0dcc4ec6363e6db73e1ebe4dcc6b',
  }],
])
const deepCellEnvRefs = ['DEEPCELL_DRY_RUN', 'DEEPCELL_MODEL_CACHE_DIR', 'DEEPCELL_OUTPUT_DIR', 'DEEPCELL_USE_GPU']
const reviewedNpmLockRevisions = new Map([
  ['medical-terminologies-reviewed-lock', {
    packageName: 'medical-terminologies-mcp', version: '1.12.1', serverName: 'medical-terminologies-m-ae36358c',
    integrity: 'sha512-QExfb1nO+CLlkkfFrScotr8SopKC6bDdjyPuZtDqsfMWxiCrY8w3QqqR4PjOwAKqt67sp17+Vd5RRu/+VV50uA==',
  }],
  ['biomcp-core-reviewed-lock', {
    packageName: 'biomcp', version: '1.5.0', serverName: 'biomcp-7c60af1e',
    integrity: 'sha512-4WeV7VzRg7qMszPEwF4QNKkY7KdBT7+5ee6WGq5QBbI5XDDe1mjWcrpfcYzU9gTsAICzQU5YgUcw5/2mvc8H2w==',
  }],
])
export function installationOperationId(argv, revision) {
  assert(revision === undefined || revision === paperSearchRevision || revision === dicomConfigRevision || revision === healthClawConfigRevision
    || revision === deepCellConfigRevision || revision === legacyDeepCellRevision || revision === fhirHydrantRevision || revision === pancrePalFulltextRevision
    || revision === medplumInitializerRevision || revision === pubmedContactCliRevision || revision === pubmedSearchSdkRevision || revision === pubmedPublicRevision
    || revision === autosearchMcpSdkRevision
    || revision === paperSearchAcmRevision || revision === snomedLockRevision || revision === appleHealthCliRevision || revision === appleHealthXmlRevision
    || revision === archivedMatlabSkillRevision || revision === appleHealthDuckDbRevision || revision === appleHealthClickHouseRevision || revision === langCareRevision
    || revision === appleHealthElasticsearchRevision || revision === medicalMcpsGwasRevision || revision === medicalMcpsGraphRevision || revision === everyCureNeo4jRevision
    || revision === pdbStdioRevision || revision === taiwanHealthStdioRevision || revision === deepResearchLoopbackRevision || revision === healthClawBackendRevision || revision === togoKeggRevision
    || revision === catalogMcpAliasRevision || revision === mcpToolSelectionRevision || revision === toolUniverseOxoRevision || revision === fhirDslStdioRevision
    || revision === pathwayCommonsPreparationRevision || revision === toolUniverseDataPreparationRevision
    || revision === firecrawlRevision || revision === pythonCliReviewRevision || revision === oathCompactRevision || revision === biomcpSqliteRevision || revision === biomcpAnalysisRevision
    || revision === pancrePalFulltextDefaultRevision || revision === biomcpWhoRevision
    || revision === paperSearchAcmStdioRevision || revision === paperSearchIeeeRevision
    || revision === aactLocalRevision || revision === medikodeReleaseRevision || revision === medicalDeviceCdkRevision
    || reviewedNpmLockRevisions.has(revision), 'Invalid installation preparation revision')
  return hash(JSON.stringify(revision === undefined ? argv : {argv, revision}))
}

function reviewedPaperSearch(plan) {
  const d = plan?.details
  return plan?.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && (plan.type === 'mcp' ? d?.providerKind === 'pypi' && d.entrypoint === 'paper-search-mcp'
      : plan.type === 'cli' && d?.providerKind === 'pypi-cli' && d.entrypoint === 'paper-search')
    && d.packageName === 'paper-search-mcp' && d.version === '0.1.4'
    && d.integrity === 'sha256:3942b91391093d6b818ac3e15878adc80cb72a7c61c33152c1e57e5eefee6676'
}

function reviewedNpmLockRevision(plan) {
  const d = plan?.details
  if (plan?.type !== 'mcp' || plan.verification !== 'catalog-reviewed' || plan.requiresAllowUnreviewed !== false
    || d?.providerKind !== 'npm' || d.bin !== d.packageName) return undefined
  for (const [revision, release] of reviewedNpmLockRevisions) {
    if (d.packageName === release.packageName && d.version === release.version
      && d.serverName === release.serverName && d.integrity === release.integrity) return revision
  }
}

function reviewedPythonCliSource(plan) {
  if (typeof plan?.resolvedSource !== 'string') return false
  const locator = plan.resolvedSource.replace(/^github:[^?#]+/, repository => repository.toLowerCase())
  const source = reviewedPythonCliSources.get(locator)
  const d = plan?.details
  return source !== undefined && plan.type === 'cli' && d?.providerKind === 'github-pypi'
    && plan.resolvedSource.endsWith('#'+plan.revision) && d.entrypoint === source.command && d.packageName === (source.packageName ?? source.command)
    && d.sourceManifest === source.manifest && d.sourceEvidence?.[source.manifest] === source.digest
}

function isDicomWheel(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && d?.providerKind === 'pypi' && d.packageName === 'dicom-mcp' && d.entrypoint === 'dicom-mcp'
    && d.version === '0.1.1' && d.integrity === 'sha256:5ddcdf8ded8d5008847fc3a35d76fc1d634e351fc042e80b9c7210ba59e2c34b'
    && (d.args === undefined || Array.isArray(d.args) && d.args.length === 0)
}

function isAppleHealthXmlToolPlan(plan) {
  return plan?.type === 'mcp' && plan.revision === appleHealthXmlCommit
    && plan.details?.repository === `https://github.com/${appleHealthXmlRepository}`
    && appleHealthXmlTools.has(plan.details.expectedTool)
}

function isLegacyAppleHealthXmlPlan(plan) {
  return isAppleHealthXmlToolPlan(plan) && plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true
    && plan.resolvedSource === `github:${appleHealthXmlRepository}#${appleHealthXmlCommit}`
    && plan.details.providerKind === 'github-pypi' && JSON.stringify(plan.details.requiredEnvRefs) === '["DUCKDB_FILENAME"]'
}

function isReviewedAppleHealthXmlPlan(plan) {
  return isAppleHealthXmlToolPlan(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.resolvedSource === `github:${appleHealthXmlRepository}?path=.#${appleHealthXmlCommit}`
    && plan.details.providerKind === 'github-python' && plan.details.serverName === 'apple-health-xml'
    && plan.details.pythonModule === 'app.mcp.v1.tools.xml_reader' && plan.details.pythonObject === 'xml_reader_router'
    && plan.details.sourceIntegrity === 'sha256:3e923ac8cdc4e2a0a0ae3ef61551f08d83568b0881a895706d4c2e49a358c30b'
    && JSON.stringify(plan.details.envRefs) === '["RAW_XML_PATH"]' && JSON.stringify(plan.details.requiredEnvRefs) === '[]'
}

function isArchivedMatlabSkillPlan(plan) {
  return plan?.type === 'skill' && plan.revision === matlabCommit
    && plan.resolvedSource === `github:${matlabRepository}#${matlabCommit}`
    && plan.details?.repository === `https://github.com/${matlabRepository}`
    && matlabSkills.has(plan.details.subpath)
    && plan.details.skillSourceArchive === `matlab-toolbox-skills-${matlabCommit}.zip`
}

function isDeepCellBuild(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && plan.revision === '52394602b442f25808b5c6f96d7be1029d1cbf04'
    && d?.providerKind === 'github-pypi' && typeof d.repository === 'string'
    && d.repository.toLowerCase() === 'https://github.com/lynnlangit/precision-medicine-mcp'
    && d.packageName === 'mcp-deepcell' && d.version === '0.2.0' && d.serverName === 'generate_segmentation_o-da954ae9'
    && d.pythonModule === 'mcp_deepcell.__main__' && d.sourceManifest === 'servers/mcp-deepcell/pyproject.toml'
    && d.sourceEvidence?.[d.sourceManifest] === '629ee32585ace33793c72ab5839523f354b135b549cf879a301364c3b9606d26'
    && JSON.stringify(d.envRefs) === JSON.stringify(deepCellEnvRefs)
}

function isMedplumInitializer(plan) {
  const d = plan?.details
  return plan?.type === 'cli' && plan.resolvedSource === 'npm:create-medplum@5.1.39?bin=medplum'
    && d?.providerKind === 'npm' && d.packageName === 'create-medplum' && d.version === '5.1.39'
    && d.bin === 'medplum' && d.binEntrypoint === 'dist/esm/index.mjs'
    && d.integrity === 'sha512-YNdrzJ8zvVu2LOlFGZRHHnA+IL3iRIpIOA3pNQmlq0GiI1WFHnPS6ZQWtRbbDQjlAqJnImgV2nSDqWnVd2jDAQ=='
}

function reviewedPubmedSearch(plan) {
  const revision = 'f56aa71342adbc3725901532b5f0e464219d27c8'
  if (plan?.revision !== revision || plan.verification !== 'catalog-reviewed' || plan.requiresAllowUnreviewed !== false) return false
  if (plan.type === 'cli') return reviewedPubmedContactCli(plan)
  const d = plan.details
  return plan.type === 'mcp' && plan.resolvedSource === `github:wavelovey/pubmed_search#${revision}`
    && d?.providerKind === 'github-pypi' && d.repository === 'https://github.com/wavelovey/pubmed_search'
    && d.packageName === 'pubmed-search' && d.version === '0.1.0' && d.entrypoint === 'pubmed-search'
    && d.transport === 'stdio' && d.serverName === 'pubmed-search-e5daccd1' && d.expectedTool === 'pubmed_search'
    && d.sourceManifest === 'pyproject.toml'
    && d.sourceEvidence?.['pyproject.toml'] === 'b83980af8a422d3b56b4bd12f2479232cf4d69fbee12f37e62f4e4992f29d995'
    && JSON.stringify(d.envRefs) === '["ENTREZ_EMAIL"]'
}

function preparedPubmedSearchSdk1(plan) {
  return plan?.details?.sourceBuildPolicy === pubmedSearchSdkRevision && plan.details.pythonRequirements?.includes('mcp==1.30.0') === true
}

function reviewedAutosearchMcp(plan) {
  const d = plan?.details
  const revision = '00ad54c022a3effb9e848bb70b158b79584f6014'
  return plan?.type === 'mcp' && plan.revision === revision && plan.verification === 'catalog-reviewed'
    && plan.requiresAllowUnreviewed === false && /^github:0xmariowu\/autosearch#[a-f0-9]{40}$/i.test(plan.resolvedSource ?? '')
    && plan.resolvedSource.endsWith('#' + revision) && d?.providerKind === 'github-pypi' && d.transport === 'stdio'
    && d.repository?.toLowerCase() === 'https://github.com/0xmariowu/autosearch'
    && d.packageName === 'autosearch' && d.version === '2026.04.26.2' && d.entrypoint === 'autosearch-mcp'
    && d.sourceManifest === 'pyproject.toml'
    && d.sourceEvidence?.['pyproject.toml'] === '3da7a5311d0e85ea4df8f5caf7313947d078c41508f0d56c0730fbbe38fc644b'
}

function pubmedPublicSourcePlan(plan) {
  const d = plan?.details
  const revision = 'dc33e3c301aeafb817aea99825e1d74e9ae81f6f'
  if (plan?.revision !== revision || d?.providerKind !== 'github-pypi' || d.repository !== 'https://github.com/chrismannina/pubmed-mcp'
    || d.packageName !== 'pubmed-mcp-server' || d.version !== '1.0.0' || d.entrypoint !== 'pubmed-mcp'
    || d.sourceManifest !== 'pyproject.toml'
    || d.sourceEvidence?.['pyproject.toml'] !== 'b5a73e4046244b243718384393103caad966402fbd40afd0226e2436fc06e498') return false
  if (plan.type === 'cli') return plan.resolvedSource === `github:chrismannina/pubmed-mcp?bin=pubmed-mcp#${revision}`
  return plan.type === 'mcp' && plan.resolvedSource === `github:chrismannina/pubmed-mcp#${revision}`
    && d.transport === 'stdio' && d.serverName === 'pubmed-mcp-6c5a9841'
}

function isMedicalDeviceCdkPlan(plan) {
  const repository = 'aws-samples/amazon-bedrock-agents-healthcare-lifesciences'
  const revision = '996056562151b226065c611d5708562253c0055c'
  const d = plan?.details
  return plan?.type === 'cli' && plan.revision === revision && d?.providerKind === 'github-npm'
    && plan.resolvedSource === `github:${repository}?path=agents_catalog%2F26-Medical-Device-Agent&bin=cdk-app#${revision}`
    && d.repository === `https://github.com/${repository}` && d.packageName === 'medical-device-fargate-deployment'
    && d.version === '0.1.0' && d.bin === 'cdk-app' && d.sourceEntrypointKind === 'deployment-app'
}

function pendingPreparationRevision(job, receipt) {
  const completed = receipt?.data?.plan
  if (receipt?.status === 'completed' && isLegacyHealthClawPlan(completed) && completed.verification === 'catalog-reviewed') {
    return healthClawBackendRevision
  }
  if (receipt?.status === 'completed' && isLegacyPancrePalFulltextPlan(completed)
    && completed.verification === 'catalog-reviewed' && completed.requiresAllowUnreviewed === false) return pancrePalFulltextDefaultRevision
  if (receipt?.status === 'completed' && reviewedPaperSearch(completed) && !completed.details.pythonRequirements?.length) return paperSearchRevision
  if (receipt?.status === 'completed' && isPaperSearchAcmPlan(completed) && completed.details.sourceBuildPolicy === undefined
    && completed.verification === 'catalog-reviewed' && completed.requiresAllowUnreviewed === false) return paperSearchAcmStdioRevision
  const previousWho = receipt?.status === 'completed' ? completed : receipt?.status === 'failed' ? receipt.plan : undefined
  if (isLegacyBiomcpWhoPlan(previousWho) && previousWho.verification === 'catalog-reviewed'
    && previousWho.requiresAllowUnreviewed === false) return biomcpWhoRevision
  if (receipt?.status === 'completed' && reviewedPubmedSearch(completed) && !preparedPubmedSearchSdk1(completed)) return pubmedSearchSdkRevision
  if (receipt?.status === 'completed' && reviewedAutosearchMcp(completed) && completed.details.sourceBuildPolicy === undefined) return autosearchMcpSdkRevision
  if (receipt?.status === 'completed' && pubmedPublicSourcePlan(completed) && completed.details.sourceBuildPolicy === undefined) return pubmedPublicRevision
  if (receipt?.status === 'completed' && isDeepCellBuild(completed) && completed.verification === 'catalog-reviewed'
    && completed.requiresAllowUnreviewed === false && completed.details.sourceBuildPolicy === undefined) return deepCellConfigRevision
  const planned = job?.result?.data?.plan
  if (!receipt && job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && planned?.type === 'cli' && planned.verification === 'catalog-reviewed' && planned.requiresAllowUnreviewed === false
    && ['stdio-mcp', 'http-mcp'].includes(job.result.adapter?.protocol)) return mcpToolSelectionRevision
  if (job?.status === 'failed' && job.result?.operationPerformed === false && typeof job.entryId === 'string' && job.entryId.startsWith('mcp:')
    && job.error === 'Installer preflight does not match the selected Entry') return catalogMcpAliasRevision
  if (job?.result?.operationPerformed === false && ['requires-native-adapter', 'requires-configuration', 'requires-review'].includes(job.result.status)) {
    if (isLegacyHealthClawPlan(planned)) return healthClawBackendRevision
    if (isLegacyTogoKeggPlan(planned)) return togoKeggRevision
    if (isLegacyToolUniverseOxoPlan(planned)) return toolUniverseOxoRevision
    if (isLegacyFhirDslPlan(planned)) return fhirDslStdioRevision
    if (isLegacyPathwayCommonsPlan(planned)) return pathwayCommonsPreparationRevision
    if (isLegacyToolUniverseDataPlan(planned)) return toolUniverseDataPreparationRevision
  }
  if (job?.result?.operationPerformed === false && ['requires-configuration', 'requires-review'].includes(job.result.status)
    && planned?.requiresAllowUnreviewed === true && isArchivedMatlabSkillPlan(planned)) return archivedMatlabSkillRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyAppleHealthXmlPlan(planned)) return appleHealthXmlRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyAppleHealthDuckDbPlan(planned)) return appleHealthDuckDbRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyAppleHealthClickHousePlan(planned)) return appleHealthClickHouseRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyAppleHealthElasticsearchPlan(planned)) return appleHealthElasticsearchRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyMedicalMcpsGwasPlan(planned)) return medicalMcpsGwasRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyMedicalMcpsGraphPlan(planned)) return medicalMcpsGraphRevision
  if (!receipt && job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyEveryCurePlan(planned)) return everyCureNeo4jRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyPdbPlan(planned)) return pdbStdioRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyTaiwanHealthPlan(planned)) return taiwanHealthStdioRevision
  if (!receipt && job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyDeepResearchPlan(planned)) return deepResearchLoopbackRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && planned?.verification === 'provider-metadata' && planned.requiresAllowUnreviewed === true
    && isMedicalDeviceCdkPlan(planned)) return medicalDeviceCdkRevision
  if (job?.result?.operationPerformed === false
    && ['requires-native-adapter', 'requires-configuration', 'requires-review'].includes(job.result.status)
    && isHostedAactPlan(planned)) return aactLocalRevision
  if (['requires-native-adapter', 'requires-configuration', 'requires-review'].includes(job?.result?.status)
    && job.result.operationPerformed === false && pubmedPublicSourcePlan(planned)
    && planned.details.sourceBuildPolicy === undefined) return pubmedPublicRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyBiomcpWhoPlan(planned) && planned.verification === 'provider-metadata'
    && planned.requiresAllowUnreviewed === true) return biomcpWhoRevision
  if (job?.result?.status === 'unsupported' && job.result.operationPerformed === false) {
    if (planned?.type === 'cli' && planned.revision === '0275541192e5875baa17085483586dd76b26c84e'
      && planned.details?.packageName === '@medikode/mcp-server' && planned.details.version === '1.2.9'
      && planned.resolvedSource === 'github:open-medica/open-medical-skills?path=plugins%2Fmedikode-medical-coding-platform&bin=medikode-mcp-server#0275541192e5875baa17085483586dd76b26c84e') return medikodeReleaseRevision
    if (isLegacyPaperSearchIeee(planned)) return paperSearchIeeeRevision
    if (isLegacyPaperSearchAcm(planned)) return paperSearchAcmStdioRevision
  }
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && planned?.verification === 'provider-metadata' && planned.requiresAllowUnreviewed === true
    && reviewedPythonCliSource(planned)) return pythonCliReviewRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && isLegacyFirecrawlPlan(planned)) return firecrawlRevision
  if (['requires-native-adapter','requires-configuration'].includes(job?.result?.status) && job.result.operationPerformed === false
    && planned?.verification === 'provider-metadata' && planned.requiresAllowUnreviewed === true
    && isFhirHydrantArtifact(planned.details) && planned.details.lockFileSha256 === undefined) return fhirHydrantRevision
  if (job?.result?.status === 'requires-configuration' && job.result.operationPerformed === false) {
    if (isLegacyOathPlan(planned)) return oathCompactRevision
    if (isLegacyBiomcpDatabasePlan(planned)) return biomcpSqliteRevision
    if (isLegacyBiomcpAnalysisPlan(planned)) return biomcpAnalysisRevision
    if (reviewedPubmedSearch(planned) && !preparedPubmedSearchSdk1(planned)) return pubmedSearchSdkRevision
    if (planned?.installability === 'configure' && reviewedPubmedContactCli(planned)) return pubmedContactCliRevision
    if (planned?.verification === 'provider-metadata' && planned.requiresAllowUnreviewed === true
      && planned.installability === 'configure' && isAppleHealthDuckDbCli(planned)) return appleHealthCliRevision
    if (isDicomWheel(planned) && planned.verification === 'provider-metadata'
      && planned.requiresAllowUnreviewed && !planned.details.envRefs?.length) return dicomConfigRevision
    if (isLegacyPancrePalFulltextPlan(planned) && ['catalog-reviewed','provider-metadata'].includes(planned.verification)) return pancrePalFulltextDefaultRevision
  }
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false && isReviewedLangCare(planned)) return langCareRevision
  if (job?.result?.status === 'requires-native-adapter' && job.result.operationPerformed === false
    && planned?.details?.lockFileSha256 === undefined) {
    if (planned?.verification === 'provider-metadata' && planned.requiresAllowUnreviewed === true) {
      if (isPaperSearchAcmPlan(planned)) return paperSearchAcmStdioRevision
      if (isSnomedMode(planned)) return snomedLockRevision
    }
    if (isMedplumInitializer(planned) && planned.verification === 'provider-metadata' && planned.requiresAllowUnreviewed === true) return medplumInitializerRevision
    if (isDeepCellBuild(planned) && planned.verification === 'provider-metadata' && planned.requiresAllowUnreviewed
      && planned.details.requiredEnvRefs === undefined) return deepCellConfigRevision
    return reviewedNpmLockRevision(planned)
  }
}

export function acceptsPreparationRevision(plan, revision) {
  if (revision === undefined) return true
  if (revision === fhirDslStdioRevision) return isReviewedFhirDslPlan(plan)
  if (revision === pathwayCommonsPreparationRevision) return isReviewedPathwayCommonsPlan(plan)
  if (revision === toolUniverseDataPreparationRevision) return reviewedToolUniverseDataPlan(plan)!==undefined
  if (revision === mcpToolSelectionRevision) return plan?.type === 'cli' && installationSupport(plan).status === 'select-mcp-tool'
  if (revision === archivedMatlabSkillRevision) return isArchivedMatlabSkillPlan(plan)
    && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && (plan.installability === undefined || plan.installability === 'ready')
  if (revision === appleHealthXmlRevision) return isReviewedAppleHealthXmlPlan(plan)
  if (revision === appleHealthDuckDbRevision) return isReviewedAppleHealthDuckDbPlan(plan)
  if (revision === appleHealthClickHouseRevision) return isReviewedAppleHealthClickHousePlan(plan)
  if (revision === appleHealthElasticsearchRevision) return isReviewedAppleHealthElasticsearchPlan(plan)
  if (revision === medicalMcpsGwasRevision) return isReviewedMedicalMcpsGwasPlan(plan)
  if (revision === medicalMcpsGraphRevision) return isReviewedMedicalMcpsGraphPlan(plan)
  if (revision === everyCureNeo4jRevision) return isReviewedEveryCurePlan(plan)
  if (revision === pdbStdioRevision) return isReviewedPdbPlan(plan)
  if (revision === taiwanHealthStdioRevision) return isReviewedTaiwanHealthPlan(plan)
  if (revision === deepResearchLoopbackRevision) return isDeepResearchLoopbackPlan(plan)
  if (revision === healthClawBackendRevision) return isReviewedHealthClawBackendPlan(plan) || isHealthClawCareGapsReviewPlan(plan)
  if (revision === togoKeggRevision) return isReviewedTogoKeggPlan(plan)
  if (revision === toolUniverseOxoRevision) return reviewedToolUniverseOxoConfig(plan) !== undefined
  if (revision === catalogMcpAliasRevision) {
    const d = plan?.details, alias = d?.catalogMcpToolAlias
    return plan?.type === 'mcp' && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
      && typeof alias?.sourceName === 'string' && typeof alias.protocolName === 'string'
      && alias.sourceName === d.catalogMcpTool && alias.protocolName === d.expectedTool
      && /^[A-Za-z0-9_-]{1,80}$/.test(alias.sourceName) && /^[A-Za-z0-9_-]{1,80}$/.test(alias.protocolName)
  }
  if (revision === aactLocalRevision) return isAactLocalPlan(plan)
  if (revision === medicalDeviceCdkRevision) return isMedicalDeviceCdkPlan(plan)
    && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
  if (revision === medikodeReleaseRevision) return plan?.type === 'cli' && plan.verification === 'catalog-reviewed'
    && plan.requiresAllowUnreviewed === false && plan.resolvedSource === 'npm:@medikode/mcp-server@1.2.8?bin=medikode-mcp-server'
    && plan.details?.providerKind === 'npm'
    && plan.details.integrity === 'sha512-uKM0uwfS0n0oEu2y9JRQOtxqV0LvDuQwxFqtq0i3nZP+LUSphzrIxSc6HcXGTrieNXbHegbABuFm1XIBoxy8Mw=='
  if (revision === pubmedPublicRevision) return pubmedPublicSourcePlan(plan) && plan.verification === 'catalog-reviewed'
    && plan.requiresAllowUnreviewed === false && plan.details.sourceBuildPolicy === pubmedPublicRevision
    && plan.details.pythonRequirements?.includes('mcp==1.30.0')
    && JSON.stringify(plan.details.requiredEnvRefs) === '["PUBMED_EMAIL"]'
    && plan.details.envRefs?.includes('PUBMED_API_KEY')
  if (revision === oathCompactRevision) return isOathCompactPlan(plan)
    && Array.isArray(plan.details.envRefs) && plan.details.envRefs.length === 0
    && Array.isArray(plan.details.requiredEnvRefs) && plan.details.requiredEnvRefs.length === 0
  if (revision === biomcpSqliteRevision) return isReviewedBiomcpSqlitePlan(plan)
  if (revision === biomcpAnalysisRevision) return reviewedBiomcpAnalysisMode(plan)!==undefined
  if (revision === biomcpWhoRevision) return isReviewedBiomcpWhoPlan(plan)
  if (revision === paperSearchRevision) return reviewedPaperSearch(plan) && plan.details.pythonRequirements?.includes('mcp==1.30.0')
  if (revision === dicomConfigRevision) return isDicomWheel(plan) && plan.verification === 'catalog-reviewed'
    && plan.requiresAllowUnreviewed === false && plan.details.serverName === 'dicom-mcp-configured'
    && JSON.stringify(plan.details.envRefs) === '["DICOM_MCP_CONFIG_PATH"]'
    && JSON.stringify(plan.details.requiredEnvRefs) === '["DICOM_MCP_CONFIG_PATH"]'
    && plan.details.pythonRequirements?.includes('mcp==1.30.0') === true
  if (revision === healthClawConfigRevision) return isReviewedHealthClawBackendPlan(plan) || (isLegacyHealthClawPlan(plan)
    && plan.verification === 'catalog-reviewed' && JSON.stringify(plan.details.requiredEnvRefs) === '[]')
  if (revision === deepCellConfigRevision || revision === legacyDeepCellRevision) return isDeepCellBuild(plan)
    && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.details.sourceBuildPolicy === deepCellBuildPolicy && JSON.stringify(plan.details.requiredEnvRefs) === '["DEEPCELL_OUTPUT_DIR"]'
  if (revision === fhirHydrantRevision) return plan?.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && isFhirHydrantArtifact(plan.details) && (plan.type === 'cli' || plan.type === 'mcp' && plan.details.serverName === 'fhirhydrant'
      && plan.details.transport === 'stdio'
      && plan.details.lockFileSha256 === 'sha256:24fe4d68fb809a3cacee9323edcdbc0c7e10de953232e494b211171f7b2d9178'
      && plan.details.requiredEnvRefs?.includes('FHIR_AUTH') && plan.details.requiredEnvRefs?.includes('FHIR_SERVER_URL'))
  if (revision === pancrePalFulltextDefaultRevision) return isReviewedPancrePalFulltextDefault(plan)
  if (revision === paperSearchIeeeRevision) return isReviewedPaperSearchIeee(plan)
  if (revision === paperSearchAcmStdioRevision) return isReviewedPaperSearchAcm(plan)
  if (revision === pancrePalFulltextRevision) return isReviewedPancrePalFulltextDefault(plan)
    || isLegacyPancrePalFulltextPlan(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
  if (revision === medplumInitializerRevision) return isMedplumInitializer(plan)
    && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
  if (revision === paperSearchAcmRevision) return isPaperSearchAcmPlan(plan)
    && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
  if (revision === snomedLockRevision) return isSnomedMode(plan)
    && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.details.lockFileSha256 === 'sha256:07c9018f4d4afdde2b72137c4a3e09c1cc4e6f0be8930aa43ae2715488b0d4b5'
  if (revision === appleHealthCliRevision) return isAppleHealthDuckDbCli(plan)
    && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
  if (revision === langCareRevision) return isReviewedLangCare(plan)
  if (revision === pythonCliReviewRevision) return reviewedPythonCliSource(plan) && cliInstallationSupport(plan).supported
    && (!plan.details.entrypoint.endsWith('-chat') || plan.details.sourceBuildPolicy === 'omicsclaw-interactive-dependencies-v1')
  if (revision === firecrawlRevision) return isReviewedFirecrawlPlan(plan)
  if (revision === pubmedContactCliRevision) return reviewedPubmedContactCli(plan)
  if (revision === pubmedSearchSdkRevision) return reviewedPubmedSearch(plan) && preparedPubmedSearchSdk1(plan)
  if (revision === autosearchMcpSdkRevision) return reviewedAutosearchMcp(plan)
    && plan.details.sourceBuildPolicy === autosearchMcpSdkRevision && plan.details.pythonRequirements?.includes('mcp==1.30.0') === true
  return revision === reviewedNpmLockRevision(plan) && /^sha256:[a-f0-9]{64}$/.test(plan.details.lockFileSha256 ?? '')
    && (!plan.details.envRefs?.length || plan.details.requiredEnvRefs?.length === 0)
}
const stamp = () => new Date().toISOString()
const copy = value => JSON.parse(JSON.stringify(value))
const safeLog = text => String(text).replace(/https?:\/\/[^\s<>"']+/g, value => {
  try {const url = new URL(value); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; return url.toString()} catch {return '[url]'}
}).replace(/((?:authorization|api[_-]?key|token|password|secret)\s*[:=]\s*)[^\s,]+/gi, '$1[redacted]').slice(-6000)
const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  try {process.kill(pid, 0); return true} catch (error) {return error.code !== 'ESRCH'}
}

// DSH-Med installation identity, pinned to the current native install.ts.
function nativeId(plan) {
  const d = plan.details ?? {}
  return plan.type + '-' + hash(JSON.stringify([plan.type, plan.resolvedSource, plan.profile ?? null,
    plan.destination ?? null, d.packageName ?? null, d.providerKind ?? null, d.providerPath ?? null,
    d.providerId ?? null, d.serverName ?? null, d.skill ?? null, d.entrypoint ?? null,
    d.version ?? null, d.integrity ?? null, d.sha256 ?? null, d.stripComponents ?? null])).slice(0, 24)
}

const materializePlan = plan => ({...plan, details: {...plan.details,
  ...(plan.details?.launchEntrypoint ? {entrypoint: plan.details.launchEntrypoint} : {})}})
export function planIdentity(plan) {
  const d = plan.details ?? {}
  return {installationId: nativeId(materializePlan(plan)), revision: plan.revision ?? null,
    selectedTool: d.expectedTool ?? d.selectedTool ?? d.catalogMcpTool ?? null, envRefs: [...(d.envRefs ?? [])].sort(),
    requiredEnvRefs: [...(d.requiredEnvRefs ?? [])].sort(),
    requiredArgs: d.requiredArgs ?? [], headerBindings: d.headerBindings ?? [],
    verification: plan.verification ?? null, requiresAllowUnreviewed: !!plan.requiresAllowUnreviewed}
}

async function linuxProcessIds(matches) {
  const pids = [], uid = process.getuid()
  for (const name of await readdir('/proc')) {
    const pid = Number(name)
    if (!/^\d+$/.test(name) || !Number.isSafeInteger(pid) || pid === process.pid) continue
    const path = join('/proc', name)
    try {
      if ((await lstat(path)).uid !== uid) continue
      if (matches(await readFile(join(path, 'cmdline'), 'utf8'))) pids.push(pid)
    } catch (error) {
      // A process can exit between the directory scan and the read.
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error
    }
  }
  return pids
}

async function processesIn(home, readOptional) {
  const locks = []
  for (const type of ['mcp', 'cli']) {
    const providerDir = join(home, 'dsh-med', 'providers', type)
    for (const name of await readdir(providerDir).catch(error => {if (error.code !== 'ENOENT') throw error; return []})) {
      if (!name.endsWith('.dsh-med.lock')) continue
      const lock = await readOptional(join(providerDir, name))
      locks.push({name, pid: lock?.pid ?? null, alive: alive(lock?.pid)})
    }
  }
  // An interrupted parent can leave pip running after its provider lock owner
  // exits. Only return process ids; command lines never enter receipts or UI.
  const normalized = resolve(home).replaceAll('\\','/').toLowerCase()
  const matches = command => String(command ?? '').replaceAll('\\','/').toLowerCase().includes(normalized)
  try {
    let pids, basis = 'process-list'
    try {
      const result = process.platform === 'win32'
        ? await execFileP('powershell.exe', ['-NoProfile','-NonInteractive','-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress'], {windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024})
        : await execFileP('ps', ['-eo', 'pid=,args='], {timeout: 15000, maxBuffer: 4 * 1024 * 1024})
      const rows = process.platform === 'win32' ? JSON.parse(result.stdout || '[]')
        : result.stdout.trim().split('\n').map(line => {const match = line.trim().match(/^(\d+)\s+(.*)$/); return {ProcessId: Number(match?.[1]), CommandLine: match?.[2]}})
      pids = (Array.isArray(rows) ? rows : [rows]).filter(row => row.ProcessId !== process.pid && matches(row.CommandLine)).map(row => row.ProcessId)
    } catch (error) {
      if (process.platform !== 'linux' || error.code !== 'ENOENT') throw error
      pids = await linuxProcessIds(matches)
      basis = 'procfs'
    }
    return {checked: true, basis, locks, pids, active: pids.length > 0 || locks.some(lock => lock.alive)}
  } catch {return {checked: false, locks, pids: [], active: true}}
}

/** Durable jobs around the original CLI. No model loop or component installer. */
export function createInstallationJobs({root, prepare, readOptional, atomic, run, plan, parseYaml, inspectProcesses = processesIn}) {
  const directory = join(root, 'ecosystem-state', 'jobs'), active = new Map(), controlling = new Set()
  const pending = new Set(), lifecycle = new AbortController()
  let closing = false, disposal
  const closed = () => Object.assign(new Error('Component preparation Host is closing or has closed. Use the current Host before preparing, recovering or retrying a component.'), {code: 'INSTALLATION_JOBS_CLOSED', status: 409})
  const assertOpen = () => {if (closing) throw closed()}
  function admit(operation) {
    assertOpen()
    const promise = Promise.resolve().then(() => {assertOpen(); return operation()})
    pending.add(promise)
    promise.then(() => pending.delete(promise), () => pending.delete(promise))
    return promise
  }
  // Abort waiting for read-only preparation/inspection, without leaving a late
  // continuation that can dispatch an installer after disposal has completed.
  function inspect(operation) {
    assertOpen()
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {lifecycle.signal.removeEventListener('abort', abort); settle(value)}
      const abort = () => finish(reject, lifecycle.signal.reason)
      lifecycle.signal.addEventListener('abort', abort, {once: true})
      try {
        Promise.resolve(operation()).then(value => {
          try {assertOpen(); finish(resolve, value)} catch (error) {finish(reject, error)}
        }, error => finish(reject, error))
      } catch (error) {finish(reject, error)}
    })
  }
  // A write already admitted to the filesystem must finish before shutdown;
  // cancellation may prevent the next write, but never abandons an in-flight
  // atomic receipt or reports it as if it had not happened.
  async function publish(operation) {assertOpen(); const value = await operation(); assertOpen(); return value}
  const pathOf = id => {assert(/^[a-f0-9]{64}$/.test(id), 'Invalid installation operation id'); return join(directory, id + '.json')}
  const receiptOf = id => join(root, 'ecosystem-state', id + '.json')
  async function setup(readOnly = false) {
    // Local history is readable without the optional installer runtime. Do
    // not initialize CLI state or hide existing receipts during UI polling.
    if (readOnly) {
      guardPath(directory,root)
      assert((await lstat(root)).isDirectory(),'Component history root is unavailable')
      return
    }
    try {await inspect(() => prepare({signal: lifecycle.signal})); await publish(() => mkdir(directory, {recursive: true}))}
    catch (error) {if (!readOnly || error.code !== 'INSTALLATION_JOBS_CLOSED') throw error}
  }
  function persist(job) {
    const snapshot = copy(job.record)
    const pending = job.writes.then(() => atomic(pathOf(snapshot.operationId), snapshot))
    // A failed progress write must not poison cancellation/final receipt writes.
    // Its caller still receives the original failure; later writes remain serial.
    job.writes = pending.catch(() => {})
    return pending
  }
  function visible(record) {
    const plan = record.result?.data?.plan
    if (record.status === 'requires-configuration' && record.result?.operationPerformed === false
      && plan?.type === 'skill' && plan.requiresAllowUnreviewed === true) {
      const adapter = installationSupport(plan, {entryId: record.entryId})
      record = {...record, status: adapter.status, result: {...record.result, status: adapter.status, adapter, next: adapter.reason}}
    }
    return {...record, elapsedMs: Math.max(0, Date.parse(record.completedAt ?? stamp()) - Date.parse(record.startedAt)),
      next: record.status === 'running'
        ? (record.nativeJobId
          ? `Preparation continues in the background (nativeJobId=${record.nativeJobId}). You may start disjoint component installs in parallel or continue independent work; DSH will deliver a completion notice automatically, or call job_output({job_id:"${record.nativeJobId}",wait:true}) when blocked. Do not use Shell sleep.`
          : 'Preparation continues in the background. You may start disjoint component installs in parallel or poll med_cli job status (with optional waitMs up to 60000). Do not use Shell sleep.')
        : record.status === 'completed' ? record.result?.next ?? 'Use result.skillBinding, result.mcpBinding or result.cliBinding in spec.skills, spec.mcps or spec.clis. Install the bundle, then try it in this conversation.'
          : record.status === 'binding-failed' ? 'The original preparation is not verified. Restore its original files or explicitly prepare a reviewed revision; recovery cannot accept changed source bytes. No automatic retry is allowed.'
          : record.result?.next ?? record.result?.adapter?.reason ?? 'Recover this operation to inspect native receipts/processes before an explicit retry.'}
  }
  function unavailable(record, error) {
    const {skillBinding, mcpBinding, cliBinding, cliSnapshot, ...rest} = record
    const {skillBinding: skill, mcpBinding: mcp, cliBinding: cli, cliSnapshot: cliFiles, ...result} = record.result ?? {}
    const message = safeLog(error.message)
    return visible({...rest, status: 'binding-failed', preparationStatus: record.status, phase: 'binding', error: message, retryAllowed: false,
      bindingVerification: {status: 'failed', basis: 'original-frozen-receipt'},
      result: {...result, status: 'binding-failed',
        next: 'The original preparation is no longer verified. Restore its original files or explicitly prepare a reviewed revision; recovery cannot accept changed source bytes.'}})
  }
  async function verified(record) {
    if (record.status !== 'completed') return visible(record)
    try {
      const receipt = await readOptional(receiptOf(record.operationId))
      assert(receipt?.status === 'completed', 'Completed job has no completed preparation receipt')
      assert(installationOperationId(receipt.argv, receipt.preparationRevision) === record.operationId && receipt.argv[2] === record.entryId, 'Preparation operation identity changed')
      const selection = {entryId: record.entryId, operationId: record.operationId}
      const type = record.entryId.split(':')[0]
      assert(['mcp','cli','skill'].includes(type),'Unknown prepared component type')
      const snapshotKey = type+'Snapshot', bindingKey = type+'Binding'
      assert(receipt[snapshotKey], 'Completed preparation has no accepted component snapshot')
      if (record.result?.data) assert.deepEqual(record.result.data, receipt.data, 'Job and preparation receipt data differ')
      if (record.result?.[snapshotKey]) assert.deepEqual(record.result[snapshotKey], receipt[snapshotKey], 'Job and preparation snapshot differ')
      if (record.result?.[bindingKey]) assert.deepEqual(record.result[bindingKey], selection, 'Job binding identity changed')
      if (type === 'mcp') await resolveMcpImports(root, [selection], parseYaml)
      else if (type === 'cli') {
        if (receipt.cliSnapshot?.publicTool) await resolveCliImports(root, [selection])
        else assert.deepEqual(await snapshotPreparedCli(root, record.entryId, receipt.data), receipt.cliSnapshot,
          'Installed CLI launch files changed after preparation')
      }
      else await resolveSkillImports(root, [selection])
      return visible({...record, result: {...receipt, ...record.result, ...(bindingKey ? {[bindingKey]: selection} : {})},
        bindingVerification: {status: 'verified', basis: 'original-frozen-receipt', latestCatalog: false}})
    } catch (error) {return unavailable(record, error)}
  }
  async function status(id, prepared = false) {
    if (!prepared) await setup(true)
    const live = active.get(id), record = live?.record ?? await readOptional(pathOf(id))
    // A terminal status is observable only after its final receipt is durable.
    if (live && record.status !== 'running') await live.promise
    if (record) {
      if (!live && record.status !== 'completed') {
        const completed = await readOptional(receiptOf(id))
        // The CLI can finish durably before the Host writes its final job
        // record. Project that receipt only after checking the same snapshot.
        if (completed?.status === 'completed') return verified({...record, status: 'completed',
          phase: 'receipt-verified', completedAt: completed.completedAt, recovery: 'receipt-verified'})
      }
      return verified(!live && record.status === 'running' ? {...record, status: 'outcome-unknown', phase: 'interrupted'} : record)
    }
    const old = await readOptional(receiptOf(id)); assert(old, 'Unknown installation operation')
    return verified({operationId: id, entryId: old.argv?.[2], status: old.status, phase: old.status,
      startedAt: old.startedAt, completedAt: old.completedAt, result: old, log: ''})
  }
  // Resolve just one catalog hit. Share the public binding, never the job,
  // owner, logs, credentials or approval. Import repeats the artifact checks.
  async function preparedBinding(entryId) {
    if (typeof entryId !== 'string' || !/^(skill|mcp|cli):/.test(entryId)) return
    await setup(true)
    const argv=['metaharness','install',entryId,'--json']
    const original=installationOperationId(argv)
    if (active.has(original)) return
    const receipt=await readOptional(receiptOf(original))
    if (!receipt) return
    const revision=pendingPreparationRevision(await readOptional(pathOf(original)),receipt)
    const operationId=installationOperationId(argv,revision)
    if (active.has(operationId)) return
    const selected=revision===undefined ? receipt : await readOptional(receiptOf(operationId))
    const plan=selected?.data?.plan
    if (selected?.status!=='completed' || plan?.verification!=='catalog-reviewed' ||
      plan.requiresAllowUnreviewed!==false || plan.type!==entryId.split(':')[0] ||
      plan.type==='cli' && !selected.cliSnapshot?.publicTool) return
    const job=await status(operationId,true)
    if (job.entryId===entryId && job.status==='completed' && job.bindingVerification?.status==='verified') {
      return {entryId,operationId}
    }
  }
  let displayRevision = 0
  async function list() {
    await setup(true)
    const state = join(root, 'ecosystem-state')
    const names = directory => readdir(directory).catch(error => {if (error.code !== 'ENOENT') throw error; return []})
    const ids = new Set((await names(directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => name.slice(0,-5)))
    for (const name of await names(state)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      const row = await readOptional(join(state, name))
      if (row?.argv?.[0] === 'metaharness' && row.argv[1] === 'install' && !row.argv.includes('--dry-run')) ids.add(name.slice(0,-5))
    }
    const records = []
    for (const id of ids) {
      const record = await readOptional(pathOf(id)) ?? await readOptional(receiptOf(id))
      records.push({id, startedAt: record?.startedAt})
    }
    const recent = records.sort((a,b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0,50), results = new Array(recent.length)
    let cursor = 0
    // UI polling must not hash every historical component concurrently.
    await Promise.all(Array.from({length: Math.min(2, recent.length)}, async () => {
      for (let index; (index = cursor++) < recent.length;) results[index] = await status(recent[index].id, true)
    }))
    return results
  }
  async function start(args, exec = {}, retryId, retryRevision) {
    await setup(); exec.signal?.throwIfAborted()
    const argv = [...args.args]; if (!argv.includes('--json')) argv.push('--json')
    let revision = retryRevision
    if (retryId === undefined) {
      const legacyId = installationOperationId(argv)
      if (active.has(legacyId)) return status(legacyId)
      const legacyJob = await inspect(() => readOptional(pathOf(legacyId)))
      const legacyReceipt = await inspect(() => readOptional(receiptOf(legacyId)))
      const pendingRevision = pendingPreparationRevision(legacyJob, legacyReceipt)
      if (pendingRevision !== undefined) {
        const revisedId = installationOperationId(argv, pendingRevision)
        if (active.has(revisedId)) return status(revisedId)
        const revised = await inspect(async () => (await readOptional(pathOf(revisedId))) ?? readOptional(receiptOf(revisedId)))
        if (revised) return status(revisedId)
        const preflight = await inspect(() => plan(argv[2], {signal: exec.signal ?? lifecycle.signal}))
        if (preflight?.status === 'planned' && acceptsPreparationRevision(preflight.plan, pendingRevision)) revision = pendingRevision
      }
    }
    const operationId = installationOperationId(argv, revision)
    if (active.has(operationId)) return status(operationId)
    const previousJob = await inspect(() => readOptional(pathOf(operationId))), previousReceipt = await inspect(() => readOptional(receiptOf(operationId)))
    if (active.has(operationId)) return status(operationId)
    if (retryId) assert(retryId === operationId && previousReceipt?.status === 'retry-approved', 'Retry has no reconciled receipt')
    else if (previousJob || previousReceipt) return status(operationId)
    const MAX_CONCURRENT_INSTALLS = 4
    const entryId = argv[2]
    const sameEntry = [...active.values()].find(item => item.record.entryId === entryId)
    if (sameEntry) return status(sameEntry.record.operationId)
    assert(active.size < MAX_CONCURRENT_INSTALLS, `Too many component installations running concurrently (max ${MAX_CONCURRENT_INSTALLS}); wait for one to finish before starting another`)
    const ownerSessionId = typeof exec.agent?.session?.id === 'string' && exec.agent.session.id.trim()
      ? exec.agent.session.id
      : (typeof exec.agent?.id === 'string' && exec.agent.id.trim() ? exec.agent.id : null)
    const nativeOwnerId = typeof exec.agent?.id === 'string' && exec.agent.id.trim()
      ? exec.agent.id
      : ownerSessionId
    const job = {controller: new AbortController(), child: null, writes: Promise.resolve(), nativeJobs: null, nativeOwnerId, record: {
      operationId, ...(revision === undefined ? {} : {preparationRevision: revision}), entryId, ownerSessionId: ownerSessionId ?? previousJob?.ownerSessionId ?? null,
      args: {args: argv}, status: 'running', phase: 'queued', startedAt: stamp(), log: '', result: null}}
    let ready
    job.ready = new Promise(resolve => {ready = resolve})
    displayRevision++
    active.set(operationId, job)

    const launchWork = handle => {
      if (handle?.id) job.record.nativeJobId = handle.id
      let resolvePersisted, rejectPersisted
      const initialPersisted = new Promise((res, rej) => { resolvePersisted = res; rejectPersisted = rej })
      const promise = (async () => {
        try {
          await persist(job); assertOpen(); exec.signal?.throwIfAborted(); job.controller.signal.throwIfAborted()
          resolvePersisted()
        } catch (error) {
          try {
            if (closing || job.controller.signal.aborted) {
              job.record.status = 'outcome-unknown'; job.record.phase = 'cancelled-before-dispatch'
              job.record.error = safeLog(error.message); job.record.completedAt = stamp()
              await persist(job)
            }
          } finally { active.delete(operationId); ready() }
          rejectPersisted(error)
          return
        }
        // The acknowledgement ends the caller's tool call. This job has its own
        // cancellation signal and is cancelled explicitly or on Host disposal.
        try {
          assertOpen(); job.controller.signal.throwIfAborted()
          const result = await run({args: argv}, {...exec, signal: job.controller.signal,
            onPhase: phase => {
              if (!closing && !job.controller.signal.aborted && job.record.phase !== phase) {
                job.record.phase = phase
                try { handle?.updateProgress?.(phase) } catch {}
                void persist(job).catch(() => {})
              }
            },
            onChild: child => {job.child = child; job.record.pid = child.pid ?? null},
            onOutput: text => {
              job.record.log = safeLog(job.record.log + text)
              try { if (text) handle?.append?.(text, {channel: 'log'}) } catch {}
            }}, revision)
          job.record.result = result; job.record.status = result.status
        } catch (error) {
          const beforeDispatch = job.record.phase === 'preflight'
          job.record.status = beforeDispatch ? 'failed' : 'outcome-unknown'
          job.record.error = safeLog(error.message)
          if (beforeDispatch) job.record.result = {status:'failed', stage:'preflight', operationPerformed:false,
            executable:false, runtimeVerified:false, next:'Preparation stopped before install. Review the preflight diagnostic and retry when the prerequisite is available.'}
        } finally {
          job.record.phase = job.controller.signal.aborted ? 'cancelled-checking' : 'finished'
          job.record.completedAt = stamp()
          try {await persist(job)} finally {active.delete(operationId)}
        }
      })().catch(error => {job.record.status = 'outcome-unknown'; job.record.phase = 'receipt-write-failed'; job.record.error = safeLog(error.message)})
      return { initialPersisted, promise }
    }

    let initialPersisted
    if (typeof exec?.nativeJobs?.start === 'function') {
      try {
        const nativeJobId = exec.nativeJobs.start({
          kind: 'med-install',
          label: `${entryId} (operationId=${operationId})`,
          ...(nativeOwnerId ? { owner: nativeOwnerId } : {}),
          ...(exec.callId ? { toolCall: { callId: exec.callId, ...(exec.rootCallId ? { rootCallId: exec.rootCallId } : {}) } } : {}),
          run: handle => {
            const started = launchWork(handle)
            job.promise = started.promise
            initialPersisted = started.initialPersisted
            return {
              done: started.promise.then(() => {
                const finalRecord = visible(copy(job.record))
                const terminalStatus = finalRecord.status === 'completed'
                  ? 'completed'
                  : (job.controller.signal.aborted || finalRecord.phase?.startsWith('cancelled'))
                    ? 'killed'
                    : 'failed'
                return {
                  status: terminalStatus,
                  detail: `${terminalStatus === 'killed' ? 'cancelled' : finalRecord.status} (operationId=${operationId})`,
                  result: JSON.stringify(finalRecord, null, 2),
                }
              }, error => ({
                status: 'failed',
                detail: `${safeLog(error?.message ?? String(error))} (operationId=${operationId})`,
                result: JSON.stringify(visible(copy(job.record)), null, 2),
              })),
              cancel: reason => { void cancel(operationId, { fromNative: true, reason }).catch(() => {}) },
            }
          },
        })
        if (nativeJobId) job.record.nativeJobId = nativeJobId
        job.nativeJobs = exec.nativeJobs
      } catch (error) {
        active.delete(operationId)
        ready()
        throw error
      }
      await initialPersisted
    } else {
      const started = launchWork(null)
      job.promise = started.promise
      await started.initialPersisted
    }
    const acknowledgement = visible(copy(job.record))
    ready()
    return acknowledgement
  }
  async function recover(id) {
    assertOpen()
    if (active.has(id)) return status(id)
    await setup(); const record = await inspect(() => status(id, true)), entryId = record.entryId
    assert(/^(skill|mcp|cli):[^\s]+$/.test(entryId), 'Recovery requires a supported installation Entry')
    const previous = await inspect(() => readOptional(receiptOf(id)))
    // Recovery checks an accepted snapshot; it never accepts new bytes or
    // silently upgrades a fixed revision after the catalog changes.
    if (previous?.status === 'completed' || record.status === 'completed' || record.preparationStatus === 'completed' ||
      previous?.mcpSnapshot || previous?.skillSnapshot || previous?.cliSnapshot ||
      record.result?.mcpSnapshot || record.result?.skillSnapshot || record.result?.cliSnapshot) {
      return {...record, recovery: record.status === 'completed' ? 'receipt-verified' : 'accepted-snapshot-changed', retryAllowed: false}
    }
    const home = componentHome(root, entryId)
    const processes = await inspect(() => inspectProcesses(home, readOptional))
    if (processes.active) return {...record, processes, recovery: 'still-running-or-unverified', retryAllowed: false}
    const expected = await inspect(() => plan(entryId, {signal: lifecycle.signal}))
    assert(expected.status === 'planned' && expected.plan, 'Recovery preflight has no native plan')
    // Native PyPI preparation replaces its discovery entrypoint with the
    // reviewed concrete console launcher before issuing the final identity.
    const materializedPlan = materializePlan(expected.plan)
    const expectedId = nativeId(materializedPlan)
    const native = await inspect(() => readOptional(join(home, 'dsh-med', 'receipts', expectedId + '.json')))
    const identity = planIdentity(expected.plan)
    const priorResult = record.result
    // Old npm MCP plans did not record the selected Entry's tool name. An
    // adapter rejection happened before any installation dispatch or receipt.
    const rejectedBeforeDispatch = !previous && !native &&
      record.status === 'requires-native-adapter' && priorResult?.status === record.status &&
      priorResult.operationPerformed === false && priorResult.executable === false && priorResult.runtimeVerified === false &&
      priorResult.adapter?.supported === false && priorResult.adapter.scope === 'plan-only' && priorResult.data?.status === 'planned' &&
      expected.plan.type === 'mcp' && expected.plan.details?.providerKind === 'npm' &&
      typeof identity.selectedTool === 'string' && identity.selectedTool === expected.plan.details.catalogMcpTool &&
      entryId.split('/').at(-1) === identity.selectedTool
    const current = expected.plan.details
    const versionManifest = current?.sourceManifest
    const versionManifestSha = current?.sourceEvidence?.[versionManifest]
    const archiveVersionVerified = native?.schemaVersion === 2 && expected.plan.type === 'mcp' && current?.providerKind === 'github-pypi'
      && expected.plan.verification === 'catalog-reviewed' && expected.plan.requiresAllowUnreviewed === false
      && /^[a-f0-9]{64}$/.test(versionManifestSha ?? '') && /^\d+\.\d+\.\d+$/.test(current.version ?? '')
      && native.plan?.details?.version === current.version
    for (const known of [previous?.plan, previous?.data?.plan, priorResult?.data?.plan].filter(Boolean)) {
      // A failed binding can retain an old preflight whose pinned archive version was established only after installation.
      const prior = known.details
      const oldArchiveVersion = archiveVersionVerified && prior?.providerKind === 'github-pypi' && prior.version === '0.0.0-src'
        && known.resolvedSource === expected.plan.resolvedSource
        && prior.sourceManifest === versionManifest && prior.sourceEvidence?.[versionManifest] === versionManifestSha
      const recordedIdentity = planIdentity(oldArchiveVersion ? {...known, details:{...prior, version:current.version}} : known)
      if (rejectedBeforeDispatch && recordedIdentity.selectedTool === null) recordedIdentity.selectedTool = identity.selectedTool
      assert.deepEqual(recordedIdentity, identity, 'Recovery plan changed from the recorded preparation plan')
    }
    if (!native) return {...record, status: record.status === 'completed' ? 'binding-failed' : record.status,
      processes, recovery: 'incomplete', retryAllowed: record.status !== 'completed'}
    assert(native.schemaVersion === 2 && native.installationId === expectedId && nativeId(native.plan) === expectedId, 'Native recovery receipt identity mismatch')
    assert(native.plan.resolvedSource === expected.plan.resolvedSource &&
      native.plan.destination === expected.plan.destination &&
      native.installedPath === (entryId.startsWith('cli:') ? native.plan.details.targetPath : expected.plan.destination),
      'Native recovery source/destination mismatch')
    assert.deepEqual(planIdentity(native.plan), planIdentity(expected.plan), 'Native recovery plan changed')
    const recorded = [previous?.data, record.result?.data].filter(data => data?.status === 'installed')
    for (const data of recorded) {
      assert(data.installationId === native.installationId && data.installedPath === native.installedPath && data.plan,
        'Recorded native installation identity changed')
      assert.deepEqual(planIdentity(data.plan), planIdentity(native.plan), 'Recorded native installation plan changed')
    }
    if (recorded.length > 1) assert.deepEqual(recorded[0], recorded[1], 'Recorded native installation results differ')
    // Native CLI output can carry verificationEvidence and other non-binding
    // fields absent from its on-disk receipt. Keep that checked original output.
    const data = recorded.length ? copy(recorded[0])
      : {status: 'installed', installationId: native.installationId, installedPath: native.installedPath, plan: native.plan,
        ...(native.stages ? {stages: native.stages} : {})}
    const snapshot = entryId.startsWith('mcp:') ? {mcpSnapshot: await inspect(() => snapshotMcp(root, entryId, data, parseYaml))}
      : entryId.startsWith('cli:') ? {cliSnapshot:await inspect(()=>snapshotPreparedCli(root,entryId,data))}
      : await inspect(() => snapshotSkill(root, entryId, data)).then(({contents, ...skillSnapshot}) => ({skillSnapshot}))
    const result = {status: 'completed', exitCode: 0, operationId: id, data, ...snapshot,
      ...(snapshot.mcpSnapshot ? {mcpBinding: {entryId, operationId: id}} : snapshot.cliSnapshot?.publicTool ? {cliBinding:{entryId,operationId:id}} : snapshot.skillSnapshot ? {skillBinding: {entryId, operationId: id}} : {}), runtimeVerified: false}
    await publish(() => atomic(receiptOf(id), {...previous, ...result, argv: record.args?.args ?? previous.argv, recoveredAt: stamp()}))
    const recovered = {...record, status: 'completed', phase: 'recovered', completedAt: stamp(), result}
    await publish(() => atomic(pathOf(id), recovered))
    return {...visible(recovered), processes, recovery: 'receipt-verified', retryAllowed: false}
  }
  async function cancel(id, { fromNative = false, reason } = {}) {
    const job = active.get(id)
    if (!job) return {...await (closing ? status(id) : admit(() => recover(id))), cancellationRequested: false}
    if (!fromNative && !closing && job.record.nativeJobId && typeof job.nativeJobs?.kill === 'function') {
      try {
        job.nativeJobs.kill(job.record.nativeJobId, job.nativeOwnerId ?? undefined, reason ?? 'Component preparation cancelled by user')
      } catch {
        // Native job may already be terminal; fall through to ensure durable cancellation completes.
      }
    }
    if (job.cancellation) return job.cancellation
    return job.cancellation = Promise.resolve().then(async () => {
    let persistenceError
    job.record.phase = 'cancelling'
    const cancellationWrite = persist(job)
    job.controller.abort(new Error(reason ?? 'Component preparation cancelled by user'))
    try {await cancellationWrite} catch (error) {persistenceError = error}
    // Only the live child object owned by this job can be terminated. Stored
    // pids are diagnostic and never used as kill targets after a restart.
    if (process.platform === 'win32' && job.child?.pid && job.child.exitCode === null) {
      await execFileP('taskkill.exe', ['/PID', String(job.child.pid), '/T', '/F'], {windowsHide: true, timeout: 15000}).catch(() => {})
    }
    await job.ready
    await job.promise
    if (persistenceError) throw Object.assign(new Error('Cancellation was requested, but its record could not be persisted: ' + safeLog(persistenceError.message)),
      {code:'CANCELLATION_PERSISTENCE_FAILED',operationId:id,cancellationRequested:true,outcomeUnknown:true,stage:'cancellation-persistence'})
    return {...await status(id), cancellationRequested: true}
    })
  }
  async function retry(id, exec) {
    const checked = await recover(id)
    if (checked.status === 'completed') return checked
    assert(checked.retryAllowed, 'Native processes or an unverified state prevent retry')
    const previous = await inspect(() => readOptional(receiptOf(id))), job = await inspect(() => readOptional(pathOf(id)))
    const args = job?.args ?? {args: previous.argv}
    const revision = job?.preparationRevision ?? previous?.preparationRevision
    assert(installationOperationId(args.args, revision) === id, 'Retry arguments changed')
    const archive = join(directory, 'attempts'); await publish(() => mkdir(archive, {recursive: true}))
    await publish(() => atomic(join(archive, id + '-' + Date.now() + '.json'), {job, previous}))
    // Retain the interrupted attempt. perform() may now invoke the native
    // installer, which reclaims its own dead locks and verifies its providers.
    await publish(() => atomic(receiptOf(id), {...previous, status: 'retry-approved', retriedAt: stamp()}))
    return start(args, exec, id, revision)
  }
  async function control(input, exec = {}) {
    if (['retry','recover','cancel'].includes(input?.action)) displayRevision++
    assert(input && Object.keys(input).every(key => ['action','id','waitMs'].includes(key)), 'Invalid installation job controls')
    if (input.waitMs !== undefined) assert(input.action === 'status' && Number.isSafeInteger(input.waitMs) && input.waitMs >= 0 && input.waitMs <= 60000, 'waitMs must be an integer 0..60000 on status')
    if (input.action === 'list') return {jobs: await list()}
    if (input.action !== 'status' && input.action !== 'cancel') assertOpen()
    pathOf(input.id)
    let record = await status(input.id)
    const callerIds = [exec.agent?.session?.id, exec.agent?.id].filter(v => typeof v === 'string' && v.trim())
    assert(!callerIds.length || !record.ownerSessionId || callerIds.includes(record.ownerSessionId), 'Resume the owning conversation to control this installation')
    if (input.action === 'status') {
      const waitBudget = input.waitMs ?? 15000
      const liveJob = exec.agent && !closing && record.status === 'running' ? active.get(input.id) : null
      if (liveJob?.promise && waitBudget > 0 && !exec.signal?.aborted) {
        await new Promise(resolve => {
          const timer = setTimeout(done, waitBudget)
          timer.unref?.()
          function done() {
            clearTimeout(timer)
            exec.signal?.removeEventListener?.('abort', done)
            lifecycle.signal.removeEventListener('abort', done)
            resolve()
          }
          exec.signal?.addEventListener?.('abort', done, {once: true})
          lifecycle.signal.addEventListener('abort', done, {once: true})
          liveJob.promise.then(done, done)
        })
        if (!closing && !exec.signal?.aborted) record = await status(input.id)
      }
      return record
    }
    assert(!controlling.has(input.id), 'This installation is already being checked or controlled')
    controlling.add(input.id)
    try {
      if (input.action === 'recover') return await admit(() => recover(input.id))
      if (input.action === 'cancel') return await cancel(input.id)
      if (input.action === 'retry') return await admit(() => retry(input.id, exec))
      throw new Error('Unsupported installation job action')
    } finally {controlling.delete(input.id)}
  }
  function dispose() {
    if (disposal) return disposal
    closing = true; lifecycle.abort(closed())
    const cancellations = []
    for (const [id, job] of active) {
      if (job.promise || job.cancellation) cancellations.push(cancel(id))
      else job.controller.abort(closed())
    }
    disposal = Promise.allSettled([...pending, ...cancellations]).then(results => {
      const errors = results.filter(result => result.status === 'rejected' && result.reason?.code !== 'INSTALLATION_JOBS_CLOSED').map(result => result.reason)
      if (errors.length) throw new AggregateError(errors, 'Component cancellation finished with persistence or recovery errors')
    })
    return disposal
  }
  return {preparedBinding, displayRevision:()=>active.size ? null : displayRevision, signal: lifecycle.signal, start: async (args, exec) => admit(() => start(args, exec)), control, list, dispose}
}
