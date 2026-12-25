// LOCKED: false
import { createHash } from 'node:crypto'
import type { CatalogUnitEntry } from '../entry/entry-index.js'
import type { CatalogEntry } from './marketplace-types.js'
import { creaitResearchModeSource } from './dsh-plugin-research-mode.js'
import { omdshDeepResearchSource } from './dsh-plugin-omdsh-research.js'
import { searchBoostDiagnosticSource, searchBoostSource } from './dsh-plugin-search-boost.js'

interface DependencyEdit {
  field: 'dependencies' | 'peerDependencies'
  packageName: string
  originalRange: string
  versionPin: string | null
}

export interface ReviewedPluginSourceRecipe {
  inputs: Readonly<Record<string, string>>
  adapt: (sources: ReadonlyMap<string, string>) => Record<string, string>
}

interface ReviewedPluginManifestPolicy {
  id: string
  repository: string
  revision: string
  manifestSha256: string
  packageName: string
  version: string
  dshVersion?: string
  dependencies: DependencyEdit[]
  sourceRecipe?: ReviewedPluginSourceRecipe
}

const omdshSource = {
  repository: 'https://github.com/omdsh-dev/dsh-deep-research', revision: 'c0b329e02cd0195f810a7c3608cb58701a7fe0f1',
  manifestSha256: 'fc971b62f49f121baf213cd8fe5e7f22ce02da683597dbc42f54a7d706c26a36',
  packageName: '@dsh-external/dsh-deep-research', version: '0.1.0',
}
const omdshPeers = ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-workflow']

const deepResearch = {
  repository: 'https://github.com/havingautism/dsh-deepresearch',
  originalRevision: '31db81744225edc4296d1f12095460fc645dfe98',
  installSource: 'github:havingautism/dsh-deepresearch#addf906aae8bc5a2daa3fd660d8801b11591b4cf',
  packageName: '@deepseek-ai/dsh-deepresearch',
} as const

export function isDeepResearchInstallDistribution(entry: CatalogEntry): boolean {
  return entry.type === 'dsh-plugin' && entry.name === deepResearch.packageName
    && entry.source.repository === deepResearch.repository && entry.install.specifier === deepResearch.installSource
}

/** Keep the discovery record at 0.2.2 and bind its install route to the compatible 0.2.3 commit. */
export function reviewedDeepResearchInstall(entry: CatalogUnitEntry): CatalogUnitEntry {
  if (entry.id !== 'dsh-plugin:havingautism/dsh-deepresearch/deepseek-ai-dsh-deepresearch-9ef55040'
    || entry.source.repository.toLowerCase() !== deepResearch.repository || entry.source.revision !== deepResearch.originalRevision
    || entry.sourceName !== deepResearch.packageName || entry.install === undefined) return entry
  const oldSource = 'github:havingautism/dsh-deepresearch#' + deepResearch.originalRevision
  if (entry.install.source !== oldSource && entry.install.source !== deepResearch.installSource) return entry
  return { ...entry, install: { ...entry.install, source: deepResearch.installSource } }
}

const policies: ReviewedPluginManifestPolicy[] = [
  {
    ...searchBoostSource, id: 'search-boost-diagnostic-dsh-0.2.2-rc.2',
    dshVersion: searchBoostSource.diagnostic.dshVersion, dependencies: [], sourceRecipe: searchBoostDiagnosticSource,
  },
  {
    ...omdshSource, id: 'deep-research-published-peers-v1',
    dependencies: omdshPeers.map(packageName => ({ field: 'peerDependencies', packageName, originalRange: '^0.0.1', versionPin: '0.0.1-rc.1' })),
  },
  {
    ...omdshSource, id: 'omdsh-deep-research-dsh-0.2.2-rc.2', dshVersion: '0.2.2-rc.2',
    dependencies: omdshPeers.map(packageName => ({ field: 'peerDependencies', packageName, originalRange: '^0.0.1', versionPin: '0.2.2-rc.2' })),
    sourceRecipe: omdshDeepResearchSource,
  },
  {
    id: 'deepresearch-dsh-0.1.0-rc.8', repository: deepResearch.repository,
    revision: deepResearch.originalRevision, manifestSha256: '33ed0c4fdaeaf07d6e0d37937ed33ba09e575472715dc4f0143fd55570f859a6',
    packageName: deepResearch.packageName, version: '0.2.2', dshVersion: '0.1.0-rc.8',
    dependencies: ['@deepseek-ai/dsh-storage-sqlite', '@deepseek-ai/dsh-web-fetch-http'].map(packageName => ({
      field: 'dependencies', packageName, originalRange: '^0.1.1-rc.2', versionPin: '0.1.0-rc.8',
    })),
  },
  {
    id: 'searxng-dsh-0.2.2-rc.2', repository: 'https://github.com/creait-nl/dsh-plugins',
    revision: 'c6086194b046a24cdd782ddba46961151a1e5388', manifestSha256: 'bd33d1aa57d90a4f8d101dd716a3992022dfe035e26cd5c89a3e9238473e22e9',
    packageName: '@creait/dsh-web-search-searxng', version: '0.1.0', dshVersion: '0.2.2-rc.2',
    dependencies: [{ field: 'peerDependencies', packageName: '@deepseek-ai/dsh-web', originalRange: '^0.1.0-rc.7', versionPin: '0.2.2-rc.2' }],
  },
  {
    id: 'creait-research-mode-dsh-0.2.2-rc.2', repository: 'https://github.com/creait-nl/dsh-plugins',
    revision: 'c6086194b046a24cdd782ddba46961151a1e5388', manifestSha256: 'b6a317d526ec4b5396366e6b43d351bafd5d69b10e05ffa169915143f73bd213',
    packageName: '@creait/dsh-research-mode', version: '0.2.0', dshVersion: '0.2.2-rc.2',
    dependencies: [
      { field: 'dependencies', packageName: '@deepseek-ai/dsh-settings', originalRange: '^0.1.0-rc.6', versionPin: null },
      { field: 'peerDependencies', packageName: '@deepseek-ai/dsh-workflow', originalRange: '^0.1.0-rc.8', versionPin: '0.2.2-rc.2' },
    ],
    sourceRecipe: creaitResearchModeSource,
  },
  // DSH 0.3.0-rc.4 host-scoped policies (appended after 0.2.2-rc.2 to preserve legacy order).
  // API-verified against deepseek-harness dsh-v0.3.0-rc.4 (22a53e17f6); pending live profile E2E per plugin.
  {
    ...searchBoostSource, id: 'search-boost-diagnostic-dsh-0.3.0-rc.4',
    dshVersion: '0.3.0-rc.4', dependencies: [], sourceRecipe: searchBoostDiagnosticSource,
  },
  {
    ...omdshSource, id: 'omdsh-deep-research-dsh-0.3.0-rc.4', dshVersion: '0.3.0-rc.4',
    dependencies: omdshPeers.map(packageName => ({ field: 'peerDependencies', packageName, originalRange: '^0.0.1', versionPin: '0.3.0-rc.4' })),
    sourceRecipe: omdshDeepResearchSource,
  },
  {
    id: 'searxng-dsh-0.3.0-rc.4', repository: 'https://github.com/creait-nl/dsh-plugins',
    revision: 'c6086194b046a24cdd782ddba46961151a1e5388', manifestSha256: 'bd33d1aa57d90a4f8d101dd716a3992022dfe035e26cd5c89a3e9238473e22e9',
    packageName: '@creait/dsh-web-search-searxng', version: '0.1.0', dshVersion: '0.3.0-rc.4',
    dependencies: [{ field: 'peerDependencies', packageName: '@deepseek-ai/dsh-web', originalRange: '^0.1.0-rc.7', versionPin: '0.3.0-rc.4' }],
  },
  {
    id: 'creait-research-mode-dsh-0.3.0-rc.4', repository: 'https://github.com/creait-nl/dsh-plugins',
    revision: 'c6086194b046a24cdd782ddba46961151a1e5388', manifestSha256: 'b6a317d526ec4b5396366e6b43d351bafd5d69b10e05ffa169915143f73bd213',
    packageName: '@creait/dsh-research-mode', version: '0.2.0', dshVersion: '0.3.0-rc.4',
    dependencies: [
      { field: 'dependencies', packageName: '@deepseek-ai/dsh-settings', originalRange: '^0.1.0-rc.6', versionPin: null },
      { field: 'peerDependencies', packageName: '@deepseek-ai/dsh-workflow', originalRange: '^0.1.0-rc.8', versionPin: '0.3.0-rc.4' },
    ],
    sourceRecipe: creaitResearchModeSource,
  },
]

export function reviewedPluginManifestPolicies(repository: string, revision: string, packageName: string): ReviewedPluginManifestPolicy[] {
  const normalizedRepository = repository.toLowerCase()
  return policies.filter(policy => policy.repository === normalizedRepository && policy.revision === revision && policy.packageName === packageName)
}

/** Preserve upstream facts and adapt only a hash-checked local installation copy. */
export function reviewedPluginManifest(policy: ReviewedPluginManifestPolicy, original: string): string {
  if (createHash('sha256').update(original).digest('hex') !== policy.manifestSha256) {
    throw new Error('reviewed DSH Plugin manifest differs from its pinned source')
  }
  const manifest = JSON.parse(original) as { name: string; version: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> }
  if (manifest.name !== policy.packageName || manifest.version !== policy.version) throw new Error('reviewed DSH Plugin package identity differs')
  for (const { field, packageName, originalRange, versionPin } of policy.dependencies) {
    const dependencies = manifest[field]
    if (dependencies?.[packageName] !== originalRange) throw new Error('reviewed DSH Plugin dependency declaration differs')
    if (versionPin === null) delete dependencies[packageName]
    else dependencies[packageName] = versionPin
  }
  return JSON.stringify(manifest, null, 2) + '\n'
}

export async function reviewedPluginSourceEdits(policy: ReviewedPluginManifestPolicy, readSource: (path: string) => Promise<string>): Promise<Record<string, string>> {
  if (policy.sourceRecipe === undefined) return {}
  const sources = new Map<string, string>()
  for (const [path, digest] of Object.entries(policy.sourceRecipe.inputs)) {
    const original = await readSource(path)
    if (createHash('sha256').update(original).digest('hex') !== digest) {
      throw new Error(`reviewed DSH Plugin file ${path} differs from its pinned source`)
    }
    sources.set(path, original)
  }
  const edits = policy.sourceRecipe.adapt(sources)
  for (const path of Object.keys(edits)) {
    if (!sources.has(path)) throw new Error(`reviewed DSH Plugin recipe cannot write unverified file ${path}`)
  }
  return edits
}
