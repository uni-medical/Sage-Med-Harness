export const paperSearchIeeeRevision = 'paper-search-ieee-open-access-v1'
export const paperSearchAcmStdioRevision = 'paper-search-acm-stdio-v1'
export const paperSearchSourceRevision = 'cab1b5cc276a0cd004a0044003926a6440088049'
const ieeeTools = new Set(['search_ieee','download_ieee','read_ieee_paper'])
const serverFile = 'paper_search_mcp/server.py'
const originalServer = '4932ba358e6fe74c26b83af19d646422919f2ffc33aa334781295a33145546f7'
const runtimes = {
  [paperSearchIeeeRevision]: {
    receipt: 'dsh-med-paper-search-ieee.json',
    files: [
      [serverFile, '45c0112482fd0ad3823c665043c6b16597d12830a390f85d07ae57463c6e45e2'],
      ['paper_search_mcp/academic_platforms/sagemed_ieee_open_access.py', '899517f24d25ab37171043c3366f799545cc49ce8e01dd707e01320b21714462'],
    ],
  },
  [paperSearchAcmStdioRevision]: {
    receipt: 'dsh-med-paper-search-acm.json',
    files: [[serverFile, '2cdd5d5149788586d40976ff4d02ceb27905a26d956d3bc50925625dd62f78ee']],
  },
}

function isLegacyPaperSearchWheel(plan) {
  const d = plan?.details
  const wheel = 'pypi:paper-search-mcp@0.1.4?entrypoint=paper-search-mcp'
  return plan?.type === 'mcp' && plan.requestedSource === wheel && plan.resolvedSource === wheel
    && plan.installability === 'unsupported' && d?.providerKind === 'pypi' && d.packageName === 'paper-search-mcp' && d.version === '0.1.4'
    && d.entrypoint === 'paper-search-mcp'
    && d.integrity === 'sha256:3942b91391093d6b818ac3e15878adc80cb72a7c61c33152c1e57e5eefee6676'
}

export function isLegacyPaperSearchIeee(plan) {
  return isLegacyPaperSearchWheel(plan) && ieeeTools.has(plan.details.expectedTool)
}

export function isLegacyPaperSearchAcm(plan) {
  return isLegacyPaperSearchWheel(plan) && plan.details.expectedTool === 'search_acm'
}

function isPinnedPaperSearchSource(plan) {
  const d = plan?.details
  return plan?.type === 'mcp' && plan.revision === paperSearchSourceRevision
    && plan.resolvedSource === `github:openags/paper-search-mcp#${paperSearchSourceRevision}`
    && d?.providerKind === 'github-pypi' && d.transport === 'stdio'
    && d.repository === 'https://github.com/openags/paper-search-mcp' && d.packageName === 'paper-search-mcp'
    && d.version === '0.1.4' && d.entrypoint === 'paper-search-mcp' && d.sourceManifest === 'pyproject.toml'
    && d.sourceEvidence?.['pyproject.toml'] === '667114720469984a0a3c6b92ac9e5289432b41b9f860b7b09e0aa7a7239e056e'
}

export function isPaperSearchAcmPlan(plan) {
  return isPinnedPaperSearchSource(plan) && plan.details.serverName === 'paper-search-mcp' && plan.details.expectedTool === 'search_acm'
}

function hasReviewedOverlay(plan, policy) {
  return plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.details.sourceBuildPolicy === policy && plan.details.sourceEvidence[serverFile] === originalServer
}

export function isReviewedPaperSearchIeee(plan) {
  return isPinnedPaperSearchSource(plan) && hasReviewedOverlay(plan,paperSearchIeeeRevision)
    && plan.details.serverName === 'paper-search-ieee' && ieeeTools.has(plan.details.expectedTool)
}

export function isReviewedPaperSearchAcm(plan) {
  return isPaperSearchAcmPlan(plan) && hasReviewedOverlay(plan,paperSearchAcmStdioRevision)
}

export function reviewedPaperSearchRuntime(plan) {
  const policy = plan.details.sourceBuildPolicy
  if (!Object.hasOwn(runtimes,policy)) return undefined
  const matches = policy === paperSearchIeeeRevision ? isReviewedPaperSearchIeee(plan) : isReviewedPaperSearchAcm(plan)
  if (!matches) throw new Error('Expected the reviewed Paper Search source and launch identity')
  return {policy,...runtimes[policy]}
}
