// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'echo-temporal-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'echoTemporalMemory';

// 宿主可见名称：运行时自测与动态上下文都按同一常量查找/注册，避免名称漂移。
export const SERVICE_NAME = `${PREFIX}Service`;
export const CONTEXT_NAME = `${PREFIX}Recall`;
export const MEMORY_HEADER = 'Relevant long-term memory';

// ---------- 预定义临床分类模板（通用化，非原文具体词表） ----------
const ENTITY_TEMPLATES = {
  medication: ['medication', 'drug', 'dose', 'prescription'],
  symptom: ['symptom', 'pain', 'tremor', 'nausea', 'fatigue'],
  condition: ['condition', 'diagnosis', 'disease', 'allergy'],
  person: ['patient', 'caregiver', 'clinician', 'doctor'],
  event: ['appointment', 'visit', 'fall', 'log'],
  preference: ['preference', 'routine', 'lifestyle'],
};

const TEMPLATE_KEYS = Object.keys(ENTITY_TEMPLATES);

function normalizeToken(t) {
  return String(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/gu)
    .map(normalizeToken)
    .filter((t) => t.length > 0);
}

// ---------- 实体模板约束 ----------
export function classifyEntity(entityType) {
  if (typeof entityType !== 'string') return null;
  const key = normalizeToken(entityType);
  for (const t of TEMPLATE_KEYS) {
    if (t === key) return t;
    if (ENTITY_TEMPLATES[t].includes(key)) return t;
  }
  return null;
}

export function createEntity(entityType, label) {
  const cls = classifyEntity(entityType);
  if (!cls) return { ok: false, reason: 'entity-type-not-in-template' };
  if (typeof label !== 'string' || label.trim() === '') {
    return { ok: false, reason: 'empty-label' };
  }
  return { ok: true, entity: { type: cls, label: label.trim(), key: `${cls}:${normalizeToken(label)}` } };
}

// ---------- 原子事实元组抽取（确定性，非模型） ----------
// 输入形如 { text, timestamp, kind }，输出原子元组数组。
// 抽取规则：按句读切分，每段生成一个 subject-predicate-object 三元组，
// subject 取首个可分类实体，predicate 取动词性词项，object 取剩余词项。
export function extractAtomicTuples(turn) {
  if (!turn || typeof turn.text !== 'string') return [];
  const ts = Number.isFinite(turn.timestamp) ? turn.timestamp : 0;
  const kind = turn.kind === 'world' || turn.kind === 'experience' ? turn.kind : 'experience';
  const segments = turn.text
    .split(/[.;!?\n]+/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const out = [];
  for (const seg of segments) {
    const tokens = tokenize(seg);
    if (tokens.length < 2) continue;
    let subject = null;
    for (const tok of tokens) {
      const cls = classifyEntity(tok);
      if (cls) {
        subject = { type: cls, label: tok };
        break;
      }
    }
    if (!subject) continue;
    const rest = tokens.filter((t) => t !== subject.label);
    if (rest.length === 0) continue;
    const predicate = rest[0];
    const object = rest.slice(1).join(' ') || predicate;
    out.push({
      kind,
      subject,
      predicate,
      object,
      timestamp: ts,
      text: seg,
      tokens,
    });
  }
  return out;
}

// ---------- 记忆网络 ----------
export function createMemoryStore() {
  return {
    worldFacts: [],
    experienceFacts: [],
    observations: [],
    revisions: [],
    nextId: 1,
  };
}

function factKey(f) {
  return `${f.subject.type}:${normalizeToken(f.subject.label)}|${f.predicate}|${normalizeToken(f.object)}`;
}

function observationKey(o) {
  return `${o.subject.type}:${normalizeToken(o.subject.label)}|${o.predicate}`;
}

// 整合：把原子元组写入对应网络；观察由原始事实去重合并并累计佐证计数；
// 矛盾时以带时间戳修订取代旧观察（旧观察保留在 revisions 中）。
export function integrate(store, tuples, now) {
  if (!store || !Array.isArray(tuples)) return { added: 0, superseded: 0 };
  const ts = Number.isFinite(now) ? now : 0;
  let added = 0;
  let superseded = 0;
  for (const t of tuples) {
    const fact = {
      id: store.nextId++,
      kind: t.kind,
      subject: t.subject,
      predicate: t.predicate,
      object: t.object,
      timestamp: t.timestamp,
      text: t.text,
      tokens: t.tokens,
    };
    if (t.kind === 'world') store.worldFacts.push(fact);
    else store.experienceFacts.push(fact);
    added++;

    const okey = observationKey(fact);
    const existing = store.observations.find((o) => observationKey(o) === okey && o.active);
    if (!existing) {
      store.observations.push({
        id: store.nextId++,
        subject: fact.subject,
        predicate: fact.predicate,
        object: fact.object,
        proofCount: 1,
        firstSeen: fact.timestamp,
        lastSeen: fact.timestamp,
        active: true,
        evidenceIds: [fact.id],
      });
    } else if (normalizeToken(existing.object) === normalizeToken(fact.object)) {
      existing.proofCount += 1;
      existing.lastSeen = Math.max(existing.lastSeen, fact.timestamp);
      existing.evidenceIds.push(fact.id);
    } else {
      // 矛盾：旧观察被取代，保留带时间戳修订
      existing.active = false;
      existing.supersededAt = ts;
      store.revisions.push({
        observationId: existing.id,
        previousObject: existing.object,
        newObject: fact.object,
        at: ts,
        evidenceId: fact.id,
      });
      store.observations.push({
        id: store.nextId++,
        subject: fact.subject,
        predicate: fact.predicate,
        object: fact.object,
        proofCount: 1,
        firstSeen: fact.timestamp,
        lastSeen: fact.timestamp,
        active: true,
        evidenceIds: [fact.id],
      });
      superseded++;
    }
  }
  return { added, superseded };
}

// ---------- 四路检索 ----------
function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [k, v] of a) {
    na += v * v;
    const w = b.get(k) || 0;
    dot += v * w;
  }
  for (const [, v] of b) nb += v * v;
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function bagOfWords(tokens) {
  const m = new Map();
  for (const t of tokens) m.set(t, (m.get(t) || 0) + 1);
  return m;
}

function bm25Score(queryTokens, docTokens, avgLen, k1 = 1.5, b = 0.75) {
  const docLen = docTokens.length;
  if (docLen === 0) return 0;
  const tf = new Map();
  for (const t of docTokens) tf.set(t, (tf.get(t) || 0) + 1);
  let score = 0;
  for (const q of new Set(queryTokens)) {
    const f = tf.get(q) || 0;
    if (f === 0) continue;
    const denom = f + k1 * (1 - b + (b * docLen) / (avgLen || 1));
    score += (f * (k1 + 1)) / denom;
  }
  return score;
}

function allFacts(store) {
  return [...store.worldFacts, ...store.experienceFacts];
}

// 四路并行检索：语义（词袋余弦）、BM25、图链接扩展、时间范围过滤。
// 返回每路的有序 id 列表。
export function retrieve(store, query, options = {}) {
  const qTokens = tokenize(query);
  const facts = allFacts(store);
  const avgLen = facts.length ? facts.reduce((s, f) => s + f.tokens.length, 0) / facts.length : 1;
  const qVec = bagOfWords(qTokens);

  const semantic = facts
    .map((f) => ({ id: f.id, s: cosine(qVec, bagOfWords(f.tokens)) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.id);

  const keyword = facts
    .map((f) => ({ id: f.id, s: bm25Score(qTokens, f.tokens, avgLen) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.id);

  // 图链接扩展：从语义/关键词命中的事实出发，沿共享 subject 或 object 的边扩展一跳
  const seed = new Set([...semantic.slice(0, 5), ...keyword.slice(0, 5)]);
  const graph = [];
  const seen = new Set();
  for (const f of facts) {
    if (!seed.has(f.id)) continue;
    for (const g of facts) {
      if (g.id === f.id || seen.has(g.id)) continue;
      const shareSubject =
        g.subject.type === f.subject.type &&
        normalizeToken(g.subject.label) === normalizeToken(f.subject.label);
      const shareObject = normalizeToken(g.object) === normalizeToken(f.object);
      if (shareSubject || shareObject) {
        seen.add(g.id);
        graph.push(g.id);
      }
    }
  }

  // 时间范围过滤
  const from = Number.isFinite(options.from) ? options.from : -Infinity;
  const to = Number.isFinite(options.to) ? options.to : Infinity;
  const temporal = facts
    .filter((f) => f.timestamp >= from && f.timestamp <= to)
    .sort((a, b) => b.timestamp - a.timestamp)
    .map((f) => f.id);

  return { semantic, keyword, graph, temporal };
}

// 倒数排名融合
export function reciprocalRankFusion(lists, k = 60) {
  const scores = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    list.forEach((id, idx) => {
      scores.set(id, (scores.get(id) || 0) + 1 / (k + idx + 1));
    });
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id, s]) => ({ id, score: s }));
}

// 确定性交叉编码器式重排：实体重叠 + 词项重叠 + 时间邻近
export function crossEncoderRerank(store, query, candidates, now) {
  const qTokens = new Set(tokenize(query));
  const ts = Number.isFinite(now) ? now : 0;
  const byId = new Map(allFacts(store).map((f) => [f.id, f]));
  return candidates
    .map((c) => {
      const f = byId.get(c.id);
      if (!f) return { ...c, rerank: -Infinity };
      const overlap = f.tokens.filter((t) => qTokens.has(t)).length / (f.tokens.length || 1);
      const entityHit = qTokens.has(normalizeToken(f.subject.label)) ? 1 : 0;
      const proximity = 1 / (1 + Math.abs(ts - f.timestamp) / 86400000);
      return { ...c, rerank: 0.5 * overlap + 0.3 * entityHit + 0.2 * proximity };
    })
    .sort((a, b) => b.rerank - a.rerank);
}

// Proof-Count Boost：对数归一化，上限 5%
export function proofCountBoost(proofCount) {
  const c = Number.isFinite(proofCount) && proofCount > 0 ? proofCount : 0;
  if (c <= 1) return 1;
  const lift = Math.min(0.05, 0.05 * (Math.log(c) / Math.log(149)));
  return 1 + lift;
}

// Ebbinghaus 式线性遗忘衰减：久未重复的事实降低检索优先级
export function forgettingDecay(lastSeen, now, halfLifeMs = 7 * 86400000) {
  const age = Math.max(0, now - lastSeen);
  return Math.max(0, 1 - age / (2 * halfLifeMs));
}

// 完整检索管线
export function searchMemory(store, query, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : 0;
  const lists = retrieve(store, query, options);
  const fused = reciprocalRankFusion([lists.semantic, lists.keyword, lists.graph, lists.temporal]);
  const reranked = crossEncoderRerank(store, query, fused, now);
  const obsByKey = new Map();
  for (const o of store.observations) {
    if (o.active) obsByKey.set(observationKey(o), o);
  }
  const byId = new Map(allFacts(store).map((f) => [f.id, f]));
  return reranked
    .map((c) => {
      const f = byId.get(c.id);
      if (!f) return null;
      const obs = obsByKey.get(observationKey(f));
      const boost = obs ? proofCountBoost(obs.proofCount) : 1;
      const decay = forgettingDecay(f.timestamp, now);
      return { fact: f, score: c.rerank * boost * decay, boost, decay };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
}

// ---------- 插件装配 ----------
export function apply(ctx, config = {}) {
  const store = createMemoryStore();
  const maxItems = Number.isFinite(config.maxItems) ? config.maxItems : 5;
  const halfLifeMs = Number.isFinite(config.halfLifeMs) ? config.halfLifeMs : 7 * 86400000;
  let lastQuery = '';

  const service = {
    integrateTurn(turn, now) {
      const tuples = extractAtomicTuples(turn);
      return integrate(store, tuples, now);
    },
    search(query, options = {}) {
      lastQuery = typeof query === 'string' ? query : '';
      return searchMemory(store, lastQuery, { ...options, halfLifeMs });
    },
    snapshot() {
      return {
        worldFacts: store.worldFacts.length,
        experienceFacts: store.experienceFacts.length,
        observations: store.observations.filter((o) => o.active).length,
        revisions: store.revisions.length,
      };
    },
  };

  ctx.provide(SERVICE_NAME, service);

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    text: () => {
      if (!lastQuery) return '';
      const hits = searchMemory(store, lastQuery, { now: Date.now(), halfLifeMs }).slice(0, maxItems);
      if (hits.length === 0) return '';
      const lines = hits.map((h) => `- [${h.fact.kind}] ${h.fact.text}`);
      return `${MEMORY_HEADER} (${hits.length}):\n${lines.join('\n')}`;
    },
  });

  return service;
}
