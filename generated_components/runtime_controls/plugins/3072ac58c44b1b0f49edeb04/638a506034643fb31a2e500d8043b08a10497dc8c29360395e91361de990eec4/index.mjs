// LOCKED: false
export const name = 'jev-gate-admission';
export const inject = ['tools', 'systemPrompt'];

export const JEVGATE_SERVICE_NAME = 'jevGate';
export const JEVGATE_TOOL_NAME = 'jevGateSubmitCandidate';
export const JEVGATE_SECTION_NAME = 'jevGate-l3-experience';

const GLOBAL_KEY = '__jevGate_global__';
const NEWLINE = String.fromCharCode(10);
const BASE_CONFIG = {
  enabled: true,
  minScore: 0.5,
  minLessonLength: 8,
  maxLessonLength: 4000,
  blockSensitive: true,
  requireSupport: false,
  maxLibrarySize: 500,
  retrieveLimit: 8,
  libraryScope: 'global',
  sectionOrder: 520,
  sectionHeader: '[JevGate L3 reusable experience library]'
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function bound(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function roundScore(value) {
  return Math.round(value * 10000) / 10000;
}

function positiveInteger(value, fallback) {
  if (isNumber(value) && value >= 1) return Math.floor(value);
  return fallback;
}

function normalText(text) {
  const input = String(text).trim();
  let output = '';
  let pendingSpace = false;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    const isSpace = code === 32 || code === 9 || code === 10 || code === 13;
    if (isSpace) {
      if (output.length > 0) pendingSpace = true;
    } else {
      if (pendingSpace) {
        output += ' ';
        pendingSpace = false;
      }
      output += input[index];
    }
  }
  return output;
}

function optionalString(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new TypeError(label + ' must be a string');
  const piece = value.trim();
  return piece.length > 0 ? piece : null;
}

function cleanSessionIdentifier(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

let localIdSeq = 0;
function nextLocalId(prefix) {
  localIdSeq += 1;
  return prefix + '-' + Date.now().toString(36) + '-' + localIdSeq;
}

export function normalizeJevGateConfig(config = {}) {
  const source = isPlainObject(config) ? config : {};
  const blockSubstrings = Array.isArray(source.blockSubstrings)
    ? source.blockSubstrings
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    : [];
  return {
    enabled: source.enabled !== false,
    minScore: isNumber(source.minScore) ? bound(source.minScore, 0, 1) : BASE_CONFIG.minScore,
    minLessonLength: positiveInteger(source.minLessonLength, BASE_CONFIG.minLessonLength),
    maxLessonLength: positiveInteger(source.maxLessonLength, BASE_CONFIG.maxLessonLength),
    blockSensitive: source.blockSensitive !== false,
    requireSupport: source.requireSupport === true,
    maxLibrarySize: positiveInteger(source.maxLibrarySize, BASE_CONFIG.maxLibrarySize),
    retrieveLimit: positiveInteger(source.retrieveLimit, BASE_CONFIG.retrieveLimit),
    libraryScope: source.libraryScope === 'session' ? 'session' : 'global',
    sectionOrder: isNumber(source.sectionOrder) ? source.sectionOrder : BASE_CONFIG.sectionOrder,
    sectionHeader: typeof source.sectionHeader === 'string' && source.sectionHeader.trim().length > 0 ? source.sectionHeader.trim() : BASE_CONFIG.sectionHeader,
    blockSubstrings: blockSubstrings
  };
}

export function normalizeJevGateCandidate(input) {
  let raw;
  if (typeof input === 'string') raw = { lesson: input };
  else if (isPlainObject(input)) raw = input;
  else throw new TypeError('candidate must be a string or object');
  if (typeof raw.lesson !== 'string') throw new TypeError('candidate.lesson must be a string');
  const lesson = raw.lesson.trim();
  const support = [];
  if (raw.support !== undefined && raw.support !== null) {
    if (typeof raw.support === 'string') {
      const one = raw.support.trim();
      if (one.length > 0) support.push(one);
    } else if (Array.isArray(raw.support)) {
      for (const item of raw.support) {
        if (typeof item !== 'string') throw new TypeError('candidate.support items must be strings');
        const piece = item.trim();
        if (piece.length > 0) support.push(piece);
      }
    } else throw new TypeError('candidate.support must be an array of strings');
  }
  let confidence = null;
  if (raw.confidence !== undefined && raw.confidence !== null) {
    if (!isNumber(raw.confidence) || raw.confidence < 0 || raw.confidence > 1) {
      throw new TypeError('candidate.confidence must be a number between 0 and 1');
    }
    confidence = raw.confidence;
  }
  if (raw.sensitive !== undefined && raw.sensitive !== null && typeof raw.sensitive !== 'boolean') {
    throw new TypeError('candidate.sensitive must be a boolean');
  }
  if (raw.flaggedError !== undefined && raw.flaggedError !== null && typeof raw.flaggedError !== 'boolean') {
    throw new TypeError('candidate.flaggedError must be a boolean');
  }
  const task = optionalString(raw.task, 'candidate.task');
  const caseId = optionalString(raw.caseId, 'candidate.caseId');
  const kind = optionalString(raw.kind, 'candidate.kind');
  let id = null;
  if (raw.id !== undefined && raw.id !== null) {
    if (typeof raw.id !== 'string') throw new TypeError('candidate.id must be a string');
    const piece = raw.id.trim();
    id = piece.length > 0 ? piece : null;
  }
  return {
    id: id,
    lesson: lesson,
    task: task,
    caseId: caseId,
    kind: kind,
    support: support,
    confidence: confidence,
    sensitive: raw.sensitive === true,
    flaggedError: raw.flaggedError === true
  };
}

export function defaultJevGateEvaluator(candidateInput, configInput = {}) {
  const config = normalizeJevGateConfig(configInput);
  const candidate = normalizeJevGateCandidate(candidateInput);
  const reasons = [];
  let blocked = false;
  if (candidate.lesson.length === 0) {
    reasons.push('empty-lesson');
    blocked = true;
  } else {
    if (candidate.lesson.length < config.minLessonLength) {
      reasons.push('lesson-too-short');
      blocked = true;
    }
    if (candidate.lesson.length > config.maxLessonLength) {
      reasons.push('lesson-too-long');
      blocked = true;
    }
  }
  if (config.blockSensitive && candidate.sensitive) {
    reasons.push('sensitive-lesson');
    blocked = true;
  }
  if (candidate.flaggedError) {
    reasons.push('flagged-error');
    blocked = true;
  }
  if (config.requireSupport && candidate.support.length === 0) {
    reasons.push('support-required');
    blocked = true;
  }
  const lower = candidate.lesson.toLowerCase();
  for (const pattern of config.blockSubstrings) {
    if (lower.includes(pattern.toLowerCase())) {
      reasons.push('blocked-substring');
      blocked = true;
      break;
    }
  }
  const confidence = candidate.confidence === null ? 0.5 : candidate.confidence;
  const supportStrength = Math.min(1, candidate.support.length / 2);
  const quality = blocked ? 0 : 1;
  const score = roundScore(0.45 * confidence + 0.30 * supportStrength + 0.25 * quality);
  if (!blocked && score < config.minScore) reasons.push('below-min-score');
  return { admitted: !blocked && score >= config.minScore, score: score, reasons: reasons };
}

function normalizeEvaluatorDecision(raw) {
  if (typeof raw === 'boolean') return { admitted: raw, score: null, reasons: [] };
  if (!isPlainObject(raw)) return null;
  let admitted;
  if (typeof raw.admitted === 'boolean') admitted = raw.admitted;
  else if (typeof raw.admit === 'boolean') admitted = raw.admit;
  else if (typeof raw.decision === 'string') {
    const decision = raw.decision.trim().toLowerCase();
    if (decision === 'admitted' || decision === 'admit' || decision === 'allow' || decision === 'accept' || decision === 'accepted') admitted = true;
    else if (decision === 'rejected' || decision === 'reject' || decision === 'blocked' || decision === 'block' || decision === 'skip') admitted = false;
  }
  if (admitted === undefined) return null;
  let score = null;
  if (isNumber(raw.score)) score = bound(raw.score, 0, 1);
  let reasons = [];
  if (Array.isArray(raw.reasons)) reasons = raw.reasons.filter((item) => typeof item === 'string');
  else if (typeof raw.reasons === 'string') reasons = [raw.reasons];
  if (reasons.length === 0 && typeof raw.reason === 'string') reasons = [raw.reason];
  return { admitted: admitted, score: score, reasons: reasons };
}

export function renderJevGatePrompt(entries, configInput = {}) {
  const config = normalizeJevGateConfig(configInput);
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const selected = entries.slice(-config.retrieveLimit);
  const lines = [config.sectionHeader];
  for (const entry of selected) {
    if (!isPlainObject(entry)) continue;
    const meta = [];
    if (typeof entry.id === 'string' && entry.id.length > 0) meta.push(entry.id);
    if (typeof entry.task === 'string' && entry.task.length > 0) meta.push('task=' + entry.task);
    if (isNumber(entry.score)) meta.push('score=' + entry.score.toFixed(2));
    const text = normalText(entry.lesson === undefined || entry.lesson === null ? '' : entry.lesson);
    if (text.length === 0) continue;
    lines.push('- [' + meta.join('; ') + '] ' + text);
  }
  if (lines.length <= 1) return '';
  return lines.join(NEWLINE);
}

export function createJevGateEngine(userConfig = {}) {
  let config = normalizeJevGateConfig(userConfig);
  const suppliedEvaluator = isPlainObject(userConfig) && typeof userConfig.evaluator === 'function' ? userConfig.evaluator : null;
  let evaluator = suppliedEvaluator ? suppliedEvaluator : defaultJevGateEvaluator;
  const pendingBySession = new Map();
  const libraries = new Map();
  const stats = new Map();
  let lastSessionId = null;

  function resolveSession(sessionId) {
    const supplied = cleanSessionIdentifier(sessionId);
    const sid = supplied ? supplied : (lastSessionId ? lastSessionId : 'default');
    lastSessionId = sid;
    return sid;
  }

  function scopeKey(sessionId) {
    if (config.libraryScope === 'session') return resolveSession(sessionId);
    return GLOBAL_KEY;
  }

  function libraryFor(sessionId) {
    const key = scopeKey(sessionId);
    let entries = libraries.get(key);
    if (!entries) {
      entries = [];
      libraries.set(key, entries);
    }
    return entries;
  }

  function statsFor(sessionId) {
    const key = scopeKey(sessionId);
    let item = stats.get(key);
    if (!item) {
      item = { proposed: 0, admitted: 0, rejected: 0, deferred: 0, repeated: 0 };
      stats.set(key, item);
    }
    return item;
  }

  function cloneEntry(entry) {
    return {
      id: entry.id,
      lesson: entry.lesson,
      task: entry.task,
      caseId: entry.caseId,
      kind: entry.kind,
      support: entry.support.slice(),
      confidence: entry.confidence,
      sensitive: entry.sensitive,
      admittedAt: entry.admittedAt,
      score: entry.score,
      reasons: entry.reasons.slice(),
      candidateId: entry.candidateId
    };
  }

  function cloneConfig() {
    return {
      ...config,
      blockSubstrings: config.blockSubstrings.slice()
    };
  }

  async function screenAndRecord(sessionId, candidateInput) {
    const sid = resolveSession(sessionId);
    const candidate = normalizeJevGateCandidate(candidateInput);
    if (!candidate.id) candidate.id = nextLocalId('jev-cand');
    const stat = statsFor(sid);
    stat.proposed += 1;
    const library = libraryFor(sid);
    const lessonKey = normalText(candidate.lesson).toLowerCase();
    let existing = null;
    if (lessonKey.length > 0) {
      for (const entry of library) {
        if (entry.lessonKey === lessonKey) {
          existing = entry;
          break;
        }
      }
    }
    if (existing) {
      stat.repeated += 1;
      return {
        status: 'admitted',
        admitted: true,
        decision: 'admitted',
        repeated: true,
        candidateId: candidate.id,
        entryId: existing.id,
        score: existing.score,
        reasons: ['already-in-library'],
        sessionId: sid,
        librarySize: library.length
      };
    }
    let decision;
    if (!config.enabled) {
      decision = { admitted: true, score: null, reasons: ['gate-disabled'] };
    } else {
      try {
        const raw = await evaluator(candidate, { config: cloneConfig(), existingLessons: library.map(cloneEntry) });
        const normalized = normalizeEvaluatorDecision(raw);
        if (!normalized) decision = { admitted: false, score: null, reasons: ['invalid-evaluator-result'] };
        else decision = normalized;
      } catch (error) {
        const message = error && typeof error.message === 'string' ? error.message : String(error);
        decision = { admitted: false, score: null, reasons: ['evaluator-error', message] };
      }
    }
    if (decision.admitted && library.length >= config.maxLibrarySize) {
      decision = {
        admitted: false,
        score: decision.score,
        reasons: decision.reasons.concat(['library-full'])
      };
    }
    if (decision.admitted) {
      const entry = {
        id: nextLocalId('jev-entry'),
        lesson: candidate.lesson,
        lessonKey: lessonKey,
        task: candidate.task,
        caseId: candidate.caseId,
        kind: candidate.kind,
        support: candidate.support.slice(),
        confidence: candidate.confidence,
        sensitive: candidate.sensitive,
        admittedAt: Date.now(),
        score: decision.score,
        reasons: decision.reasons.slice(),
        candidateId: candidate.id
      };
      library.push(entry);
      stat.admitted += 1;
      return {
        status: 'admitted',
        admitted: true,
        decision: 'admitted',
        repeated: false,
        candidateId: candidate.id,
        entryId: entry.id,
        score: decision.score,
        reasons: decision.reasons.slice(),
        sessionId: sid,
        librarySize: library.length
      };
    }
    stat.rejected += 1;
    return {
      status: 'rejected',
      admitted: false,
      decision: 'rejected',
      repeated: false,
      candidateId: candidate.id,
      entryId: null,
      score: decision.score,
      reasons: decision.reasons.slice(),
      sessionId: sid,
      librarySize: library.length
    };
  }

  async function submit(sessionId, candidateInput, options = {}) {
    const sid = resolveSession(sessionId);
    const candidate = normalizeJevGateCandidate(candidateInput);
    if (!candidate.id) candidate.id = nextLocalId('jev-cand');
    const hold = isPlainObject(options) && options.waitForTurnEnd === true;
    if (hold) {
      let list = pendingBySession.get(sid);
      if (!list) {
        list = [];
        pendingBySession.set(sid, list);
      }
      list.push(candidate);
      const stat = statsFor(sid);
      stat.deferred += 1;
      return {
        status: 'deferred',
        admitted: null,
        decision: 'deferred',
        repeated: false,
        candidateId: candidate.id,
        entryId: null,
        score: null,
        reasons: ['deferred-to-turn-end'],
        sessionId: sid,
        librarySize: libraryFor(sid).length
      };
    }
    return await screenAndRecord(sid, candidate);
  }

  async function flush(sessionId) {
    const sid = resolveSession(sessionId);
    const list = pendingBySession.get(sid);
    if (!list || list.length === 0) return { sessionId: sid, processed: 0, results: [] };
    pendingBySession.delete(sid);
    const results = [];
    for (const candidate of list) {
      results.push(await screenAndRecord(sid, candidate));
    }
    return { sessionId: sid, processed: results.length, results: results };
  }

  function getLibrary(sessionId) {
    const sid = resolveSession(sessionId);
    return libraryFor(sid).map(cloneEntry);
  }

  function getPrompt(sessionId) {
    const sid = resolveSession(sessionId);
    return renderJevGatePrompt(libraryFor(sid), config);
  }

  function getStats(sessionId) {
    const sid = resolveSession(sessionId);
    return { ...statsFor(sid) };
  }

  function getConfig() {
    return cloneConfig();
  }

  function getLastSessionId() {
    return lastSessionId;
  }

  function setEnabled(value) {
    config.enabled = value !== false;
    return config.enabled;
  }

  function setEvaluator(fn) {
    if (fn === null || fn === undefined) {
      evaluator = defaultJevGateEvaluator;
      return true;
    }
    if (typeof fn !== 'function') throw new TypeError('evaluator must be a function or null');
    evaluator = fn;
    return true;
  }

  function resetEvaluator() {
    evaluator = defaultJevGateEvaluator;
    return true;
  }

  function removeEntry(sessionId, entryId) {
    const sid = resolveSession(sessionId);
    if (typeof entryId !== 'string' || entryId.length === 0) return false;
    const library = libraryFor(sid);
    for (let index = 0; index < library.length; index += 1) {
      if (library[index].id === entryId) {
        library.splice(index, 1);
        return true;
      }
    }
    return false;
  }

  function clearAll() {
    pendingBySession.clear();
    libraries.clear();
    stats.clear();
    lastSessionId = null;
    return { cleared: true, scope: 'all' };
  }

  function clear(sessionId) {
    const supplied = cleanSessionIdentifier(sessionId);
    if (!supplied) return clearAll();
    pendingBySession.delete(supplied);
    if (config.libraryScope === 'session') {
      libraries.delete(supplied);
      stats.delete(supplied);
      if (lastSessionId === supplied) lastSessionId = null;
    }
    return { cleared: true, sessionId: supplied };
  }

  return {
    submit: submit,
    flush: flush,
    getLibrary: getLibrary,
    getPrompt: getPrompt,
    getStats: getStats,
    getConfig: getConfig,
    getLastSessionId: getLastSessionId,
    setEnabled: setEnabled,
    setEvaluator: setEvaluator,
    resetEvaluator: resetEvaluator,
    removeEntry: removeEntry,
    clear: clear,
    clearAll: clearAll
  };
}

function sessionIdFromContext(context) {
  if (!isPlainObject(context)) return null;
  const candidates = [
    context.session && context.session.id,
    context.sessionId,
    context.agent && context.agent.session && context.agent.session.id,
    context.agent && context.agent.id
  ];
  for (const item of candidates) {
    const sid = cleanSessionIdentifier(item);
    if (sid) return sid;
  }
  return null;
}

export function apply(ctx, config = {}) {
  const engine = createJevGateEngine(config);
  const startupConfig = engine.getConfig();

  ctx.tools.register({
    name: JEVGATE_TOOL_NAME,
    description: 'Submit a candidate lesson after a completed case or episode. The admission gate returns whether the candidate enters the reusable L3 experience library; admitted lessons become visible in later assembled system prompts.',
    parameters: {
      type: 'object',
      properties: {
        lesson: { type: 'string', description: 'Candidate lesson text distilled after the completed case.' },
        task: { type: 'string' },
        caseId: { type: 'string' },
        kind: { type: 'string' },
        support: { type: 'array', items: { type: 'string' } },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        sensitive: { type: 'boolean' },
        flaggedError: { type: 'boolean' },
        sessionId: { type: 'string', description: 'Only used for bare calls without an agent session.' },
        waitForTurnEnd: { type: 'boolean', description: 'When true, hold until the turn/end session event; defaults to true for agent calls and false for bare calls.' }
      },
      required: ['lesson']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = isPlainObject(args) ? args : {};
      const agent = exec && exec.agent ? exec.agent : null;
      let sessionId = null;
      if (agent) {
        sessionId = cleanSessionIdentifier(agent.session && agent.session.id)
          || cleanSessionIdentifier(agent.sessionId)
          || cleanSessionIdentifier(agent.id)
          || 'agent-default';
      } else {
        sessionId = cleanSessionIdentifier(input.sessionId) || engine.getLastSessionId() || 'default';
      }
      const candidate = {
        lesson: input.lesson,
        task: input.task,
        caseId: input.caseId,
        kind: input.kind,
        support: input.support,
        confidence: input.confidence,
        sensitive: input.sensitive,
        flaggedError: input.flaggedError
      };
      let holdValue;
      if (typeof input.waitForTurnEnd === 'boolean') holdValue = input.waitForTurnEnd;
      else holdValue = Boolean(agent);
      return await engine.submit(sessionId, candidate, { waitForTurnEnd: holdValue });
    }
  });

  ctx.systemPrompt.section({
    name: JEVGATE_SECTION_NAME,
    order: startupConfig.sectionOrder,
    text: (assembleCtx) => {
      const sid = sessionIdFromContext(assembleCtx) || engine.getLastSessionId() || 'default';
      try {
        return engine.getPrompt(sid);
      } catch (error) {
        return '';
      }
    }
  });

  ctx.provide(JEVGATE_SERVICE_NAME, {
    name: JEVGATE_SERVICE_NAME,
    submit: (sessionId, candidate, options = {}) => engine.submit(sessionId, candidate, options),
    flush: (sessionId) => engine.flush(sessionId),
    getLibrary: (sessionId) => engine.getLibrary(sessionId),
    getPrompt: (sessionId) => engine.getPrompt(sessionId),
    getStats: (sessionId) => engine.getStats(sessionId),
    getConfig: () => engine.getConfig(),
    setEnabled: (value) => engine.setEnabled(value),
    setEvaluator: (fn) => engine.setEvaluator(fn),
    resetEvaluator: () => engine.resetEvaluator(),
    removeEntry: (sessionId, entryId) => engine.removeEntry(sessionId, entryId),
    clear: (sessionId) => engine.clear(sessionId),
    clearAll: () => engine.clearAll(),
    getLastSessionId: () => engine.getLastSessionId()
  });

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event !== 'object') return;
    if (event.type !== 'turn/end') return;
    const sid = cleanSessionIdentifier(session && session.id)
      || cleanSessionIdentifier(event.data && event.data.sessionId)
      || cleanSessionIdentifier(event.sessionId);
    if (!sid) return;
    const flushTask = engine.flush(sid);
    if (flushTask && typeof flushTask.then === 'function') {
      flushTask.catch(() => {});
    }
  }, { global: true });

  ctx.effect(() => () => {
    engine.clearAll();
  });
}
