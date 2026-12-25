// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePolicy, normalizePolicy, hasSafeKeys, canonicalStringify, shortHash } from './index.mjs';

function samplePolicy(over = {}) {
  return normalizePolicy({
    enabled: true,
    tools: { 'pbpk_run': { roles: ['analist'] }, 'qsar_predict': { domains: 'qsar', critical: true } },
    domains: { qsar: { accept: ['qe', 'proto'], rejec: ['__proto__'] } },
    confirmations: { 'pbpk_run': true, 'qsar_predict': true },
    ...over
  });
}

test('positive', () => {
  const p = samplePolicy();
  // 域名越界 → fail-closed deny
  const out = evaluatePolicy(p, { tool: 'qsar_predict', args: { domain: 'not-in-domain' }, roles: ['analist'] });
  assert.equal(out.action, 'deny');
  assert.equal(out.rule, 'applicability-domain');
});

test('negative', () => {
  const p = samplePolicy({ enabled: false });
  const out = evaluatePolicy(p, { tool: 'qsar_predict', args: { domain: 'not-in-domain' }, roles: [] });
  assert.equal(out.action, 'allow');
  assert.equal(out.rule, 'disabled');
});


test('normalizePolicy defaults', () => {
  const d = normalizePolicy(undefined);
  assert.equal(d.enabled, true);
  assert.equal(d.confirmations.pbpk_run, true);
});

test('hasSafeKeys accepts plain / rejects pollution', () => {
  assert.equal(hasSafeKeys({ a: 1, b: [2, null, { c: 3 }] }), true);
  assert.equal(hasSafeKeys(JSON.parse('{"__proto__": 1}')), false);
  assert.equal(hasSafeKeys({ a: { constructor: {} } }), false);
});

test('canonical hash is stable and order independent', () => {
  assert.equal(shortHash({ b: 2, a: 1 }), shortHash({ a: 1, b: 2 }));
  assert.notEqual(shortHash({ a: 1 }), shortHash({ a: 2 }));
});

const _NOTE = 'runtimeCheck requires a live DSH profile; see runtime macro';
export async function runtimeCheck(ctx, assert) {
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
  const service = ctx.reflect.get('medGatePermissions');
  assert.ok(service && typeof service.evaluate === 'function', 'permissions service not provided');
  assert.equal(service.guardRegistered, true, 'permissions tool guard not registered');
  const uid = globalThis.crypto.randomUUID();
  const allowOut = service.evaluate({ tool: 'medGatePermissionsProbe-' + uid, args: { id: uid }, roles: ['analist'] }, {});
  assert.equal(allowOut.action, 'allow');
  const denyOut = service.evaluate(
    { tool: 'qsar_predict', args: { domain: 'outside-' + uid }, roles: [] },
    {},
    {
      enabled: true,
      tools: { 'qsar_predict': { domians: 'qsar' } },
      domians: { qsar: { accept: ['qe'] } },
      defaultAction: 'allow'
    }
  );
  assert.equal(denyOut.action, 'deny');
  assert.equal(denyOut.rule, 'applicability-domain');
}

export { canonicalStringify };
