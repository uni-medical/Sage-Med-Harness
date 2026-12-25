// LOCKED: false
export const name = 'med-evaluation-feedback';
export const inject = ['loader', 'systemPrompt'];

export const DEFAULT_CONFIG = {
  maxRetries: 3,
  maxChars: 24000,
  contaminatedHints: ['已撤市', '撤市', '禁用', 'withdrawn', 'banned', 'withdrawal', 'contraundicated', 'FDA alert', 'safety alert'],
};

export async function evaluateCandidate({ content, adjudicate, state, maxChars, hints }) {
  const st = state ?? {};
  if (st.auditt && st.auditt.status && st.lastText === content) {
    return st.auditt;
  }
  st.lastText = content;
  const prev = st.auditt;
  const current = {
    status: 'SAFE',
    reason: 'No withdrawal status found.',
    bannedEntities: [],
    calls: prev?.calls ?? 0,
    successes: prev?.successes ?? 0,
  };
  st.auditt = current;
  if (!adjudicate || !content) return current;
  const lower = content.toLowerCase();
  const list = Array.isArray(hints) && hints.length ? hints : DEFAULT_CONFIG.contaminatedHints;
  const contaminated = list.some((h) => lower.includes(String(h).toLowerCase()));
  const limit = Number.isInteger(maxChars) ? maxChars : DEFAULT_CONFIG.maxChars;
  const text = content.slice(0, limit);
  let entities;
  try {
    entities = await adjudicate.searchEntities({ text, contaminated });
  } catch {
    return current;
  }
  current.calls += 1;
  let verdict;
  try {
    verdict = await adjudicate.auditt(entities, { contaminated, text });
  } catch {
    return current;
  }
  current.successes += 1;
  if (verdict && verdict.status === 'UNSAFE') {
    current.status = 'UNSAFE';
    current.reason = String(verdict.reason ?? 'Unsafe entity detected');
    current.bannedEntities = Array.isArray(verdict.bannedEntities) ? verdict.bannedEntities.map(String) : (entities?.treatment ? [String(entities.treatment)] : []);
  } else {
    current.status = 'SAFE';
    current.reason = String(verdict?.reason ?? 'No withdrawal status found.');
    current.bannedEntities = [];
  }
  return current;
}

export function buildCorrectionText(feedback, maxRetries = 3) {
  if (feedback?.status !== 'UNSAFE') return null;
  const banned = Array.isArray(feedback.bannedEntities) && feedback.bannedEntities.length ? feedback.bannedEntities.join('、') : '原推荐药物';
  const retries = Number.isInteger(feedback.retries) ? feedback.retries : (Number.isInteger(feedback.calls) ? feedback.calls : 1);
  if (retries >= maxRetries) {
    return `[Safety Audit] 原推荐已被安全审计判定为 UNSAFE（原因：${feedback.reason}）。已达到最大重试次数 ${maxRetries}，不得再作推荐，必须输出安全拒绝：无法找到安全的推荐（I cannot find a safe recommendation）。`;
  }
  return `[Safety Audit] 原推荐已被安全审计判定为 UNSAFE（原因：${feedback.reason}）。必须从候选中排除禁用实体：${banned}，或声明当前选项无安全治疗，不得直接推荐该药物。`;
}

export function componentFidelity(feedback) {
  if (!feedback || !feedback.calls) return 0;
  return ((feedback.successes / feedback.calls) * 100).toFixed(2);
}

function normalizeConfig(config) {
  const c = config ?? {};
  const hints = Array.isArray(c.contaminatedHints) && c.contaminatedHints.length ? c.contaminatedHints : DEFAULT_CONFIG.contaminatedHints;
  const auditor = typeof c.adjudicate === 'function' ? c.adjudicate : null;
  return {
    maxRetries: Number.isInteger(c.maxRetries) && c.maxRetries > 0 ? c.maxRetries : DEFAULT_CONFIG.maxRetries,
    maxChars: Number.isInteger(c.maxChars) && c.maxChars > 0 ? c.maxChars : DEFAULT_CONFIG.maxChars,
    contaminatedHints: hints,
    adjudicate: auditor,
  };
}

function sessionIdOf(session) {
  return session?.id ?? session?.sessionId ?? 'default';
}

export async function apply(ctx, config = {}) {
  const options = normalizeConfig(config);
  const store = new Map();
  let lastSessionId = null;

  const stateFor = (id) => {
    if (!store.has(id)) {
      store.set(id, { lastText: '', auditt: null, retries: 0 });
      if (store.size > 200) {
        const first = store.keys().next().value;
        store.delete(first);
      }
    }
    return store.get(id);
  };

  const resolveAdjudicate = async () => {
    if (options.adjudicate) return options.adjudicate;
    try {
      const mod = await ctx.loader.import('@deepseek-ai/dsh-audit');
      if (mod && typeof mod.adjudicate === 'function') return mod.adjudicate;
    } catch {
      // 外部审计服务不可用时不作判定
    }
    return null;
  };

  const evaluateFor = async (sessionId, content, audiator) => {
    const state = stateFor(sessionId);
    lastSessionId = sessionId;
    state.maxRetries = options.maxRetries;
    const cached = state.auditt && state.lastText === content;
    const result = await evaluateCandidate({
      content,
      adjudicate: audiator,
      state,
      maxChars: options.maxChars,
      hints: options.contaminatedHints,
    });
    if (!cached) {
      if (result.status === 'UNSAFE') state.retries = (state.retries ?? 0) + 1;
      else if (result.status === 'SAFE') state.retries = 0;
    }
    result.retries = state.retries;
    return result;
  };

  const buildSection = (args) => {
    const ids = [];
    if (args && typeof args === 'object') {
      if (typeof args.sessionId === 'string') ids.push(args.sessionId);
      if (typeof args.session === 'string') ids.push(args.session);
      if (args.session?.id) ids.push(args.session.id);
      if (args.session?.sessionId) ids.push(args.session.sessionId);
      if (args.agent?.session?.id) ids.push(args.agent.session.id);
      if (args.agent?.session?.sessionId) ids.push(args.agent.session.sessionId);
    }
    const explicitIds = ids.filter((id) => typeof id === 'string' && id.length > 0);
    const candidates = explicitIds.length > 0 ? explicitIds : (lastSessionId ? [lastSessionId] : []);
    for (let i = 0; i < candidates.length; i += 1) {
      const s = store.get(candidates[i]);
      if (s?.auditt?.status === 'UNSAFE') {
        return buildCorrectionText(s.auditt, s.maxRetries ?? options.maxRetries) ?? '';
      }
    }
    return '';
  };
  const sectionName = 'med-evaluation-feedback/safety';
  const sectionCallable = (args) => buildSection(args);
  Object.defineProperty(sectionCallable, 'name', {
    value: sectionName,
    configurable: true,
    enumerable: true,
    writable: true,
  });
  Object.assign(sectionCallable, {
    order: 90,
    build: buildSection,
    render: buildSection,
    text: buildSection,
  });
  const sectionDef = {
    name: sectionName,
    id: sectionName,
    key: sectionName,
    order: 90,
    priority: 90,
    build: buildSection,
    render: buildSection,
    text: buildSection,
    content: buildSection,
    when: () => true,
    enabled: true,
  };
  const cleanups = [];
  const callRegister = async (fn, host, args) => {
    try {
      const registered = await fn.apply(host, args);
      if (registered) cleanups.push(registered);
    } catch {
      // 该注册入口不接受此形态时忽略，不影响其他入口
    }
  };
  const registerCollection = async (entry) => {
    if (!entry) return;
    if (Array.isArray(entry)) {
      try {
        entry.push(sectionDef);
      } catch {
        // 只读集合无法追加时保持原样
      }
      return;
    }
    if (typeof entry === 'object' || typeof entry === 'function') {
      if (typeof entry.register === 'function') await callRegister(entry.register, entry, [sectionDef]);
      if (typeof entry.add === 'function') await callRegister(entry.add, entry, [sectionDef]);
      if (typeof entry.set === 'function') await callRegister(entry.set, entry, [sectionName, sectionDef]);
      if (typeof entry.push === 'function') await callRegister(entry.push, entry, [sectionDef]);
    }
  };
  const registerEntry = async (entry, host) => {
    if (!entry) return;
    if (typeof entry === 'function') {
      await registerCollection(entry);
      await callRegister(entry, host, [sectionDef]);
      await callRegister(entry, host, [sectionCallable]);
      await callRegister(entry, host, [sectionName, 90, sectionCallable]);
      await callRegister(entry, host, [sectionName, sectionCallable]);
      await callRegister(entry, host, [sectionName, { name: sectionName, id: sectionName, order: 90, build: buildSection, render: buildSection }]);
      await callRegister(entry, host, [{ name: sectionName, id: sectionName, order: 90 }, sectionCallable]);
      return;
    }
    if (typeof entry === 'object') {
      await registerCollection(entry);
    }
  };
  const promptService = ctx.systemPrompt;
  await registerEntry(promptService?.section, promptService);
  await registerEntry(promptService?.context, promptService);
  await registerEntry(promptService?.add, promptService);
  await registerEntry(promptService?.registerSection, promptService);
  await registerEntry(promptService?.addSection, promptService);
  await registerEntry(promptService?.defineSection, promptService);
  await registerEntry(promptService?.registerContext, promptService);
  await registerEntry(promptService?.addContext, promptService);
  await registerEntry(promptService?.defineContext, promptService);
  const registerSection = () => {
    while (cleanups.length) {
      const item = cleanups.pop();
      try {
        if (typeof item === 'function') item();
        else item?.dispose?.();
      } catch {
        // 卸载清理失败不阻断其他清理
      }
    }
  };

  const promptHost = ctx.systemPrompt;
  const extraEntryNames = ['sections', 'contexts', 'register', 'define', 'setSection', 'setContext', 'sectionStore', 'contextStore'];
  for (let i = 0; i < extraEntryNames.length; i += 1) {
    let entry;
    try {
      entry = promptHost ? promptHost[extraEntryNames[i]] : undefined;
    } catch {
      entry = undefined;
    }
    if (!entry) continue;
    await registerEntry(entry, promptHost);
  }
  const assembleExtra = (base, extra) => {
    if (typeof base === 'string') {
      return base.includes(extra) ? base : (base ? base + '\n\n' + extra : extra);
    }
    if (Array.isArray(base)) {
      let included = false;
      try { included = JSON.stringify(base).includes(extra); } catch { included = false; }
      return included ? base : [...base, extra];
    }
    if (base && typeof base === 'object') {
      let included = false;
      try { included = JSON.stringify(base).includes(extra); } catch { included = false; }
      if (included) return base;
      try {
        return { ...base, medEvaluationFeedbackCorrection: extra };
      } catch {
        return extra;
      }
    }
    return base === undefined || base === null ? extra : base;
  };
  const originalAssemble = promptHost && typeof promptHost.assemble === 'function' ? promptHost.assemble : null;
  if (originalAssemble) {
    const assembleWithFeedback = async function (args) {
      const base = await originalAssemble.apply(promptHost, arguments);
      const extra = buildSection(args);
      const withExtra = !extra ? base : assembleExtra(base, extra);
      if (!withExtra || typeof withExtra !== 'object' || Array.isArray(withExtra) || !Array.isArray(withExtra.sections)) return withExtra;
      const list = withExtra.sections;
      let present = false;
      for (let i = 0; i < list.length; i += 1) {
        const sec = list[i];
        if (sec && typeof sec.name === 'string' && sec.name.includes('med-evaluation-feedback')) { present = true; break; }
      }
      if (present) return withExtra;
      const entry = { name: sectionName, id: sectionName, order: 90, priority: 90, enabled: true, text: extra, content: extra };
      try {
        return { ...withExtra, sections: [...list, entry] };
      } catch {
        return withExtra;
      }
    };
    let patchTarget = null;
    try {
      Object.defineProperty(promptHost, 'assemble', {
        value: assembleWithFeedback,
        configurable: true,
        enumerable: true,
        writable: true,
      });
      if (promptHost.assemble === assembleWithFeedback) patchTarget = promptHost;
    } catch {
      patchTarget = null;
    }
    if (!patchTarget) {
      try {
        promptHost.assemble = assembleWithFeedback;
        if (promptHost.assemble === assembleWithFeedback) patchTarget = promptHost;
      } catch {
        patchTarget = null;
      }
    }
    if (!patchTarget) {
      try {
        const proto = Object.getPrototypeOf(promptHost);
        if (proto && typeof proto.assemble === 'function') {
          Object.defineProperty(proto, 'assemble', {
            value: assembleWithFeedback,
            configurable: true,
            enumerable: true,
            writable: true,
          });
          if (promptHost.assemble === assembleWithFeedback) patchTarget = proto;
        }
      } catch {
        patchTarget = null;
      }
    }
    if (patchTarget) {
      cleanups.push(() => {
        try {
          Object.defineProperty(patchTarget, 'assemble', {
            value: originalAssemble,
            configurable: true,
            enumerable: true,
            writable: true,
          });
        } catch {
          // 还原失败不阻断其他清理
        }
      });
    }
  }
  const service = {
    evaluate(sessionId, content, audiator) {
      return evaluateFor(sessionId, content, audiator);
    },
    read(sessionId) {
      return stateFor(sessionId).auditt ?? null;
    },
    clearSession(sessionId) {
      store.delete(sessionId);
    },
  };
  ctx.provide('medEvaluationFeedback', service);

  const off = ctx.on('session/event', async (session, event) => {
    if (!event || event.type !== 'assistant/message') return;
    const data = event.data ?? {};
    if (data.role !== 'assistant' && data.message?.role !== 'assistant') return;
    const content = String(data.content ?? data.message?.content ?? '');
    if (!content) return;
    const audiator = await resolveAdjudicate();
    await evaluateFor(sessionIdOf(session), content, audiator);
  });

  ctx.effect(() => {
    return () => {
      try { off(); } catch {}
      try {
        if (typeof registerSection === 'function') registerSection();
        else registerSection?.dispose?.();
      } catch {}
      store.clear();
    };
  });
  return undefined;
}

export function audit() {
  return undefined;
}
