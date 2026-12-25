// LOCKED: false
export const name = 'orcarestration-rws';
export const inject = ['agents'];

const META_KEY = '@orcarestration-rws/state';
const MSG_TAG = '@orcarestration-rws';
const PLAN_JSON = /{marker:\s*@orcarestration-rws,.*"@orcarestration-rws\/state":!0.*}/g;
const MSG_PLACE_MARKER = MSG_TAG + '//' + `：@orcarestration-rws`;
const STAGE_NAMES = ['compile', 'code', 'report', 'done'];
const MAX_STEPS = 32;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function validateStageInput(input) {
  if (!isObject(input)) return { ok: false, reason: 'stage-input-must-be-object' };
  const { stage, Ustatic = null, Ut = null } = input;
  if (typeof stage !== 'string' || !STAGE_NAMES.includes(stage)) {
    return { ok: false, reason: 'unknown-stage' };
  }
  const toViolations = (u, field) => {
    if (u === null || u === undefined) return { ok: true, arr: null };
    if (!Array.isArray(u)) return { ok: false, reason: `${field}-must-be-array` };
    const normalized = [];
    for (const item of u) {
      if (typeof item !== 'string' && !isObject(item)) {
        return { ok: false, reason: `${field}-entries-must-be-string-or-object` };
      }
      normalized.push(item);
    }
    return { ok: true, arr: normalized };
  };
  const s = toViolations(Ustatic, 'Ustatic');
  if (!s.ok) return s;
  const e = toViolations(Ut, 'Ut');
  if (!e.ok) return e;
  return { ok: true, stage, Ustatic: s.arr, Ut: e.arr };
}

export function hasStaticViolations(Ustatic) {
  return Array.isArray(Ustatic) && Ustatic.length > 0;
}

export function hasExecViolations(Ut) {
  return Array.isArray(Ut) && Ut.length > 0;
}

export function extractPlanFromMessages(messages, fallback = { limited: false, downgrade: [], maxRepairSteps: MAX_STEPS }) {
  if (!Array.isArray(messages)) return fallback;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const text = Array.isArray(m.content)
      ? m.content.map((p) => (p && p.type === 'text' ? p.text : '')).join('')
      : String(m.content ?? '');
    const idx = text.indexOf(MSG_PLACE_MARKER);
    if (idx < 0) continue;
    const m2 = /\{[\s\S]*\}/.exec(text.slice(idx));
    if (!m2) continue;
    try {
      const obj = JSON.parse(m2[0]);
      if (isObject(obj)) return normalizePlan(obj, fallback);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function nonNegInt(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : dflt;
}

function normalizePlan(plan, fallback) {
  const limitedMark = plan.limited === true;
  const downgradeList = Array.isArray(plan.downgrade) ? plan.downgrade.map(String) : [];
  return {
    limited: limitedMark || downgradeList.length > 0,
    downgrade: downgradeList,
    maxRepairSteps: nonNegInt(plan.maxRepairSteps, fallback.maxRepairSteps),
    unsupportedFields: Array.isArray(plan.unsupported) ? plan.unsupported : [],
    legacyAllowUnsupported: plan.legacyAllowUnsupported === true,
  };
}

export function createRunState(sessionId, overrides = {}) {
  return {
    sessionId,
    st: {
      stage: 'compile',
      admitted: false,
      Ustatic: null,
      Ut: null,
      O: [],
      noTools: 0,
      steps: 0,
    },
    cf: {
      enableAdmit: overrides.admitEnabled !== false,
      maxRepairSteps: nonNegInt(overrides.maxRepairSteps, MAX_STEPS),
      legacyAllowUnsupported: !!overrides.legacyAllowUnsupported,
    },
    task: {
      limited: !!overrides.limited,
      downgrade: Array.isArray(overrides.downgrade) ? overrides.downgrade : [],
      unsupported: Array.isArray(overrides.unsupported) ? overrides.unsupported : [],
    },
    mode: 'normal',
    terminatedReason: null,
  };
}

export function markAdmitted(state, stage) {
  if (state.st.stage !== stage) return state;
  const cf = state.cf;
  if (cf.enableAdmit && hasStaticViolations(state.st.Ustatic)) {
    return state;
  }
  state.st.admitted = true;
  state.st.Ustatic = null;
  return state;
}

export function routeStep(state, stepEvent, onMsg) {
  const out = { action: 'continue', stageToward: state.st.stage, toInject: [], reason: 'normal' };
  state.st.steps = (state.st.steps ?? 0) + 1;
  const ev = stepEvent || {};

  if (ev.terminal === true) {
    state.terminatedReason = state.terminatedReason ?? 'final-result';
    if (state.mode !== 'downgrade') state.terminatedReason = 'final';
    out.action = 'terminate';
    out.reason = state.terminatedReason;
    out.stageToward = 'done';
    state.st.stage = 'done';
    return out;
  }

  if (ev.UstaticDelta !== undefined) {
    state.st.Ustatic = ev.UstaticDelta === null ? [] : ev.UstaticDelta;
  }
  if (ev.UtDelta !== undefined) {
    state.st.Ut = ev.UtDelta;
  }
  const staticOK = !state.cf.enableAdmit || !hasStaticViolations(state.st.Ustatic);
  const execOK = !hasExecViolations(state.st.Ut);

  if (!staticOK) {
    if (state.cf.maxRepairSteps > 0 && state.st.steps > state.cf.maxRepairSteps) {
      // static path: step 1 is first check; repair attempts begin after
    }
    state.st.Ustatic = state.st.Ustatic ?? ev.UstaticDelta ?? [];
    if (state.st.stage === 'compile') {
      out.stageToward = 'compile';
      out.toInject.push(ev.UstaticDelta ? ev.UstaticDelta : '[Ustatic non-empty -> IR repair required]');
      if (state.st.steps > state.cf.maxRepairSteps) {
        state.mode = 'downgrade';
        state.terminatedReason = 'max-repair-steps';
        out.action = 'terminate';
        out.reason = 'max-repair-steps';
        out.stageToward = 'done';
        state.st.stage = 'done';
        return out;
      }
      return out;
    }
    // code stage but not admitted: block admission
    if (!state.st.admitted) {
      out.action = 'block-step';
      out.reason = 'static-unsupported-ir';
      return out;
    }
  }

  if (state.st.stage === 'compile' && staticOK) {
    if (!state.st.admitted) {
      state.st.admitted = true;
    }
    if (state.cf.enableAdmit) {
      state.st.Ustatic = null;
    }
    state.st.stage = 'code';
    out.stageToward = 'code';
    out.reason = 'admitted-ir';
    return out;
  }

  if (state.st.stage === 'code') {
    if (!execOK) {
      out.action = 'repair';
      out.reason = state.st.Ustatic ? 'static-unsupported' : 'local-confined-repair';
      out.stageToward = 'code';
      const localized = Array.isArray(state.st.Ut) ? state.st.Ut : [];
      out.toInject.push({ Repair: true, hint: localized.length });
      if (state.st.steps > state.cf.maxRepairSteps) {
        state.mode = 'downgrade';
        state.terminatedReason = 'max-repair-steps';
        out.action = 'terminate';
        out.reason = 'max-repair-steps';
        out.stageToward = 'done';
        state.st.stage = 'done';
        return out;
      }
      return out;
    }
    state.st.stage = 'report';
    out.stageToward = 'report';
    out.reason = 'code-valid';
    return out;
  }

  if (state.st.stage === 'report') {
    state.st.stage = 'done';
    out.stageToward = 'done';
    out.reason = 'report-complete';
    return out;
  }

  if (state.mode === 'downgrade') {
    out.action = 'terminate';
    out.reason = state.terminatedReason || 'downgrade';
    out.stageToward = 'done';
    state.st.stage = 'done';
    return out;
  }
  return out;
}

export function downgradeTask(state, unsupported = []) {
  if (!state.cf.legacyAllowUnsupported) {
    state.mode = 'downgrade';
    state.terminatedReason = 'unsupported-by-profile';
    state.st.stage = 'done';
    state.st.Ut = null;
    state.task.limited = true;
    if (Array.isArray(unsupported) && unsupported.length > 0) {
      state.task.downgrade = unsupported;
    }
    return { action: 'terminate', reason: 'unsupported-by-profile' };
  }
  return { action: 'continue', reason: 'legacy-allow-unsupported' };
}

export function buildRepairInstruction(Ut) {
  const clauses = (Ut || []).map((x) => (typeof x === 'string' ? x : (x.clause ?? JSON.stringify(x))));
  return `U_t 局部失败（${clauses.length} 条），下一步按以下失败条款做定点修复：\n${clauses.map((c, i) => `${i + 1}. ${c}`).join('\n')}`;
}

export function shouldTerminate(state) {
  return state.mode === 'downgrade' || state.st.stage === 'done';
}

export function apply(ctx, config = {}) {
  const cfg = {
    admitEnabled: config?.admitEnabled !== false,
    maxRepairSteps: Number.isFinite(config?.maxRepairSteps) && config.maxRepairSteps > 0
      ? config.maxRepairSteps : MAX_STEPS,
  };
  const sessions = new Map();

  const resolveSession = (eventOrSession) => {
    if (!eventOrSession) return new Map();
    if (eventOrSession.session && eventOrSession.session.id) return sessions;
    if (eventOrSession.id) return sessions;
    return new Map();
  };

  const stateOf = (sessionId, plan = null) => {
    let entry = sessions.get(sessionId);
    if (!entry) {
      entry = {
        state: createRunState(sessionId, {
          admitEnabled: cfg.admitEnabled,
          maxRepairSteps: plan?.maxRepairSteps ?? cfg.maxRepairSteps,
          limited: plan?.limited,
          downgrade: plan?.downgrade,
          unsupported: plan?.unsupportedFields,
        }),
        agent: null,
      };
      sessions.set(sessionId, entry);
    }
    return entry;
  };

  const readPlan = async (session) => {
    let messages = [];
    if (session && Array.isArray(session.messages)) messages = session.messages;
    else if (typeof session?.readMessages === 'function') {
      try { messages = await session.readMessages(); } catch { messages = []; }
    }
    return extractPlanFromMessages(messages);
  };

  const dispatch = async (session, agent, payload) => {
    const entry = stateOf(session.id);
    entry.agent = agent;
    const out = routeStep(entry.state, payload);
    if (out.action === 'terminate') {
      if (agent) {
        const text = `[orcarestration] 任务终止（${out.reason}）。最后阶段：${entry.state.st.stage}，' +
          '已保留失败轨迹供检查或后续复现。`;
        if (typeof session?.append === 'function') {
          session.append('user/message', {
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'plugin', plugin: name },
          });
        }
      }
      return out;
    }
    if (out.action === 'block-step') {
      throw new Error(`[orcarestration] 阻断推送：静态校验违规集非空，IR 未放行进入代码生成（reason=${out.reason}）`);
    }
    if (out.toInject.length > 0 && agent) {
      const text = out.toInject.map((x) => {
        if (typeof x === 'string') return x;
        if (x && x.Repair) return buildRepairInstruction(entry.state.st.Ut);
        return JSON.stringify(x);
      }).join('\n');
      agent.inbox.push({
        id: ((typeof globalThis !== 'undefined' && globalThis) || global).crypto.randomUUID(),
        role: 'user',
        source: { kind: 'orcarestration', plugin: name },
        content: [{ type: 'text', text }],
      });
    }
    return out;
  };

  const offStep = ctx.on('step/start', async (payload, agent) => {
    const session = payload?.session ?? payload?.agent?.session ?? agent?.session;
    if (!session || !session.id) return;
    const entry = sessions.get(session.id);
    if (!entry) return;
    const plan = await readPlan(session);
    if (!entry.planLoaded) {
      entry.planLoaded = true;
      entry.state.cf.legacyAllowUnsupported = plan.legacyAllowUnsupported;
      entry.state.cf.maxRepairSteps = plan.maxRepairSteps;
      entry.state.task.limited = plan.limited;
      entry.state.task.downgrade = plan.downgrade;
      entry.state.task.unsupported = plan.unsupportedFields;
    }
    const stepUstatic = payload?.Ustatic ?? (payload?.result?.Ustatic ?? null);
    const stepUt = payload?.Ut ?? (payload?.result?.Ut ?? null);
    const isExecution = entry.state.st.stage === 'code';
    const stepPayload = {
      sessionId: session.id,
      step: entry.state.st.steps,
      UtDelta: stepUt,
    };
    if (stepUstatic !== null && stepUstatic !== undefined) {
      stepPayload.UstaticDelta = stepUstatic;
    }
    await dispatch(session, agent, stepPayload);
  }, { global: true });

  ctx.on('agent/created', async ({ agent, session }) => {
    if (!agent || !session || !session.id) return;
    if (!agent.meta || !agent.meta[META_KEY]) return;
    const plan = await readPlan(session);
    const entry = stateOf(session.id, plan);
    entry.agent = agent;
    entry.planLoaded = true;
    entry.state.cf.legacyAllowUnsupported = plan.legacyAllowUnsupported;
    entry.state.cf.admitEnabled = plan.admitEnabled;
    entry.state.task.limited = plan.limited;
    entry.state.task.downgrade = plan.downgrade;
    entry.state.task.unsupported = plan.unsupportedFields;
  }, { global: true });

  ctx.on('session/event', async (session, event, agent) => {
    const id = session?.id;
    if (!id) return;
    const entry = sessions.get(id);
    if (!entry) return;
    if (event?.type === 'turn/end') {
      if (entry.state.st.stage === 'done') {
        sessions.delete(id);
        return;
      }
      if (!entry.agent && agent) entry.agent = agent;
    }
  }, { global: true });

  ctx.effect(() => () => {
    sessions.clear();
  });
}

export default { name, inject, apply, validateStageInput, hasStaticViolations, hasExecViolations, createRunState, markAdmitted, routeStep, downgradeTask, buildRepairInstruction, extractPlanFromMessages, shouldTerminate };
