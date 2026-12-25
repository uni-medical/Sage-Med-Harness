// LOCKED: false
export const name = 'evaluation-feedback';
export const inject = ['tools'];
export const checkToolName = 'evaluationFeedback_check';

const RULE = {
  partial: 'Narrow the filter or time window (or raise max_rows) and re-query before drawing any conclusion from a partial list.',
  errorEmpty: 'A tool returned an error or nothing useful. Adjust and try another approach before committing to an answer.',
  video: 'Treat the video tool answer as evidence to weigh, not ground truth. When the answer matters, re-query with a different prompt or an adjacent minute and cross-check it against your other tools before committing.',
  none: 'Before concluding "none", re-check the dates against the patient context, remove filters, widen the window, and try a shorter substring.'
};

const TRUNCATED_RE = /truncated$/i;
const METADATA_KEYS = new Set([
  'n_events_returned',
  'n_events_total',
  'n_rows_returned',
  'n_rows_total',
  'iserror',
  'error',
  'status',
  'toolcallid',
  'callid',
  'toolname',
  'sessionid',
  'mode'
]);
const EMPTY_TEXT_RE = /(?:^|[^a-z])(?:no|nothing)\s+(?:events?|rows?|results?|data|items?|matching)|nothing\s+(?:found|returned)|no\s+useful\s+(?:result|data)/i;
const NONE_ANSWER_RE = /(?:^|[^a-z])(?:none|no\s+(?:events?|rows?|results?|data|items?|matching)|nothing\s+(?:found|returned)|not\s+found)(?![a-z])|没有|无匹配|未找到|无结果/i;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function trimmedCheck(trimmed) {
  return trimmed !== '' && (trimmed.charAt(0) === '{' || trimmed.charAt(0) === '[');
}

function parseJsonMaybe(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmedCheck(trimmed)) return value;
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    return value;
  }
}

function toNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const numberValue = Number(value);
    if (Number.isFinite(numberValue)) return numberValue;
  }
  return null;
}

function isTruthy(value) {
  if (value === true) return true;
  if (value === false || value === null || value === undefined || value === 0 || value === '') return false;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed !== '' && !/^(?:false|none|null|0)$/i.test(trimmed);
  }
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

function collect(value, objects, strings, depth, seen) {
  if (value === null || value === undefined) return;
  const valueType = typeof value;
  if (valueType === 'string') {
    strings.push(value);
    if (depth < 6) {
      const parsed = parseJsonMaybe(value);
      if (parsed !== value) collect(parsed, objects, strings, depth + 1, seen);
    }
    return;
  }
  if (valueType !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collect(item, objects, strings, depth + 1, seen);
    return;
  }
  objects.push(value);
  if (depth >= 6) return;
  for (const key of Object.keys(value)) {
    collect(value[key], objects, strings, depth + 1, seen);
  }
}

function isTruncKey(lowerKey) {
  return TRUNCATED_RE.test(lowerKey);
}

function isMetadataKey(lowerKey) {
  return METADATA_KEYS.has(lowerKey) || isTruncKey(lowerKey);
}

function errorFlag(value) {
  if (value === true) return true;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^(?:error|failed|failure)$/i.test(trimmed)) return true;
  }
  if (isObject(value)) return true;
  return false;
}

function extractFields(objects, initial) {
  const fields = {
    eventsReturned: null,
    eventsTotal: null,
    rowsReturned: null,
    rowsTotal: null,
    hasError: Boolean(initial.hasError),
    truncated: false,
    sawTruncKey: false,
    toolName: initial.toolName || ''
  };
  for (const objectValue of objects) {
    for (const key of Object.keys(objectValue)) {
      const value = objectValue[key];
      const lowerKey = key.toLowerCase();
      if (fields.eventsReturned === null && lowerKey === 'n_events_returned') fields.eventsReturned = toNumber(value);
      if (fields.eventsTotal === null && lowerKey === 'n_events_total') fields.eventsTotal = toNumber(value);
      if (fields.rowsReturned === null && lowerKey === 'n_rows_returned') fields.rowsReturned = toNumber(value);
      if (fields.rowsTotal === null && lowerKey === 'n_rows_total') fields.rowsTotal = toNumber(value);
      if (isTruncKey(lowerKey)) {
        fields.sawTruncKey = true;
        if (isTruthy(value)) fields.truncated = true;
      }
      if (lowerKey === 'iserror' && errorFlag(value)) fields.hasError = true;
      if (lowerKey === 'error' && isTruthy(value)) fields.hasError = true;
      if (lowerKey === 'status' && typeof value === 'string' && /^(?:error|failed|failure)$/i.test(value.trim())) fields.hasError = true;
      if (!fields.toolName && lowerKey === 'toolname' && typeof value === 'string' && value.trim() !== '') fields.toolName = value.trim();
    }
  }
  return fields;
}

function collectPayload(value, payloadValues, payloadArrays) {
  if (Array.isArray(value)) payloadArrays.push(value);
  else if (value !== null && value !== undefined && typeof value !== 'object') payloadValues.push(value);
}

function payloadHasContent(objects, payloadValues, payloadArrays) {
  for (const arrayValue of payloadArrays) if (arrayValue.length > 0) return true;
  for (const objectValue of objects) {
    for (const key of Object.keys(objectValue)) {
      if (isMetadataKey(key.toLowerCase())) continue;
      const value = objectValue[key];
      if (Array.isArray(value) && value.length > 0) return true;
      if (typeof value === 'string' && value.trim() !== '') return true;
      if (typeof value === 'number' && Number.isFinite(value) && value !== 0) return true;
      if (value === true) return true;
      if (isObject(value) && value !== objectValue) {
        try {
          if (JSON.stringify(value) !== '{}') return true;
        } catch (error) {
          return true;
        }
      }
    }
  }
  for (const payloadValue of payloadValues) {
    if (typeof payloadValue === 'string') {
      if (payloadValue.trim() !== '') return true;
    } else if (typeof payloadValue === 'number') {
      if (Number.isFinite(payloadValue) && payloadValue !== 0) return true;
    } else if (payloadValue === true) {
      return true;
    }
  }
  return false;
}

export function inspectToolResult(input) {
  const raw = isObject(input) ? input : {};
  const parsed = parseJsonMaybe(raw.result);
  const objects = [];
  const strings = [];
  const seen = new Set();
  const startValue = parsed !== undefined ? parsed : raw;
  collect(startValue, objects, strings, 0, seen);
  if (objects.length === 0 && startValue !== null && startValue !== undefined && typeof startValue === 'object') {
    collect(raw.result, objects, strings, 0, seen);
    collect(raw, objects, strings, 0, seen);
  }
  if (Array.isArray(parsed)) collect(raw, objects, strings, 0, seen);
  if (typeof raw.text === 'string') strings.push(raw.text);
  if (!Array.isArray(parsed) && (parsed === undefined || parsed === raw || typeof parsed !== 'object')) {
    collect(raw, objects, strings, 0, seen);
  }
  const payloadValues = [];
  const payloadArrays = [];
  collectPayload(parsed, payloadValues, payloadArrays);
  const fields = extractFields(objects, {
    hasError: raw.isError === true,
    toolName: typeof raw.toolName === 'string' ? raw.toolName : ''
  });
  const allText = strings.join('\n');
  if (!fields.sawTruncKey && /_truncated/i.test(allText)) fields.truncated = true;
  const hasPayload = payloadHasContent(objects, payloadValues, payloadArrays);
  const isPartial = (fields.eventsReturned !== null && fields.eventsTotal !== null && fields.eventsReturned < fields.eventsTotal) ||
    (fields.rowsReturned !== null && fields.rowsTotal !== null && fields.rowsReturned < fields.rowsTotal) ||
    fields.truncated;
  const returnedPositive = (fields.eventsReturned !== null && fields.eventsReturned > 0) ||
    (fields.rowsReturned !== null && fields.rowsReturned > 0);
  const returnedZero = fields.eventsReturned === 0 || fields.rowsReturned === 0;
  const zeroTotal = (fields.eventsTotal === 0 && fields.eventsReturned === 0) ||
    (fields.rowsTotal === 0 && fields.rowsReturned === 0);
  let isEmpty = false;
  if (!fields.hasError) {
    if (returnedPositive) {
      isEmpty = false;
    } else if (zeroTotal || returnedZero || !hasPayload) {
      isEmpty = true;
    } else if (EMPTY_TEXT_RE.test(allText)) {
      isEmpty = true;
    }
  }
  const isVideo = /video/i.test(fields.toolName);
  return {
    toolName: fields.toolName,
    toolCallId: raw.toolCallId !== undefined ? raw.toolCallId : null,
    isVideo: isVideo,
    hasError: fields.hasError,
    isEmpty: isEmpty,
    errorOrEmpty: fields.hasError || isEmpty,
    isPartial: isPartial,
    isTruncated: fields.truncated,
    eventsReturned: fields.eventsReturned,
    eventsTotal: fields.eventsTotal,
    rowsReturned: fields.rowsReturned,
    rowsTotal: fields.rowsTotal,
    successfulNonEmpty: !fields.hasError && !isEmpty && !isPartial
  };
}

export function createFeedbackState() {
  return { requirements: [], noneSatisfied: false };
}

function cloneState(state) {
  const source = isObject(state) && Array.isArray(state.requirements) ? state : createFeedbackState();
  return {
    requirements: source.requirements.map(function (requirement) {
      const kind = isObject(requirement) ? requirement.kind : '';
      return {
        kind: kind,
        toolName: isObject(requirement) && typeof requirement.toolName === 'string' ? requirement.toolName : '',
        toolCallId: requirement && requirement.toolCallId !== undefined ? requirement.toolCallId : null,
        instruction: isObject(requirement) && typeof requirement.instruction === 'string' ? requirement.instruction : (RULE[kind] || '')
      };
    }),
    noneSatisfied: source.noneSatisfied === true
  };
}

function publicRequirement(requirement) {
  return { kind: requirement.kind, toolName: requirement.toolName, instruction: requirement.instruction };
}

function addRequirement(requirements, kind, toolName, instruction, toolCallId) {
  const normalizedTool = toolName || '';
  for (const requirement of requirements) {
    if (requirement.kind === kind && (requirement.toolName || '') === normalizedTool) return false;
  }
  requirements.push({
    kind: kind,
    toolName: normalizedTool,
    toolCallId: toolCallId !== undefined ? toolCallId : null,
    instruction: instruction
  });
  return true;
}

function sameTool(requirement, feature) {
  return requirement.toolName === '' || feature.toolName === '' || requirement.toolName === feature.toolName;
}

function isSatisfied(requirement, feature) {
  if (requirement.kind === 'partial') {
    return feature.successfulNonEmpty && sameTool(requirement, feature);
  }
  if (requirement.kind === 'error_empty') {
    return feature.successfulNonEmpty;
  }
  if (requirement.kind === 'video_crosscheck') {
    return feature.successfulNonEmpty && !feature.isVideo &&
      (requirement.toolName === '' || feature.toolName === '' || requirement.toolName !== feature.toolName);
  }
  if (requirement.kind === 'none_recheck') {
    return feature.successfulNonEmpty && !feature.isVideo;
  }
  return false;
}

export function formatCorrection(requirements) {
  if (!Array.isArray(requirements) || requirements.length === 0) return null;
  return 'Evaluation feedback (recheck required before concluding):\n' + requirements.map(function (requirement) {
    return '- ' + requirement.instruction;
  }).join('\n');
}

export function applyToolResult(state, input) {
  const base = cloneState(state);
  const feature = inspectToolResult(input);
  const cleard = [];
  const kept = [];
  for (const requirement of base.requirements) {
    if (isSatisfied(requirement, feature)) {
      cleard.push(requirement.kind);
      if (requirement.kind === 'none_recheck') base.noneSatisfied = true;
    } else {
      kept.push(requirement);
    }
  }
  base.requirements = kept;
  const added = [];
  if (feature.isPartial && addRequirement(base.requirements, 'partial', feature.toolName, RULE.partial, feature.toolCallId)) added.push('partial');
  if (feature.errorOrEmpty && addRequirement(base.requirements, 'error_empty', feature.toolName, RULE.errorEmpty, feature.toolCallId)) added.push('error_empty');
  if (feature.isVideo && !feature.hasError && !feature.isEmpty && addRequirement(base.requirements, 'video_crosscheck', feature.toolName, RULE.video, feature.toolCallId)) added.push('video_crosscheck');
  const allowed = base.requirements.length === 0;
  return {
    state: base,
    decision: allowed ? 'ok' : 'recheck',
    allowed: allowed,
    correction: formatCorrection(base.requirements),
    requirements: base.requirements.map(publicRequirement),
    added: added,
    cleard: cleard
  };
}

export function inspectCandidateAnswer(answer) {
  let text = '';
  if (typeof answer === 'string') {
    text = answer;
  } else if (answer !== null && answer !== undefined) {
    if (Array.isArray(answer) && answer.every(function (item) { return typeof item === 'string'; })) {
      text = answer.join('\n');
    } else {
      const objects = [];
      const strings = [];
      const seen = new Set();
      collect(answer, objects, strings, 0, seen);
      text = strings.join('\n');
      if (!text) {
        try {
          text = JSON.stringify(answer);
        } catch (error) {
          text = String(answer);
        }
      }
    }
  }
  const assertsNone = NONE_ANSWER_RE.test(text);
  return { assertsNone: assertsNone, text: text };
}

export function applyFinalAnswer(state, answer) {
  const base = cloneState(state);
  const added = [];
  const candidate = inspectCandidateAnswer(answer);
  if (candidate.assertsNone && !base.noneSatisfied && !base.requirements.some(function (requirement) { return requirement.kind === 'none_recheck'; })) {
    if (addRequirement(base.requirements, 'none_recheck', '', RULE.none, null)) added.push('none_recheck');
  }
  const allowed = base.requirements.length === 0;
  if (allowed) base.noneSatisfied = false;
  return {
    state: base,
    decision: allowed ? 'allow' : 'block',
    allowed: allowed,
    correction: formatCorrection(base.requirements),
    requiredActions: base.requirements.map(function (requirement) { return requirement.kind; }),
    requirements: base.requirements.map(publicRequirement),
    added: added
  };
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (isObject(part) && typeof part.text === 'string') parts.push(part.text);
    }
    return parts.join('\n');
  }
  if (isObject(content) && typeof content.text === 'string') return content.text;
  return '';
}

function hasSuccessShape(object) {
  for (const key of Object.keys(object)) {
    const lowerKey = key.toLowerCase();
    if (lowerKey === 'success' && object[key] === true) return true;
    if (lowerKey === 'iserror' && object[key] === false) return true;
  }
  return false;
}

function shapeToolResult(toolName, toolCallId, isError, payload) {
  const parsed = parseJsonMaybe(payload);
  const result = isObject(parsed) ? parsed : { value: parsed !== undefined ? parsed : payload };
  if (typeof result.toolName !== 'string' && toolName) {
    return Object.assign({ toolName: toolName, toolCallId: toolCallId, isError: isError }, result);
  }
  return { toolName: toolName, toolCallId: toolCallId, isError: isError, result: result };
}

async function injectFeedback(session, text) {
  if (!session || typeof session.append !== 'function' || !text) return false;
  // The result notification runs during synchronous Session publication.
  // Let that publication finish. Attribute the new reminder to this plugin.
  await Promise.resolve();
  session.append('user/message', {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    source: { kind: name },
    content: [{ type: 'text', text }]
  }, { surfaceOp: 'append' });
  return true;
}

function normalizeToolEvent(session, event, callNames, key) {
  const topData = isObject(event.data) ? event.data : null;
  const message = topData && isObject(topData.message) ? topData.message : (isObject(event.message) ? event.message : null);
  const data = message && topData ? Object.assign({}, topData, message) : (message || topData || (isObject(event) ? event : {}));
  let content = data.content;
  if (content === undefined || content === null) content = topData && topData.content !== undefined ? topData.content : undefined;
  if (content === undefined && Array.isArray(data.output)) content = data.output;
  const isError = data.isError === true || (topData && topData.isError === true) ||
    (data.error !== undefined && data.error !== null && data.error !== false) ||
    (isObject(data.result) && data.result.isError === true);
  const callId = data.toolCallId !== undefined && data.toolCallId !== null ? data.toolCallId :
    (data.callId !== undefined && data.callId !== null ? data.callId :
      (topData && topData.toolCallId !== undefined && topData.toolCallId !== null ? topData.toolCallId :
        (topData && topData.callId !== undefined ? topData.callId : undefined)));
  let toolName = typeof data.toolName === 'string' ? data.toolName : '';
  if (!toolName && data.name !== undefined && data.name !== null) toolName = String(data.name);
  if (callId !== undefined && callId !== null) {
    const map = callNames.get(key);
    if (map) {
      const mapped = map.get(String(callId));
      if (mapped) toolName = mapped;
      map.delete(String(callId));
    }
  }
  if (!toolName && isObject(data.tool) && typeof data.tool.name === 'string') toolName = data.tool.name;
  const text = contentToText(content);
  const result = data.result !== undefined && data.result !== null ? data.result : (data.output !== undefined && data.output !== null ? data.output : (data.data !== undefined ? data.data : (content !== undefined ? content : undefined)));
  return {
    toolName: toolName,
    toolCallId: callId !== undefined && callId !== null ? callId : null,
    result: result,
    text: text !== '' ? text : undefined,
    isError: isError
  };
}

function isUserMessageDuplicate(session, text) {
  try {
    if (!session || !Array.isArray(session.messages)) return false;
    const last = session.messages.length > 0 ? session.messages[session.messages.length - 1] : null;
    if (!last) return false;
    const lastText = contentToText(last.content !== undefined ? last.content : (last.text !== undefined ? last.text : ''));
    if (lastText === text) return true;
    const str = JSON.stringify(last);
    return typeof str === 'string' && str.indexOf(JSON.stringify(text).slice(1, -1)) >= 0;
  } catch (error) {
    return false;
  }
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const callNames = new Map();
  function keyForSession(session) {
    if (isObject(session)) {
      if (session.id !== undefined && session.id !== null) return 's:' + String(session.id);
      return session;
    }
    return null;
  }
  function keyForExec(exec, args) {
    const session = exec && exec.agent ? exec.agent.session : null;
    const sessionKey = keyForSession(session);
    if (sessionKey !== null) return sessionKey;
    if (args && typeof args.sessionId === 'string' && args.sessionId) return 'x:' + args.sessionId;
    return 'default';
  }
  function callMapFor(key) {
    let map = callNames.get(key);
    if (!map) {
      map = new Map();
      callNames.set(key, map);
    }
    return map;
  }
  ctx.on('session/event', async function (session, event) {
    try {
      if (!isObject(event)) return;
      const eventType = event.type;
      const data = isObject(event.data) ? event.data : {};
      const key = keyForSession(session);
      if (key === null) return;
      if (eventType === 'tool/call') {
        const callId = data.callId !== undefined && data.callId !== null ? data.callId : data.toolCallId;
        let toolName = '';
        if (typeof data.name === 'string') toolName = data.name;
        else if (typeof data.toolName === 'string') toolName = data.toolName;
        else if (isObject(data.tool) && typeof data.tool.name === 'string') toolName = data.tool.name;
        if (callId !== undefined && callId !== null) callMapFor(key).set(String(callId), toolName);
        return;
      }
      if (eventType === 'turn/end' || eventType === 'session/disposed') {
        const state = states.get(key);
        if (state && state.requirements.length === 0 && eventType === 'turn/end') states.delete(key);
        if (eventType === 'session/disposed') {
          states.delete(key);
          callNames.delete(key);
        }
        return;
      }
      if (eventType !== 'tool/result') return;
      const nativeMessage = data.message !== undefined || event.message !== undefined;
      const input = normalizeToolEvent(session, event, callNames, key);
      if (!nativeMessage && !isObject(input.result) && typeof input.result !== 'string' && (!input.text || input.text === '') && input.toolName === '') return;
      const previous = states.get(key) || createFeedbackState();
      const result = applyToolResult(previous, input);
      states.set(key, result.state);
      if (result.added.length > 0 && result.correction) {
        if (isUserMessageDuplicate(session, result.correction)) return;
        await injectFeedback(session, result.correction);
      }
    } catch (error) {
      // keep host event dispatch stable
    }
  });
  ctx.tools.register({
    name: checkToolName,
    description: 'evaluationFeedback 门控工具：读取工具结果质量元数据或候选最终答案，更新会话级纠偏状态并返回重查/拦截或放行结论。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['tool_result', 'final_answer'] },
        sessionId: { type: 'string' },
        toolName: { type: 'string' },
        toolCallId: { type: 'string' },
        result: {},
        text: { type: 'string' },
        isError: { type: 'boolean' },
        answer: { type: 'string' }
      },
      required: ['mode']
    },
    output: {
      schema: {},
      render: function (_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }];
      }
    },
    execute: async function (args, exec) {
      if (!isObject(args)) throw new Error('arguments must be an object');
      if (args.mode !== 'tool_result' && args.mode !== 'final_answer') throw new Error('mode must be tool_result or final_answer');
      if (args.sessionId !== undefined && typeof args.sessionId !== 'string') throw new Error('sessionId must be a string');
      if (args.toolName !== undefined && typeof args.toolName !== 'string') throw new Error('toolName must be a string');
      if (args.toolCallId !== undefined && typeof args.toolCallId !== 'string') throw new Error('toolCallId must be a string');
      if (args.text !== undefined && typeof args.text !== 'string') throw new Error('text must be a string');
      if (args.isError !== undefined && typeof args.isError !== 'boolean') throw new Error('isError must be a boolean');
      if (args.answer !== undefined && typeof args.answer !== 'string') throw new Error('answer must be a string');
      const key = keyForExec(exec, args);
      const state = states.get(key) || createFeedbackState();
      if (args.mode === 'tool_result') {
        const input = {
          toolName: typeof args.toolName === 'string' ? args.toolName : '',
          toolCallId: typeof args.toolCallId === 'string' ? args.toolCallId : null,
          result: args.result,
          text: typeof args.text === 'string' ? args.text : undefined,
          isError: args.isError === true
        };
        const result = applyToolResult(state, input);
        states.set(key, result.state);
        return {
          mode: 'tool_result',
          decision: result.decision,
          allowed: result.allowed,
          correction: result.correction,
          requirements: result.requirements,
          added: result.added,
          cleard: result.cleard
        };
      }
      const answer = args.answer !== undefined ? args.answer : (typeof args.text === 'string' ? args.text : '');
      const result = applyFinalAnswer(state, answer);
      states.set(key, result.state);
      return {
        mode: 'final_answer',
        decision: result.decision,
        allowed: result.allowed,
        correction: result.correction,
        requiredActions: result.requiredActions,
        requirements: result.requirements,
        added: result.added
      };
    }
  });
  if (typeof ctx.effect === 'function') {
    ctx.effect(function () {
      return function () {
        states.clear();
        callNames.clear();
      };
    });
  }
}
