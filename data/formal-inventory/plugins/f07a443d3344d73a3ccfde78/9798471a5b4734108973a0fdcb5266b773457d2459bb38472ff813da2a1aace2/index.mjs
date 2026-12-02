// LOCKED: false
// LOCKED: false
// Evaluation-feedback extension for the offline, filtered-setting evaluation described in
// Motzfeldt et al. (arXiv:2509.05378), "Code Like Humans", sections 5-6. It exposes only
// deterministic metric helpers plus a session-event collector and a model-visible summary
// section; it does not replace the AgentFactory or claim clinical validity.

const PREFIX = 'clh-eval';
const SERVICE = `${PREFIX}:service`;
const SECTION = `${PREFIX}:summary`;

function assertArray(x, label) {
  if (!Array.isArray(x)) throw new TypeError(`${label} must be an array`);
}

function assertString(x, label) {
  if (typeof x !== 'string') throw new TypeError(`${label} must be a string`);
}

function assertNonNegInt(x, label) {
  if (!Number.isInteger(x) || x < 0) throw new TypeError(`${label} must be a non-negative integer`);
}

function toSet(list) {
  const s = new Set();
  for (const v of list) s.add(String(v));
  return s;
}

function safeDiv(a, b) {
  return b === 0 ? 0 : a / b;
}

// micro/macro F1, EMR, recall, precision over a list of {gold:[], pred:[]}
export function scorePredictions(records) {
  assertArray(records, 'records');
  let tp = 0, fp = 0, fn = 0, exact = 0;
  const perLabel = new Map();
  for (const r of records) {
    if (!r || typeof r !== 'object') throw new TypeError('record must be object');
    assertArray(r.gold, 'gold');
    assertArray(r.pred, 'pred');
    const gold = toSet(r.gold);
    const pred = toSet(r.pred);
    let localTp = 0;
    for (const p of pred) {
      if (gold.has(p)) { tp++; localTp++; }
      else fp++;
      const st = perLabel.get(p) || { tp: 0, fp: 0, fn: 0 };
      if (gold.has(p)) st.tp++; else st.fp++;
      perLabel.set(p, st);
    }
    for (const g of gold) {
      if (!pred.has(g)) {
        fn++;
        const st = perLabel.get(g) || { tp: 0, fp: 0, fn: 0 };
        st.fn++;
        perLabel.set(g, st);
      }
    }
    if (gold.size === pred.size && localTp === gold.size) exact++;
  }
  const microP = safeDiv(tp, tp + fp);
  const microR = safeDiv(tp, tp + fn);
  const microF1 = safeDiv(2 * microP * microR, microP + microR);
  let macroSum = 0;
  let macroCount = 0;
  for (const st of perLabel.values()) {
    const p = safeDiv(st.tp, st.tp + st.fp);
    const r = safeDiv(st.tp, st.tp + st.fn);
    const f = safeDiv(2 * p * r, p + r);
    macroSum += f;
    macroCount++;
  }
  const macroF1 = safeDiv(macroSum, macroCount);
  return {
    microF1, macroF1, microPrecision: microP, microRecall: microR,
    emr: safeDiv(exact, records.length),
    labelCount: macroCount,
    recordCount: records.length,
  };
}

// filtered-setting per-stage evaluation: stages = [{name, records}]
export function evaluateStages(stages) {
  assertArray(stages, 'stages');
  const out = [];
  let prev = null;
  for (const s of stages) {
    if (!s || typeof s !== 'object') throw new TypeError('stage must be object');
    assertString(s.name, 'stage.name');
    const m = scorePredictions(s.records);
    const gain = prev === null ? null : m.microF1 - prev;
    out.push({ name: s.name, ...m, microF1Gain: gain });
    prev = m.microF1;
  }
  return out;
}

// chapter-level recall@k: items = [{chapter, retrieved:[], relevant:[]}]
export function chapterRecallAtK(items, k = 25) {
  assertArray(items, 'items');
  assertNonNegInt(k, 'k');
  const byChapter = new Map();
  for (const it of items) {
    if (!it || typeof it !== 'object') throw new TypeError('item must be object');
    assertString(it.chapter, 'chapter');
    assertArray(it.retrieved, 'retrieved');
    assertArray(it.relevant, 'relevant');
    const top = toSet(it.retrieved.slice(0, k));
    const rel = toSet(it.relevant);
    let hit = 0;
    for (const r of rel) if (top.has(r)) hit++;
    const st = byChapter.get(it.chapter) || { hit: 0, total: 0 };
    st.hit += hit;
    st.total += rel.size;
    byChapter.set(it.chapter, st);
  }
  const result = {};
  for (const [ch, st] of byChapter) result[ch] = safeDiv(st.hit, st.total);
  return result;
}

// bottleneck chapters: those where agent recall is below expert recall by margin
export function findRetrievalBottlenecks(agentRecall, expertRecall, margin = 0.1) {
  if (!agentRecall || typeof agentRecall !== 'object') throw new TypeError('agentRecall must be object');
  if (!expertRecall || typeof expertRecall !== 'object') throw new TypeError('expertRecall must be object');
  const out = [];
  for (const ch of Object.keys(expertRecall)) {
    const a = agentRecall[ch] ?? 0;
    const e = expertRecall[ch];
    if (e - a >= margin) out.push({ chapter: ch, agentRecall: a, expertRecall: e, gap: e - a });
  }
  out.sort((x, y) => y.gap - x.gap);
  return out;
}

// build candidate set C = P ∪ R_K with hard negatives
export function buildCandidateSet(positives, hardNegatives, k) {
  assertArray(positives, 'positives');
  assertArray(hardNegatives, 'hardNegatives');
  assertNonNegInt(k, 'k');
  const pos = toSet(positives);
  const negs = [];
  const cap = k * pos.size;
  // The cap is checked before insertion: K=0 or an empty positive set must yield no negatives.
  for (const n of hardNegatives) {
    if (negs.length >= cap) break;
    const s = String(n);
    if (!pos.has(s) && !negs.includes(s)) negs.push(s);
  }
  return { positives: [...pos], negatives: negs, size: pos.size + negs.length };
}

// sweep negative count: evaluate a scorer over candidate sets
export function sweepNegativeCount(positives, rankedNegatives, scorer, ks) {
  assertArray(positives, 'positives');
  assertArray(rankedNegatives, 'rankedNegatives');
  assertArray(ks, 'ks');
  if (typeof scorer !== 'function') throw new TypeError('scorer must be function');
  const out = [];
  for (const k of ks) {
    assertNonNegInt(k, 'k');
    const cand = buildCandidateSet(positives, rankedNegatives, k);
    const pred = scorer(cand);
    assertArray(pred, 'scorer result');
    const m = scorePredictions([{ gold: positives, pred }]);
    out.push({ k, candidateSize: cand.size, microF1: m.microF1, precision: m.microPrecision, recall: m.microRecall });
  }
  return out;
}

// context richness ablation: levels = [{level, records}]
export function contextRichnessAblation(levels) {
  assertArray(levels, 'levels');
  return levels.map((l) => {
    if (!l || typeof l !== 'object') throw new TypeError('level must be object');
    assertString(l.level, 'level');
    const m = scorePredictions(l.records);
    return { level: l.level, microF1: m.microF1, macroF1: m.macroF1 };
  });
}

// thinking vs structured decoding comparison
export function compareDecodingModes(thinkingRecords, structuredRecords) {
  const t = scorePredictions(thinkingRecords);
  const s = scorePredictions(structuredRecords);
  return {
    thinking: { microF1: t.microF1, macroF1: t.macroF1 },
    structured: { microF1: s.microF1, macroF1: s.macroF1 },
    microF1Delta: t.microF1 - s.microF1,
  };
}

// event collector: accumulate step/end events into per-stage records
export function createEventCollector() {
  const stages = new Map();
  return {
    record(stageName, gold, pred) {
      assertString(stageName, 'stageName');
      assertArray(gold, 'gold');
      assertArray(pred, 'pred');
      const list = stages.get(stageName) || [];
      list.push({ gold, pred });
      stages.set(stageName, list);
    },
    snapshot() {
      const out = [];
      for (const [name, records] of stages) out.push({ name, records });
      return out;
    },
    reset() { stages.clear(); },
  };
}

export const name = 'clh-eval-feedback';
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  const collector = createEventCollector();
  const service = {
    scorePredictions,
    evaluateStages,
    chapterRecallAtK,
    findRetrievalBottlenecks,
    buildCandidateSet,
    sweepNegativeCount,
    contextRichnessAblation,
    compareDecodingModes,
    record: (stage, gold, pred) => collector.record(stage, gold, pred),
    snapshot: () => collector.snapshot(),
    reset: () => collector.reset(),
  };
  if (typeof ctx.provide === 'function') ctx.provide(SERVICE, service);
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return;
      if (event.type === 'step/end' && event.data && event.data.stage) {
        const d = event.data;
        if (Array.isArray(d.gold) && Array.isArray(d.pred)) {
          collector.record(String(d.stage), d.gold, d.pred);
        }
      }
    });
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION,
      order: 900,
      text: () => {
        const snap = collector.snapshot();
        if (snap.length === 0) return '';
        const lines = snap.map((s) => {
          const m = scorePredictions(s.records);
          return `${s.name}: microF1=${m.microF1.toFixed(3)} macroF1=${m.macroF1.toFixed(3)} emr=${m.emr.toFixed(3)}`;
        });
        return `[${PREFIX}] offline evaluation summary\n${lines.join('\n')}`;
      },
    });
  }
  return service;
}
