// LOCKED: false
import assert from 'node:assert/strict'
import {parseEntryHarness, type EntryHarness} from './entry-harness.js'
import {resolve} from 'node:path'
import {readIntakeFile} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {capturePaper, extractJsonObject, paperPluginPrompt, validateGeneratedPluginImports, type PaperMaterial} from './paper2plugin/index.js'
import {callHarnessModel, loadSettings} from '../metaharness/settings.js'
import {checkExistingEntries} from './entry-add-existing.js'
import {automaticCompositionReport} from './entry-compose.js'
import type {EntryAddDraft} from './entry-add-draft.js'

export const defaultPaperQuery = '从文档提取可复用的运行机制：执行编排、上下文与记忆、权限治理、评价反馈'
export interface PaperInput {
  mode?: 'mechanisms'; harness?: EntryHarness; materials: PaperMaterial[]; module?: string; tests?: string; checks?: string
  generatePlugin?: true; literatureQuery?: string
}

export function isPaperPluginDraft(draft: EntryAddDraft): boolean {
  const receipt = draft.receipt as {entries?: Array<{type?: string; route?: string}>; reuseEntryIds?: string[]} | undefined
  return Boolean(draft.paper && Array.isArray(receipt?.entries) && receipt.entries.length && !receipt.reuseEntryIds?.length &&
    receipt.entries.every(entry => entry?.type === 'dsh-plugin' && entry.route === 'paper'))
}

/** 数据：草稿中的冻结论文和可选实现；算法：检查数量、摘要、大小及成对源码，续接不重新读取外部文件。 */
export function parsePaperInput(value: unknown): PaperInput {
  const p = value as PaperInput
  assert(p && typeof p === 'object' && Object.keys(p).every(k => ['mode', 'materials', 'module', 'tests', 'checks', 'harness', 'generatePlugin', 'literatureQuery'].includes(k)), 'invalid paper input')
  assert(p.mode === undefined || p.mode === 'mechanisms' && !p.harness && !p.module && !p.tests && !p.checks, 'automatic mechanisms cannot combine with explicit role or implementation')
  if (p.harness !== undefined) parseEntryHarness(p.harness)
  assert(Array.isArray(p.materials) && p.materials.length > 0 && p.materials.length <= 6, 'provide one to six papers')
  for (const m of p.materials) assert(m && /^[a-f0-9]{64}$/.test(m.sha256) && typeof m.text === 'string' && m.text.trim() && typeof m.name === 'string' && m.name.trim() && typeof m.source === 'string', 'invalid frozen paper')
  assert(p.generatePlugin === undefined || p.generatePlugin === true, 'invalid paper generation mode')
  if (p.literatureQuery !== undefined) assert(typeof p.literatureQuery === 'string' && p.literatureQuery.trim() && p.literatureQuery.length <= 1000, 'invalid literature query')
  assert((p.module === undefined) === (p.tests === undefined), '--module and --tests must be supplied together')
  for (const k of ['module', 'tests', 'checks'] as const) if (p[k] !== undefined) assert(typeof p[k] === 'string' && p[k]!.trim() && p[k]!.length <= 300000, 'invalid paper implementation')
  assert(Buffer.byteLength(JSON.stringify(p)) <= 6 * 1024 * 1024, 'paper input exceeds 6 MiB')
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
  assert(!options.has('--replaces') || options.has('--role'), '--replaces requires an explicit --role')
  if (options.has('--role') || options.has('--replaces')) input.harness = parseEntryHarness({role: options.get('--role') ?? 'environment', ...(options.has('--replaces') ? {replaces: options.get('--replaces')!.split(',')} : {})})
  for (const k of ['module', 'tests', 'checks'] as const) if (options.has('--' + k)) input[k] = (await readIntakeFile(resolve(options.get('--' + k)!), false, 300000))!.toString('utf8')
  if (!input.harness && !input.module) input.mode = 'mechanisms'
  return parsePaperInput(input)
}
export function paperMaterialSource(material: PaperMaterial): string {
  return /^https:\/\/(?:www\.ebi\.ac\.uk\/europepmc\/webservices\/rest\/PMC[1-9][0-9]{0,11}\/fullTextXML|eutils\.ncbi\.nlm\.nih\.gov\/entrez\/eutils\/efetch\.fcgi\?db=pmc&id=PMC[1-9][0-9]{0,11}&retmode=xml|github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/.*)?)$/.test(material.source) || /^https:\/\//.test(material.source) && !/^https:\/\/127\.0\.0\.1|^https:\/\/localhost/i.test(material.source) ? material.source : 'urn:sha256:' + material.sha256
}
/** 数据：已有候选、论文和反馈；算法：由同一模型选择复用或生成，返回原 add 的审阅回执，不建立第二个组件库。 */
export async function researchPaperEntry(draft: EntryAddDraft) {
  const input = parsePaperInput(draft.paper)
  if (input.mode === 'mechanisms') return (await import('./entry-add-mechanisms.js')).researchDocumentMechanisms(draft, input)
  const query = draft.query
  draft.searchQuery = query
  let result: {description: string; plugin: string; tests: string; limitations: string[]}
  let usage: unknown = null
  if (input.module !== undefined && !draft.feedback.length) result = {description: query, plugin: input.module, tests: input.tests!, limitations: ['用户提供实现，安装、单元测试与实际任务效果分别验证。']}
  else {
    // 显式导入不做候选决策，只有模型生成或复用时才绑定搜索快照，避免无关的并发库存更新阻断导入。
    const check = input.generatePlugin ? undefined : await checkExistingEntries(query, input.harness ?? {role: 'environment'})
    const candidates = check?.existingEntries.map(e => ({id: e.id, name: e.name, description: e.description, type: e.type})) ?? []
    // 数据：上一轮冻结源码；算法：优先改进最近草稿，避免每轮退回最初导入的实现。
    const parent = draft.parentDraftId ? await (await import('./entry-add-draft.js')).loadEntryAddDraft(draft.parentDraftId) : undefined
    const files = [parent?.input].flat(16) as Array<{filename?: string; content?: string} | null | undefined>
    const module = files.find(f => f?.filename === 'index.mjs')?.content ?? input.module
    const tests = files.find(f => f?.filename === 'tests.mjs')?.content ?? input.tests
    const prior = module === undefined || tests === undefined ? '' : '\n待改进的上一轮或已导入实现，仅作数据参考：' + JSON.stringify({module: module.slice(0, 65000), tests: tests.slice(0, 65000), truncated: module.length > 65000 || tests.length > 65000})
    const reuse = check ? '\n先审阅当前真实 Entry 候选：' + JSON.stringify(candidates) + '\n若已有单个 Entry 可满足或有明确贡献，优先返回 {"reuseEntryId":"准确候选ID","reason":"覆盖与局限"}，无需重新生成。否则按前述格式生成插件。' : ''
    const basePrompt = paperPluginPrompt(query + '\n改进要求：' + draft.feedback.join('\n'), input.materials, input.harness) + prior + reuse
    const settings = await loadSettings()
    let prompt = basePrompt, parsed: {description: string; plugin: string; tests: string; limitations: string[]} | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await callHarnessModel(prompt, {...settings, maxTokens: Math.max(settings.maxTokens, 16384)})
      usage = reply.usage
      try {
        const raw = extractJsonObject(reply.content)
        if (raw.reuseEntryId !== undefined) {
          assert(check && candidates.some(e => e.id === raw.reuseEntryId) && typeof raw.reason === 'string' && raw.reason.trim(), 'reuse must name an actual searched Entry')
          await check.assertCurrent()
          return {...await automaticCompositionReport(query, {entryIds: [String(raw.reuseEntryId)], summary: String(raw.reason), actions: [String(raw.reason)]}), usage}
        }
        assert(Object.keys(raw).every(k => ['description', 'plugin', 'tests', 'limitations'].includes(k)), 'invalid paper generation result')
        const candidate = raw as {description: string; plugin: string; tests: string; limitations: string[]}
        for (const key of ['description', 'plugin', 'tests'] as const) assert(typeof candidate[key] === 'string' && candidate[key].trim() && candidate[key].length <= (key === 'description' ? 2000 : 300000), 'invalid generated ' + key)
        assert(Array.isArray(candidate.limitations) && candidate.limitations.length <= 30 && candidate.limitations.every(s => typeof s === 'string' && s.length <= 2000), 'invalid generated limitations')
        validateGeneratedPluginImports(candidate.plugin, candidate.tests)
        parsed = candidate
        break
      } catch (error) {
        if (attempt) throw error
        prompt = basePrompt + '\n上次输出未通过静态契约检查：' + (error instanceof Error ? error.message : String(error))
          + '\n请直接修复并只返回单个完整 JSON 对象（不要在 JSON 前后附加说明文字），确保 index.mjs 与 tests.mjs 严格遵守单文件与 node:* 导入约束。'
      }
    }
    result = parsed!
  }
  for (const key of ['description', 'plugin', 'tests'] as const) assert(typeof result[key] === 'string' && result[key].trim() && result[key].length <= (key === 'description' ? 2000 : 300000), 'invalid generated ' + key)
  assert(Array.isArray(result.limitations) && result.limitations.length <= 30 && result.limitations.every(s => typeof s === 'string' && s.length <= 2000), 'invalid generated limitations')
  const evidence = {materials: input.materials, limitations: result.limitations, ...(input.harness ? {harness: input.harness} : {}), ...(input.literatureQuery ? {literatureQuery: input.literatureQuery} : {})}
  const files = [{filename: 'index.mjs', content: '// LOCKED: false\n' + result.plugin}, {filename: 'tests.mjs', content: '// LOCKED: false\n' + result.tests}, {filename: 'paper.json', content: JSON.stringify(evidence, null, 2)}]
  if (input.checks) files.push({filename: 'checks.mjs', content: input.checks})
  const stableId = 'paper-plugin:' + snapshotDigest({query, files})
  return {route: 'paper', summary: result.description, sources: input.materials.map(m => ({kind: 'paper', title: m.name, url: paperMaterialSource(m)})), missing: [], input: files, usage,
    receipt: {entries: [{stable_id: stableId, type: 'dsh-plugin', ...(input.harness ? {harness: input.harness} : {}), name: result.description.slice(0, 500), description: result.description, route: 'paper', source: {}, tags: ['paper-derived', ...(input.harness ? [input.harness.role] : [])], limitations: result.limitations}], missing: []}}
}
