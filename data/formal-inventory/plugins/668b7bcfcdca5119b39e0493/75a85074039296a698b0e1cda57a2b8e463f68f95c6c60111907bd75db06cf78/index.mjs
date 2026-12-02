// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'yknot-fhir-aspect-context';
export const inject = ['systemPrompt'];

const PLUGIN_PREFIX = 'yknot-fhir-aspect-context';

const ASPECTS = [
  { id: 'demographics', label: 'Demographics', order: 10 },
  { id: 'past-history', label: 'Past Medical History', order: 20 },
  { id: 'reason-for-visit', label: 'Reason for Visit', order: 30 },
  { id: 'medications', label: 'Medications', order: 40 },
  { id: 'results', label: 'Examinations and Results', order: 50 },
  { id: 'consultations', label: 'Consultations and Treatments', order: 60 },
  { id: 'allergies', label: 'Allergies', order: 70 },
];

const ASPECT_IDS = ASPECTS.map((a) => a.id);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asArray(v) {
  return Array.isArray(v) ? v : [];
}

function str(v) {
  return typeof v === 'string' ? v : '';
}

function trimTo(s, max) {
  if (typeof s !== 'string') return '';
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '\u2026';
}

function codeText(concept) {
  if (!isPlainObject(concept)) return '';
  if (typeof concept.text === 'string' && concept.text.trim()) return concept.text.trim();
  const coding = asArray(concept.coding).find((c) => isPlainObject(c) && typeof c.display === 'string' && c.display.trim());
  if (coding) return coding.display.trim();
  const first = asArray(concept.coding)[0];
  if (isPlainObject(first) && typeof first.code === 'string' && first.code.trim()) return first.code.trim();
  return '';
}

function refId(ref) {
  if (typeof ref !== 'string') return '';
  const m = /^([A-Za-z]+)\/([^/]+)$/.exec(ref.trim());
  if (!m) return '';
  return m[1] + '/' + m[2];
}

function dateOf(resource) {
  if (!isPlainObject(resource)) return '';
  const candidates = [
    resource.effectiveDateTime,
    resource.issued,
    resource.period && resource.period.start,
    resource.onsetDateTime,
    resource.authoredOn,
    resource.recordedDate,
    resource.performedDateTime,
    resource.performedPeriod && resource.performedPeriod.start,
    resource.birthDate,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

function sortKey(resource) {
  const d = dateOf(resource);
  const id = typeof resource.id === 'string' ? resource.id : '';
  return d + '\u0000' + id;
}

function stableSort(resources) {
  return resources
    .map((r, i) => ({ r, i, k: sortKey(r) }))
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : a.i - b.i))
    .map((x) => x.r);
}

function dedupeByKey(items, keyFn) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const k = keyFn(it);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}

function resourceType(r) {
  return isPlainObject(r) && typeof r.resourceType === 'string' ? r.resourceType : '';
}

function normalizeFhirBundle(input) {
  if (input === null || input === undefined) {
    return { ok: false, error: 'missing-input', resources: [] };
  }
  let entries;
  if (Array.isArray(input)) {
    entries = input;
  } else if (isPlainObject(input) && input.resourceType === 'Bundle') {
    entries = asArray(input.entry).map((e) => (isPlainObject(e) ? e.resource : undefined));
  } else if (isPlainObject(input) && typeof input.resourceType === 'string') {
    entries = [input];
  } else {
    return { ok: false, error: 'unsupported-input-shape', resources: [] };
  }
  const resources = [];
  for (const e of entries) {
    if (!isPlainObject(e)) continue;
    const t = resourceType(e);
    if (!t) continue;
    resources.push(e);
  }
  return { ok: true, error: null, resources };
}

function patientSummary(patient) {
  if (!isPlainObject(patient)) return '';
  const parts = [];
  const nameArr = asArray(patient.name);
  const nm = nameArr.find((n) => isPlainObject(n) && typeof n.text === 'string' && n.text.trim());
  if (nm) parts.push(nm.text.trim());
  if (typeof patient.gender === 'string' && patient.gender.trim()) parts.push('gender=' + patient.gender.trim());
  if (typeof patient.birthDate === 'string' && patient.birthDate.trim()) parts.push('birthDate=' + patient.birthDate.trim());
  return parts.join('; ');
}

function conditionLine(c) {
  const label = codeText(c.code) || (typeof c.code === 'string' ? c.code : '');
  if (!label) return '';
  const onset = dateOf(c);
  const status = typeof c.clinicalStatus === 'string' ? c.clinicalStatus : codeText(c.clinicalStatus);
  const bits = [label];
  if (status) bits.push('status=' + status);
  if (onset) bits.push('onset=' + onset);
  return bits.join(' | ');
}

function encounterLine(e) {
  const label = codeText(e.type) || codeText(e.class) || (typeof e.status === 'string' ? e.status : '');
  const start = e.period && typeof e.period.start === 'string' ? e.period.start : '';
  const reason = asArray(e.reasonCode).map(codeText).filter(Boolean).join(', ');
  const bits = [];
  if (label) bits.push(label);
  if (start) bits.push('start=' + start);
  if (reason) bits.push('reason=' + reason);
  return bits.join(' | ');
}

function medicationLine(m) {
  const label = codeText(m.medicationCodeableConcept) || (typeof m.medicationReference === 'string' ? m.medicationReference : '');
  if (!label) return '';
  const status = typeof m.status === 'string' ? m.status : '';
  const authored = dateOf(m);
  const bits = [label];
  if (status) bits.push('status=' + status);
  if (authored) bits.push('date=' + authored);
  return bits.join(' | ');
}

function observationLine(o) {
  const label = codeText(o.code);
  if (!label) return '';
  let value = '';
  if (isPlainObject(o.valueQuantity) && o.valueQuantity.value !== undefined) {
    value = String(o.valueQuantity.value) + (typeof o.valueQuantity.unit === 'string' ? ' ' + o.valueQuantity.unit : '');
  } else if (typeof o.valueString === 'string') {
    value = o.valueString;
  } else if (isPlainObject(o.valueCodeableConcept)) {
    value = codeText(o.valueCodeableConcept);
  }
  const when = dateOf(o);
  const bits = [label];
  if (value) bits.push('value=' + value);
  if (when) bits.push('at=' + when);
  return bits.join(' | ');
}

function diagnosticReportLine(d) {
  const label = codeText(d.code);
  if (!label) return '';
  const when = dateOf(d);
  const status = typeof d.status === 'string' ? d.status : '';
  const bits = [label];
  if (status) bits.push('status=' + status);
  if (when) bits.push('at=' + when);
  return bits.join(' | ');
}

function procedureLine(p) {
  const label = codeText(p.code);
  if (!label) return '';
  const when = dateOf(p);
  const status = typeof p.status === 'string' ? p.status : '';
  const bits = [label];
  if (status) bits.push('status=' + status);
  if (when) bits.push('at=' + when);
  return bits.join(' | ');
}

function allergyLine(a) {
  const label = codeText(a.code);
  if (!label) return '';
  const crit = typeof a.criticality === 'string' ? a.criticality : '';
  const bits = [label];
  if (crit) bits.push('criticality=' + crit);
  return bits.join(' | ');
}

function buildAspectContexts(input, options) {
  const opts = isPlainObject(options) ? options : {};
  const maxItemsPerAspect = Number.isInteger(opts.maxItemsPerAspect) && opts.maxItemsPerAspect > 0 ? opts.maxItemsPerAspect : 20;
  const norm = normalizeFhirBundle(input);
  if (!norm.ok) {
    return { ok: false, error: norm.error, aspects: [] };
  }
  const byType = new Map();
  for (const r of norm.resources) {
    const t = resourceType(r);
    if (!byType.has(t)) byType.set(t, []);
    byType.get(t).push(r);
  }
  const get = (t) => stableSort(byType.get(t) || []);

  const aspects = [];

  const patients = get('Patient');
  const demoLines = patients.map(patientSummary).filter(Boolean);
  aspects.push({ id: 'demographics', label: 'Demographics', lines: demoLines.slice(0, maxItemsPerAspect) });

  const conditions = get('Condition').map(conditionLine).filter(Boolean);
  aspects.push({ id: 'past-history', label: 'Past Medical History', lines: dedupeByKey(conditions, (x) => x).slice(0, maxItemsPerAspect) });

  const encounters = get('Encounter').map(encounterLine).filter(Boolean);
  aspects.push({ id: 'reason-for-visit', label: 'Reason for Visit', lines: dedupeByKey(encounters, (x) => x).slice(0, maxItemsPerAspect) });

  const meds = [...get('MedicationStatement'), ...get('MedicationRequest')].map(medicationLine).filter(Boolean);
  aspects.push({ id: 'medications', label: 'Medications', lines: dedupeByKey(meds, (x) => x).slice(0, maxItemsPerAspect) });

  const results = [...get('Observation'), ...get('DiagnosticReport')].map((r) => (resourceType(r) === 'Observation' ? observationLine(r) : diagnosticReportLine(r))).filter(Boolean);
  aspects.push({ id: 'results', label: 'Examinations and Results', lines: dedupeByKey(results, (x) => x).slice(0, maxItemsPerAspect) });

  const consults = [...get('Procedure'), ...get('ServiceRequest')].map((r) => (resourceType(r) === 'Procedure' ? procedureLine(r) : codeText(r.code))).filter(Boolean);
  aspects.push({ id: 'consultations', label: 'Consultations and Treatments', lines: dedupeByKey(consults, (x) => x).slice(0, maxItemsPerAspect) });

  const allergies = get('AllergyIntolerance').map(allergyLine).filter(Boolean);
  aspects.push({ id: 'allergies', label: 'Allergies', lines: dedupeByKey(allergies, (x) => x).slice(0, maxItemsPerAspect) });

  return { ok: true, error: null, aspects };
}

function renderContextText(built, options) {
  const opts = isPlainObject(options) ? options : {};
  const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : 4000;
  if (!isPlainObject(built) || built.ok !== true) {
    return '';
  }
  const parts = [];
  for (const a of asArray(built.aspects)) {
    if (!isPlainObject(a) || !Array.isArray(a.lines) || a.lines.length === 0) continue;
    parts.push('### ' + a.label);
    for (const line of a.lines) {
      parts.push('- ' + line);
    }
  }
  if (parts.length === 0) return '';
  return trimTo(parts.join('\n'), maxChars);
}

function aspectPromptPlan(built) {
  if (!isPlainObject(built) || built.ok !== true) return [];
  const plan = [];
  for (const a of asArray(built.aspects)) {
    if (!isPlainObject(a) || !Array.isArray(a.lines) || a.lines.length === 0) continue;
    plan.push({ aspect: a.id, label: a.label, prompt: '### ' + a.label + '\n' + a.lines.map((l) => '- ' + l).join('\n') });
  }
  return plan;
}

export function apply(ctx, config) {
  const cfg = isPlainObject(config) ? config : {};
  const maxChars = Number.isInteger(cfg.maxChars) && cfg.maxChars > 0 ? cfg.maxChars : 4000;
  const maxItemsPerAspect = Number.isInteger(cfg.maxItemsPerAspect) && cfg.maxItemsPerAspect > 0 ? cfg.maxItemsPerAspect : 20;

  const state = { built: { ok: true, error: null, aspects: [] } };

  const service = {
    setRecords(input) {
      state.built = buildAspectContexts(input, { maxItemsPerAspect });
      return state.built;
    },
    getAspects() {
      return state.built.ok ? state.built.aspects.map((a) => ({ id: a.id, label: a.label, lines: a.lines.slice() })) : [];
    },
    getPromptPlan() {
      return aspectPromptPlan(state.built);
    },
    render() {
      return renderContextText(state.built, { maxChars });
    },
  };

  ctx.provide(PLUGIN_PREFIX, service);

  ctx.systemPrompt.context({
    name: PLUGIN_PREFIX + ':aspect-context',
    order: 500,
    text: () => {
      const body = renderContextText(state.built, { maxChars });
      if (!body) return '';
      return 'Structured EHR context (FHIR-normalized, aspect-partitioned):\n' + body;
    },
  });

  return service;
}

export const __internal = {
  ASPECTS,
  ASPECT_IDS,
  normalizeFhirBundle,
  buildAspectContexts,
  renderContextText,
  aspectPromptPlan,
  codeText,
  dateOf,
  trimTo,
};
