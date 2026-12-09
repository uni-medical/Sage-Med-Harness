// LOCKED: false
// LOCKED: false
// DRUGSAGE solution-forest orchestration for DSH.
//
// This plugin *replaces* the native agent loop (@deepseek-ai/dsh-agent-loop)
// with a real AgentFactory: the factory publishes live Agents through
// ctx.agents, and every Agent runs the DRUGSAGE solution-forest turn loop.
// Forest state (family, parent, visited nodes, budget, evidence) and plugin
// level memory (R/H/Q records plus a cross-task solution pool) are computed by
// this plugin before each model proposal request, and each proposed edit is
// executed through the host's real bash tool. The model only proposes typed
// edits; it never decides whether something executed or how the search state
// changed.

import { randomUUID } from 'node:crypto'

export const name = 'drugsage-forest-orchestrator'
export const inject = ['agents']

// The harness role/replaces facts live exclusively in manifest.json: a plugin
// must not patch String.prototype (or any other global) to make a consumer see
// them, because that mutation leaks to every other module in the host process.

const EPS = 1e-9
const PLAN_PREFIX = 'DRUGSAGE_PLAN '
const DEFAULT_MAX_TOKENS = 1024

// ---------------------------------------------------------------------------
// Pure logic: DRUGSAGE equations.  Kept deterministic and exported so the
// plugin's own tests exercise the paper's math rather than the transport.
// ---------------------------------------------------------------------------

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x))
}
function sigmoid(x) {
  return 1 / (1 + Math.exp(-x))
}
function median(xs) {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
function mad(xs) {
  if (!xs.length) return 0
  const m = median(xs)
  return median(xs.map((x) => Math.abs(x - m)))
}

// ---- pure logic: metric direction + robust standardization (Appendix I.1) ----
const LOWER_IS_BETTER = new Set(['mae', 'mse', 'rmse', 'loss', 'error'])
export function isLowerBetter(metric) {
  if (typeof metric !== 'string' || !metric) throw new Error('metric must be a non-empty string')
  return LOWER_IS_BETTER.has(metric.toLowerCase())
}
export function directionAlign(value, metric) {
  if (!Number.isFinite(value)) throw new Error('value must be finite')
  return isLowerBetter(metric) ? -value : value
}
export function robustStandardize(values, eps = EPS) {
  if (!Array.isArray(values) || values.length === 0) throw new Error('values must be a non-empty array')
  for (const v of values) if (!Number.isFinite(v)) throw new Error('values must be finite')
  const m = median(values)
  const scale = Math.max(mad(values), eps)
  return values.map((v) => 2 * sigmoid((v - m) / scale) - 1)
}

// ---- pure logic: task similarity weights (Appendix I.2) ----
export function taskSimilarityWeight(a, b, opts = {}) {
  const delta = opts.delta ?? 0.1
  const gamma = opts.gamma ?? 0.5
  if (!a || !b) throw new Error('tasks required')
  if (!Number.isFinite(a.size) || a.size <= 0 || !Number.isFinite(b.size) || b.size <= 0) {
    throw new Error('task size must be positive finite')
  }
  const wMetric = (a.metric === b.metric ? 1 : 0) + delta
  const wType = a.type === b.type ? 1 : 0
  const wSize = Math.exp(-gamma * Math.abs(Math.log(a.size) - Math.log(b.size)))
  let wEmb = 0
  if (Array.isArray(a.embedding) && Array.isArray(b.embedding) && a.embedding.length === b.embedding.length && a.embedding.length > 0) {
    let dot = 0, na = 0, nb = 0
    for (let i = 0; i < a.embedding.length; i++) {
      const x = a.embedding[i], y = b.embedding[i]
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('embedding must be finite')
      dot += x * y; na += x * x; nb += y * y
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb)
    wEmb = denom > 0 ? Math.max(dot / denom, 0) : 0
  }
  return wMetric * wType * wSize * wEmb
}

// ---- pure logic: transfer scores (Appendix I.3) ----
export function familyTransfer(family, history, target, opts = {}) {
  if (!family || !Array.isArray(history)) throw new Error('family and history required')
  let num = 0, den = 0
  for (const rec of history) {
    if (!rec || !rec.task || !Array.isArray(rec.scores)) continue
    const w = taskSimilarityWeight(rec.task, target, opts)
    if (w <= 0) continue
    const vals = rec.scores.filter((s) => s && s.family === family && Number.isFinite(s.value))
    if (!vals.length) continue
    const aligned = vals.map((s) => directionAlign(s.value, rec.task.metric))
    const std = robustStandardize(aligned)
    const mean = std.reduce((x, y) => x + y, 0) / std.length
    num += w * mean; den += w
  }
  return den > 0 ? clamp(num / den, -1, 1) : 0
}

// ---- pure logic: memory-augmented UCB family selection (Eq. 1) ----
export function ucbIndex({ exploit, visits, t, familyCount, transfer, alpha = 1 }) {
  if (!Number.isFinite(exploit) || exploit < 0 || exploit > 1) throw new Error('exploit must be in [0,1]')
  if (!Number.isFinite(visits) || visits < 1) throw new Error('visits must be >= 1')
  if (!Number.isFinite(t) || t < 0) throw new Error('t must be >= 0')
  if (!Number.isFinite(familyCount) || familyCount < 1) throw new Error('familyCount must be >= 1')
  if (!Number.isFinite(transfer) || Math.abs(transfer) > 1) throw new Error('transfer must be in [-1,1]')
  return exploit + alpha * Math.sqrt(Math.log(t + 1) / (visits + familyCount)) * transfer
}
export function selectFamily(families, state, opts = {}) {
  if (!Array.isArray(families) || families.length === 0) throw new Error('families required')
  const t = state?.t ?? 0
  let best = null, bestIdx = -Infinity
  for (const f of families) {
    const visits = Math.max(1, state?.visits?.[f] ?? 1)
    const exploit = clamp(state?.exploit?.[f] ?? 0, 0, 1)
    const transfer = clamp(state?.transfer?.[f] ?? 0, -1, 1)
    const idx = ucbIndex({ exploit, visits, t, familyCount: families.length, transfer, alpha: opts.alpha ?? 1 })
    if (idx > bestIdx) { bestIdx = idx; best = f }
  }
  return best
}

// ---- pure logic: parent sampling weights (Eq. 3) ----
export function parentWeights(nodes, opts = {}) {
  const beta = opts.beta ?? 1, lambda = opts.lambda ?? 1, eps = opts.eps ?? EPS
  if (!Array.isArray(nodes) || nodes.length === 0) throw new Error('nodes required')
  const q = nodes.map((n) => {
    if (!Number.isFinite(n?.score)) throw new Error('node score must be finite')
    return n.score
  })
  const med = median(q)
  const scale = Math.max(mad(q), eps)
  const raw = nodes.map((n, i) => {
    const breadth = 1 / (1 + (n.children ?? 0))
    const transfer = clamp(n.transfer ?? 0, -1, 1)
    return sigmoid(beta * ((q[i] - med) / scale)) * breadth * (1 + lambda * transfer)
  })
  const total = raw.reduce((a, b) => a + b, 0)
  if (!(total > 0)) return raw.map(() => 1 / raw.length)
  return raw.map((w) => w / total)
}
export function sampleParent(nodes, rng = Math.random, opts = {}) {
  const w = parentWeights(nodes, opts)
  let r = rng()
  for (let i = 0; i < w.length; i++) { r -= w[i]; if (r <= 0) return nodes[i] }
  return nodes[nodes.length - 1]
}

// ---- pure logic: zero-test-time routing (Eq. 4, §3.4) ----
export function taskSignature(task) {
  if (!task || typeof task.type !== 'string' || typeof task.metric !== 'string') throw new Error('task type/metric required')
  if (!Number.isFinite(task.size) || task.size <= 0) throw new Error('task size must be positive')
  return { type: task.type, metric: task.metric, logSize: Math.log(task.size), embedding: task.embedding ?? null }
}
export function routeTask(target, pool, opts = {}) {
  if (!target) throw new Error('target required')
  if (!Array.isArray(pool)) throw new Error('pool must be an array')
  if (pool.length === 0) return null
  let best = null, bestScore = -Infinity
  for (const cand of pool) {
    if (!cand || !cand.task || !Array.isArray(cand.solutions) || cand.solutions.length === 0) continue
    const w = taskSimilarityWeight(cand.task, target, opts)
    if (w > bestScore) { bestScore = w; best = cand }
  }
  if (!best) return null
  const ranked = [...best.solutions].filter((s) => Number.isFinite(s?.score)).sort((a, b) => b.score - a.score)
  return ranked.length ? { matchedTask: best.task, solution: ranked[0], weight: bestScore } : null
}

// ---- pure logic: budget / duplicate / stop ----
export function shouldStop({ budget, used, consecutiveFailures, maxConsecutiveFailures = 3 }) {
  if (!Number.isFinite(budget) || budget < 0) throw new Error('budget must be >= 0')
  if (!Number.isFinite(used) || used < 0) throw new Error('used must be >= 0')
  if (budget === 0) return { stop: true, reason: 'zero-budget-route' }
  if (used >= budget) return { stop: true, reason: 'budget-exhausted' }
  if ((consecutiveFailures ?? 0) >= maxConsecutiveFailures) return { stop: true, reason: 'failure-threshold' }
  return { stop: false, reason: null }
}
export function editSignature(edit) {
  if (!edit || typeof edit !== 'object') throw new Error('edit required')
  const keys = Object.keys(edit).sort()
  return keys.map((k) => `${k}=${JSON.stringify(edit[k])}`).join('|')
}
export function isDuplicateEdit(edit, seen) {
  const sig = editSignature(edit)
  return Array.isArray(seen) && seen.includes(sig)
}

// ---- memory store (R/H/Q) ----
export function createMemory() {
  return { R: [], H: [], Q: [] }
}
export function recordSolution(mem, rec) {
  if (!mem || !rec) throw new Error('memory and record required')
  mem.R.push({ ...rec, at: Date.now() })
}
export function recordRefinement(mem, rec) {
  if (!mem || !rec) throw new Error('memory and record required')
  mem.H.push({ ...rec, at: Date.now() })
}
export function recordExecution(mem, rec) {
  if (!mem || !rec) throw new Error('memory and record required')
  mem.Q.push({ ...rec, at: Date.now() })
}
export function matchFix(mem, errorSignature) {
  if (!mem || typeof errorSignature !== 'string') return null
  const hit = [...mem.Q].reverse().find((q) => q.errorSignature === errorSignature && q.fix && q.verified)
  return hit ? hit.fix : null
}

// ---- orchestration service exposed to the host ----
export function createOrchestrator(config = {}) {
  const mem = createMemory()
  const opts = {
    alpha: config.alpha ?? 1,
    beta: config.beta ?? 1,
    lambda: config.lambda ?? 1,
    maxConsecutiveFailures: config.maxConsecutiveFailures ?? 3,
  }
  return {
    memory: mem,
    planRoots(families, state) { return selectFamily(families, state, opts) },
    pickParent(nodes, rng) { return sampleParent(nodes, rng, opts) },
    route(target, pool) { return routeTask(target, pool, opts) },
    stop(state) { return shouldStop({ ...state, maxConsecutiveFailures: opts.maxConsecutiveFailures }) },
    recordSolution: (r) => recordSolution(mem, r),
    recordRefinement: (r) => recordRefinement(mem, r),
    recordExecution: (r) => recordExecution(mem, r),
    matchFix: (sig) => matchFix(mem, sig),
  }
}

// ---------------------------------------------------------------------------
// Request / response helpers.
// ---------------------------------------------------------------------------

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b) => (b && b.type === 'text' ? b.text ?? '' : '')).join('')
}

function messageText(message) {
  return contentText(message?.content)
}

function parseTask(prompt) {
  const fields = {}
  for (const line of String(prompt).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z][A-Za-z0-9 _-]*?)\s*:\s*(.+?)\s*$/.exec(line)
    if (!m) continue
    fields[m[1].trim().toLowerCase().replace(/[\s_-]+/g, '')] = m[2]
  }
  const families = String(fields.families ?? '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const budget = Number(fields.budget)
  const size = Number(fields.trainsize ?? fields.size ?? fields.samples)
  return {
    name: fields.task ?? 'unnamed-task',
    type: fields.type ?? 'classification',
    metric: fields.metric ?? 'AUROC',
    size: Number.isFinite(size) && size > 0 ? size : 1,
    budget: Number.isFinite(budget) && budget >= 0 ? Math.floor(budget) : 0,
    families: families.length ? families : ['default'],
  }
}

function parsePlanRequest(prompt) {
  const text = String(prompt)
  const idx = text.lastIndexOf(PLAN_PREFIX)
  return idx >= 0 ? text.slice(idx) : text
}

function metricFromText(text) {
  const m = /METRIC\s*=\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)/.exec(String(text))
  if (!m) return null
  const value = Number(m[1])
  return Number.isFinite(value) ? { value, raw: m[0] } : null
}

function toolResultText(result) {
  return contentText(result?.content)
}

function isAbortError(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.code === 'ABORTED')
}

// ---------------------------------------------------------------------------
// The live agent.  It owns a real DSH Session and a real model/tool loop.
// ---------------------------------------------------------------------------

class DrugsageAgent {
  constructor(ctx, session, options, store, config) {
    this.ctx = ctx
    this.session = session
    this.id = session.id
    this.options = options.agentOptions ?? {}
    this.meta = options.meta
    this.store = store
    this.config = config
    this.inbox = createInbox()
    this.activity = Promise.resolve()
    this.busy = false
    this.wakeScheduled = false
    this.wakeRequested = false
    this.maintenance = false
    this.maintenanceAbort = null
    this.currentAbort = null
    this.cancelled = false
    this.lastTurn = 0
    this.requestHeaderLogged = false
    this.disposed = false
    this.model = createModelHandle(this)
    this.scope = this
  }

  get status() {
    return this.busy ? 'running' : 'idle'
  }

  send(message, options) {
    this.inbox.nextTurn.push({ ...message, wakeup: options?.wakeup ?? false })
    if (options?.wakeup !== false) this.wake()
  }

  followup(message, options) {
    this.inbox.nextTurn.push({ ...message, wakeup: options?.wakeup ?? true })
    if (options?.wakeup !== false) this.wake()
  }

  steer(message) {
    this.inbox.nextStep.push(message)
    this.wake()
  }

  inject(message) {
    this.inbox.nextTurn.push(message)
    this.wake()
  }

  cancel(cause) {
    this.inbox.nextTurn.length = 0
    this.inbox.nextStep.length = 0
    this.cancelled = true
    this.wakeRequested = false
    if (this.currentAbort) this.currentAbort.abort(cause ?? { kind: 'user' })
    if (this.maintenanceAbort) this.maintenanceAbort.abort(cause ?? { kind: 'user' })
  }

  whenIdle() {
    const settle = async () => {
      let current
      do {
        current = this.activity
        await current
      } while (current !== this.activity)
    }
    return settle()
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.cancel({ kind: 'disposed' })
    try {
      await this.whenIdle()
    } catch {
      // A failed final turn must not block teardown.
    }
  }

  runMaintenance(job) {
    if (typeof job !== 'function') throw new Error('maintenance job required')
    if (this.busy || this.wakeScheduled || this.maintenance) {
      throw new Error('agent is busy')
    }
    this.maintenance = true
    this.maintenanceAbort = new AbortController()
    const signal = this.maintenanceAbort.signal
    const activity = (async () => {
      try {
        return await job(signal)
      } finally {
        this.maintenance = false
        this.maintenanceAbort = null
        if (this.wakeRequested && !this.cancelled && this.inbox.nextTurn.length + this.inbox.nextStep.length > 0) {
          this.wakeRequested = false
          this.beginActivity()
        }
      }
    })()
    this.activity = activity
    return activity
  }

  wake() {
    this.cancelled = false
    if (this.maintenance) {
      this.wakeRequested = true
      return
    }
    if (this.busy || this.wakeScheduled) {
      this.wakeRequested = true
      return
    }
    this.beginActivity()
  }

  beginActivity() {
    if (this.busy || this.wakeScheduled || this.maintenance || this.disposed) return
    this.wakeScheduled = true
    const activity = this.runActivity()
    this.activity = activity
  }

  async runActivity() {
    // Yield once so a caller can still remove/claim queued input before the
    // turn opens; the wake itself is a durable fact, so an empty turn still
    // opens and closes (the DSH wakeup contract).
    await Promise.resolve()
    this.wakeScheduled = false
    if (this.cancelled || this.disposed) {
      this.wakeRequested = false
      return
    }
    this.busy = true
    try {
      await this.pump()
    } catch (error) {
      try {
        this.ctx.logger?.warn?.(`drugsage agent "${this.id}": turn failed: ${String(error?.stack ?? error)}`)
      } catch {
        // logging is best-effort
      }
    } finally {
      this.busy = false
      if (this.wakeRequested && !this.cancelled && !this.disposed) {
        this.wakeRequested = false
        if (this.inbox.nextTurn.length + this.inbox.nextStep.length > 0) this.beginActivity()
      }
    }
  }

  async pump() {
    do {
      const messages = []
      for (const m of this.inbox.nextTurn.splice(0)) messages.push(m)
      for (const m of this.inbox.nextStep.splice(0)) messages.push(m)
      await this.runTurn(messages)
    } while (!this.cancelled && !this.disposed && this.inbox.nextTurn.length + this.inbox.nextStep.length > 0)
  }

  endTurn(turn, reason) {
    this.session.append('turn/end', { turn, reason })
  }

  async runTurn(messages) {
    const turn = this.lastTurn + 1
    this.lastTurn = turn
    this.currentAbort = new AbortController()
    const signal = this.currentAbort.signal
    this.session.append('turn/start', { turn })
    let closed = false
    const close = (reason) => {
      if (closed) return
      closed = true
      this.endTurn(turn, reason)
    }
    try {
      for (const message of messages) {
        if (message && message.id && message.role) {
          this.session.append('user/message', message, { surfaceOp: 'append' })
        } else {
          const text = contentText(message?.content) || String(message?.text ?? '')
          this.session.append('user/message', {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
          }, { surfaceOp: 'append' })
        }
      }
      if (messages.length === 0) {
        close({ kind: 'completed' })
        return
      }
      const prompt = messages.map(messageText).join('\n')
      const task = parseTask(prompt)
      if (task.budget === 0) {
        await this.routeZeroBudgetTurn(turn, task, signal)
      } else {
        await this.searchTurn(turn, task, signal)
      }
      if (signal.aborted) {
        close({ kind: 'aborted', reason: { kind: 'user' } })
      } else {
        close({ kind: 'completed' })
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        close({ kind: 'aborted', reason: { kind: 'user' } })
        return
      }
      close({
        kind: 'error',
        error: {
          message: String(error?.message ?? error),
          code: typeof error?.code === 'string' ? error.code : 'UNKNOWN',
        },
      })
      throw error
    } finally {
      this.currentAbort = null
    }
  }

  // A plugin-composed answer is a real assistant turn even though no adapter
  // produced it: the memory composer emits its text as one `text-delta` chunk,
  // and that emitted chunk is what `assistant/message.stream` records.  The
  // message is appended inside an open step because the durable session format
  // only admits assistant messages that settle the open turn *and* step, and
  // because a step is the unit that owns an answer to the user.
  appendComposedAnswer(turn, step, text, source) {
    this.session.append('assistant/message', {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'assistant',
        content: [{ type: 'text', text }],
        // The host session schema admits `model` as the only assistant-message
        // source kind, so composed answers carry the `drugsage-*` producer
        // marker rather than a real adapter route; the recorded stream and the
        // answer text make the composer provenance explicit.
        source,
      },
      stream: [{ type: 'text-delta', index: 0, text }],
    }, { surfaceOp: 'append' })
  }

  async routeZeroBudgetTurn(turn, task, signal) {
    const routed = this.store.tasks.length > 0 ? routeTask(task, this.store.tasks, this.config) : null
    let text
    if (routed) {
      text = `B=0 routing from plugin memory: task "${task.name}" matched "${routed.matchedTask.type}/${routed.matchedTask.metric}/${routed.matchedTask.size}" ` +
        `(weight ${routed.weight.toFixed(3)}). Best verified solution from family ${routed.solution.family}: ` +
        `METRIC=${routed.solution.metric} via bash "${routed.solution.command}".`
    } else {
      text = `B=0 routing requested for task "${task.name}", but plugin memory has no verified analogous solution; no execution or model call was attempted.`
    }
    // The routing answer is one composer step: no model request is issued, so
    // this step logs no request/header and no tool lifecycle.
    const step = 1
    this.session.append('step/start', { turn, step })
    this.appendComposedAnswer(turn, step, text, { kind: 'model', provider: 'drugsage-memory', model: 'route' })
    this.session.append('step/end', { turn, step })
    if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  }

  hostTools() {
    const tools = this.ctx.get('tools')
    if (!tools || typeof tools.definitions !== 'function') throw new Error('host tools service is unavailable')
    return tools
  }

  buildRequest(signal) {
    const tools = this.hostTools()
    const definitions = tools.definitions(this)
    return {
      provider: this.options.provider,
      model: this.options.model,
      messages: this.session.deriveMessages(),
      tools: definitions.map((d) => ({ name: d.name, description: d.description, parameters: d.parameters })),
      signal,
      maxTokens: this.options.maxTokens ?? DEFAULT_MAX_TOKENS,
    }
  }

  // Native request contract: every model request is preceded by a
  // `request/header` snapshot of the envelope (provider/model plus the
  // advertised tool schemas) and by the reason that snapshot was logged.  The
  // plugin's loop is its own request series: each proposal is a fresh request
  // built from the updated forest/evidence state, so the first request opens
  // the series as `initial` and every later one carries a `series` snapshot.
  logRequestHeader(request) {
    const header = {
      config: {
        provider: request.provider,
        model: request.model,
        ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
      },
      ...(Array.isArray(request.tools) && request.tools.length > 0 ? { tools: request.tools } : {}),
    }
    const reason = this.requestHeaderLogged ? 'series' : 'initial'
    this.requestHeaderLogged = true
    this.session.append('request/header', { header, reason })
    return header
  }

  async collectStream(stream) {
    const chunks = []
    const blocks = new Map()
    const deltas = new Map()
    let finish
    for await (const chunk of stream) {
      if (!chunk || typeof chunk.type !== 'string') continue
      // Keep the adapter's own chunks verbatim: `assistant/message.stream`
      // must be the real source stream that produced the message, not a
      // post-hoc summary of it.
      chunks.push(chunk)
      if (chunk.type === 'block-end') {
        blocks.set(chunk.index, chunk.block)
      } else if (chunk.type === 'text-delta') {
        deltas.set(chunk.index, (deltas.get(chunk.index) ?? '') + chunk.text)
      } else if (chunk.type === 'tool-call-delta') {
        const prev = deltas.get(chunk.index) ?? { id: chunk.id, name: chunk.name, args: '' }
        prev.args += chunk.argumentsDelta
        if (chunk.name) prev.name = chunk.name
        deltas.set(chunk.index, prev)
      } else if (chunk.type === 'finish') {
        finish = chunk.reason
      }
    }
    const ordered = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block)
    if (ordered.length === 0) {
      for (const [index, value] of [...deltas.entries()].sort((a, b) => a[0] - b[0])) {
        if (typeof value === 'string') ordered.push({ type: 'text', text: value })
        else ordered.push({ type: 'tool-call', id: value.id, name: value.name, arguments: value.args })
      }
    }
    return { content: ordered, finish, chunks }
  }

  async modelStep(turn, step, signal, admit) {
    const llm = this.ctx.get('llm')
    if (!llm || typeof llm.stream !== 'function') throw new Error('host llm service is unavailable')
    if (!this.options.provider || !this.options.model) throw new Error('no model route configured for this agent')
    const request = this.buildRequest(signal)
    this.logRequestHeader(request)
    let response
    try {
      response = await this.collectStream(llm.stream(request))
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      throw error
    }
    if (response.finish && response.finish.kind && response.finish.kind !== 'stop' && response.finish.kind !== 'tool-calls') {
      throw new Error(`model failed: ${String(response.finish.kind)} ${String(response.finish.message ?? '')}`)
    }
    // The transcript may only advertise tool calls this loop will execute: a
    // native session log requires every advertised call id to be resolved by a
    // `tool/result` before `step/end`, and the loop deliberately refuses
    // duplicates and unusable proposals without running them.  The full model
    // content is still returned to the caller so memory/refinement accounting
    // sees everything the model proposed.
    const admitted = admit ? admit(response.content) : undefined
    const content = admitted ? response.content.filter((block) => block?.type !== 'tool-call' || admitted.has(block.id)) : response.content
    const message = {
      id: randomUUID(),
      role: 'assistant',
      content,
      source: { kind: 'model', provider: this.options.provider, model: this.options.model },
    }
    this.session.append('assistant/message', {
      turn,
      step,
      message,
      stream: response.chunks,
    }, { surfaceOp: 'append' })
    return { message, content: response.content, admitted: content, finish: response.finish }
  }

  proposalsFrom(content) {
    const proposals = []
    for (const block of content) {
      if (block?.type !== 'tool-call' || block.name !== 'bash') continue
      let args
      try {
        args = typeof block.arguments === 'string' ? JSON.parse(block.arguments) : block.arguments
      } catch {
        continue
      }
      if (!args || typeof args !== 'object') continue
      if (typeof args.command !== 'string' || args.command.trim() === '') continue
      if (typeof args.description !== 'string' || args.description.trim() === '') continue
      proposals.push({
        id: block.id,
        name: 'bash',
        arguments: block.arguments,
        args: { command: args.command, description: args.description },
      })
    }
    return proposals
  }

  async executeProposal(turn, step, proposal, signal) {
    const tools = this.hostTools()
    // The native bash tool reports a non-zero exit as ordinary output.  This
    // loop treats it as a failed sandbox run, so the plugin records the call
    // and result itself: the command is still executed by the real host tool,
    // and the logged result carries the real stdout/stderr plus the failure
    // classification the rest of the search loop (and DSH consumers) see.
    const batch = await tools.execute({
      calls: [{
        id: proposal.id,
        name: proposal.name,
        arguments: proposal.arguments,
      }],
      signal,
      agent: this,
    })
    const result = batch?.results?.[0]?.result
    const text = toolResultText(result)
    const exitMatch = /\[exit code:\s*(-?\d+)\]/.exec(text)
    const exitCode = exitMatch ? Number(exitMatch[1]) : undefined
    const isError = Boolean(result?.isError) || (exitCode !== undefined && exitCode !== 0)
    const callEvent = this.session.append('tool/call', {
      turn,
      step,
      callId: proposal.id,
      name: proposal.name,
      arguments: proposal.arguments,
    })
    this.session.append('tool/result', {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'tool',
        source: { kind: 'tool', callId: proposal.id },
        toolCallId: proposal.id,
        content: result?.content ?? [{ type: 'text', text }],
        isError,
      },
      ...(result?.error?.info ? { error: result.error.info } : {}),
      ...(result?.meta !== undefined ? { meta: result.meta } : {}),
    }, {
      surfaceOp: 'append',
      sourceEventSeqs: [callEvent.seq],
    })
    return { isError, text, meta: result?.meta, exitCode }
  }

  async searchTurn(turn, task, signal) {
    const state = {
      t: 0,
      used: 0,
      budget: task.budget,
      maxConsecutiveFailures: this.config.maxConsecutiveFailures ?? 3,
      failures: 0,
      nodes: [],
      evidence: [],
      executed: [],
      proposals: 0,
      familyVisits: {},
      familyExploit: {},
      transfer: {},
    }
    const prior = this.store.memory.R
      .filter((r) => r && r.task && typeof r.family === 'string' && Number.isFinite(r.value))
      .map((r) => ({ task: r.task, scores: [{ family: r.family, value: r.value }] }))
    for (const family of task.families) {
      state.familyVisits[family] = 1
      state.familyExploit[family] = clamp((directionAlign(0.5, task.metric) + 1) / 2, 0, 1)
      state.transfer[family] = familyTransfer(family, prior, task, this.config)
    }
    let step = 0
    while (true) {
      if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      const stop = shouldStop({
        budget: state.budget,
        used: state.used,
        consecutiveFailures: state.failures,
        maxConsecutiveFailures: state.maxConsecutiveFailures,
      })
      if (stop.stop) break
      if (state.proposals > state.budget + 6) break
      const family = selectFamily(task.families, {
        t: state.t,
        visits: state.familyVisits,
        exploit: state.familyExploit,
        transfer: state.transfer,
      }, this.config)
      const parent = state.nodes.length > 0 ? sampleParent(state.nodes, Math.random, this.config) : null
      const plan = {
        family,
        parent: parent ? parent.id : null,
        nodes: state.nodes.map((node) => node.id),
        used: state.used,
        budget: state.budget,
        evidence: [...state.evidence],
      }
      step += 1
      this.session.append('step/start', { turn, step })
      // The plan is derived entirely from plugin state (forest + memory +
      // budget) and is placed in the model request before the model runs.
      this.session.append('user/message', {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: PLAN_PREFIX + JSON.stringify(plan) }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })

      let admitted = null
      const response = await this.modelStep(turn, step, signal, (content) => {
        // Only proposals that will really reach the sandbox stay in the
        // transcript; duplicates and unusable tool calls are still counted by
        // the refinement accounting below, but they never advertise a bash
        // lifecycle the loop will not start and settle.
        admitted = new Set(this.proposalsFrom(content)
          .filter((proposal) => !isDuplicateEdit({ command: proposal.args.command }, state.executed))
          .map((proposal) => proposal.id))
        return admitted
      })
      state.proposals += 1

      const proposals = this.proposalsFrom(response.content)
      let executed = false
      let errorSignature = null
      if (proposals.length === 0) {
        recordRefinement(this.store.memory, {
          task: { type: task.type, metric: task.metric, size: task.size },
          family,
          reason: 'non-executable proposal',
        })
      }
      for (const proposal of proposals) {
        if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        const signature = editSignature({ command: proposal.args.command })
        if (!admitted || !admitted.has(proposal.id)) continue
        state.executed.push(signature)
        let outcome
        try {
          outcome = await this.executeProposal(turn, step, proposal, signal)
        } catch (error) {
          if (signal.aborted || isAbortError(error)) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
          outcome = { isError: true, text: String(error?.message ?? error) }
        }
        executed = true
        state.used += 1
        const observed = outcome.isError ? null : metricFromText(outcome.text)
        if (outcome.isError) {
          state.failures += 1
          state.evidence.push(`error: bash "${proposal.args.command}" -> ${outcome.text.slice(0, 400)}`)
          errorSignature = outcome.text.slice(0, 160)
          this.store.memory.Q.push({
            errorSignature,
            fix: `retry after inspecting: ${proposal.args.command}`,
            verified: false,
            at: Date.now(),
          })
        } else if (observed) {
          state.failures = 0
          const aligned = directionAlign(observed.value, task.metric)
          state.evidence.push(`verified ${observed.raw} via bash "${proposal.args.command}"`)
          const node = {
            id: `n${state.nodes.length + 1}`,
            family,
            parent: parent ? parent.id : null,
            score: aligned,
            metric: observed.value,
            command: proposal.args.command,
            children: 0,
          }
          if (parent) parent.children += 1
          state.nodes.push(node)
          state.familyExploit[family] = clamp((aligned + 1) / 2, 0, 1)
          recordSolution(this.store.memory, {
            task: { type: task.type, metric: task.metric, size: task.size },
            families: task.families,
            family,
            value: observed.value,
            score: aligned,
            command: proposal.args.command,
            node: node.id,
          })
          this.recordPoolSolution(task, {
            score: observed.value,
            metric: observed.value,
            command: proposal.args.command,
            family,
          })
        } else {
          // A successful process without a metric does not fabricate a node.
          state.failures = 0
          state.evidence.push(`ran bash "${proposal.args.command}" but observed no METRIC value`)
        }
        state.familyVisits[family] = (state.familyVisits[family] ?? 1) + 1
        state.t += 1
        if (state.used >= state.budget || state.proposals > state.budget + 6) break
      }
      if (errorSignature !== null) {
        const fix = matchFix(this.store.memory, errorSignature)
        if (fix) {
          recordRefinement(this.store.memory, {
            task: { type: task.type, metric: task.metric, size: task.size },
            family,
            reason: 'known fix available',
            fix,
          })
        }
      }
      this.session.append('step/end', { turn, step })
      if (!executed && proposals.length === 0) {
        // Malformed proposal: the next request re-samples with unchanged forest
        // state; the budget is only consumed by executions.
        continue
      }
    }
    await this.finishSearchTurn(turn, task, state, signal, step)
  }

  recordPoolSolution(task, solution) {
    let entry = this.store.tasks.find((candidate) => (
      candidate.task.type === task.type &&
      candidate.task.metric === task.metric &&
      candidate.task.size === task.size
    ))
    if (!entry) {
      entry = { task: { type: task.type, metric: task.metric, size: task.size }, solutions: [] }
      this.store.tasks.push(entry)
    }
    entry.solutions.push(solution)
  }

  async finishSearchTurn(turn, task, state, signal, lastStep) {
    if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    const best = state.nodes.length
      ? state.nodes.reduce((a, b) => (directionAlign(b.metric, task.metric) > directionAlign(a.metric, task.metric) ? b : a))
      : null
    let text
    if (best) {
      text = `DRUGSAGE solution-forest search complete (budget ${state.budget}, used ${state.used}). ` +
        `Best verified node ${best.id} from family ${best.family}: METRIC=${best.metric} via bash "${best.command}".`
    } else {
      const routed = this.store.tasks.length ? routeTask(task, this.store.tasks, this.config) : null
      if (routed) {
        text = `DRUGSAGE search produced no verified node; falling back to plugin memory. ` +
          `Best verified analogous solution METRIC=${routed.solution.metric} via bash "${routed.solution.command}".`
      } else {
        text = `DRUGSAGE search exhausted budget ${state.budget} without a verified metric; no verified solution is available in plugin memory.`
      }
    }
    // The answer is computed from the plugin's own solution forest over nodes
    // the model route proposed, so it is composed here in a dedicated closing
    // step instead of being attributed to the last model request: no model
    // request is issued for it and the step records no request/header.
    const step = lastStep + 1
    this.session.append('step/start', { turn, step })
    this.appendComposedAnswer(turn, step, text, {
      kind: 'model',
      provider: 'drugsage-memory',
      model: 'forest-compose',
    })
    this.session.append('step/end', { turn, step })
  }
}

function createInbox() {
  return {
    nextTurn: [],
    nextStep: [],
    remove(id) {
      let removed = false
      for (const queue of [this.nextTurn, this.nextStep]) {
        for (let i = queue.length - 1; i >= 0; i--) {
          if (queue[i]?.id === id) {
            queue.splice(i, 1)
            removed = true
          }
        }
      }
      return removed
    },
    clear() {
      this.nextTurn.length = 0
      this.nextStep.length = 0
    },
    get size() {
      return this.nextTurn.length + this.nextStep.length
    },
  }
}

function createModelHandle(agent) {
  return {
    current() {
      return { provider: agent.options.provider, model: agent.options.model }
    },
    select(next) {
      const provider = next?.provider ?? agent.options.provider
      const model = next?.model ?? agent.options.model
      agent.options = { ...agent.options, provider, model }
    },
    onChanged() {
      return () => {}
    },
  }
}

// ---------------------------------------------------------------------------
// Real DSH AgentFactory.
// ---------------------------------------------------------------------------

class DrugsageAgentFactory {
  constructor(ctx, store, config) {
    this.ctx = ctx
    this.store = store
    this.config = config
  }

  /**
   * Take durable write ownership of a fresh session when the host mounts a
   * session-persistence backend.  Without this the session only ever exists in
   * the live store, so it disappears with the Agent and cannot be replayed;
   * the native loop performs the same transfer before publishing the session.
   */
  async openDurableSession(session) {
    const persistence = this.ctx.get('sessionPersistence')
    if (!persistence || typeof persistence.create !== 'function') return undefined
    const handle = await persistence.create(session.header, {
      inheritedEventCount: session.inheritedEventCount,
    })
    return { handle, storedCount: 0 }
  }

  /**
   * Durably store the session events appended before the session was entered.
   * Events published after `sessions.enter` are routed to the same handle by
   * the persistence backend's live feed, so this cursor only ever covers the
   * pre-publication prefix and must not be replayed afterwards.
   */
  async appendUnstoredSuffix(durable, session) {
    if (!durable) return
    const suffix = session.snapshotEvents(durable.storedCount)
    if (suffix.length > 0) await durable.handle.append(suffix)
    durable.storedCount += suffix.length
  }

  async createAgent(ownerCtx, options) {
    if (!options || typeof options.sessionId !== 'string') throw new Error('createAgent requires options.sessionId')
    const sessions = this.ctx.get('sessions')
    if (!sessions || typeof sessions.prepare !== 'function') throw new Error('host sessions service is unavailable')
    const session = sessions.prepare(options.sessionId, {
      meta: options.meta,
    })
    const durable = await this.openDurableSession(session)
    const agent = new DrugsageAgent(this.ctx, session, {
      agentOptions: options.agentOptions,
      meta: options.meta,
    }, this.store, this.config)
    let detachSession
    let detachAgent
    try {
      await this.appendUnstoredSuffix(durable, session)
      detachSession = sessions.enter(session)
      sessions.announce(session)
      detachAgent = this.ctx.agents.enter(agent)
      await this.ctx.agents.announce(agent, 'startup')
      if (options.setup) {
        const commit = await options.setup(ownerCtx, agent)
        commit?.()
      }
    } catch (error) {
      try { detachAgent?.() } catch { /* rollback best effort */ }
      try { detachSession?.() } catch { /* rollback best effort */ }
      try { await durable?.handle.close() } catch { /* rollback best effort */ }
      throw error
    }
    let disposed = false
    const dispose = async () => {
      if (disposed) return
      disposed = true
      const failures = []
      // Order mirrors the native loop: settle the agent, release the durable
      // handle (draining its live buffer), then leave the session store.
      try { await agent.dispose() } catch (error) { failures.push(error) }
      try { await durable?.handle.close() } catch (error) { failures.push(error) }
      try { detachAgent?.() } catch { /* idempotent */ }
      try { detachSession?.() } catch { /* idempotent */ }
      if (failures.length > 0) throw new AggregateError(failures, `agent "${agent.id}" disposal failed`)
    }
    const handle = { agent, dispose }
    // The caller owns the handle; its fiber unload is a structural backstop.
    try {
      ownerCtx.effect(() => () => { void handle.dispose() })
    } catch {
      // A non-Cordis owner cannot register teardown; the explicit handle stays.
    }
    return handle
  }

  async resume(ownerCtx, options) {
    if (!options || typeof options.resumeSessionId !== 'string') throw new Error('resume requires options.resumeSessionId')
    const persistence = this.ctx.get('sessionPersistence')
    if (!persistence) {
      throw new Error('resume is unsupported: this orchestration plugin has no session persistence backend to replay')
    }
    // A persistence-capable host must restore the session through the normal
    // session store before resuming; this plugin does not invent history.
    const sessions = this.ctx.get('sessions')
    if (!sessions || typeof sessions.get !== 'function' || !sessions.get(options.resumeSessionId)) {
      throw new Error(`resume is unsupported: session "${options.resumeSessionId}" is not available in the live store`)
    }
    return this.createAgent(ownerCtx, {
      sessionId: options.resumeSessionId,
      agentOptions: options.agentOptions,
      signal: options.signal,
      setup: options.setup,
    })
  }
}

// ---------------------------------------------------------------------------
// Plugin entry.
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') throw new Error('ctx.provide required')
  const orchestrator = createOrchestrator(config)
  const store = {
    memory: orchestrator.memory,
    tasks: [],
    config: { ...config },
  }
  ctx.provide('drugsageForestOrchestrator', orchestrator)
  const factory = new DrugsageAgentFactory(ctx, store, config)
  ctx.effect(() => ctx.agents.setFactory(factory), 'drugsage.setFactory()')
  return { orchestrator, factory, store }
}