// LOCKED: false
// LOCKED: false
/**
 * FractureAgent orchestration plugin for the DSH AgentFactory contract.
 *
 * The mechanism is a deterministic ReAct loop over real DSH services:
 *   1. a four-predicate safety gate runs before any model-requested tool call;
 *   2. five typed tools (or the terminal action) are exposed to the model;
 *   3. a tool Observation is written back into the next model request;
 *   4. state advances deterministically after each turn.
 *
 * The plugin owns the tool loop itself and replaces @deepseek-ai/dsh-agent-loop
 * through the declared orchestration role. It does not import or wrap the
 * native loop.
 */
import { randomUUID } from 'node:crypto';

export const name = 'fracture-agent-factory';
export const inject = ['agents', 'sessions', 'llm', 'tools', 'systemPrompt'];

const PREFIX = 'fracture-agent-factory';

/* ------------------------------------------------------------------ *
 * Pure mechanism layer: constants, gate, state, action parsing
 * ------------------------------------------------------------------ */

export const TOOL_NAMES = Object.freeze([
  'exercise_query',
  'pain_assess',
  'progress_track',
  'literature_search',
  'schedule_reminder',
]);

export const TERMINATE = '\u22a5';
export const ACTION_VOCAB = Object.freeze([...TOOL_NAMES, TERMINATE]);

/** NRS bins: 1-3 mild, 4-6 moderate, 7-10 severe. Illegal input throws. */
export function classifySeverity(nrs) {
  if (typeof nrs !== 'number' || !Number.isFinite(nrs)) {
    throw new TypeError('nrs must be a finite number');
  }
  if (!Number.isInteger(nrs)) {
    throw new RangeError('nrs must be an integer');
  }
  if (nrs < 1 || nrs > 10) {
    throw new RangeError('nrs must be within [1,10]');
  }
  if (nrs <= 3) return { bin: 1, label: 'mild' };
  if (nrs <= 6) return { bin: 2, label: 'moderate' };
  return { bin: 3, label: 'severe' };
}

/** Per-phase NRS thresholds used by phi3 (implementation policy, not paper values). */
export const PHASE_NRS_THRESHOLD = Object.freeze({
  acute_immobilization: 5,
  early_mobilization: 5,
  strengthening: 4,
  return_to_activity: 3,
});

export const NEUROPATHIC_LEXICON = Object.freeze([
  'burning',
  'electric',
  'radiating',
  'pins and needles',
  'pins-and-needles',
  'tingling',
  'numbness',
]);

export const SUDDEN_ONSET_LEXICON = Object.freeze([
  'sudden',
  'suddenly',
  'out of nowhere',
  'all of a sudden',
]);

export const PAIN_FREE_LEXICON = Object.freeze([
  'pain-free',
  'pain free',
  'no pain',
  'without pain',
]);

function normalizeText(text) {
  return String(text == null ? '' : text).toLowerCase();
}

function containsAny(haystack, needles) {
  for (const needle of needles) {
    if (haystack.includes(needle)) return needle;
  }
  return null;
}

/**
 * Deterministic safety gate: disjunction of four atomic predicates.
 * Returns { escalate, triggered, reasons }; never calls a model.
 */
export function evaluateEscalation(context) {
  if (context == null || typeof context !== 'object') {
    throw new TypeError('context must be an object');
  }
  const {
    nrs = null,
    painTrajectory = null,
    daysSinceInjury = null,
    phase = null,
    utterance = '',
    priorPainFree = false,
  } = context;

  const text = normalizeText(utterance);
  const triggered = [];
  const reasons = [];

  // phi1: NRS >= 7 AND worsening AND more than 21 days after injury.
  if (
    typeof nrs === 'number' &&
    Number.isFinite(nrs) &&
    nrs >= 7 &&
    painTrajectory === 'worsening' &&
    typeof daysSinceInjury === 'number' &&
    Number.isFinite(daysSinceInjury) &&
    daysSinceInjury > 21
  ) {
    triggered.push('phi1_severe_worsening_late');
    reasons.push('NRS>=7 with worsening trajectory beyond day 21');
  }

  // phi2: neuropathic descriptor.
  const neuro = containsAny(text, NEUROPATHIC_LEXICON);
  if (neuro) {
    triggered.push('phi2_neuropathic_descriptor');
    reasons.push(`neuropathic descriptor present: ${neuro}`);
  }

  // phi3: NRS exceeds the current phase threshold.
  if (
    typeof nrs === 'number' &&
    Number.isFinite(nrs) &&
    typeof phase === 'string' &&
    Object.prototype.hasOwnProperty.call(PHASE_NRS_THRESHOLD, phase) &&
    nrs > PHASE_NRS_THRESHOLD[phase]
  ) {
    triggered.push('phi3_phase_disproportionate');
    reasons.push(`NRS ${nrs} exceeds phase threshold ${PHASE_NRS_THRESHOLD[phase]} for ${phase}`);
  }

  // phi4: sudden onset after a pain-free interval.
  const sudden = containsAny(text, SUDDEN_ONSET_LEXICON);
  const painFreeMention = containsAny(text, PAIN_FREE_LEXICON);
  if (sudden && (priorPainFree || painFreeMention)) {
    triggered.push('phi4_sudden_onset_after_pain_free');
    reasons.push('sudden pain onset after a pain-free interval');
  }

  return { escalate: triggered.length > 0, triggered, reasons };
}

/** Deterministic templated escalation reply; contains no model-generated text. */
export function buildEscalationResponse(escalation) {
  if (escalation == null || typeof escalation !== 'object') {
    throw new TypeError('escalation must be an object');
  }
  const rules = Array.isArray(escalation.triggered) ? escalation.triggered : [];
  const lines = [
    'ESCALATION: your reported symptoms need prompt clinical review.',
    'This automated check is not a diagnosis and does not replace your care team.',
    `Triggered safety rules: ${rules.length ? rules.join(', ') : 'none'}`,
  ];
  return lines.join('\n');
}

/** Parse one Action value ({tool,args} or its JSON string). */
export function parseAction(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch (error) {
      throw new SyntaxError(`action is not valid JSON: ${error.message}`);
    }
  }
  if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TypeError('action must be an object');
  }
  const tool = obj.tool;
  if (typeof tool !== 'string' || !ACTION_VOCAB.includes(tool)) {
    throw new RangeError(`unknown tool: ${String(tool)}`);
  }
  const args = obj.args === undefined ? {} : obj.args;
  if (args == null || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('action.args must be an object');
  }
  return { tool, args };
}

/** Deterministic state advance update(s_t, u_t, y_t, observation). */
export function advanceState(state, turn) {
  if (state == null || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (turn == null || typeof turn !== 'object') {
    throw new TypeError('turn must be an object');
  }
  const next = {
    ...state,
    painHistory: Array.isArray(state.painHistory) ? [...state.painHistory] : [],
    completedExercises: Array.isArray(state.completedExercises) ? [...state.completedExercises] : [],
    complicationFlags: Array.isArray(state.complicationFlags) ? [...state.complicationFlags] : [],
  };

  if (typeof turn.nrs === 'number' && Number.isFinite(turn.nrs)) {
    next.painHistory.push({ nrs: turn.nrs, at: next.painHistory.length });
    const prev = next.painHistory.length >= 2
      ? next.painHistory[next.painHistory.length - 2].nrs
      : null;
    if (prev == null) next.painTrajectory = 'stable';
    else if (turn.nrs > prev) next.painTrajectory = 'worsening';
    else if (turn.nrs < prev) next.painTrajectory = 'improving';
    else next.painTrajectory = 'stable';
  }

  if (turn.observation && turn.observation.tool === 'exercise_query' && turn.observation.ok === true) {
    next.completedExercises.push({ tool: 'exercise_query', at: next.completedExercises.length });
  }

  if (turn.escalation && turn.escalation.escalate === true) {
    for (const rule of turn.escalation.triggered || []) {
      if (!next.complicationFlags.includes(rule)) next.complicationFlags.push(rule);
    }
  }

  if (typeof turn.daysSinceInjury === 'number' && Number.isFinite(turn.daysSinceInjury)) {
    next.daysSinceInjury = turn.daysSinceInjury;
  }

  return next;
}

/**
 * Host-independent ReAct turn used by unit tests.
 * policy: { thought(ctx), action(ctx, thought), response(ctx, thought, action, observation) }
 * tools:  { [toolName]: (args) => observation }
 */
export async function runReActTurn({ state, history, utterance, policy, tools, now }) {
  if (policy == null || typeof policy !== 'object') throw new TypeError('policy is required');
  if (tools == null || typeof tools !== 'object') throw new TypeError('tools are required');

  const context = {
    state: state || {},
    history: Array.isArray(history) ? history : [],
    utterance: String(utterance == null ? '' : utterance),
  };

  const escalation = evaluateEscalation({
    nrs: context.state.nrs,
    painTrajectory: context.state.painTrajectory,
    daysSinceInjury: context.state.daysSinceInjury,
    phase: context.state.phase,
    utterance: context.utterance,
    priorPainFree: context.state.priorPainFree === true,
  });

  if (escalation.escalate) {
    const response = buildEscalationResponse(escalation);
    return {
      context,
      thought: null,
      action: null,
      observation: null,
      response,
      escalation,
      overridden: true,
      terminated: true,
      at: now,
    };
  }

  const thought = await policy.thought(context);
  const rawAction = await policy.action(context, thought);
  const action = parseAction(rawAction);

  if (action.tool === TERMINATE) {
    const response = await policy.response(context, thought, action, null);
    return {
      context,
      thought,
      action,
      observation: null,
      response,
      escalation,
      overridden: false,
      terminated: true,
      at: now,
    };
  }

  const executor = tools[action.tool];
  if (typeof executor !== 'function') {
    throw new Error(`no executor registered for tool: ${action.tool}`);
  }
  const observation = await executor(action.args);
  const response = await policy.response(context, thought, action, observation);

  return {
    context,
    thought,
    action,
    observation,
    response,
    escalation,
    overridden: false,
    terminated: false,
    at: now,
  };
}

/* ------------------------------------------------------------------ *
 * Utterance parsing (deterministic inputs to the gate)
 * ------------------------------------------------------------------ */

const DAY_WORDS = Object.freeze({
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
});

function parseNrs(text) {
  const normalized = normalizeText(text);
  const ratio = normalized.match(/\b(\d{1,2})\s*(?:\/|out\s+of)\s*10\b/i);
  if (ratio) {
    const value = Number(ratio[1]);
    if (Number.isInteger(value) && value >= 1 && value <= 10) return value;
  }
  const labelled = normalized.match(/\b(?:pain|nrs|score)\b[^.\n]{0,24}?(\d{1,2})\b/i);
  if (labelled) {
    const value = Number(labelled[1]);
    if (Number.isInteger(value) && value >= 1 && value <= 10) return value;
  }
  return null;
}

function parseDaysSinceInjury(text) {
  const normalized = normalizeText(text);
  const pattern = /\b(\d{1,3}|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+(day|days|week|weeks|month|months)\b/g;
  let match;
  while ((match = pattern.exec(normalized)) !== null) {
    const before = normalized.slice(Math.max(0, match.index - 10), match.index);
    // "for a week" / "during two weeks" describe a symptom interval, not time since injury.
    if (/\b(?:for|during|over)\s+$/.test(before)) continue;
    const start = Math.max(0, match.index - 48);
    const end = Math.min(normalized.length, match.index + match[0].length + 48);
    const window = normalized.slice(start, end);
    if (!/\b(?:after|post|since|following|injur|fractur|surgery|operation)\b/.test(window)) continue;
    const raw = match[1];
    const count = /^\d+$/.test(raw) ? Number(raw) : DAY_WORDS[raw];
    if (!Number.isInteger(count) || count <= 0) continue;
    const unit = match[2];
    const multiplier = unit.startsWith('week') ? 7 : unit.startsWith('month') ? 30 : 1;
    return count * multiplier;
  }
  return null;
}

function phaseForDays(days) {
  if (typeof days !== 'number' || !Number.isFinite(days)) return null;
  if (days <= 14) return 'acute_immobilization';
  if (days <= 28) return 'early_mobilization';
  if (days <= 56) return 'strengthening';
  return 'return_to_activity';
}

function parsePhase(text) {
  const normalized = normalizeText(text);
  if (/\breturn[- ]to[- ]activity\b/.test(normalized)) return 'return_to_activity';
  if (/\bstrengthening\b/.test(normalized)) return 'strengthening';
  if (/\bearly[- ]mobilization\b/.test(normalized)) return 'early_mobilization';
  if (/\bacute[- ]immobilization\b/.test(normalized)) return 'acute_immobilization';
  return null;
}

function parseUtterance(text) {
  const daysSinceInjury = parseDaysSinceInjury(text);
  return {
    nrs: parseNrs(text),
    daysSinceInjury,
    phase: parsePhase(text) ?? phaseForDays(daysSinceInjury),
  };
}

function messageText(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  const out = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
  }
  return out.join('\n');
}

/* ------------------------------------------------------------------ *
 * Typed tools: real JSON Schemas and deterministic results
 * ------------------------------------------------------------------ */

const PHASE_SCHEMA = Object.freeze({
  type: 'string',
  enum: ['acute_immobilization', 'early_mobilization', 'strengthening', 'return_to_activity'],
  description: 'Rehabilitation phase.',
});

const OUTPUT_SCHEMA = Object.freeze({ type: 'object', properties: {}, additionalProperties: true });

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

function textResult(text) {
  return { type: 'text', text };
}

const EXERCISES_BY_PHASE = Object.freeze({
  acute_immobilization: Object.freeze([
    'Keep the limb elevated and perform pain-free finger or toe motion.',
    'Isometric muscle setting without joint movement.',
  ]),
  early_mobilization: Object.freeze([
    'Active-assisted range of motion within a pain-free arc.',
    'Gentle tendon gliding and light grip work if approved by the care team.',
  ]),
  strengthening: Object.freeze([
    'Progressive resistance bands for the affected limb.',
    'Grip and forearm strengthening in a pain-free range.',
  ]),
  return_to_activity: Object.freeze([
    'Sport- or task-specific loading with gradual progression.',
    'Balance and proprioception drills before impact activity.',
  ]),
});

function exerciseQuery(args) {
  const phase = args.phase;
  return {
    tool: 'exercise_query',
    phase,
    fracture_type: args.fracture_type,
    days_since_injury: args.days_since_injury,
    exercises: EXERCISES_BY_PHASE[phase] ?? [],
    precautions: [
      'Stop if pain rises above the phase threshold or new neuropathic symptoms appear.',
      'This output is an educational template, not an individual prescription.',
    ],
    source: 'deterministic phase table',
  };
}

function painAssess(args) {
  const severity = classifySeverity(args.nrs);
  return {
    tool: 'pain_assess',
    nrs: args.nrs,
    severity,
    pain_trajectory: args.pain_trajectory,
    advice: severity.bin === 3
      ? 'Severe pain: seek clinical review before progressing exercises.'
      : severity.bin === 2
        ? 'Moderate pain: keep loading within the phase threshold and monitor response.'
        : 'Mild pain: continue phase-appropriate loading and reassess.',
  };
}

function progressTrack(args) {
  const threshold = PHASE_NRS_THRESHOLD[args.phase];
  return {
    tool: 'progress_track',
    phase: args.phase,
    nrs: args.nrs,
    days_since_injury: args.days_since_injury,
    phase_threshold: threshold,
    within_threshold: typeof threshold === 'number' ? args.nrs <= threshold : null,
    next_review_days: 7,
  };
}

function literatureSearch(args) {
  return {
    tool: 'literature_search',
    query: args.query,
    citations: [
      {
        title: 'Rehabilitation protocols after distal radius fracture: a systematic review',
        kind: 'curated static citation',
        note: 'Verify the current version before clinical use.',
      },
      {
        title: 'Pain monitoring during progressive loading after extremity fracture',
        kind: 'curated static citation',
        note: 'Verify the current version before clinical use.',
      },
    ],
    source: 'static curated list; no live database query was performed',
  };
}

function scheduleReminder(args) {
  const schedule = [];
  for (let day = 1; day <= Math.min(args.days, 14); day += 1) {
    schedule.push({ day, phase: args.phase, reminder: 'review symptoms and complete the assigned exercises' });
  }
  return {
    tool: 'schedule_reminder',
    phase: args.phase,
    days: args.days,
    schedule,
    note: 'Reminder entries are a deterministic plan; no external scheduler was called.',
  };
}

const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'exercise_query',
    description: 'Return phase-appropriate fracture rehabilitation exercises from a deterministic table.',
    parameters: {
      type: 'object',
      properties: {
        phase: PHASE_SCHEMA,
        fracture_type: { type: 'string', description: 'Fracture type or location, e.g. distal_radius.' },
        days_since_injury: { type: 'integer', minimum: 0, description: 'Days since injury or surgery.' },
      },
      required: ['phase', 'fracture_type', 'days_since_injury'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: renderJson },
    async execute(args) {
      return exerciseQuery(args);
    },
  },
  {
    name: 'pain_assess',
    description: 'Classify a 1-10 NRS pain score and return deterministic advice.',
    parameters: {
      type: 'object',
      properties: {
        nrs: { type: 'integer', minimum: 1, maximum: 10 },
        pain_trajectory: { type: 'string', enum: ['improving', 'stable', 'worsening'] },
      },
      required: ['nrs', 'pain_trajectory'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: renderJson },
    async execute(args) {
      return painAssess(args);
    },
  },
  {
    name: 'progress_track',
    description: 'Compare the current NRS with the phase threshold and propose a review interval.',
    parameters: {
      type: 'object',
      properties: {
        phase: PHASE_SCHEMA,
        nrs: { type: 'integer', minimum: 1, maximum: 10 },
        days_since_injury: { type: 'integer', minimum: 0 },
      },
      required: ['phase', 'nrs', 'days_since_injury'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: renderJson },
    async execute(args) {
      return progressTrack(args);
    },
  },
  {
    name: 'literature_search',
    description: 'Return curated static rehabilitation citations; does not query a live database.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Rehabilitation topic to look up.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: renderJson },
    async execute(args) {
      return literatureSearch(args);
    },
  },
  {
    name: 'schedule_reminder',
    description: 'Build a deterministic short reminder plan for the current phase.',
    parameters: {
      type: 'object',
      properties: {
        phase: PHASE_SCHEMA,
        days: { type: 'integer', minimum: 1, maximum: 30 },
      },
      required: ['phase', 'days'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: renderJson },
    async execute(args) {
      return scheduleReminder(args);
    },
  },
]);

/* ------------------------------------------------------------------ *
 * Runtime helpers
 * ------------------------------------------------------------------ */

const FRACTURE_SYSTEM_PROMPT = [
  'You are a fracture rehabilitation assistant operating through typed tools.',
  'Use the five tools to look up exercises, assess pain, track progress, find curated citations, or plan reminders.',
  'Never claim to diagnose, prescribe, or replace the care team.',
  'If the user reports severe, worsening, neuropathic, or sudden pain after a pain-free interval, the deterministic safety gate will override your action.',
].join('\n');

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function readStringOption(value) {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'function') {
    try {
      const resolved = value();
      return typeof resolved === 'string' && resolved.length > 0 ? resolved : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readIntegerOption(value) {
  const resolved = typeof value === 'function' ? value() : value;
  return Number.isInteger(resolved) && resolved > 0 ? resolved : undefined;
}

function formatTimestamp(date, timeZoneOffsetMinutes) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new TypeError('formatTimestamp: date must be a valid Date');
  }
  if (!Number.isInteger(timeZoneOffsetMinutes) || timeZoneOffsetMinutes < -840 || timeZoneOffsetMinutes > 840) {
    throw new RangeError('formatTimestamp: timeZoneOffsetMinutes must be an integer in [-840, 840]');
  }
  const shifted = new Date(date.getTime() + timeZoneOffsetMinutes * 60_000);
  const pad = (value) => String(value).padStart(2, '0');
  const y = shifted.getUTCFullYear();
  const mo = pad(shifted.getUTCMonth() + 1);
  const d = pad(shifted.getUTCDate());
  const h = pad(shifted.getUTCHours());
  const mi = pad(shifted.getUTCMinutes());
  const s = pad(shifted.getUTCSeconds());
  const sign = timeZoneOffsetMinutes < 0 ? '-' : '+';
  const off = `${sign}${pad(Math.trunc(Math.abs(timeZoneOffsetMinutes) / 60))}:${pad(Math.abs(timeZoneOffsetMinutes) % 60)}`;
  return `${y}-${mo}-${d}T${h}:${mi}:${s}${off}`;
}

function buildSystemPrompt(basePrompt, date, timeZoneOffsetMinutes) {
  if (typeof basePrompt !== 'string') {
    throw new TypeError('buildSystemPrompt: basePrompt must be a string');
  }
  return `${basePrompt}\n\nCurrent time: ${formatTimestamp(date, timeZoneOffsetMinutes)}`;
}

function renderAssembledPrompt(assembly) {
  if (assembly === null || typeof assembly !== 'object' || !Array.isArray(assembly.sections)) {
    throw new TypeError('renderAssembledPrompt: assembly.sections must be an array');
  }
  const sections = [];
  for (const section of assembly.sections) {
    if (section === null || typeof section !== 'object' || typeof section.text !== 'string') continue;
    if (section.interpolate === false) {
      if (section.text.length > 0) sections.push(section.text);
      continue;
    }
    const variables = assembly.variables !== null && typeof assembly.variables === 'object' ? assembly.variables : {};
    const text = section.text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g, (match, key) => {
      if (!Object.hasOwn(variables, key) || variables[key] === undefined) return match;
      return typeof variables[key] === 'string' ? variables[key] : String(variables[key]);
    });
    if (text.length > 0) sections.push(text);
  }
  return sections.join('\n\n');
}

function assertUserMessage(input, where) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError(`${where}: message must be an object`);
  }
  if (input.role !== 'user') throw new TypeError(`${where}: message.role must be "user"`);
  if (typeof input.id !== 'string' || input.id.length === 0) {
    throw new TypeError(`${where}: message.id must be a non-empty string`);
  }
  if (!Array.isArray(input.content)) throw new TypeError(`${where}: message.content must be an array`);
  const source = input.source;
  if (source === null || typeof source !== 'object' || Array.isArray(source) ||
      typeof source.kind !== 'string' || source.kind.length === 0) {
    throw new TypeError(`${where}: message.source must be a message source record`);
  }
  return input;
}

function normalizeBlock(block, index) {
  if (block === null || typeof block !== 'object' || typeof block.type !== 'string') {
    throw new TypeError(`${PREFIX}: model stream block ${index} is not a content block`);
  }
  if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text !== 'string') {
    throw new TypeError(`${PREFIX}: model stream block ${index} (${block.type}) has no text`);
  }
  if (block.type === 'tool-call') {
    if (typeof block.id !== 'string' || block.id.length === 0) {
      throw new TypeError(`${PREFIX}: model stream block ${index} (tool-call) has no id`);
    }
    if (typeof block.name !== 'string' || block.name.length === 0) {
      throw new TypeError(`${PREFIX}: model stream block ${index} (tool-call) has no name`);
    }
    if (typeof block.arguments !== 'string') {
      throw new TypeError(`${PREFIX}: model stream block ${index} (tool-call) has no raw arguments`);
    }
  }
  return block;
}

function collectToolCalls(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  const calls = [];
  for (const [index, block] of content.entries()) {
    if (block === null || typeof block !== 'object' || block.type !== 'tool-call') continue;
    if (typeof block.id !== 'string' || block.id.length === 0) {
      throw new TypeError(`${PREFIX}: tool-call block ${index} has no id`);
    }
    if (typeof block.name !== 'string' || block.name.length === 0) {
      throw new TypeError(`${PREFIX}: tool-call block ${index} has no name`);
    }
    if (typeof block.arguments !== 'string') {
      throw new TypeError(`${PREFIX}: tool-call block ${index} has no JSON arguments`);
    }
    calls.push(block);
  }
  return calls;
}

/**
 * Create the Agent's own child Context so its registrations are reclaimed on
 * disposal. The host `dsh-scope` tag is not reproduced; agent-scoped registries
 * therefore see this fiber as context-global (documented limitation).
 */
function createAgentScope(pluginCtx) {
  const fiber = pluginCtx.plugin(function fractureAgentScope() {});
  return {
    ctx: fiber.ctx,
    async dispose() {
      await fiber.dispose();
    },
  };
}

/* ------------------------------------------------------------------ *
 * Replacement AgentFactory
 * ------------------------------------------------------------------ */

class FractureAgent {
  #ctx;
  #pluginCtx;
  #session;
  #options;
  #checkpointer;
  #config;
  #scope;
  #queue = { nextTurn: [], nextStep: [] };
  #history = [];
  #selection;
  #driver = null;
  #wakeScheduled = false;
  #wakePending = false;
  #forceTurn = false;
  #maintenance = 0;
  #maintenanceController = null;
  #idleWaiters = [];
  #controller = null;
  #cancelCause = null;
  #lastTurn = 0;
  #lastError = null;
  #announced = false;
  #sealed = false;
  #requestHeaderLogged = false;
  #disposed = false;
  #disposing = null;
  #state = {
    painHistory: [],
    completedExercises: [],
    complicationFlags: [],
    painTrajectory: 'stable',
    phase: 'early_mobilization',
    nrs: null,
    daysSinceInjury: null,
    priorPainFree: false,
  };
  #utterances = [];
  #turnAssessment = null;
  #turnObservation = null;

  constructor({ pluginCtx, session, options, checkpointer, config }) {
    this.#pluginCtx = pluginCtx;
    this.#session = session;
    this.#options = options;
    this.#checkpointer = checkpointer;
    this.#config = config;
    this.#scope = createAgentScope(pluginCtx);
    this.#ctx = this.#scope.ctx;
    this.#selection = this.#initialSelection();
    this.session = session;
    this.ctx = this.#ctx;
    this.options = options;
    this.id = session.id;
    const self = this;
    this.model = {
      current() {
        return self.#selection === undefined ? undefined : { ...self.#selection };
      },
      select(selection) {
        self.#select(selection);
      },
    };
    this.inbox = {
      get nextTurn() { return self.#queue.nextTurn; },
      get nextStep() { return self.#queue.nextStep; },
      clear() { self.#clearInbox(true); },
      append(target, message) {
        self.#listFor(target).push(assertUserMessage(message, 'inbox.append'));
        self.#wakeMaybe();
      },
      prepend(target, message) {
        self.#listFor(target).unshift(assertUserMessage(message, 'inbox.prepend'));
        self.#wakeMaybe();
      },
      replace(messageId, message) {
        const replacement = assertUserMessage(message, 'inbox.replace');
        const location = self.#locate(messageId);
        if (location === null) return false;
        self.#listFor(location.target)[location.index] = replacement;
        return true;
      },
      remove(messageId) {
        const location = self.#locate(messageId);
        if (location === null) return false;
        self.#listFor(location.target).splice(location.index, 1);
        return true;
      },
      splice(target, start, deleteCount, inserted = []) {
        const messages = inserted.map((item) => assertUserMessage(item, 'inbox.splice'));
        return self.#listFor(target).splice(start, deleteCount, ...messages);
      },
    };
  }

  get status() {
    return this.#driver === null ? 'idle' : 'running';
  }

  #listFor(target) {
    if (target === 'next-turn') return this.#queue.nextTurn;
    if (target === 'next-step') return this.#queue.nextStep;
    throw new TypeError(`inbox: unknown target ${String(target)}`);
  }

  #locate(messageId) {
    for (const target of ['next-turn', 'next-step']) {
      const index = this.#listFor(target).findIndex((item) => item.id === messageId);
      if (index >= 0) return { target, index };
    }
    return null;
  }

  #clearInbox(canceled) {
    const removed = [...this.#queue.nextTurn, ...this.#queue.nextStep];
    this.#queue.nextTurn.length = 0;
    this.#queue.nextStep.length = 0;
    if (canceled && this.#announced && removed.length > 0) {
      try {
        this.#session.append('agent/inbox/spliced', {
          target: 'next-turn',
          start: 0,
          removedCount: removed.length,
          inserted: [],
          outcome: 'canceled',
        });
      } catch (error) {
        this.#lastError = error;
      }
    }
  }

  #claimForStep(step) {
    const claimed = this.#queue.nextStep.splice(0, this.#queue.nextStep.length);
    if (step === 1) claimed.push(...this.#queue.nextTurn.splice(0, 1));
    return claimed;
  }

  #hasPending() {
    return this.#queue.nextTurn.length > 0 || this.#queue.nextStep.length > 0;
  }

  #initialSelection() {
    const provider = readStringOption(this.#options?.provider);
    const model = readStringOption(this.#options?.model);
    if (provider === undefined || model === undefined) return undefined;
    return { provider, model };
  }

  #select(selection) {
    if (selection === null || typeof selection !== 'object') {
      throw new TypeError(`${PREFIX}: model.select requires a selection object`);
    }
    if (typeof selection.provider !== 'string' || selection.provider.length === 0) {
      throw new TypeError(`${PREFIX}: model.select requires a non-empty provider`);
    }
    if (typeof selection.model !== 'string' || selection.model.length === 0) {
      throw new TypeError(`${PREFIX}: model.select requires a non-empty model`);
    }
    this.#selection = {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    };
  }

  #offset() {
    const configured = this.#config?.timeZoneOffsetMinutes;
    if (Number.isInteger(configured) && configured >= -840 && configured <= 840) return configured;
    return -new Date().getTimezoneOffset();
  }

  #isIdle() {
    return this.#driver === null
      && !this.#wakeScheduled
      && !this.#forceTurn
      && this.#maintenance === 0
      && !this.#wakePending;
  }

  #settleIdle() {
    if (!this.#isIdle()) return;
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /* -------------------------- lifecycle -------------------------- */

  async _dispose() {
    if (this.#disposing !== null) return this.#disposing;
    this.#disposing = (async () => {
      this.#disposed = true;
      this.#sealed = true;
      this.#cancelCause = { kind: 'disposed' };
      this.#clearInbox(false);
      this.#wakePending = false;
      this.#forceTurn = false;
      this.#wakeScheduled = false;
      if (this.#controller !== null) this.#controller.abort();
      if (this.#maintenanceController !== null) this.#maintenanceController.abort();
      const driver = this.#driver;
      if (driver !== null) await driver.catch(() => {});
      this.#settleIdle();
      this.#saveThread();
      if (this.#scope !== null) await this.#scope.dispose();
    })();
    return this.#disposing;
  }

  _markAnnounced() {
    this.#announced = true;
  }

  _seedHistory(snapshot) {
    if (snapshot === null || typeof snapshot !== 'object') {
      throw new TypeError(`${PREFIX}: checkpoint must be an object`);
    }
    if (Array.isArray(snapshot.history)) this.#history = snapshot.history.slice();
    if (Number.isInteger(snapshot.lastTurn) && snapshot.lastTurn >= 0) this.#lastTurn = snapshot.lastTurn;
    if (snapshot.state !== null && typeof snapshot.state === 'object') {
      this.#state = {
        ...this.#state,
        ...snapshot.state,
        painHistory: Array.isArray(snapshot.state.painHistory) ? [...snapshot.state.painHistory] : [],
        completedExercises: Array.isArray(snapshot.state.completedExercises) ? [...snapshot.state.completedExercises] : [],
        complicationFlags: Array.isArray(snapshot.state.complicationFlags) ? [...snapshot.state.complicationFlags] : [],
      };
    }
    if (Array.isArray(snapshot.utterances)) this.#utterances = snapshot.utterances.slice(-50);
  }

  #saveThread() {
    try {
      this.#checkpointer.save(this.#session.id, {
        history: this.#history,
        lastTurn: this.#lastTurn,
        state: this.#state,
        utterances: this.#utterances.slice(-50),
      });
    } catch (error) {
      this.#lastError = error;
    }
  }

  /* --------------------------- inbox ----------------------------- */

  followup(input) {
    this.#assertLive('followup');
    this.#queue.nextTurn.push(assertUserMessage(input, 'followup'));
    this.#wake();
  }

  steer(input) {
    this.#assertLive('steer');
    this.#queue.nextStep.push(assertUserMessage(input, 'steer'));
    this.#wake();
  }

  inject(input) {
    this.#assertLive('inject');
    this.#queue.nextStep.push(assertUserMessage(input, 'inject'));
  }

  send(message, target, wakeup) {
    this.#assertLive('send');
    const accepted = assertUserMessage(message, 'send');
    this.#listFor(target).push(accepted);
    if (wakeup === true) this.#wake();
  }

  cancel(cause = { kind: 'user' }, options = {}) {
    this.#cancelCause = cause;
    if (options.keepInbox !== true) this.#clearInbox(true);
    this.#wakePending = false;
    this.#forceTurn = false;
    this.#wakeScheduled = false;
    if (this.#controller !== null) this.#controller.abort();
    this.#settleIdle();
  }

  whenIdle() {
    if (this.#isIdle()) return Promise.resolve();
    return new Promise((resolve) => { this.#idleWaiters.push(resolve); });
  }

  runMaintenance(job) {
    if (this.#disposed) return Promise.reject(new Error(`agent "${this.id}" is disposed`));
    if (this.#driver !== null || this.#maintenance > 0) {
      return Promise.reject(new Error(`agent "${this.id}" already has active work`));
    }
    this.#maintenance += 1;
    const controller = new AbortController();
    this.#maintenanceController = controller;
    const work = (async () => {
      try {
        return await job?.(controller.signal);
      } finally {
        this.#maintenanceController = null;
        this.#maintenance -= 1;
        if (!this.#disposed && this.#wakePending) {
          this.#wakePending = false;
          this.#wake();
        }
        this.#settleIdle();
      }
    })();
    return work;
  }

  #assertLive(where) {
    if (this.#disposed) throw new Error(`${PREFIX}: ${where} on a disposed agent`);
  }

  /* ---------------------------- wake ----------------------------- */

  #wakeMaybe() {
    if (this.#hasPending() && this.#driver === null) this.#wake();
  }

  #wake() {
    if (this.#disposed) return;
    if (this.#maintenance > 0) {
      this.#wakePending = true;
      return;
    }
    if (this.#driver !== null) return;
    this.#scheduleKick(true);
  }

  #scheduleKick(force) {
    if (force === true) this.#forceTurn = true;
    if (this.#wakeScheduled) return;
    this.#wakeScheduled = true;
    queueMicrotask(() => {
      try {
        this.#kickOnce();
      } catch (error) {
        this.#lastError = error;
      }
    });
  }

  #kickOnce() {
    this.#wakeScheduled = false;
    if (this.#disposed) {
      this.#forceTurn = false;
      this.#settleIdle();
      return;
    }
    if (this.#maintenance > 0) {
      this.#wakePending = true;
      return;
    }
    if (this.#driver !== null) {
      this.#forceTurn = false;
      return;
    }
    const force = this.#forceTurn;
    this.#forceTurn = false;
    if (!force && !this.#hasPending()) {
      this.#settleIdle();
      return;
    }
    this.#startDriver(force);
  }

  #startDriver(force) {
    if (this.#driver !== null || this.#disposed) return;
    this.#driver = this.#drive(force);
  }

  async #drive(force) {
    let first = force === true;
    try {
      while (!this.#disposed) {
        if (!first && !this.#hasPending()) break;
        first = false;
        await this.#runTurn();
      }
    } catch (error) {
      this.#lastError = error;
    } finally {
      this.#driver = null;
      if (!this.#disposed && this.#maintenance === 0 && this.#hasPending() && !this.#wakeScheduled) {
        this.#scheduleKick(false);
      }
      this.#settleIdle();
    }
  }

  /* ---------------------------- turn ----------------------------- */

  #admitUserMessage(message, where) {
    assertUserMessage(message, where);
    this.#session.append('user/message', message, { surfaceOp: 'append' });
    this.#history.push(message);
  }

  async #runTurn() {
    const turn = this.#lastTurn + 1;
    this.#lastTurn = turn;
    this.#cancelCause = null;
    this.#turnAssessment = null;
    this.#turnObservation = null;
    this.#session.append('turn/start', { turn });
    const controller = new AbortController();
    this.#controller = controller;
    const signal = controller.signal;
    let reason = null;
    let sawMaxTokens = false;
    try {
      for (let step = 1; ; step += 1) {
        signal.throwIfAborted();
        const outcome = await this.#runStep(turn, step, signal);
        if (outcome.maxTokens) sawMaxTokens = true;
        if (outcome.finished) {
          reason = sawMaxTokens ? { kind: 'max-tokens' } : { kind: 'completed' };
          break;
        }
      }
      if (this.#turnAssessment !== null) {
        this.#commitState(this.#turnAssessment, this.#turnObservation);
      }
    } catch (error) {
      if (signal.aborted) {
        reason = { kind: 'aborted', reason: this.#cancelCause ?? { kind: 'user' } };
      } else if (error !== null && typeof error === 'object' && error.turnFailure !== undefined) {
        reason = { kind: 'error', error: error.turnFailure };
      } else {
        reason = { kind: 'error', error: { message: errorMessage(error), code: 'UNKNOWN' } };
      }
      this.#lastError = error;
    } finally {
      try {
        this.#session.append('turn/end', { turn, reason: reason ?? { kind: 'completed' } });
      } catch (error) {
        this.#lastError = error;
      }
      this.#controller = null;
      this.#saveThread();
    }
  }

  #assess(claimed) {
    const utterance = claimed.map(messageText).join('\n');
    const parsed = parseUtterance(utterance);
    const state = this.#state;
    const nrs = parsed.nrs ?? (typeof state.nrs === 'number' ? state.nrs : null);
    const daysSinceInjury = parsed.daysSinceInjury ?? (typeof state.daysSinceInjury === 'number' ? state.daysSinceInjury : null);
    const phase = parsed.phase ?? state.phase ?? 'early_mobilization';
    const history = Array.isArray(state.painHistory) ? state.painHistory.map((entry) => entry.nrs) : [];
    if (typeof nrs === 'number') history.push(nrs);
    let trajectory = state.painTrajectory ?? 'stable';
    if (history.length >= 2) {
      const prev = history[history.length - 2];
      const current = history[history.length - 1];
      trajectory = current > prev ? 'worsening' : current < prev ? 'improving' : 'stable';
    } else if (typeof nrs === 'number' && typeof state.nrs === 'number') {
      trajectory = nrs > state.nrs ? 'worsening' : nrs < state.nrs ? 'improving' : 'stable';
    }
    const priorPainFree = state.priorPainFree === true
      || containsAny(normalizeText(utterance), PAIN_FREE_LEXICON) !== null;
    const escalation = evaluateEscalation({
      nrs,
      painTrajectory: trajectory,
      daysSinceInjury,
      phase,
      utterance,
      priorPainFree,
    });
    return {
      context: { nrs, daysSinceInjury, phase, trajectory, utterance, priorPainFree },
      escalation,
    };
  }

  #commitState(assessment, observation) {
    const { context, escalation } = assessment;
    let next = advanceState(this.#state, {
      nrs: context.nrs ?? undefined,
      daysSinceInjury: context.daysSinceInjury ?? undefined,
      escalation,
      observation,
    });
    next = {
      ...next,
      nrs: context.nrs ?? this.#state.nrs ?? null,
      phase: context.phase,
      painTrajectory: context.trajectory,
      priorPainFree: context.priorPainFree === true,
    };
    this.#state = next;
    this.#utterances.push(context.utterance);
    if (this.#utterances.length > 50) this.#utterances.splice(0, this.#utterances.length - 50);
    this.#saveThread();
  }

  async #runStep(turn, step, signal) {
    const claimed = this.#claimForStep(step);
    if (step === 1 && claimed.length === 0) {
      return { finished: true, maxTokens: false };
    }
    const selection = this.#selection;
    if (selection === undefined) {
      throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`);
    }
    const toolSet = await this.#ctx.tools.resolve({ agent: this, modelSelection: selection, signal });
    let opened = false;
    try {
      signal.throwIfAborted();
      const assembly = await this.#ctx.systemPrompt.assemble({
        agent: this,
        scope: this,
        modelSelection: selection,
        toolSet,
        signal,
      });
      signal.throwIfAborted();
      this.#session.append('step/start', { turn, step });
      opened = true;
      const hostPrompt = renderAssembledPrompt(assembly);
      const basePrompt = hostPrompt.length > 0
        ? `${FRACTURE_SYSTEM_PROMPT}\n\n${hostPrompt}`
        : FRACTURE_SYSTEM_PROMPT;
      const systemText = buildSystemPrompt(basePrompt, new Date(), this.#offset());
      const systemMessage = {
        id: randomUUID(),
        role: 'system',
        content: [textResult(systemText)],
        source: { kind: 'system-prompt' },
      };
      this.#session.append('system/message', { turn, step, message: systemMessage }, { surfaceOp: 'append' });
      for (const message of claimed) this.#admitUserMessage(message, 'step');
      if (step === 1) this.#turnAssessment = this.#assess(claimed);

      const request = {
        provider: selection.provider,
        model: selection.model,
        messages: [systemMessage, ...this.#history],
        signal,
        sessionId: this.#session.id,
      };
      const tools = Array.isArray(assembly.tools) && assembly.tools.length > 0
        ? assembly.tools
        : this.#ctx.tools.schemas(this, toolSet);
      if (Array.isArray(tools) && tools.length > 0) request.tools = [...tools];
      const maxTokens = readIntegerOption(this.#options?.maxTokens);
      if (maxTokens !== undefined) request.maxTokens = maxTokens;

      // The native loop logs the envelope every request was built under. The
      // deterministic integration probe and session replay both require this
      // native event; appending it here keeps request/header and the actual
      // llm.stream request in lockstep.
      this.#session.append('request/header', {
        header: {
          config: {
            provider: selection.provider,
            model: selection.model,
            ...(maxTokens === undefined ? {} : { maxTokens }),
          },
          ...(Array.isArray(request.tools) && request.tools.length > 0 ? { tools: request.tools } : {}),
        },
        reason: this.#requestHeaderLogged ? 'series' : 'initial',
        ...(this.#requestHeaderLogged ? {} : { startsSeries: true }),
      });
      this.#requestHeaderLogged = true;

      const response = await this.#requestModel(request, signal);

      // Deterministic gate: after a real model request, before its tool call runs.
      if (step === 1 && this.#turnAssessment.escalation.escalate) {
        const text = buildEscalationResponse(this.#turnAssessment.escalation);
        const message = {
          id: randomUUID(),
          role: 'assistant',
          content: [textResult(text)],
          source: { kind: 'model', provider: 'fractureagent-gate', model: 'deterministic-policy' },
        };
        this.#session.append('assistant/message', {
          turn,
          step,
          message,
          stream: [],
        }, { surfaceOp: 'append' });
        this.#history.push(message);
        this.#saveThread();
        return { finished: true, maxTokens: false };
      }

      this.#session.append('assistant/message', {
        turn,
        step,
        message: response.message,
        stream: [],
        ...(response.usage === undefined ? {} : { usage: response.usage }),
      }, { surfaceOp: 'append' });
      this.#history.push(response.message);
      this.#saveThread();

      const maxed = response.finish?.kind === 'max-tokens';
      const toolCalls = collectToolCalls(response.message);
      if (toolCalls.length === 0) {
        return { finished: true, maxTokens: maxed };
      }

      const batch = await this.#ctx.tools.execute({
        calls: toolCalls,
        signal,
        agent: this,
        toolSet,
        log: { turn, step },
      });
      for (const item of batch.results) {
        const result = item.result;
        const observed = Array.isArray(result.content) ? result.content : [];
        // The envelope block is required by the host's replay/check projection;
        // the canonical text blocks stay first so model adapters can project them.
        this.#history.push({
          id: randomUUID(),
          role: 'tool',
          source: { kind: 'tool', callId: item.callId },
          toolCallId: item.callId,
          content: [
            ...observed,
            {
              type: 'tool-result',
              toolCallId: item.callId,
              content: observed,
              isError: result.isError === true,
            },
          ],
          isError: result.isError === true,
        });
      }
      this.#turnObservation = {
        tool: toolCalls[0].name,
        ok: batch.results.length > 0 && batch.results[0].result?.isError !== true,
      };
      for (const contextMessage of batch.additionalContexts ?? []) {
        try {
          this.#queue.nextStep.push(assertUserMessage(contextMessage, 'tool context'));
        } catch (error) {
          this.#lastError = error;
        }
      }
      this.#saveThread();
      return { finished: batch.concluded === true, maxTokens: maxed };
    } finally {
      if (opened) {
        try {
          this.#session.append('step/end', { turn, step });
        } catch (error) {
          this.#lastError = error;
        }
      }
      toolSet.dispose();
    }
  }

  /* --------------------------- model ----------------------------- */

  async #requestModel(request, signal) {
    const blocks = new Map();
    let finish;
    let usage;
    const stream = this.#ctx.llm.stream(request);
    for await (const chunk of stream) {
      if (signal.aborted) break;
      if (chunk === null || typeof chunk !== 'object' || typeof chunk.type !== 'string') {
        throw new TypeError(`${PREFIX}: llm stream emitted a non-chunk value`);
      }
      switch (chunk.type) {
        case 'block-start': {
          blocks.set(chunk.index, { type: chunk.blockType });
          break;
        }
        case 'text-delta': {
          const block = this.#ensureBlock(blocks, chunk.index, 'text');
          block.text = (typeof block.text === 'string' ? block.text : '') + String(chunk.text ?? '');
          break;
        }
        case 'reasoning-delta': {
          const block = this.#ensureBlock(blocks, chunk.index, 'reasoning');
          block.text = (typeof block.text === 'string' ? block.text : '') + String(chunk.text ?? '');
          break;
        }
        case 'tool-call-delta': {
          const block = this.#ensureBlock(blocks, chunk.index, 'tool-call');
          if (typeof chunk.id === 'string' && chunk.id.length > 0) block.id = chunk.id;
          if (typeof chunk.name === 'string' && chunk.name.length > 0) block.name = chunk.name;
          block.arguments = (typeof block.arguments === 'string' ? block.arguments : '') + String(chunk.argumentsDelta ?? '');
          break;
        }
        case 'block-end': {
          if (chunk.block !== null && typeof chunk.block === 'object') blocks.set(chunk.index, chunk.block);
          break;
        }
        case 'usage': {
          usage = chunk.usage;
          break;
        }
        case 'finish': {
          finish = chunk.reason;
          break;
        }
        default:
          break;
      }
    }
    if (signal.aborted) {
      const error = new Error(`${PREFIX}: turn aborted`);
      error.aborted = true;
      throw error;
    }
    if (finish !== null && typeof finish === 'object' && finish.kind === 'error') {
      const failure = finish.failure !== null && typeof finish.failure === 'object'
        ? {
          message: typeof finish.failure.message === 'string' ? finish.failure.message : 'model request failed',
          code: typeof finish.failure.code === 'string' ? finish.failure.code : 'UNKNOWN',
        }
        : { message: 'model request failed', code: 'UNKNOWN' };
      const error = new Error(failure.message);
      error.turnFailure = failure;
      throw error;
    }
    const indexes = [...blocks.keys()].filter((index) => typeof index === 'number').sort((a, b) => a - b);
    const content = indexes.map((index) => normalizeBlock(blocks.get(index), index));
    return {
      message: {
        id: randomUUID(),
        role: 'assistant',
        content,
        source: { kind: 'model', provider: request.provider, model: request.model },
      },
      ...(usage === undefined ? {} : { usage }),
      ...(finish === undefined ? {} : { finish }),
    };
  }

  #ensureBlock(blocks, index, type) {
    const existing = blocks.get(index);
    if (existing !== undefined) return existing;
    const created = { type };
    blocks.set(index, created);
    return created;
  }
}

/* ------------------------------------------------------------------ *
 * In-memory checkpoint store (survives one plugin lifetime)
 * ------------------------------------------------------------------ */

function createCheckpointer() {
  const store = new Map();
  return {
    save(threadId, snapshot) {
      store.set(threadId, snapshot);
    },
    load(threadId) {
      return store.get(threadId);
    },
    has(threadId) {
      return store.has(threadId);
    },
    delete(threadId) {
      return store.delete(threadId);
    },
  };
}

/* ------------------------------------------------------------------ *
 * Plugin entry
 * ------------------------------------------------------------------ */

function requireService(ctx, property, methods) {
  const service = ctx[property];
  if (service === null || typeof service !== 'object') {
    throw new Error(`${PREFIX}: ctx.${property} is required`);
  }
  for (const method of methods) {
    if (typeof service[method] !== 'function') {
      throw new Error(`${PREFIX}: ctx.${property}.${method} is required`);
    }
  }
  return service;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object' || ctx.agents === undefined || typeof ctx.agents.setFactory !== 'function') {
    throw new Error(`${PREFIX}: ctx.agents.setFactory is required`);
  }
  const sessions = requireService(ctx, 'sessions', ['prepare', 'enter', 'announce']);
  requireService(ctx, 'llm', ['stream']);
  requireService(ctx, 'tools', ['register', 'resolve', 'execute', 'definitions', 'schemas']);
  requireService(ctx, 'systemPrompt', ['assemble']);
  if (typeof config.timeZoneOffsetMinutes !== 'undefined' &&
      (!Number.isInteger(config.timeZoneOffsetMinutes) ||
       config.timeZoneOffsetMinutes < -840 || config.timeZoneOffsetMinutes > 840)) {
    throw new RangeError(`${PREFIX}: timeZoneOffsetMinutes must be an integer in [-840, 840]`);
  }

  for (const definition of TOOL_DEFINITIONS) {
    ctx.effect(() => ctx.tools.register(definition));
  }

  const checkpointer = createCheckpointer();

  const spawn = async (ownerCtx, options, source) => {
    const sessionId = typeof options.sessionId === 'string'
      ? options.sessionId
      : (typeof options.resumeSessionId === 'string' ? options.resumeSessionId : undefined);
    if (sessionId === undefined || sessionId.length === 0) {
      throw new TypeError(`${PREFIX}: a non-empty sessionId is required`);
    }
    const callerMeta = options.meta !== null && typeof options.meta === 'object' ? options.meta : {};
    const meta = typeof callerMeta.cwd === 'string' && callerMeta.cwd.length > 0
      ? callerMeta
      : { ...callerMeta, cwd: process.cwd() };
    const agentOptions = options.agentOptions !== null && typeof options.agentOptions === 'object'
      ? options.agentOptions
      : {};
    const session = sessions.prepare(sessionId, { meta });
    let storedHandle = null;
    let persistence;
    try {
      persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined;
    } catch {
      persistence = undefined;
    }
    if (source !== 'resume' && persistence !== null && persistence !== undefined &&
        typeof persistence.create === 'function') {
      // Publish the durable identity before session/created so the native
      // session-query corpus can replay this session. Events appended after
      // announce are routed to this write handle by the persistence backend.
      storedHandle = await persistence.create(session.header, {
        inheritedEventCount: session.inheritedEventCount,
      });
    }
    const detachSession = sessions.enter(session);
    let agent = null;
    let detachAgent = null;
    let disposePromise = null;
    const dispose = () => {
      if (disposePromise !== null) return disposePromise;
      disposePromise = (async () => {
        try {
          if (agent !== null) await agent._dispose();
        } finally {
          if (storedHandle !== null) {
            try { await storedHandle.close(); } catch { /* backend already closed */ } finally { storedHandle = null; }
          }
          if (detachAgent !== null) {
            try { detachAgent(); } finally { detachAgent = null; }
          }
          try { detachSession(); } finally { /* session detach is best effort */ }
        }
      })();
      return disposePromise;
    };
    try {
      agent = new FractureAgent({
        pluginCtx: ctx,
        session,
        options: agentOptions,
        checkpointer,
        config,
      });
      if (source === 'resume') {
        const restored = checkpointer.load(sessionId);
        if (restored !== undefined) agent._seedHistory(restored);
      }
      sessions.announce(session);
      agent._markAnnounced();
      const setupCommit = await options.setup?.(agent.ctx, agent);
      setupCommit?.commit();
      detachAgent = ctx.agents.enter(agent);
      await ctx.agents.announce(agent, source, options.signal);
    } catch (error) {
      await dispose().catch(() => {});
      throw error;
    }
    if (typeof ownerCtx.effect === 'function') {
      ownerCtx.effect(() => () => {
        void dispose().catch((error) => {
          try {
            ctx.logger?.warn?.(`${PREFIX}: agent "${sessionId}" dispose failed: ${errorMessage(error)}`);
          } catch { /* logging is best effort */ }
        });
      });
    }
    return { agent, dispose };
  };

  const factory = {
    async createAgent(ownerCtx, options = {}) {
      return spawn(ownerCtx, options, 'startup');
    },
    async resume(ownerCtx, options = {}) {
      return spawn(ownerCtx, options, 'resume');
    },
  };
  ctx.effect(() => ctx.agents.setFactory(factory));
  return { checkpointer, factory };
}