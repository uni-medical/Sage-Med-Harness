// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * Individual-meeting critic loop evaluator (evaluationFeedback).
 *
 * Paper basis: the Virtual Lab's individual meetings pair a scientist agent with
 * a Scientific Critic. The critic must propose concrete agenda improvements,
 * assert adherence to the agenda and its questions, and must not implement the
 * answer itself. The scientist then revises against the critic's most recent
 * feedback, and the meeting iterates until the loop converges.
 *
 * Adaptation (not a reproduction): this plugin is an observer over the real DSH
 * `session/event` feed. It does not replace the native Agent loop. It records
 * the submitted answer, validates each critique extension record against the
 * three verifiable constraints, binds each revision to the latest valid
 * critique id, and exposes per-Session records, violations and convergence.
 * When a valid critique is pending, the next real `assistant/message` text is
 * the revision of that critique. Blind ranking and code-enhancement counting
 * stay offline pure analyses. No model, network, file or environment access.
 */

export const name = 'critic-loop-evaluator';
export const inject = [];

const SERVICE_NAME = 'criticLoopEvaluator';

/**
 * Structured loop inputs are plugin-owned extension records written with the
 * host session SDK's `appendPluginRecord`. The `plugin:` prefix makes them
 * ignorable: a reader that does not know the record retains and skips it, and
 * the record never enters the model-visible surface or corrupts durable replay.
 * Bare `answer/submitted`, `critic/feedback` and `answer/revised` event types
 * are NOT valid released Session events and must never be written.
 */
export const RECORD_TYPES = Object.freeze({
  answer: 'plugin:critic-loop-evaluator/answer/submitted',
  critique: 'plugin:critic-loop-evaluator/critic/feedback',
  revision: 'plugin:critic-loop-evaluator/answer/revised',
});

const EVENT_ANSWER_SUBMITTED = RECORD_TYPES.answer;
const EVENT_CRITIQUE = RECORD_TYPES.critique;
const EVENT_ANSWER_REVISED = RECORD_TYPES.revision;
const EVENT_ASSISTANT_MESSAGE = 'assistant/message';

// ---------- 纯逻辑：批评校验 ----------

function trimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function validateCritique(critique, agenda = {}) {
  const errors = [];
  if (critique == null || typeof critique !== 'object') {
    return { ok: false, errors: ['critique must be an object'] };
  }
  const text = trimmedString(critique.text);
  if (text.length === 0) errors.push('critique text is empty');
  if (critique.implementation !== 'none') {
    errors.push('critic must not implement the answer (implementation must be "none")');
  }
  if (critique.adherence !== true) {
    errors.push('critique must assert agenda adherence');
  }
  const covered = Array.isArray(critique.coveredQuestions)
    ? critique.coveredQuestions.filter((q) => typeof q === 'string')
    : [];
  const required = Array.isArray(agenda.questions)
    ? agenda.questions.filter((q) => typeof q === 'string' && q.trim().length > 0)
    : [];
  if (required.length > 0) {
    const missing = required.filter((q) => !covered.includes(q));
    if (missing.length > 0) {
      errors.push(`critique does not address agenda questions: ${missing.join(',')}`);
    }
  }
  const suggestions = Array.isArray(critique.suggestions)
    ? critique.suggestions.filter((s) => trimmedString(s).length > 0)
    : [];
  if (suggestions.length === 0) {
    errors.push('critique must contain at least one improvement suggestion');
  }
  return { ok: errors.length === 0, errors };
}

export function validateRevision(revision, lastCritiqueId) {
  const errors = [];
  if (revision == null || typeof revision !== 'object') {
    return { ok: false, errors: ['revision must be an object'] };
  }
  const text = trimmedString(revision.text);
  if (text.length === 0) errors.push('revision text is empty');
  if (!lastCritiqueId) {
    errors.push('no prior critique to revise against');
  } else if (revision.addressesCritiqueId !== lastCritiqueId) {
    errors.push('revision does not reference the latest critique id');
  }
  return { ok: errors.length === 0, errors };
}

export function computeLoopStats(rounds) {
  const list = Array.isArray(rounds) ? rounds : [];
  let critiques = 0;
  let revisions = 0;
  let invalidCritiques = 0;
  let unaddressedRevisions = 0;
  for (const r of list) {
    if (r.kind === 'critique') {
      critiques += 1;
      if (!r.valid) invalidCritiques += 1;
    } else if (r.kind === 'revision') {
      revisions += 1;
      if (!r.valid) unaddressedRevisions += 1;
    }
  }
  return { critiques, revisions, invalidCritiques, unaddressedRevisions };
}

// ---------- 纯逻辑：离线盲评排序 ----------
// evaluations: [{ reviewer, rankings: { [candidateId]: { accuracy, creativity, comprehensiveness } } }]
// 返回每个候选的平均名次（1 最好），名次按各维度降序排名后取平均。
export function rankBlindEvaluations(evaluations) {
  if (!Array.isArray(evaluations) || evaluations.length === 0) {
    return { ok: false, errors: ['evaluations must be a non-empty array'] };
  }
  const dims = ['accuracy', 'creativity', 'comprehensiveness'];
  const totals = new Map();
  for (const ev of evaluations) {
    if (!ev || typeof ev.rankings !== 'object' || ev.rankings == null) {
      return { ok: false, errors: ['each evaluation needs rankings object'] };
    }
    const ids = Object.keys(ev.rankings);
    if (ids.length === 0) return { ok: false, errors: ['rankings must not be empty'] };
    for (const dim of dims) {
      const scored = ids.map((id) => {
        const v = ev.rankings[id]?.[dim];
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new Error(`invalid score for ${id}.${dim}`);
        }
        return { id, v };
      });
      scored.sort((a, b) => b.v - a.v || a.id.localeCompare(b.id));
      scored.forEach((s, idx) => {
        const cur = totals.get(s.id) || { sum: 0, count: 0 };
        cur.sum += idx + 1;
        cur.count += 1;
        totals.set(s.id, cur);
      });
    }
  }
  const result = [];
  for (const [id, t] of totals) {
    result.push({ id, meanRank: t.sum / t.count });
  }
  result.sort((a, b) => a.meanRank - b.meanRank || a.id.localeCompare(b.id));
  return { ok: true, ranking: result };
}

// ---------- 纯逻辑：代码增强计数 ----------
// changes: [{ type: 'positive'|'negative', description }]
export function countCodeEnhancements(changes) {
  if (!Array.isArray(changes)) {
    return { ok: false, errors: ['changes must be an array'] };
  }
  let positive = 0;
  let negative = 0;
  for (const c of changes) {
    if (!c || (c.type !== 'positive' && c.type !== 'negative')) {
      return { ok: false, errors: ['each change needs type positive|negative'] };
    }
    if (c.type === 'positive') positive += 1;
    else negative += 1;
  }
  return { ok: true, positive, negative, net: positive - negative };
}

// ---------- 运行时会话事件 -> 每 Session 状态机 ----------

export function createLoopState() {
  return {
    agendaQuestions: [],
    rounds: [],
    answers: 0,
    lastValidCritiqueId: null,
    lastAddressedCritiqueId: null,
    observedRevisionFor: null,
    lastRevisionIndex: null,
  };
}

/** DSH assistant content is a block array; only text blocks are model-visible prose. */
export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (block) =>
        block !== null &&
        typeof block === 'object' &&
        block.type === 'text' &&
        typeof block.text === 'string',
    )
    .map((block) => block.text)
    .join('');
}

function eventData(event) {
  const data = event && typeof event === 'object' ? event.data : null;
  return data !== null && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

function hasPendingCritique(state) {
  return (
    state.answers > 0 &&
    state.lastValidCritiqueId !== null &&
    state.lastAddressedCritiqueId !== state.lastValidCritiqueId
  );
}

function pushRevision(state, text, addressesCritiqueId, seq, observed) {
  const revision = {
    text: trimmedString(text),
    addressesCritiqueId:
      typeof addressesCritiqueId === 'string' && addressesCritiqueId.length > 0
        ? addressesCritiqueId
        : null,
  };
  const verdict = validateRevision(revision, state.lastValidCritiqueId);
  state.rounds.push({
    kind: 'revision',
    seq: typeof seq === 'number' ? seq : null,
    text: revision.text,
    critiqueId: revision.addressesCritiqueId,
    valid: verdict.ok,
    errors: verdict.errors,
    observed,
  });
  state.lastRevisionIndex = state.rounds.length - 1;
  if (verdict.ok) state.lastAddressedCritiqueId = state.lastValidCritiqueId;
  state.observedRevisionFor = observed && verdict.ok ? state.lastValidCritiqueId : null;
  return verdict;
}

/**
 * Apply one real Session event to the critic-loop state of that Session.
 * Exported so the state machine can be unit-tested without a host context.
 */
export function applyLoopEvent(state, event) {
  if (state == null || typeof state !== 'object' || !Array.isArray(state.rounds)) return state;
  if (event == null || typeof event !== 'object' || typeof event.type !== 'string') return state;
  const data = eventData(event);
  const seq = typeof event.seq === 'number' ? event.seq : null;

  if (event.type === EVENT_ANSWER_SUBMITTED) {
    const agendaQuestions = Array.isArray(data.agendaQuestions)
      ? data.agendaQuestions.filter((q) => typeof q === 'string' && q.trim().length > 0)
      : [];
    if (agendaQuestions.length > 0) state.agendaQuestions = agendaQuestions.slice();
    state.answers += 1;
    state.rounds.push({
      kind: 'answer',
      seq,
      text: trimmedString(data.text),
      agendaQuestions: state.agendaQuestions.slice(),
    });
    return state;
  }

  if (event.type === EVENT_CRITIQUE) {
    const id = trimmedString(data.id);
    const critique = {
      id,
      text: data.text,
      implementation: data.implementation,
      adherence: data.adherence,
      coveredQuestions: data.coveredQuestions,
      suggestions: data.suggestions,
    };
    const errors = [];
    if (id.length === 0) errors.push('critique id is required');
    if (state.answers < 1) errors.push('critique received before any submitted answer');
    errors.push(...validateCritique(critique, { questions: state.agendaQuestions }).errors);
    const valid = errors.length === 0;
    state.rounds.push({
      kind: 'critique',
      seq,
      id: id.length > 0 ? id : null,
      valid,
      errors,
    });
    if (valid) {
      state.lastValidCritiqueId = id;
      state.observedRevisionFor = null;
    }
    return state;
  }

  if (event.type === EVENT_ANSWER_REVISED) {
    pushRevision(state, data.text, data.addressesCritiqueId, seq, false);
    return state;
  }

  if (event.type === EVENT_ASSISTANT_MESSAGE) {
    if (!hasPendingCritique(state)) return state;
    const message = data.message !== null && typeof data.message === 'object' ? data.message : null;
    const text = textOfContent(message ? message.content : undefined).trim();
    if (text.length === 0) return state;
    const critiqueId = state.lastValidCritiqueId;
    const lastIndex = state.lastRevisionIndex;
    const last = lastIndex != null ? state.rounds[lastIndex] : null;
    if (state.observedRevisionFor === critiqueId && last && last.kind === 'revision' && last.valid) {
      // A multi-message turn: the final assistant text is the revision of the
      // same pending critique, so it replaces the earlier partial text instead
      // of adding another revision round.
      last.text = text;
      return state;
    }
    pushRevision(state, text, critiqueId, seq, true);
  }
  return state;
}

/**
 * Convergence requires a complete, violation-free answer -> valid critique ->
 * revision round whose revision cites the latest valid critique. Invalid
 * critiques and unaddressed revisions never disappear, so a later correct
 * revision cannot erase an earlier violation.
 */
export function computeConvergence(state) {
  if (state == null || typeof state !== 'object' || !Array.isArray(state.rounds)) return false;
  const stats = computeLoopStats(state.rounds);
  if (stats.invalidCritiques > 0 || stats.unaddressedRevisions > 0) return false;
  if (state.answers < 1 || stats.critiques < 1 || stats.revisions < 1) return false;
  if (state.lastValidCritiqueId == null) return false;
  let lastRevision = null;
  for (let i = state.rounds.length - 1; i >= 0; i -= 1) {
    if (state.rounds[i].kind === 'revision') {
      lastRevision = state.rounds[i];
      break;
    }
  }
  return Boolean(
    lastRevision && lastRevision.valid && lastRevision.critiqueId === state.lastValidCritiqueId,
  );
}

/** Invalid critique and revision records; answer records are never violations. */
export function collectViolations(state) {
  if (state == null || typeof state !== 'object' || !Array.isArray(state.rounds)) return [];
  return state.rounds
    .filter((r) => (r.kind === 'critique' || r.kind === 'revision') && !r.valid)
    .map((r) => ({ kind: r.kind, id: r.id ?? r.critiqueId ?? null, errors: r.errors }));
}

// ---------- 运行时服务 ----------

function makeService(getState) {
  return {
    recordOf(session) {
      const st = getState(session);
      return st ? st.rounds.slice() : [];
    },
    summary(session) {
      const st = getState(session);
      if (!st) return { critiques: 0, revisions: 0, invalidCritiques: 0, unaddressedRevisions: 0 };
      return computeLoopStats(st.rounds);
    },
    violations(session) {
      return collectViolations(getState(session));
    },
    isConverged(session) {
      const st = getState(session);
      return st ? computeConvergence(st) : false;
    },
  };
}

export function apply(ctx) {
  const states = new WeakMap();
  const statesById = new Map();

  function getState(session) {
    if (!session || typeof session !== 'object') return null;
    const known = states.get(session);
    if (known) return known;
    const rawHeader = session.header;
    const header = rawHeader !== null && typeof rawHeader === 'object' ? rawHeader : {};
    const id = typeof header.id === 'string' ? header.id : null;
    if (id !== null) {
      const byId = statesById.get(id);
      if (byId) {
        states.set(session, byId);
        return byId;
      }
    }
    const created = createLoopState();
    states.set(session, created);
    if (id !== null) statesById.set(id, created);
    return created;
  }

  const service = makeService(getState);
  ctx.provide(SERVICE_NAME, service);

  const off = ctx.on('session/event', (session, event) => {
    const st = getState(session);
    if (!st) return;
    applyLoopEvent(st, event);
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof off === 'function') off();
    });
  }
  return { service, dispose: () => (typeof off === 'function' ? off() : undefined) };
}