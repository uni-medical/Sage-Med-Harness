// LOCKED: false
export const name = 'orchestration-tmax-guard';
export const inject = ['agents', 'systemPrompt', 'sessionQuery', 'tools'];

export const DEFAULT_SUBMIT_ACTIONS = ['SubmitDiagnosis'];
export const DEFAULT_SUBMIT_KEYS = ['submit', 'final', 'diagnosis', 'diagnosis_submission', 'final_submission'];
export const DEFAULT_TCAPN = 12;
export const DEFAULT_CCAPN = 400;
export const DEFAULT_COST_TABLE = { AskQuestion: 1, OrderTest: 10, SubmitDiagnosis: 0 };
export const DEFAULT_MAX_AUTO_FORLOUPS = 1;
export const FORCE_TEXTE = '【系统指令】已达到本回合最大步数 Tmax，必须立即以当前最佳猜测提交最终结果，不再允许提问或开检验。';

export function initialEpisode(turn = 0, cost = 0) {
  return { turn, cost, subMitted: false, stopped: false, forced: false, forcedConsuned: false, terms: [] };
}

export function actionOfPayload(payload = {}, actionList = DEFAULT_SUBMIT_ACTIONS) {
  const raw = payload?.action ?? payload?.type ?? payload?.tool ?? payload?.kind;
  const s = typeof raw === 'string' ? raw : '';
  if (actionList.some(a => a === s)) return { isSubmit: true, action: s, known: true, cost: 0 };
  for (const k of DEFAULT_SUBMIT_KEYS) { if (payload && payload[k] === true) return { isSubmit: true, action: 'SubmitDiagnosis', known: true, cost: 0 }; }
  if (payload?.submit === false) return { isSubmit: false, action: s, known: true, cost: 0 };
  return { isSubmit: false, action: s, known: false, cost: 0 };
}

export function costOfAction(action, costTable = DEFAULT_COST_TABLE) {
  const v = costTable?.[action];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

export function applyTurn(state, payload = {}, config = {}) {
  if (!state || state.stopped) return { state, changed: false, submit: false };
  const actionList = Array.isArray(config.submitActions) && config.submitActions.length ? config.submitActions : DEFAULT_SUBMIT_ACTIONS;
  const tmax = Number.isFinite(config.maxTurns) ? Math.max(1, Math.floor(config.maxTurns)) : DEFAULT_TCAPN;
  const costTable = config.costTable && typeof config.costTable === 'object' ? config.costTable : DEFAULT_COST_TABLE;
  const act = actionOfPayload(payload, actionList);
  const cost = Number.isFinite(payload?.cost) && payload.cost >= 0 ? payload.cost : (act.isSubmit ? 0 : costOfAction(act.action, costTable));
  const next = { ...state, turn: state.turn + 1, cost: state.cost + cost, terms: state.terms };
  if (act.isSubmit) { next.subMitted = true; next.stopped = true; }
  else if (next.turn >= tmax) { next.stopped = true; }
  const changed = next.turn !== state.turn || next.cost !== state.cost || next.stopped !== state.stopped || next.subMitted !== state.subMitted;
  return { state: next, changed, submit: act.isSubmit, action: act.action, tmaxReached: next.turn >= tmax };
}

export function forceInstructionOnStop(state, tmax = DEFAULT_TCAPN) {
  if (!state || state.subMitted || state.forced) return { state, inject: false };
  if (state.turn < tmax) return { state, inject: false };
  return { state: { ...state, forced: true }, inject: true };
}

export function consumeForcedInstruction(state, actionList) {
  if (!state || !state.forced || state.forcedConsuned) return { state, consumed: false };
  const next = { ...state, forcedConsuned: true, subMitted: true, stopped: true };
  return { state: next, consumed: true };
}

export function appendTerm(state, entry) {
  return { ...state, terms: [...state.terms, entry] };
}

export function apply(ctx, config = {}) {
  const maxTurns = Number.isFinite(config?.maxTurns) ? Math.max(1, Math.floor(config.maxTurns)) : DEFAULT_TCAPN;
  const costTable = config?.costTable && typeof config.costTable === 'object' ? config.costTable : DEFAULT_COST_TABLE;
  const actionList = Array.isArray(config?.submitActions) && config.submitActions.length ? config.submitActions : DEFAULT_SUBMIT_ACTIONS;
  const maxAutos = Number.isFinite(config?.maxAutoFollowups) ? Math.max(0, Math.floor(config.maxAutoFollowups)) : DEFAULT_MAX_AUTO_FORLOUPS;
  const maxCost = Number.isFinite(config?.maxCost) && config.maxCost >= 0 ? config.maxCost : DEFAULT_CCAPN;
  const statesBySession = new Map();
  const agents = new Map();
  const sessionToAgent = new Map();
  let plugs = false;

  const keyOf = (session, agent) => 's:' + (session?.id ?? agent?.id ?? agent?.session?.id ?? 'anon');
  const getState = (session, agent) => {
    const k = keyOf(session, agent);
    let s = statesBySession.get(k);
    if (!s) { s = initialEpisode(); statesBySession.set(k, s); }
    return { k, s };
  };
  const setState = (k, s) => { statesBySession.set(k, s); };
  const getAgent = (session) => {
    const sid = session?.id;
    if (sid && sessionToAgent.has(sid)) return sessionToAgent.get(sid);
    for (const a of agents.values()) { if (a?.session?.id === sid || a?.id === sid) return a; }
    return sessionToAgent.get('anon') ?? null;
  };
  const forceTextFor = () => FORCE_TEXTE;

  ctx.on('agent/created', (arg) => {
    const a = arg?.agent;
    if (!a) return;
    agents.set(a.id ?? a.session?.id ?? ('a' + agents.size), a);
    if (a?.session?.id) sessionToAgent.set(a.session.id, a);
    if (plugs) { a?.followup?.({ id: crypto.randomUUID(), role: 'system', source: { kind: 'system' }, content: [{ type: 'text', text: forceTextFor() }] }); }
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    const type = event?.type;
    const sid = session?.id ?? event?.sessionId;
    const a = getAgent(session);
    const { k, s } = getState(session, a);
    if (type === 'turn/tool-call') {
      const payload = event?.data ?? {};
      const act = actionOfPayload(payload, actionList);
      const r = applyTurn(s, payload, { maxTurns, costTable, submitActions: actionList });
      let ns = r.state;
      if (ns.terms || s.terms) ns = appendTerm(ns, { kind: 'tool/turn', action: act.action, payload, turn: ns.turn });
      setState(k, ns);
      if (r.tmaxReached && !ns.subMitted) {
        const f = forceInstructionOnStop(ns, maxTurns);
        if (f.inject) { setState(k, f.state); }
      }
      return;
    }
    if (type === 'turn/end') {
      const cur = statesBySession.get(k) ?? s;
      const done = consumeForcedInstruction(cur, actionList);
      if (!done.consumed) {
        if (cur.turn >= maxTurns && !cur.subMitted && !cur.forced) {
          const f = forceInstructionOnStop(cur, maxTurns);
          setState(k, f.state);
          if (f.inject && maxAutos > 0 && a && typeof a.followup === 'function') {
            a.followup({ id: crypto.randomUUID(), role: 'system', source: { kind: 'system' }, content: [{ type: 'text', text: forceTextFor() }] });
          }
        }
      } else { setState(k, done.state); }
      return;
    }
  }, { global: true });

  ctx.systemPrompt.section({
    name: 'orcForceSubmit',
    order: 1000,
    text: () => plugs ? forceTextFor() : '',
  });

  ctx.tools.register({
    name: 'orc_get_state',
    description: 'Read the current episode turn count, cost, and stop/submission state.',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const rawSid = args?.sessionId;
      if (rawSid !== undefined && rawSid !== null && typeof rawSid !== 'string') throw new Error('orc_get_state: sessionId must be a string');
      const sid = typeof rawSid === 'string' && rawSid ? rawSid : null;
      const a = sid ? (sessionToAgent.get(sid) ?? null) : (exec?.agent ?? null);
      const kk = sid ? 's:' + sid : keyOf(null, a);
      const s = statesBySession.get(kk) ?? initialEpisode();
      return { sessionId: sid ?? a?.session?.id ?? null, turn: s.turn, cost: s.cost, subMitted: s.subMitted, stopped: s.stopped, forced: s.forced, forcedConsuned: s.forcedConsuned, maxTurns, maxCost, maxAutoFollowups: maxAutos, remainingTurns: Math.max(0, maxTurns - s.turn), costWithinCap: s.cost <= maxCost };
    },
  });

  ctx.tools.register({
    name: 'orc_reset_episode',
    description: 'Start a new episode: reset turn counter, cost, and submission state for the given session.',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const rawSid = args?.sessionId;
      if (rawSid !== undefined && rawSid !== null && typeof rawSid !== 'string') throw new Error('orc_reset_episode: sessionId must be a string');
      const sid = typeof rawSid === 'string' && rawSid ? rawSid : (exec?.agent?.session?.id ?? null);
      const kk = 's:' + (sid ?? 'anon');
      setState(kk, initialEpisode());
      return { sessionId: sid, reset: true };
    },
  });

  ctx.effect(() => () => {
    statesBySession.clear();
    agents.clear();
    sessionToAgent.clear();
    plugs = false;
  });
}
