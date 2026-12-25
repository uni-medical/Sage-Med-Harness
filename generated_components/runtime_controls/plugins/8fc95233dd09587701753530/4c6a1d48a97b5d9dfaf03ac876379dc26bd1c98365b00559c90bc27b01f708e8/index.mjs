// LOCKED: false
const pluginName = 'med-mem-eval-feedback';

export const name = pluginName;
export const inject = ['tools'];

export function createPatientMemory() {
  return { episodic: [], visual: [] };
}

export function makePolicy(config = {}) {
  const threshold = typeof config?.threshold === 'number' && Number.isFinite(config.threshold) ? config.threshold : 0.9;
  const minWords = typeof config?.minWords === 'number' && Number.isFinite(config.minWords) && config.minWords >= 0 ? Math.floor(config.minWords) : 1;
  const keywords = Array.isArray(config?.keywords)
    ? config.keywords.filter((item) => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim().toLowerCase())
    : ['finding'];
  return { threshold, minWords, keywords };
}

export function normalizeVector(vector) {
  if (!Array.isArray(vector) || vector.length === 0) {
    return { ok: false, reason: 'vector_missing', vector: null };
  }
  let sum = 0;
  for (const value of vector) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, reason: 'vector_non_finite', vector: null };
    }
    sum += value * value;
  }
  if (sum <= 0) {
    return { ok: false, reason: 'vector_zero', vector: null };
  }
  const norm = Math.sqrt(sum);
  return { ok: true, vector: vector.map((value) => value / norm) };
}

export function cosSim(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return null;
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index];
    const y = b[index];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na <= 0 || nb <= 0) {
    return null;
  }
  return dot / Math.sqrt(na * nb);
}

export function maxCosSim(vector, stored) {
  if (!Array.isArray(stored)) {
    return null;
  }
  let best = null;
  for (const item of stored) {
    const other = Array.isArray(item) ? item : item?.vector;
    const score = cosSim(vector, other);
    if (score !== null && (best === null || score > best)) {
      best = score;
    }
  }
  return best;
}

export function wordCount(text) {
  if (typeof text !== 'string') {
    return 0;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return trimmed.split(/\s+/u).length;
}

export function containsKeyword(text, keywords) {
  if (typeof text !== 'string' || !Array.isArray(keywords)) {
    return false;
  }
  const lower = text.toLowerCase();
  return keywords.some((item) => typeof item === 'string' && item.trim().length > 0 && lower.includes(item.trim().toLowerCase()));
}

export function evaluateCandidate(candidate, policy) {
  const active = makePolicy(policy ?? {});
  const vectorResult = normalizeVector(candidate?.visualVector ?? candidate?.vector);
  const reasons = [];
  if (!vectorResult.ok) {
    reasons.push('invalid_vector');
  }
  const text = typeof candidate?.response === 'string' ? candidate.response : '';
  const words = wordCount(text);
  if (words < active.minWords) {
    reasons.push('too_short');
  }
  if (!containsKeyword(text, active.keywords)) {
    reasons.push('missing_keyword');
  }
  let bestCos = null;
  if (vectorResult.ok) {
    bestCos = maxCosSim(vectorResult.vector, candidate?.memoryVectors ?? []);
  }
  if (vectorResult.ok && bestCos !== null && bestCos >= active.threshold) {
    reasons.push('not_novel');
  }
  return { accepted: reasons.length === 0, reasons, vector: vectorResult.vector, maxCos: bestCos, words };
}

export function updatePatientMemory(memory, candidate, policy) {
  const current = memory && Array.isArray(memory.episodic) && Array.isArray(memory.visual)
    ? memory
    : createPatientMemory();
  const memoryVectors = [];
  for (const record of current.episodic) {
    if (Array.isArray(record?.vector)) {
      memoryVectors.push(record.vector);
    }
  }
  for (const record of current.visual) {
    if (Array.isArray(record?.vector)) {
      memoryVectors.push(record.vector);
    }
  }
  const decision = evaluateCandidate({ ...(candidate ?? {}), memoryVectors }, policy);
  if (!decision.accepted) {
    return { accepted: false, reasons: decision.reasons, memory: current, decision };
  }
  const id = typeof candidate?.id === 'string' && candidate.id.trim().length > 0
    ? candidate.id
    : `${candidate?.sessionId ?? 'session'}:${candidate?.patientId ?? 'patient'}:${current.episodic.length + 1}`;
  const record = {
    id,
    patientId: candidate?.patientId ?? null,
    sessionId: candidate?.sessionId ?? null,
    timestamp: candidate?.timestamp ?? null,
    query: candidate?.query ?? null,
    response: typeof candidate?.response === 'string' ? candidate.response : '',
    decision: candidate?.decision ?? null,
    imageRef: candidate?.imageRef ?? null,
    imageDescription: candidate?.imageDescription ?? null,
    vector: decision.vector
  };
  const next = {
    episodic: [...current.episodic, record],
    visual: [...current.visual, { ...record }]
  };
  return { accepted: true, reasons: [], memory: next, record, decision };
}

export function retrieveMemory(memory, queryVector, topK = 10) {
  const query = normalizeVector(queryVector);
  if (!query.ok || !memory) {
    return [];
  }
  const records = [];
  const seen = new Set();
  for (const list of [memory.episodic, memory.visual]) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const record of list) {
      if (!record || !Array.isArray(record.vector)) {
        continue;
      }
      const key = record.id === undefined || record.id === null
        ? `${record.vector.join(',')}|${record.response ?? ''}`
        : String(record.id);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      records.push(record);
    }
  }
  const scored = [];
  for (const record of records) {
    const score = cosSim(query.vector, record.vector);
    if (score !== null) {
      scored.push({ record, score });
    }
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    const aid = String(a.record.id ?? '');
    const bid = String(b.record.id ?? '');
    if (aid < bid) {
      return -1;
    }
    if (aid > bid) {
      return 1;
    }
    return 0;
  });
  const limit = typeof topK === 'number' && Number.isFinite(topK) && topK >= 0 ? Math.floor(topK) : 10;
  return scored.slice(0, limit);
}

export function apply(ctx, config = {}) {
  const policy = makePolicy(config);
  const states = new Map();

  const getPatientMemory = (sessionId, patientId) => {
    let byPatient = states.get(sessionId);
    if (!byPatient) {
      byPatient = new Map();
      states.set(sessionId, byPatient);
    }
    let memory = byPatient.get(patientId);
    if (!memory) {
      memory = createPatientMemory();
      byPatient.set(patientId, memory);
    }
    return memory;
  };

  const commit = (sessionId, patientId, candidate) => {
    const current = getPatientMemory(sessionId, patientId);
    const result = updatePatientMemory(current, { ...candidate, sessionId, patientId }, policy);
    if (result.accepted) {
      states.get(sessionId).set(patientId, result.memory);
    }
    return result;
  };

  const getSessionId = (exec, args) => {
    const agentSession = exec?.agent?.session;
    const fromAgent = typeof agentSession?.id === 'string' ? agentSession.id : '';
    const fromArgs = typeof args?.sessionId === 'string' ? args.sessionId.trim() : '';
    if (fromAgent.trim().length > 0) {
      return fromAgent;
    }
    if (fromArgs.length > 0) {
      return fromArgs;
    }
    return 'default';
  };

  const textFromContent = (content) => {
    if (typeof content === 'string') {
      return content;
    }
    if (!Array.isArray(content)) {
      return '';
    }
    return content.map((part) => {
      if (typeof part === 'string') {
        return part;
      }
      if (part && part.type === 'text' && typeof part.text === 'string') {
        return part.text;
      }
      return '';
    }).filter((part) => part.length > 0).join(' ');
  };

  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = typeof session?.id === 'string' ? session.id : '';
      const type = String(event?.type ?? '');
      if (sessionId && (type === 'session/end' || type === 'session/close' || type === 'session/deleted')) {
        states.delete(sessionId);
        return;
      }
      if (!sessionId) {
        return;
      }
      const data = event?.data ?? {};
      const role = data.role ?? data.message?.role;
      if (!(type.includes('assistant') || role === 'assistant')) {
        return;
      }
      const text = textFromContent(data.response ?? data.text ?? data.content ?? data.message?.content);
      if (text.length === 0) {
        return;
      }
      const vector = data.visualVector ?? data.imageVector ?? data.vector;
      if (!Array.isArray(vector)) {
        return;
      }
      const rawPatient = data.patientId ?? data.patient?.id ?? sessionId;
      const patientId = typeof rawPatient === 'string' && rawPatient.trim().length > 0 ? rawPatient : sessionId;
      commit(sessionId, patientId, {
        id: data.id,
        timestamp: data.timestamp ?? event?.time ?? null,
        query: data.query ?? null,
        response: text,
        decision: data.decision ?? null,
        imageRef: data.imageRef ?? null,
        imageDescription: data.imageDescription ?? null,
        visualVector: vector
      });
    } catch (error) {
      void error;
    }
  });

  ctx.tools.register({
    name: 'medMemEvalFeedback',
    description: '选择性记忆写回与检索：校验新颖度、最小词数和关键词后写入 episodic/visual 记忆。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['submit', 'query', 'status'] },
        patientId: { type: 'string' },
        sessionId: { type: 'string' },
        id: { type: 'string' },
        timestamp: { type: 'string' },
        query: { type: 'string' },
        response: { type: 'string' },
        decision: { type: 'string' },
        imageRef: { type: 'string' },
        imageDescription: { type: 'string' },
        visualVector: { type: 'array', items: { type: 'number' } },
        queryVector: { type: 'array', items: { type: 'number' } },
        topK: { type: 'number' }
      },
      required: ['action', 'patientId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args?.action;
      if (action !== 'submit' && action !== 'query' && action !== 'status') {
        throw new Error('invalid action');
      }
      const patientId = typeof args?.patientId === 'string' ? args.patientId.trim() : '';
      if (patientId.length === 0) {
        throw new Error('patientId is required');
      }
      const sessionId = getSessionId(exec, args);
      if (action === 'status') {
        const memory = states.get(sessionId)?.get(patientId);
        return {
          plugin: pluginName,
          action,
          sessionId,
          patientId,
          counts: {
            episodic: memory ? memory.episodic.length : 0,
            visual: memory ? memory.visual.length : 0
          }
        };
      }
      if (action === 'submit') {
        const result = commit(sessionId, patientId, {
          id: args.id,
          timestamp: args.timestamp,
          query: args.query,
          response: args.response,
          decision: args.decision,
          imageRef: args.imageRef,
          imageDescription: args.imageDescription,
          visualVector: args.visualVector
        });
        return {
          plugin: pluginName,
          action,
          sessionId,
          patientId,
          accepted: result.accepted,
          written: result.accepted,
          reasons: result.reasons,
          counts: {
            episodic: result.memory.episodic.length,
            visual: result.memory.visual.length
          },
          maxCos: result.decision.maxCos,
          words: result.decision.words
        };
      }
      if (!Array.isArray(args?.queryVector)) {
        throw new Error('queryVector must be an array of numbers');
      }
      const memory = states.get(sessionId)?.get(patientId) ?? createPatientMemory();
      const found = retrieveMemory(memory, args.queryVector, args.topK);
      const items = found.map((item) => ({
        id: item.record.id,
        score: item.score,
        response: item.record.response,
        query: item.record.query,
        imageRef: item.record.imageRef,
        imageDescription: item.record.imageDescription,
        timestamp: item.record.timestamp
      }));
      const contextText = found.map((item, index) => String(index + 1) + '. ' + String(item.record.response)).join('\n');
      return {
        plugin: pluginName,
        action,
        sessionId,
        patientId,
        accepted: true,
        count: items.length,
        items,
        contextText
      };
    }
  });
}