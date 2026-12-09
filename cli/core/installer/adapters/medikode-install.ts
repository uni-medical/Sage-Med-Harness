// LOCKED: false
import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import type { CatalogUnitEntry, EntryInstallTarget } from '../../catalog/entry-index.js'

export const MEDIKODE_RELEASE = {
  repository: 'https://github.com/medikode/mcp-server',
  revision: '1923b1527b07066940027558219f953a0ce45007',
  selector: 'cli-medikode-1-2-8',
  packageName: '@medikode/mcp-server',
  version: '1.2.8',
  bin: 'medikode-mcp-server',
  integrity: 'sha512-uKM0uwfS0n0oEu2y9JRQOtxqV0LvDuQwxFqtq0i3nZP+LUSphzrIxSc6HcXGTrieNXbHegbABuFm1XIBoxy8Mw==',
} as const

const target = `github:medikode/mcp-server?cli=${MEDIKODE_RELEASE.selector}`
const discoveryRepository = 'https://github.com/open-medica/open-medical-skills'
const discoveryRevision = '0275541192e5875baa17085483586dd76b26c84e'
const discoveryPath = 'plugins/medikode-medical-coding-platform'
const historicalSource = `github:open-medica/open-medical-skills?path=${discoveryPath}&bin=medikode-mcp-server#${discoveryRevision}`
const historicalRegistrySource = 'npm:@medikode/mcp-server@1.2.9?bin=medikode-mcp-server'

export function isMedikodeReleaseDistribution(entry: CatalogEntry): boolean {
  const {repository, revision, packageName, version, bin, integrity} = MEDIKODE_RELEASE
  return entry.id === target && entry.type === 'cli' && entry.source.repository.toLowerCase() === repository
    && entry.source.revision === revision && entry.install.integrity === integrity
    && entry.install.specifier === `npm:${packageName}@${version}?bin=${bin}`
}

/** Use the publisher's pinned archive for the historical marketplace entry. */
export function medikodeInstall(entry: CatalogUnitEntry): EntryInstallTarget | undefined {
  if (entry.id !== 'cli:open-medica/open-medical-skills/medikode-mcp-server-5f3367b7'
    || entry.source.repository.toLowerCase() !== discoveryRepository || entry.source.revision !== discoveryRevision
    || entry.componentId !== 'open-medica/open-medical-skills:cli:medikode-mcp-server'
    || !entry.evidence.includes(`${discoveryPath}/package.json`) || entry.install === undefined) return undefined
  if (![historicalSource, historicalRegistrySource, target].includes(entry.install.source)) {
    throw new Error('Medikode install route differs from its reviewed publisher release')
  }
  const formal = entry.trust === 'formal'
  return { ...entry.install, source: target, installability: formal ? 'ready' : 'inspect',
    verification: formal ? 'runtime-tested' : 'listed', requiresAllowUnreviewed: !formal }
}
