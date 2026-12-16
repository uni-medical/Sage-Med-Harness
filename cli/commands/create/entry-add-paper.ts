// LOCKED: false
import type {Target} from './paper2plugin/routing.js'
import {paperPrompts} from './paper2plugin/prompt-text.js'
import {section} from './paper2plugin/prompt-section.js'
import assert from 'node:assert/strict'
import {parseEntryHarness, type EntryHarness, type MechanismName} from './entry-harness.js'
import {resolve} from 'node:path'
import {intakeHash, readIntakeFile} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {resourceFields, type RequiredResource} from '../../core/catalog/required-resources.js'
import {userEntryId} from '../../core/catalog/user-inventory.js'
import {normalizeSkillManifest} from '../../core/installer/engine/skill-manifest.js'
import {callHarnessModelResilient, capturePaper, extractJsonObject, normalizeLimitations, paperPluginPrompt, PluginPrecheckError, precheckGeneratedPlugin, promptMaterials, type PluginPromptContext, type PaperMaterial} from './paper2plugin/index.js'
import {validatePythonProjects} from './paper2plugin/python-project.js'
import {probeCommands, validatePythonProbe} from './paper2plugin/python-entries.js'
import {manifestPaths, selectRepoCommand, safeRepoPath} from './paper2plugin/repo-manifests.js'
import {parseGithubLocator} from '../../core/installer/engine/github.js'
import type {SearchEntry} from '../search/search-cli.js'
import {probeGitHubRepoReadOnly, type GitHubRepoProbe} from './paper2plugin/literature.js'
import {loadSettings} from '../metaharness/settings.js'
import {checkExistingEntries} from './entry-add-existing.js'
import {automaticCompositionReport} from './entry-compose.js'
import type {EntryAddDraft} from './entry-add-draft.js'

export const defaultPaperQuery = '从文档提取可复用的运行机制：执行编排、上下文与记忆、权限治理、评价反馈'
export interface PaperInput {
  deriveFromMaterials?: true
  mode?: 'mechanisms'; targetType?: 'dsh-plugin' | 'skill' | 'cli' | 'auto'; reviseTarget?: string; linkedProbes?: GitHubRepoProbe[]; reviseRole?: MechanismName
  harness?: EntryHarness; materials: PaperMaterial[]; module?: string; tests?: string; checks?: string
  repositoryProbe?: GitHubRepoProbe; offline?: true; generatePlugin?: true; literatureQuery?: string
}

export function isPaperPluginDraft(draft: EntryAddDraft): boolean {
  const receipt = draft.receipt as {entries?: Array<{type?: string; route?: string}>; reuseEntryIds?: string[]} | undefined
  return Boolean(draft.paper && Array.isArray(receipt?.entries) && receipt.entries.length && !receipt.reuseEntryIds?.length &&
    receipt.entries.every(entry => entry?.type === 'dsh-plugin' && entry.route === 'paper'))
}

/** 数据：草稿中的冻结论文和可选实现；算法：检查数量、摘要、大小及成对源码，续接不重新读取外部文件。 */
export function parsePaperInput(value: unknown): PaperInput {
  const p = value as PaperInput
  assert(p && typeof p === 'object' && Object.keys(p).every(k => ['mode', 'targetType', 'reviseRole', 'materials', 'module', 'tests', 'checks', 'harness', 'generatePlugin', 'literatureQuery', 'repositoryProbe', 'offline', 'reviseTarget', 'linkedProbes', 'deriveFromMaterials'].includes(k)), 'invalid paper input')
  assert(p.targetType === undefined || p.targetType === 'dsh-plugin' || p.targetType === 'skill' || p.targetType === 'cli' || p.targetType === 'auto', 'invalid paper targetType')
  assert(p.reviseRole === undefined || ['orchestration', 'contextMemory', 'permissions', 'evaluationFeedback'].includes(p.reviseRole), 'invalid paper reviseRole')
  assert(p.mode === undefined || p.mode === 'mechanisms' && !p.harness && !p.module && !p.tests && !p.checks && !p.targetType || p.mode === 'mechanisms' && p.targetType === 'dsh-plugin' && !p.harness && !p.module && !p.tests && !p.checks, 'automatic mechanisms cannot combine with explicit role, non-plugin target or implementation')
  if (p.targetType === 'auto') assert(!p.mode && !p.harness && !p.module && !p.tests && !p.checks && !p.generatePlugin && !p.reviseRole, 'auto cannot combine with plugin options')
  assert(p.deriveFromMaterials === undefined || p.targetType === 'auto' && p.deriveFromMaterials === true, 'deriveFromMaterials requires auto')
  if (p.reviseTarget !== undefined) assert(p.targetType === 'auto' && /^[a-z][a-z0-9-]{0,63}$/.test(p.reviseTarget), 'invalid revision target')
  if (p.linkedProbes !== undefined) assert(p.targetType === 'auto' && Array.isArray(p.linkedProbes) && p.linkedProbes.length <= 6, 'invalid linked repository snapshots')
  if (p.harness !== undefined) parseEntryHarness(p.harness)
  assert(Array.isArray(p.materials) && p.materials.length > 0 && p.materials.length <= 6, 'provide one to six papers')
  for (const m of p.materials) assert(m && /^[a-f0-9]{64}$/.test(m.sha256) && typeof m.text === 'string' && m.text.trim() && typeof m.name === 'string' && m.name.trim() && typeof m.source === 'string', 'invalid frozen paper')
  assert(p.offline === undefined || p.offline === true, 'invalid offline flag')
  for (const probe of [p.repositoryProbe, ...p.linkedProbes ?? [], ...p.materials.map(m => m.repoProbe)]) {
    if (!probe) continue
    assert(probe.repository === 'https://github.com/' + probe.owner + '/' + probe.repo && safeRepoPath(probe.owner) && safeRepoPath(probe.repo)
      && !probe.owner.includes('/') && !probe.repo.includes('/') && (probe.revision === null || /^[a-f0-9]{40}$/.test(probe.revision))
      && (!probe.subdirectory || safeRepoPath(probe.subdirectory)), 'invalid repository snapshot')
    for (const [path, content] of Object.entries({...probe.manifests, ...probe.samples})) {
      assert(safeRepoPath(path) && typeof content === 'string' && intakeHash(content) === probe.reads[path], 'invalid repository file hash')
    }
    validatePythonProbe(probe)
    if (probe.pythonProjects!==undefined) validatePythonProjects(probe,probe.pythonProjects)
    if (probe.readme) assert(Object.entries(probe.reads).some(([path, hash]) => /^readme\./i.test(path) && hash === intakeHash(probe.readme)), 'invalid README hash')
  }
  assert(p.generatePlugin === undefined || p.generatePlugin === true, 'invalid paper generation mode')
  if (p.literatureQuery !== undefined) assert(typeof p.literatureQuery === 'string' && p.literatureQuery.trim() && p.literatureQuery.length <= 1000, 'invalid literature query')
  assert((p.module === undefined) === (p.tests === undefined), '--module and --tests must be supplied together')
  for (const k of ['module', 'tests', 'checks'] as const) if (p[k] !== undefined) assert(typeof p[k] === 'string' && p[k]!.trim() && p[k]!.length <= 600000, 'invalid paper implementation')
  assert(Buffer.byteLength(JSON.stringify(p)) <= 16 * 1024 * 1024, 'paper input exceeds 16 MiB')
  return p
}
/** 数据：显式论文路径和可选实现；算法：在生成前读取实际材料，全部冻结到既有 add 草稿。 */
export async function capturePaperInput(options: Map<string, string>, frozen?: PaperMaterial[]): Promise<PaperInput> {
  const materials: PaperMaterial[] = frozen ?? []
  if (!frozen) {
    const paths: unknown = JSON.parse(options.get('--paper')!); assert(Array.isArray(paths) && paths.length > 0 && paths.length <= 6 && paths.every(p => typeof p === 'string'), 'invalid paper paths')
    for (const path of paths) materials.push(await capturePaper(path))
  }
  const input: PaperInput = {materials}
  if (options.has('--type')) {
    const t = options.get('--type')!
    assert(t === 'dsh-plugin' || t === 'skill' || t === 'cli' || t === 'auto', '--type must be auto, dsh-plugin, skill or cli')
    input.targetType = t
  }
  assert(!options.has('--replaces') || options.has('--role'), '--replaces requires an explicit --role')
  if (options.has('--role') || options.has('--replaces')) input.harness = parseEntryHarness({role: options.get('--role') ?? 'environment', ...(options.has('--replaces') ? {replaces: options.get('--replaces')!.split(',')} : {})})
  for (const k of ['module', 'tests', 'checks'] as const) if (options.has('--' + k)) input[k] = (await readIntakeFile(resolve(options.get('--' + k)!), false, 600000))!.toString('utf8')
  if (!input.harness && !input.module && (!input.targetType || input.targetType === 'dsh-plugin')) input.mode = 'mechanisms'
  return parsePaperInput(input)
}
export function paperMaterialSource(material: PaperMaterial): string {
  return /^https:\/\/(?:www\.ebi\.ac\.uk\/europepmc\/webservices\/rest\/PMC[1-9][0-9]{0,11}\/fullTextXML|eutils\.ncbi\.nlm\.nih\.gov\/entrez\/eutils\/efetch\.fcgi\?db=pmc&id=PMC[1-9][0-9]{0,11}&retmode=xml|github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/.*)?)$/.test(material.source) || /^https:\/\//.test(material.source) && !/^https:\/\/127\.0\.0\.1|^https:\/\/localhost/i.test(material.source) ? material.source : 'urn:sha256:' + material.sha256
}
const GENERIC_GH_OWNERS = new Set(['pytorch', 'tensorflow', 'huggingface', 'openai', 'anthropics', 'google', 'google-research', 'meta-llama', 'facebookresearch', 'scikit-learn', 'pandas-dev', 'numpy', 'scipy', 'langchain-ai', 'microsoft', 'vllm-project', 'deepseek-ai', 'docker', 'kubernetes', 'python', 'nodejs'])
const NON_REPO_GH_SEGMENTS = new Set(['issues', 'pull', 'pulls', 'blob', 'tree', 'releases', 'wiki', 'actions', 'discussions', 'commits', 'archive', 'raw'])

export function extractCandidateGitHubRepos(materials: PaperMaterial[]): Array<{owner: string; repo: string; url: string}> {
  const seen = new Set<string>(), out: Array<{owner: string; repo: string; url: string}> = []
  const push = (owner: string, repo: string) => {
    const cleanRepo = repo.replace(/[.,);:\]}'"]+$/, '').replace(/\.git$/i, '')
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]{2,}$/.test(cleanRepo)) return
    if (NON_REPO_GH_SEGMENTS.has(cleanRepo.toLowerCase())) return
    const key = `${owner.toLowerCase()}/${cleanRepo.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({owner, repo: cleanRepo, url: `https://github.com/${owner}/${cleanRepo}`})
  }
  for (const m of materials) {
    if (m.referenceOnly) continue
    const direct = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i.exec(m.source)
    if (direct?.[1] && direct[2]) push(direct[1], direct[2])
  }
  if (out.length) return out
  for (const m of materials) {
    if (m.referenceOnly) continue
    for (const hit of m.text.matchAll(/https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi)) {
      if (hit[1] && hit[2] && !GENERIC_GH_OWNERS.has(hit[1].toLowerCase())) push(hit[1], hit[2])
    }
  }
  return out
}

async function frozenRepository(input: PaperInput, target: {owner: string; repo: string; url: string}) {
  const frozen = input.repositoryProbe ?? input.materials.find(m => m.repoProbe?.repository.toLowerCase() === target.url.toLowerCase())?.repoProbe
  if (frozen) {
    assert(frozen.repository.toLowerCase() === target.url.toLowerCase(), 'repository does not match the frozen input')
    return frozen
  }
  if (input.offline || process.env.DSH_MED_OFFLINE === '1' || input.materials.some(m => m.source === target.url)) return
  input.repositoryProbe = await probeGitHubRepoReadOnly(target.owner, target.repo)
  return input.repositoryProbe
}

export function matchingRepoCli(entries: SearchEntry[], selections: Map<string, string | null>, probe: GitHubRepoProbe, bin: string) {
  const matched = entries.filter(entry => {
    const source = entry.source as {repository?: string; revision?: string} | undefined
    return entry.type === 'cli' && entry.trust === 'formal' && entry.searchable && !entry.planned && entry.availability.serviceAvailable !== false
      && source?.repository?.toLowerCase().replace(/\.git$/, '') === probe.repository.toLowerCase()
      && source.revision === probe.revision && selections.get(entry.id) === bin && !probe.subdirectory
  })
  return matched.length === 1 ? matched[0] : undefined
}

async function researchPaperCli(draft: EntryAddDraft, input: PaperInput) {
  const candidates = extractCandidateGitHubRepos(input.materials)
  const baseSources = input.materials.map(m => ({kind: 'paper' as const, title: m.name, url: paperMaterialSource(m)}))
  if (!candidates.length) {
    return {
      route: 'paper', summary: '材料中未检出具体开源 GitHub 仓库链接，无法构建固定提交的 CLI 资源。',
      sources: baseSources, missing: ['材料未提供可钉死 commit 的 GitHub 仓库 URL；请补充 --from https://github.com/owner/repo 或改用 --type skill 生成方法规程。'],
      input: [{filename: 'paper.json', content: JSON.stringify({materials: input.materials, targetType: 'cli'}, null, 2)}], usage: null,
      receipt: {entries: [], missing: ['未检出 GitHub 仓库']},
    }
  }
  const named = candidates.filter(c => draft.query.toLowerCase().includes((c.owner + '/' + c.repo).toLowerCase()))
  const target = candidates.length === 1 ? candidates[0] : named.length === 1 ? named[0] : undefined
  const probe = target && await frozenRepository(input, target)
  const gap = (reason: string) => ({route: 'paper', summary: reason, sources: baseSources, missing: [reason],
    input: [{filename: 'repo-probe.json', content: JSON.stringify({candidates, probe}, null, 2)}], usage: null,
    receipt: {entries: [], missing: [reason]}})
  if (!target) return gap('材料包含多个仓库，请明确 owner/repo。' + candidates.map(c => c.url).join(', '))
  if (!probe?.revision) return gap('无法确认仓库的固定提交，请提供可读取的 GitHub 仓库。')
  const incomplete = manifestPaths.filter(path => !probe.reads[path] || ['too-large', 'unavailable'].includes(probe.reads[path]!))
  if (incomplete.length) return gap('仓库清单读取不完整，无法确认全部入口。' + incomplete.join(', '))
  const commands = probeCommands(probe)
  const selected = selectRepoCommand(commands, draft.query + ' ' + draft.feedback.join(' '))
  if (!selected) return gap(commands.length ? '请明确选择已声明的命令。' + commands.map(c => c.bin + ' (' + c.kind + ')').join(', ') : probe.pythonScanIssue ?? '固定提交未声明可确认的 CLI 命令。')
  const binName = selected.bin
  const {loadSearchSnapshot} = await import('../search/search-cli.js')
  const snapshot = await loadSearchSnapshot()
  const selections = new Map(snapshot.registry?.implementations.map(i => [i.id, i.selection]))
  const existing = matchingRepoCli(snapshot.entries, selections, probe, binName)
  if (existing) {
    await snapshot.assertCurrent()
    return {...await automaticCompositionReport(draft.query, {entryIds: [existing.id], summary: '复用同版本同命令的正式 CLI ' + existing.id, actions: ['复用 ' + binName]}), usage: null}
  }
  try {return pinnedCliReport(draft, input, probe, selected)} catch (error) {return gap((error as Error).message)}
}

export function pinnedCliReport(draft: EntryAddDraft, input: PaperInput, probe: GitHubRepoProbe, selected: import('./paper2plugin/repo-manifests.js').RepoCommand, requiredResources?: RequiredResource[]) {
  const resources = resourceFields(requiredResources)
  const refs = requiredResources?.filter(r => r.required).map(r => r.configRef)
  assert(probe.revision && probeCommands(probe).some(c => snapshotDigest(c) === snapshotDigest(selected)), 'missing pinned command')
  const target = probe, binName = selected.bin
  const baseSources = input.materials.map(m => ({kind: 'paper' as const, title: m.name, url: paperMaterialSource(m)}))
  if (selected.kind==='python-adapter') {
    const python=selected.python!
    const source=probe.samples[python.path]!
    const project=probe.pythonProjects?.projects[python.path]
    const modules=project?.files.filter(f=>f.path!==project.entry).map(f=>[f.path,probe.pythonProjects!.sources[f.path]!])
    const spec={repository:probe.repository,revision:probe.revision,directory:probe.subdirectory,bin:binName,python,
      ...(project?{project}:{})}
    const stableId='paper-python:'+snapshotDigest({spec,...resources})
    const origin={repository:probe.repository,revision:probe.revision}
    const args=python.name ? ' --json <JSON 对象>' : ' --help'
    const description=(binName+args+' · '+python.signature+' '+python.description).slice(0,1000)
    const capability={domain:'unclassified',subdomain:'unclassified',task:python.description || python.name || binName,
      inputs:python.parameters.map(p=>({type:p.annotation || 'unknown',format:p.name})),
      outputs:python.returns ? [{type:python.returns}]:[],database:[]}
    const note=project ? '。共 '+project.files.length+' 个源码文件'+
      (project.missing.length ? '，仍缺 '+project.missing.join('、') : '') : ''
    return {route:'paper',summary:'已冻结 Python 入口 '+python.path+' · '+binName+args+note+'。审阅后验收会运行源码，请核对依赖和副作用。',
      sources:[...baseSources,{kind:'repository' as const,title:target.owner+'/'+target.repo,url:probe.repository,revision:probe.revision}],
      missing:[],usage:null,input:[{filename:'paper.json',content:JSON.stringify({targetType:'cli',...spec,...resources},null,2)},
        {filename:'source.py',content:source},
        ...(modules?[{filename:'python-modules.json',content:JSON.stringify(Object.fromEntries(modules),null,2)}]:[])],
      receipt:{entries:[{type:'cli',stable_id:stableId,name:binName,source:origin,description,...resources,route:'paper',
        capabilities:[capability],tags:['paper-derived','cli','python-adapter']}],missing:[]}}
  }
  const locator = 'github:' + target.owner + '/' + target.repo + '?' + (probe.subdirectory ? 'path=' + encodeURIComponent(probe.subdirectory) + '&' : '') + 'bin=' + encodeURIComponent(binName) + '#' + probe.revision
  const parsed = parseGithubLocator(locator)
  assert(parsed && parsed.bin === binName && (parsed.subpath ?? '') === probe.subdirectory && selected.kind !== 'setuppy-cli', '现有安装器无法绑定该目录或命令。' + binName)
  const sources = [...baseSources, {kind: 'repository' as const, title: target.owner + '/' + target.repo, url: probe.repository, revision: probe.revision}]
  const stableId = 'paper-cli:' + snapshotDigest({repository: probe.repository.toLowerCase(), revision: probe.revision, ...(probe.subdirectory ? {subdirectory: probe.subdirectory} : {}), bin: binName, ...resources})
  const entryId = userEntryId('cli', stableId)
  const componentId = 'user:' + snapshotDigest(stableId).slice(0, 24)
  const description = `${target.owner}/${target.repo} CLI (${binName}): ${draft.query}`.slice(0, 1000)
  const evidenceFile = {
    filename: 'paper.json',
    content: JSON.stringify({materials: input.materials, targetType: 'cli', ...resources, repository: probe.repository, revision: probe.revision, manifestKind: selected.kind, bin: binName, bins: probe.bins, subdirectory: probe.subdirectory, reads: probe.reads}, null, 2),
  }
  return {
    route: 'paper',
    summary: `已钉死 ${probe.repository}@${probe.revision.slice(0, 12)} 并识别声明式 CLI 入口 ${binName}（${selected.kind}）。`,
    sources, missing: [], input: [evidenceFile], usage: null,
    receipt: {
      entries: [{
        schema_version: 1, id: entryId, stable_id: stableId, type: 'cli', ...resources, provider: 'cli:user/added',
        name: binName, description, component_id: componentId, source_name: binName, selection: binName,
        source: {repository: probe.repository, revision: probe.revision},
        evidence: [`Pinned upstream commit: ${probe.revision}`, `Detected manifest kind: ${selected.kind}`],
        categories: ['paper-derived', 'cli', selected.kind],
        trust: 'candidate',
        install: {
          source: locator,
          ...(refs?.length ? {required_env_refs:refs} : {}),
          installability: 'ready',
          verification: 'unverified',
          requires_allow_unreviewed: true,
        },
      }],
      missing: [],
    },
  }
}

async function researchPaperSkill(draft: EntryAddDraft, input: PaperInput) {
  const settings = await loadSettings()
  const repoCandidates = extractCandidateGitHubRepos(input.materials)
  const probe = repoCandidates.length === 1 && repoCandidates[0] ? await frozenRepository(input,repoCandidates[0]) : undefined
  const repositories = probe?.revision ? [{repository:probe.repository, revision:probe.revision,
    manifestKind:probe.manifestKind, bins:probe.bins}] : []
  const parent = draft.parentDraftId ? await (await import('./entry-add-draft.js')).loadEntryAddDraft(draft.parentDraftId) : undefined
  const prior = (Array.isArray(parent?.input) ? parent.input : []).find(file => file?.filename === 'SKILL.md')?.content
  const basePrompt = [
    section('request',{query:draft.query,feedback:draft.feedback,priorSkillMd:typeof prior === 'string' ? prior : null}),
    section('pinned_repositories',repositories),
    section('materials',promptMaterials(input.materials,60000)), paperPrompts['4-04'],
  ].join('\n')

  let prompt = basePrompt, name = '', description = '', skillMd = '', limitations: string[] = [], usage: unknown = null
  for (let attempt = 0; attempt < 3; attempt++) {
    const reply = await callHarnessModelResilient(prompt, {...settings, maxTokens: Math.max(settings.maxTokens, 32768)})
    usage = reply.usage
    try {
      const raw = extractJsonObject(reply.content)
      assert(typeof raw.name === 'string' && raw.name.trim(), 'skill name must be a nonempty string')
      const cleanName = raw.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/g, '')
      assert(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleanName), 'skill name must contain alphanumeric characters')
      assert(typeof raw.description === 'string' && raw.description.trim() && raw.description.trim().length <= 2000, 'invalid skill description')
      assert(typeof raw.skillMd === 'string' && raw.skillMd.trim() && raw.skillMd.length <= 400000, 'invalid SKILL.md')
      limitations = normalizeLimitations(raw.limitations)
      const patchedMd = raw.skillMd.replace(/^(---[ \t]*\r?\n[\s\S]*?^)name:[ \t]*[^\r\n]+/m, `$1name: ${cleanName}`)
      const normalized = normalizeSkillManifest(patchedMd, cleanName)
      name = normalized.name
      description = raw.description.trim()
      skillMd = normalized.content
      break
    } catch (error) {
      if (attempt === 2) throw error
      prompt = [basePrompt, section('validation',{error:String(error)}), paperPrompts['4-04-retry']].join('\n')
    }
  }
  const evidence = {materials: input.materials, limitations, targetType: 'skill'}
  const files = [{filename: 'SKILL.md', content: skillMd}, {filename: 'paper.json', content: JSON.stringify(evidence, null, 2)}]
  const stableId = 'paper-skill:' + snapshotDigest({query: draft.query, files})
  return {
    route: 'paper', summary: description,
    sources: input.materials.map(m => ({kind: 'paper', title: m.name, url: paperMaterialSource(m)})),
    missing: [], input: files, usage,
    receipt: {entries: [{stable_id: stableId, type: 'skill', name, description, route: 'paper', source: {}, tags: ['paper-derived', 'skill'], limitations}], missing: []},
  }
}

/** 数据：已有候选、论文和反馈；算法：由同一模型选择复用或生成，返回原 add 的审阅回执，不建立第二个组件库。 */
export async function researchPaperEntry(draft: EntryAddDraft) {
  const input = parsePaperInput(draft.paper)
  if (input.targetType === 'auto') return (await import('./entry-add-auto.js')).researchAuto(draft, input)
  if (input.targetType === 'cli') return researchPaperCli(draft, input)
  if (input.targetType === 'skill') return researchPaperSkill(draft, input)
  if (input.mode === 'mechanisms') return (await import('./entry-add-mechanisms.js')).researchDocumentMechanisms(draft, input)
  return researchSinglePlugin(draft, input)
}

export async function researchSinglePlugin(draft: EntryAddDraft, input: PaperInput, paired = false,
  context: Pick<PluginPromptContext,'bindings'|'peers'> & {targetSpec?: Target} = {}) {
  const query = draft.query
  draft.searchQuery = query
  let result: {description: string; plugin: string; tests: string; limitations: string[]}
  let usage: unknown = null, precheckWarning: string | undefined
  if (input.module !== undefined && !draft.feedback.length) result = {description: query, plugin: input.module, tests: input.tests!, limitations: ['用户提供实现，安装、单元测试与实际任务效果分别验证。']}
  else {
    // 显式导入不做候选决策，只有模型生成或复用时才绑定搜索快照，避免无关的并发库存更新阻断导入。
    const check = input.generatePlugin ? undefined : await checkExistingEntries(query, input.harness ?? {role: 'environment'})
    const candidates = check?.existingEntries.filter(e => e.type === 'dsh-plugin' && (e.harness?.role ?? 'environment') === (input.harness?.role ?? 'environment')
      && snapshotDigest(e.harness?.replaces ?? []) === snapshotDigest(input.harness?.replaces ?? []) && e.availability.serviceAvailable !== false).map(e => ({id: e.id, name: e.name, description: e.description, type: e.type, harness:e.harness, sourceEntrySha256:e.sourceEntrySha256, capabilities:e.capabilities})) ?? []
    // 数据：上一轮冻结源码；算法：优先改进最近草稿，避免每轮退回最初导入的实现。
    const parent = draft.parentDraftId ? await (await import('./entry-add-draft.js')).loadEntryAddDraft(draft.parentDraftId) : undefined
    const files = [parent?.input].flat(16) as Array<{filename?: string; content?: string} | null | undefined>
    const module = files.find(f => f?.filename === 'index.mjs')?.content ?? input.module
    const tests = files.find(f => f?.filename === 'tests.mjs')?.content ?? input.tests
    const basePrompt = paperPluginPrompt(query,input.materials,input.harness,undefined,{
      ...context, feedback:draft.feedback, pairedTestsRequired:paired, reuseCandidates:candidates,
      priorDraft:module === undefined || tests === undefined ? null : {module:module.slice(0,65000), tests:tests.slice(0,65000)},
    })
    const settings = await loadSettings()
    let prompt = basePrompt, parsed: {description: string; plugin: string; tests: string; limitations: string[]} | undefined
    const maxAttempts = 5
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const reply = await callHarnessModelResilient(prompt, {...settings, maxTokens: Math.max(settings.maxTokens, 65536)})
      usage = reply.usage
      let candidate: {description: string; plugin: string; tests: string; limitations: string[]} | undefined
      try {
        const raw = extractJsonObject(reply.content)
        if (raw.reuseEntryId !== undefined) {
          assert(check && candidates.some(e => e.id === raw.reuseEntryId) && typeof raw.reason === 'string' && raw.reason.trim(), 'reuse must name an actual searched Entry')
          await check.assertCurrent()
          return {...await automaticCompositionReport(query, {entryIds: [String(raw.reuseEntryId)], summary: String(raw.reason), actions: [String(raw.reason)]}), usage}
        }
        assert(Object.keys(raw).every(k => ['description', 'plugin', 'tests', 'limitations'].includes(k)), 'invalid paper generation result')
        const shaped = {
          description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 2000) : raw.description,
          plugin: raw.plugin, tests: raw.tests, limitations: normalizeLimitations(raw.limitations),
        } as {description: string; plugin: string; tests: string; limitations: string[]}
        for (const key of ['description', 'plugin', 'tests'] as const) assert(typeof shaped[key] === 'string' && shaped[key].trim() && shaped[key].length <= (key === 'description' ? 2000 : 600000), 'invalid generated ' + key)
        candidate = shaped
        await precheckGeneratedPlugin(candidate.plugin, candidate.tests, input.harness, paired)
        parsed = candidate
        break
      } catch (error) {
        // 自测类（非致命）缺陷重试一次后保留草稿，交由 create build --repair 修复；契约/导入类致命错误最多重试至上限。
        const fatal = !candidate || (error instanceof PluginPrecheckError && error.fatal)
        if (!fatal && attempt >= 1) {
          precheckWarning = (error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001f]/g, ' ').slice(0, 1200)
          parsed = candidate
          break
        }
        if (attempt === maxAttempts - 1) {
          if (!fatal) {parsed = candidate; break}
          throw error
        }
        prompt = [basePrompt, section('validation',{error:String(error).slice(0,3000)}), paperPrompts['4-05-retry']].join('\n')
      }
    }
    result = parsed!
  }
  result = {...result, limitations: normalizeLimitations(result.limitations)}
  for (const key of ['description', 'plugin', 'tests'] as const) assert(typeof result[key] === 'string' && result[key].trim() && result[key].length <= (key === 'description' ? 2000 : 600000), 'invalid generated ' + key)
  assert(Array.isArray(result.limitations) && result.limitations.length <= 30 && result.limitations.every(s => typeof s === 'string' && s.length <= 2000), 'invalid generated limitations')
  const resources = resourceFields(context.targetSpec?.requiredResources)
  const evidence = {materials: input.materials, limitations: result.limitations, ...resources, ...(precheckWarning ? {precheckWarning} : {}), ...(input.harness ? {harness: input.harness} : {}), ...(input.literatureQuery ? {literatureQuery: input.literatureQuery} : {})}
  const files = [{filename: 'index.mjs', content: '// LOCKED: false\n' + result.plugin}, {filename: 'tests.mjs', content: '// LOCKED: false\n' + result.tests}, {filename: 'paper.json', content: JSON.stringify(evidence, null, 2)}]
  if (input.checks) files.push({filename: 'checks.mjs', content: input.checks})
  const stableId = 'paper-plugin:' + snapshotDigest({query, files})
  return {route: 'paper', summary: result.description + (precheckWarning ? '。预检警告 ' + precheckWarning : ''), sources: input.materials.map(m => ({kind: 'paper', title: m.name, url: paperMaterialSource(m)})), missing: [], input: files, usage,
    receipt: {entries: [{stable_id: stableId, type: 'dsh-plugin', ...resources, ...(input.harness ? {harness: input.harness} : {}), name: result.description.slice(0, 500), description: result.description, route: 'paper', source: {}, tags: ['paper-derived', ...(input.harness ? [input.harness.role] : [])], limitations: result.limitations}], missing: []}}
}
