import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { REVIEWER_ID, clone, ensure } from './contracts.js'
import { createBundle, verifyBundle } from './bundles.js'
import { assertSourceContract } from './source-contract.js'
import { resolveSkillImports } from './skill-imports.js'
import { resolveMcpImports } from './mcp-imports.js'
import { resolveCliImports } from './cli-imports.js'

const get = (ctx, name) => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name])
const stamp = () => new Date().toISOString()

const ALLOWED_DISTILL_TOOLS = ['files', 'file-search', 'web', 'todo', 'present']
const TOOL_DISPLAY_LABELS = {
  files: '文件读写',
  'file-search': '工作区检索',
  web: '文献检索与公开接口',
  calc: '科研计算',
  todo: '任务规划',
  present: '交付物呈现',
}

const DISTILL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'description', 'instructions', 'selectedTools', 'selectedComponentIds'],
  properties: {
    name: { type: 'string' },
    description: { type: 'string' },
    instructions: { type: 'string' },
    selectedTools: { type: 'array', items: { type: 'string' } },
    selectedComponentIds: { type: 'array', items: { type: 'string' } },
  },
}

let cachedRetainerClass = null
async function loadTextRetainer() {
  if (cachedRetainerClass !== null) return cachedRetainerClass || null
  try {
    const mod = await import('@deepseek-ai/dsh-output-retention')
    cachedRetainerClass = typeof mod?.TextRetainer === 'function' ? mod.TextRetainer : false
  } catch {
    cachedRetainerClass = false
  }
  return cachedRetainerClass || null
}

function retainHeadTailUtf8(text, headBytes = 4096, tailBytes = 4096) {
  const input = String(text ?? '')
  const total = Buffer.byteLength(input, 'utf8')
  if (total <= headBytes + tailBytes) return input
  const headChars = Math.max(200, Math.floor(input.length * (headBytes / total)))
  const tailChars = Math.max(200, Math.floor(input.length * (tailBytes / total)))
  return `${input.slice(0, headChars).trimEnd()}\n\n...[已省略中间内容]...\n\n${input.slice(-tailChars).trimStart()}`
}

async function boundTranscript(lines) {
  const joined = lines.join('\n\n')
  const Retainer = await loadTextRetainer()
  if (Retainer) {
    try {
      const r = new Retainer({ kind: 'headTail', headBytes: 4096, tailBytes: 4096 })
      r.push(joined)
      return r.text()
    } catch {}
  }
  return retainHeadTailUtf8(joined, 4096, 4096)
}

function extractTextBlocks(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
    .map(block => block.text.trim())
    .join('\n')
}

function liveAgentForSession(ctx, sessionId) {
  try {
    const agents = get(ctx, 'agents')
    if (typeof agents?.roots === 'function') {
      const found = agents.roots().find(a => a?.session?.id === sessionId)
      if (found) return found
    }
    if (typeof agents?.get === 'function') {
      const direct = agents.get(sessionId)
      if (direct?.session?.id === sessionId) return direct
    }
  } catch {}
  return null
}

async function enrichComponents(service, components) {
  const configuredKeys = await service.configuredMcpRecordKeys(
    components.map(c => (c.kind === 'mcp' ? { mcps: [c] } : {})),
  ).catch(() => new Set())
  const ready = []
  const excluded = []
  for (const row of components) {
    if (!row?.entryId || !row?.operationId) continue
    let label = row.name || row.skillName || row.commandName || row.entryId.split('/').at(-1) || row.entryId
    let needsConfig = false
    if (row.kind === 'mcp') {
      try {
        const [receipt] = await resolveMcpImports(service.store.root, [{ entryId: row.entryId, operationId: row.operationId }])
        const hasReqCreds = (receipt?.credentials?.fields ?? []).some(f => f?.required !== false)
        const hasStored = Boolean(receipt?.credentials?.recordKey && configuredKeys.has(receipt.credentials.recordKey))
        if (hasReqCreds && !hasStored) needsConfig = true
      } catch {
        needsConfig = true
      }
    }
    const pendingCfg = Object.values(service.store.state.componentConfigurationRequests ?? {}).some(
      req => req.entryId === row.entryId && req.status === 'requires-configuration',
    )
    if (pendingCfg) needsConfig = true
    const item = {
      kind: row.kind || (row.entryId.startsWith('skill:') ? 'skill' : row.entryId.startsWith('cli:') ? 'cli' : 'mcp'),
      entryId: row.entryId,
      operationId: row.operationId,
      name: label,
      needsConfig,
      selected: !needsConfig && row.status !== 'failed',
    }
    if (item.selected) ready.push(item)
    else excluded.push(item)
  }
  return { ready, excluded }
}

export async function extractSessionEvidence(ctx, service, sessionId) {
  ensure(typeof sessionId === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(sessionId), 'Invalid session id')
  const convMeta = service.store.state.conversations?.[sessionId]
  const customTitle = service.store.state.conversationTitles?.[sessionId]
  const summary = service.standardSessionSummary(sessionId)

  const userLines = []
  const assistantLines = []
  const hosts = new Set()
  const toolStats = new Map()

  const sq = get(ctx, 'sessionQuery')
  let events = []
  if (sq) {
    try {
      const surface = await sq.readSurface?.(sessionId)
      const list = Array.isArray(surface?.events) ? surface.events : Array.isArray(surface) ? surface : []
      if (list.length) events = list
      else {
        const full = await sq.readSession?.(sessionId)
        events = Array.isArray(full?.events) ? full.events : Array.isArray(full) ? full : []
      }
    } catch {}
  }

  const callNames = new Map()
  for (const ev of events) {
    if (ev?.type === 'user/message' && ev.data?.source?.kind === 'user') {
      const t = extractTextBlocks(ev.data.content)
      if (t) userLines.push(`用户：${t.slice(0, 1200)}`)
    } else if (ev?.type === 'assistant/message') {
      const t = extractTextBlocks(ev.data?.message?.content)
      if (t) assistantLines.push(`助手：${t.slice(0, 2000)}`)
    } else if (ev?.type === 'tool/call' && ev.data?.callId && ev.data?.name) {
      callNames.set(ev.data.callId, ev.data.name)
    } else if (ev?.type === 'tool/result') {
      const callId = ev.data?.message?.toolCallId ?? ev.data?.message?.source?.callId
      const name = callNames.get(callId)
      const meta = ev.data?.meta
      if (typeof meta?.finalHost === 'string' && meta.finalHost) hosts.add(meta.finalHost)
      if (name && !ev.data?.message?.isError && meta?.ok !== false) {
        toolStats.set(name, (toolStats.get(name) ?? 0) + 1)
      }
    }
  }

  const capMap = {
    web_search: 'web', web_fetch: 'web', med_http_query: 'web',
    read: 'files', write: 'files', edit: 'files', read_image: 'files',
    glob: 'file-search', grep: 'file-search',
    med_calc: 'calc', present: 'present', todo: 'todo',
  }
  const verifiedToolSet = new Set(summary.tools ?? [])
  for (const name of toolStats.keys()) {
    if (capMap[name]) verifiedToolSet.add(capMap[name])
  }
  if (verifiedToolSet.has('calc')) verifiedToolSet.add('files')
  const verifiedTools = ALLOWED_DISTILL_TOOLS.filter(t => verifiedToolSet.has(t))
  if (!verifiedTools.length) verifiedTools.push('files', 'file-search', 'web', 'present')

  const { ready, excluded } = await enrichComponents(service, summary.components ?? [])
  const rawTitle = (customTitle || convMeta?.title || '').trim()
  const firstPromptLine = userLines[0]?.replace(/^用户：/, '').split('\n')[0]?.trim() || ''
  const cleanTitle = (rawTitle && !['标准研究', '医学创造', '工作台'].includes(rawTitle) ? rawTitle : firstPromptLine)
    .replace(/\s+/g, ' ')
    .slice(0, 48)
    .trim() || '医学研究助手'

  const transcriptExcerpt = await boundTranscript([...userLines.slice(0, 4), ...assistantLines.slice(-2)])
  return {
    sessionId,
    suggestedName: cleanTitle,
    transcriptExcerpt,
    verifiedTools,
    verifiedHosts: [...hosts],
    readyComponents: ready,
    excludedComponents: excluded,
  }
}

function buildFallbackDistillation(evidence) {
  const hostNote = evidence.verifiedHosts.length ? `，优先查询 ${evidence.verifiedHosts.slice(0, 5).join('、')} 等已验证官方接口` : ''
  const compNote = evidence.readyComponents.length
    ? `\n3. 优先调用已绑定的专业组件（${evidence.readyComponents.map(c => c.name).join('、')}）补充权威证据。`
    : ''
  return {
    name: evidence.suggestedName,
    description: `围绕「${evidence.suggestedName}」沉淀的可复用医学研究流程。`,
    instructions: [
      `你是专注于「${evidence.suggestedName}」的医学智能体。请将用户的具体题目、序列、基因或数据集作为每次任务的可变输入，严禁写死单一病例或一次性样例。`,
      '',
      '执行规范：',
      `1. 按需结合检索与计算工具核对权威数据库来源${hostNote}。`,
      '2. 明确区分实证结论与证据缺口，禁止猜测未查证的信息。',
      compNote ? compNote.trim() : null,
      `${compNote ? '4' : '3'}. 输出结构清晰的结论摘要与证据表；如用户要求导出报告或数据文件，整理落盘并附呈现卡片。`,
    ].filter(x => x !== null).join('\n'),
    selectedTools: evidence.verifiedTools,
    selectedComponentIds: evidence.readyComponents.map(c => c.entryId),
    fallbackUsed: true,
  }
}

function buildDistillPrompt(evidence) {
  return JSON.stringify({
    task: 'Distill this verified medical research session into a general, reusable medical agent specification.',
    rules: [
      'Return JSON matching the exact schema.',
      'Parameterize all specific patient cases, accession IDs, sequences, file names, and trial numbers as reusable task inputs rather than hardcoding them.',
      'Capture the core analytical workflow, authoritative database choices, fallback strategy, and deliverable formatting conventions cleanly in Chinese (matching user language).',
      'Only pick selectedTools from the provided verifiedTools and selectedComponentIds from readyComponents.',
    ],
    evidence: {
      suggestedName: evidence.suggestedName,
      verifiedTools: evidence.verifiedTools,
      verifiedHosts: evidence.verifiedHosts,
      readyComponents: evidence.readyComponents.map(c => ({ entryId: c.entryId, name: c.name, kind: c.kind })),
      transcriptExcerpt: evidence.transcriptExcerpt,
    },
  })
}

function intersectPreview(raw, evidence) {
  const fallback = buildFallbackDistillation(evidence)
  const allowedTools = new Set(ALLOWED_DISTILL_TOOLS)
  const allowedCompMap = new Map([...evidence.readyComponents, ...evidence.excludedComponents].map(c => [c.entryId, c]))

  const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : fallback.name
  const description = typeof raw?.description === 'string' && raw.description.trim() ? raw.description.trim().slice(0, 240) : fallback.description
  const instructions = typeof raw?.instructions === 'string' && raw.instructions.trim() ? raw.instructions.trim().slice(0, 20000) : fallback.instructions
  const tools = Array.isArray(raw?.selectedTools)
    ? [...new Set(raw.selectedTools.filter(t => allowedTools.has(t)))]
    : evidence.verifiedTools
  if (!tools.length) tools.push(...evidence.verifiedTools)

  const pickedIds = Array.isArray(raw?.selectedComponentIds)
    ? new Set(raw.selectedComponentIds.filter(id => allowedCompMap.has(id)))
    : new Set(evidence.readyComponents.map(c => c.entryId))

  const components = [...evidence.readyComponents, ...evidence.excludedComponents].map(comp => ({
    ...comp,
    selected: comp.needsConfig ? false : pickedIds.has(comp.entryId),
  }))

  return {
    sessionId: evidence.sessionId,
    name,
    description,
    instructions,
    tools: tools.map(id => ({ id, label: TOOL_DISPLAY_LABELS[id] || id, selected: true })),
    components,
    fallbackUsed: Boolean(raw?.fallbackUsed),
  }
}

export async function distillPreview(ctx, service, { sessionId, signal } = {}) {
  const evidence = await extractSessionEvidence(ctx, service, sessionId)
  const timeout = AbortSignal.timeout(25000)
  const fusedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout

  let distilled = null
  if (typeof service.distiller === 'function') {
    try {
      distilled = await service.distiller(evidence, { signal: fusedSignal, schema: DISTILL_SCHEMA })
    } catch {}
  } else {
    const liveAgent = liveAgentForSession(ctx, sessionId)
    const subagents = get(ctx, 'subagents')
    if (liveAgent && typeof subagents?.startActivation === 'function') {
      let activation = null
      try {
        const frozen = typeof service.runtime?.freezeModel === 'function'
          ? await service.runtime.freezeModel(liveAgent).catch(() => null)
          : null
        activation = await subagents.startActivation({
          provider: 'spawn',
          label: '提炼医学智能体规范',
          delivery: 'caller',
          signal: fusedSignal,
          request: {
            parent: liveAgent,
            agentPreset: REVIEWER_ID,
            ...(frozen?.config ? { agentOptions: frozen.config } : {}),
            maxDepth: 1,
            outputSchema: DISTILL_SCHEMA,
            prompt: [{ type: 'text', text: buildDistillPrompt(evidence) }],
          },
        })
        const res = await activation.result
        if (res?.stopReason === 'completed' && res?.structured && typeof res.structured === 'object') {
          distilled = { ...res.structured, fallbackUsed: false }
        }
      } catch {} finally {
        try { await activation?.dispose?.() } catch {}
      }
    }
  }

  return intersectPreview(distilled || buildFallbackDistillation(evidence), evidence)
}

export async function directSaveDistilledAgent(ctx, service, body = {}) {
  const bad = msg => Object.assign(new Error(msg), { status: 400 })
  const sessionId = body.sessionId
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(sessionId)) throw bad('无效的会话 ID')
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 160) throw bad('请输入 1–160 字的智能体名称')
  const instructions = typeof body.instructions === 'string' ? body.instructions.trim() : ''
  if (!instructions || instructions.length > 24000) throw bad('请填写有效的智能体核心做法指令')

  const selectedTools = Array.isArray(body.selectedTools)
    ? [...new Set(body.selectedTools.filter(t => ALLOWED_DISTILL_TOOLS.includes(t)))]
    : ['files', 'file-search', 'web', 'present']
  if (!selectedTools.includes('files')) selectedTools.unshift('files')

  const sessionSummary = service.standardSessionSummary(sessionId)
  const knownByEntry = new Map((sessionSummary.components ?? []).map(c => [c.entryId, c]))
  const reqComps = Array.isArray(body.selectedComponents) ? body.selectedComponents : []
  const skills = []
  const mcps = []
  const clis = []
  const entries = []
  const seenEntries = new Set()

  for (const item of reqComps) {
    const entryId = typeof item === 'string' ? item : item?.entryId
    if (typeof entryId !== 'string' || !entryId || seenEntries.has(entryId)) continue
    const known = knownByEntry.get(entryId)
    const operationId = (typeof item === 'object' && /^[a-f0-9]{64}$/.test(item?.operationId ?? ''))
      ? item.operationId
      : known?.operationId
    if (!known || known.operationId !== operationId || !/^[a-f0-9]{64}$/.test(operationId ?? '')) {
      throw bad(`组件 ${entryId} 未在当前会话完成可信准备，请先取消勾选或重新激活。`)
    }
    seenEntries.add(entryId)
    if (entryId.startsWith('skill:')) {
      await resolveSkillImports(service.store.root, [{ entryId, operationId }])
      skills.push({ entryId, operationId })
    } else if (entryId.startsWith('mcp:')) {
      await resolveMcpImports(service.store.root, [{ entryId, operationId }])
      mcps.push({ entryId, operationId })
    } else if (entryId.startsWith('cli:')) {
      await resolveCliImports(service.store.root, [{ entryId, operationId }])
      clis.push({ entryId, operationId })
    } else {
      throw bad(`不支持的组件类型：${entryId}`)
    }
    entries.push({ id: entryId, kind: entryId.split(':', 1)[0], source: 'standard-session', operationId })
  }

  const jobId = typeof body.jobId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(body.jobId) ? body.jobId : `distill-${randomUUID().slice(0, 12)}`
  const experimentId = `exp-${randomUUID().slice(0, 8)}`
  const requestId = `direct-save-${randomUUID()}`
  const controller = new AbortController()
  if (body.signal) {
    body.signal.addEventListener('abort', () => controller.abort(body.signal.reason), { once: true })
  }

  const spec = {
    name,
    instructions,
    tools: selectedTools,
    ...(entries.length ? { entries } : {}),
    ...(skills.length ? { skills } : {}),
    ...(mcps.length ? { mcps } : {}),
    ...(clis.length ? { clis } : {}),
  }

  const release = service.acquireOperationLock('direct-save', { scopeKey: `exp:${experimentId}` })
  let releaseWriter, dispatched=false
  const job = {
    id: jobId,
    phase: 'creating',
    status: 'running',
    experimentId,
    versionId: 'v1',
    requestId,
    bundleName: null,
    bundleDir: null,
    error: null,
    controller,
  }
  service.distillJobs.set(jobId, job)

  const pm = service.directInstaller ?? get(ctx, 'pluginManager')
  try {
    controller.signal.throwIfAborted()
    const bundle = await createBundle(service.store.root, {
      experimentId,
      versionId: 'v1',
      spec,
      selfName: service.selfName,
      parseYaml: service.parseYaml,
      resolveMcpAudit: entryId => service.resolveMcpCatalogAudit(entryId),
    })
    job.bundleName = bundle.packageName
    job.bundleDir = bundle.directory
    await verifyBundle(bundle)
    assertSourceContract(spec)
    controller.signal.throwIfAborted()

    if (typeof pm?.installBundle !== 'function') {
      throw Object.assign(new Error('当前宿主未开放插件直接安装能力，请在完整 DSH Desktop 环境中使用。'), { status: 503 })
    }

    releaseWriter=await service.presetAccess('direct-save','write',sessionId,controller.signal)
    await verifyBundle(bundle)
    controller.signal.throwIfAborted()
    job.phase = 'installing'
    dispatched=true
    const receipt = await pm.installBundle(bundle.directory, {
      enabled: true,
      saveExact: true,
      requestId,
    })
    controller.signal.throwIfAborted()
    if (receipt?.application !== 'applied') {
      throw new Error(`组件安装未生效（${receipt?.application || 'not-applied'}）`)
    }

    job.phase = 'verifying'
    const versionRecord = {
      id: 'v1',
      parentId: null,
      createdAt: stamp(),
      change: { kind: 'initial', families: ['instructions', 'tools'], summary: '从标准研究直接沉淀' },
      bundle,
      application: 'applied',
      installReceipt: receipt,
      activation: { status: 'passed' },
      status: 'ready',
    }
    versionRecord.documentDigest = await service.document(versionRecord)

    const at = stamp()
    const experiment = {
      id: experimentId,
      name,
      mode: 'build',
      sourceSessionId: sessionId,
      ownerSessionId: sessionId,
      contract: {
        name,
        tasks: [],
        evaluation: null,
        maxRounds: 1,
        patience: 1,
        timeoutMs: null,
        paidServices: [],
        scope: 'Agent construction and user-directed use; no evaluation or improvement claim.',
      },
      contractDigest: null,
      currentVersionId: 'v1',
      status: 'ready',
      versions: [versionRecord],
      attempts: [],
      noImprovement: 0,
      createdAt: at,
      updatedAt: at,
      operation: { id: requestId, kind: 'install', versionId: 'v1', status: 'completed', completedAt: at, receipt },
      pendingSave: {
        id: requestId,
        experimentId,
        versionId: 'v1',
        headVersionId: 'v1',
        acceptedVersionId: 'v1',
        presetId: bundle.presetId,
        name,
        bundleDigest: bundle.digest,
        contractDigest: null,
        ownerSessionId: sessionId,
        requestedAt: at,
        resolvedAt: at,
        status: 'confirmed',
        evidence: 'distilled-from-session',
        scientificValidation: false,
      },
    }

    const agent = {
      id: experimentId,
      name,
      presetId: bundle.presetId,
      version: 'v1',
      application: { status: 'applied' },
      directory: bundle.directory,
      contractDigest: null,
      publishedAt: at,
      evidence: 'distilled-from-session',
      scientificValidation: false,
      saveConfirmation: {
        requestId,
        at,
        source: 'plugin-user-confirmation',
        surface: 'direct-distill-save',
        sourceSessionId: sessionId,
      },
    }

    const next = clone(service.store.state)
    next.experiments[experimentId] = experiment
    next.agents[experimentId] = agent
    service.store.save(next)

    job.phase = 'saved'
    job.status = 'completed'
    return { ok: true, jobId, agent: clone(agent), experimentId }
  } catch (error) {
    job.status = controller.signal.aborted ? 'cancelled' : 'failed'
    job.error = error?.message || '保存失败'
    if (dispatched) try { await pm?.cancelInstall?.(requestId) } catch {}
    if (dispatched && job.bundleName && typeof pm?.listBundles === 'function') {
      try {
        const listed = await pm.listBundles()
        if (Array.isArray(listed) && listed.some(b => b?.name === job.bundleName)) {
          if (typeof pm.removeBundle === 'function') await pm.removeBundle(job.bundleName)
          else if (typeof pm.setBundleEnabled === 'function') await pm.setBundleEnabled(job.bundleName, false)
        }
      } catch {}
    } else if (dispatched && job.bundleName && typeof pm?.removeBundle === 'function') {
      try { await pm.removeBundle(job.bundleName) } catch {}
    }
    if (job.bundleDir) {
      await fs.rm(job.bundleDir, { recursive: true, force: true }).catch(() => {})
      await fs.rm(path.dirname(job.bundleDir), { recursive: true, force: true }).catch(() => {})
    }
    if (Object.hasOwn(service.store.state.experiments, experimentId) && !Object.hasOwn(service.store.state.agents, experimentId)) {
      const next = clone(service.store.state)
      delete next.experiments[experimentId]
      service.store.save(next)
    }
    throw error
  } finally {
    releaseWriter?.()
    release()
  }
}
