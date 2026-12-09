// LOCKED: false
import type { CatalogUnitEntry } from '../../catalog/entry-index.js'

export const SCHOLARLY_MCP = {
  repository: 'aringadre76/mcp-for-research',
  revision: 'ef88bce06931512cb4aa4a63739c53b2b0db1e56',
  packageName: 'scholarly-research-mcp',
  version: '2.0.3',
  buildPolicy: 'scholarly-locked-stdio-v1',
  target: 'github:aringadre76/mcp-for-research?mcp=mcp-scholarly-source',
  serverName: 'scholarly-research-source',
  sourceEvidence: {
    'package.json': 'c74d76766f94ccab37c85890d3c1310068baef71ccf23b0496f2a63daf13c066',
    'src/index.ts': '0a9fcf7952c2071b3222da693d5e1368aa10e80e7c0c5c6568c652901b64f2f6',
  },
  lockFileDigest: '54ec27499e5cf579b6c148366a3905fe2b9e19c2b95bd00ebb2bde38fdae644f',
  compilerConfigDigest: '33c2756e9e95460f5fc7bf85630f51c244ab007cdb760b8cf5a0fe84cfdd668f',
} as const

const scholarlyTools = new Set(['citation_manager', 'paper_analysis', 'research_preferences', 'research_search', 'web_research'])
const previousTarget = 'github:aringadre76/mcp-for-research?mcp=mcp-49cf65ab636e'

/** Preserve the reviewed Entry IDs while selecting the corresponding fixed source build. */
export function scholarlySourceInstall(entry: CatalogUnitEntry): CatalogUnitEntry['install'] {
  const pin = SCHOLARLY_MCP
  const { install, sourceName } = entry
  if (entry.type !== 'mcp' || entry.trust !== 'formal' || install === undefined || install.requiresAllowUnreviewed
    || sourceName === undefined || !scholarlyTools.has(sourceName) || entry.id !== `mcp:${pin.repository}/${sourceName}`
    || entry.source.repository.toLowerCase() !== `https://github.com/${pin.repository}` || entry.source.revision !== pin.revision
    || ![previousTarget, pin.target].includes(install.source)) return undefined
  return { ...install, source: pin.target, serverName: pin.serverName,
    installability: sourceName === 'web_research' ? 'configure' : 'ready' }
}
