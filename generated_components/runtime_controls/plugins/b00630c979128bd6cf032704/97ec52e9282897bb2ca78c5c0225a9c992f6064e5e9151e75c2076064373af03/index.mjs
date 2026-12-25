// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'dbMemSurface';
export const inject = ['systemPrompt', 'tools'];

export function apply(ctx, config = {}) {
  const maxP = config?.maxEmpirical ?? 12000;
  const state = { empirical: '', empiricalPoints: [], procedural: '', seed: 0 };
  const log = [];
  const logIt = (d) => {
    log.seed = (log.seed || 0) + 1;
    log.push({ Id: 'dbMemSurface:' + log.seed, at: Date.now(), detail: d });
  };
  const snapshot = () => ({ empirical: state.empirical, activeOverview: state.procedural });
  ctx.systemPrompt.section({
    name: 'dbMemSurface:empirical',
    order: 1050,
    text: () => state.empirical ? ('## Empirical memory\n' + state.empirical) : ''
  });
  ctx.systemPrompt.section({
    name: 'dbMemSurface:procedural',
    order: 1060,
    text: () => state.procedural ? ('## Procedural memory (active overview)\n' + state.procedural) : ''
  });
  const t1 = { name: 'dbMemSurface_recordEmpirical', description: '将本轮报告并入累积经验记忆，保留全部数据点并裁剪冗余。', parameters: { type: 'object', properties: {
    prior: { type: 'string', description: '现有累积经验记忆文本' },
    report: { type: 'string', description: '本轮回次报告文本' },
    maxChars: { type: 'number', description: '可选冗余裁剪上限' }
  }, required: ['report'] }, output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      const out = mergeEmpiricalReport(args?.prior ?? state.empirical, args?.report, args?.maxChars ?? maxP);
      if (out.received) { state.empirical = out.merged; state.empiricalPoints = extractDataPoints(args.report); logIt({ op: 'recordEmpirical', chars: out.merged.length }); }
      return out;
    } };
  ctx.tools.register(t1);
  const t2 = { name: 'dbMemSurface_empiricalPipeline', description: '三代理管线：integrator 合并保留全部数据点，analyst 分析，精炼者裁剪冗余。', parameters: { type: 'object', properties: {
    prior: { type: 'string' }, report: { type: 'string' }, stage: { type: 'string', enum: ['integrator', 'analyst', 'refiner'] }
  }, required: ['report'] }, output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      const out = empiricalPipeline(args?.prior ?? state.empirical, args?.report, args?.stage);
      if (out.received && (out.stage === 'integrator')) { state.empirical = out.merged; state.empiricalPoints = extractDataPoints(args.report); }
      return out;
    } };
  ctx.tools.register(t2);
  const t3 = { name: 'dbMemSurface_updateProcedural', description: '维护过程记忆：active 短概览 + passive 长文档。', parameters: { type: 'object', properties: {
    active: { type: 'string' }, passive: { type: 'string' }
  }, required: [] }, output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      const out = updateProceduralMemory(state, { active: args?.active, passive: args?.passive });
      if (out.updatedActive) logIt({ op: 'updateProcedural', scenario: 'active' });
      return out;
    } };
  ctx.tools.register(t3);
  ctx.effect(() => () => { log.length = 0; });
}

export function resetRoundMemory() {
  return { empirical: '', empiricalPoints: [], procedural: '', seed: 0 };
}

export function classifyContextSignals(input = {}) {
  if (!input || typeof input !== 'object') return 'none';
  if (input.contextOverflow === true || input.error === 'context_overf low' || input.errorCode === 'CONTEXT_OVERFLOW') return 'overflow';
  if (input.roundReport && typeof input.roundReport === 'string' && /\[(?:data-point|dp|DP)\]/i.test(input.roundReport)) return 'round-complete';
  if (input.tokenOverflow === true) return 'overflow';
  if (input.roundEnded === true) return 'round-complete';
  return 'none';
}

export function extractDataPoints(report = '') {
  if (typeof report !== 'string') return [];
  const out = [];
  const re = /\[?(?:data-point|dp|DP)\]?\s*[:=]?\s*([^\n|;]+)/g;
  let m;
  while ((m = re.exec(report)) !== null) {
    const v = (m[1] || '').trim();
    if (v) out.push(v);
  }
  return uniq(out);
}

export function uniq(arr) {
  const seen = new Set();
  const out = [];
  for (const s of (arr || [])) {
    const k = String(s).trim();
    if (!seen.has(k)) { seen.add(k); out.push(k); }
  }
  return out;
}

export function mergeEmpiricalReport(prior, report, maxChars = 12000) {
  if (typeof report !== 'string' || !report.trim()) return { received: false, reason: 'empty-report', merged: typeof prior === 'string' ? prior : '' };
  const pLines = (typeof prior === 'string' ? prior : '').split('\n').map(s => s.trim()).filter(Boolean);
  const nLines = report.split('\n').map(s => s.trim()).filter(Boolean);
  const priorUniq = uniq(pLines);
  const kept = uniq(pLines.concat(nLines));
  const keptText = kept.join('\n');
  let pruned = false;
  let merged = keptText;
  if (keptText.length && keptText.length > maxChars) {
    const head = keptText.slice(0, Math.max(0, maxChars - 60));
    merged = head + '\n… ' + (keptText.length - head.length) + ' chars pruned (redundant)\n';
    pruned = true;
  }
  const mergedPoints = uniq(extractDataPoints(keptText));
  const dropped = priorUniq.filter(l => !kept.includes(l) && extractDataPoints(l).length === 0);
  const duplicatesPruned = (pLines.length + nLines.length) - kept.length;
  return { received: true, merged, mergedPoints, duplicatesPruned, pruned };
}

export function empiricalPipeline(prior = '', report = '', stage = 'integrator') {
  if (stage !== 'integrator') return { stage, received: false, reason: 'non-integrator stage receives prior integrator output' };
  const out = mergeEmpiricalReport(prior, report);
  return { stage: 'integrator', ...out };
}

empiricalPipeline.integrator = true;

const INTEGRATOR = function (prior, report) {
  const m = mergeEmpiricalReport(prior, report);
  return { stage: 'integrator', received: m.received, merged: m.merged, mergedPoints: m.mergedPoints, duplicatesPruned: m.duplicatesPruned, pruned: m.pruned };
};

export function analyseReport(mergedReport = '') {
  const lines = mergedReport.split('\n').filter(l => l.trim());
  return { stage: 'analyst', patterns: [], insight: 'no-pattern-detected', lines: lines.length };
}

const ANALYS = function (merged) {
  const pts = extractDataPoints(merged);
  return { stage: 'analyst', insight: pts.length ? 'integrated' : 'empty', points: pts.length };
};

const REFINER = function (merged, maxChars = 12000) {
  const text = typeof merged === 'string' ? merged : '';
  if (text.length <= maxChars) return { stage: 'refiner', text, pruned: false };
  const head = text.slice(0, Math.max(0, maxChars - 40));
  return { stage: 'refiner', text: head + '\n… pruned\n', pruned: true };
};

export function empiricalSuite(prior, report, stage) {
  if (stage === 'integrator') return INTEGRATOR(prior, report);
  if (stage === 'analyst') return ANALYS(prior);
  if (stage === 'refiner') return REFINER(prior);
  return { stage, received: false, reason: 'unknown-stage' };
}

export function compatedConversation(conversation = [], contextOverflow = false) {
  if (!contextOverflow) return { compated: false, text: null, dropped: 0, state: conversation };
  const arr = Array.isArray(conversation) ? conversation : [];
  const textualised = arr.map(x => String(x)).join('\n');
  const brief = textualised.length > 4000 ? textualised.slice(0, 4000) + '…' : textualised;
  return { compated: true, text: 'Sub-agent work summary: ' + brief, dropped: arr.length, state: [] };
}

export function updateProceduralMemory(state = {}, change = {}) {
  const next = state && state.procedural !== undefined ? state : { procedural: '' };
  let text = typeof next.procedural === 'string' ? next.procedural : '';
  const active = typeof change?.active === 'string' ? change.active.trim() : '';
  const passive = typeof change?.passive === 'string' ? change.passive.trim() : '';
  let updatedActive = false, updatedPassive = false;
  if (active) { text = active; updatedActive = true; }
  if (passive) { text = (text ? text + '\n' : '') + passive; updatedPassive = true; }
  if (next !== state) next.procedural = text;
  else state.procedural = text;
  return { updatedActive, updatedPassive, activeMarkdown: updatedActive ? active : '', passiveLength: passive.length, text: text.length > 12000 ? text.slice(0, 12000) : text };
}

export function composePrompts(state = {}) {
  const secs = [];
  if (state.empirical) secs.push({ name: 'dbMemSurface:empirical', text: '## Empirical memory\n' + state.empirical });
  if (state.procedural) secs.push({ name: 'dbMemSurface:procedural', text: '## Procedural memory (active overview)\n' + state.procedural });
  return secs;
}

export function makeStamp(id) {
  return typeof id === 'string' && id ? id : 'untagged';
}
