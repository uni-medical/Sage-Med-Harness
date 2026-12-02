/** RSI — retrieval-skill improvement with a real evaluation basis.
 * Candidates are query-strategy guidance variants; evaluation replays REAL CLI
 * searches against the gold set built by data/eval-tasks.json (structured
 * capability metadata), macro hit@10. Zero LLM cost, fully reproducible.
 * State machine: created → generating → candidate-frozen → evaluating →
 * evaluated → adopted | rejected (+ failed / cancelled / unknown on errors). */
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import { cliSearch } from './cli.js'
import { isRecord } from './legacy-state.js'
import {createLegacyAtomicState} from './atomic-legacy-state.js'

const clone=value=>JSON.parse(JSON.stringify(value))

/** Chinese rewrites for eval tasks — authored independently of gold
 * construction (gold used only English structured capabilities matching). */
const ZH_QUERY = {
  'scrna-de': '单细胞转录组差异表达分析',
  'protein-structure': '蛋白质结构预测',
  'pubmed-search': 'PubMed 文献检索',
  'drug-interaction': '药物相互作用查询',
  'clinical-nlp': '临床文本去标识化处理',
  'genomics-alignment': '序列比对 BLAST',
  'pathway-enrichment': '通路富集分析',
  'chem-informatics': '分子性质查询 化合物检索',
  'imaging-radiology': '医学影像分割分析',
  'epidemiology-stats': '流行病学生存分析统计',
  'microbial-genome': '微生物基因组组装',
  'variant-annotation': '变异注释 VCF 临床遗传',
}

export const STRATEGIES = [
  {
    id: 'S0-baseline',
    label: '基线：单查询英文医学术语',
    protocol: [
      '1. 先检索：med_cli args=["search",query,"--limit","8"]。检索词优先用英文医学术语（如 single-cell differential expression）。',
    ],
    async queriesFor(cfg, task) { return [{ q: task.query }] },
  },
  {
    id: 'S1-bilingual',
    label: '候选：中英双语重试',
    protocol: [
      '1. 先检索：med_cli args=["search",query,"--limit","8"]。检索词优先用英文医学术语；若结果不足，用中文医学术语重试一次（如「单细胞 差异表达」）。',
    ],
    async queriesFor(cfg, task) {
      const qs = [{ q: task.query }]
      const zh = ZH_QUERY[task.id]
      if (zh) qs.push({ q: zh })
      return qs
    },
  },
  {
    id: 'S2-type-rotation',
    label: '候选：类型轮换（skill/mcp 各一次）',
    protocol: [
      '1. 先检索：med_cli args=["search",query,"--limit","8"]。若不确定组件形态，先按 type=skill 再按 type=mcp 各检索一次，合并去重后取前若干。',
    ],
    async queriesFor(cfg, task) {
      return [{ q: task.query, type: 'skill' }, { q: task.query, type: 'mcp' }]
    },
  },
  {
    id: 'S3-instrumental',
    label: '候选：工具化后缀扩展',
    protocol: [
      '1. 先检索：med_cli args=["search",query,"--limit","8"]。在核心医学术语后追加工具化词（tool / database / analysis）再检索一次，覆盖以功能而非领域命名的组件。',
    ],
    async queriesFor(cfg, task) {
      return [{ q: task.query }, { q: `${task.query} tool` }]
    },
  },
  {
    id: 'S4-zh-only',
    label: '对照：仅中文查询（预期劣于英文）',
    protocol: [
      '1. 先检索：med_cli args=["search",query,"--limit","8"]。仅用中文医学词检索一次，不附英文；用于验证目录对中文查询的召回是否低于英文术语。',
    ],
    async queriesFor(cfg, task) {
      return [{ q: ZH_QUERY[task.id] ?? task.query }]
    },
  },
]

export function defaultState() {
  return {
    schemaVersion: 1,
    adopted: { strategyId: 'S0-baseline', adoptedAt: null, score: null },
    records: [],
  }
}

function validState(state) {
  const strategy = id => STRATEGIES.some(row => row.id === id)
  const score = value => value === null || typeof value === 'number' && Number.isFinite(value)
  const evaluation = value => isRecord(value) && strategy(value.strategyId) && score(value.score)
    && Array.isArray(value.perTask) && value.perTask.every(task => isRecord(task) && typeof task.taskId === 'string')
  const states = new Set(['created', 'generating', 'candidate-frozen', 'evaluating', 'evaluated', 'adopted', 'rejected', 'failed', 'cancelled', 'unknown'])
  return isRecord(state) && state.schemaVersion === 1 && isRecord(state.adopted)
    && strategy(state.adopted.strategyId) && score(state.adopted.score)
    && (state.adopted.adoptedAt === null || typeof state.adopted.adoptedAt === 'string')
    && Array.isArray(state.records) && state.records.every(record => isRecord(record)
      && typeof record.id === 'string' && states.has(record.state)
      && strategy(record.candidateStrategyId) && strategy(record.baselineStrategyId)
      && (record.candidateEval === undefined || evaluation(record.candidateEval))
      && (record.baselineEval === undefined || evaluation(record.baselineEval)))
}

export class Rsi {
  constructor(storeDir, options = {}) {
    this.file = path.join(storeDir, 'rsi.json')
    this.persistence=createLegacyAtomicState(this.file,{...options,kind:'RSI',initialState:defaultState,validate:validState})
    this.state = this.persistence.read()
  }
  /** Publish in memory only after one locked atomic replacement succeeds. */
  save(next = this.state) {
    if(this.unavailable)throw this.unavailable
    try { this.state=this.persistence.commit(next);this.lastSaveWarning=this.persistence.warning() }
    catch(error) {
      try { this.state=this.persistence.read() }
      catch(unavailable) { this.unavailable=unavailable;throw unavailable }
      throw error
    }
  }
  get state() { if(this.unavailable)throw this.unavailable;return this._state }
  set state(value) { this._state=value }
  reload() {
    if(this.cycleRunning)throw Object.assign(new Error('Wait for the current RSI cycle before reloading'),{code:'LEGACY_STATE_BUSY',status:409})
    try { const state=this.persistence.read();this.unavailable=null;this.state=state;return this.state }
    catch(error) { this.unavailable=error;throw error }
  }
  adoptedStrategy() {
    return STRATEGIES.find(s => s.id === this.state.adopted.strategyId) ?? STRATEGIES[0]
  }
  snapshot() {
    return {
      adopted: { ...this.state.adopted, label: this.adoptedStrategy().label },
      strategies: STRATEGIES.map(s => ({ id: s.id, label: s.label, protocol: s.protocol })),
      records: this.state.records,
    }
  }

  /** Full RSI cycle. Each transition commits a fresh state; never retain a
   * mutable record reference across a write failure or an awaited evaluation. */
  async runCycle(cfg, tasks, { strategyId, signal } = {}) {
    if(this.cycleRunning)throw Object.assign(new Error('An RSI cycle is already running'),{code:'LEGACY_STATE_BUSY',status:409})
    const candidate = STRATEGIES.find(s => s.id === strategyId) ?? this.pickNextCandidate()
    const baselineStrategy=this.adoptedStrategy()
    const record = {
      id: `rsi-${Date.now().toString(36)}-${randomUUID().slice(0,8)}`,
      createdAt: new Date().toISOString(),
      candidateStrategyId: candidate.id,
      baselineStrategyId: baselineStrategy.id,
      state: 'created',
    }
    const update=change=>{
      const next=clone(this.state),current=next.records.find(row=>row.id===record.id)
      if(!current)throw Object.assign(new Error('RSI record changed; reload before continuing'),{code:'LEGACY_STATE_CONFLICT',status:409,legacyAtomicWrite:true})
      change(current,next);this.save(next)
    }
    this.cycleRunning=true
    try {
      const next=clone(this.state);next.records.push(record);this.save(next)
      update(current=>{current.state='generating'})
      // generation = candidate selection is deterministic (failure-mode aware pick recorded below)
      const basis=this.generationBasis(candidate)
      update(current=>{current.generationBasis=basis;current.state='candidate-frozen'})
      update(current=>{current.state='evaluating'})
      const baseline = await this.evaluate(cfg, baselineStrategy, tasks, signal)
      const candidateEval = await this.evaluate(cfg, candidate, tasks, signal)
      update(current=>{current.baselineEval=baseline;current.candidateEval=candidateEval;current.state='evaluated'})
      // Auto-verdict on the real evaluation basis: adopt only on strict
      // improvement. A tie keeps the current baseline — adopting an equal-score
      // candidate would change guidance without any measured gain.
      const base = baseline.score
      const cand = candidateEval.score
      if (typeof cand === 'number' && typeof base === 'number') {
        if (cand > base) {
          update((current,next)=>{
            current.state='adopted';current.verdict={action:'adopted',at:new Date().toISOString(),note:`candidate ${cand} > baseline ${base}`}
            next.adopted={strategyId:current.candidateStrategyId,adoptedAt:new Date().toISOString(),score:candidateEval.score}
          })
        } else if (cand < base) {
          update(current=>{current.state='rejected';current.verdict={action:'rejected',at:new Date().toISOString(),reason:`candidate ${cand} < baseline ${base}`}})
        } else {
          update(current=>{current.verdict={action:'no-improvement',at:new Date().toISOString(),note:`candidate ${cand} = baseline ${base}; baseline kept`}})
        }
      }
    } catch (err) {
      // A failed persistence/CAS must not be followed by an implicit retry that
      // saves a detached record or overwrites the competing writer's state.
      if(!err?.legacyAtomicWrite&&err?.code!=='LEGACY_STATE_UNAVAILABLE')update(current=>{current.state='failed';current.error=String(err?.message??err)})
      throw err
    } finally {
      this.cycleRunning=false
    }
    return this.state.records.find(row=>row.id===record.id)
  }

  generationBasis(candidate) {
    const lastEval = [...this.state.records].reverse().find(r => r.candidateEval)?.candidateEval
    const zeroTasks = lastEval ? lastEval.perTask.filter(t => (t.hits ?? 0) === 0).map(t => t.taskId) : []
    if (candidate.id === 'S0-baseline') return 'baseline anchor (always first)'
    if (zeroTasks.length) return `targets zero-hit tasks from last evaluation: ${zeroTasks.join(', ')}`
    return `round-robin over unadopted strategies (evaluated so far: ${this.evaluatedIds().join(', ') || 'none'})`
  }
  evaluatedIds() { return this.state.records.filter(r => r.candidateEval).map(r => r.candidateStrategyId) }
  pickNextCandidate() {
    for (const s of STRATEGIES.slice(1)) {
      if (!this.evaluatedIds().includes(s.id)) return s
    }
    return STRATEGIES[1]
  }

  /** Real evaluation: replay CLI searches per task; macro hit@10. */
  async evaluate(cfg, strategy, tasks, signal) {
    const perTask = []
    for (const task of tasks) {
      const queries = await strategy.queriesFor(cfg, task)
      const seen = new Set()
      const ranked = []
      for (const spec of queries) {
        let rows = []
        try {
          rows = await cliSearch(cfg, { query: spec.q, type: spec.type, limit: 10, signal })
        } catch (err) {
          perTask.push({ taskId: task.id, query: spec.q, error: String(err?.message ?? err) })
          continue
        }
        for (const r of rows) {
          if (!seen.has(r.id)) { seen.add(r.id); ranked.push(r.id) }
        }
      }
      const top10 = ranked.slice(0, 10)
      const gold = task.goldEntryIds ?? []
      const hits = gold.filter(g => top10.includes(g)).length
      perTask.push({
        taskId: task.id,
        queries: queries.map(q => q.q + (q.type ? ` [${q.type}]` : '')),
        goldCount: gold.length,
        hits,
        hitRate: gold.length ? +(hits / gold.length).toFixed(4) : null,
        top3: top10.slice(0, 3),
      })
    }
    const rates = perTask.filter(t => typeof t.hitRate === 'number').map(t => t.hitRate)
    const score = rates.length ? +(rates.reduce((a, b) => a + b, 0) / rates.length).toFixed(4) : null
    return { strategyId: strategy.id, ranAt: new Date().toISOString(), score, perTask }
  }

  adopt(recordId) {
    if(this.cycleRunning)throw Object.assign(new Error('Wait for the current RSI cycle before changing its verdict'),{code:'LEGACY_STATE_BUSY',status:409})
    const next=clone(this.state),r = next.records.find(x => x.id === recordId)
    if (!r || r.state !== 'evaluated') throw new Error('record not in evaluated state')
    r.state = 'adopted'
    r.verdict = { action: 'adopted', at: new Date().toISOString() }
    const ce = r.candidateEval
    next.adopted = { strategyId: r.candidateStrategyId, adoptedAt: new Date().toISOString(), score: ce?.score ?? null }
    this.save(next)
    return this.state.records.find(x=>x.id===recordId)
  }
  reject(recordId, reason) {
    if(this.cycleRunning)throw Object.assign(new Error('Wait for the current RSI cycle before changing its verdict'),{code:'LEGACY_STATE_BUSY',status:409})
    const next=clone(this.state),r = next.records.find(x => x.id === recordId)
    if (!r || r.state !== 'evaluated') throw new Error('record not in evaluated state')
    r.state = 'rejected'
    r.verdict = { action: 'rejected', at: new Date().toISOString(), reason: reason ?? '' }
    this.save(next)
    return this.state.records.find(x=>x.id===recordId)
  }
}
