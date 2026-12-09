// LOCKED: false
import { isDeepStrictEqual } from 'node:util'
import { PAPER2AGENT_SCANPY as fixed } from '../../core/installer/adapters/paper2agent-scanpy-source.js'

/** 数据：未知JSON；算法：只接受普通对象形状，缺项不作来源证明。 */
function row(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
export const paper2AgentSource = `github:${fixed.wrapperRepository}?path=${encodeURIComponent(fixed.directory)}#${fixed.wrapperRevision}`
export const paper2AgentRole = { kind: 'paper2agent-scanpy-derived-source-v1',
  scientific_source: { repository: fixed.repository, revision: fixed.revision },
  wrapper_source: { repository: fixed.wrapperRepository, revision: fixed.wrapperRevision, directory: fixed.directory },
  package: fixed.package, version: fixed.version, manifest_sha256: fixed.manifestSha256,
  scientific_wheel_sha256: fixed.scientificWheelSha256, wrapper_wheel_sha256: fixed.wrapperWheelSha256, module_sha256: fixed.moduleSha256,
  entrypoint: { name: fixed.command, target: fixed.target } }
export type GeneratedMcpBinding = typeof paper2AgentRole

/** 数据：单条原Inventory Entry；算法：只识别固定科学单元、实际双来源证据和原installation字段，不接受单独的布尔通过标记。 */
export function reviewedGeneratedMcpEntry(value: Record<string, unknown>): GeneratedMcpBinding | undefined {
  const source = row(value.source), installation = row(value.installation), locator = row(value.locator), license = row(value.license)
  const name = String(value.name), expected = fixed.locators[name as keyof typeof fixed.locators]
  if (value.type !== 'mcp-tool' || source.repository !== fixed.repository || source.url !== 'https://github.com/' + fixed.repository
    || source.revision !== fixed.revision || !expected || (license.expression !== null && license.expression !== 'BSD-3-Clause')
    || value.stable_id !== `entry:${fixed.repository}:generated:paper2agent-scanpy:${name}`
    || locator.definition_file !== expected[0] || locator.definition_symbol !== expected[1]
    || installation.kind !== 'github-source-mcp' || installation.group_id !== 'install:scverse/scanpy:generated:paper2agent-scanpy'
    || installation.package !== fixed.package || installation.version !== fixed.version
    || installation.source !== 'https://github.com/' + fixed.wrapperRepository || installation.revision !== fixed.wrapperRevision
    || installation.package_directory !== fixed.directory || installation.manifest !== fixed.directory + '/pyproject.toml'
    || !isDeepStrictEqual(installation.entrypoints, [{ name: fixed.command, target: fixed.target }])) return undefined
  const install = row(installation.source_install)
  if (install.source !== installation.source || install.revision !== fixed.wrapperRevision || install.directory !== fixed.directory
    || install.manifest !== installation.manifest || install.manifest_sha256 !== fixed.manifestSha256) return undefined
  const facts = Array.isArray(value.evidence) ? value.evidence.filter(value => row(value).kind === 'generated-wrapper-source-binding') : []
  if (facts.length !== 1) return undefined
  const evidence = row(facts[0]), location = row(evidence.location), content = row(evidence.content)
  const wrapper = row(content.wrapperSource), pkg = row(content.wrapperPackage), mapping = row(content.moduleMapping)
  if (location.repository !== fixed.wrapperRepository || location.revision !== fixed.wrapperRevision || location.anchor !== name
    || location.path !== fixed.directory + '/src/dsh_med_paper2agent_scanpy/tools/scanpy_analysis.py'
    || content.originalBundleDigest !== fixed.bundleDigest || !isDeepStrictEqual(content.scientificSource, paper2AgentRole.scientific_source)
    || wrapper.repository !== fixed.wrapperRepository || wrapper.revision !== fixed.wrapperRevision || wrapper.directory !== fixed.directory
    || pkg.name !== fixed.package || pkg.version !== fixed.version || pkg.license !== 'MIT' || pkg.wheelSha256 !== fixed.wrapperWheelSha256
    || content.scientificWheelSha256 !== fixed.scientificWheelSha256 || content.scientificLicense !== 'BSD-3-Clause'
    || mapping.sha256 !== fixed.moduleSha256 || mapping.original !== 'src/tools/scanpy_analysis.py'
    || mapping.installed !== 'dsh_med_paper2agent_scanpy/tools/scanpy_analysis.py') return undefined
  return structuredClone(paper2AgentRole)
}

/** 数据：原组件投影；算法：核对已有execution_role、原组件身份、工具子集及科学定位，不把包装manifest当成科学仓库文件。 */
export function reviewedGeneratedMcpComponent(repository: string, revision: string, value: Record<string, unknown>): GeneratedMcpBinding | undefined {
  const facts = row(value.install_facts), submission = row(value.source_submission), inventory = row(value.tool_inventory)
  const names = inventory.tool_names
  if (repository.toLowerCase() !== fixed.repository || revision !== fixed.revision || value.type !== 'mcp'
    || value.component_id !== 'mcp:github-source-mcp:paper2agent-scanpy' || value.selection !== fixed.command
    || facts.kind !== 'github-source-mcp' || !isDeepStrictEqual(facts.execution_role, paper2AgentRole)
    || facts.source !== 'https://github.com/' + fixed.wrapperRepository || facts.revision !== fixed.wrapperRevision
    || facts.package !== fixed.package || facts.version !== fixed.version
    || submission.kind !== 'python-mcp' || submission.source !== paper2AgentSource || submission.selection !== fixed.command
    || !Array.isArray(names) || !names.length || new Set(names).size !== names.length
    || names.some(name => typeof name !== 'string' || !Object.hasOwn(fixed.locators, name))) return undefined
  const tools = inventory.tools
  if (!Array.isArray(tools) || tools.length !== names.length || tools.some((tool, index) => {
    const item = row(tool), name = names[index] as keyof typeof fixed.locators
    return item.name !== name || !Array.isArray(item.evidence) || !item.evidence.includes(fixed.locators[name][0])
  })) return undefined
  return structuredClone(paper2AgentRole)
}

/** 数据：候选索引的最小来源记录；算法：只允许该固定科学版本引用该固定外部包装，结果仍是需明确安装的Candidate。 */
export function generatedCandidateSource(repository: string, revision: string, selection: string | undefined, source: string): boolean {
  return repository.toLowerCase() === fixed.repository && revision === fixed.revision && selection === fixed.command && source === paper2AgentSource
}

/** 数据：已核对的Entry与原安装计划；算法：分别检查科学身份和实际包装来源，绝不将包装revision改写成科学revision。 */
export function generatedMcpPlanIssue(entry: Record<string, unknown>, plan: { type?: string; revision?: string; resolvedSource?: string; details?: Record<string, unknown> }): string | undefined {
  if (!reviewedGeneratedMcpEntry(entry)) return 'Generated source/installation binding is missing or changed'
  const details = plan.details ?? {}, evidence = row(details.sourceEvidence)
  if (plan.type !== 'mcp' || plan.revision !== fixed.wrapperRevision || plan.resolvedSource !== paper2AgentSource
    || details.repository !== 'https://github.com/' + fixed.wrapperRepository || details.revision !== fixed.wrapperRevision
    || details.packageName !== fixed.package || details.version !== fixed.version || details.subpath !== fixed.directory
    || (details.entrypoint ?? details.bin) !== fixed.command || evidence[fixed.directory + '/pyproject.toml'] !== fixed.manifestSha256) {
    return 'Installed generated wrapper differs from the bound source/manifest/package/entrypoint'
  }
  return undefined
}
