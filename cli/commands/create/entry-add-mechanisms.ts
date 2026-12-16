// LOCKED: false
import {paperPrompts} from './paper2plugin/prompt-text.js'
import {section} from './paper2plugin/prompt-section.js'
import assert from 'node:assert/strict'
import {mechanismPlugins, mechanismNames, parseEntryHarness, type MechanismName} from './entry-harness.js'
import {callHarnessModelResilient, extractJsonObject, normalizeLimitations, paperPluginPrompt, PluginPrecheckError, precheckGeneratedPlugin, promptMaterials, type PaperMaterial} from './paper2plugin/index.js'
import {loadSettings, type ModelUsage} from '../metaharness/settings.js'
import {object, text} from '../metaharness/manifest.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {userEntryId} from '../../core/catalog/user-inventory.js'
import {my_logger} from '../../core/shared/my-logger.js'
import type {EntryAddDraft} from './entry-add-draft.js'
import {paperMaterialSource, type PaperInput} from './entry-add-paper.js'

interface MechanismAssessment {
  role: MechanismName; status: 'supported' | 'unsupported'; reason: string; description: string
  evidence: Array<{sha256: string; quote: string}>; replaces: string[]
  hook?: string; state?: string; intervention?: string; observableEffect?: string
}
// Names exposed by the DSH host contract, shared with the analysis prompt.
export const mechanismHooks = ['agents', 'systemPrompt', 'session', 'session/event', 'tools', 'sandboxPolicy', 'permissions', 'userApproval', 'compaction', 'sessions', 'agent', 'step', 'turn', 'tool', 'model', 'prompt', 'permission', 'context', 'messages', 'events']
export function knownHook(hook: string) {
  const name = hook.replace(/^ctx\./, '')
  return /^[\w/-]+(?:\.[\w/-]+)*$/.test(name) && mechanismHooks.some(root => name === root || name.startsWith(root + '.') || name.startsWith(root + '/'))
}

interface DocumentAnalysis {documentType: 'paper' | 'report' | 'product-release' | 'other'; summary: string; mechanisms: MechanismAssessment[]; evidenceDowngrades?: string[]}
export interface MechanismOutcome extends MechanismAssessment {outcome?: 'generated' | 'failed' | 'blocked'; entryId?: string; error?: string; precheckWarning?: string}
export function mechanismProgress(outcomes: MechanismOutcome[]) {
  const planned = outcomes.filter(item => item.status === 'supported' || item.outcome === 'blocked')
  const generated = planned.filter(item => item.outcome === 'generated')
  const blocked = planned.filter(item => item.outcome === 'blocked').length
  return {planned: planned.length, generated: generated.length, warnings: generated.filter(item => item.precheckWarning).length,
    failed: planned.length - generated.length - blocked, blocked}
}

export interface PluginFiles {filename: string; content: string}
/** 数据：JSON 模型响应；算法：提取首个顶层 JSON 对象，拒绝非对象与未知字段。 */
function responseObject(content: string, keys: string[]) {
  return object(extractJsonObject(content), keys)
}
/**
 * 数据：四维分析与模型实际读到的文档；算法：验证唯一角色、逐字引文和合法替换范围，禁止无依据生成。
 * downgradeUnverifiedEvidence=true 时（仅用于修复重试后的最终尝试），无法逐字核对的引文被丢弃；
 * 若某个 supported 维度因此没有任何可核对引文，则只把该维度降级为 unsupported，不再连带丢弃整篇文档。
 */
export function parseDocumentAnalysis(raw: unknown, materials: PaperMaterial[], options: {downgradeUnverifiedEvidence?: boolean} = {}): DocumentAnalysis {
  const row = object(raw, ['documentType', 'summary', 'mechanisms'])
  assert(['paper', 'report', 'product-release', 'other'].includes(String(row.documentType)), 'invalid document type')
  assert(Array.isArray(row.mechanisms) && row.mechanisms.length === 4, 'document analysis must cover all four mechanisms')
  const seen = new Set<string>()
  const downgrades: string[] = []
  const mechanisms = row.mechanisms.map((value): MechanismAssessment => {
    const m = object(value, ['role', 'status', 'reason', 'description', 'evidence', 'replaces', 'hook', 'state', 'intervention', 'observableEffect'])
    assert(mechanismNames.includes(m.role as MechanismName) && !seen.has(String(m.role)), 'invalid or duplicate mechanism role')
    seen.add(String(m.role))
    assert(m.status === 'supported' || m.status === 'unsupported', 'invalid mechanism evidence status')
    const harness = parseEntryHarness({role: m.role, ...(m.replaces === undefined ? {} : {replaces: m.replaces})})
    assert(Array.isArray(m.evidence) && m.evidence.length <= 6, 'invalid mechanism evidence')
    const verified = m.evidence.map((value): {sha256: string; quote: string} | undefined => {
      try {return verifyQuote(value, String(m.role), materials)}
      catch (error) {
        if (!options.downgradeUnverifiedEvidence) throw error
        downgrades.push((error instanceof Error ? error.message : String(error)).slice(0, 300))
        return undefined
      }
    })
    const evidence = verified.filter((e): e is {sha256: string; quote: string} => e !== undefined)
    let status = m.status as 'supported' | 'unsupported', reason = text(m.reason, 'mechanism rationale', 2000), replaces = harness.replaces ?? []
    if (options.downgradeUnverifiedEvidence) {
      if (status === 'supported' && !evidence.length) {
        status = 'unsupported'; replaces = []
        reason = ('原文引文未能逐字核对，已降级为 unsupported（不生成插件）。原判断：' + reason).slice(0, 2000)
        downgrades.push('downgraded ' + String(m.role) + ' to unsupported: no verbatim quote could be verified')
      } else if (status === 'unsupported' && (evidence.length || replaces.length)) {
        evidence.length = 0; replaces = []
      }
    }
    assert(status === 'supported' ? evidence.length > 0 : evidence.length === 0 && !replaces.length, 'unsupported mechanism cannot claim evidence or replacements')
    for (const key of ['hook', 'state', 'intervention', 'observableEffect']) {
      assert(m[key] === undefined || m[key] === null || typeof m[key] === 'string', 'invalid mechanism field ' + key)
    }
    const optStr = (v: unknown, label: string) => (typeof v === 'string' && v.trim() ? text(v.trim().slice(0, 600), label, 600) : undefined)
    const hook = optStr(m.hook, 'mechanism hook')
    const state = optStr(m.state, 'mechanism state')
    const intervention = optStr(m.intervention, 'mechanism intervention')
    const observableEffect = optStr(m.observableEffect, 'mechanism observableEffect')
    if (status === 'supported' && (!hook || !knownHook(hook) || !state || !intervention || !observableEffect)) {
      const gap = String(m.role) + ': mechanism requires a known host hook, state, intervention and observableEffect'
      assert(options.downgradeUnverifiedEvidence, gap)
      downgrades.push(gap)
      status = 'unsupported'
      reason = gap
      replaces = []
    }
    return {
      role: m.role as MechanismName, status, reason,
      description: text(m.description, 'mechanism scope', 2000), evidence: status === 'supported' ? evidence : [], replaces,
      ...(hook ? {hook} : {}), ...(state ? {state} : {}), ...(intervention ? {intervention} : {}), ...(observableEffect ? {observableEffect} : {}),
    }
  })
  return {documentType: row.documentType as DocumentAnalysis['documentType'], summary: text(row.summary, 'document summary', 4000), mechanisms, ...(downgrades.length ? {evidenceDowngrades: downgrades} : {})}
}

/** 数据：单条引文与冻结材料；算法：仅容忍空白、独占一行的页码/行号与软连字符换行，返回材料中的真实原文片段。 */
function verifyQuote(value: unknown, role: string, materials: PaperMaterial[]): {sha256: string; quote: string} {
  const e = object(value, ['sha256', 'quote']), quote = text(e.quote, 'mechanism evidence quote', 4000)
  const material = materials.find(p => p.sha256 === e.sha256)
  // 仅忽略空白和独占一行的页码/行号，回填完整原文，不接受改词、改数或跨栏拼接。
  const separator = '(?:\\s*\\n[ \\t]*\\d{1,4}[ \\t]*\\n\\s*|\\s+)'
  // 模型偶尔把 JSON 中的换行再次转义。仅恢复空白，仍须匹配并保存真实原文。
  const literal = quote.replace(/\\[nrt]/g, ' ')
  // PDF 的软连字符可能紧跟换行。只允许该处的排版换行，不删除字符或修改词义。
  const pattern = literal.trim().split(/\s+/u).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('\u00ad', '\u00ad(?:\\r?\\n[ \\t]*)?')).join(separator)
  const matched = material?.text.includes(quote) ? quote : material?.text.match(new RegExp(pattern, 'u'))?.[0]
  if (!matched) {
    const terms = new Set(literal.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    const nearby = material?.text.split(/\r?\n/).filter(line => line.trim().length >= 20 && line.length <= 300)
      .map(line => ({line, score: [...new Set(line.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter(word => terms.has(word)).length}))
      .filter(row => row.score >= 3).sort((a, b) => b.score - a.score).slice(0, 3).map(row => row.line) ?? []
    assert.fail('mechanism quote is absent from the supplied visible document: role=' + role + ', quote=' + JSON.stringify(quote) + ', source=' + (material ? 'matched hash' : 'unknown hash') + ', nearby literal source lines=' + JSON.stringify(nearby))
  }
  assert(quote.length >= 12 && typeof e.sha256 === 'string', 'invalid mechanism evidence quote')
  return {sha256: e.sha256 as string, quote: matched}
}
/** 数据：PDF、任务及反馈；算法：先形成四维证据表，再逐维生成独立制品，复用已有草稿与 Entry 准入。 */
export async function researchDocumentMechanisms(draft: EntryAddDraft, input: PaperInput) {
  const settings = await loadSettings(), materials = input.materials, logger = new my_logger('document_mechanisms')
  const usage: Array<{stage: string; usage: ModelUsage}> = []
  const parent = draft.parentDraftId ? await (await import('./entry-add-draft.js')).loadEntryAddDraft(draft.parentDraftId) : undefined
  const parentFiles = [parent?.input].flat(16) as Array<PluginFiles | undefined>
  const parentMechFile = parentFiles.find(f => f?.filename === 'mechanisms.json')?.content
  const parentAnalysis = parentMechFile ? JSON.parse(parentMechFile) as DocumentAnalysis & {mechanisms: MechanismOutcome[]} : undefined
  const parentReceiptEntries = ((parent?.receipt as {entries?: Array<Record<string, unknown>>} | undefined)?.entries ?? [])

  let analysis: DocumentAnalysis | undefined
  if (input.reviseRole) assert(parentAnalysis, 'role revision requires a previous analysis')
  {
    const reviseMode = parentAnalysis ? {
      targetRole:input.reviseRole ?? null,
      priorAssessments:parentAnalysis.mechanisms.map(({role,status,reason,description,hook,state,intervention,observableEffect,evidence,replaces}) =>
        ({role,status,reason,description,hook:hook ?? null,state:state ?? null,intervention:intervention ?? null,
          observableEffect:observableEffect ?? null,evidence,replaces})),
    } : null
    const analysisPrompt = [
      section('request',{query:draft.query, feedback:draft.feedback, reviseMode}),
      section('host_contract',{hookRoots:mechanismHooks, allowedReplacements:mechanismPlugins}),
      section('materials',promptMaterials(materials)), paperPrompts['3-03'],
    ].join('\n')
    logger.info('analyzing', {draftId: draft.draftId, documents: materials.length})
    let prompt = analysisPrompt
    for (let attempt = 0; attempt < 2; attempt++) {
      const analyzed = await callHarnessModelResilient(prompt, {...settings, maxTokens: Math.max(settings.maxTokens, 65536)})
      usage.push({stage: attempt ? 'analysis-repair' : 'analysis', usage: analyzed.usage})
      try {analysis = parseDocumentAnalysis(responseObject(analyzed.content, ['documentType', 'summary', 'mechanisms']), materials); break}
      catch (error) {
        if (attempt) {
          // 最终尝试：只丢弃无法逐字核对的引文并降级对应维度，保留其余已核对维度；结构错误仍抛出。
          analysis = parseDocumentAnalysis(responseObject(analyzed.content, ['documentType', 'summary', 'mechanisms']), materials, {downgradeUnverifiedEvidence: true})
          logger.warning('analysis_evidence_downgraded', {draftId: draft.draftId, downgrades: analysis.evidenceDowngrades?.length ?? 0})
          break
        }
        logger.warning('analysis_repair', {draftId: draft.draftId, reason: error instanceof Error ? error.message : String(error)})
        prompt = [analysisPrompt,section('validation',{error:String(error),previous:analyzed.content}),
          paperPrompts['3-03-retry']].join('\n')
      }
    }
  }
  assert(analysis, 'missing verified document analysis')
  // A revision re-evaluates evidence. Only the requested assessment may replace its parent.
  const verifiedAnalysis = input.reviseRole && parentAnalysis ? {
    ...parentAnalysis, mechanisms: parentAnalysis.mechanisms.map(previous =>
      previous.role === input.reviseRole ? analysis.mechanisms.find(item => item.role === previous.role)! : previous),
    evidenceDowngrades: analysis.evidenceDowngrades ?? [],
  } : analysis

  const roleConcurrencyRaw = Number(process.env.DSH_MED_ROLE_CONCURRENCY)
  const roleConcurrency = Number.isSafeInteger(roleConcurrencyRaw) && roleConcurrencyRaw >= 1 && roleConcurrencyRaw <= 4 ? roleConcurrencyRaw : 2
  let activeRoles = 0
  const roleQueue: Array<() => void> = []
  const withRoleSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activeRoles >= roleConcurrency) await new Promise<void>(r => roleQueue.push(r))
    activeRoles++
    try {return await fn()}
    finally {activeRoles--; roleQueue.shift()?.()}
  }

  const perRoleResults = await Promise.all(verifiedAnalysis.mechanisms.map((assessment) => withRoleSlot(async (): Promise<{
    outcome: MechanismOutcome; entry?: Record<string, unknown>; previewFiles: PluginFiles[]; roleUsage: Array<{stage: string; usage: ModelUsage}>
  }> => {
    const outcome: MechanismOutcome = {...assessment}
    const roleUsage: Array<{stage: string; usage: ModelUsage}> = []
    if (input.reviseRole && assessment.role !== input.reviseRole) {
      const entry = parentReceiptEntries.find(e => (e.harness as {role?: string} | undefined)?.role === assessment.role)
      const previewFiles = parentFiles.filter((f): f is PluginFiles => Boolean(f && f.filename.startsWith(assessment.role + '.')))
      if (outcome.outcome === 'generated') assert(entry && previewFiles.length, 'missing previously generated role artifacts')
      return {outcome, ...(entry ? {entry} : {}), previewFiles, roleUsage}
    }
    if (assessment.status === 'unsupported') {
      if (assessment.role === input.reviseRole) {
        outcome.outcome = 'blocked'
        outcome.error = assessment.reason
      }
      return {outcome, previewFiles: [], roleUsage}
    }

    try {
      const harness = parseEntryHarness({role: assessment.role, ...(assessment.replaces.length ? {replaces: assessment.replaces} : {})})
      const previous = parentFiles.filter(f => f?.filename === assessment.role + '.index.mjs' || f?.filename === assessment.role + '.tests.mjs')
      const basePrompt = paperPluginPrompt(draft.query, input.materials, harness, undefined, {
        feedback:draft.feedback, documentType:verifiedAnalysis.documentType, targetSpec:assessment,
        priorDraft:previous.length ? previous.map(f => ({filename:f!.filename,content:f!.content.slice(0,65000)})) : null,
      })
      logger.info('generating', {draftId: draft.draftId, role: assessment.role})
      let genPrompt = basePrompt, description = '', plugin = '', tests = '', limitations: string[] = [], precheckWarning: string | undefined
      const maxGenAttempts = 3
      for (let genAttempt = 0; genAttempt < maxGenAttempts; genAttempt++) {
        const reply = await callHarnessModelResilient(genPrompt, {...settings, maxTokens: Math.max(settings.maxTokens, 65536)})
        roleUsage.push({stage: genAttempt ? assessment.role + '-repair' : assessment.role, usage: reply.usage})
        let parsed = false
        try {
          const result = responseObject(reply.content, ['description', 'plugin', 'tests', 'limitations'])
          description = text(typeof result.description === 'string' ? result.description.trim().slice(0, 2000) : result.description, 'generated description', 2000)
          plugin = text(result.plugin, 'generated plugin', 600000)
          tests = text(result.tests, 'generated tests', 600000)
          limitations = normalizeLimitations(result.limitations)
          parsed = true
          await precheckGeneratedPlugin(plugin, tests, harness)
          precheckWarning = undefined
          break
        } catch (genError) {
          const message = genError instanceof Error ? genError.message : String(genError)
          // 致命：JSON/字段缺失、非法导入、宿主服务所有权冲突。非致命：自测断言/runtimeCheck 缺陷，可由 create build --repair 修复。
          const fatal = !parsed || (genError instanceof PluginPrecheckError && genError.fatal)
          const last = genAttempt === maxGenAttempts - 1
          if (!fatal && (genAttempt >= 1 || last)) {
            precheckWarning = message.replace(/[\u0000-\u001f]/g, ' ').slice(0, 1200)
            logger.warning('generation_kept_for_repair', {draftId: draft.draftId, role: assessment.role})
            break
          }
          if (last) throw genError
          logger.warning('generation_contract_repair', {draftId: draft.draftId, role: assessment.role, reason: message})
          genPrompt = [basePrompt, section('validation',{error:message.slice(0,3000)}), paperPrompts['4-05-retry']].join('\n')
        }
      }
      const evidence = {materials, documentType: verifiedAnalysis.documentType, mechanism: assessment, limitations, harness, ...(input.literatureQuery ? {literatureQuery: input.literatureQuery} : {})}
      const files: PluginFiles[] = [{filename: 'index.mjs', content: '// LOCKED: false\n' + plugin}, {filename: 'tests.mjs', content: '// LOCKED: false\n' + tests}, {filename: 'paper.json', content: JSON.stringify(evidence, null, 2)}]
      const stableId = 'paper-plugin:' + snapshotDigest({query: draft.query, files})
      outcome.outcome = 'generated'; outcome.entryId = userEntryId('dsh-plugin', stableId)
      if (precheckWarning) outcome.precheckWarning = precheckWarning
      return {
        outcome,
        entry: {stable_id: stableId, type: 'dsh-plugin', harness, name: description.slice(0, 500), description, route: 'paper', source: {}, tags: ['document-derived', assessment.role, verifiedAnalysis.documentType], limitations, materials: files},
        previewFiles: files.map(f => ({...f, filename: assessment.role + '.' + f.filename})),
        roleUsage,
      }
    } catch (error) {
      outcome.outcome = 'failed'
      outcome.error = (error instanceof Error ? error.message : String(error)).replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').replace(/[\u0000-\u001f]/g, ' ').slice(0, 2000)
      logger.warning('generation_failed', {draftId: draft.draftId, role: assessment.role})
      return {outcome, previewFiles: [], roleUsage}
    }
  })))

  const entries: Array<Record<string, unknown>> = [], preview: PluginFiles[] = [], outcomes: MechanismOutcome[] = []
  for (const item of perRoleResults) {
    outcomes.push(item.outcome)
    usage.push(...item.roleUsage)
    if (item.entry) entries.push(item.entry)
    preview.push(...item.previewFiles)
  }
  const progress = mechanismProgress(outcomes)
  const report = {...verifiedAnalysis, mechanisms: outcomes}
  const missing = entries.length ? [] : ['没有可添加的机制 Plugin。查看 mechanisms.json 中的证据缺口或生成错误，再用 --feedback 修订。']
  preview.unshift({filename: 'mechanisms.json', content: JSON.stringify(report, null, 2)})
  return {route: 'paper', summary: verifiedAnalysis.summary + '。已生成 ' + progress.generated + '/' + progress.planned + ' 个机制 Plugin，警告 ' + progress.warnings + '，失败 ' + progress.failed + '，阻塞 ' + progress.blocked + '。准入与任务效果尚待验证。',
    sources: materials.map(m => ({kind: verifiedAnalysis.documentType === 'paper' ? 'paper' : 'documentation', title: m.name, url: paperMaterialSource(m)})),
    missing, input: preview, usage, receipt: {entries, missing, mechanisms: report}}
}
