// LOCKED: false
import type { CatalogEntry } from '../../catalog/marketplace-types.js'

export const DEEP_RESEARCH_MCP = {
  repository: 'https://github.com/u14app/deep-research',
  revision: '4a211edd9face54d0786ecf73e69ce5257627e20',
  packageName: 'deep-research',
  version: '0.11.1',
  target: 'github:u14app/deep-research?mcp=mcp-17838bae8c9c',
  specifier: 'github:u14app/deep-research?bin=deep-research#4a211edd9face54d0786ecf73e69ce5257627e20',
  source: 'github:u14app/deep-research#4a211edd9face54d0786ecf73e69ce5257627e20',
  serverName: 'deep-research-17838bae',
  endpointEnv: 'DEEP_RESEARCH_MCP_URL',
  connection: 'deep-research-loopback',
} as const

const tools = new Set(['deep-research', 'generate-SERP-query', 'search-task', 'write-final-report', 'write-research-plan'])

export function isDeepResearchMcpSelection(entry: CatalogEntry, tool: string | undefined): boolean {
  const source = DEEP_RESEARCH_MCP
  return entry.type === 'mcp' && entry.id === source.target && entry.providerRef === 'mcp:u14app/deep-research' && entry.install.specifier === source.specifier
    && entry.install.serverName === source.serverName && entry.source.repository === source.repository
    && entry.source.revision === source.revision && tool !== undefined && tools.has(tool)
}

/** Match the documented route at a caller-selected loopback address. */
export function deepResearchLoopbackUrl(value: string | undefined): string | undefined {
  const endpoint = value?.trim()
  if (endpoint === undefined || !/^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?\/api\/mcp$/.test(endpoint)) return undefined
  return URL.parse(endpoint)?.href
}
