// LOCKED: false
import type { CatalogEntry } from '../../catalog/marketplace-types.js'

const repository = 'maziyarpanahi/openmed'
const revision = 'edf416073589badd76d29b668c70428484152b8b'
const entrypoint = 'openmed-mcp'

export const OPENMED_MCP = {
  repository: `https://github.com/${repository}`,
  revision,
  packageName: 'openmed',
  version: '2.5.0',
  entrypoint,
  target: `github:${repository}?mcp=mcp-openmed-stdio`,
  specifier: `github:${repository}?bin=${entrypoint}#${revision}`,
  arguments: ['--transport', 'stdio'],
  requirements: ['mcp==1.30.0'],
  files: {
    'pyproject.toml': '2e0f361149a5545d5396f1d91dea102fc9cd70f17175a928b4843ab64891ed54',
    'openmed/__about__.py': '49b9c052758310ad28e52f870294dd37e58a8fd863f41c900dd4f3d9f36e4168',
    'openmed/mcp/server.py': '0adbda485744aca903fcb4b580bd669c841997f4a34eef1136a6f36f31620424',
    'openmed/mcp/tool_registry.py': '30b68cf7a04a997c8300b00bec5cb8b1e084bb71bf7624ea4f6caefb07901947',
  },
} as const

export const openMedMcpTools: ReadonlySet<string> = new Set(['openmed_list_models', 'openmed_list_pii_languages', 'openmed_search_models'])

export function isOpenMedMcpDistribution(entry: CatalogEntry): boolean {
  return entry.type === 'mcp' && entry.id === OPENMED_MCP.target && entry.providerRef === `mcp:${repository}`
    && entry.source.repository.toLowerCase() === OPENMED_MCP.repository && entry.source.revision === revision
    && entry.install.specifier === OPENMED_MCP.specifier && entry.install.serverName === 'openmed-stdio'
    && JSON.stringify(entry.install.args) === JSON.stringify(OPENMED_MCP.arguments)
}
