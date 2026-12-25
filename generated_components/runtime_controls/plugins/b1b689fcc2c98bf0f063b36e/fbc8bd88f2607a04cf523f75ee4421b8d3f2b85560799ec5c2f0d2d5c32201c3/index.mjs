// LOCKED: false
export const name = 'turn-verifier-reflection-gate';
export const inject = ['tools', 'sessionQuery'];

function errorText(err) {
  if (err != null && typeof err.message === 'string') return err.message;
  try {
    return String(err);
  } catch (ignored) {
    return 'unknown-error';
  }
}

export function validateGateConfig(config) {
  const missing = [];
  if (typeof config?.verifier !== 'function') missing.push('verifier');
  if (typeof config?.reflection !== 'function') missing.push('reflection');
  if (!Number.isInteger(config?.maxReflections) || config.maxReflections < 1) missing.push('maxReflections');
  return missing;
}

function failure(reason, extra = {}) {
  return {
    accepted: false,
    acceptedResponse: null,
    explamation: null,
    refectionCount: 0,
    rejectedReason: null,
    missingConfig: [],
    reason,
    ...extra
  };
}

export async function runGatedTurn(input) {
  const candidateResponse = input?.candidateResponse;
  const instruction = input?.instruction;
  const rules = input?.rules;
  const history = input?.history ?? '';
  if (typeof candidateResponse !== 'string' || candidateResponse.length === 0) return failure('invalid-input', { invalidField: 'candidateResponse' });
  if (typeof instruction !== 'string' || instruction.length === 0) return failure('invalid-input', { invalidField: 'instruction' });
  if (typeof rules !== 'string' || rules.length === 0) return failure('invalid-input', { invalidField: 'rules' });
  if (typeof history !== 'string') return failure('invalid-input', { invalidField: 'history' });

  const missing = validateGateConfig(input);
  if (missing.length > 0) return failure('missing-config', { missingConfig: missing });

  const verifier = input.verifier;
  const revise = input.reflection;
  const maxReflections = input.maxReflections;
  let current = candidateResponse;
  let count = 0;
  let lastExplanation = null;
  let lastRejection = null;

  while (true) {
    let check;
    try {
      check = await verifier({ candidateResponse: current, instruction, rules, history, temperature: 0.0, attempt: count });
    } catch (err) {
      return failure('verifier-error', { error: errorText(err), rejectedReason: lastRejection, explamation: null, refectionCount: count });
    }
    if (check == null || typeof check !== 'object' || typeof check.accepted !== 'boolean') {
      return failure('invalid-verifier-output', { rejectedReason: lastRejection, explamation: null, refectionCount: count });
    }
    if (check.accepted === true) {
      return {
        accepted: true,
        acceptedResponse: current,
        explamation: count > 0 ? lastExplanation : null,
        refectionCount: count,
        rejectedReason: null,
        missingConfig: [],
        reason: 'accepted'
      };
    }
    lastRejection = typeof check.reason === 'string' && check.reason.length > 0 ? check.reason : 'rejected';
    if (count >= maxReflections) {
      return failure('reflection-exhausted', { rejectedReason: lastRejection, explamation: lastExplanation, refectionCount: count });
    }
    let newDraft;
    try {
      newDraft = await revise({
        candidateResponse: current,
        instruction,
        rules,
        history,
        verifierReason: lastRejection,
        previousExplanation: lastExplanation,
        attempt: count + 1
      });
    } catch (err) {
      return failure('reflection-error', { error: errorText(err), rejectedReason: lastRejection, explamation: lastExplanation, refectionCount: count });
    }
    if (newDraft == null || typeof newDraft !== 'object' || typeof newDraft.response !== 'string' || newDraft.response.length === 0 || typeof newDraft.explamation !== 'string' || newDraft.explamation.length === 0) {
      return failure('invalid-reflection-output', { rejectedReason: lastRejection, explamation: lastExplanation, refectionCount: count });
    }
    current = newDraft.response;
    lastExplanation = newDraft.explamation;
    count += 1;
  }
}

export function extractCandidateSignal(event) {
  if (event == null || typeof event !== 'object') return null;
  const type = typeof event.type === 'string' ? event.type : '';
  const data = event.data != null && typeof event.data === 'object' ? event.data : {};
  const candidateLike = /candidate/i.test(type) || (type === 'user/message' && data.pending === true);
  if (!candidateLike) return null;
  const candidateResponse = data.candidateResponse ?? data.candidate ?? data.response;
  const instruction = data.instruction ?? data.userInstruction;
  const rules = data.rules ?? data.behavioralRules ?? data.behaviorRules;
  if (typeof candidateResponse !== 'string' || candidateResponse.length === 0) return null;
  if (typeof instruction !== 'string' || instruction.length === 0) return null;
  if (typeof rules !== 'string' || rules.length === 0) return null;
  let history = '';
  if (typeof data.history === 'string') {
    history = data.history;
  } else if (data.history != null) {
    try {
      history = JSON.stringify(data.history);
    } catch (ignored) {
      history = '';
    }
  }
  return { candidateResponse, instruction, rules, history };
}

export function formatConversationHistory(events) {
  if (!Array.isArray(events)) return '';
  const lines = [];
  for (const event of events) {
    if (event == null || typeof event !== 'object') continue;
    const type = typeof event.type === 'string' ? event.type : '';
    if (type !== 'user/message' && type !== 'assistant/message') continue;
    const data = event.data != null && typeof event.data === 'object' ? event.data : {};
    const message = data.message != null && typeof data.message === 'object' ? data.message : data;
    const role = message.role === 'assistant' || type === 'assistant/message' ? 'assistant' : 'user';
    let text = '';
    if (typeof message.content === 'string') {
      text = message.content;
    } else if (Array.isArray(message.content)) {
      text = message.content
        .map((block) => (block != null && typeof block.text === 'string' ? block.text : ''))
        .filter((part) => part.length > 0)
        .join('\n');
    }
    if (text.length === 0) continue;
    lines.push(`${role}: ${text}`);
  }
  return lines.join('\n');
}

function parseArgs(args) {
  if (typeof args === 'string') {
    let objectArg;
    try {
      objectArg = JSON.parse(args);
    } catch (ignored) {
      throw new Error('arguments must be a JSON object string');
    }
    if (objectArg == null || typeof objectArg !== 'object' || Array.isArray(objectArg)) throw new Error('arguments must decode to an object');
    return objectArg;
  }
  if (args == null || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
  return args;
}

function readArg(args, key, required, allowEmpty) {
  if (!Object.keys(args).includes(key)) {
    if (required) throw new Error(`Missing required argument: ${key}`);
    return '';
  }
  const value = args[key];
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  if (!allowEmpty && value.length === 0) throw new Error(`${key} must not be empty`);
  return value;
}

export function apply(ctx, config = {}) {
  const gateConfig = {
    verifier: typeof config?.verifier === 'function' ? config.verifier : null,
    reflection: typeof config?.reflection === 'function' ? config.reflection : null,
    maxReflections: Number.isInteger(config?.maxReflections) && config.maxReflections >= 1 ? config.maxReflections : null
  };

  function getConfig() {
    return { verifier: gateConfig.verifier, reflection: gateConfig.reflection, maxReflections: gateConfig.maxReflections };
  }

  function configure(patch = {}) {
    if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('turnVerifierGate config patch must be an object');
    const keys = Object.keys(patch);
    if (keys.includes('verifier')) {
      if (patch.verifier !== null && typeof patch.verifier !== 'function') throw new Error('verifier must be a function or null');
      gateConfig.verifier = patch.verifier ?? null;
    }
    if (keys.includes('reflection')) {
      if (patch.reflection !== null && typeof patch.reflection !== 'function') throw new Error('reflection must be a function or null');
      gateConfig.reflection = patch.reflection ?? null;
    }
    if (keys.includes('maxReflections')) {
      const value = patch.maxReflections;
      if (value !== null && (!Number.isInteger(value) || value < 1)) throw new Error('maxReflections must be a positive integer or null');
      gateConfig.maxReflections = value ?? null;
    }
    return getConfig();
  }

  async function readSessionHistory(session) {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return '';
    if (!ctx.sessionQuery || typeof ctx.sessionQuery.readSession !== 'function') return '';
    try {
      const snapshot = await ctx.sessionQuery.readSession(sessionId);
      return formatConversationHistory(snapshot?.events);
    } catch (ignored) {
      return '';
    }
  }

  ctx.provide('turnVerifierGate', { configure, getConfig });

  async function gateAndSubmit(input, session) {
    let history = typeof input.history === 'string' ? input.history : '';
    if (history.length === 0 && session != null) {
      history = await readSessionHistory(session);
    }
    const result = await runGatedTurn({
      candidateResponse: input.candidateResponse,
      instruction: input.instruction,
      rules: input.rules,
      history,
      verifier: gateConfig.verifier,
      reflection: gateConfig.reflection,
      maxReflections: gateConfig.maxReflections
    });
    const output = { ...result, submitted: false, submitStatus: 'not-accepted' };
    if (result.accepted === true && result.acceptedResponse !== null) {
      if (session == null || typeof session.append !== 'function') {
        output.submitStatus = 'no-session';
      } else {
        try {
          const messageId = globalThis.crypto.randomUUID();
          await session.append('user/message', { id: messageId, messageId, role: 'user', content: [{ type: 'text', text: result.acceptedResponse }], source: { kind: 'user' } }, { surfaceOp: 'append' });
          output.submitted = true;
          output.submitStatus = 'submitted';
        } catch (err) {
          output.submitStatus = 'append-error';
          output.error = errorText(err);
        }
      }
    }
    return output;
  }

  ctx.on('session/event', async (session, event) => {
    try {
      const signal = extractCandidateSignal(event);
      if (signal == null || session == null || typeof session.append !== 'function') return;
      await gateAndSubmit(signal, session);
    } catch (ignored) {
      return;
    }
  });

  ctx.tools.register({
    name: 'turn-verifier-reflection-gate',
    description: 'Verify a simulated-user candidate reply against instruction and behavioral rules before submission using the host-provided verifier callback (temperature 0.0); when rejected, obtain a revised response with explamation from the reflection callback and re-verify, up to maxReflections. If a host session is attached, only the accepted response is appended as user/message.',
    parameters: {
      type: 'object',
      properties: {
        candidateResponse: { type: 'string', description: 'Candidate simulated-user response for the current turn.' },
        instruction: { type: 'string', description: 'User instruction the reply must adhere to.' },
        rules: { type: 'string', description: 'Behavioral rules the reply must adhere to.' },
        history: { type: 'string', description: 'Existing conversation history (may be empty).' }
      },
      required: ['candidateResponse', 'instruction', 'rules']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const argsObject = parseArgs(args);
      const candidateResponse = readArg(argsObject, 'candidateResponse', true, false);
      const instruction = readArg(argsObject, 'instruction', true, false);
      const rules = readArg(argsObject, 'rules', true, false);
      const history = readArg(argsObject, 'history', false, true);
      return await gateAndSubmit({ candidateResponse, instruction, rules, history }, exec?.agent?.session);
    }
  });
}