// LOCKED: false
import {createHash} from 'node:crypto'
import {entryInstallRequest, type CatalogUnitEntry, type EntryInstallRequest, type EntryInstallTarget} from '../entry/entry-index.js'
import {loadEntrySupport, type EntryConfiguration} from '../entry/entry-support.js'
import type {HarnessProfile} from './meta-harness-plan.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {validateGeneratedSkillArtifact, type GeneratedSkillArtifact} from '../authoring/generated-skill-install.js'
import {validateGeneratedPluginArtifact, type GeneratedPluginArtifact} from '../authoring/generated-plugin-install.js'
import {validateGeneratedMcpArtifact, type GeneratedMcpArtifact} from '../authoring/generated-mcp-install.js'
import assert from 'node:assert/strict'
import type {SearchEntry} from '../search/search-cli.js'
import {validateHarnessCliInstallation, type HarnessCliInstallation, type HarnessCliPackage} from './meta-harness-cli-install.js'

export interface HarnessInstallEntry {
  entryId: string; name: string; type: CatalogUnitEntry['type']; trust: 'formal' | 'candidate' | null; source: unknown
  componentId: string | null; selection: string | null
  status: 'ready' | 'configure' | 'unsupported' | 'unresolved'
  target: EntryInstallTarget | null; request: EntryInstallRequest | null
  configuration: EntryConfiguration | null; dependencies: unknown[]; issues: string[]
  artifact: GeneratedSkillArtifact | GeneratedPluginArtifact | GeneratedMcpArtifact | null
  inventory: {origin: SearchEntry['inventoryOrigin'] | null; entry: CatalogUnitEntry | null; search: SearchEntry}
  localInstallation: {status: 'not-checked'; receipt: null}
  verification: {installation: 'not-assessed'; protocol: 'not-assessed'; business: 'not-assessed'}
}
export interface HarnessInstallManifest {
  _locked: false; schemaVersion: 1; kind: 'dsh-med-metaharness-install'
  profileId: string; profileFile: 'profile.json'; profileSha256: string
  installer: {package: HarnessCliPackage; api: 'installComponent'; targetProfile: 'consumer-supplied'; cli?: HarnessCliInstallation}
  entries: HarnessInstallEntry[]
}

/** 数据：新旧安装器身份；算法：仅兼容两个已知包，带 CLI 时必须与整组安装路径使用同一身份。 */
export function validateHarnessInstaller(value: unknown): asserts value is HarnessInstallManifest['installer'] {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'missing metaharness installer')
  const installer = value as HarnessInstallManifest['installer']
  assert((installer.package === 'sagemed-cli' || installer.package === '@dsh-biomed/dsh-med') && installer.api === 'installComponent' && installer.targetProfile === 'consumer-supplied', 'invalid metaharness installer')
  if (installer.cli !== undefined) {
    validateHarnessCliInstallation(installer.cli)
    assert(installer.package === installer.cli.package, 'metaharness installer and local CLI package differ')
  }
}

/** 数据：单项安装清单；算法：只接受具备安装目标和请求的现有安装路线，配置需求另行保留。 */
export function isHarnessEntryInstallable(entry: HarnessInstallEntry): boolean {
  return (entry.status === 'ready' || entry.status === 'configure') && entry.request != null && entry.target != null
}

/** 数据：Profile 与其确切文件内容、当前目录；算法：逐项保存固定来源和原安装请求，缺失事实显式留空，不执行安装或推断成功。 */
export function createHarnessInstallManifest(
  profile: HarnessProfile, profileBytes: string, products: CatalogUnitEntry[],
  support: (entry: CatalogUnitEntry) => {configuration: EntryConfiguration} | undefined = loadEntrySupport,
  artifacts: ReadonlyMap<string, GeneratedSkillArtifact | GeneratedPluginArtifact | GeneratedMcpArtifact> = new Map(),
  cli?: HarnessCliInstallation,
): HarnessInstallManifest {
  assert(profile.entryIds === undefined || snapshotDigest(profile.entryIds) === snapshotDigest(profile.entries.map(entry => entry.id)), 'Harness Entry ID collection differs from selected Entries')
  if (cli) validateHarnessCliInstallation(cli)
  const byId = new Map(products.map(entry => [entry.id, entry]))
  return {
    _locked: false, schemaVersion: 1, kind: 'dsh-med-metaharness-install',
    profileId: profile.id, profileFile: 'profile.json', profileSha256: createHash('sha256').update(profileBytes).digest('hex'),
    installer: {package: cli?.package ?? 'sagemed-cli', api: 'installComponent', targetProfile: 'consumer-supplied', ...(cli ? {cli: structuredClone(cli)} : {})},
    entries: profile.entries.map(selected => {
      const product = byId.get(selected.id)
      const row: HarnessInstallEntry = {
        entryId: selected.id, name: selected.name, type: selected.type, trust: selected.trust, source: structuredClone(selected.source),
        componentId: null, selection: null, status: 'unresolved', target: null, request: null,
        configuration: null, dependencies: structuredClone(profile.relations.find(row => row.entryId === selected.id)?.dependencies ?? []),
        artifact: null, issues: [], inventory: {origin: structuredClone(selected.inventoryOrigin ?? null), entry: product ? structuredClone(product) : null, search: structuredClone(selected)}, localInstallation: {status: 'not-checked', receipt: null},
        verification: {installation: 'not-assessed', protocol: 'not-assessed', business: 'not-assessed'},
      }
      if (!product || product.type !== selected.type || snapshotDigest(product.source) !== snapshotDigest(selected.source)) {
        row.issues.push('缺少与所选 Entry 版本一致的安装元数据')
        return row
      }
      row.componentId = product.componentId; row.selection = product.selection ?? null
      if (product.trust !== 'formal' || selected.trust !== 'formal') {
        row.issues.push('仅 Formal Entry 可生成可用安装请求')
        return row
      }
      if (/^user-(skill|plugin|mcp):/.test(product.install?.source ?? '')) {
        const artifact = artifacts.get(product.id)
        if (!artifact) {row.issues.push('缺少可移植的生成组件制品'); return row}
        try {
          if (product.install!.source.startsWith('user-plugin:')) row.artifact = validateGeneratedPluginArtifact(product.install!.source, artifact)
          else if(product.install!.source.startsWith('user-mcp:')){assert('launch' in artifact,'invalid MCP artifact');row.artifact=validateGeneratedMcpArtifact(product.install!.source,artifact)}
          else {
            assert('name' in artifact && 'description' in artifact, 'invalid Skill artifact')
            row.artifact = validateGeneratedSkillArtifact(product.install!.source, artifact)
          }
          if (artifact.entryId !== product.id) throw Error('source identity differs')
        } catch {row.artifact = null; row.issues.push('生成组件的内容版本与安装来源不匹配'); return row}
      } else if (!/^[a-f0-9]{40}$/.test(product.source.revision)) {
        row.issues.push('安装来源未固定到完整 commit')
        return row
      }
      row.target = product.install ? structuredClone(product.install) : null
      if (!row.target) {row.issues.push('没有安装目标'); return row}
      if (row.target.installability === 'unsupported') {
        row.status = 'unsupported'; row.issues.push('当前安装器不支持此安装路线'); return row
      }
      if (!['ready', 'configure'].includes(row.target.installability)) {
        row.issues.push('安装路线尚待核对'); return row
      }
      row.request = entryInstallRequest(product)
      row.status = row.target.installability as 'ready' | 'configure'
      try {row.configuration = support(product)?.configuration ?? null}
      catch {row.status = 'unresolved'; row.request = null; row.issues.push('配置档案未通过固定来源校验')}
      if (!row.configuration) row.issues.push('未记录完整配置要求；安装时须由对应来源适配器解析，不能据此认定无需 API 或依赖')
      return row
    }),
  }
}
