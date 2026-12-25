// LOCKED: false
import {spellingHints,failingSourceLines,currentSourceLines,hostNotificationIssues} from './paper2plugin/tool-contract.js'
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
import {readGeneratedSkillManifest, normalizeSkillManifest} from '../../core/installer/engine/skill-manifest.js'
import {redactInstallDiagnostic} from '../../core/installer/engine/install-execution.js'
import {EditAnchorError,diagnosedLines,pluginFile,repairedModule,requirePluginChange,referenceEditPlan,pluginSourceLines,readCompletePluginProposal} from './paper2plugin/plugin-edits.js'
import {callDshAuthor, DshTaskInterruption} from './paper2plugin/dsh-session.js'
import {capturePaper, extractJsonObject, normalizeLimitations, paperPluginPrompt, PluginPrecheckError, precheckGeneratedPlugin, promptMaterials, type PluginPromptContext, type PaperMaterial} from './paper2plugin/index.js'
import {validatePythonProjects} from './paper2plugin/python-project.js'
import {probeCommands, validatePythonProbe, pythonArgumentAdapters, pythonInputAnnotation, pythonInputs, pythonInputUse} from './paper2plugin/python-entries.js'
import {returnsRecords} from './paper2plugin/python-json-types.js'
import {assertPublicSource, pinnedBlob, repositoryTree} from './paper2plugin/github-snapshot.js'
import {manifestPaths, selectRepoCommand, safeRepoPath} from './paper2plugin/repo-manifests.js'
import {parseGithubLocator} from '../../core/installer/engine/github.js'
import type {SearchEntry} from '../search/search-cli.js'
import {probeGitHubRepoReadOnly, type GitHubRepoProbe} from './paper2plugin/literature.js'
import {workflowHttpGet} from '../../core/shared/workflow-http.js'
import {loadSettings} from '../metaharness/settings.js'
import {checkExistingEntries} from './entry-add-existing.js'
import {automaticCompositionReport} from './entry-compose.js'
import type {EntryAddDraft} from './entry-add-draft.js'

import {mechanismMaterials,type RuleSupplement} from './paper2plugin/case-source.js'
export const defaultPaperQuery = '从文档提取可复用的运行机制：执行编排、上下文与记忆、权限治理、评价反馈'
export interface PaperInput {
  deriveFromMaterials?: true
  ruleSupplement?: RuleSupplement
  reviewRequirements?: true
  mode?: 'mechanisms'; targetType?: 'dsh-plugin' | 'skill' | 'cli' | 'auto'; reviseTarget?: string; linkedProbes?: GitHubRepoProbe[]; reviseRole?: MechanismName
  harness?: EntryHarness; materials: PaperMaterial[]; module?: string; tests?: string; checks?: string
  repositoryProbe?: GitHubRepoProbe; offline?: true; generatePlugin?: true; literatureQuery?: string
}

// A selector belongs to one revision. Reopen the frozen paper as a whole
// unless this request explicitly selects a target in the previous plan.
export function autoRevisionPaper(parent:PaperInput,target?:string):PaperInput {
  assert(parent.targetType==='auto','auto paper required')
  const {reviseTarget:_previous,reviewRequirements:_reviewed,...paper}=parent
  return target===undefined ? paper : {...paper,reviseTarget:target}
}

export function isPaperPluginDraft(draft: EntryAddDraft): boolean {
  const receipt = draft.receipt as {entries?: Array<{type?: string; route?: string}>; reuseEntryIds?: string[]} | undefined
  return Boolean(draft.paper && Array.isArray(receipt?.entries) && receipt.entries.length && !receipt.reuseEntryIds?.length &&
    receipt.entries.every(entry => entry?.type === 'dsh-plugin' && entry.route === 'paper'))
}

/** 数据：草稿中的冻结论文和可选实现；算法：检查数量、摘要、大小及成对源码，续接不重新读取外部文件。 */
export function parsePaperInput(value: unknown): PaperInput {
  const p = value as PaperInput
  assert(p && typeof p === 'object' && Object.keys(p).every(k => ['mode', 'targetType', 'reviseRole', 'materials', 'module', 'tests', 'checks', 'harness', 'generatePlugin', 'literatureQuery', 'repositoryProbe', 'offline', 'reviseTarget', 'linkedProbes', 'deriveFromMaterials', 'ruleSupplement', 'reviewRequirements'].includes(k)), 'invalid paper input')
  assert(p.targetType === undefined || p.targetType === 'dsh-plugin' || p.targetType === 'skill' || p.targetType === 'cli' || p.targetType === 'auto', 'invalid paper targetType')
  assert(p.reviseRole === undefined || ['orchestration', 'contextMemory', 'permissions', 'evaluationFeedback'].includes(p.reviseRole), 'invalid paper reviseRole')
  assert(p.mode === undefined || p.mode === 'mechanisms' && !p.harness && !p.module && !p.tests && !p.checks && !p.targetType || p.mode === 'mechanisms' && p.targetType === 'dsh-plugin' && !p.harness && !p.module && !p.tests && !p.checks, 'automatic mechanisms cannot combine with explicit role, non-plugin target or implementation')
  if (p.targetType === 'auto') assert(!p.mode && !p.harness && !p.module && !p.tests && !p.checks && !p.generatePlugin && !p.reviseRole, 'auto cannot combine with plugin options')
  assert(p.deriveFromMaterials === undefined || p.targetType === 'auto' && p.deriveFromMaterials === true, 'deriveFromMaterials requires auto')
  if (p.reviseTarget !== undefined) assert(p.targetType === 'auto' && /^[a-z][a-z0-9-]{0,63}$/.test(p.reviseTarget), 'invalid revision target')
  if(p.reviewRequirements!==undefined)assert(p.reviewRequirements===true && p.deriveFromMaterials && p.reviseTarget,
    'source requirement review needs a paper-derived revision target')
  if (p.linkedProbes !== undefined) assert(p.targetType === 'auto' && Array.isArray(p.linkedProbes) && p.linkedProbes.length <= 6, 'invalid linked repository snapshots')
  if (p.harness !== undefined) parseEntryHarness(p.harness)
  assert(Array.isArray(p.materials) && p.materials.length > 0 && p.materials.length <= 6, 'provide one to six papers')
  for (const m of p.materials) assert(m && /^[a-f0-9]{64}$/.test(m.sha256) && typeof m.text === 'string' && m.text.trim() && typeof m.name === 'string' && m.name.trim() && typeof m.source === 'string', 'invalid frozen paper')
  if(p.ruleSupplement!==undefined){
    assert((p.mode==='mechanisms'||p.targetType==='auto'&&p.deriveFromMaterials) && p.ruleSupplement,
      'additional evidence requires a paper-derived mechanism or auto draft')
    mechanismMaterials(p.materials,p.ruleSupplement)
  }
  assert(p.offline === undefined || p.offline === true, 'invalid offline flag')
  for (const probe of [p.repositoryProbe, ...p.linkedProbes ?? [], ...p.materials.map(m => m.repoProbe)]) {
    if (!probe) continue
    assert(probe.repository === 'https://github.com/' + probe.owner + '/' + probe.repo && safeRepoPath(probe.owner) && safeRepoPath(probe.repo)
      && !probe.owner.includes('/') && !probe.repo.includes('/') && (probe.revision === null || /^[a-f0-9]{40}$/.test(probe.revision))
      && (!probe.subdirectory || safeRepoPath(probe.subdirectory)), 'invalid repository snapshot')
    for (const [path, content] of Object.entries({...probe.manifests, ...probe.samples})) {
      assert(safeRepoPath(path) && typeof content === 'string' && intakeHash(content) === probe.reads[path], 'invalid repository file hash')
      assertPublicSource(content)
    }
    if (probe.readme) assertPublicSource(probe.readme)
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

async function frozenRepository(input: PaperInput, target: {owner: string; repo: string; url: string},query='') {
  const frozen = input.repositoryProbe ?? input.materials.find(m => m.repoProbe?.repository.toLowerCase() === target.url.toLowerCase())?.repoProbe
  if (frozen) {
    assert(frozen.repository.toLowerCase() === target.url.toLowerCase(), 'repository does not match the frozen input')
    return frozen
  }
  if (input.offline || process.env.DSH_MED_OFFLINE === '1' || input.materials.some(m => m.source === target.url)) return
  input.repositoryProbe = await probeGitHubRepoReadOnly(target.owner, target.repo, undefined,undefined,{query})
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
  const probe = target && await frozenRepository(input, target,draft.query)
  const gap = (reason: string) => ({route: 'paper', summary: reason, sources: baseSources, missing: [reason],
    input: [{filename: 'repo-probe.json', content: JSON.stringify({candidates, probe}, null, 2)}], usage: null,
    receipt: {entries: [], missing: [reason]}})
  if (!target) return gap('材料包含多个仓库，请明确 owner/repo。' + candidates.map(c => c.url).join(', '))
  if (!probe?.revision) return gap('无法确认仓库的固定提交，请提供可读取的 GitHub 仓库。')
  const incomplete = manifestPaths.filter(path => !probe.reads[path] || ['too-large', 'unavailable'].includes(probe.reads[path]!))
  if (incomplete.length) return gap('仓库清单读取不完整，无法确认全部入口。' + incomplete.join(', '))
  const commands = probeCommands(probe)
  const request=draft.query+' '+draft.feedback.join(' ')
  if(probe.pythonIndex){
    const terms=new Set(request.toLowerCase().match(/[a-z0-9][a-z0-9_.-]*/g))
    const indexed=probe.pythonIndex.entries
    const matches=indexed.filter(row=>terms.has(row.command.toLowerCase())||
      terms.has((row.name??row.path.split('/').at(-1)!).toLowerCase()))
    // An exact match outside the current snapshot remains visible. Never
    // let an incomplete working set turn an ambiguous index into a match.
    const pending=matches.filter(row=>!row.frozen)
    if(pending.length || matches.length>1 || !matches.length && indexed.length>1 && commands.length<=1){
      const choices=matches.length?matches:indexed
      const examples=choices.slice(0,5).map(row=>{
        const path=[probe.subdirectory,row.path].filter(Boolean).join('/').split('/').map(encodeURIComponent).join('/')
        return (row.name??row.path.split('/').at(-1))+' '+probe.repository+'/blob/'+probe.revision+'/'+path
      })
      return gap('请按完整 Python 索引明确入口及固定文件。可选项 '+choices.length+' 个，示例 '+examples.join('；')+
        '。完整索引见 repo-probe.json。对未冻结的项，可直接用其固定文件地址和入口名创建。')
    }
  }
  const selected = selectRepoCommand(commands, request)
  if (!selected) {
    if (commands.length) {
      return gap('请明确选择已声明的命令。' + commands.slice(0,48).map(c => c.bin + ' (' + (c.python ? c.python.path+' '+(c.python.name ?? '__main__') : c.kind) + ')').join(', ')+(commands.length>48?'。完整命令见 repo-probe.json。':''))
    }
    const kinds = probe.componentKinds
    if (kinds?.detectedTypes.length) {
      const hint = kinds.detectedTypes.includes('skill') ? '--type skill'
        : kinds.detectedTypes.includes('mcp') ? '--type auto'
        : kinds.detectedTypes.includes('dsh-plugin') ? '--type dsh-plugin'
        : '--type auto'
      return gap(`固定提交未声明可确认的 CLI 命令；检测到非 CLI 组件信号：${kinds.detectedTypes.join(', ')}（推荐 ${hint}）。`)
    }
    return gap(probe.pythonScanIssue ?? '固定提交未声明可确认的 CLI 命令。')
  }
  const binName = selected.bin
  const {loadSearchSnapshot} = await import('../search/search-cli.js')
  const snapshot = await loadSearchSnapshot()
  const selections = new Map(snapshot.registry?.implementations.map(i => [i.id, i.selection]))
  // The generated adapter includes its signature, pinned file digests and
  // startup contract. A matching binary at the same revision can belong to
  // a different entry or to an earlier, incomplete source closure.
  let frozen:ReturnType<typeof pinnedCliReport>|undefined
  if (selected.kind==='python-adapter') {
    try {frozen=pinnedCliReport(draft,input,probe,selected)} catch (error) {return gap((error as Error).message)}
  }
  const expected=frozen && userEntryId('cli',frozen.receipt.entries[0]!.stable_id)
  const eligible=expected?snapshot.entries.filter(e=>e.id===expected):snapshot.entries
  const existing = matchingRepoCli(eligible, selections, probe, binName)
  if (existing) {
    await snapshot.assertCurrent()
    return {...await automaticCompositionReport(draft.query, {entryIds: [existing.id], summary: '复用同版本同命令的正式 CLI ' + existing.id, actions: ['复用 ' + binName]}), usage: null}
  }
  if (frozen) return frozen
  try {return pinnedCliReport(draft, input, probe, selected)} catch (error) {return gap((error as Error).message)}
}

export function pinnedCliReport(draft: EntryAddDraft, input: PaperInput, probe: GitHubRepoProbe, selected: import('./paper2plugin/repo-manifests.js').RepoCommand, requiredResources?: RequiredResource[],inputDataset?:import('./paper2plugin/python-input-data.js').InputDataset) {
  const resources = resourceFields(requiredResources)
  assert(!inputDataset||selected.kind==='python-adapter'&&!requiredResources?.length,'dataset argument binding conflicts with installation resources')
  const refs = requiredResources?.filter(r => r.required).map(r => r.configRef)
  assert(probe.revision && probeCommands(probe).some(c => snapshotDigest(c) === snapshotDigest(selected)), 'missing pinned command')
  const target = probe, binName = selected.bin
  const baseSources = input.materials.map(m => ({kind: 'paper' as const, title: m.name, url: paperMaterialSource(m)}))
  if (selected.kind==='python-adapter') {
    const python=selected.python!
    const source=probe.samples[python.path]!
    const project=probe.pythonProjects?.projects[python.path]
    const modules=project?.files.filter(f=>f.path!==project.entry).map(f=>[f.path,probe.pythonProjects!.sources[f.path]!])
    const argumentAdapters=pythonArgumentAdapters(python)
    const spec={repository:probe.repository,revision:probe.revision,directory:probe.subdirectory,bin:binName,python,
      ...(inputDataset?{inputDataset}:{}),
      ...(argumentAdapters?{argumentAdapters}:{}),
      ...(project?{project}:{})}
    const stableId='paper-python:'+snapshotDigest({spec,...resources})
    const origin={repository:probe.repository,revision:probe.revision}
    const args=python.method?.kind==='instance' ? ' --json {"init":{...},"args":{...}}' : python.name ? ' --json <JSON 对象>' : ' --help'
    const collections=argumentAdapters?.filter(a=>'collection' in a)
    const formats=(collections?.length?'。用 JSON 数组传入集合参数 '+collections.map(a=>a.path).join('、'):'')+
      (argumentAdapters??[]).flatMap(a=>'nativeType' in a?['。'+a.path+(a.nativeType==='pathlib.Path'?
        ' 使用工作目录内已有的相对路径':' 传入非空 JSON 对象数组，列名一致')]:[]).join('')+
      (returnsRecords(python)?'。result 按行输出 JSON 对象数组':'')+
      (python.resultModel?'。result 为 JSON 对象，字段为 '+python.resultModel.fields.map(f=>f.name+' ('+f.annotation+')').join('、'):'')
    const data=inputDataset?'。每次调用通过 '+inputDataset.arguments.join('、')+' 提供 '+inputDataset.name:''
    const description=(binName+args+formats+data+' · '+python.signature+' '+python.description).slice(0,1000)
    const capability={domain:'unclassified',subdomain:'unclassified',task:python.description || python.name || binName,
      inputs:pythonInputs(python).map(p=>({type:pythonInputAnnotation(p.path,p.annotation,argumentAdapters) || 'unknown',format:p.path})),
      outputs:python.returns ? [{type:returnsRecords(python)?'list[dict]':python.returns}]:[],database:[]}
    const tables=project?.files.filter(f=>f.path.endsWith('.json')).map(f=>f.path) ?? []
    const note=project ? '。共 '+(project.files.length-tables.length)+' 个源码文件'+
      (tables.length?'。另含已固定摘要的标签表 '+tables.join('、'):'')+
      (project.missing.length ? '，仍缺 '+project.missing.join('、') : '')+
      (project.startupDirectories?.length ? '。启动时只允许这些声明的目录保持为空 '+project.startupDirectories.join('、') : '')+
      (project.startupLogDirectories?.length ? '。每次调用只在临时副本中记录日志，退出时清理 '+project.startupLogDirectories.join('、') : '')+
      (project.importSelection?'。新适配器保留上游源码和模块加载，仅在临时副本中略去缺失且未引用的导入名 '+
        project.importSelection.omitted.join('、')+'（'+project.importSelection.caller+'#L'+project.importSelection.line+
        '，来自 '+project.importSelection.provider+'）。适配后文件 SHA-256 '+project.importSelection.sha256:'')+
      (project.functionPrefix&&python.name===project.functionPrefix.name ?
        project.functionPrefix.importLine?
        '。保留完整源码和原依赖。输入文件在第 '+project.functionPrefix.inputLine+' 行读取，启动只加载第 '+
        project.functionPrefix.importLine+' 至 '+project.functionPrefix.lastLine+' 行的导入与函数。需独立输入输出检查。':
        '。保留完整源码和原依赖，启动时执行文件开头至独立函数末行 '+project.functionPrefix.lastLine+
        '，跳过第 '+project.functionPrefix.inputLine+' 行起的批量读入任务' : '')+
      (python.name!==null && project.importOutputDirectories?.length ? '。导入函数时在临时工作区准备输出目录，实际调用前恢复原工作目录 '+project.importOutputDirectories.join('、') : '')+
      (python.name!==null && project.importArgumentReaders?.length ? '。依赖模块在导入时解析命令行，适配器隔离调用参数 '+project.importArgumentReaders.join('、') : '')+
      (project.guardedMissing?.length ? '。以下导入有回退分支，需核对实际功能范围 '+project.guardedMissing.join('、') : '')+
      (project.dependencies?.some(d=>d.bytecodePath) ? '。只找到字节码缓存 '+project.dependencies.flatMap(d=>d.bytecodePath?[d.bytecodePath]:[]).join('、') : '')+
      (project.dependencies?.some(d=>d.cythonSourcePath) ? '。需核对同名 Cython 扩展的构建与安装 '+project.dependencies.flatMap(d=>d.cythonSourcePath?[d.cythonSourcePath]:[]).join('、') : '')+
      (project.dependencies?.length ? '。直接导入 '+(project.dependencies.filter(d=>d.scope==='direct')
        .map(d=>d.declaration?.requirement ?? d.module).slice(0,16).join('、') || '无') : '') : ''
    const uses=probe.pythonIndex?.entries.find(e=>e.command===binName && e.frozen)?.inputCalls
    const review=uses?.length?'。请核对 JSON 能否满足以下必填参数的调用或属性读取要求 '+
      uses.map(u=>pythonInputUse(u)+' @ L'+u.line+(u.nested?'（嵌套分支）':'')).join('、'):''
    return {route:'paper',summary:'已冻结 Python 入口 '+python.path+' · '+binName+args+formats+note+review+'。审阅后验收会运行源码，请核对依赖和副作用。',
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

async function tryImportPinnedSkill(draft: EntryAddDraft, input: PaperInput, probe: GitHubRepoProbe | undefined) {
  if (draft.parentDraftId || draft.feedback.length || !probe?.repository || !probe.revision) return undefined
  if (input.offline || process.env.DSH_MED_OFFLINE === '1') return undefined
  const tree = await repositoryTree(probe.repository, probe.revision, workflowHttpGet)
  const prefix = probe.subdirectory ? probe.subdirectory + '/' : ''
  const ignored = /(?:^|\/)(?:\.git|node_modules|tests?)\//i
  const skillBlobs = tree.tree.filter(row =>
    row.type === 'blob' && ['100644', '100755'].includes(row.mode) && row.sha &&
    (row.path === 'SKILL.md' || row.path.endsWith('/SKILL.md')) &&
    (!prefix || row.path === prefix + 'SKILL.md' || row.path.startsWith(prefix)) &&
    !ignored.test(row.path) && (row.size === undefined || row.size <= 400_000),
  )
  if (!skillBlobs.length) return undefined
  const slug = draft.query.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const selected = skillBlobs.length === 1
    ? skillBlobs[0]!
    : skillBlobs.find(row => {
        const dir = row.path === 'SKILL.md' ? probe.repo : row.path.slice(0, -'/SKILL.md'.length).split('/').at(-1)!
        const dirSlug = dir.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
        return dirSlug === slug || (slug.length > 0 && dirSlug === slug.replace(/-skills?$/, ''))
      })
  if (!selected) return undefined
  assert(safeRepoPath(selected.path), 'unsafe SKILL.md path')
  const skillDir = selected.path === 'SKILL.md' ? '' : selected.path.slice(0, -'/SKILL.md'.length)
  const dirName = skillDir ? skillDir.split('/').at(-1)! : probe.repo
  const rawUrl = `https://raw.githubusercontent.com/${probe.owner}/${probe.repo}/${probe.revision}/${selected.path}`
  const bytes = await pinnedBlob(selected.sha!, async () => {
    const res = await workflowHttpGet(rawUrl, AbortSignal.timeout(10000))
    assert(res.status === 200, 'HTTP ' + res.status)
    return res.bytes
  })
  assert(bytes.length <= 400_000, 'SKILL.md exceeds 400 KiB')
  const rawText = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes)
  const normalized = normalizeSkillManifest(rawText, dirName)
  const manifest = readGeneratedSkillManifest(normalized.content)
  const locator = 'github:' + probe.owner + '/' + probe.repo + (skillDir ? '?path=' + encodeURIComponent(skillDir) : '') + '#' + probe.revision
  const parsed = parseGithubLocator(locator)
  assert(parsed && (parsed.subpath ?? '') === skillDir, '现有安装器无法绑定该 Skill 目录。' + (skillDir || '.'))
  const description = manifest.description.slice(0, 1000)
  const evidence = {materials: input.materials, targetType: 'skill', importedFrom: selected.path, repository: probe.repository, revision: probe.revision, skillDir, limitations: ['从固定提交导入上游 SKILL.md（未调用生成模型）；安装与独立 checks 验收仍按正式流程执行。']}
  const files = [{filename: 'SKILL.md', content: normalized.content}, {filename: 'paper.json', content: JSON.stringify(evidence, null, 2)}]
  const stableId = 'paper-skill:' + snapshotDigest({repository: probe.repository.toLowerCase(), revision: probe.revision, skillDir, name: manifest.name})
  const entryId = userEntryId('skill', stableId)
  const componentId = 'user:' + snapshotDigest(stableId).slice(0, 24)
  return {
    route: 'paper',
    summary: `已钉死 ${probe.repository}@${probe.revision.slice(0, 12)} 并导入上游 Skill ${manifest.name}（${selected.path}）。`,
    sources: [...input.materials.map(m => ({kind: 'paper' as const, title: m.name, url: paperMaterialSource(m)})), {kind: 'repository' as const, title: probe.owner + '/' + probe.repo, url: probe.repository, revision: probe.revision}],
    missing: [],
    input: files,
    usage: null,
    receipt: {
      entries: [{
        schema_version: 1, id: entryId, stable_id: stableId, type: 'skill', provider: 'skill:user/added',
        name: manifest.name, description, component_id: componentId, source_name: manifest.name, selection: skillDir || manifest.name,
        source: {repository: probe.repository, revision: probe.revision},
        evidence: [`Pinned upstream commit: ${probe.revision}`, `Imported upstream manifest: ${selected.path}`],
        categories: ['paper-derived', 'skill', 'pinned-import'],
        trust: 'candidate',
        install: {
          source: locator,
          installability: 'ready',
          verification: 'unverified',
          requires_allow_unreviewed: true,
        },
        limitations: evidence.limitations,
      }],
      missing: [],
    },
  }
}

async function researchPaperSkill(draft: EntryAddDraft, input: PaperInput) {
  const repoCandidates = extractCandidateGitHubRepos(input.materials)
  const probe = repoCandidates.length === 1 && repoCandidates[0] ? await frozenRepository(input,repoCandidates[0],draft.query) : undefined
  const imported = await tryImportPinnedSkill(draft, input, probe).catch(() => undefined)
  if (imported) return imported
  const settings = await loadSettings()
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
    const reply = await callDshAuthor('4-04',prompt,settings)
    usage = reply.usage
    try {
      const raw = extractJsonObject(reply.content)
      assert(typeof raw.name === 'string' && raw.name.trim(), 'skill name must be a nonempty string')
      assert(typeof raw.description === 'string' && raw.description.trim() && raw.description.length <= 500, 'invalid skill description')
      assert(typeof raw.skillMd === 'string' && raw.skillMd.trim() && raw.skillMd.length <= 400000, 'invalid SKILL.md')
      limitations = normalizeLimitations(raw.limitations)
      const manifest = readGeneratedSkillManifest(raw.skillMd, {name: raw.name, description: raw.description})
      name = manifest.name
      description = manifest.description
      skillMd = raw.skillMd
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
    const prefix = context.targetSpec ? context.targetSpec.id + '.' : ''
    const latest=parent&&context.targetSpec?.mechanism&&draft.feedback.length?
      await (await import('./paper2plugin/repair.js')).reviewedFailedPluginRevision(parent,context.targetSpec.id):undefined
    const reviewed=latest&&latest.unavailable!==true?latest:undefined
    const module = reviewed?.plugin ?? files.find(f => f?.filename === prefix + 'index.mjs')?.content ?? input.module
    const tests = reviewed?.tests ?? files.find(f => f?.filename === prefix + 'tests.mjs')?.content ?? input.tests
    const prior = module!==undefined && tests!==undefined && context.targetSpec?.mechanism && parent &&
      draft.feedback.length ? {plugin:module,tests} : undefined
    const compose = (retry?:PluginPromptContext['retry'])=>paperPluginPrompt(query,input.materials,input.harness,undefined,{
      ...(retry?{retry}:{}),
      ...context, feedback:draft.feedback, pairedTestsRequired:paired, reuseCandidates:candidates,
      priorDraft:reviewed ? {previousRepair:reviewed.summary} : module === undefined || tests === undefined ? null : {
        module:module.slice(0,65000),tests:tests.slice(0,65000),
        ...(latest&&'unavailable' in latest?{previousRepairUnavailable:true}:{})},
    })
    const settings = await loadSettings()
    let prompt = compose(), parsed: {description: string; plugin: string; tests: string; limitations: string[]} | undefined
    let previous: typeof result | undefined=reviewed, recoverable: {candidate: typeof result; issue: PluginPrecheckError} | undefined
    const maxAttempts = 5
    let baselineIssue:string|undefined
    let baselineLines:ReturnType<typeof diagnosedLines>
    let editLimits:{plugin:number;tests:number}|undefined
    let rejected=0,completeSource=false
    const priorAttempts:{attempt:number;outputMode:string;retained:boolean;error:string}[]=[]
    const updateEditContext=(locations?:Record<string,string>)=>{
      if(!previous)return
      const pluginEdits=referenceEditPlan(previous.plugin,'index.mjs'),testEdits=referenceEditPlan(previous.tests,'tests.mjs')
      editLimits={plugin:pluginEdits.limit,tests:testEdits.limit}
      baselineLines=diagnosedLines(locations,previous.plugin,previous.tests,[...pluginEdits.refs,...testEdits.refs])
    }
    const revisionPrompt=(diagnostic:string,error?:unknown,candidate?:typeof result,replyExcerpt?:string)=>compose({
      completeSource,...(previous ? {artifacts:{
        pluginMjs:pluginSourceLines(previous.plugin,'index.mjs'), testsMjs:pluginSourceLines(previous.tests,'tests.mjs'),
        description:previous.description, limitations:previous.limitations,
      }} : {}), validation:{error:diagnostic, diagnosedLines:baselineLines, editLimits,
        ...(priorAttempts.length?{priorAttempts}:{}),
        ...(replyExcerpt?{previousReplyExcerpt:replyExcerpt}:{}),
        spellingHints:previous && spellingHints(previous.plugin,previous.tests),
        hostNotifications:previous && hostNotificationIssues(previous.plugin),
        ...(error instanceof EditAnchorError && error.excerpts.length ? {editLocations:error.excerpts}:{}),
        ...(candidate!==previous && baselineIssue && baselineIssue!==diagnostic ? {unresolved:baselineIssue} : {})},
    })
    // Preserve the best actual precheck stage of a reviewed derivative.
    // A new source proposal still gets the ordinary edit opportunities,
    // but a locally runnable artifact cannot be replaced by one with a
    // more fundamental precheck failure.
    let priorPrecheck:PluginPrecheckError|null|undefined
    if(reviewed){
      priorPrecheck=null
      try {await precheckGeneratedPlugin(reviewed.plugin,reviewed.tests,input.harness,paired)}
      catch(error){
        if(!(error instanceof PluginPrecheckError))throw error
        priorPrecheck=error
      }
      baselineIssue=redactInstallDiagnostic(priorPrecheck?.message??reviewed.summary.failure).slice(0,3000)
      updateEditContext(priorPrecheck?currentSourceLines(priorPrecheck.message.split('\n'),reviewed.plugin,reviewed.tests):undefined)
      prompt=revisionPrompt(baselineIssue)
    }
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const outputMode=completeSource?'complete-source':previous?'edits':'json'
      let reply:Awaited<ReturnType<typeof callDshAuthor>>|undefined
      let candidate: typeof result | undefined
      try {
        reply=await callDshAuthor('4-05',prompt,settings)
        usage = reply.usage
        const raw=completeSource&&reply.content.trimStart().startsWith('<answer')?
          readCompletePluginProposal(reply.content,true,'generation'):extractJsonObject(reply.content)
        if (raw.reuseEntryId !== undefined) {
          assert(check && candidates.some(e => e.id === raw.reuseEntryId) && typeof raw.reason === 'string' && raw.reason.trim(), 'reuse must name an actual searched Entry')
          await check.assertCurrent()
          return {...await automaticCompositionReport(query, {entryIds: [String(raw.reuseEntryId)], summary: String(raw.reason), actions: [String(raw.reason)]}), usage}
        }
        assert(Object.keys(raw).every(k => ['description', 'plugin', 'tests', 'limitations'].includes(k)), 'invalid paper generation result')
        if(completeSource)assert(typeof raw.plugin==='string'&&typeof raw.tests==='string',
          'return both complete ESM modules in the current complete-source output blocks')
        const shaped = {
          description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 2000) : raw.description,
          plugin: previous ? repairedModule(previous.plugin,raw.plugin,'index.mjs') : raw.plugin,
          tests: previous ? repairedModule(previous.tests,raw.tests,'tests.mjs') : raw.tests,
          limitations: normalizeLimitations(raw.limitations),
        } as {description: string; plugin: string; tests: string; limitations: string[]}
        for (const key of ['description', 'plugin', 'tests'] as const) assert(typeof shaped[key] === 'string' && shaped[key].trim() && shaped[key].length <= (key === 'description' ? 2000 : 600000), 'invalid generated ' + key)
        if (previous) requirePluginChange(previous,shaped)
        if (prior) {
          try {requirePluginChange(prior,shaped)}
          catch (error) {
            if (!(error instanceof assert.AssertionError)) throw error
            // Supply the real source as an edit base even if the first
            // proposal was only a duplicate with another writer header.
            previous??={...shaped,...prior}
            throw new Error('原稿实现与自测均未发生代码变化。请按本次反馈核对目标的实际执行路径，修正产生问题的语句并核对相应断言。仅改注释、文件头、排版或说明无效。')
          }
        }
        candidate = shaped
        await precheckGeneratedPlugin(candidate.plugin, candidate.tests, input.harness, paired)
        parsed = candidate
        break
      } catch (error) {
        // A provider interruption is not a proposal. Only a completed
        // but truncated response can use the next authoring opportunity.
        if(!reply&&!(error instanceof DshTaskInterruption&&error.truncated))throw error
        // A revision is based only on the supplied modules, never on an
        // invalid patch. Keep a nonfatal draft if later proposals regress.
        const diagnostic = reply ? redactInstallDiagnostic(String(error)).slice(0,3000) :
          '输出达到长度上限。保持原契约，优先修复最早的错误，删去重复分支、解释性注释和无用代码。'
        const accepted = candidate && error instanceof PluginPrecheckError && error.canReplace(recoverable?.issue) &&
          (priorPrecheck===undefined || priorPrecheck!==null && (priorPrecheck.fatal || error.canReplace(priorPrecheck)))
        if (accepted && candidate) recoverable = {candidate,issue:error}
        if (attempt === maxAttempts - 1) {
          if (!recoverable) throw error
          parsed = recoverable.candidate
          precheckWarning = recoverable.issue.message.replace(/[\u0000-\u001f]/g, ' ').slice(0,1200)
          break
        }
        if (candidate && (accepted || !reviewed && !recoverable)) {
          previous = candidate
          baselineIssue = diagnostic
          const locations=error instanceof PluginPrecheckError ?
            error.phase==='tests' && error.message.startsWith('pre-freeze unit test failed') ?
              failingSourceLines(error.message,previous.plugin,previous.tests,1) :
              currentSourceLines(error.message.split('\n'),previous.plugin,previous.tests) :
            undefined
          updateEditContext(locations)
        }
        const retained=Boolean(candidate&&previous===candidate)
        priorAttempts.push({attempt:attempt+1,outputMode,retained,error:diagnostic.slice(0,400)})
        // Two invalid envelopes can also precede the first usable draft.
        // The output format changes inside the same five-attempt budget.
        rejected=retained||!reply&&previous?0:rejected+1
        completeSource=rejected>=2
        if(previous && !editLimits)updateEditContext()
        prompt=revisionPrompt(diagnostic,error,candidate,
          candidate||!reply?undefined:redactInstallDiagnostic(reply.content))
      }
    }
    result = parsed!
  }
  result = {...result, limitations: normalizeLimitations(result.limitations)}
  for (const key of ['description', 'plugin', 'tests'] as const) assert(typeof result[key] === 'string' && result[key].trim() && result[key].length <= (key === 'description' ? 2000 : 600000), 'invalid generated ' + key)
  assert(Array.isArray(result.limitations) && result.limitations.length <= 30 && result.limitations.every(s => typeof s === 'string' && s.length <= 2000), 'invalid generated limitations')
  const resources = resourceFields(context.targetSpec?.requiredResources)
  // A failed local precheck belongs to the draft, outside the portable files and their digest.
  const evidence = {materials: input.materials, limitations: result.limitations, ...resources,
    ...(context.targetSpec?.mechanism ? {mechanism:context.targetSpec.mechanism, evidence:context.targetSpec.evidence} : {}), ...(input.harness ? {harness: input.harness} : {}), ...(input.literatureQuery ? {literatureQuery: input.literatureQuery} : {})}
  const files = [{filename: 'index.mjs', content: pluginFile(result.plugin)}, {filename: 'tests.mjs', content: pluginFile(result.tests)}, {filename: 'paper.json', content: JSON.stringify(evidence, null, 2)}]
  if (input.checks) files.push({filename: 'checks.mjs', content: input.checks})
  const stableId = 'paper-plugin:' + snapshotDigest({query, files})
  return {route: 'paper', summary: result.description + (precheckWarning ? '。预检警告 ' + precheckWarning : ''), sources: input.materials.map(m => ({kind: 'paper', title: m.name, url: paperMaterialSource(m)})), missing: [], input: files, usage,
    ...(paired && precheckWarning ? {precheckWarning} : {}),
    receipt: {entries: [{stable_id: stableId, type: 'dsh-plugin', ...resources, ...(input.harness ? {harness: input.harness} : {}), name: result.description.slice(0, 500), description: result.description, route: 'paper', source: {}, tags: ['paper-derived', ...(input.harness ? [input.harness.role] : [])], limitations: result.limitations}], missing: []}}
}
