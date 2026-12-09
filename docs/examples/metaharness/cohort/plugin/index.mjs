// LOCKED: false
import { strict as assert } from 'node:assert';

export const name = 'synthetic-cohort-analyzer';
export const inject = ['tools'];

const MG_DL = 'mg/dL';
const UMOL_L = 'umol/L';
const UMOL_PER_MG_DL = 88.4;
const DEFAULT_WINDOW_HOURS = 24;
const DEFAULT_READMISSION_DAYS = 30;
const MS_PER_HOUR = 3600 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasOwn(o, k) {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function parseTime(v) {
  if (typeof v !== 'string' || v.length === 0) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return null;
  return t;
}

function isFinitePositiveNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function normalizeUnit(u) {
  if (typeof u !== 'string') return null;
  const s = u.trim();
  if (s === MG_DL) return MG_DL;
  if (s === UMOL_L) return UMOL_L;
  return null;
}

function toMgDl(value, unit) {
  if (unit === MG_DL) return value;
  if (unit === UMOL_L) return value / UMOL_PER_MG_DL;
  return null;
}

function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sortedUniqueStrings(arr) {
  const seen = new Set();
  const out = [];
  for (const v of arr) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  out.sort(compareStrings);
  return out;
}

function mean(values) {
  if (values.length === 0) return null;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function validateTopLevel(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('input must be a JSON object');
  }
  if (!hasOwn(input, 'admissions')) {
    throw new TypeError('missing required field: admissions');
  }
  if (!Array.isArray(input.admissions)) {
    throw new TypeError('admissions must be an array');
  }
  if (!hasOwn(input, 'labs')) {
    throw new TypeError('missing required field: labs');
  }
  if (!Array.isArray(input.labs)) {
    throw new TypeError('labs must be an array');
  }
  if (hasOwn(input, 'window_hours') && input.window_hours !== undefined) {
    const w = input.window_hours;
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 0) {
      throw new TypeError('window_hours must be a finite non-negative number');
    }
  }
  if (hasOwn(input, 'readmission_days') && input.readmission_days !== undefined) {
    const r = input.readmission_days;
    if (typeof r !== 'number' || !Number.isFinite(r) || r < 0) {
      throw new TypeError('readmission_days must be a finite non-negative number');
    }
  }
}

function validateAdmission(a, idx) {
  if (!isPlainObject(a)) {
    throw new TypeError(`admissions[${idx}] must be an object`);
  }
  for (const k of ['patient_id', 'admission', 'discharge', 'age', 'discharge_status']) {
    if (!hasOwn(a, k)) {
      throw new TypeError(`admissions[${idx}] missing required field: ${k}`);
    }
  }
  if (typeof a.patient_id !== 'string' || a.patient_id.length === 0) {
    throw new TypeError(`admissions[${idx}].patient_id must be a non-empty string`);
  }
  if (typeof a.age !== 'number' || !Number.isFinite(a.age)) {
    throw new TypeError(`admissions[${idx}].age must be a finite number`);
  }
  if (typeof a.discharge_status !== 'string') {
    throw new TypeError(`admissions[${idx}].discharge_status must be a string`);
  }
  const admT = parseTime(a.admission);
  if (admT === null) {
    throw new TypeError(`admissions[${idx}].admission must be a valid date string`);
  }
  const disT = parseTime(a.discharge);
  if (disT === null) {
    throw new TypeError(`admissions[${idx}].discharge must be a valid date string`);
  }
  if (disT < admT) {
    throw new TypeError(`admissions[${idx}].discharge must not precede admission`);
  }
}

function validateLabRow(l, idx) {
  if (!isPlainObject(l)) {
    throw new TypeError(`labs[${idx}] must be an object`);
  }
  for (const k of ['lab_id', 'patient_id', 'time', 'value', 'unit']) {
    if (!hasOwn(l, k)) {
      throw new TypeError(`labs[${idx}] missing required field: ${k}`);
    }
  }
  if (typeof l.lab_id !== 'string' || l.lab_id.length === 0) {
    throw new TypeError(`labs[${idx}].lab_id must be a non-empty string`);
  }
  if (typeof l.patient_id !== 'string' || l.patient_id.length === 0) {
    throw new TypeError(`labs[${idx}].patient_id must be a non-empty string`);
  }
}

function isLabRowValid(l) {
  if (!isFinitePositiveNumber(l.value)) return false;
  if (normalizeUnit(l.unit) === null) return false;
  if (parseTime(l.time) === null) return false;
  return true;
}

export function analyzeCohort(input) {
  validateTopLevel(input);

  const windowHours = hasOwn(input, 'window_hours') && input.window_hours !== undefined
    ? input.window_hours
    : DEFAULT_WINDOW_HOURS;
  const readmissionDays = hasOwn(input, 'readmission_days') && input.readmission_days !== undefined
    ? input.readmission_days
    : DEFAULT_READMISSION_DAYS;

  const admissions = input.admissions;
  const labs = input.labs;

  for (let i = 0; i < admissions.length; i++) validateAdmission(admissions[i], i);
  for (let i = 0; i < labs.length; i++) validateLabRow(labs[i], i);

  // Group admissions by patient, preserving input order for tie-breaking.
  const byPatient = new Map();
  for (let i = 0; i < admissions.length; i++) {
    const a = admissions[i];
    const rec = {
      idx: i,
      patient_id: a.patient_id,
      admission: a.admission,
      discharge: a.discharge,
      age: a.age,
      discharge_status: a.discharge_status,
      admT: parseTime(a.admission),
      disT: parseTime(a.discharge),
    };
    if (!byPatient.has(a.patient_id)) byPatient.set(a.patient_id, []);
    byPatient.get(a.patient_id).push(rec);
  }

  // Determine index admission per patient: earliest admission time; ties broken by input order.
  const indexByPatient = new Map();
  for (const [pid, recs] of byPatient) {
    let best = recs[0];
    for (let i = 1; i < recs.length; i++) {
      const r = recs[i];
      if (r.admT < best.admT || (r.admT === best.admT && r.idx < best.idx)) {
        best = r;
      }
    }
    indexByPatient.set(pid, best);
  }

  // Eligible: age >= 18 and discharge_status === 'alive'.
  const eligibleIds = [];
  const eligibleIndex = new Map();
  for (const [pid, rec] of indexByPatient) {
    if (rec.age >= 18 && rec.discharge_status === 'alive') {
      eligibleIds.push(pid);
      eligibleIndex.set(pid, rec);
    }
  }

  // Deduplicate labs by lab_id (first occurrence wins).
  const seenLabIds = new Set();
  const dedupedLabs = [];
  let duplicateLabRows = 0;
  for (const l of labs) {
    if (seenLabIds.has(l.lab_id)) {
      duplicateLabRows += 1;
      continue;
    }
    seenLabIds.add(l.lab_id);
    dedupedLabs.push(l);
  }

  // Audit deduped rows.
  let invalidLabRows = 0;
  const validLabs = [];
  for (const l of dedupedLabs) {
    if (!isLabRowValid(l)) {
      invalidLabRows += 1;
      continue;
    }
    validLabs.push(l);
  }

  // Group valid labs by patient.
  const labsByPatient = new Map();
  for (const l of validLabs) {
    if (!labsByPatient.has(l.patient_id)) labsByPatient.set(l.patient_id, []);
    labsByPatient.get(l.patient_id).push(l);
  }

  // Baseline per eligible patient.
  const baselineMgDl = {};
  const missingBaselineIds = [];
  const baselineValues = [];
  for (const pid of eligibleIds) {
    const rec = eligibleIndex.get(pid);
    const windowEnd = Math.min(rec.admT + windowHours * MS_PER_HOUR, rec.disT);
    const patientLabs = labsByPatient.get(pid) || [];
    let best = null;
    for (const l of patientLabs) {
      const t = parseTime(l.time);
      if (t < rec.admT || t > windowEnd) continue;
      const unit = normalizeUnit(l.unit);
      const mgdl = toMgDl(l.value, unit);
      if (mgdl === null) continue;
      if (best === null) {
        best = { t, lab_id: l.lab_id, mgdl };
        continue;
      }
      if (t < best.t) {
        best = { t, lab_id: l.lab_id, mgdl };
      } else if (t === best.t && compareStrings(l.lab_id, best.lab_id) < 0) {
        best = { t, lab_id: l.lab_id, mgdl };
      }
    }
    if (best === null) {
      baselineMgDl[pid] = null;
      missingBaselineIds.push(pid);
    } else {
      baselineMgDl[pid] = best.mgdl;
      baselineValues.push(best.mgdl);
    }
  }

  // Readmissions: another admission strictly after index discharge and within discharge + readmission_days.
  const readmittedIds = [];
  for (const pid of eligibleIds) {
    const rec = eligibleIndex.get(pid);
    const limit = rec.disT + readmissionDays * MS_PER_DAY;
    const recs = byPatient.get(pid) || [];
    let readmitted = false;
    for (const r of recs) {
      if (r.idx === rec.idx) continue;
      if (r.admT > rec.disT && r.admT <= limit) {
        readmitted = true;
        break;
      }
    }
    if (readmitted) readmittedIds.push(pid);
  }

  const denominator = eligibleIds.length;
  const readmissionRate = denominator === 0 ? null : readmittedIds.length / denominator;

  return {
    eligible_ids: sortedUniqueStrings(eligibleIds),
    baseline_mg_dl: baselineMgDl,
    missing_baseline_ids: sortedUniqueStrings(missingBaselineIds),
    readmitted_ids: sortedUniqueStrings(readmittedIds),
    readmission_rate: readmissionRate,
    baseline_mean_mg_dl: mean(baselineValues),
    baseline_median_mg_dl: median(baselineValues),
    duplicate_lab_rows: duplicateLabRows,
    invalid_lab_rows: invalidLabRows,
  };
}

const parameters = {
  type: 'object',
  properties: {
    admissions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          patient_id: { type: 'string' },
          admission: { type: 'string' },
          discharge: { type: 'string' },
          age: { type: 'number' },
          discharge_status: { type: 'string' },
        },
        required: ['patient_id', 'admission', 'discharge', 'age', 'discharge_status'],
      },
    },
    labs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          lab_id: { type: 'string' },
          patient_id: { type: 'string' },
          time: { type: 'string' },
          value: {},
          unit: {},
        },
        required: ['lab_id', 'patient_id', 'time', 'value', 'unit'],
      },
    },
    window_hours: { type: 'number' },
    readmission_days: { type: 'number' },
  },
  required: ['admissions', 'labs'],
};

export function apply(ctx, _config) {
  ctx.tools.register({
    name: 'cohort_analyze',
    description: 'Deterministic synthetic inpatient cohort analysis: index admission selection, baseline creatinine extraction with unit conversion, readmission rate, and lab data-quality audit.',
    parameters,
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => analyzeCohort(args),
  });
}
