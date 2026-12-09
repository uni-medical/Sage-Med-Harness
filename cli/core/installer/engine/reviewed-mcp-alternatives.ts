// LOCKED: false
import { AACT_LOCAL, isAactLocalDistribution, isAactLocalEntry } from '../adapters/aact-local-runtime.js'
import { medicalGwasToolDescription } from '../adapters/medical-gwas-api.js'
import { medicalPathwayCommonsGraphTool } from '../adapters/medical-pathway-commons.js'
import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import type { CatalogUnitEntry } from '../../catalog/entry-index.js'
import { isOpenGenesMcpDistribution, OPEN_GENES_MCP, openGenesTools } from '../runtime/opengenes-mcp-source.js'
import { isOpenMedMcpDistribution, OPENMED_MCP, openMedMcpTools } from '../runtime/openmed-mcp-source.js'
import { isOmicverseMcpArtifact, isOmicverseRegistryDistribution, isOmicverseRegistryEntry, OMICVERSE_REGISTRY } from '../runtime/omicverse-mcp-source.js'
import { BIOTHINGS_METADATA, GGET_DRUG_METADATA, reviewedLongevityMetadataDistribution } from '../runtime/longevity-mcp-queries.js'
import { MEDICAL_MCPS_NATIVE_SOURCE } from '../runtime/python-mcp-native-object.js'
import { FIRECRAWL_MCP, SIMPLE_PUBMED_MCP, TOGO_MCP_SOURCE, firecrawlToolNeedsEndpoint, reviewedTogoKeggMcpTool } from './mcp-source-entrypoints.js'
import type { InstallPlan } from './types.js'

interface ReviewedMcpAlternative {
  distributionRevision?: string
  arguments?: readonly string[]
  distribution: (entry: CatalogEntry) => boolean
  tool: (entry: CatalogUnitEntry) => boolean
}

type ReviewedSource = { repository: string; revision: string; packageName: string; version: string }

function matchesSource(plan: InstallPlan, source: ReviewedSource, command: string): boolean {
  const repository = source.repository.replace(/^https:\/\/github\.com\//, '').toLowerCase()
  const { packageName, entrypoint, version, providerKind, subpath } = plan.details
  return providerKind === 'github-pypi' && subpath === undefined && packageName === source.packageName
    && plan.revision === source.revision && version === source.version && entrypoint === command
    && plan.resolvedSource.toLowerCase() === `github:${repository}?bin=${command}#${source.revision}`
}

function matchesWheelConsole(plan: InstallPlan, cli: CatalogEntry, source: ReviewedSource & { integrity: string }, command: string): boolean {
  const specifier = `pypi:${source.packageName}@${source.version}?kind=cli&entrypoint=${command}`
  const d = plan.details
  return cli.install.specifier === specifier && cli.install.integrities?.['linux-x64'] === source.integrity
    && plan.resolvedSource === specifier && d.providerKind === 'pypi-cli' && d.packageName === source.packageName
    && d.version === source.version && d.entrypoint === command && d.integrity === source.integrity
}

function longevityMetadataAlternative(plan: InstallPlan, cli: CatalogEntry): ReviewedMcpAlternative | undefined {
  if (plan.details.cliProtocol !== 'http-mcp') return undefined
  const biothings = BIOTHINGS_METADATA
  const gget = GGET_DRUG_METADATA
  const biothingsSse = cli.id === 'github:longevity-genie/biothings-mcp?cli=sse' && matchesWheelConsole(plan, cli, biothings, 'sse')
  const ggetHttp = cli.id === 'github:longevity-genie/gget-mcp?cli=server' && matchesWheelConsole(plan, cli, gget, 'server')
  const ggetSse = cli.id === 'github:longevity-genie/gget-mcp?cli=cli-a553cce69f28'
    && cli.install.specifier === `github:longevity-genie/gget-mcp?bin=sse#${gget.revision}` && matchesSource(plan, gget, 'sse')
    && plan.details.sourceEvidence?.['pyproject.toml'] === '5917872bf7a5d1f0be87adf11212b486882785ef80750b1bf97baf850cb161ee'
  const query = biothingsSse ? biothings : ggetHttp || ggetSse ? gget : undefined
  if (query === undefined || cli.source.repository !== query.repository || cli.source.revision !== query.revision) return undefined
  return {
    distribution: entry => reviewedLongevityMetadataDistribution(entry) === query,
    tool: entry => entry.sourceName === query.tool && entry.install?.source === query.target,
  }
}

/** Reviewed pairs whose package or transport differs from the selected console launcher. */
export function reviewedCliMcpAlternative(plan: InstallPlan, cli: CatalogEntry, platform: string): ReviewedMcpAlternative | undefined {
  const metadata = longevityMetadataAlternative(plan, cli)
  if (metadata !== undefined) return metadata
  const protocol = plan.details.cliProtocol
  const openGenes = OPEN_GENES_MCP
  const { entrypoint, version, packageName, providerKind, integrity } = plan.details
  const openGenesWheel = providerKind === 'pypi-cli' && packageName === openGenes.packageName
    && version === openGenes.version && integrity === openGenes.wheelIntegrity
    && plan.resolvedSource === `pypi:${packageName}@${version}?kind=cli&entrypoint=${entrypoint}`
  if ((protocol === 'http-mcp' && (matchesSource(plan, openGenes, 'opengenes-mcp-run')
      || openGenesWheel && ['opengenes-mcp-run', 'opengenes-mcp-sse'].includes(entrypoint ?? '')))
    || (protocol === 'stdio-mcp' && openGenesWheel && [openGenes.packageName, 'opengenes-mcp-stdio'].includes(entrypoint ?? ''))) {
    return { distribution: isOpenGenesMcpDistribution, tool: entry => openGenesTools.has(entry.sourceName ?? '') }
  }
  if (protocol === 'stdio-mcp' && matchesSource(plan, { ...OPENMED_MCP, version: '0.0.0-src' }, OPENMED_MCP.entrypoint)
    && plan.details.sourceEvidence?.['pyproject.toml'] === OPENMED_MCP.files['pyproject.toml']) {
    return { arguments: OPENMED_MCP.arguments, distribution: isOpenMedMcpDistribution, tool: entry => openMedMcpTools.has(entry.sourceName ?? '') }
  }
  const omicverse = OMICVERSE_REGISTRY
  if (protocol === 'stdio-mcp' && providerKind === 'pypi-cli' && isOmicverseMcpArtifact(plan.details)
    && cli.id === omicverse.cliTarget && cli.source.repository === omicverse.repository && cli.source.revision === omicverse.cliRevision
    && cli.install.specifier === omicverse.cliSpecifier && plan.resolvedSource === omicverse.cliSpecifier) {
    return { distributionRevision: omicverse.revision, distribution: isOmicverseRegistryDistribution, tool: isOmicverseRegistryEntry }
  }
  const libGenRelease = '3b6991de83c833949197a16fe23c6c88ae0dcd8d'
  const libGenSpecifier = 'npm:@jmrp.io/libgen-mcp@1.7.3?bin=libgen-mcp'
  const libGenIntegrity = 'sha512-kMMwYjCavp27xFt3h1DC9hzRYTq74OhxHItkA1SASzA+/G+x8uyt4IxwmwZv2yM0xQmNJfI0Cb+vmYYKl93NxA=='
  if (protocol === 'stdio-mcp' && cli.id === 'github:jmrplens/libgen-mcp?cli=cli-55593dba3ad0'
    && cli.source.repository === 'https://github.com/jmrplens/libgen-mcp'
    && cli.source.revision === '66b4443ce4b675149012cf1ad0283dfefa4714b3'
    && cli.install.specifier === libGenSpecifier && cli.install.integrity === libGenIntegrity
    && providerKind === 'npm' && version === '1.7.3' && packageName === '@jmrp.io/libgen-mcp'
    && plan.details.bin === 'libgen-mcp' && plan.resolvedSource === libGenSpecifier && integrity === libGenIntegrity
    && /^(linux|darwin|win32)-(x64|arm64)$/.test(platform)) {
    return {
      distributionRevision: libGenRelease,
      distribution: entry => entry.id === 'github:jmrplens/libgen-mcp?mcp=mcp-bibliography'
        && entry.install.specifier === libGenSpecifier && entry.install.integrity === libGenIntegrity
        && entry.install.lockSha256 === 'sha256:38f5e0d8c288d3d31e32582adaf2ef78c8afaeb713c482d4b6b8f30322b87360',
      tool: entry => entry.source.revision === libGenRelease && (entry.sourceName === 'search' || entry.sourceName === 'get_details'),
    }
  }
  const firecrawl = FIRECRAWL_MCP
  const legacyFirecrawl = 'npm:firecrawl-mcp@3.25.2?bin=firecrawl-mcp'
  const legacyIntegrity = 'sha512-Z0PWA9UD757p8w1ahAh6Fyqm28uDc8ng7OkTE3NE0x1F85vAeU4/MMmx1l+xtmDm8OSpybriMjNJZavca4ijfA=='
  if (protocol === 'stdio-mcp' && cli.id === 'github:firecrawl/firecrawl-mcp-server?cli=cli-c2aa6fce9f88'
    && cli.source.repository === 'https://github.com/firecrawl/firecrawl-mcp-server'
    && cli.source.revision === '1d0ca84e698fa6d5de98ebd452050b75906d6fb6'
    && cli.install.specifier === legacyFirecrawl && cli.install.integrity === legacyIntegrity
    && plan.resolvedSource === legacyFirecrawl && plan.details.providerKind === 'npm'
    && plan.details.packageName === firecrawl.packageName && plan.details.bin === firecrawl.packageName
    && plan.details.version === '3.25.2' && plan.details.integrity === legacyIntegrity) {
    return {
      distributionRevision: '9ff895a3cae56fe700c1f0de909be9605145a639',
      distribution: entry => entry.id === 'github:firecrawl/firecrawl-mcp-server?mcp=mcp-search'
        && entry.install.specifier === `npm:${firecrawl.packageName}@${firecrawl.version}?bin=${firecrawl.packageName}`
        && entry.install.integrity === firecrawl.integrity && entry.install.lockSha256 === firecrawl.lockFileSha256,
      tool: entry => entry.sourceName === 'firecrawl_search' || firecrawlToolNeedsEndpoint(entry.sourceName ?? ''),
    }
  }
  const pubmed = SIMPLE_PUBMED_MCP
  if (protocol === 'stdio-mcp' && matchesSource(plan, pubmed, pubmed.packageName)) {
    return {
      distribution: entry => entry.id === 'github:andybrandt/mcp-simple-pubmed?mcp=mcp-b57109c848dd'
        && entry.install.specifier === `pypi:${pubmed.packageName}@${pubmed.version}?entrypoint=${pubmed.packageName}`
        && (entry.install.integrity ?? entry.install.integrities?.[platform]) === pubmed.wheelSha256,
      tool: entry => entry.sourceName === 'search_pubmed' || entry.sourceName === 'get_paper_fulltext',
    }
  }
  if (protocol === 'stdio-mcp' && !platform.startsWith('win32-')
    && matchesSource(plan, AACT_LOCAL, AACT_LOCAL.packageName) && isAactLocalDistribution(cli)
    && plan.details.sourceBuildPolicy === AACT_LOCAL.policy) {
    return { distribution: isAactLocalDistribution, tool: isAactLocalEntry }
  }
  const togo = TOGO_MCP_SOURCE
  if (protocol === 'http-mcp' && matchesSource(plan, togo, 'togo-mcp-server')) {
    return {
      distribution: entry => entry.id === 'github:dbcls/togomcp?mcp=mcp-77dfdcac746d'
        && entry.install.specifier === `github:${togo.repository}?bin=togo-mcp-local#${togo.revision}`,
      // Only the local launcher enables the explicit KEGG opt-in.
      tool: entry => reviewedTogoKeggMcpTool(entry.sourceName ?? '') === undefined,
    }
  }
  const medical = MEDICAL_MCPS_NATIVE_SOURCE
  if (protocol === 'http-mcp' && matchesSource(plan, medical, medical.packageName)) {
    return {
      distribution: entry => entry.id === 'github:pascalwhoop/medical-mcps?mcp=mcp-4b8f20e2267c'
        && entry.install.specifier === `github:pascalwhoop/medical-mcps#${medical.revision}`,
      tool: entry => entry.sourceName === medicalPathwayCommonsGraphTool
        || medicalGwasToolDescription(medical.repository, medical.revision, entry.sourceName ?? '') !== undefined,
    }
  }
  return undefined
}
