// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'pgxai-evidence-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'pgxaiEvidenceMemory';
const STAGES = ['retrieval', 'extraction', 'annotation', 'structuring', 'recommendation'];
const LEVELS = ['High', 'Moderate', 'Weak'];
const EVIDENCE_TYPES = ['Clinical', 'In vitro', 'In vivo', 'Case report', 'Other'];

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizePmid(pmid) {
  if (typeof pmid === 'number' && Number.isInteger(pmid) && pmid > 0) return String(pmid);
  if (isNonEmptyString(pmid) && /^[0-9]+$/.test(pmid.trim())) return pmid.trim();
  throw new TypeError('pmid must be a positive integer or numeric string');
}

function normalizeKeyPart(v, label) {
  if (!isNonEmptyString(v)) throw new TypeError(label + ' must be a non-empty string');
  return v.trim().toLowerCase();
}

export function makePairKey(gene, drug) {
  return normalizeKeyPart(gene, 'gene') + '|' + normalizeKeyPart(drug, 'drug');
}

export function makeTripletKey(gene, drug, phenotype) {
  return makePairKey(gene, drug) + '|' + normalizeKeyPart(phenotype, 'phenotype');
}

function normalizeAllele(allele) {
  if (!isNonEmptyString(allele)) throw new TypeError('allele must be a non-empty string');
  return allele.trim();
}

function normalizeLevel(level) {
  if (!isNonEmptyString(level)) throw new TypeError('level must be a non-empty string');
  const found = LEVELS.find((l) => l.toLowerCase() === level.trim().toLowerCase());
  if (!found) throw new TypeError('level must be one of ' + LEVELS.join('/'));
  return found;
}

function normalizeEvidenceType(t) {
  if (!isNonEmptyString(t)) throw new TypeError('evidenceType must be a non-empty string');
  const found = EVIDENCE_TYPES.find((l) => l.toLowerCase() === t.trim().toLowerCase());
  if (!found) throw new TypeError('evidenceType must be one of ' + EVIDENCE_TYPES.join('/'));
  return found;
}

function normalizePmidList(list, label) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new TypeError(label + ' must be an array of PMIDs');
  const out = [];
  for (const item of list) {
    const p = normalizePmid(item);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

// 纯逻辑：按等位基因聚类注释，生成聚合证据记录（不调用模型）。
export function aggregateEvidence(annotations) {
  if (!Array.isArray(annotations)) throw new TypeError('annotations must be an array');
  const byAllele = new Map();
  for (const a of annotations) {
    if (!a || typeof a !== 'object') throw new TypeError('annotation must be an object');
    const allele = normalizeAllele(a.allele);
    const pmid = normalizePmid(a.pmid);
    const effect = isNonEmptyString(a.effect) ? a.effect.trim() : '';
    const evidenceType = normalizeEvidenceType(a.evidenceType || 'Other');
    const level = normalizeLevel(a.level || 'Weak');
    const conflicting = a.conflicting === true;
    if (!byAllele.has(allele)) {
      byAllele.set(allele, {
        allele,
        effects: [],
        supportingPmids: [],
        conflictingPmids: [],
        evidenceTypes: [],
        levels: [],
      });
    }
    const bucket = byAllele.get(allele);
    if (effect && !bucket.effects.includes(effect)) bucket.effects.push(effect);
    const target = conflicting ? bucket.conflictingPmids : bucket.supportingPmids;
    if (!target.includes(pmid)) target.push(pmid);
    if (!bucket.evidenceTypes.includes(evidenceType)) bucket.evidenceTypes.push(evidenceType);
    if (!bucket.levels.includes(level)) bucket.levels.push(level);
  }
  const records = [];
  for (const bucket of byAllele.values()) {
    records.push({
      allele: bucket.allele,
      mainEffect: bucket.effects.join('; '),
      supportingPmids: bucket.supportingPmids.slice().sort(),
      conflictingPmids: bucket.conflictingPmids.slice().sort(),
      evidenceTypes: bucket.evidenceTypes.slice().sort(),
      level: weakestLevel(bucket.levels),
    });
  }
  records.sort((x, y) => (x.allele < y.allele ? -1 : x.allele > y.allele ? 1 : 0));
  return records;
}

// 保守合并：任一来源为 Weak 则整体 Weak；否则任一 Moderate 则 Moderate；全 High 才 High。
export function weakestLevel(levels) {
  if (!Array.isArray(levels) || levels.length === 0) return 'Weak';
  const normalized = levels.map(normalizeLevel);
  if (normalized.includes('Weak')) return 'Weak';
  if (normalized.includes('Moderate')) return 'Moderate';
  return 'High';
}

// 纯逻辑：判断新 PMID 是否引入未见过文献，从而需要增量重跑。
export function detectNewEvidence(knownPmids, incomingPmids) {
  const known = new Set(normalizePmidList(knownPmids, 'knownPmids'));
  const incoming = normalizePmidList(incomingPmids, 'incomingPmids');
  const fresh = incoming.filter((p) => !known.has(p));
  return { hasNew: fresh.length > 0, newPmids: fresh };
}

// 纯逻辑：根据阶段完成状态计算下一个待执行阶段，全部完成返回 null。
export function nextPendingStage(stageStatus) {
  if (!stageStatus || typeof stageStatus !== 'object') throw new TypeError('stageStatus must be an object');
  for (const stage of STAGES) {
    const s = stageStatus[stage];
    if (s !== 'completed') return stage;
  }
  return null;
}

// 纯逻辑：把结构化证据块渲染为可注入 prompt 的文本。
export function renderEvidenceBlock(entry) {
  if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
  const lines = [];
  lines.push('Gene: ' + entry.gene + ' | Drug: ' + entry.drug + ' | Phenotype: ' + entry.phenotype);
  lines.push('Evidence level: ' + entry.level);
  if (entry.aggregated && entry.aggregated.length > 0) {
    lines.push('Aggregated evidence by allele:');
    for (const rec of entry.aggregated) {
      lines.push(
        '- ' + rec.allele + ': ' + (rec.mainEffect || 'no effect description') +
        ' [level=' + rec.level + '; types=' + rec.evidenceTypes.join(',') +
        '; supporting=' + (rec.supportingPmids.join(',') || 'none') +
        '; conflicting=' + (rec.conflictingPmids.join(',') || 'none') + ']'
      );
    }
  } else {
    lines.push('Aggregated evidence: none recorded');
  }
  if (entry.recommendation) {
    lines.push('Prior recommendation: ' + entry.recommendation);
  }
  return lines.join('\n');
}

// 对外读取返回快照：存储内部对象会被后续写入就地更新（revision、stageStatus），
// 直接暴露引用会让调用方先前取得的记录被悄悄改写。
function snapshotEntry(entry) {
  return {
    ...entry,
    annotations: entry.annotations.map((a) => ({ ...a })),
    aggregated: entry.aggregated.map((r) => ({
      ...r,
      supportingPmids: r.supportingPmids.slice(),
      conflictingPmids: r.conflictingPmids.slice(),
      evidenceTypes: r.evidenceTypes.slice(),
    })),
    stageStatus: { ...entry.stageStatus },
  };
}

function createStore() {
  const documents = new Map(); // pmid -> {pmid, gene, drug, text, addedAt}
  const entries = new Map(); // tripletKey -> entry
  const pairIndex = new Map(); // pairKey -> Set(tripletKey)
  const audit = [];

  function indexPair(pairKey, tripletKey) {
    if (!pairIndex.has(pairKey)) pairIndex.set(pairKey, new Set());
    pairIndex.get(pairKey).add(tripletKey);
  }

  function ensureEntry(gene, drug, phenotype) {
    const key = makeTripletKey(gene, drug, phenotype);
    if (!entries.has(key)) {
      entries.set(key, {
        key,
        gene: gene.trim(),
        drug: drug.trim(),
        phenotype: phenotype.trim(),
        level: 'Weak',
        annotations: [],
        aggregated: [],
        recommendation: null,
        stageStatus: Object.fromEntries(STAGES.map((s) => [s, 'pending'])),
        stale: false,
        revision: 0,
      });
      indexPair(makePairKey(gene, drug), key);
    }
    return entries.get(key);
  }

  return {
    addDocument({ pmid, gene, drug, text }) {
      const p = normalizePmid(pmid);
      const g = normalizeKeyPart(gene, 'gene');
      const d = normalizeKeyPart(drug, 'drug');
      if (!isNonEmptyString(text)) throw new TypeError('text must be a non-empty string');
      const existing = documents.get(p);
      if (existing) {
        existing.text = text;
        return { pmid: p, created: false };
      }
      documents.set(p, { pmid: p, gene: g, drug: d, text, addedAt: Date.now() });
      return { pmid: p, created: true };
    },
    getDocument(pmid) {
      return documents.get(normalizePmid(pmid)) || null;
    },
    listDocuments() {
      return [...documents.values()].map((d) => ({ pmid: d.pmid, gene: d.gene, drug: d.drug }));
    },
    upsertEntry({ gene, drug, phenotype, annotations, recommendation }) {
      const entry = ensureEntry(gene, drug, phenotype);
      if (annotations !== undefined) {
        if (!Array.isArray(annotations)) throw new TypeError('annotations must be an array');
        entry.annotations = annotations.map((a) => ({ ...a }));
        entry.aggregated = aggregateEvidence(entry.annotations);
        entry.level = weakestLevel(entry.aggregated.map((r) => r.level));
      }
      if (recommendation !== undefined) {
        if (recommendation !== null && !isNonEmptyString(recommendation)) {
          throw new TypeError('recommendation must be a non-empty string or null');
        }
        entry.recommendation = recommendation === null ? null : recommendation.trim();
      }
      entry.revision += 1;
      return snapshotEntry(entry);
    },
    getEntry(gene, drug, phenotype) {
      const entry = entries.get(makeTripletKey(gene, drug, phenotype));
      return entry ? snapshotEntry(entry) : null;
    },
    listEntries() {
      return [...entries.values()].map(snapshotEntry);
    },
    entriesForPair(gene, drug) {
      const set = pairIndex.get(makePairKey(gene, drug));
      if (!set) return [];
      return [...set].map((k) => snapshotEntry(entries.get(k)));
    },
    markStage(gene, drug, phenotype, stage, status) {
      if (!STAGES.includes(stage)) throw new TypeError('unknown stage: ' + stage);
      if (!['pending', 'completed', 'failed'].includes(status)) {
        throw new TypeError('status must be pending/completed/failed');
      }
      const entry = ensureEntry(gene, drug, phenotype);
      entry.stageStatus[stage] = status;
      return snapshotEntry(entry);
    },
    markStale(gene, drug) {
      // 必须改动存储内的实时记录，不能用返回快照的 entriesForPair。
      const set = pairIndex.get(makePairKey(gene, drug));
      const affected = set ? [...set].map((k) => entries.get(k)) : [];
      for (const e of affected) {
        e.stale = true;
        e.stageStatus = Object.fromEntries(STAGES.map((s) => [s, 'pending']));
      }
      return affected.map((e) => e.key);
    },
    clearStale(gene, drug, phenotype) {
      const entry = ensureEntry(gene, drug, phenotype);
      entry.stale = false;
      return snapshotEntry(entry);
    },
    recordAudit(event) {
      const record = { id: randomUUID(), at: Date.now(), ...event };
      audit.push(record);
      return record;
    },
    listAudit() {
      return audit.slice();
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required');
  }
  const maxEntries = Number.isInteger(config.maxEntriesInPrompt) && config.maxEntriesInPrompt > 0
    ? config.maxEntriesInPrompt
    : 8;
  const store = createStore();

  const service = {
    addDocument: (doc) => store.addDocument(doc),
    getDocument: (pmid) => store.getDocument(pmid),
    listDocuments: () => store.listDocuments(),
    upsertEntry: (input) => store.upsertEntry(input),
    getEntry: (gene, drug, phenotype) => store.getEntry(gene, drug, phenotype),
    listEntries: () => store.listEntries(),
    entriesForPair: (gene, drug) => store.entriesForPair(gene, drug),
    markStage: (gene, drug, phenotype, stage, status) => store.markStage(gene, drug, phenotype, stage, status),
    markStale: (gene, drug) => store.markStale(gene, drug),
    clearStale: (gene, drug, phenotype) => store.clearStale(gene, drug, phenotype),
    listAudit: () => store.listAudit(),
    // 增量刷新：登记新文献，若引入新 PMID 则标记受影响 gene–drug 对为 stale。
    ingestLiterature({ gene, drug, pmids }) {
      const pairEntries = store.entriesForPair(gene, drug);
      const known = [];
      for (const e of pairEntries) {
        for (const a of e.annotations) {
          try { known.push(normalizePmid(a.pmid)); } catch { /* 忽略非法历史值 */ }
        }
      }
      const detection = detectNewEvidence(known, pmids);
      let affected = [];
      if (detection.hasNew) {
        affected = store.markStale(gene, drug);
      }
      store.recordAudit({
        type: 'literature-scan',
        gene: gene.trim(),
        drug: drug.trim(),
        newPmids: detection.newPmids,
        affected,
      });
      return { ...detection, affected };
    },
    nextStage(gene, drug, phenotype) {
      const entry = store.getEntry(gene, drug, phenotype);
      if (!entry) return 'retrieval';
      return nextPendingStage(entry.stageStatus);
    },
    renderBlock(gene, drug, phenotype) {
      const entry = store.getEntry(gene, drug, phenotype);
      if (!entry) return null;
      return renderEvidenceBlock(entry);
    },
  };

  ctx.provide(PREFIX + 'Store', service);

  ctx.systemPrompt.context({
    name: PREFIX + 'EvidenceBlock',
    order: 40,
    text: () => {
      const all = store.listEntries();
      if (all.length === 0) return '';
      const selected = all.slice(-maxEntries);
      const blocks = selected.map((e) => renderEvidenceBlock(e));
      return [
        'Structured pharmacogenomic evidence memory (external, traceable).',
        'Use only the structured evidence below; do not invent dosing values absent from it.',
        ...blocks,
      ].join('\n\n');
    },
  });

  return service;
}

export default { name, inject, apply };
