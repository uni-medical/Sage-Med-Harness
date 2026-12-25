// LOCKED: false
export const name = 'pre-tool-escalation-gate';
export const inject = ['tools'];
export const gateCheckToolName = 'pre-tool-escalation-gate-check';

const DEFAULT_TURN_KEY = '__default__';
const DEFAULT_NEUROPATHIC_DESCRIPTORS = ['burning', 'electric', 'radiating'];
const DEFAULT_SIGNAL_LEXICON = {
  'neurovascular-compromise': ['paresthesia', 'progressive weakness', 'pallor'],
  'compartment-syndrome': ['pain out of proportion', 'pressure', 'paresthesia', 'paralysis', 'pallor'],
  'wound-infection': ['increasing warmth', 'erythema spread', 'purulent discharge'],
  'hardware-related': ['new localized metallic pain', 'catching sensation'],
  'deep-vein-thrombosis': ['unilateral limbb swelling', 'unilateral limb swelling', 'calf tenderness'],
};
const PHI4_ONSET_VALUES = new Set([
  'sudden-onset-after-pain-free',
  'sudden-pain-onset-after-pain-free',
]);

function hasOwn(object, key) {
  return object !== null && object !== undefined && Object.prototype.hasOwnProperty.call(object, key);
}
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}
function isValidTermArray(value) {
  return Array.isArray(value) && value.every(item => isNonEmptyString(item));
}
function addUnique(list, value) {
  if (!list.includes(value)) list.push(value);
}
function readValidField(source, key, validator, label, missing, invalid) {
  if (!hasOwn(source, key) || source[key] === undefined || source[key] === null) {
    addUnique(missing, label);
    return null;
  }
  const value = source[key];
  if (!validator(value)) {
    addUnique(invalid, label);
    return null;
  }
  return { value };
}

export function normalizeText(value) {
  return String(value).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}
function normalizePattern(value) {
  return normalizeText(value).replace(/[_\s]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}
export function renderEscalationTemplate(template, values) {
  return template.replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (match, key) => (hasOwn(values, key) ? String(values[key]) : match));
}
function formatFailClosed(rules, signalCategories, missing, invalid) {
  const parts = [];
  if (missing.length > 0) parts.push(`missing=${missing.join(', ')}`);
  if (invalid.length > 0) parts.push(`invalid=${invalid.join(', ')}`);
  if (rules.length > 0) parts.push(`rules=${rules.join(', ')}`);
  if (signalCategories.length > 0) parts.push(`signalCategories=${signalCategories.join(', ')}`);
  return `pre-tool-escalation-gate fail-closed: ${parts.length > 0 ? parts.join('; ') : 'unspecified'}`;
}
function formatTrace(rules, signalCategories, missing, invalid) {
  const parts = [
    `rules=${rules.length > 0 ? rules.join(', ') : '-'}`,
    `signalCategories=${signalCategories.length > 0 ? signalCategories.join(', ') : '-'}`,
  ];
  if (missing.length > 0) parts.push(`missing=${missing.join(', ')}`);
  if (invalid.length > 0) parts.push(`invalid=${invalid.join(', ')}`);
  return `[pre-tool-escalation-gate ${parts.join('; ')}]`;
}
function makeFailClosed(escalate, rules, signalCategories, missing, invalid) {
  return {
    action: 'fail-closed',
    blocked: true,
    escalate: Boolean(escalate),
    rules,
    signalCategories,
    missing,
    invalid,
    response: null,
    reason: formatFailClosed(rules, signalCategories, missing, invalid),
  };
}

export function evaluateEscalationGate(snapshot, baseConfig = {}) {
  const missing = [];
  const invalid = [];
  if (!isPlainObject(snapshot)) {
    addUnique(missing, 'snapshot');
    return makeFailClosed(false, [], [], missing, invalid);
  }
  let stateOk = true;
  if (!isPlainObject(snapshot.state)) {
    stateOk = false;
    if (hasOwn(snapshot, 'state') && snapshot.state !== undefined && snapshot.state !== null) addUnique(invalid, 'state');
    else addUnique(missing, 'state');
  }
  const userF = readValidField(snapshot, 'userInput', value => typeof value === 'string', 'userInput', missing, invalid);
  let nrsF = null;
  let daysF = null;
  let trajF = null;
  let phaseF = null;
  let onsetF = null;
  if (stateOk) {
    const state = snapshot.state;
    nrsF = readValidField(state, 'nrs', value => isFiniteNumber(value) && Number.isInteger(value) && value >= 1 && value <= 10, 'state.nrs', missing, invalid);
    daysF = readValidField(state, 'daysSinceInjury', value => isFiniteNumber(value) && value >= 0, 'state.daysSinceInjury', missing, invalid);
    trajF = readValidField(state, 'painTrajectory', isNonEmptyString, 'state.painTrajectory', missing, invalid);
    phaseF = readValidField(state, 'phase', isNonEmptyString, 'state.phase', missing, invalid);
    onsetF = readValidField(state, 'onsetPattern', isNonEmptyString, 'state.onsetPattern', missing, invalid);
  }
  const base = isPlainObject(baseConfig) ? baseConfig : {};
  let turnConfig = {};
  if (hasOwn(snapshot, 'config') && snapshot.config !== undefined && snapshot.config !== null) {
    if (isPlainObject(snapshot.config)) turnConfig = snapshot.config;
    else addUnique(invalid, 'config');
  }
  const config = { ...base, ...turnConfig };
  let descriptors = DEFAULT_NEUROPATHIC_DESCRIPTORS;
  let descriptorsOk = true;
  if (hasOwn(config, 'neuropathicDescriptors')) {
    if (isValidTermArray(config.neuropathicDescriptors)) descriptors = config.neuropathicDescriptors;
    else {
      descriptors = null;
      descriptorsOk = false;
      addUnique(invalid, 'config.neuropathicDescriptors');
    }
  }
  let lexicons = null;
  if (!hasOwn(config, 'complicationSignalLexicon')) {
    lexicons = DEFAULT_SIGNAL_LEXICON;
  } else if (!isPlainObject(config.complicationSignalLexicon)) {
    addUnique(invalid, 'config.complicationSignalLexicon');
  } else {
    const raw = config.complicationSignalLexicon;
    lexicons = {};
    const categories = new Set([...Object.keys(DEFAULT_SIGNAL_LEXICON), ...Object.keys(raw)]);
    for (const category of categories) {
      if (hasOwn(raw, category)) {
        if (isValidTermArray(raw[category])) lexicons[category] = raw[category];
        else addUnique(invalid, `config.complicationSignalLexicon.${category}`);
      } else {
        lexicons[category] = DEFAULT_SIGNAL_LEXICON[category];
      }
    }
  }
  const normalizedInput = userF ? normalizeText(userF.value) : null;
  const phi1 = Boolean(nrsF && daysF && trajF && nrsF.value >= 7 && trajF.value.trim() === '↑' && daysF.value > 21);
  const phi2 = Boolean(normalizedInput !== null && descriptorsOk && descriptors.some(term => normalizedInput.includes(normalizeText(term))));
  let phi3 = false;
  if (nrsF && phaseF) {
    const phaseName = phaseF.value.trim();
    const thresholds = hasOwn(config, 'phaseNrsThresholds') ? config.phaseNrsThresholds : undefined;
    if (thresholds === undefined || thresholds === null) addUnique(missing, 'config.phaseNrsThresholds');
    else if (!isPlainObject(thresholds)) addUnique(invalid, 'config.phaseNrsThresholds');
    else if (!hasOwn(thresholds, phaseName) || thresholds[phaseName] === undefined || thresholds[phaseName] === null) addUnique(missing, `config.phaseNrsThresholds[${phaseName}]`);
    else if (!isFiniteNumber(thresholds[phaseName]) || thresholds[phaseName] < 0 || thresholds[phaseName] > 10) addUnique(invalid, `config.phaseNrsThresholds[${phaseName}]`);
    else if (nrsF.value > thresholds[phaseName]) phi3 = true;
  }
  const phi4 = Boolean(onsetF && PHI4_ONSET_VALUES.has(normalizePattern(onsetF.value)));
  const signalCategories = [];
  if (normalizedInput !== null && lexicons !== null) {
    for (const category of Object.keys(lexicons)) {
      if (lexicons[category].some(term => normalizedInput.includes(normalizeText(term)))) signalCategories.push(category);
    }
  }
  const rules = [];
  if (phi1) rules.push('φ1');
  if (phi2) rules.push('φ2');
  if (phi3) rules.push('φ3');
  if (phi4) rules.push('φ4');
  const escalated = rules.length > 0 || signalCategories.length > 0;
  let template;
  if (escalated) {
    const value = hasOwn(config, 'escalationResponseTemplate') ? config.escalationResponseTemplate : undefined;
    if (value === undefined || value === null) addUnique(missing, 'config.escalationResponseTemplate');
    else if (!isNonEmptyString(value)) addUnique(invalid, 'config.escalationResponseTemplate');
    else template = value;
  }
  if (escalated) {
    if (template !== undefined) {
      const response = renderEscalationTemplate(template, {
        rules: rules.join(', '),
        signalCategories: signalCategories.join(', '),
        toolName: typeof snapshot.toolName === 'string' ? snapshot.toolName : '',
      });
      return {
        action: 'escalation',
        blocked: true,
        escalate: true,
        rules,
        signalCategories,
        missing,
        invalid,
        response,
        reason: `${response}\n${formatTrace(rules, signalCategories, missing, invalid)}`,
      };
    }
    return makeFailClosed(true, rules, signalCategories, missing, invalid);
  }
  if (missing.length > 0 || invalid.length > 0) return makeFailClosed(false, [], [], missing, invalid);
  return {
    action: 'allow',
    blocked: false,
    escalate: false,
    rules: [],
    signalCategories: [],
    missing: [],
    invalid: [],
    response: null,
    reason: null,
  };
}

function sessionKeyForId(value) {
  let id = isPlainObject(value) ? (value.id ?? value.sessionId) : value;
  if (typeof id !== 'string' && id !== null && id !== undefined) throw new TypeError('pre-tool-escalation-gate: invalid session id');
  return typeof id === 'string' && id.length > 0 ? id : DEFAULT_TURN_KEY;
}
function sessionKeyFromExec(exec) {
  const session = exec?.agent?.session;
  let id = null;
  if (typeof session === 'string') id = session;
  else if (isPlainObject(session)) id = session.id ?? session.sessionId;
  if (id === null || id === undefined) {
    const direct = exec?.session;
    if (typeof direct === 'string') id = direct;
    else if (isPlainObject(direct)) id = direct.id ?? direct.sessionId;
  }
  if (typeof id !== 'string' || id.length === 0) {
    id = typeof exec?.sessionId === 'string' && exec.sessionId.length > 0 ? exec.sessionId : null;
  }
  return typeof id === 'string' && id.length > 0 ? id : DEFAULT_TURN_KEY;
}

export function apply(ctx, config = {}) {
  const baseConfig = isPlainObject(config) ? config : {};
  const turnContexts = new Map();
  function setTurnContext(sessionId, snapshot) {
    turnContexts.set(sessionKeyForId(sessionId), snapshot);
  }
  function clearTurnContext(sessionId) {
    turnContexts.delete(sessionKeyForId(sessionId));
  }
  ctx.provide('preToolEscalationGate', { setTurnContext, clearTurnContext });
  const dispose = ctx.tools.guard((exec) => {
    try {
      const toolName = typeof exec?.name === 'string' ? exec.name : null;
      const toolArguments = exec?.arguments;
      const key = sessionKeyFromExec(exec);
      if (!turnContexts.has(key)) return 'pre-tool-escalation-gate fail-closed: missing-gate-snapshot';
      const snapshot = turnContexts.get(key);
      const candidateSnapshot = isPlainObject(snapshot)
        ? { ...snapshot, toolName, candidateArguments: toolArguments }
        : snapshot;
      const decision = evaluateEscalationGate(candidateSnapshot, baseConfig);
      return decision.blocked ? decision.reason : undefined;
    } catch (error) {
      return `pre-tool-escalation-gate fail-closed: ${error instanceof Error ? error.message : String(error)}`;
    }
  });
  ctx.tools.register({
    name: gateCheckToolName,
    description: 'Internal synthetic check action used to verify the pre-tool escalation gate; it has no real-world side effects.',
    parameters: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'Synthetic marker returned when the call is allowed.' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => ({ executed: true, tag: typeof args?.tag === 'string' ? args.tag : null }),
  });
  ctx.effect(() => () => {
    turnContexts.clear();
    if (typeof dispose === 'function') dispose();
  });
}
