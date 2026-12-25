// LOCKED: false
function isFinite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}
function isStrictEqual(a, b) {
  return a === b;
}

export const name = 'orchestration-guard';
export const inject = ['agents'];

export const FINAL_STAGE = 'final-adjudication';
export const STAGE_ORDER = Object.freeze(['pattern-recognition', 'candidate-generation', 'evidence-reasoning', 'final-adjudication']);
export function normalizeClusters(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v) => v != null).map((v) => String(v).trim()).filter((v) => v.length > 0);
}
export function evaluateOrchestration(stage, conf, unexplained, stages, options = {}) {
  const threshold = isFinite(options.confidenceThreshold) ? options.confidenceThreshold : 0.7;
  const revisits = options.revisitStages || { 'evidence-reasoning': 'pattern-recognition', 'final-adjudication': 'candidate-generation' };
  const lowConfidence = typeof conf === 'number' && conf < threshold;
  const hasUnexplained = unexplained > 0;
  const trigger = lowConfidence || hasUnexplained;
  if (!trigger) return { trigger: false, nextStage: FINAL_STAGE, appendSearch: false, rereason: null, reason: 'confidence-satisfied' };
  if (!stages.includes('corrective-search')) {
    return { trigger: true, nextStage: 'corrective-search', appendSearch: true, rereason: null, reason: lowConfidence && hasUnexplained ? 'low-confidence-and-unexplained' : lowConfidence ? 'low-confidence' : 'unexplained-cluster' };
  }
  const re = revisits[stage] || 'pattern-recognition';
  return { trigger: true, nextStage: FINAL_STAGE, appendSearch: true, rereason: re, reason: 'corrective-search-completed' };
}
export function apply(ctx, config = {}) {
  const threshold = Number.isFinite(config?.confidenceThreshold) ? config.confidenceThreshold : 0.7;
  const maxAutoTurns = Number.isInteger(config?.maxAutoTurns) ? config.maxAutoTurns : 3;
  const revisits = config?.revisitStages && typeof config.revisitStages === 'object' ? config.revisitStages : undefined;
  const sessions = new Map();
  const stateOf = (id) => {
    if (!sessions.has(id)) sessions.set(id, { stage: 'pattern-recognition', stags: ['pattern-recognition'], conf: 0.5, unexplained: [], autoTurns: 0, pending: null, presented: false, finised: false });
    return sessions.get(id);
  };
  const pluginCtx = ctx;
  ctx.on('agent/created', ({ agent }) => { stateOf(agent?.id ?? agent?.session?.id); }, { global: true });
  ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'turn/end' || session.id == null) return;
    const id = session.id;
    const st = sessions.get(id);
    if (!st || st.finised) return;
    if (st.autoTurns >= maxAutoTurns) return;
    const plural = normalizeClusters(st.unexplained);
    const decision = evaluateOrchestration(st.stage, st.conf, plural.length, st.stags, { confidenceThreshold: threshold, revisitStages: revisits });
    if (!decision.trigger) { st.finised = true; st.presented = true; return; }
    const oldEnd = [...st.stags, decision.nextStage];
    const reVisit = decision.rereason;
    const nextText = reVisit ? 'continue-final' : 'corrective-search';
    st.autoTurns += 1;
    st.presented = true;
    st.stags = oldEnd;
    st.stage = decision.nextStage;
    st.pending = { nextText, rereason: reVisit, appendSearch: decision.appendSearch };
    const agent = ctx.agents?.get?.(id);
    if (!agent) return;
    if (st.pending) {
      st.pending = null;
      const text = nextText;
      const prompt = `[orchestration-guard] 阶段 ${st.stage}；下一步：${text}${reVisit ? '（回访 ' + reVisit + '，追加一次纠偏检索）' : ''}`;
      agent.followup({ id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] });
    }
  }, { global: true });
  const service = {
    snapshot: (id) => {
      const s = stateOf(id);
      return JSON.parse(JSON.stringify({ stage: s.stage, confidence: s.conf, conf: s.conf, unexplained: s.unexplained.slice(), stags: s.stags.slice(), autoTurns: s.autoTurns }));
    },
    set: (id, args = {}) => {
      const s = stateOf(id);
      const c = args.confidence ?? args.conf;
      if (isFinite(c) && c >= 0 && c <= 1) s.conf = c;
      if (args.stage) { s.stage = args.stage; if (!s.stags.includes(args.stage)) s.stags.push(args.stage); }
      if (Array.isArray(args.unexplained)) s.unexplained = normalizeClusters(args.unexplained);
      return JSON.parse(JSON.stringify({ stage: s.stage, confidence: s.conf, conf: s.conf, unexplained: s.unexplained.slice(), stags: s.stags.slice(), autoTurns: s.autoTurns }));
    },
    finel: (id, args = {}) => {
      const s = stateOf(id);
      const c = args.confidence ?? args.conf;
      if (isFinite(c) && c >= 0 && c <= 1) s.conf = c;
      if (args.stage) { s.stage = args.stage; if (!s.stags.includes(args.stage)) s.stags.push(args.stage); }
      if (Array.isArray(args.unexplained)) s.unexplained = normalizeClusters(args.unexplained);
      return JSON.parse(JSON.stringify({ stage: s.stage, confidence: s.conf, conf: s.conf, unexplained: s.unexplained.slice(), stags: s.stags.slice(), autoTurns: s.autoTurns }));
    },
  };
  ctx.provide('orchestrationGuard', service);
}
