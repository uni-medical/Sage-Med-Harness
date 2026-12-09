// LOCKED: false
// LOCKED: false
export const name = 'pathloop-judgment-feedback';
export const inject = [];

const SERVICE_KEY = 'pathloopJudgment';
const PREFIX = 'pathloop-judgment';
const DEFAULT_TAU_ROUTE = 6;
const DEFAULT_DELTA = 2;
const DEFAULT_MAX_ITERATIONS = 2;

/**
 * 零配置安装（cordis.patch.yml 不携带 config）时使用的最小知识库。
 * Pathology-Wiki 的完整实现包含 48 个亚型条目，此处只保留可路由的最小卡片集，
 * 用于让评价服务在没有宿主知识库时仍能工作。
 */
export const DEFAULT_WIKI = [
  {
    id: 'IDC',
    name: 'invasive ductal carcinoma',
    aliases: ['ductal carcinoma nos', 'infiltrating ductal carcinoma'],
    organ: 'breast',
    terms: ['desmoplasia', 'tubule formation', 'nuclear atypia'],
    differentials: ['ILC'],
  },
  {
    id: 'ILC',
    name: 'invasive lobular carcinoma',
    aliases: ['infiltrating lobular carcinoma'],
    organ: 'breast',
    terms: ['single file', 'e cadherin loss'],
    differentials: ['IDC'],
  },
  {
    id: 'DCIS',
    name: 'ductal carcinoma in situ',
    aliases: [],
    organ: 'breast',
    terms: ['cribriform', 'comedo necrosis'],
    differentials: ['IDC'],
  },
];

// ---------- 纯逻辑：文本规范化与词法路由 ----------

export function normalizeText(text) {
  if (typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function tokenize(text) {
  const norm = normalizeText(text);
  if (!norm) return [];
  return norm.split(' ').filter((t) => t.length > 0);
}

export function tokenSet(text) {
  return new Set(tokenize(text));
}

function asArray(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string');
  if (typeof v === 'string') return [v];
  return [];
}

/**
 * 规范化引用列表：模型返回的引用是 {cardId, field, text} 对象而不是裸字符串，
 * 因此不能复用只保留字符串的 asArray，否则引用会被静默丢弃。
 */
function asCitationArray(v) {
  if (v == null) return [];
  const list = Array.isArray(v) ? v : [v];
  return list
    .filter((c) => c && typeof c === 'object' && typeof c.cardId === 'string' && c.cardId)
    .map((c) => ({
      cardId: c.cardId,
      field: typeof c.field === 'string' ? c.field : null,
      text: typeof c.text === 'string' ? c.text : null,
    }));
}

/**
 * 判定短语是否作为连续词序列出现在文档 token 中。
 * 使用词边界而不是原始子串匹配，避免 'noninvasive ductal carcinomatosis'
 * 误命中名称 'invasive ductal carcinoma'。
 */
export function containsPhrase(docTokens, phraseTokens) {
  if (!Array.isArray(docTokens) || !Array.isArray(phraseTokens)) return false;
  if (phraseTokens.length === 0 || docTokens.length < phraseTokens.length) return false;
  const n = phraseTokens.length;
  for (let i = 0; i + n <= docTokens.length; i += 1) {
    let hit = true;
    for (let j = 0; j < n; j += 1) {
      if (docTokens[i + j] !== phraseTokens[j]) {
        hit = false;
        break;
      }
    }
    if (hit) return true;
  }
  return false;
}

/**
 * 校验并规范化知识卡。非法输入抛错。
 * card: { id, name, aliases?, organ?, terms?, differentials? }
 */
export function normalizeCard(card) {
  if (!card || typeof card !== 'object') {
    throw new TypeError('card must be an object');
  }
  if (typeof card.id !== 'string' || card.id.length === 0) {
    throw new TypeError('card.id must be a non-empty string');
  }
  if (typeof card.name !== 'string' || card.name.length === 0) {
    throw new TypeError('card.name must be a non-empty string');
  }
  return {
    id: card.id,
    name: card.name,
    aliases: asArray(card.aliases),
    organ: typeof card.organ === 'string' ? card.organ : '',
    terms: asArray(card.terms),
    differentials: asArray(card.differentials),
  };
}

export function normalizeWiki(cards) {
  if (!Array.isArray(cards)) {
    throw new TypeError('wiki must be an array of cards');
  }
  const out = cards.map(normalizeCard);
  const seen = new Set();
  for (const c of out) {
    if (seen.has(c.id)) throw new Error(`duplicate card id: ${c.id}`);
    seen.add(c.id);
  }
  return out;
}

/**
 * 单卡匹配分：名称/别名命中 6 分，器官命中 2 分，重叠词每项 1 分。
 * 名称、别名与词条都按“整词序列包含”判定：
 * 一个多词词条（如 'tubule formation'）最多贡献 1 分，而不是按 token 计分。
 */
export function scoreCard(docTokens, docSet, card) {
  let score = 0;
  const names = [card.name, ...card.aliases];
  for (const n of names) {
    if (containsPhrase(docTokens, tokenize(n))) {
      score += 6;
      break;
    }
  }
  if (card.organ) {
    const organTokens = tokenize(card.organ);
    if (organTokens.length > 0 && organTokens.every((t) => docSet.has(t))) {
      score += 2;
    }
  }
  const seenTerms = new Set();
  for (const term of card.terms) {
    const phraseTokens = tokenize(term);
    if (phraseTokens.length === 0) continue;
    const key = phraseTokens.join(' ');
    if (seenTerms.has(key)) continue;
    seenTerms.add(key);
    if (containsPhrase(docTokens, phraseTokens)) score += 1;
  }
  return score;
}

function rankNormalized(text, cards) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  const docTokens = tokenize(text);
  const docSet = new Set(docTokens);
  const scored = cards.map((card) => ({
    card,
    score: scoreCard(docTokens, docSet, card),
  }));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0;
  });
  return scored;
}

/**
 * 词法路由：resolve(d) = argmax_c s(d, c)。
 * 返回按分数降序的候选列表（同分按 id 字典序稳定排序），包含 0 分卡片。
 */
export function routeDiagnosis(text, wiki) {
  return rankNormalized(text, normalizeWiki(wiki));
}

/**
 * 确定性回退裁决：
 * top 分 > tauRoute（严格）且不存在同器官竞争者分数 >= top - delta（含边界）时 pass。
 * 原描述低于阈值时优先报告阈值原因；跨器官同分不构成竞争者。
 */
function fallbackFromRanked(ranked, options = {}) {
  const tauRoute = Number.isFinite(options.tauRoute) ? options.tauRoute : DEFAULT_TAU_ROUTE;
  const delta = Number.isFinite(options.delta) ? options.delta : DEFAULT_DELTA;
  if (ranked.length === 0) {
    return {
      verdict: 'revise',
      matched: null,
      supported: [],
      missing: ['no knowledge card available'],
      preferred: null,
      diff: [],
      corrected: null,
      citations: [],
      scores: [],
      reason: 'empty-wiki',
    };
  }
  const top = ranked[0];
  const topOrgan = top.card.organ;
  const competitor =
    ranked
      .slice(1)
      .find(
        (r) => topOrgan && r.card.organ === topOrgan && r.score >= top.score - delta,
      ) ?? null;
  const aboveThreshold = top.score > tauRoute;
  const pass = aboveThreshold && !competitor;
  const diff = ranked
    .slice(1)
    .filter((r) => r.score > 0)
    .slice(0, 5)
    .map((r) => ({ id: r.card.id, name: r.card.name, score: r.score }));
  let reason;
  if (pass) reason = 'threshold-pass';
  else if (!aboveThreshold) reason = 'below-threshold';
  else reason = 'organ-competitor';
  const missing = pass
    ? []
    : competitor
      ? [`discriminating evidence between ${top.card.name} and ${competitor.card.name}`]
      : [`insufficient lexical support for ${top.card.name}`];
  const citations = [{ cardId: top.card.id, field: 'name', text: top.card.name }];
  if (!pass && competitor) {
    citations.push({
      cardId: competitor.card.id,
      field: 'name',
      text: competitor.card.name,
    });
  }
  return {
    verdict: pass ? 'pass' : 'revise',
    matched: { id: top.card.id, name: top.card.name, score: top.score },
    supported: pass ? [top.card.name] : [],
    missing,
    preferred: pass ? null : top.card.name,
    diff,
    corrected: null,
    citations,
    scores: ranked.map((r) => ({ id: r.card.id, score: r.score })),
    reason,
  };
}

export function fallbackVerdict(text, wiki, options = {}) {
  return fallbackFromRanked(rankNormalized(text, normalizeWiki(wiki)), options);
}

/**
 * 校验模型裁决 JSON 结构，缺失字段补默认值，非法 verdict 抛错。
 */
export function normalizeVerdict(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('verdict must be an object');
  }
  const verdict = raw.verdict;
  if (verdict !== 'pass' && verdict !== 'revise') {
    throw new Error(`invalid verdict: ${String(verdict)}`);
  }
  return {
    verdict,
    matched: raw.matched ?? null,
    supported: asArray(raw.supported),
    missing: asArray(raw.missing),
    preferred: typeof raw.preferred === 'string' ? raw.preferred : null,
    diff: asArray(raw.diff),
    corrected: typeof raw.corrected === 'string' ? raw.corrected : null,
    citations: asCitationArray(raw.citations),
    scores: Array.isArray(raw.scores) ? raw.scores : [],
    reason: typeof raw.reason === 'string' ? raw.reason : 'model',
  };
}

/**
 * 构造裁决提示词：原描述 + 匹配卡 + 鉴别卡。
 */
function buildPromptFromRanked(text, cards, ranked) {
  if (ranked.length === 0) {
    return { prompt: '', matched: null, differentials: [] };
  }
  const top = ranked[0].card;
  const byId = new Map(cards.map((c) => [c.id, c]));
  const differentials = top.differentials.map((id) => byId.get(id)).filter(Boolean);
  const lines = [];
  lines.push('DRAFT DIAGNOSIS:');
  lines.push(String(text ?? ''));
  lines.push('');
  lines.push('MATCHED CARD:');
  lines.push(JSON.stringify(top));
  if (differentials.length > 0) {
    lines.push('');
    lines.push('DIFFERENTIAL CARDS:');
    for (const d of differentials) lines.push(JSON.stringify(d));
  }
  lines.push('');
  lines.push(
    'Return JSON with keys: verdict (pass|revise), supported, missing, preferred, diff, corrected, citations.',
  );
  return { prompt: lines.join('\n'), matched: top, differentials };
}

export function buildJudgmentPrompt(text, wiki, options = {}) {
  const cards = normalizeWiki(wiki);
  return buildPromptFromRanked(text, cards, rankNormalized(text, cards));
}

/**
 * 执行一次裁决：优先使用注入的 judge 函数，否则确定性回退。
 * options: { tauRoute, delta, judge }
 */
function judgeWithCards(text, cards, options = {}) {
  return (async () => {
    const ranked = rankNormalized(text, cards);
    const judgeFn = options.judge;
    if (typeof judgeFn === 'function') {
      const built = buildPromptFromRanked(text, cards, ranked);
      if (built.matched) {
        const raw = await judgeFn(built.prompt, {
          matched: built.matched,
          differentials: built.differentials,
        });
        return normalizeVerdict(raw);
      }
    }
    return fallbackFromRanked(ranked, options);
  })();
}

export async function judge(text, wiki, options = {}) {
  return judgeWithCards(text, normalizeWiki(wiki), options);
}

/**
 * 判定-执行闭环：revise 时把反馈交给 reexamine，循环至 pass 或达上限 L。
 * reexamine(feedback) 返回新的草稿文本；未提供则立即停止。
 */
function runLoopWithCards(initialText, cards, options = {}) {
  return (async () => {
    const maxIterations = Number.isInteger(options.maxIterations)
      ? options.maxIterations
      : DEFAULT_MAX_ITERATIONS;
    if (maxIterations < 0) throw new Error('maxIterations must be >= 0');
    const reexamine = options.reexamine;
    const trace = [];
    let text = initialText;
    let verdict = await judgeWithCards(text, cards, options);
    trace.push({ iteration: 0, text, verdict });
    let i = 0;
    while (verdict.verdict === 'revise' && i < maxIterations) {
      if (typeof reexamine !== 'function') break;
      const feedback = buildFeedback(verdict);
      const next = await reexamine(feedback);
      if (typeof next !== 'string' || next.length === 0) break;
      text = next;
      i += 1;
      verdict = await judgeWithCards(text, cards, options);
      trace.push({ iteration: i, text, verdict });
    }
    return {
      finalText: text,
      verdict,
      iterations: i,
      exhausted: verdict.verdict === 'revise' && i >= maxIterations,
      trace,
    };
  })();
}

export function runJudgmentLoop(initialText, wiki, options = {}) {
  return runLoopWithCards(initialText, normalizeWiki(wiki), options);
}

/**
 * 把 revise 裁决转成执行端反馈：缺失项 + 首选诊断 + 高倍再检查指令。
 */
export function buildFeedback(verdict) {
  if (!verdict || verdict.verdict !== 'revise') {
    return { action: 'none', missing: [], preferred: null, instruction: '' };
  }
  const missing = asArray(verdict.missing);
  const preferred = verdict.preferred;
  const parts = [];
  if (missing.length > 0) parts.push(`missing evidence: ${missing.join('; ')}`);
  if (preferred) parts.push(`preferred diagnosis: ${preferred}`);
  parts.push('re-examine at 20x magnification');
  return {
    action: 'reexamine',
    missing,
    preferred,
    instruction: parts.join(' | '),
  };
}

// ---------- 纯逻辑：结果信号与信用分配 ----------

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('vectors must be arrays');
  }
  if (a.length !== b.length) throw new Error('vector length mismatch');
  if (a.length === 0) throw new Error('empty vector');
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new TypeError('vector entries must be finite numbers');
    }
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * 结果信号 o = cos(Etext(d), Etext(GT))。
 */
export function outcomeSignal(draft, groundTruth, embed) {
  if (typeof embed !== 'function') throw new TypeError('embed must be a function');
  const a = embed(String(draft ?? ''));
  const b = embed(String(groundTruth ?? ''));
  return cosineSimilarity(a, b);
}

/**
 * 受控候选优势：A(m) = mean(o | m retrieved) - mean(o | m not retrieved)。
 * records: [{ memoryId, retrieved: boolean, outcome: number }]
 */
export function creditAssignment(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const byMemory = new Map();
  for (const r of records) {
    if (!r || typeof r.memoryId !== 'string') {
      throw new TypeError('record.memoryId must be a string');
    }
    if (!Number.isFinite(r.outcome)) {
      throw new TypeError('record.outcome must be finite');
    }
    if (!byMemory.has(r.memoryId)) {
      byMemory.set(r.memoryId, { yes: [], no: [] });
    }
    const bucket = byMemory.get(r.memoryId);
    if (r.retrieved) bucket.yes.push(r.outcome);
    else bucket.no.push(r.outcome);
  }
  const mean = (xs) => (xs.length === 0 ? 0 : xs.reduce((s, x) => s + x, 0) / xs.length);
  const out = [];
  for (const [memoryId, bucket] of byMemory) {
    out.push({
      memoryId,
      advantage: mean(bucket.yes) - mean(bucket.no),
      retrievedCount: bucket.yes.length,
      notRetrievedCount: bucket.no.length,
    });
  }
  out.sort((a, b) => (a.memoryId < b.memoryId ? -1 : a.memoryId > b.memoryId ? 1 : 0));
  return out;
}

// ---------- 插件装配 ----------

export function apply(ctx, config = {}) {
  const installCards = normalizeWiki(config.wiki === undefined ? DEFAULT_WIKI : config.wiki);
  const installTauRoute = Number.isFinite(config.tauRoute) ? config.tauRoute : DEFAULT_TAU_ROUTE;
  const installDelta = Number.isFinite(config.delta) ? config.delta : DEFAULT_DELTA;
  const installMaxIterations = Number.isInteger(config.maxIterations)
    ? config.maxIterations
    : DEFAULT_MAX_ITERATIONS;
  const installJudge = typeof config.judge === 'function' ? config.judge : null;

  // 调用级选项优先于安装配置：宿主可以按病例/知识库版本覆盖 wiki 与阈值。
  function resolveOptions(opts = {}) {
    const o = opts && typeof opts === 'object' ? opts : {};
    return {
      cards: o.wiki === undefined ? installCards : normalizeWiki(o.wiki),
      tauRoute: Number.isFinite(o.tauRoute) ? o.tauRoute : installTauRoute,
      delta: Number.isFinite(o.delta) ? o.delta : installDelta,
      maxIterations: Number.isInteger(o.maxIterations) ? o.maxIterations : installMaxIterations,
      judge: typeof o.judge === 'function' ? o.judge : installJudge,
      reexamine: typeof o.reexamine === 'function' ? o.reexamine : undefined,
    };
  }

  const stats = {
    sessions: new Map(),
    totalEvents: 0,
    verdicts: { pass: 0, revise: 0 },
  };

  function sessionStats(sessionId) {
    if (!stats.sessions.has(sessionId)) {
      stats.sessions.set(sessionId, { events: 0, verdicts: { pass: 0, revise: 0 } });
    }
    return stats.sessions.get(sessionId);
  }

  const service = {
    name: SERVICE_KEY,
    wikiSize: () => installCards.length,
    route: (text, opts = {}) => rankNormalized(text, resolveOptions(opts).cards),
    judge: async (text, opts = {}) => {
      const r = resolveOptions(opts);
      return judgeWithCards(text, r.cards, {
        tauRoute: r.tauRoute,
        delta: r.delta,
        judge: r.judge,
      });
    },
    fallbackVerdict: (text, opts = {}) => {
      const r = resolveOptions(opts);
      return fallbackFromRanked(rankNormalized(text, r.cards), {
        tauRoute: r.tauRoute,
        delta: r.delta,
      });
    },
    buildPrompt: (text, opts = {}) => {
      const r = resolveOptions(opts);
      return buildPromptFromRanked(text, r.cards, rankNormalized(text, r.cards));
    },
    buildFeedback,
    runLoop: async (text, opts = {}) => {
      const r = resolveOptions(opts);
      return runLoopWithCards(text, r.cards, {
        tauRoute: r.tauRoute,
        delta: r.delta,
        maxIterations: r.maxIterations,
        judge: r.judge,
        reexamine: r.reexamine,
      });
    },
    outcomeSignal,
    creditAssignment,
    stats: () => ({
      totalEvents: stats.totalEvents,
      verdicts: { ...stats.verdicts },
      sessions: stats.sessions.size,
    }),
    sessionStats: (sessionId) => {
      const s = stats.sessions.get(sessionId);
      return s ? { events: s.events, verdicts: { ...s.verdicts } } : null;
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      stats.totalEvents += 1;
      const sessionId =
        (session && (session.id ?? session.sessionId)) ||
        (event && event.sessionId) ||
        'unknown';
      const s = sessionStats(String(sessionId));
      s.events += 1;
      const type = event && event.type;
      if (type === `${PREFIX}/verdict`) {
        const v = event.data && event.data.verdict;
        if (v === 'pass' || v === 'revise') {
          stats.verdicts[v] += 1;
          s.verdicts[v] += 1;
        }
      }
    });
  }

  return service;
}

export default { name, inject, apply };