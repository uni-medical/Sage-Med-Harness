// LOCKED: false
export const name = 'event-memory-dedup-read';
export const inject = ['systemPrompt', 'tools'];

const PLUGIN = 'eventMemoryDedupRead';

export function normalizeConfig(raw) {
  const config = { enabled: true, dedup: true, k: null, dedupScope: null };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.enabled === 'boolean') config.enabled = raw.enabled;
    if (typeof raw.dedup === 'boolean') config.dedup = raw.dedup;
    if (Number.isInteger(raw.k) && raw.k > 0) config.k = raw.k;
    if (raw.dedupScope === 'window' || raw.dedupScope === 'full') config.dedupScope = raw.dedupScope;
  }
  return config;
}

export function validateConfigPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, errors: ['configuration patch must be an object'] };
  }
  const clean = {};
  const errors = [];
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') errors.push('enabled must be a boolean');
    else clean.enabled = patch.enabled;
  }
  if (patch.dedup !== undefined) {
    if (typeof patch.dedup !== 'boolean') errors.push('dedup must be a boolean');
    else clean.dedup = patch.dedup;
  }
  if (patch.k !== undefined) {
    if (!(Number.isInteger(patch.k) && patch.k > 0)) errors.push('k must be a positive integer');
    else clean.k = patch.k;
  }
  if (patch.dedupScope !== undefined) {
    if (patch.dedupScope !== 'window' && patch.dedupScope !== 'full') errors.push('dedupScope must be window or full');
    else clean.dedupScope = patch.dedupScope;
  }
  if (errors.length > 0) return { ok: false, errors: errors };
  return { ok: true, patch: clean };
}

export function validateEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'event must be an object with content and timestamp' };
  }
  if (typeof raw.content !== 'string' || raw.content.trim().length === 0) {
    return { ok: false, error: 'event content must be a non-empty string' };
  }
  const timestampOk = (typeof raw.timestamp === 'string' && raw.timestamp.length > 0) || (typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp));
  if (!timestampOk) {
    return { ok: false, error: 'event timestamp must be a non-empty string or finite number' };
  }
  return { ok: true, event: { content: raw.content, timestamp: raw.timestamp } };
}

export function dedupRecord(memory, candidates = [], options = {}) {
  if (!Array.isArray(memory)) {
    return { ok: false, reason: 'invalid-memory', memory: [], recorded: [], skipped: [] };
  }
  const current = memory.map(function (e) { return { content: e.content, timestamp: e.timestamp }; });
  const settings = options || {};
  if (settings.enabled === false) {
    return { ok: false, reason: 'disabled', memory: current, recorded: [], skipped: [] };
  }
  if (!Array.isArray(candidates)) {
    return { ok: false, reason: 'invalid-candidate-list', memory: current, recorded: [], skipped: [] };
  }
  const normalized = [];
  for (const raw of candidates) {
    const checked = validateEvent(raw);
    if (!checked.ok) {
      return { ok: false, reason: 'invalid-event', error: checked.error, memory: current, recorded: [], skipped: [] };
    }
    normalized.push(checked.event);
  }
  const useDedup = settings.dedup !== false;
  const scope = settings.dedupScope;
  const k = settings.k;
  if (useDedup && scope !== 'full' && scope !== 'window') {
    return { ok: false, reason: 'missing-config', missing: ['dedupScope'], memory: current, recorded: [], skipped: [] };
  }
  if (useDedup && scope === 'window' && !(Number.isInteger(k) && k > 0)) {
    return { ok: false, reason: 'missing-config', missing: ['k'], memory: current, recorded: [], skipped: [] };
  }
  const recorded = [];
  const skipped = [];
  for (const ev of normalized) {
    let duplicate = false;
    if (useDedup) {
      const reference = scope === 'full' ? current : current.slice(-k);
      duplicate = reference.some(function (old) { return old.content === ev.content && old.timestamp === ev.timestamp; });
    }
    if (duplicate) {
      skipped.push({ content: ev.content, timestamp: ev.timestamp });
    } else {
      const copy = { content: ev.content, timestamp: ev.timestamp };
      recorded.push(copy);
      current.push(copy);
    }
  }
  return { ok: true, memory: current, recorded: recorded, skipped: skipped };
}

export function renderContext(state) {
  if (!state || typeof state !== 'object') return '';
  const cfg = state.config || {};
  if (cfg.enabled === false) return '';
  const events = Array.isArray(state.events) ? state.events : [];
  if (state.phase === 'final') {
    if (typeof state.summary !== 'string') {
      return '[' + PLUGIN + ' final context] Configuration missing or invalid: summary. Complete event memory M and S_C are not injected.';
    }
    const lines = events.map(function (e) {
      return '- content=' + JSON.stringify(e.content) + ' timestamp=' + JSON.stringify(e.timestamp);
    });
    return [
      '[' + PLUGIN + ' final context]',
      'Complete event memory M (' + events.length + ' entries):',
      lines.length ? lines.join('\n') : '(no recorded events)',
      '--- Cumulativ summary S_C begin ---',
      state.summary,
      '--- Cumulativ summary S_C end ---'
    ].join('\n');
  }
  const problems = [];
  if (!(Number.isInteger(cfg.k) && cfg.k > 0)) problems.push('k');
  if (cfg.dedup !== false && cfg.dedupScope !== 'window' && cfg.dedupScope !== 'full') problems.push('dedupScope');
  if (problems.length > 0) {
    return '[' + PLUGIN + ' step context] Configuration missing or invalid: ' + problems.join(', ') + '. Recent memory events and dedup instruction are not injected.';
  }
  const windowEvents = events.slice(-cfg.k);
  const lines = windowEvents.map(function (e) {
    return '- content=' + JSON.stringify(e.content) + ' timestamp=' + JSON.stringify(e.timestamp);
  });
  const out = [
    '[' + PLUGIN + ' step context]',
    'Recent event memory M (last k=' + cfg.k + ', window=' + windowEvents.length + ', total=' + events.length + '):',
    lines.length ? lines.join('\n') : '(no recorded events)'
  ];
  if (cfg.dedup !== false) {
    out.push('Deduplication instruction: only store new, unrecorded information (content and timestamp) in event memory M.');
  } else {
    out.push('Deduplication rule is disabled; duplicate candidates are appended.');
  }
  return out.join('\n');
}

export function sessionKeyFrom(source) {
  const candidates = [
    source && source.agent && source.agent.session && source.agent.session.id,
    source && source.session && source.session.id,
    source && source.agent && source.agent.sessionId,
    source && source.sessionId,
    source && source.state && source.state.sessionId,
    source && source.request && source.request.sessionId
  ];
  for (const id of candidates) {
    if (typeof id === 'string' && id.length > 0) return 'session:' + id;
  }
  return 'default';
}

export function apply(ctx, config = {}) {
  const baseConfig = normalizeConfig(config);
  const states = new Map();

  function makeState() {
    return {
      events: [],
      summary: null,
      phase: 'worker',
      config: { enabled: baseConfig.enabled, dedup: baseConfig.dedup, k: baseConfig.k, dedupScope: baseConfig.dedupScope }
    };
  }

  function stateFor(key) {
    let st = states.get(key);
    if (!st) {
      st = makeState();
      states.set(key, st);
    }
    return st;
  }

  function copyEvents(events) {
    if (!Array.isArray(events)) return [];
    return events.map(function (e) { return { content: e.content, timestamp: e.timestamp }; });
  }

  function handle(args, exec) {
    const action = args?.action;
    const key = sessionKeyFrom(exec);
    if (action === 'configure') {
      const checked = validateConfigPatch(args);
      if (!checked.ok) throw new Error('Invalid configuration arguments: ' + checked.errors.join('; '));
      const st = stateFor(key);
      st.config = { enabled: st.config.enabled, dedup: st.config.dedup, k: st.config.k, dedupScope: st.config.dedupScope, ...checked.patch };
      return { ok: true, action: action, config: { ...st.config }, memory: copyEvents(st.events), phase: st.phase };
    }
    if (action === 'reset') {
      const st = stateFor(key);
      st.events = [];
      st.summary = null;
      st.phase = 'worker';
      return { ok: true, action: action, config: { ...st.config }, memory: [], phase: 'worker' };
    }
    if (action === 'record') {
      const st = stateFor(key);
      const result = dedupRecord(st.events, args.events ?? [], st.config);
      if (!result.ok) {
        return { ok: false, action: action, reason: result.reason, missing: result.missing || [], error: result.error || null, recorded: [], skipped: [], memory: copyEvents(result.memory), phase: st.phase, config: { ...st.config } };
      }
      st.events = result.memory;
      st.phase = 'worker';
      return { ok: true, action: action, phase: 'worker', recorded: copyEvents(result.recorded), skipped: copyEvents(result.skipped), memory: copyEvents(st.events), config: { ...st.config } };
    }
    if (action === 'finalize') {
      const st = stateFor(key);
      if (st.config.enabled === false) {
        return { ok: false, action: action, reason: 'disabled', memory: copyEvents(st.events), phase: st.phase, config: { ...st.config } };
      }
      if (typeof args.summary !== 'string') {
        return { ok: false, action: action, reason: 'missing-config', missing: ['summary'], memory: copyEvents(st.events), phase: st.phase, config: { ...st.config } };
      }
      st.summary = args.summary;
      st.phase = 'final';
      return { ok: true, action: action, phase: 'final', summary: st.summary, memory: copyEvents(st.events), config: { ...st.config } };
    }
    throw new Error('Unknown action for ' + PLUGIN + ': ' + String(action));
  }

  ctx.systemPrompt.section({
    name: PLUGIN + '-context',
    order: 800,
    text: function (assembleCtx) {
      const key = sessionKeyFrom(assembleCtx);
      const st = states.get(key);
      if (st) return renderContext(st);
      return renderContext({ events: [], summary: null, phase: 'worker', config: baseConfig });
    }
  });

  ctx.tools.register({
    name: PLUGIN,
    description: 'Abstract event memory deduplication and window read for the current system prompt step; final-context injection of full M with S_C.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['configure', 'record', 'finalize', 'reset'] },
        enabled: { type: 'boolean' },
        dedup: { type: 'boolean' },
        k: { type: 'integer', minimum: 1 },
        dedupScope: { type: 'string', enum: ['window', 'full'] },
        events: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              timestamp: { type: ['string', 'number'] }
            },
            required: ['content', 'timestamp']
          }
        },
        summary: { type: 'string' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: function (_args, value) { return [{ type: 'text', text: JSON.stringify(value) }]; }
    },
    execute: function (args, exec) { return handle(args, exec); }
  });

  ctx.effect(function () {
    return function () { states.clear(); };
  });
}