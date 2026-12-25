// LOCKED: false
import {existsSync, readFileSync} from 'node:fs'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

/** 数据：当前模块 URL；算法：沿父目录定位包含 sagemed-cli package.json 的包根，不依赖相对目录层级深度。 */
function detectPackageRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    const manifest = resolve(current, 'package.json')
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as {name?: unknown}
        if (parsed.name === 'sagemed-cli') return current
      } catch { /* continue walking up */ }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
}

export const PACKAGE_ROOT = detectPackageRoot()

/** 数据：包内相对路径常量；算法：集中维护静态资产与构建产物路径，消除全仓硬编码。 */
export const REPO_PATHS = Object.freeze({
  // domain_resources
  entryIndex: 'domain_resources/entry-index.json',
  semanticsEntriesJsonl: 'domain_resources/semantics/entries.jsonl',
  semanticsManifest: 'domain_resources/semantics/manifest.json',
  semanticsTaxonomy: 'domain_resources/semantics/taxonomy-v1.json',
  installSpecsDir: 'domain_resources/install/specs',
  installPinnedDepsDir: 'domain_resources/install/pinned_deps',
  installNpmLocksDir: 'domain_resources/install/pinned_deps/npm',
  installPatchesDir: 'domain_resources/install/patches',
  installPythonOverlaysDir: 'domain_resources/install/patches/python-overlays',
  installSkillArchivesDir: 'domain_resources/install/patches/skill-archives',
  installSkillArchivesManifest: 'domain_resources/install/patches/skill-archives.json',
  installSkillManifestRepairs: 'domain_resources/install/patches/skill-manifest-repairs.json',
  installReviewedRoutes: 'domain_resources/install/patches/reviewed-install-routes.json',
  installMcpDecisions: 'domain_resources/install/patches/mcp-install-decisions.json',
  installEverycureModel: 'domain_resources/install/patches/everycure-biolink-model.json',
  installTooluniverseBoltz: 'domain_resources/install/patches/tooluniverse-boltz-client-tools.json',
  installTooluniverseOxo: 'domain_resources/install/patches/tooluniverse-oxo-tools.json',
  installUpstreamUnavailable: 'domain_resources/install/patches/upstream-unavailable.json',
  qaPolicy: 'domain_resources/policies/entry-qa-policy.json',
  devOverrides: 'domain_resources/policies/dev/overrides.json',
  devEvidenceDir: 'domain_resources/policies/dev/evidence',
  intakeMarker: 'domain_resources/policies/dev/.entry-intake-publishing.json',
  intakeLock: 'domain_resources/policies/dev/.entry-writer.lock',
  catalogRebindingMarker: 'domain_resources/policies/dev/.cli-catalog-rebinding.json',
  legacyEntryEditPolicy: 'domain_resources/policies/dev/entry-edit-policy.json',
  // runtime_controls
  runtimeControlsDir: 'runtime_controls',
  runtimeControlsInventory: 'runtime_controls/inventory.json',
  runtimeControlsPluginsDir: 'runtime_controls/plugins',
  runtimeControlsChecksDir: 'runtime_controls/checks',
  dshNativeRuntime: 'runtime_controls/native-runtime.json',
  // generated_components (sibling snapshot of verified paper-generated components)
  generatedComponentsDir: 'generated_components',
  generatedComponentsManifest: 'generated_components/manifest.json',
  generatedComponentsRelations: 'generated_components/relations.json',
  generatedComponentsLedger: 'generated_components/domain_resources/paper-components.json',
  generatedComponentsRuntimeControlsInventory: 'generated_components/runtime_controls/inventory.json',
  // graph
  graphCapabilitiesIndex: 'graph/capabilities/index.json',
  graphInterfaces: 'graph/capabilities/interfaces.json',
  graphRetrievalQuality: 'graph/capabilities/retrieval-quality.json',
  graphComponentRelations: 'graph/relations/component-relations.json',
  graphCompositions: 'graph/compositions/compositions.json',
  graphPaperPluginRelations: 'graph/relations/paper-plugin-relations.json',
  graphPaperPluginModelRelations: 'graph/relations/paper-plugin-model-relations.json',
  graphDependencies: 'graph/relations/dependencies.json',
  graphEvidence: 'graph/relations/evidence.json',
  graphAtlas: 'graph/atlas/atlas.json',
  // generated indexes (build artifacts under dist/indexes/)
  generatedCatalogIndex: 'dist/indexes/catalog-index.json',
  generatedSearchIndex: 'dist/indexes/search-index.json',
  // integrations & docs
  qcKitRelease: 'integrations/qc-kit/release.json',
  entrySchema: 'docs/schemas/entry.schema.json',
  forgeGithubRepos: 'cli/dev-commands/forge/ecosystem/github-repositories.json',
  forgeGithubSignals: 'dist/indexes/github-signals.json',
})

export const CATALOG_INDEX_SOURCE = REPO_PATHS.installSpecsDir

/** 数据：包根目录与相对资产键；算法：解析绝对路径。 */
export function repoPath(key: keyof typeof REPO_PATHS, root = PACKAGE_ROOT): string {
  return resolve(root, REPO_PATHS[key])
}
