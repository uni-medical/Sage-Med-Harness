// LOCKED: false
// LOCKED: false
const NAME = 'discoveryagent-memory';
const PREFIX = 'discoveryagent-memory';
const CONTEXT_NAME = PREFIX + ':empirical';
const SECTION_NAME = PREFIX + ':procedural';

// ---------- 纯逻辑：关键信息抽取 ----------
// 抽取“必须保留”的关键信息：数字（含小数/百分比/千分位）、单位、标识符、否定与限定词。
const NEGATION_WORDS = ['not', 'no', 'never', 'none', 'without', 'cannot', 'failed', 'null', 'negative', 'insignificant', 'non-significant'];
const QUALIFIER_WORDS = ['only', 'except', 'unless', 'approximately', 'about', 'roughly', 'at most', 'at least', 'up to', 'may', 'might', 'suggests', 'consistent with', 'preliminary'];

function normalizeWhitespace(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

function extractKeyTokens(text) {
  const s = String(text);
  const tokens = new Set();
  // 数字（含小数、百分比、千分位、科学计数）
  const numRe = /-?\d[\d,]*(?:\.\d+)?(?:[eE][-+]?\d+)?%?/g;
  let m;
  while ((m = numRe.exec(s)) !== null) tokens.add('num:' + m[0].replace(/,/g, ''));
  // 标识符：含下划线/连字符/点的词、全大写缩写、驼峰
  const idRe = /\b[A-Za-z][A-Za-z0-9]*(?:[_.\-][A-Za-z0-9]+)+\b|\b[A-Z]{2,}\b/g;
  while ((m = idRe.exec(s)) !== null) tokens.add('id:' + m[0]);
  // 否定与限定词
  const lower = s.toLowerCase();
  for (const w of NEGATION_WORDS) if (lower.includes(w)) tokens.add('neg:' + w);
  for (const w of QUALIFIER_WORDS) if (lower.includes(w)) tokens.add('qual:' + w);
  return tokens;
}

function hardTokens(text) {
  return [...extractKeyTokens(text)].filter((t) => t.startsWith('num:') || t.startsWith('id:'));
}

function keyTokensOfEntries(entries) {
  const all = new Set();
  for (const e of entries) for (const t of extractKeyTokens(e.text)) all.add(t);
  return all;
}

// ---------- 纯逻辑：integrator ----------
// 以完整性为目标：保留旧记忆全部条目 + 新报告全部条目，按 (source,text) 去重，保持顺序。
function integrate(accumulated, newReport, opts = {}) {
  const round = opts.round;
  const source = opts.source || 'round';
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    const key = entry.source + '\u0000' + normalizeWhitespace(entry.text);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id: entry.id, source: entry.source, round: entry.round, text: entry.text });
  };
  for (const e of accumulated || []) push(e);
  const reportEntries = Array.isArray(newReport) ? newReport : splitReport(newReport);
  for (const e of reportEntries) {
    push({ id: e.id, source: e.source || source, round: e.round !== undefined ? e.round : round, text: e.text });
  }
  return out;
}

// 把一段自然语言报告切成条目（按行/句号/分号），保留原文。
function splitReport(report) {
  if (report === undefined || report === null) return [];
  const text = String(report);
  const parts = text
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.;])\s+/))
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parts.map((p, i) => ({ id: 'r' + i, source: 'round', text: p }));
}

// ---------- 纯逻辑：analyzer ----------
// 确定性规则标记可合并段落，给出风险等级与必须保留信息。
// 风险分级：无关键信息的短条目/完全相同文本为 low（可自动合并）；携带数字或标识符的
// 近似重复一律 high（绝不自动合并），其余近似重复为 medium。
function analyze(entries) {
  const list = entries || [];
  const candidates = [];
  const byNorm = new Map();
  for (let i = 0; i < list.length; i++) {
    const norm = normalizeWhitespace(list[i].text).toLowerCase();
    if (!byNorm.has(norm)) byNorm.set(norm, []);
    byNorm.get(norm).push(i);
  }
  // 完全重复 -> low 风险合并（合并后由 refiner 校验关键信息未丢失）
  for (const [, idxs] of byNorm) {
    if (idxs.length > 1) {
      candidates.push({
        kind: 'exact-duplicate',
        indices: idxs.slice(),
        risk: 'low',
        mustPreserve: [],
        reason: 'identical normalized text',
      });
    }
  }
  // 近似重复（一方包含另一方且长度差小）-> medium，携带关键 token 时升级为 high
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = normalizeWhitespace(list[i].text).toLowerCase();
      const b = normalizeWhitespace(list[j].text).toLowerCase();
      if (a === b) continue;
      const [short, long] = a.length <= b.length ? [a, b] : [b, a];
      if (short.length >= 20 && long.includes(short) && long.length - short.length <= 40) {
        candidates.push({
          kind: 'near-duplicate',
          indices: [i, j],
          risk: 'medium',
          mustPreserve: [...extractKeyTokens(list[i].text)].filter((t) => !extractKeyTokens(list[j].text).has(t)),
          reason: 'one entry subsumes the other',
        });
      }
    }
  }
  // 短条目（< 40 字符）且无数字/标识符 -> low 风险可合并
  for (let i = 0; i < list.length; i++) {
    const t = normalizeWhitespace(list[i].text);
    if (t.length > 0 && t.length < 40) {
      const hard = hardTokens(t);
      if (hard.length === 0) {
        candidates.push({
          kind: 'short-entry',
          indices: [i],
          risk: 'low',
          mustPreserve: [],
          reason: 'short entry without numeric or identifier content',
        });
      }
    }
  }
  // 含数字/标识符的合并候选（近似重复/短条目）不得停留在 low/medium：升级为 high，
  // 并把受保护 token 写入 mustPreserve。完全重复的两条文本 token 相同，合并不会丢信息，保持 low。
  for (const c of candidates) {
    const hard = [];
    for (const idx of c.indices) for (const t of hardTokens(list[idx].text)) hard.push(t);
    if (hard.length > 0 && c.kind !== 'exact-duplicate') c.risk = 'high';
    if (hard.length > 0) c.mustPreserve = [...new Set([...c.mustPreserve, ...hard])];
  }
  return candidates;
}

// ---------- 纯逻辑：refiner ----------
// 只应用 low 风险合并；合并后校验所有关键信息仍存在，否则回滚该合并。
// 索引以“输入 entries 的下标”为唯一坐标（用墓碑集合 + 文本覆盖记录变更），
// 避免边遍历边 splice 造成下标漂移、把无关条目当成合并对象或从结果中误删。
function refine(entries, candidates) {
  const list = (entries || []).map((e) => ({ ...e }));
  const applied = [];
  const skipped = [];
  const removed = new Set();
  const overrides = new Map();
  const aliveEntries = () => list
    .map((e, k) => ({ k, e }))
    .filter(({ k }) => !removed.has(k))
    .map(({ k, e }) => (overrides.has(k) ? { ...e, text: overrides.get(k) } : e));
  const before = keyTokensOfEntries(aliveEntries());
  const lostTokens = () => [...before].filter((t) => !keyTokensOfEntries(aliveEntries()).has(t));

  for (const c of candidates || []) {
    if (c.risk !== 'low') {
      skipped.push({ candidate: c, reason: 'risk ' + c.risk });
      continue;
    }
    const idxs = (Array.isArray(c.indices) ? c.indices : [])
      .filter((i) => Number.isInteger(i) && i >= 0 && i < list.length && !removed.has(i));
    if (idxs.length < 2 && c.kind !== 'short-entry') {
      skipped.push({ candidate: c, reason: 'insufficient live indices' });
      continue;
    }
    if (c.kind === 'short-entry') {
      // 短条目合并：并入最近的前一条；若前一条已被同批合并移除则跳过（不丢原文）。
      const i = idxs[0];
      if (i === undefined || i === 0 || removed.has(i - 1)) {
        skipped.push({ candidate: c, reason: 'no merge target' });
        continue;
      }
      const target = i - 1;
      const targetText = overrides.has(target) ? overrides.get(target) : list[target].text;
      overrides.set(target, targetText + ' ' + list[i].text);
      removed.add(i);
      const lost = lostTokens();
      if (lost.length > 0) {
        removed.delete(i);
        overrides.delete(target);
        skipped.push({ candidate: c, reason: 'would lose key tokens: ' + lost.join(',') });
        continue;
      }
      applied.push({ candidate: c, mergedInto: target });
      continue;
    }
    // 重复/近似重复：保留第一条，删除其余
    const keep = idxs[0];
    const drop = idxs.slice(1);
    for (const d of drop) removed.add(d);
    const lost = lostTokens();
    if (lost.length > 0) {
      for (const d of drop) removed.delete(d);
      skipped.push({ candidate: c, reason: 'would lose key tokens: ' + lost.join(',') });
      continue;
    }
    applied.push({ candidate: c, kept: keep, dropped: drop });
  }
  const finalList = list
    .map((e, k) => (overrides.has(k) ? { ...e, text: overrides.get(k) } : e))
    .filter((_, k) => !removed.has(k));
  return { entries: finalList, applied, skipped };
}

// ---------- 纯逻辑：程序记忆 grep ----------
function grepDoc(doc, pattern, opts = {}) {
  const text = String(doc || '');
  const lines = text.split('\n');
  const before = opts.before === undefined ? 0 : opts.before;
  const after = opts.after === undefined ? 0 : opts.after;
  const maxHits = opts.maxHits === undefined ? 50 : opts.maxHits;
  let re;
  if (opts.regex) {
    re = new RegExp(pattern, opts.flags || 'i');
  } else {
    const esc = String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(esc, 'i');
  }
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) {
      const start = Math.max(0, i - before);
      const end = Math.min(lines.length - 1, i + after);
      hits.push({ line: i + 1, text: lines[i], context: lines.slice(start, end + 1) });
      if (hits.length >= maxHits) break;
    }
  }
  return hits;
}

function renderEmpirical(entries) {
  if (!entries || entries.length === 0) return 'Empirical memory: (empty)';
  const lines = entries.map((e, i) => `${i + 1}. [${e.source}${e.round !== undefined ? ' r' + e.round : ''}] ${e.text}`);
  return 'Empirical memory (accumulated findings, completeness-preserving):\n' + lines.join('\n');
}

function renderProcedural(active, passive) {
  const a = active && active.trim() ? active.trim() : '(no active overview)';
  const pLen = passive ? String(passive).length : 0;
  return 'Procedural memory (codebase):\nActive overview:\n' + a + '\nPassive documentation: ' + pLen + ' chars available via grep.';
}

// ---------- 插件 ----------
const state = {
  empirical: [],
  active: '',
  passive: '',
  lastAnalysis: null,
  lastRefine: null,
};

function apply(ctx, config = {}) {
  const cfg = config || {};
  if (cfg.active !== undefined) state.active = String(cfg.active);
  if (cfg.passive !== undefined) state.passive = String(cfg.passive);
  if (Array.isArray(cfg.empirical)) state.empirical = integrate([], cfg.empirical);

  const service = {
    // 经验记忆
    integrateRound(report, opts = {}) {
      state.empirical = integrate(state.empirical, report, opts);
      return state.empirical.slice();
    },
    analyze() {
      state.lastAnalysis = analyze(state.empirical);
      return state.lastAnalysis;
    },
    refine(candidates) {
      const cands = candidates || state.lastAnalysis || analyze(state.empirical);
      const res = refine(state.empirical, cands);
      state.empirical = res.entries;
      state.lastRefine = res;
      return res;
    },
    consolidate(report, opts = {}) {
      state.empirical = integrate(state.empirical, report, opts);
      const cands = analyze(state.empirical);
      const res = refine(state.empirical, cands);
      state.empirical = res.entries;
      state.lastAnalysis = cands;
      state.lastRefine = res;
      return { entries: state.empirical.slice(), applied: res.applied, skipped: res.skipped };
    },
    getEmpirical() {
      return state.empirical.slice();
    },
    // 程序记忆
    setActive(text) {
      state.active = String(text);
      return state.active;
    },
    setPassive(text) {
      state.passive = String(text);
      return state.passive;
    },
    grep(pattern, opts = {}) {
      return grepDoc(state.passive, pattern, opts);
    },
    getActive() {
      return state.active;
    },
    getPassive() {
      return state.passive;
    },
  };

  if (ctx && typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }

  if (ctx && ctx.systemPrompt) {
    // 动态 context：每次 assemble 时读取最新状态
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => renderEmpirical(state.empirical),
    });
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 41,
      text: () => renderProcedural(state.active, state.passive),
    });
  }

  return service;
}

export const name = NAME;
export const inject = ['systemPrompt'];
export { apply };
export const __test__ = {
  integrate,
  splitReport,
  analyze,
  refine,
  grepDoc,
  extractKeyTokens,
  renderEmpirical,
  renderProcedural,
  normalizeWhitespace,
};