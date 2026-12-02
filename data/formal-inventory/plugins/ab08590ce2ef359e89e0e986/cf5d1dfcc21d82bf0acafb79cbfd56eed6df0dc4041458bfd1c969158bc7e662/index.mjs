// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'bioresearcher-sectioned-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'bioresearcherSectionedMemory';
const SECTION_ORDERS = { headings: 10, outlines: 20, details: 30, results: 40 };
const GRANULARITY_ORDER = ['headings', 'outlines', 'details'];

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizeText(v) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new TypeError('text must be a string');
  return v.trim();
}

function normalizeList(v, field) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new TypeError(`${field} must be an array`);
  return v.map((item, i) => {
    if (typeof item === 'string') return item.trim();
    if (item && typeof item === 'object' && isNonEmptyString(item.text)) return item.text.trim();
    throw new TypeError(`${field}[${i}] must be a string or {text}`);
  }).filter((s) => s.length > 0);
}

/**
 * Build a structured sectioned report from a raw document.
 * Input: { title?, sections: [{ heading, outline?, steps?, details?, results? }] }
 * Output: normalized report with stable ids and per-section token-ish sizes.
 */
export function buildSectionedReport(input) {
  if (!input || typeof input !== 'object') throw new TypeError('report input must be an object');
  if (!Array.isArray(input.sections) || input.sections.length === 0) {
    throw new TypeError('report must contain a non-empty sections array');
  }
  const sections = input.sections.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new TypeError(`sections[${index}] must be an object`);
    if (!isNonEmptyString(raw.heading)) throw new TypeError(`sections[${index}].heading is required`);
    const heading = raw.heading.trim();
    const outline = normalizeList(raw.outline, `sections[${index}].outline`);
    const steps = normalizeList(raw.steps, `sections[${index}].steps`);
    const details = normalizeList(raw.details, `sections[${index}].details`);
    const results = normalizeList(raw.results, `sections[${index}].results`);
    const size = heading.length + outline.join('').length + steps.join('').length +
      details.join('').length + results.join('').length;
    return {
      id: `${PREFIX}-sec-${index}`,
      index,
      heading,
      outline,
      steps,
      details,
      results,
      size,
    };
  });
  return {
    title: isNonEmptyString(input.title) ? input.title.trim() : '',
    sections,
    totalSize: sections.reduce((acc, s) => acc + s.size, 0),
  };
}

/**
 * Split a report into per-section work units for independent processing.
 * Returns array of { sectionId, heading, payload } where payload only contains
 * that section's own content (no cross-section context).
 */
export function splitForParallelProcessing(report) {
  if (!report || !Array.isArray(report.sections)) throw new TypeError('report with sections required');
  return report.sections.map((s) => ({
    sectionId: s.id,
    heading: s.heading,
    payload: {
      heading: s.heading,
      outline: [...s.outline],
      steps: [...s.steps],
      details: [...s.details],
      results: [...s.results],
    },
  }));
}

/**
 * Hierarchical retrieval: given a granularity level and a query, return the
 * matching fragments from the report at that granularity only.
 * granularity: 'headings' | 'outlines' | 'details'
 */
export function retrieveAtGranularity(report, granularity, query) {
  if (!report || !Array.isArray(report.sections)) throw new TypeError('report with sections required');
  if (!GRANULARITY_ORDER.includes(granularity)) {
    throw new TypeError(`granularity must be one of ${GRANULARITY_ORDER.join(', ')}`);
  }
  const q = normalizeText(query).toLowerCase();
  const tokens = q.length === 0 ? [] : q.split(/\s+/).filter(Boolean);
  const matches = (text) => {
    if (tokens.length === 0) return true;
    const lower = text.toLowerCase();
    return tokens.some((t) => lower.includes(t));
  };
  const out = [];
  for (const s of report.sections) {
    if (granularity === 'headings') {
      if (matches(s.heading)) out.push({ sectionId: s.id, heading: s.heading, text: s.heading });
    } else if (granularity === 'outlines') {
      const hits = s.outline.filter(matches);
      if (hits.length > 0) out.push({ sectionId: s.id, heading: s.heading, text: hits.join('\n') });
    } else {
      const hits = [...s.details, ...s.steps].filter(matches);
      if (hits.length > 0) out.push({ sectionId: s.id, heading: s.heading, text: hits.join('\n') });
    }
  }
  return out;
}

/**
 * Layered retrieval: run headings -> outlines -> details in order, stopping
 * when accumulated fragments reach maxFragments (default 12).
 */
export function layeredRetrieve(report, query, options = {}) {
  const maxFragments = Number.isInteger(options.maxFragments) && options.maxFragments > 0
    ? options.maxFragments : 12;
  const layers = [];
  let total = 0;
  for (const g of GRANULARITY_ORDER) {
    if (total >= maxFragments) break;
    const frags = retrieveAtGranularity(report, g, query);
    const take = frags.slice(0, Math.max(0, maxFragments - total));
    layers.push({ granularity: g, fragments: take });
    total += take.length;
  }
  return { layers, totalFragments: total };
}

/**
 * Rolling summary: given previously generated section summaries, produce a
 * compact context string for the next section. Keeps the most recent N.
 */
export function buildRollingSummary(summaries, options = {}) {
  if (!Array.isArray(summaries)) throw new TypeError('summaries must be an array');
  const keep = Number.isInteger(options.keep) && options.keep > 0 ? options.keep : 5;
  const cleaned = summaries.map((s, i) => {
    if (typeof s === 'string') return s.trim();
    if (s && typeof s === 'object' && isNonEmptyString(s.text)) return s.text.trim();
    throw new TypeError(`summaries[${i}] must be a string or {text}`);
  }).filter(Boolean);
  const recent = cleaned.slice(-keep);
  if (recent.length === 0) return '';
  return recent.map((t, i) => `[${i + 1}] ${t}`).join('\n');
}

/**
 * Render a layered retrieval result into a prompt-ready string.
 */
export function renderLayeredContext(layered) {
  if (!layered || !Array.isArray(layered.layers)) throw new TypeError('layered result required');
  const parts = [];
  for (const layer of layered.layers) {
    if (!layer.fragments || layer.fragments.length === 0) continue;
    parts.push(`## ${layer.granularity}`);
    for (const f of layer.fragments) {
      parts.push(`- [${f.sectionId}] ${f.heading}: ${f.text}`);
    }
  }
  return parts.join('\n');
}

/**
 * Create the in-memory store used by the plugin. Exposed for tests.
 */
export function createMemoryStore() {
  const reports = new Map();
  const summaries = [];
  return {
    addReport(id, report) {
      if (!isNonEmptyString(id)) throw new TypeError('report id required');
      // Normalize through the sectioned-report builder so that a report without
      // sections (or without a heading per section) is rejected instead of being
      // stored as an unusable memory unit, and so stored sections carry stable
      // ids and copied lists (a later addReport cannot mutate a stored report).
      const built = buildSectionedReport(report);
      reports.set(id, built);
      return id;
    },
    getReport(id) {
      return reports.get(id) || null;
    },
    listReports() {
      return [...reports.keys()];
    },
    addSummary(text) {
      const t = normalizeText(text);
      if (t.length === 0) throw new TypeError('summary text required');
      summaries.push(t);
      return summaries.length;
    },
    getSummaries() {
      return [...summaries];
    },
    rollingContext(keep) {
      return buildRollingSummary(summaries, { keep });
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  const store = createMemoryStore();
  const maxFragments = Number.isInteger(config.maxFragments) && config.maxFragments > 0
    ? config.maxFragments : 12;
  const keepSummaries = Number.isInteger(config.keepSummaries) && config.keepSummaries > 0
    ? config.keepSummaries : 5;

  const service = {
    addReport: (id, report) => store.addReport(id, report),
    getReport: (id) => store.getReport(id),
    listReports: () => store.listReports(),
    addSummary: (text) => store.addSummary(text),
    getSummaries: () => store.getSummaries(),
    retrieve: (id, query) => {
      const report = store.getReport(id);
      if (!report) throw new Error(`unknown report: ${id}`);
      return layeredRetrieve(report, query, { maxFragments });
    },
    rollingContext: () => store.rollingContext(keepSummaries),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  ctx.systemPrompt.section({
    name: `${PREFIX}:memory`,
    order: 50,
    text: () => {
      const ids = store.listReports();
      const lines = [
        'Structured sectioned memory is available.',
        `Reports: ${ids.length === 0 ? '(none)' : ids.join(', ')}`,
      ];
      const rolling = store.rollingContext(keepSummaries);
      if (rolling) {
        lines.push('Rolling summaries of prior sections:');
        lines.push(rolling);
      }
      return lines.join('\n');
    },
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}:retrieval`,
    order: 60,
    text: () => {
      const ids = store.listReports();
      if (ids.length === 0) return '';
      const parts = [];
      for (const id of ids) {
        const report = store.getReport(id);
        if (!report) continue;
        const headings = report.sections.map((s) => `- ${s.heading}`).join('\n');
        parts.push(`Report ${id} headings:\n${headings}`);
      }
      return parts.join('\n\n');
    },
  });

  return service;
}

export default { name, inject, apply };
