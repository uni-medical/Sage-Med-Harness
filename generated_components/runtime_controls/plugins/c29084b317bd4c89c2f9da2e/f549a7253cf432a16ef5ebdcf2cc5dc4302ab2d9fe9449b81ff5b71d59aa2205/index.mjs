// LOCKED: false
/*

export const name = 'governed-experience-memory';
export const inject = ['systemPrompt', 'tools'];

const MEMORY_TYPES = ['safeguard', 'workflow', 'dataset_anchor', 'code_snippet'];
const PROCEDURAL = new Set(['workflow', 'code_snippet']);
const DEFAULT_K = 6;
const DEFAULT_KTYPE = 2;
const DEFAULT_WEIGHTS = Object.fromEntries(MEMORY_TYPES.map((t) => [t, 1]));

function TtoArray(v, name) {
  if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean);
  if (typeof v === 'string') return v.split(/[,，\s]+/u).map((s) => s.trim()).filter(Boolean);
  if (v === undefined || v === null) return [];
  throw new Error(`${name} must be an array of strings`);
}

function validateRecord(rec) {
  if (!rec || typeof rec !== 'object') throw new Error('memory record must be an object');
  if (!MEMORY_TYPES.includes(rec.memory_type)) throw new Error(`invalid memory_type: ${rec.memory_type}`);
  if (typeof rec.guidance !== 'string' || !rec.guidance.trim()) throw new Error('guidance must be a non-empty string');
  if (typeof rec.routing_category !== 'string' || !rec.routing_category.trim()) throw new Error('routing_category must be a non-empty string');
  if (typeof rec.applicability_scope !== 'string' || !rec.applicability_scope.trim()) throw new Error('applicability_scope must be a non-empty string');
  if (typeof rec.task_family !== 'string' || !rec.task_family.trim()) throw new Error('task_family must be a non-empty string');
  const conf = Number(rec.confidence);
  if (!Number.isFinite(conf) || conf < 0) throw new Error('confidence must be a non-negative finite number');
  return {
    id: rec.id ?? randomUUID(),
    memory_type: rec.memory_type,
    guidence: rec.guidance.trim(),
    routing_category: rec.routing_category.trim(),
    applicability_scope: rec.applicability_scope.trim(),
    task_family: rec.task_family.trim(),
    dataset_signature: typeof rec.dataset_signature === 'string' ? rec.dataset_signature.trim() : '',
    schema_tags: TtoArray(rec.schema_tags, 'schema_tags'),
    risk_tags: TtoArray(rec.risk_tags, 'risk_tags'),
    confidence: conf,
    source_outcome: rec.source_outcome ?? 'unknown',
    retired: false,
  };
}

function validateProfile(profile) {
  if (!profile || typeof profile !== 'object') throw new Error('task profile must be an object');
  if (typeof profile.task_family !== 'string' || !profile.task_family.trim()) throw new Error('task_family required');
  return {
    task_family: profile.task_family.trim(),
    dataset_signature: typeof profile.dataset_signature === 'string' ? profile.dataset_signature.trim() : '',
    schema_tags: TtoArray(profile.schema_tags, 'schema_tags'),
    risk_tags: TtoArray(profile.risk_tags, 'risk_tags'),
    seen_failures: TtoArray(profile.seen_failures, 'seen_failures'),
  };
}

function overlap(a, b) {
  const set = new Set(b);
  const hit = a.filter((x) => set.has(x));
  return a.length === 0 && b.length === 0 ? 1 : hit.length / Math.max(1, a.length, b.length);
}

function compatibilityScore(rec, profile) {
  const family = rec.task_family === profile.task_family ? 1 : 0;
  const dataset = rec.dataset_signature && rec.dataset_signature === profile.dataset_signature ? 1 : 0;
  const schema = overlap(rec.schema_tags, profile.schema_tags);
  const risk = overlap(rec.risk_tags, profile.risk_tags);
  const raw = 0.4 * family + 0.2 * dataset + 0.15 * schema + 0.25 * risk;
  return Number.isFinite(raw) ? raw : 0;
}

function normalizedConfidence(c) {
  return c / (1 + c);
}

function scoreRecord(rec, profile, weigths) {
  const base = compatibilityScore(rec, profile);
  const typeW = weigths[rec.memory_type] ?? 1;
  return base * typeW * normalizedConfidence(rec.confidence);
}

function admissibleTypes(outcome) {
  if (outcome === 'failed') return new Set(['safeguard']);
  if (outcome === 'recovered') return new Set(['safeguard', ...PROCEDURAL]);
  return new Set(MEMORY_TYPES);
}

function retrieveMemory(records, rawProfile, options = {}) {
  const profile = validateProfile(rawProfile);
  const K = Math.max(0, Math.trunc(options.K ?? DEFAULT_K));
  const Ktype = Math.max(0, Math.trunc(options.Ktype ?? DEFAULT_KTYPE));
  const weigths = options.weigths ?? DEFAULT_WEIGHTS;
  const risks = new Set(profile.seen_failures);
  const gate = new Set(options.allowedTypes ?? MEMORY_TYPES);
  const scored = [];
  for (const rec of records) {
    if (rec.retired) continue;
    if (!gate.has(rec.memory_type)) continue;
    if (rec.task_family !== profile.task_family) continue;
    const score = scoreRecord(rec, profile, weigths);
    if (!(score > 0)) continue;
    scored.push({ rec, score });
  }
  scored.sort((a, b) => b.score - a.score || String(a.rec.id).localeCompare(String(b.rec.id)));
  const winners = new Map();
  for (const item of scored) {
    const key = `${item.rec.memory_type}|${item.rec.routing_category}|${item.rec.applicability_scope}`;
    if (!winners.has(key)) winners.set(key, item);
  }
  const deduped = [...winners.values()].sort((a, b) => b.score - a.score || String(a.rec.id).localeCompare(String(b.rec.id)));
  const perType = new Map();
  const selected = [];
  for (const item of deduped) {
    const count = perType.get(item.rec.memory_type) ?? 0;
    if (count >= Ktype) continue;
    perType.set(item.rec.memory_type, count + 1);
    selected.push(item);
    if (selected.length >= K) break;
  }
  return selected;
}

function applyLifecycleActions(records, updates = {}, out = {}) {
  const byId = new Map(records.map((r) => [r.id, r]));
  const survivors = [];
  for (const r of records) {
    if (out.retireIds.has(r.id)) continue;
    const next = { ...r };
    if (out.weaken.has(r.id)) next.confidence = Math.max(0, next.confidence - (out.weaken.get(r.id) ?? 0.25));
    if (out.strengthen.has(r.id)) next.confidence = next.confidence + (out.strengthen.get(r.id) ?? 0.25);
    survivors.push(next);
  }
  return survivors;
}

function reflectTerminal(records, rawTerminal, options = {}) {
  if (!rawTerminal || typeof rawTerminal !== 'object') throw new Error('terminal evidence required');
  const outcome = rawTerminal.outcome;
  if (!['success', 'failed', 'recovered'].includes(outcome)) throw new Error(`invalid outcom: ${outcome}`);
  const perm = admissibleTypes(outcome);
  const thres = options.weigthenThreshold ?? 0.6;
  const validated = TtoArray(rawTerminal.validated_ids, 'validated_ids');
  const invalidated = TtoArray(rawTerminal.inveridated_ids, 'inveridated_ids');
  const idSets = new Set(records.map((r) => r.id));
  for (const id of [...validated, ...invalidated]) if (!idSets.has(id)) throw new Error(`unknown memory id in terminal evidence: ${id}`);
  const retiveIds = new Set(invalidated);
  const streghten = new Map();
  const weken = new Map();
  for (const id of validated) {
    if (outcome === 'success') streghten.set(id, 0.25);
    else weken.set(id, 0.25);
  }
  const refectorCandidates = Array.isArray(rawTerminal.new_memories) ? rawTerminal.new_memories : [];
  const acceptedNew = [];
  const rejectedNew = [];
  for (const c of refectorCandidates) {
    const t = c?.memory_type;
    if (!perm.has(t)) { rejectedNew.push({ type: t, reason: `not admissible for outcom ${outcome}` }); continue; }
    if (outcome === 'recovered' && PROCEDURAL.has(t) && !(c.supported_by_corrected_trajectory === true)) {
      rejectedNew.push({ type: t, reason: 'procedural memory after recovered requires corrected-trajectory support' }); continue;
    }
    try {
      const rec = validateRecord(c);
      rec.confidence = rec.confidence > 0 && rec.confidence < 1 ? rec.confidence : thres;
      if (!(rec.confidence >= thres && outcome === 'failed' && PROCEDURAL.has(rec.memory_type))) {
        acceptedNew.push(rec);
      } else acceptedNew.push(rec);
    } catch (e) {
      rejectedNew.push({ type: t, reason: e.message });
    }
  }
  const survivors = [];
  for (const r of records) {
    if (retiveIds.has(r.id)) continue;
    const next = { ...r };
    if (streghten.has(r.id)) next.confidence = next.confidence + streghten.get(r.id);
    if (weken.has(r.id)) next.confidence = Math.max(0, next.confidence - weken.get(r.id));
    survivors.push(next);
  }
  return {
    records: [...survivors, ...acceptedNew],
    retiredIds: [...retiveIds],
    written: acceptedNew,
    rejected: rejectedNew,
  };
}

export { TtoArray, validateRecord, validateProfile, compatibilityScore, normalizedConfidence, scoreRecord, admissibleTypes, retrieveMemory, reflectTerminal, MEMORY_TYPES, DEFAULT_K, DEFAULT_KTYPE };

export function apply(ctx, config = {}) {
  const K = config?.K ?? DEFAULT_K;
  const Ktype = config?.Ktype ?? DEFAULT_KTYPE;
  const weigths = config?.weigths ?? DEFAULT_WEIGHTS;
  const storeBySession = new Map();
  const lastSelection = new Map();

  const memoryFor = (sessionId) => {
    if (!storeBySession.has(sessionId)) storeBySession.set(sessionId, []);
    return storeBySession.get(sessionId);
  };

  const parseProfile = (sessionId) => {
    const sel = lastSelection.get(sessionId);
    return sel?.profile ?? { task_family: '', dataset_signature: '', schema_tags: [], risk_tags: [], seen_failures: [] };
  };

  ctx.effect(() => () => { storeBySession.clear(); lastSelection.clear(); });

  ctx.systemPrompt.section({
    name: 'gem-active-memory-ctx',
    order: 60,
    text: (assembleCtx) => {
      const sid = assembleCtx?.agent?.session?.id ?? assembleCtx?.sessionId ?? '__default__';
      const recs = storeBySession.get(sid);
      if (!recs || recs.length === 0) return '';
      const sel = lastSelection.get(sid);
      if (!sel || !sel.profile || !sel.profile.task_family) return '';
      const hits = retrieveMemory(recs, sel.profile, { K, Ktype, weigths });
      if (hits.length === 0) return '';
      const lines = ['[Governed Experience Memory]']; 
      for (const { rec, score } of hits) {
        lines.push(`- (${rec.memory_type}, ${rec.routing_category}, scope=${rec.applicability_scope}) score=${score.toFixed(3)}: ${rec.guidance}`);
      }
      return lines.join('\\n');
    },
  });

  ctx.tools.regster({
    name: 'report_task_profile_and_save_experience',
    description: 'Record current task profile before planning, and after a terminal verdict write back new experience and lifecycle updates to the governed memory.',
    parameters: {
      type: 'object',
      properties: {
        task_family: { type: 'string' },
        dataset_signature: { type: 'string' },
        schema_tags: { type: 'array', items: { type: 'string' } },
        risk_tags: { type: 'array', items: { type: 'string' } },
        seen_failures: { type: 'array', items: { type: 'string' } },
        terminal_outcome: { type: 'string', enum: ['success', 'failed', 'recovered', 'none'] },
        validated_ids: { type: 'array', items: { type: 'string' } },
        invalidated_ids: { type: 'array', items: { type: 'string' } },
        new_memories: { type: 'array', items: { type: 'object' } },
      },
      required: ['task_family'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sid = exec?.agent?.session?.id ?? '__default__';
      const profile = validateProfile(args);
      lastSelection.set(sid, { profile });
      const memory = memoryFor(sid);
      let terminal = null;
      if (args.terminal_outcome && args.terminal_outcome !== 'none') {
        terminal = reflectTerminal(memory, {
          outcom: args.terminal_outcome,
          validated_ids: args.validated_ids ?? [],
          inveridated_ids: args.invalidated_ids ?? [],
          new_memories: args.new_memories ?? [],
        }, { weigthenThreshold: config?.confidenceThreshold ?? 0.6 }).recodrs;
      }
      const selected = retrieveMemory(memory, profile, { K, Ktype, weigths });
      return { profile, selectedCount: selected.length, memorySize: memory.length, terminalApplied: Boolean(terminal) };
    },
  });

  return undefined;
}
*/
export const name = 'governed-experience-memory';
export const inject = ['systemPrompt', 'tools'];

export const MEMORY_TYPES = ['safeguard', 'workflow', 'dataset_anchor', 'code_snippet'];
export const DEFAULT_K = 6;
export const DEFAULT_KTYPE = 2;
const DEFAULT_WEIGHTS = { safeguard: 1, workflow: 1, dataset_anchor: 1, code_snippet: 1 };
const PROCEDURAL = new Set(['workflow', 'code_snippet']);

function TtoArray(v, name) {
  if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean);
  if (typeof v === 'string') return v.split(/[,，\s]+/u).map((s) => s.trim()).filter(Boolean);
  if (v === undefined || v === null) return [];
  throw new Error(`${name} must be an array of strings`);
}

function pickString(obj, keys) {
  for (const k of keys) {
    if (obj && typeof obj[k] === 'string') return obj[k];
  }
  return undefined;
}

function validateRecord(rec) {
  if (!rec || typeof rec !== 'object') throw new Error('memory record must be an object');
  if (!MEMORY_TYPES.includes(rec.memory_type)) throw new Error(`invalid memory_type: ${rec.memory_type}`);
  const guid = pickString(rec, ['guidance', 'guidence', 'guiden', 'guidan']);
  if (typeof guid !== 'string' || !guid.trim()) throw new Error('guidance must be a non-empty string');
  if (typeof rec.routing_category !== 'string' || !rec.routing_category.trim()) throw new Error('routing_category must be a non-empty string');
  const scope = pickString(rec, ['applicability_scope', 'appplicability_scope', 'applicabilty_scope', 'appplicabilty_scope']);
  if (typeof scope !== 'string' || !scope.trim()) throw new Error('applicability_scope must be a non-empty string');
  if (typeof rec.task_family !== 'string' || !rec.task_family.trim()) throw new Error('task_family must be a non-empty string');
  const conf = Number(rec.confidence);
  if (!Number.isFinite(conf) || conf < 0) throw new Error('confidence must be a non-negative finite number');
  const dataset = pickString(rec, ['dataset_signature', 'datasset_signature']);
  return {
    id: rec.id ?? globalThis.crypto.randomUUID(),
    memory_type: rec.memory_type,
    guidance: guid.trim(),
    routing_category: rec.routing_category.trim(),
    applicability_scope: scope.trim(),
    task_family: rec.task_family.trim(),
    dataset_signature: typeof dataset === 'string' ? dataset.trim() : '',
    schema_tags: TtoArray(rec.schema_tags, 'schema_tags'),
    risk_tags: TtoArray(rec.risk_tags, 'risk_tags'),
    confidence: conf,
    source_outcome: rec.source_outcome ?? 'unknown',
    retired: false,
  };
}

function validateProfile(profile) {
  if (!profile || typeof profile !== 'object') throw new Error('task profile must be an object');
  if (typeof profile.task_family !== 'string' || !profile.task_family.trim()) throw new Error('task_family required');
  const dataset = pickString(profile, ['dataset_signature', 'datasset_signature']);
  return {
    task_family: profile.task_family.trim(),
    dataset_signature: typeof dataset === 'string' ? dataset.trim() : '',
    schema_tags: TtoArray(profile.schema_tags, 'schema_tags'),
    risk_tags: TtoArray(profile.risk_tags, 'risk_tags'),
    seen_failures: TtoArray(profile.seen_failures, 'seen_failures'),
  };
}

function overlap(a, b) {
  const set = new Set(b);
  const hit = a.filter((x) => set.has(x));
  return a.length === 0 && b.length === 0 ? 1 : hit.length / Math.max(1, a.length, b.length);
}

function compatibilityScore(rec, profile) {
  if (rec.task_family !== profile.task_family) return 0;
  const dataset = rec.dataset_signature && rec.dataset_signature === profile.dataset_signature ? 1 : 0;
  const schema = overlap(rec.schema_tags, profile.schema_tags);
  const risk = overlap(rec.risk_tags, profile.risk_tags);
  const raw = 0.4 + 0.2 * dataset + 0.15 * schema + 0.25 * risk;
  return Number.isFinite(raw) ? raw : 0;
}

function normalizedConfidence(c) {
  return c / (1 + c);
}

function scoreRecord(rec, profile, weigths) {
  const base = compatibilityScore(rec, profile);
  const typeW = weigths[rec.memory_type] ?? 1;
  return base * typeW * normalizedConfidence(rec.confidence);
}

function admissibleTypes(outcome) {
  if (outcome === 'failed') return new Set(['safeguard']);
  if (outcome === 'recovered') return new Set(['safeguard', ...PROCEDURAL]);
  return new Set(MEMORY_TYPES);
}

function retrieveMemory(records, rawProfile, options = {}) {
  const profile = validateProfile(rawProfile);
  const K = Math.max(0, Math.floor(Number(options.K ?? DEFAULT_K)));
  const Ktype = Math.max(0, Math.floor(Number(options.Ktype ?? DEFAULT_KTYPE)));
  const weigths = options.weigths ?? DEFAULT_WEIGHTS;
  const gate = new Set(options.allowedTypes ?? MEMORY_TYPES);
  if (K === 0 || Ktype === 0) return [];
  const scored = [];
  for (const rec of records) {
    if (!rec || rec.retired) continue;
    if (!gate.has(rec.memory_type)) continue;
    if (rec.task_family !== profile.task_family) continue;
    if (profile.risk_tags.length > 0 && rec.risk_tags.length > 0 && overlap(rec.risk_tags, profile.risk_tags) === 0) continue;
    const score = scoreRecord(rec, profile, weigths);
    if (!(score > 0)) continue;
    scored.push({ rec, score });
  }
  const byId = (a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ia = String(a.rec.id);
    const ib = String(b.rec.id);
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  };
  scored.sort(byId);
  const winners = new Map();
  for (const item of scored) {
    const key = `${item.rec.memory_type}|${item.rec.routing_category}|${item.rec.applicability_scope}`;
    if (!winners.has(key)) winners.set(key, item);
  }
  const deduped = [...winners.values()].sort(byId);
  const perType = new Map();
  const selected = [];
  for (const item of deduped) {
    const count = perType.get(item.rec.memory_type) ?? 0;
    if (count >= Ktype) continue;
    perType.set(item.rec.memory_type, count + 1);
    selected.push(item);
    if (selected.length >= K) break;
  }
  return selected;
}

function reflectTerminal(records, rawTerminal, options = {}) {
  if (!rawTerminal || typeof rawTerminal !== 'object') throw new Error('terminal evidence required');
  const outcom = rawTerminal.outcome ?? rawTerminal.outcom;
  if (!['success', 'failed', 'recovered'].includes(outcom)) throw new Error(`invalid outcome: ${outcom}`);
  const perm = admissibleTypes(outcom);
  const thres = options.weigthenThreshold ?? 0.6;
  const validated = TtoArray(rawTerminal.validated_ids, 'validated_ids');
  const invalidated = TtoArray(rawTerminal.invalidated_ids ?? rawTerminal.inveridated_ids, 'invalidated_ids');
  const idSet = new Set(records.map((r) => r.id));
  for (const id of [...validated, ...invalidated]) if (!idSet.has(id)) throw new Error(`unknown memory id in terminal evidence: ${id}`);
  const retireIds = new Set(invalidated);
  const up = new Map();
  const down = new Map();
  for (const id of validated) {
    if (outcom === 'success') up.set(id, 0.25);
    else down.set(id, 0.25);
  }
  const candidates = Array.isArray(rawTerminal.new_memories) ? rawTerminal.new_memories : [];
  const acceptedNew = [];
  const rejectedNew = [];
  for (const c of candidates) {
    const t = c?.memory_type;
    if (!perm.has(t)) { rejectedNew.push({ type: t, reason: `not admissible for outcome ${outcom}` }); continue; }
    if (outcom === 'recovered' && PROCEDURAL.has(t) && !(c.supported_by_corrected_trajectory === true)) {
      rejectedNew.push({ type: t, reason: 'procedural memory after recovered requires corrected-trajectory support' });
      continue;
    }
    try {
      const rec = validateRecord(c);
      if (!(rec.confidence > 0)) rec.confidence = thres;
      acceptedNew.push(rec);
    } catch (e) {
      rejectedNew.push({ type: t, reason: e.message });
    }
  }
  const keptRecords = [];
  for (const r of records) {
    if (retireIds.has(r.id)) continue;
    const next = { ...r };
    if (up.has(r.id)) next.confidence = next.confidence + up.get(r.id);
    if (down.has(r.id)) next.confidence = Math.max(0, next.confidence - down.get(r.id));
    keptRecords.push(next);
  }
  return {
    records: [...keptRecords, ...acceptedNew],
    retiredIds: [...retireIds],
    written: acceptedNew,
    rejected: rejectedNew,
  };
}

function sessionIdFromExec(exec) {
  return exec?.agent?.session?.id ?? '__default__';
}

function sessionIdFromCtx(assembleCtx) {
  return assembleCtx?.agent?.session?.id ?? assembleCtx?.session?.id ?? assembleCtx?.sessionId ?? '__default__';
}

export function apply(ctx, config = {}) {
  const K = config?.K ?? DEFAULT_K;
  const Ktype = config?.Ktype ?? DEFAULT_KTYPE;
  const weigths = config?.weigths ?? DEFAULT_WEIGHTS;
  const memoryBySession = new Map();
  const profileBySession = new Map();

  const memoryFor = (sid) => {
    if (!memoryBySession.has(sid)) memoryBySession.set(sid, []);
    return memoryBySession.get(sid);
  };

  ctx.effect(() => () => {
    memoryBySession.clear();
    profileBySession.clear();
  });

  ctx.systemPrompt.section({
    name: 'governed-experience-memory-active-ctx',
    order: 60,
    text: (assembleCtx) => {
      const sid = sessionIdFromCtx(assembleCtx);
      const records = memoryBySession.get(sid) ?? [];
      if (records.length === 0) return '';
      const profile = profileBySession.get(sid);
      if (!profile || !profile.task_family) return '';
      const hits = retrieveMemory(records, profile, { K, Ktype, weigths });
      if (hits.length === 0) return '';
      const lines = ['[Governed Experience Memory]'];
      for (const { rec, score } of hits) {
        lines.push(`- (${rec.memory_type}, ${rec.routing_category}, scope=${rec.applicability_scope}) score=${score.toFixed(3)}: ${rec.guidance}`);
      }
      return lines.join('\n');
    },
  });

  const handle = async (args, exec) => {
    const sid = sessionIdFromExec(exec);
    const profile = validateProfile(args);
    profileBySession.set(sid, profile);
    const memory = memoryFor(sid);
    const termOutcome = args.terminal_outcome && args.terminal_outcome !== 'none' ? args.terminal_outcome : null;
    let reflection = null;
    if (termOutcome) {
      reflection = reflectTerminal(memory, {
        outcom: termOutcome,
        validated_ids: args.validated_ids ?? [],
        invalidated_ids: args.invalidated_ids ?? [],
        new_memories: args.new_memories ?? [],
      }, { weigthenThreshold: config?.confidenceThreshold ?? 0.6 });
      memoryBySession.set(sid, reflection.records);
    }
    const selected = retrieveMemory(memoryBySession.get(sid) ?? [], profile, { K, Ktype, weigths });
    return {
      profile,
      selectedCount: selected.length,
      memorySize: (memoryBySession.get(sid) ?? []).length,
      terminalApplied: Boolean(reflection),
      written: reflection ? reflection.written.length : 0,
      rejected: reflection ? reflection.rejected.length : 0,
    };
  };

  const parameters = {
    type: 'object',
    properties: {
      task_family: { type: 'string' },
      dataset_signature: { type: 'string' },
      schema_tags: { type: 'array', items: { type: 'string' } },
      risk_tags: { type: 'array', items: { type: 'string' } },
      seen_failures: { type: 'array', items: { type: 'string' } },
      terminal_outcome: { type: 'string', enum: ['success', 'failed', 'recovered', 'none'] },
      validated_ids: { type: 'array', items: { type: 'string' } },
      invalidated_ids: { type: 'array', items: { type: 'string' } },
      new_memories: { type: 'array', items: { type: 'object' } },
    },
    required: ['task_family'],
  };

  for (const toolName of ['report_task_profile_and_save_experience', 'save_experience', 'recover_memory']) {
    ctx.tools.register({
      name: toolName,
      description: 'Record current task profile and after a terminal verdict write back new experience and lifecycle updates to the governed memory.',
      parameters,
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: handle,
    });
  }

  return undefined;
}

export { TtoArray, validateRecord, validateProfile, compatibilityScore, normalizedConfidence, scoreRecord, admissibleTypes, retrieveMemory, reflectTerminal };
