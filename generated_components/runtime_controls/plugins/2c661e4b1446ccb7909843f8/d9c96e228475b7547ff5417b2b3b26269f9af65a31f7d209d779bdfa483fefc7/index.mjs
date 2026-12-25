// LOCKED: false
export const name = 'medclarify-memory';
export const inject = ['systemPrompt', 'tools'];

export const DEFAULT_SESSION_ID = '__medclarify_default__';
const NEWLINE = String.fromCharCode(10);

const defaultUncertainPatterns = [
  /^(?:i\s*(?:'m|am)?\s+not\s+sure|not\s+sure|uncertain|not\s+certain|i\s+am\s+not\s+certain|i\s+am\s+uncertain|i\s+don'?t\s+know|i\s+do\s+not\s+know|don'?t\s+know|no\s+idea|i\s+have\s+no\s+idea|can'?t\s+tell|cannot\s+tell|can'?t\s+answer|cannot\s+answer|unable\s+to\s+answer|maybe|perhaps|possibly|might\s+be|it\s+depends|unsure)\s*[.!?]*$/i,
  /^(?:不确定|不清楚|不知道|无法回答|不能确定|不能确认|可能|也许|大概|或许|不好说|说不好|无法确定)\s*[。.!?]*$/,
];

const defaultNoinfoPatterns = [
  /^(?:none|null|nil|na|no\s+answer|no\s+information(?:\s+provided)?|no\s+info(?:rmation)?(?:\s+provided)?|not\s+provided|not\s+available|unavailable|unknown|not\s+known|no\s+data|no\s+details)\s*[.!?]*$/i,
  /^(?:无|没有|无信息|没有信息|未提供|未提供信息|未说明|未知|不详|没有答案|无答案)\s*[。.!?]*$/,
];

export const DEFAULT_CONFIG = {
  active: true,
  maxSentenceLength: 240,
  maxCaseEntries: 50,
  maxInquiries: 100,
  maxQuestions: 200,
  maxSessions: 100,
  duplicateThreshold: 0.92,
  sectionOrder: 850,
  injectEmpty: false,
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return n > 0 && n < 1000000000 ? Math.floor(n) : fallback;
}

export function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/\r\n?/g, NEWLINE)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, NEWLINE + NEWLINE)
    .trim();
}

export function cleanSingleLine(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\x22\x27\u201c\u201d\u2018\u2019]+|[\x22\x27\u201c\u201d\u2018\u2019]+$/g, '')
    .trim();
}

export function cleanQuestion(value) {
  let text = cleanSingleLine(value);
  text = text.replace(/^(?:question|inquiry|q)\s*[:：]\s*/i, '');
  return text.trim();
}

export function cleanAnswer(value) {
  let text = cleanSingleLine(value);
  text = text.replace(/^(?:answer|response|a)\s*[:：]\s*/i, '');
  return text.trim();
}

export function normalizeQuestion(value) {
  return cleanQuestion(value)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getQuestionTokens(question) {
  const normalized = normalizeQuestion(question);
  if (!normalized) return [];
  const tokens = new Set();
  for (const part of normalized.split(' ')) {
    if (!part) continue;
    if (/[\u4e00-\u9fff]/.test(part)) {
      const chars = [...part];
      if (chars.length === 1) {
        tokens.add(chars[0]);
      } else {
        for (let index = 0; index < chars.length - 1; index += 1) {
          tokens.add(chars[index] + chars[index + 1]);
        }
      }
    } else {
      tokens.add(part);
    }
  }
  return [...tokens];
}

export function questionSimilarity(first, second) {
  const firstTokens = getQuestionTokens(first);
  const secondTokens = getQuestionTokens(second);
  if (!firstTokens.length || !secondTokens.length) return 0;
  const secondSet = new Set(secondTokens);
  let intersection = 0;
  for (const token of firstTokens) {
    if (secondSet.has(token)) intersection += 1;
  }
  const union = firstTokens.length + secondTokens.length - intersection;
  return union > 0 ? intersection / union : 0;
}

export function findDuplicateInList(question, questionList, config = {}) {
  const normalized = normalizeQuestion(question);
  if (!normalized) return { duplicate: false, matched: null, similarity: 0 };
  const rawThreshold = Number(config?.duplicateThreshold);
  const threshold = rawThreshold >= 0 && rawThreshold <= 1 ? rawThreshold : DEFAULT_CONFIG.duplicateThreshold;
  const pool = Array.isArray(questionList) ? questionList : [];
  for (const candidate of pool) {
    if (typeof candidate !== 'string') continue;
    if (normalizeQuestion(candidate) === normalized) {
      return { duplicate: true, matched: candidate, similarity: 1 };
    }
  }
  if (threshold <= 0) return { duplicate: false, matched: null, similarity: 0 };
  const tokens = getQuestionTokens(question);
  if (tokens.length < 4) return { duplicate: false, matched: null, similarity: 0 };
  for (const candidate of pool) {
    if (typeof candidate !== 'string') continue;
    const candidateTokens = getQuestionTokens(candidate);
    if (candidateTokens.length < 4) continue;
    const similarity = questionSimilarity(question, candidate);
    if (similarity >= threshold) {
      return { duplicate: true, matched: candidate, similarity };
    }
  }
  return { duplicate: false, matched: null, similarity: 0 };
}

export function findDuplicateQuestion(question, state, config = {}) {
  const pool = [];
  if (Array.isArray(state?.questions)) {
    for (const known of state.questions) pool.push(known);
  }
  if (Array.isArray(state?.inquiries)) {
    for (const entry of state.inquiries) {
      if (entry && typeof entry.question === 'string') pool.push(entry.question);
    }
  }
  return findDuplicateInList(question, pool, config);
}

function toRegExp(pattern, flags = 'i') {
  if (pattern instanceof RegExp) return pattern;
  if (typeof pattern === 'string' && pattern.length > 0) {
    try {
      return new RegExp(pattern, flags);
    } catch {
      return null;
    }
  }
  return null;
}

function matchesAny(text, patterns, flags = 'i') {
  if (!Array.isArray(patterns)) return false;
  for (const pattern of patterns) {
    const expression = toRegExp(pattern, flags);
    if (!expression) continue;
    if (typeof expression.lastIndex === 'number') expression.lastIndex = 0;
    if (expression.test(text)) return true;
  }
  return false;
}

export function classifAnswer(answer, config = {}, question = '') {
  const raw = answer === null || answer === undefined ? '' : String(answer);
  const cleaned = cleanAnswer(raw);
  if (!cleaned) return { informative: false, reason: 'empty' };
  if (/^(?:none|null|nil|na)[.]?$/i.test(cleaned)) {
    return { informative: false, reason: 'none-marker' };
  }
  if (typeof config?.answerFilter === 'function') {
    try {
      const custom = config.answerFilter(cleaned, { question: cleanQuestion(question), config });
      if (custom === false) return { informative: false, reason: 'custom-filter' };
      if (custom === true) return { informative: true, reason: 'informative' };
      if (custom && typeof custom === 'object') {
        if (custom.informative === false) {
          return { informative: false, reason: typeof custom.reason === 'string' ? custom.reason : 'custom-filter' };
        }
        if (custom.informative === true) return { informative: true, reason: 'informative' };
      }
    } catch {
      return { informative: false, reason: 'filter-error' };
    }
  }
  if (matchesAny(cleaned, config?.unrelatedPatterns)) return { informative: false, reason: 'unrelated' };
  if (matchesAny(cleaned, config?.misleadingPatterns)) return { informative: false, reason: 'misleading' };
  const uncPatterns = Array.isArray(config?.uncertainPatterns) ? config.uncertainPatterns : defaultUncertainPatterns;
  const extraUnc = Array.isArray(config?.extraUncertainPatterns) ? config.extraUncertainPatterns : [];
  if (matchesAny(cleaned, [...uncPatterns, ...extraUnc])) return { informative: false, reason: 'uncertain' };
  const noPatterns = Array.isArray(config?.noInfoPatterns) ? config.noInfoPatterns : defaultNoinfoPatterns;
  const extraNo = Array.isArray(config?.extraNoInfoPatterns) ? config.extraNoInfoPatterns : [];
  if (matchesAny(cleaned, [...noPatterns, ...extraNo])) return { informative: false, reason: 'non-informative' };
  return { informative: true, reason: 'informative' };
}

function clampSentence(text, config) {
  const cleaned = cleanSingleLine(text);
  const maxLength = positiveInt(config?.maxSentenceLength, DEFAULT_CONFIG.maxSentenceLength);
  if (cleaned.length <= maxLength) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLength - 1)).trim() + '…';
}

export function toSingleSentence(question, answer, config = {}) {
  const cleanedQuestion = cleanQuestion(question);
  const cleanedAnswer = cleanAnswer(answer);
  if (!cleanedQuestion && !cleanedAnswer) return '';
  if (typeof config?.sentenceBuilder === 'function') {
    try {
      const custom = config.sentenceBuilder(cleanedQuestion, cleanedAnswer, config);
      if (typeof custom === 'string' && custom.trim()) {
        return clampSentence(custom, config);
      }
    } catch {
      // fallback
    }
  }
  let sentence = '';
  if (typeof config?.sentenceTemplate === 'string' && config.sentenceTemplate.includes('{answer}')) {
    sentence = config.sentenceTemplate.split('{question}').join(cleanedQuestion).split('{answer}').join(cleanedAnswer);
  } else if (cleanedQuestion) {
    const questionBody = cleanedQuestion.replace(/[?.!。！？;；:：]+$/u, '').trim();
    const answerBody = cleanedAnswer.replace(/[.!?。！？;；]+/g, ' ').replace(/\s+/g, ' ').trim();
    sentence = `For the inquiry ${questionBody}, the patient answered ${answerBody}.`;
  } else {
    sentence = `The patient answered ${cleanedAnswer}.`;
  }
  return clampSentence(sentence, config);
}

export function appendCaseEntry(caseText, sentence) {
  const base = cleanText(caseText);
  const cleaned = cleanSingleLine(sentence);
  if (!cleaned) return base;
  if (!base) return cleaned;
  return base + NEWLINE + cleaned;
}

export function createInitialState(sessionId = DEFAULT_SESSION_ID, options = {}) {
  const initialCase = cleanText(options?.initialCase ?? options?.caseText ?? '');
  return {
    sessionId: typeof sessionId === 'string' && sessionId ? sessionId : DEFAULT_SESSION_ID,
    baseCase: initialCase,
    caseEntries: [],
    caseText: initialCase,
    inquiries: [],
    questions: [],
    turns: 0,
    revision: 0,
  };
}

function cloneState(state) {
  const safe = state && typeof state === 'object' ? state : {};
  const turnsValue = Number(safe.turns);
  const revisionValue = Number(safe.revision);
  return {
    sessionId: typeof safe.sessionId === 'string' && safe.sessionId ? safe.sessionId : DEFAULT_SESSION_ID,
    baseCase: typeof safe.baseCase === 'string' ? safe.baseCase : '',
    caseEntries: Array.isArray(safe.caseEntries) ? safe.caseEntries.map(entry => ({ ...(isPlainObject(entry) ? entry : {}) })) : [],
    caseText: typeof safe.caseText === 'string' ? safe.caseText : '',
    inquiries: Array.isArray(safe.inquiries) ? safe.inquiries.map(entry => ({ ...(isPlainObject(entry) ? entry : {}) })) : [],
    questions: Array.isArray(safe.questions) ? safe.questions.filter(question => typeof question === 'string') : [],
    turns: turnsValue >= 0 && turnsValue < 1000000000 ? Math.floor(turnsValue) : 0,
    revision: revisionValue >= 0 && revisionValue < 1000000000 ? Math.floor(revisionValue) : 0,
  };
}

export function extractQuestionAnswerPairs(input) {
  const pairs = [];
  if (!isPlainObject(input)) return pairs;
  if (Array.isArray(input.qaPairs)) {
    for (const pair of input.qaPairs) {
      if (isPlainObject(pair) && typeof pair.question === 'string') {
        pairs.push({ question: pair.question, answer: pair.answer ?? '' });
      }
    }
  }
  if (typeof input.question === 'string') {
    pairs.push({ question: input.question, answer: input.answer ?? '' });
  }
  return pairs;
}

export function validateUpdateInput(input) {
  if (!isPlainObject(input)) return { valid: false, reason: 'invalid-input' };
  if (input.question !== undefined) {
    if (typeof input.question !== 'string') return { valid: false, reason: 'invalid-question-type' };
    if (input.answer !== undefined && input.answer !== null && typeof input.answer !== 'string') {
      return { valid: false, reason: 'invalid-answer-type' };
    }
  }
  if (input.qaPairs !== undefined) {
    if (!Array.isArray(input.qaPairs)) return { valid: false, reason: 'invalid-qaPairs-type' };
    for (const pair of input.qaPairs) {
      if (!isPlainObject(pair) || typeof pair.question !== 'string') {
        return { valid: false, reason: 'invalid-qaPairs-item' };
      }
      if (pair.answer !== undefined && pair.answer !== null && typeof pair.answer !== 'string') {
        return { valid: false, reason: 'invalid-qaPairs-answer' };
      }
    }
  }
  if (input.candidateQuestions !== undefined) {
    if (!Array.isArray(input.candidateQuestions) || input.candidateQuestions.some(question => typeof question !== 'string')) {
      return { valid: false, reason: 'invalid-candidateQuestions' };
    }
  }
  if (input.initialCase !== undefined && typeof input.initialCase !== 'string') {
    return { valid: false, reason: 'invalid-case-text' };
  }
  if (input.sessionId !== undefined && typeof input.sessionId !== 'string') {
    return { valid: false, reason: 'invalid-sessionId' };
  }
  const usablePairs = extractQuestionAnswerPairs(input).filter(pair => cleanQuestion(pair.question));
  const usableCandidates = Array.isArray(input.candidateQuestions)
    ? input.candidateQuestions.filter(question => cleanQuestion(question))
    : [];
  if (!usablePairs.length && !usableCandidates.length) {
    return { valid: false, reason: 'missing-question-or-qaPairs' };
  }
  return { valid: true, reason: '' };
}

function hasMemory(state, config = {}) {
  if (!state) return false;
  if (cleanText(state.caseText)) return true;
  if (typeof state.baseCase === 'string' && cleanText(state.baseCase)) return true;
  if (Array.isArray(state.inquiries) && state.inquiries.length > 0) return true;
  if (Array.isArray(state.questions) && state.questions.length > 0) return true;
  return config?.injectEmpty === true;
}

function rebuildCaseText(state) {
  let text = typeof state.baseCase === 'string' ? state.baseCase : '';
  for (const entry of state.caseEntries ?? []) {
    if (entry && typeof entry.sentence === 'string') {
      text = appendCaseEntry(text, entry.sentence);
    }
  }
  return text;
}

export function buildInjection(state, config = {}) {
  if (config?.active === false) return '';
  if (!state) return '';
  if (!hasMemory(state, config)) return '';
  const lines = [];
  const caseText = cleanText(state.caseText);
  lines.push('<Patient Case>');
  lines.push(caseText || '(no additional case information recorded)');
  lines.push('</Patient Case>');
  lines.push('<Inquiries History>');
  const inquiries = Array.isArray(state.inquiries) ? state.inquiries : [];
  if (!inquiries.length) {
    lines.push('(none)');
  } else {
    for (const entry of inquiries) {
      if (!entry || typeof entry.question !== 'string') continue;
      if (entry.status === 'added') {
        const answerText = typeof entry.answer === 'string' && entry.answer ? entry.answer : (typeof entry.sentence === 'string' ? entry.sentence : '');
        lines.push(`- Q: ${entry.question} | A: ${answerText}`);
      } else {
        lines.push(`- Q: ${entry.question} | [excluded from case: ${entry.reason ?? 'no information'}]`);
      }
    }
  }
  lines.push('</Inquiries History>');
  lines.push('<Questions>');
  const questions = Array.isArray(state.questions) ? state.questions : [];
  if (!questions.length) {
    lines.push('(none)');
  } else {
    for (const question of questions) {
      if (typeof question === 'string' && question.trim()) lines.push(`- ${question}`);
    }
  }
  lines.push('</Questions>');
  lines.push('Instructions: Use the updated <Patient Case> and <Inquiries History> as additional information for the current diagnostic step when relevant.');
  lines.push('Do not repeat the questions you have asked before in <Inquiries History> and <Questions>.');
  lines.push('Answers excluded from the patient case provide no usable information; do not treat them as clinical facts.');
  return lines.join(NEWLINE);
}

export function applyUpdate(currentState, input, config = {}) {
  const initialSessionId = isPlainObject(input) && typeof input.sessionId === 'string' && input.sessionId
    ? input.sessionId
    : DEFAULT_SESSION_ID;
  const initial = cloneState(currentState ?? createInitialState(initialSessionId));
  if (config?.active === false) {
    return {
      state: initial,
      outcome: {
        active: false,
        sessionId: initial.sessionId,
        addedCount: 0,
        excludedCount: 0,
        duplicateCount: 0,
        candidateCount: 0,
        details: [],
        errors: ['plugin-inactive'],
        caseText: initial.caseText,
        inquiriesHistory: initial.inquiries.map(entry => ({ ...entry })),
        questions: [...initial.questions],
        injectionFragment: buildInjection(initial, config),
      },
    };
  }
  const validation = validateUpdateInput(input);
  if (!validation.valid) {
    return {
      state: initial,
      outcome: {
        active: true,
        sessionId: initial.sessionId,
        addedCount: 0,
        excludedCount: 0,
        duplicateCount: 0,
        candidateCount: 0,
        details: [],
        errors: [validation.reason],
        caseText: initial.caseText,
        inquiriesHistory: initial.inquiries.map(entry => ({ ...entry })),
        questions: [...initial.questions],
        injectionFragment: buildInjection(initial, config),
      },
    };
  }
  const next = initial;
  if (!next.baseCase && next.caseEntries.length === 0 && next.inquiries.length === 0 &&
      typeof input.initialCase === 'string' && cleanText(input.initialCase)) {
    next.baseCase = cleanText(input.initialCase);
  }
  const maxCaseEntries = positiveInt(config?.maxCaseEntries, DEFAULT_CONFIG.maxCaseEntries);
  const maxInquiries = positiveInt(config?.maxInquiries, DEFAULT_CONFIG.maxInquiries);
  const maxQuestions = positiveInt(config?.maxQuestions, DEFAULT_CONFIG.maxQuestions);
  const details = [];
  let addedCount = 0;
  let excludedCount = 0;
  let duplicateCount = 0;
  let candidateCount = 0;

  if (Array.isArray(input.candidateQuestions)) {
    for (const rawCandidate of input.candidateQuestions) {
      const cleanCandidate = cleanQuestion(rawCandidate);
      if (!cleanCandidate) {
        details.push({ kind: 'candidate', status: 'invalid', reason: 'empty-question' });
        continue;
      }
      const known = findDuplicateQuestion(cleanCandidate, next, config);
      if (known.duplicate) {
        duplicateCount += 1;
        details.push({ kind: 'candidate', status: 'duplicate', question: cleanCandidate, matched: known.matched, similarity: known.similarity });
        continue;
      }
      next.questions.push(cleanCandidate);
      candidateCount += 1;
      details.push({ kind: 'candidate', status: 'added', question: cleanCandidate });
    }
  }

  for (const pair of extractQuestionAnswerPairs(input)) {
    const cleanQ = cleanQuestion(pair.question);
    if (!cleanQ) {
      details.push({ kind: 'pair', status: 'invalid', reason: 'empty-question' });
      continue;
    }
    const askedPool = next.inquiries.map(entry => entry.question).filter(question => typeof question === 'string');
    const alreadyAsked = findDuplicateInList(cleanQ, askedPool, config);
    if (alreadyAsked.duplicate) {
      duplicateCount += 1;
      details.push({ kind: 'pair', status: 'duplicate', question: cleanQ, matched: alreadyAsked.matched, similarity: alreadyAsked.similarity, reason: 'duplicate-question' });
      continue;
    }
    const known = findDuplicateQuestion(cleanQ, next, config);
    if (!known.duplicate) next.questions.push(cleanQ);
    next.turns += 1;
    const classification = classifAnswer(pair.answer, config, cleanQ);
    if (!classification.informative) {
      excludedCount += 1;
      next.inquiries.push({
        turn: next.turns,
        question: cleanQ,
        answer: null,
        status: 'excluded',
        reason: classification.reason,
        sentence: null,
      });
      details.push({ kind: 'pair', status: 'excluded', question: cleanQ, reason: classification.reason });
      continue;
    }
    const cleanA = cleanAnswer(pair.answer);
    const sentence = toSingleSentence(cleanQ, cleanA, config);
    if (!sentence) {
      excludedCount += 1;
      next.inquiries.push({
        turn: next.turns,
        question: cleanQ,
        answer: null,
        status: 'excluded',
        reason: 'empty-sentence',
        sentence: null,
      });
      details.push({ kind: 'pair', status: 'excluded', question: cleanQ, reason: 'empty-sentence' });
      continue;
    }
    addedCount += 1;
    next.caseEntries.push({ turn: next.turns, sentence });
    next.inquiries.push({
      turn: next.turns,
      question: cleanQ,
      answer: cleanA,
      status: 'added',
      reason: 'informative',
      sentence,
    });
    details.push({ kind: 'pair', status: 'added', question: cleanQ, sentence });
  }

  next.questions = next.questions.slice(-maxQuestions);
  next.inquiries = next.inquiries.slice(-maxInquiries);
  next.caseEntries = next.caseEntries.slice(-maxCaseEntries);
  next.caseText = rebuildCaseText(next);
  next.revision += 1;

  return {
    state: next,
    outcome: {
      active: true,
      sessionId: next.sessionId,
      addedCount,
      excludedCount,
      duplicateCount,
      candidateCount,
      details,
      errors: [],
      caseText: next.caseText,
      inquiriesHistory: next.inquiries.map(entry => ({ ...entry })),
      questions: [...next.questions],
      injectionFragment: buildInjection(next, config),
    },
  };
}

export function checkDuplicateQuestion(question, state, config = {}) {
  if (config?.active === false) {
    return { allowed: true, duplicate: false, matched: null, similarity: 0, reason: 'plugin-inactive', active: false };
  }
  const cleaned = cleanQuestion(question);
  if (!cleaned) {
    return { allowed: false, duplicate: false, matched: null, similarity: 0, reason: 'empty-question', active: true };
  }
  const found = findDuplicateQuestion(cleaned, state ?? createInitialState(), config);
  if (found.duplicate) {
    return { allowed: false, duplicate: true, matched: found.matched, similarity: found.similarity, reason: 'duplicate-question', active: true };
  }
  return { allowed: true, duplicate: false, matched: null, similarity: 0, reason: 'new-question', active: true };
}

export function getMemorySnapshot(state, config = {}) {
  const safe = state ?? createInitialState();
  return {
    active: config?.active !== false,
    sessionId: safe.sessionId ?? DEFAULT_SESSION_ID,
    caseText: safe.caseText ?? '',
    inquiriesHistory: (safe.inquiries ?? []).map(entry => ({ ...entry })),
    questions: [...(safe.questions ?? [])],
    injectionFragment: buildInjection(safe, config),
    revision: safe.revision ?? 0,
    turns: safe.turns ?? 0,
  };
}

export function extractSessionId(assembleCtx) {
  if (typeof assembleCtx === 'string') return assembleCtx.trim() || null;
  if (!assembleCtx || typeof assembleCtx !== 'object') return null;
  const candidates = [
    assembleCtx.sessionId,
    assembleCtx.session,
    assembleCtx.session?.id,
    assembleCtx.session?.sessionId,
    assembleCtx.agent?.session?.id,
    assembleCtx.agent?.sessionId,
    assembleCtx.agent?.id,
    assembleCtx.request?.sessionId,
    assembleCtx.request?.session?.id,
    assembleCtx.request?.agent?.session?.id,
    assembleCtx.input?.sessionId,
    assembleCtx.options?.sessionId,
    assembleCtx.context?.sessionId,
    assembleCtx.context?.session?.id,
    assembleCtx.ctx?.session?.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

function assertUpdateArgsSchema(args) {
  if (!isPlainObject(args)) throw new Error('medclarify_memory_update arguments must be an object');
  if (args.question !== undefined && typeof args.question !== 'string') throw new Error('question must be a string');
  if (args.answer !== undefined && args.answer !== null && typeof args.answer !== 'string') throw new Error('answer must be a string');
  if (args.sessionId !== undefined && typeof args.sessionId !== 'string') throw new Error('sessionId must be a string');
  if (args.initialCase !== undefined && typeof args.initialCase !== 'string') throw new Error('initialCase must be a string');
  if (args.qaPairs !== undefined) {
    if (!Array.isArray(args.qaPairs)) throw new Error('qaPairs must be an array');
    for (const pair of args.qaPairs) {
      if (!isPlainObject(pair) || typeof pair.question !== 'string') throw new Error('each qaPairs item needs a string question');
      if (pair.answer !== undefined && pair.answer !== null && typeof pair.answer !== 'string') throw new Error('qaPairs answer must be a string');
    }
  }
  if (args.candidateQuestions !== undefined) {
    if (!Array.isArray(args.candidateQuestions) || args.candidateQuestions.some(question => typeof question !== 'string')) {
      throw new Error('candidateQuestions must be an array of strings');
    }
  }
}

function assertSimpleSessionArgs(args, toolName) {
  if (!isPlainObject(args)) throw new Error(`${toolName} arguments must be an object`);
  if (args.sessionId !== undefined && typeof args.sessionId !== 'string') throw new Error('sessionId must be a string');
}

export function apply(ctx, config = {}) {
  const cfg = isPlainObject(config) ? config : {};
  const states = new Map();
  const maxSessions = positiveInt(cfg.maxSessions, DEFAULT_CONFIG.maxSessions);

  function resolveToolSessionId(exec, args) {
    const hasAgent = exec !== null && exec !== undefined && exec.agent !== null && exec.agent !== undefined;
    if (hasAgent) {
      const agentCandidates = [exec.agent.session?.id, exec.agent.sessionId, exec.agent.id];
      for (const candidate of agentCandidates) {
        if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
      }
      return DEFAULT_SESSION_ID;
    }
    if (typeof args?.sessionId === 'string' && args.sessionId.trim()) return args.sessionId.trim();
    return DEFAULT_SESSION_ID;
  }

  function resolveServiceSessionId(input, options) {
    const hasAgent = options !== null && options !== undefined &&
      typeof options === 'object' && options.agent !== null && options.agent !== undefined;
    if (hasAgent) {
      const agentCandidates = [options.agent.session?.id, options.agent.sessionId, options.agent.id];
      for (const candidate of agentCandidates) {
        if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
      }
      return DEFAULT_SESSION_ID;
    }
    if (typeof options === 'string' && options.trim()) return options.trim();
    const optionCandidates = [options?.sessionId, options?.session?.id, input?.sessionId];
    for (const candidate of optionCandidates) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    return DEFAULT_SESSION_ID;
  }

  function getState(sessionId) {
    return states.get(sessionId) ?? null;
  }

  function storeState(sessionId, nextState) {
    nextState.sessionId = sessionId;
    states.delete(sessionId);
    states.set(sessionId, nextState);
    while (states.size > maxSessions) {
      const firstKey = states.keys().next().value;
      if (firstKey === undefined) break;
      states.delete(firstKey);
    }
    return nextState;
  }

  function performUpdate(sessionId, input) {
    const existing = getState(sessionId) ?? createInitialState(sessionId, {
      initialCase: isPlainObject(input) && typeof input.initialCase === 'string' ? input.initialCase : '',
    });
    if (cfg.active === false) {
      const snapshot = getMemorySnapshot(existing, cfg);
      return {
        status: 'inactive',
        ...snapshot,
        addedCount: 0,
        excludedCount: 0,
        duplicateCount: 0,
        candidateCount: 0,
        details: [],
        errors: [],
      };
    }
    const result = applyUpdate(existing, input, cfg);
    const changed = result.outcome.errors.length === 0 && (
      result.outcome.addedCount + result.outcome.excludedCount + result.outcome.duplicateCount + result.outcome.candidateCount > 0
    );
    const saved = changed || states.has(sessionId) ? storeState(sessionId, result.state) : result.state;
    const snapshot = getMemorySnapshot(saved, cfg);
    return {
      status: result.outcome.errors.length > 0 ? 'error' : 'updated',
      ...snapshot,
      addedCount: result.outcome.addedCount,
      excludedCount: result.outcome.excludedCount,
      duplicateCount: result.outcome.duplicateCount,
      candidateCount: result.outcome.candidateCount,
      details: result.outcome.details,
      errors: result.outcome.errors,
    };
  }

  const service = {
    update(input = {}, options = {}) {
      const sessionId = resolveServiceSessionId(input, options);
      return performUpdate(sessionId, input);
    },
    checkQuestion(question, options = {}) {
      const sessionId = resolveServiceSessionId({}, options);
      const state = getState(sessionId) ?? createInitialState(sessionId);
      const result = checkDuplicateQuestion(question, state, cfg);
      return { ...result, sessionId };
    },
    inspect(options = {}) {
      const sessionId = resolveServiceSessionId({}, options);
      const state = getState(sessionId) ?? createInitialState(sessionId);
      return { ...getMemorySnapshot(state, cfg), inMemory: states.has(sessionId) };
    },
    getInjection(options = {}) {
      const sessionId = resolveServiceSessionId({}, options);
      const state = getState(sessionId) ?? createInitialState(sessionId);
      return buildInjection(state, cfg);
    },
    clearSession(options = {}) {
      const sessionId = resolveServiceSessionId({}, options);
      const deleted = states.delete(sessionId);
      return { deleted, sessionId };
    },
    listSessions() {
      return [...states.keys()];
    },
  };
  ctx.provide('medclarifyMemory', service);

  ctx.tools.register({
    name: 'medclarify_memory_update',
    description: 'Update cross-turn working memory from question-answer pairs: filter non-informative or uncertain answers, compress accepted pairs into single concise sentences appended to the patient case, record inquiries and questions, deduplicate asked questions, and return the prompt injection fragment.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional DSH session id for bare tool calls without an agent.' },
        question: { type: 'string', description: 'The asked follow-up question.' },
        answer: { type: 'string', description: 'The patient or tool answer for the question.' },
        qaPairs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string' },
              answer: { type: 'string' },
            },
            required: ['question'],
          },
        },
        candidateQuestions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional generated or candidate questions to include in the Questions dedup set.',
        },
        initialCase: { type: 'string', description: 'Optional current case text used when creating a new session memory state.' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      assertUpdateArgsSchema(args);
      const sessionId = resolveToolSessionId(exec, args);
      const validation = validateUpdateInput(args);
      if (!validation.valid) {
        const state = getState(sessionId) ?? createInitialState(sessionId, {
          initialCase: typeof args?.initialCase === 'string' ? args.initialCase : '',
        });
        return {
          status: 'error',
          reason: validation.reason,
          ...getMemorySnapshot(state, cfg),
          addedCount: 0,
          excludedCount: 0,
          duplicateCount: 0,
          candidateCount: 0,
          details: [],
          errors: [validation.reason],
        };
      }
      return performUpdate(sessionId, args);
    },
  });

  ctx.tools.register({
    name: 'medclarify_memory_check_question',
    description: 'Check whether a proposed question repeats any question in the current session working memory (Inquiries History and Questions); returns allowed false for duplicates.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional DSH session id for bare tool calls without an agent.' },
        question: { type: 'string', description: 'Proposed follow-up question to check.' },
      },
      required: ['question'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      assertSimpleSessionArgs(args, 'medclarify_memory_check_question');
      if (typeof args.question !== 'string') throw new Error('question must be a string');
      const sessionId = resolveToolSessionId(exec, args);
      const state = getState(sessionId) ?? createInitialState(sessionId);
      const result = checkDuplicateQuestion(args.question, state, cfg);
      return { ...result, sessionId };
    },
  });

  ctx.tools.register({
    name: 'medclarify_memory_inspect',
    description: 'Return the current cross-turn working memory snapshot for a session: patient case text, inquiries history, question set, and injection fragment.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional DSH session id for bare tool calls without an agent.' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      assertSimpleSessionArgs(args, 'medclarify_memory_inspect');
      const sessionId = resolveToolSessionId(exec, args);
      const state = getState(sessionId) ?? createInitialState(sessionId);
      return { ...getMemorySnapshot(state, cfg), sessionId, inMemory: states.has(sessionId) };
    },
  });

  ctx.tools.register({
    name: 'medclarify_memory_clear',
    description: 'Clear the working memory state for a session (bare calls share the default state bucket when no session id or agent is supplied).',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional DSH session id for bare tool calls without an agent.' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      assertSimpleSessionArgs(args, 'medclarify_memory_clear');
      const sessionId = resolveToolSessionId(exec, args);
      const deleted = states.delete(sessionId);
      return { deleted, sessionId };
    },
  });

  ctx.systemPrompt.section({
    name: 'medclarify-memory-prompt',
    order: positiveInt(cfg.sectionOrder, DEFAULT_CONFIG.sectionOrder),
    text: (assembleCtx) => {
      if (cfg.active === false) return '';
      const sessionId = extractSessionId(assembleCtx);
      let state = null;
      if (sessionId) {
        state = states.get(sessionId) ?? null;
      } else {
        const defaultState = states.get(DEFAULT_SESSION_ID);
        if (defaultState && hasMemory(defaultState, cfg)) {
          state = defaultState;
        } else if (states.size === 1) {
          state = states.values().next().value ?? null;
        }
      }
      if (!state) return '';
      return buildInjection(state, cfg);
    },
  });

  ctx.effect(() => () => {
    states.clear();
  });
}
