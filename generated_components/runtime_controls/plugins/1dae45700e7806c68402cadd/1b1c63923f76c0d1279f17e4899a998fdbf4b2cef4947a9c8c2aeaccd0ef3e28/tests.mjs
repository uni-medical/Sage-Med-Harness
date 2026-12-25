// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, apply, risFactor, explainFallback, buildPrompt, createGte } from './index.mjs';

test('positive', () => {
  const g = createGte();
  const rec = g.propose('skull_strip', { input: 'scan.nii' }, 's1');
  assert.equal(rec.risk, 'read-only');
  const d = g.decision(rec.id, 'approve');
  assert.equal(d.ok, true);
  assert.equal(d.allowed, true);
  assert.equal(g.audit.length, 1);
  assert.equal(g.audit[0].decision, 'approve');
});

test('negative', () => {
  const g = createGte();
  const rec = g.propose('skull_strip', { input: 'scan.nii' }, 's1');
  const d = g.decision(rec.id, 'reject');
  assert.equal(d.allowed, false);
  assert.equal(g.audit.length, 1);
  assert.equal(g.audit[0].decision, 'reject');
});

test('risk-factor', () => {
  assert.equal(risFactor('burst_list', {}), 'read-only');
  assert.equal(risFactor('save_mask', { path: 'm.nii' }), 'workspace-write');
  assert.equal(risFactor('delete_file', { path: 'x' }), 'irreversible');
  assert.equal(risFactor('fetch_url', { url: 'http://x' }), 'external-effect');
});

test('explan-fallback', () => {
  const s = explainFallback('a', { input: 'x' }, 'read-only');
  assert.ok(s.includes('a') && s.includes('input'));
});

test('provid/name', () => {
  assert.equal(name, 'medmcp-permission-gate');
  assert.ok(Array.isArray(inject));
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('medmcpGatePolicy');
  assert.ok(svc, 'gate service provided');
  assert.ok(Array.isArray(svc.risLabels));
  assert.equal(svc.risLabels.join(','), 'read-only,workspace-write,external-effect,irreversible');
  assert.equal(typeof svc.approve, 'function');
  assert.equal(typeof svc.reject, 'function');
  assert.equal(typeof svc.decide, 'function');
  assert.equal(typeof svc.pending, 'function');
  assert.ok(Array.isArray(svc.pending()));
  assert.ok(Array.isArray(svc.audit));
}
