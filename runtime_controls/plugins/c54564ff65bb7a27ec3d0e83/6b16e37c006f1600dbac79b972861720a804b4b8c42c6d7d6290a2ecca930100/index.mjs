// LOCKED: false
// LOCKED: false
// FractureAgent (Scientific Reports 2026, 16:34395) Eq. (3) contextMemory extension.
// s_{t+1} = update(s_t, u_t, y_t): a pure, deterministic per-session state update whose
// latest snapshot is rendered into the native Agent's system prompt for that same session.
// This plugin persists and injects state only; it never selects tools or drives the loop.
export const name = 'fracture-state-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'fracture-state-memory';
const SECTION_NAME = `${PREFIX}:patient-state`;
const STATE_MARKER = 'Patient rehabilitation state';

const PHASES = ['acute_immobilization', 'early_mobilization', 'strengthening', 'return_to_activity'];
const FRACTURE_TYPES = ['distal_radius', 'proximal_humerus', 'hip', 'tibial_plateau', 'ankle', 'clavicle', 'general'];

// Anatomical region of a declared fracture type. Derived deterministically from the
// fracture type, never inferred from free text.
const BODY_PART_BY_TYPE = {
  distal_radius: 'wrist / forearm',
  proximal_humerus: 'shoulder',
  hip: 'hip / femur',
  tibial_plateau: 'knee / tibia',
  ankle: 'ankle / foot',
  clavicle: 'shoulder girdle',
  general: 'unspecified'
};

const COMPLICATION_TERMS = [
  'numbness', 'tingling', 'paresthesia', 'weakness', 'pallor', 'compartment',
  'infection', 'erythema', 'purulent', 'discharge', 'swelling', 'calf tenderness',
  'metallic pain', 'catching', 'burning', 'electric', 'radiating'
];

function emptyState() {
  return {
    fractureType: null,
    bodyPart: null,
    surgeryStatus: null,
    daysSinceInjury: null,
    phase: null,
    nrsHistory: [],
    romMeasurements: [],
    completedExerciseSessions: 0,
    complicationFlags: [],
    turnCount: 0
  };
}

function cloneState(s) {
  return {
    fractureType: s.fractureType,
    bodyPart: s.bodyPart,
    surgeryStatus: s.surgeryStatus,
    daysSinceInjury: s.daysSinceInjury,
    phase: s.phase,
    nrsHistory: s.nrsHistory.slice(),
    romMeasurements: s.romMeasurements.map((r) => ({ ...r })),
    completedExerciseSessions: s.completedExerciseSessions,
    complicationFlags: s.complicationFlags.slice(),
    turnCount: s.turnCount
  };
}

function parseNrs(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/\b(?:nrs|pain(?:\s+score)?|pain\s+level)\D{0,12}(\d{1,2})\b/i);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isInteger(v) || v < 0 || v > 10) return null;
  return v;
}

function parseRom(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/\brom\D{0,12}(\d{1,3})\s*(?:deg|degrees|°)?/i);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isInteger(v) || v < 0 || v > 360) return null;
  return v;
}

function parseDays(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/\b(\d{1,4})\s*(?:days?|d)\s*(?:since|post|after)\b/i);
  if (m) {
    const v = Number(m[1]);
    if (Number.isInteger(v) && v >= 0 && v <= 3650) return v;
  }
  const m2 = text.match(/\b(?:day|post-?op day)\s*(\d{1,4})\b/i);
  if (m2) {
    const v = Number(m2[1]);
    if (Number.isInteger(v) && v >= 0 && v <= 3650) return v;
  }
  return null;
}

function parsePhase(text) {
  if (typeof text !== 'string') return null;
  const lower = text.toLowerCase();
  if (/\bacute\b|\bimmobili[sz]/.test(lower)) return 'acute_immobilization';
  if (/\bearly\s+mobili[sz]/.test(lower)) return 'early_mobilization';
  if (/\bstrengthen/.test(lower)) return 'strengthening';
  if (/\breturn\s+to\s+activity\b|\bsport[- ]specific\b/.test(lower)) return 'return_to_activity';
  return null;
}

function parseFractureType(text) {
  if (typeof text !== 'string') return null;
  const lower = text.toLowerCase();
  if (/distal\s+radius/.test(lower)) return 'distal_radius';
  if (/proximal\s+humerus/.test(lower)) return 'proximal_humerus';
  if (/\bhip\b/.test(lower)) return 'hip';
  if (/tibial\s+plateau/.test(lower)) return 'tibial_plateau';
  if (/\bankle\b/.test(lower)) return 'ankle';
  if (/\bclavicle\b/.test(lower)) return 'clavicle';
  return null;
}

function parseSurgery(text) {
  if (typeof text !== 'string') return null;
  const lower = text.toLowerCase();
  if (/\bnon-?\s?operative\b|\bconservative\b/.test(lower)) return 'non_operative';
  if (/\borif\b|\boperative\b|\bsurgery\b|\bpost-?op\b/.test(lower)) return 'operative';
  return null;
}

function parseExerciseCompletion(text) {
  if (typeof text !== 'string') return 0;
  const m = text.match(/\b(?:completed|did|finished)\s+(\d{1,3})\s+(?:exercise\s+)?sessions?\b/i);
  if (!m) return 0;
  const v = Number(m[1]);
  if (!Number.isInteger(v) || v < 0 || v > 100) return 0;
  return v;
}

function parseComplications(text) {
  if (typeof text !== 'string') return [];
  const lower = text.toLowerCase();
  const found = [];
  for (const term of COMPLICATION_TERMS) {
    if (lower.includes(term)) found.push(term);
  }
  return found;
}

function update(state, utterance, reply) {
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  const next = cloneState(state);
  const combined = `${typeof utterance === 'string' ? utterance : ''} ${typeof reply === 'string' ? reply : ''}`;

  const nrs = parseNrs(combined);
  if (nrs !== null) next.nrsHistory.push(nrs);

  const rom = parseRom(combined);
  if (rom !== null) next.romMeasurements.push({ turn: next.turnCount, value: rom });

  const days = parseDays(combined);
  if (days !== null) next.daysSinceInjury = days;

  const phase = parsePhase(combined);
  if (phase !== null) next.phase = phase;

  const ft = parseFractureType(combined);
  if (ft !== null) {
    next.fractureType = ft;
    next.bodyPart = BODY_PART_BY_TYPE[ft] ?? null;
  }

  const surg = parseSurgery(combined);
  if (surg !== null) next.surgeryStatus = surg;

  const sessions = parseExerciseCompletion(combined);
  if (sessions > 0) next.completedExerciseSessions += sessions;

  const comps = parseComplications(combined);
  for (const c of comps) {
    if (!next.complicationFlags.includes(c)) next.complicationFlags.push(c);
  }

  next.turnCount += 1;
  return next;
}

function renderState(state) {
  if (!state) return 'No patient state recorded yet.';
  const lines = [];
  lines.push(`Turn: ${state.turnCount}`);
  lines.push(`Fracture type: ${state.fractureType ?? 'unknown'}`);
  lines.push(`Body part: ${state.bodyPart ?? 'unknown'}`);
  lines.push(`Surgery status: ${state.surgeryStatus ?? 'unknown'}`);
  lines.push(`Days since injury: ${state.daysSinceInjury ?? 'unknown'}`);
  lines.push(`Rehabilitation phase: ${state.phase ?? 'unknown'}`);
  lines.push(`NRS pain history: ${state.nrsHistory.length ? state.nrsHistory.join(', ') : 'none'}`);
  lines.push(`ROM measurements: ${state.romMeasurements.length ? state.romMeasurements.map((r) => `${r.value}deg@t${r.turn}`).join(', ') : 'none'}`);
  lines.push(`Completed exercise sessions: ${state.completedExerciseSessions}`);
  lines.push(`Complication flags: ${state.complicationFlags.length ? state.complicationFlags.join(', ') : 'none'}`);
  return lines.join('\n');
}

function renderBlock(state) {
  return `${STATE_MARKER} (deterministic, per-session, updated from recorded turns):\n${renderState(state)}`;
}

/**
 * Resolve the session id a value addresses. Accepts a real Session, an Agent
 * handle ({session}), an assembling scope (the Agent itself), or a raw id.
 */
function sessionIdOf(value) {
  if (!value) return 'default';
  if (typeof value === 'string') return value;
  const direct = value.session ?? value;
  if (typeof direct.id === 'string') return direct.id;
  if (direct.header && typeof direct.header.id === 'string') return direct.header.id;
  return 'default';
}

function createStore(options = {}) {
  const maxHistory = Number.isInteger(options.maxHistory) && options.maxHistory > 0 ? options.maxHistory : 50;
  const bySession = new Map();
  const logs = new Map();
  return {
    get(sessionId) {
      const found = bySession.get(sessionId);
      return found ? cloneState(found) : emptyState();
    },
    raw(sessionId) {
      return bySession.get(sessionId) || emptyState();
    },
    set(sessionId, state) {
      bySession.set(sessionId, state);
    },
    log(sessionId, entry) {
      if (!logs.has(sessionId)) logs.set(sessionId, []);
      const entries = logs.get(sessionId);
      entries.push(entry);
      if (entries.length > maxHistory) entries.splice(0, entries.length - maxHistory);
    },
    history(sessionId) {
      return (logs.get(sessionId) || []).map((entry) => ({
        ...entry,
        ...entry.state === undefined ? {} : { state: cloneState(entry.state) }
      }));
    },
    /**
     * Pure application of one observation: store a fresh snapshot, keep an
     * immutable earlier snapshot untouched, and append the reproducible log.
     */
    apply(sessionId, utterance, reply) {
      const next = update(this.raw(sessionId), utterance, reply);
      bySession.set(sessionId, next);
      this.log(sessionId, {
        turn: next.turnCount,
        utterance: typeof utterance === 'string' ? utterance : null,
        reply: typeof reply === 'string' ? reply : null
      });
      return cloneState(next);
    }
  };
}

/** Extract only model-visible text from a message record. */
function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function createService(options = {}) {
  const store = createStore(options);
  // Pending real user utterance per session; consumed by the matching assistant reply.
  const pendingUtterance = new Map();

  const service = {
    getState(session) {
      return store.get(sessionIdOf(session));
    },
    update(session, utterance, reply) {
      return store.apply(sessionIdOf(session), utterance, reply);
    },
    history(session) {
      return store.history(sessionIdOf(session));
    },
    render(session) {
      return renderState(store.get(sessionIdOf(session)));
    },
    /**
     * Render the state of the session the prompt is being assembled for. The
     * host passes {agent, scope: agent}; never fall back to the plugin scope.
     */
    renderForAssembly(assembly) {
      const target = assembly && (assembly.agent ?? assembly.scope);
      return renderBlock(store.get(sessionIdOf(target)));
    },
    /**
     * Drive one real session event into the per-session state. Returns the new
     * snapshot when the event completed an observation, else null.
     */
    observe(session, event) {
      if (!event || typeof event.type !== 'string') return null;
      const sid = sessionIdOf(session);
      if (event.type === 'user/message') {
        const message = event.data;
        // Host-injected runtime context is not a patient utterance.
        if (!message || typeof message !== 'object') return null;
        const source = message.source;
        if (source && source.kind === 'runtime-context') return null;
        const text = messageText(message);
        if (text.trim() === '') return null;
        pendingUtterance.set(sid, text);
        return null;
      }
      if (event.type === 'assistant/message') {
        const utterance = pendingUtterance.get(sid);
        if (utterance === undefined) return null;
        pendingUtterance.delete(sid);
        const reply = messageText(event.data && event.data.message);
        return store.apply(sid, utterance, reply);
      }
      return null;
    }
  };
  return service;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const service = createService(config);
  const maxHistory = Number.isInteger(config.maxHistory) && config.maxHistory > 0 ? config.maxHistory : 50;

  // The block belongs to the alert-free system prompt: it renders the state of the
  // session the assembly is for, so two sessions never share a clinical trajectory.
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    interpolate: false,
    text: (assembly) => service.renderForAssembly(assembly)
  });

  ctx.provide('fractureStateMemory', service);

  if (typeof ctx.on === 'function') {
    // global: true keeps the observer on the root context, so every real host
    // session's event stream advances its own state without a manual call.
    ctx.on('session/event', (session, event) => {
      try {
        service.observe(session, event);
      } catch {
        // Observation failure must never break the host turn.
      }
    }, { global: true });
  }

  service.config = { maxHistory };
  return service;
}

export const __test__ = {
  emptyState,
  cloneState,
  parseNrs,
  parseRom,
  parseDays,
  parsePhase,
  parseFractureType,
  parseSurgery,
  parseExerciseCompletion,
  parseComplications,
  update,
  renderState,
  renderBlock,
  createStore,
  createService,
  sessionIdOf,
  messageText,
  PHASES,
  FRACTURE_TYPES,
  BODY_PART_BY_TYPE,
  COMPLICATION_TERMS,
  SECTION_NAME,
  STATE_MARKER
};

export default { name, inject, apply };