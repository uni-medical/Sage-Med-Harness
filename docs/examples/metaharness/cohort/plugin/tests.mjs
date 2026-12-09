// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCohort, apply, name, inject } from './index.mjs';

function baseInput(overrides = {}) {
  return {
    admissions: [],
    labs: [],
    ...overrides,
  };
}

test('plugin metadata', () => {
  assert.equal(name, 'synthetic-cohort-analyzer');
  assert.deepEqual(inject, ['tools']);
});

test('empty cohort returns nulls and empty arrays', () => {
  const out = analyzeCohort(baseInput());
  assert.deepEqual(out.eligible_ids, []);
  assert.deepEqual(out.baseline_mg_dl, {});
  assert.deepEqual(out.missing_baseline_ids, []);
  assert.deepEqual(out.readmitted_ids, []);
  assert.equal(out.readmission_rate, null);
  assert.equal(out.baseline_mean_mg_dl, null);
  assert.equal(out.baseline_median_mg_dl, null);
  assert.equal(out.duplicate_lab_rows, 0);
  assert.equal(out.invalid_lab_rows, 0);
});

test('basic eligibility, baseline, and readmission', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-05T00:00:00Z', age: 40, discharge_status: 'alive' },
      { patient_id: 'p1', admission: '2024-01-20T00:00:00Z', discharge: '2024-01-22T00:00:00Z', age: 40, discharge_status: 'alive' },
      { patient_id: 'p2', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-03T00:00:00Z', age: 17, discharge_status: 'alive' },
      { patient_id: 'p3', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-03T00:00:00Z', age: 50, discharge_status: 'dead' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T06:00:00Z', value: 1.0, unit: 'mg/dL' },
      { lab_id: 'l2', patient_id: 'p1', time: '2024-01-01T02:00:00Z', value: 88.4, unit: 'umol/L' },
    ],
  });
  const out = analyzeCohort(input);
  assert.deepEqual(out.eligible_ids, ['p1']);
  assert.equal(out.baseline_mg_dl.p1, 1.0);
  assert.deepEqual(out.missing_baseline_ids, []);
  assert.deepEqual(out.readmitted_ids, ['p1']);
  assert.equal(out.readmission_rate, 1);
  assert.equal(out.baseline_mean_mg_dl, 1.0);
  assert.equal(out.baseline_median_mg_dl, 1.0);
});

test('24-hour window boundary is inclusive', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-02T00:00:00Z', value: 2.0, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.baseline_mg_dl.p1, 2.0);
});

test('lab just after 24-hour window is excluded', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-02T00:00:01Z', value: 2.0, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.baseline_mg_dl.p1, null);
  assert.deepEqual(out.missing_baseline_ids, ['p1']);
});

test('discharge upper bound is inclusive and caps window', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-01T06:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T06:00:00Z', value: 3.0, unit: 'mg/dL' },
      { lab_id: 'l2', patient_id: 'p1', time: '2024-01-01T06:00:01Z', value: 4.0, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.baseline_mg_dl.p1, 3.0);
});

test('30-day readmission boundary is inclusive', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-05T00:00:00Z', age: 30, discharge_status: 'alive' },
      { patient_id: 'p1', admission: '2024-02-04T00:00:00Z', discharge: '2024-02-06T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [],
  });
  const out = analyzeCohort(input);
  assert.deepEqual(out.readmitted_ids, ['p1']);
});

test('readmission just past 30 days is excluded', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-05T00:00:00Z', age: 30, discharge_status: 'alive' },
      { patient_id: 'p1', admission: '2024-02-04T00:00:01Z', discharge: '2024-02-06T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [],
  });
  const out = analyzeCohort(input);
  assert.deepEqual(out.readmitted_ids, []);
});

test('duplicate lab_id rows are counted and first occurrence wins', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T01:00:00Z', value: 1.0, unit: 'mg/dL' },
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T02:00:00Z', value: 9.0, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.duplicate_lab_rows, 1);
  assert.equal(out.baseline_mg_dl.p1, 1.0);
});

test('null value is audited as invalid, not thrown', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T01:00:00Z', value: null, unit: 'mg/dL' },
      { lab_id: 'l2', patient_id: 'p1', time: '2024-01-01T02:00:00Z', value: 2.0, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.invalid_lab_rows, 1);
  assert.equal(out.baseline_mg_dl.p1, 2.0);
});

test('string value is audited as invalid, not coerced', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T01:00:00Z', value: '1.5', unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.invalid_lab_rows, 1);
  assert.equal(out.baseline_mg_dl.p1, null);
});

test('zero and negative values are invalid', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T01:00:00Z', value: 0, unit: 'mg/dL' },
      { lab_id: 'l2', patient_id: 'p1', time: '2024-01-01T02:00:00Z', value: -1, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.invalid_lab_rows, 2);
  assert.equal(out.baseline_mg_dl.p1, null);
});

test('unknown unit is invalid', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T01:00:00Z', value: 1.0, unit: 'g/L' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.invalid_lab_rows, 1);
});

test('invalid time is audited as invalid', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: 'not-a-date', value: 1.0, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.invalid_lab_rows, 1);
});

test('umol/L conversion divides by 88.4', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T01:00:00Z', value: 176.8, unit: 'umol/L' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.baseline_mg_dl.p1, 2.0);
});

test('earliest valid record wins; ties broken by lab_id lexicographic', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'b', patient_id: 'p1', time: '2024-01-01T01:00:00Z', value: 2.0, unit: 'mg/dL' },
      { lab_id: 'a', patient_id: 'p1', time: '2024-01-01T01:00:00Z', value: 3.0, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.baseline_mg_dl.p1, 3.0);
});

test('missing baseline is explicit null and excluded from mean/median', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
      { patient_id: 'p2', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T01:00:00Z', value: 2.0, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.baseline_mg_dl.p1, 2.0);
  assert.equal(out.baseline_mg_dl.p2, null);
  assert.deepEqual(out.missing_baseline_ids, ['p2']);
  assert.equal(out.baseline_mean_mg_dl, 2.0);
  assert.equal(out.baseline_median_mg_dl, 2.0);
});

test('median of even count averages middle values', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
      { patient_id: 'p2', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-10T00:00:00Z', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T01:00:00Z', value: 1.0, unit: 'mg/dL' },
      { lab_id: 'l2', patient_id: 'p2', time: '2024-01-01T01:00:00Z', value: 3.0, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.baseline_mean_mg_dl, 2.0);
  assert.equal(out.baseline_median_mg_dl, 2.0);
});

test('timezone offsets are honored', () => {
  const input = baseInput({
    admissions: [
      { patient_id: 'p1', admission: '2024-01-01T00:00:00+08:00', discharge: '2024-01-10T00:00:00+08:00', age: 30, discharge_status: 'alive' },
    ],
    labs: [
      { lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T01:00:00+08:00', value: 2.0, unit: 'mg/dL' },
    ],
  });
  const out = analyzeCohort(input);
  assert.equal(out.baseline_mg_dl.p1, 2.0);
});

test('missing top-level admissions throws', () => {
  assert.throws(() => analyzeCohort({ labs: [] }), /admissions/);
});

test('missing top-level labs throws', () => {
  assert.throws(() => analyzeCohort({ admissions: [] }), /labs/);
});

test('non-object input throws', () => {
  assert.throws(() => analyzeCohort(null), /object/);
  assert.throws(() => analyzeCohort([]), /object/);
});

test('admission missing required field throws', () => {
  assert.throws(() => analyzeCohort(baseInput({
    admissions: [{ patient_id: 'p1', admission: '2024-01-01T00:00:00Z', discharge: '2024-01-02T00:00:00Z', age: 30 }],
  })), /discharge_status/);
});

test('lab missing required field throws', () => {
  assert.throws(() => analyzeCohort(baseInput({
    labs: [{ lab_id: 'l1', patient_id: 'p1', time: '2024-01-01T00:00:00Z', value: 1.0 }],
  })), /unit/);
});

test('apply registers a tool with output.schema exactly {}', () => {
  let registered = null;
  const ctx = { tools: { register: (t) => { registered = t; } } };
  apply(ctx, {});
  assert.ok(registered);
  assert.equal(registered.name, 'cohort_analyze');
  assert.deepEqual(registered.output.schema, {});
  assert.equal(typeof registered.execute, 'function');
});

test('registered tool execute returns analysis', async () => {
  let registered = null;
  const ctx = { tools: { register: (t) => { registered = t; } } };
  apply(ctx, {});
  const out = await registered.execute(baseInput());
  assert.deepEqual(out.eligible_ids, []);
  assert.equal(out.readmission_rate, null);
});
