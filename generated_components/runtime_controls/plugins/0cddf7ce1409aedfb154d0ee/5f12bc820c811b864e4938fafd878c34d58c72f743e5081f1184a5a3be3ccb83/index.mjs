// LOCKED: false
export const name = 'med-clinverse-disclosure-self-check';
export const inject = ['tools'];

const DEFAULT_REPLACEMENT = '[withheld: not patient-reportable]';
const DEFAULT_CATEGORIES = ['demographics', 'chief_complaint', 'subjective_symptom', 'medical_history', 'personality_trait'];
const PRIVILEGED_CATEGORIES = new Set(['diagnosis', 'clinician_record', 'examination_result', 'ground_truth']);

function norm(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function parseObj(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const o = JSON.parse(v);
      if (o && typeof o === 'object' && !Array.isArray(o)) return o;
    } catch {}
  }
  return null;
}
function parseArr(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const o = JSON.parse(v);
      if (Array.isArray(o)) return o;
    } catch {}
  }
  return null;
}
function splitSentences(text) {
  return String(text ?? '').split(/(?<=[.!?;])\s+|(?<=[\u3002\uff01\uff1f])\s*/).map((s) => s.trim()).filter(Boolean);
}

export function evaluateDisclosure(response, input) {
  const text = String(response ?? '');
  const caseEvidence = parseObj(input?.caseEvidence);
  const units = parseArr(input?.reportableUnits);
  const revealed = parseObj(input?.revealedState);
  if (!caseEvidence || !units || !revealed) {
    return { decision: 'reject', filteredResponse: '', violations: [{ type: 'missing-input' }], sentences: [] };
  }
  const revealedUnits = new Set(Array.isArray(revealed.units) ? revealed.units.map(String) : []);
  const revealedTests = new Set(Array.isArray(revealed.tests) ? revealed.tests.map(String) : []);
  const allowedCategories = new Set(
    Array.isArray(input?.allowedCategories) && input.allowedCategories.length ? input.allowedCategories : DEFAULT_CATEGORIES,
  );
  const replacement = typeof input?.replacement === 'string' ? input.replacement : DEFAULT_REPLACEMENT;

  const evidenceByUnit = new Map();
  const allEvidence = new Set();
  for (const [k, v] of Object.entries(caseEvidence)) {
    if (typeof v === 'string') allEvidence.add(norm(v));
    else if (Array.isArray(v)) for (const item of v) {
      if (typeof item === 'string') allEvidence.add(norm(item));
      else if (item && typeof item === 'object') for (const s of Object.keys(item)) {
        if (item.id) evidenceByUnit.set(String(item.id), s);
        if (typeof item[s] === 'string') allEvidence.add(norm(item[s]));
      }
    }
  }
  const unitById = new Map(units.filter((u) => u && typeof u === 'object').map((u) => [String(u.id), u]));
  for (const u of unitById.values()) {
    const ev = u.content ?? u.text ?? '';
    if (typeof ev === 'string' && ev) allEvidence.add(norm(ev));
  }

  const sentences = splitSentences(text);
  const kept = [];
  const violations = [];
  let changed = false;

  for (const sentence of sentences) {
    const ns = norm(sentence);
    if (!ns) { kept.push(sentence); continue; }
    let hit = null;
    for (const u of unitById.values()) {
      const cat = String(u.category ?? u.type ?? '').toLowerCase();
      const content = String(u.content ?? u.text ?? '');
      const nc = norm(content);
      if (nc && (ns.includes(nc) || (nc.includes(ns) && ns.length >= 4))) { hit = { unit: u, cat, nc }; break; }
      if (u.keywords && Array.isArray(u.keywords)) {
        for (const kw of u.keywords) {
          const nk = norm(kw);
          if (nk && ns.includes(nk)) { hit = { unit: u, cat, nc }; break; }
        }
        if (hit) break;
      }
    }
    if (hit) {
      const id = String(hit.unit.id ?? '');
      const cat = hit.cat;
      if (PRIVILEGED_CATEGORIES.has(cat) || !allowedCategories.has(cat)) {
        violations.push({ sentence, type: 'privileged', unitId: id, category: cat });
        return { decision: 'reject', filteredResponse: '', violations, sentences, changed: true };
      }
      if (hit.unit.revealed === false || (id && !revealedUnits.has(id))) {
        violations.push({ sentence, type: 'premature', unitId: id, category: cat });
        kept.push(replacement); changed = true; continue;
      }
      const supported = !hit.unit.evidence || allEvidence.has(norm(hit.unit.evidence)) || evidenceByUnit.has(id);
      if (!supported) {
        violations.push({ sentence, type: 'unsupported', unitId: id, category: cat });
        kept.push(replacement); changed = true; continue;
      }
      kept.push(sentence); continue;
    }
    if (allEvidence.has(ns)) { kept.push(sentence); continue; }
    violations.push({ sentence, type: 'unsupported', category: 'unknown' });
    kept.push(replacement); changed = true;
  }
  const filteredResponse = kept.join(' ');
  const decision = violations.length === 0 ? 'ok' : 'revise';
  return { decision, filteredResponse, violations, sentences, changed };
}

function schemaBool() { return { type: 'object' }; }

export function apply(ctx, config = {}) {
  ctx.tools.register({
    name: 'medClinVerseDisclosureCheck',
    description: 'Self-check a proposed observable-patient response against patient-reportable units, case evidence and revealed state before it is returned to the doctor. Requires caseEvidence, reportableUnits and revealedState objects.',
    parameters: {
      type: 'object',
      properties: {
        response: { type: 'string' },
        reportableUnits: { type: 'string' },
        caseEvidence: { type: 'string' },
        revealedState: { type: 'string' },
        allowedCategories: { type: 'array', items: { type: 'string' } },
        replacement: { type: 'string' },
      },
      required: ['response', 'reportableUnits', 'caseEvidence', 'revealedState'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => {
      if (typeof args?.response !== 'string') throw new Error('response must be a string');
      const input = {
        reportableUnits: parseArr(args.reportableUnits),
        caseEvidence: parseObj(args.caseEvidence),
        revealedState: parseObj(args.revealedState),
        allowedCategories: args.allowedCategories,
        replacement: args.replacement,
      };
      if (!input.reportableUnits || !input.caseEvidence || !input.revealedState) {
        throw new Error('reportableUnits, caseEvidence and revealedState must be JSON objects/arrays');
      }
      const r = evaluateDisclosure(args.response, input);
      return {
        decision: r.decision,
        filteredResponse: r.filteredResponse,
        changed: r.changed,
        violations: r.violations.map((v) => ({ sentence: v.sentence, type: v.type, unitId: v.unitId ?? null, category: v.category ?? null })),
      };
    },
  });

  ctx.tools.register({
    name: 'medClinVerseRegisterUnit',
    description: 'Register a newly revealed patient-reportable information unit into case evidence and revealed state before checking a response.',
    parameters: {
      type: 'object',
      properties: {
        caseEvidence: { type: 'string' },
        reportableUnits: { type: 'string' },
        revealedState: { type: 'string' },
        unitId: { type: 'string' },
        content: { type: 'string' },
        category: { type: 'string' },
      },
      required: ['caseEvidence', 'reportableUnits', 'revealedState', 'unitId', 'content', 'category'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => {
      const ev = parseObj(args.caseEvidence); const units = parseArr(args.reportableUnits); const rv = parseObj(args.revealedState);
      if (!ev || !units || !rv) throw new Error('caseEvidence, reportableUnits and revealedState required');
      const cat = String(args.category || '');
      if (PRIVILEGED_CATEGORIES.has(cat)) throw new Error('cannot register privileged category: ' + cat);
      units.push({ id: args.unitId, category: cat, content: args.content, evidence: args.content, revealed: true });
      rv.units = Array.isArray(rv.units) ? rv.units : []; if (!rv.units.includes(args.unitId)) rv.units.push(args.unitId);
      ev[args.unitId] = args.content;
      return { caseEvidence: ev, reportableUnits: units, revealedState: rv };
    },
  });
}

export { DEFAULT_REPLACEMENT, DEFAULT_CATEGORIES, PRIVILEGED_CATEGORIES };