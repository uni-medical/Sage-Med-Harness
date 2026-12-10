// LOCKED: false
import { isToolUniverseBoltzEngine, toolUniverseBoltzEngineRequirements } from '../adapters/tooluniverse-boltz.js'
import { PAPER_SEARCH_SOURCE } from '../install/mcp-source-entrypoints.js'
import { OPEN_GENES_MCP } from './opengenes-mcp-source.js'
import { isOmicverseMcpArtifact } from './omicverse-mcp-source.js'

interface PypiMcpArtifact {
  type: string
  packageName: string
  version: string
  integrity: string
  entrypoint: string
}

// 数据：固定OmicVerse wheel与实际MCP入口；算法：依赖修复仅绑定该制品和入口，CLI与MCP分发保持同一运行要求。
const OMICVERSE_MCP_REQUIREMENTS = ['omicverse[mcp]==2.3.1', 'mcp==1.30.0', 'jupyter-client==8.6.3', 'ipykernel==6.30.1']

export const PAPER_SEARCH_MCP_REQUIREMENT = 'mcp==1.30.0'

/** Both consoles ship in the pinned wheel whose server imports FastMCP from SDK v1. */
export function reviewedPaperSearchArtifact(artifact: Partial<PypiMcpArtifact>): boolean {
  return artifact.packageName === PAPER_SEARCH_SOURCE.packageName && artifact.version === PAPER_SEARCH_SOURCE.version
    && artifact.integrity === PAPER_SEARCH_SOURCE.integrity
    && (artifact.entrypoint === 'paper-search' || artifact.entrypoint === PAPER_SEARCH_SOURCE.packageName)
}

// 数据：已核对的固定入口；算法：只有CLI分发按此规则转为真实stdio启动检查。
export function reviewedPypiCliUsesStdioMcp(artifact: PypiMcpArtifact): boolean {
  if (artifact.type !== 'cli') return false
  const { packageName, version, integrity, entrypoint } = artifact
  return isOmicverseMcpArtifact(artifact)
    || (artifact.entrypoint === PAPER_SEARCH_SOURCE.packageName && reviewedPaperSearchArtifact(artifact))
    || (packageName === OPEN_GENES_MCP.packageName && version === OPEN_GENES_MCP.version
      && integrity === OPEN_GENES_MCP.wheelIntegrity && [packageName, 'opengenes-mcp-stdio'].includes(entrypoint))
    || (packageName === 'pubmed-search-mcp' && version === '0.7.4' && entrypoint === 'pubmed-search-mcp'
      && integrity === 'sha256:efd0eade81d23b531273df54dfd2a87d873d709737e2a37167727529b5dd1b59')
    || (packageName === 'nature-academic-search' && version === '0.3.1' && entrypoint === 'nature-academic-search-mcp'
      && integrity === 'sha256:40a8c860fcaf67dfa932fd916c2de32c0095d818c4c549124d6eeedcfba466bf')
    || (packageName === 'encode-toolkit' && version === '0.3.4' && entrypoint === 'encode-toolkit'
      && integrity === 'sha256:f5c21278207f468f58716b3db678ee6447ab38123760b53a32f0bef939483760')
    || (packageName === 'openemr-mcp' && version === '0.1.0' && entrypoint === 'openemr-mcp'
      && integrity === 'sha256:437aa3fce346a1e3c446458f4c64323fa1a5b3fefff75a00719e20d8d9b1dee2')
}

/** Runtime dependency requirements for exact reviewed PyPI MCP artifacts. */
export function reviewedPypiMcpRequirements(
  artifact: PypiMcpArtifact,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  if (artifact.type === 'mcp' && isOmicverseMcpArtifact(artifact)) return [...OMICVERSE_MCP_REQUIREMENTS]
  if (artifact.type === 'mcp' && artifact.entrypoint === PAPER_SEARCH_SOURCE.packageName && reviewedPaperSearchArtifact(artifact)) return [PAPER_SEARCH_MCP_REQUIREMENT]
  if (artifact.type === 'mcp' && artifact.version === '0.1.4' && artifact.packageName === 'pubmedmcp'
    && artifact.entrypoint === 'pubmedmcp' && artifact.integrity === 'sha256:2ca828e1353f4b7858d8a6077e585e9c80aab9c1be05c971ad9008c2a291a709') return ['mcp==1.24.0']
  // Nexonco 0.1.17 fixes mcp[cli]==1.6.0. That SDK imports the private
  // eval_type_backport symbol removed in Pydantic 2.14; retain the root SDK
  // pin and use 2.13.4, whose fixed wheel still contains eval_type_backport.
  if (['win32', 'linux'].includes(platform) && arch === 'x64' && artifact.type === 'mcp'
    && artifact.packageName === 'nexonco-mcp' && artifact.version === '0.1.17'
    && artifact.entrypoint === 'nexonco'
    && artifact.integrity === 'sha256:bc59ec629b2ec33c31bb8fb4a141914bcf8cc1d547a4b93095c86555b35b0bc8') {
    return ['pydantic==2.13.4']
  }
  // FHIR 0.10.0 fixes mcp[cli]==1.9.1, which imports the same removed
  // Pydantic private symbol. Keep its SDK pin; this exact pair passed SDK
  // import, local parameter schema validation and pip check on Windows x64.
  if (['win32', 'linux'].includes(platform) && arch === 'x64' && artifact.type === 'mcp'
    && artifact.packageName === 'fhir-mcp-server' && artifact.version === '0.10.0'
    && artifact.entrypoint === 'fhir-mcp-server'
    && artifact.integrity === 'sha256:a0c110da8c255ce7214a52624c38d108da6376f3beaf33c6d92f17eecb0f2224') {
    return ['pydantic==2.13.4']
  }
  if (!['win32', 'linux'].includes(platform) || arch !== 'x64'
    || artifact.type !== 'mcp' || artifact.packageName !== 'biothings-mcp'
    || artifact.version !== '0.1.6' || artifact.entrypoint !== 'biothings-mcp'
    || artifact.integrity !== 'sha256:3714ce79d19f70dfefcf0ef4cd71ffd04fc60ca54d99aac45af78564b6b8e807') return []
  return ['fastmcp==4.1.0', 'mcp==2.3.0']
}

/** Independently reviewed Windows CLI consoles from the same fixed wheel.
 * This does not confer MCP verification, Catalog trust or CLI startup success. */
export function reviewedPypiCliArtifactRequirements(
  artifact: PypiMcpArtifact,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  if ((platform === 'linux' || platform === 'win32') && arch === 'x64' && isToolUniverseBoltzEngine(artifact)) return [...toolUniverseBoltzEngineRequirements]
  // 数据：原wheel的mcp依赖组；算法：保留原组并固定已核对SDK，不把--help通过当成服务启动通过。
  if (artifact.type === 'cli' && isOmicverseMcpArtifact(artifact)) return [...OMICVERSE_MCP_REQUIREMENTS]
  if (artifact.type === 'cli' && reviewedPaperSearchArtifact(artifact)) return [PAPER_SEARCH_MCP_REQUIREMENT]
  // 数据：原docs_scraper显式要求requests与BeautifulSoup；算法：只为该固定Skill命令补齐网页读取依赖。
  if (artifact.type === 'cli' && artifact.packageName === 'omicverse' && artifact.version === '2.3.1'
    && artifact.entrypoint === 'ov-skill-seeker'
    && artifact.integrity === 'sha256:e1e456c0a8a5c4ea0b257243fa660b8594913492a1efe232e3078640f597e1a9') {
    return ['requests==2.32.5', 'beautifulsoup4==4.14.3']
  }
  // 数据：与 MCP 相同的固定 Nexonco/FHIR wheel；算法：CLI 保留原 SDK，约束其私有 Pydantic API。
  if (artifact.type === 'cli' && ['nexonco-mcp', 'fhir-mcp-server'].includes(artifact.packageName)) {
    return reviewedPypiMcpRequirements({ ...artifact, type: 'mcp' }, platform, arch)
  }
  // Independently audited SynergyAge root and consoles; its Windows
  // pycomfort dependency closure needs the same exact source-only utility.
  if (platform === 'win32' && arch === 'x64' && artifact.type === 'cli'
    && artifact.packageName === 'synergy-age-mcp' && artifact.version === '0.1.0'
    && ['server', 'sse', 'stdio', 'synergy-age-mcp'].includes(artifact.entrypoint)
    && artifact.integrity === 'sha256:c791eec125d6d6531e917695feea8ce2fb81f987407d8e0784ff6a9eaa10e900') {
    return ['win-unicode-console==0.5']
  }
  // OpenGenes' own wheel requires pycomfort -> eliot-tree -> this Windows
  // source-only distribution. No FastMCP/MCP override is needed for its closure.
  if (platform === 'win32' && arch === 'x64' && artifact.type === 'cli'
    && artifact.packageName === 'opengenes-mcp' && artifact.version === '0.2.0'
    && ['opengenes-mcp', 'opengenes-mcp-run', 'opengenes-mcp-sse', 'opengenes-mcp-stdio'].includes(artifact.entrypoint)
    && artifact.integrity === 'sha256:65ddc7ad501c12e1b5779b8bf62e04d2a95fc226fe16f8fea3ca2cd524858837') {
    return ['win-unicode-console==0.5']
  }
  // Gget 0.3.1 is an independent root artifact review. Its Windows
  // pycomfort/eliot-tree closure also requires the source-only console wheel.
  if (platform === 'win32' && arch === 'x64' && artifact.type === 'cli'
    && artifact.packageName === 'gget-mcp' && artifact.version === '0.3.1'
    && ['gget-mcp', 'server', 'stdio', 'sse'].includes(artifact.entrypoint)
    && artifact.integrity === 'sha256:a7a4e28df2614d9e59940a269b36de9f4972a6c011c6b90090189219c6ff63bb') {
    return ['fastmcp==4.1.0', 'mcp==2.3.0']
  }
  if (platform !== 'win32' || arch !== 'x64' || artifact.type !== 'cli'
    || artifact.packageName !== 'biothings-mcp' || artifact.version !== '0.1.6'
    || !['biothings-mcp', 'server', 'stdio', 'sse'].includes(artifact.entrypoint)
    || artifact.integrity !== 'sha256:3714ce79d19f70dfefcf0ef4cd71ffd04fc60ca54d99aac45af78564b6b8e807') return []
  return ['fastmcp==4.1.0', 'mcp==2.3.0']
}
