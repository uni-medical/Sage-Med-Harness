// LOCKED: false
export const name = 'med-context-memory';
export const inject = ['systemPrompt'];
const TAG = '[medContextMemory]';
const SERVICE_NAME = 'medContextMemory';
const SECTION_NAME = 'medContextMemory.noteReuse';
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function stableJson(value) {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'number') {
    if (!Number.isFinite(value)) throw new Error('retrievalConfig must be JSON-serializable');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (kind === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  throw new Error('retrievalConfig must be a non-empty string or JSON object/array');
}
function retrievalKey(config) {
  if (typeof config === 'string') {
    if (config.trim() === '') throw new Error('retrievalConfig must be a non-empty string');
    return 'string:' + config;
  }
  if (config !== null && typeof config === 'object') return 'json:' + stableJson(config);
  throw new Error('retrievalConfig must be a non-empty string or JSON object/array');
}
function noteRequirementKey(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('requirement must be a non-empty canonical string');
  return value;
}
function normalizeCandidates(value) {
  if (!Array.isArray(value)) throw new Error('candidates must be an array of patient ids');
  const seen = new Set();
  const out = [];
  for (const patientId of value) {
    if (typeof patientId !== 'string' || patientId.trim() === '') throw new Error('candidate patient ids must be non-empty strings');
    if (!seen.has(patientId)) {
      seen.add(patientId);
      out.push(patientId);
    }
  }
  return out;
}
function validateResults(value) {
  if (!isPlainObject(value)) throw new Error('results must be an object keyed by patient id');
  for (const patientId of Object.keys(value)) {
    if (patientId.trim() === '') throw new Error('result patient ids must be non-empty strings');
    let serialized;
    try {
      serialized = JSON.stringify(value[patientId]);
    } catch {
      throw new Error('result values must be JSON-serializable');
    }
    if (serialized === undefined) throw new Error('result values must be JSON-serializable');
  }
  return value;
}
export function createMemory() {
  return { requirementKey: null, retrievalKey: null, candidates: [], patientResults: {} };
}
export function applyMemoryUpdate(memory, event) {
  if (!isPlainObject(event)) throw new Error('event must be an object');
  const prior = isPlainObject(memory) ? memory : createMemory();
  const requirementKey = noteRequirementKey(event.requirement);
  const nextRetrievalKey = retrievalKey(event.retrievalConfig);
  const candidates = normalizeCandidates(event.candidates);
  const sameKey = prior.requirementKey === requirementKey && prior.retrievalKey === nextRetrievalKey;
  const patientResults = sameKey && isPlainObject(prior.patientResults) ? { ...prior.patientResults } : {};
  if (event.results !== undefined) {
    const incoming = validateResults(event.results);
    for (const patientId of Object.keys(incoming)) patientResults[patientId] = incoming[patientId];
  }
  return { requirementKey, retrievalKey: nextRetrievalKey, candidates, patientResults };
}
export function buildContextView(memory) {
  const requirementKey = isPlainObject(memory) ? memory.requirementKey : null;
  if (requirementKey === null || requirementKey === undefined) {
    return { ready: false, requirementKey: null, retrievalKey: null, reusedPatients: [], newPatients: [] };
  }
  const patientResults = isPlainObject(memory.patientResults) ? memory.patientResults : {};
  const candidates = Array.isArray(memory.candidates) ? memory.candidates : [];
  const reusedPatients = [];
  const newPatients = [];
  for (const patientId of candidates) {
    if (Object.prototype.hasOwnProperty.call(patientResults, patientId)) {
      reusedPatients.push({ patientId: patientId, result: patientResults[patientId] });
    } else {
      newPatients.push(patientId);
    }
  }
  return { ready: true, requirementKey, retrievalKey: memory.retrievalKey, reusedPatients, newPatients };
}
export function renderContextText(view) {
  if (!isPlainObject(view) || view.ready !== true) return '';
  const lines = [
    TAG + ' canonical note requirement: ' + view.requirementKey,
    'Retrieval configuration: ' + view.retrievalKey,
    'Reused patient-level results (do not resend these patients for note adjudication):'
  ];
  if (view.reusedPatients.length === 0) lines.push('- none');
  for (const item of view.reusedPatients) lines.push('- ' + item.patientId + ': ' + JSON.stringify(item.result));
  lines.push('Patients requiring new note processing:');
  if (view.newPatients.length === 0) lines.push('- none');
  for (const patientId of view.newPatients) lines.push('- ' + patientId);
  return lines.join('\n');
}
export function apply(ctx, config = {}) {
  let memory = createMemory();
  ctx.provide(SERVICE_NAME, {
    update(event) {
      memory = applyMemoryUpdate(memory, event);
      return buildContextView(memory);
    }
  });
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 500,
    text: () => renderContextText(buildContextView(memory))
  });
}