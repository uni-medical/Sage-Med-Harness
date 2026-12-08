export const biomcpSqlitePathEnv = 'DB_SQLITE_PATH'
export const biomcpSqliteRevision = 'biomcp-reviewed-sqlite'
export const biomcpAnalysisRevision = 'biomcp-selected-analysis-mode'
export const biomcpLegacyAnalysisEnvRefs = ['ANALYSIS_BIOWASM', 'ANALYSIS_BIOWASM_DATA_DIR', 'ANALYSIS_BIOWASM_MIRROR_URL',
  'ANALYSIS_R', 'ANALYSIS_R_MIRROR_URL', 'BIOMCP_CACHE_DIR', 'DB_SQLITE_PATH', 'DB_TYPE', 'DEFAULT_TOP_N']
export const biomcpRMirror = {
  environment:'ANALYSIS_R_MIRROR_URL', filename:'dsh-med-biomcp-r-mirror.tar.gz',
  sha256:'37356d9bb7a9894c5a9411fd65260d6ef5b2bc264fa4c72cc987d4bb3c5634b9', bytes:61305993,
}

const coreLock = 'sha256:2c06bc9ae655636751d4d403d0a70135fa19214202016f2a2b9eaed7e1a8a8fe'
const analysisLock = 'sha256:10715f7b9e29bfbf8256b7d7099c32c32e6c012f2fab3d4e7d946fe4873bf2de'
const modes = [
  {
    serverName:'biomcp-biowasm', lock:coreLock, policy:'biomcp-bed-jaccard-label-v1',
    tools:['analysis_bam_summary','analysis_bam_view_region','analysis_bcf_summary','analysis_bcf_view_region',
      'analysis_bed_op','analysis_biowasm_cli','analysis_biowasm_convert','analysis_biowasm_session_info'],
    environment:{ANALYSIS_BIOWASM:'1',ANALYSIS_R:'0',DB_TYPE:''},
    adaptedFiles:{
      'dist/bundle.js':'e340d4de007b3436e36a416227213a601a823e8dbee90b1f2e516c823cef559b',
      'dist/cli.js':'271f1653824ac0ecd1128ddc81f4de544f6d7f3924053242326eb15c5dbf6272',
      'dist/remote.js':'23ce4001e939f1cb28baac751aa3195832729caa37805437e11a99ca1a45523e',
      'dist/biowasm.js':'237811b1629ee69ac6888fd8728ba8bdad949d36e1992027f6829a8539ee455d',
    },
  },
  {
    serverName:'biomcp-r', lock:analysisLock,
    tools:['analysis_r_deseq2','analysis_r_edger','analysis_r_limma','analysis_r_session_info'],
    environment:{ANALYSIS_BIOWASM:'0',ANALYSIS_R:'1',DB_TYPE:''},
    mirror:biomcpRMirror,
  },
]

function isReviewedBioMcpPlan(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.requestedSource === 'github:yeyuan98/biomcp-ts?mcp=mcp-analysis-1-5-0'
    && plan.resolvedSource === 'npm:biomcp@1.5.0?bin=biomcp'
    && d?.providerKind === 'npm' && d.transport === 'stdio' && d.packageName === 'biomcp' && d.version === '1.5.0'
    && d.bin === 'biomcp' && d.binEntrypoint === 'dist/cli.js'
    && d.integrity === 'sha512-4WeV7VzRg7qMszPEwF4QNKkY7KdBT7+5ee6WGq5QBbI5XDDe1mjWcrpfcYzU9gTsAICzQU5YgUcw5/2mvc8H2w=='
    && Array.isArray(d.args) && d.args.length === 0
}

export function isReviewedBiomcpSqlitePlan(plan) {
  return isReviewedBioMcpPlan(plan) && plan.details.expectedTool === 'db_query' && plan.details.serverName === 'biomcp-sqlite'
    && plan.details.lockFileSha256 === coreLock
    && JSON.stringify(plan.details.envRefs) === '["DB_SQLITE_PATH"]'
    && JSON.stringify(plan.details.requiredEnvRefs) === '["DB_SQLITE_PATH"]'
}

export function isLegacyBiomcpDatabasePlan(plan) {
  return isReviewedBioMcpPlan(plan) && plan.details.expectedTool === 'db_query' && plan.details.serverName === 'biomcp-analysis-1-5-0'
    && plan.details.lockFileSha256 === analysisLock
    && plan.details.requiredEnvRefs === undefined && Array.isArray(plan.details.envRefs)
    && plan.details.envRefs.includes(biomcpSqlitePathEnv)
    && plan.details.envRefs.includes('DB_TYPE') && plan.details.envRefs.includes('ANALYSIS_R')
}

export function reviewedBiomcpAnalysisMode(plan) {
  if(!isReviewedBioMcpPlan(plan))return undefined
  const d=plan.details
  const mode=modes.find(item=>item.tools.includes(d.expectedTool))
  if(mode && d.serverName===mode.serverName && d.lockFileSha256===mode.lock && d.npmRuntimePolicy===mode.policy
    && Array.isArray(d.requiredEnvRefs) && d.requiredEnvRefs.length===0
    && !(d.envRefs??[]).some(name=>Object.hasOwn(mode.environment,name)))return mode
}

export function isLegacyBiomcpAnalysisPlan(plan) {
  return isReviewedBioMcpPlan(plan) && modes.some(mode=>mode.tools.includes(plan.details.expectedTool))
    && plan.details.serverName==='biomcp-analysis-1-5-0' && plan.details.lockFileSha256===analysisLock
    && plan.details.requiredEnvRefs===undefined && Array.isArray(plan.details.envRefs)
    && biomcpLegacyAnalysisEnvRefs.every(name=>plan.details.envRefs.includes(name))
}
