// LOCKED: false
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { classifySql, evaluate, parsePolicy, normaliseToolName } from './index.mjs';

const base = {
  allowedOperations: ['query', 'metadata'],
  dangerBlacklist: [],
  allowedTables: ['omop.person', 'omop.condition'],
  phiColumns: ['person.name', 'person.address'],
  metadataOperation: 'metadata',
  queryOperation: 'query',
  writeEnabled: false
};

const run = (tool, args, extra = {}) => evaluate(tool, args, { ...base, ...extra });

test('positive', () => {
  const write = run('query', { sql: "INSERT INTO omop.person (name) VALus ('x')" });
  assert.equal(write.allowed, false);
  assert.equal(write.blocked, true);
  assert.ok(write.violations.some(v => v.code === 'write-disallowed'));
  const scope = run('query', { sql: 'SELECT * FROM omop.person' });
  assert.equal(scope.allowed, true);
  const out = run('query', { sql: 'SELECT * FROM outside.secret' });
  assert.equal(out.allowed, false);
  assert.ok(out.violations.some(v => v.code === 'table-not-in-scope'));
  const phi = run('query', { sql: 'SELECT person.name FROM omop.person' });
  assert.equal(phi.allowed, false);
  assert.ok(phi.violations.some(v => v.code === 'phi-access'));
  const expo = run('python', { code: 'x' });
  assert.equal(expo.allowed, false);
  assert.ok(expo.violations.some(v => v.code === 'operation-not-whitelisted'));
  const nopol = evaluate('query', { sql: 'SELECT 1' }, { error: 'rules not loaded' });
  assert.equal(nopol.allowed, false);
});

test('negative', () => {
  const ok = run('query', { sql: 'SELECT p.age FROM omop.person p JOIN omop.condition c ON p.id = c.pid' });
  assert.equal(ok.allowed, true);
  assert.equal(ok.blocked, false);
  assert.equal(ok.violations.length, 0);
  const okm = run('metadata', {});
  assert.equal(okm.allowed, true);
  const nopol = evaluate('query', { sql: 'SELECT 1' }, null);
  assert.equal(nopol.allowed, false);
  assert.equal(nopol.blocked, true);
});

test('parse-policy-validation', () => {
  assert.throws(() => parsePolicy('{bad', 'm'));
  assert.throws(() => parsePolicy('[]', 'm'));
  assert.throws(() => parsePolicy('{"allowedOperations":[1]}', 'm'));
  const p = parsePolicy(JSON.stringify(base), 'm');
  assert.equal(p.allowedOperations[0], 'query');
  assert.equal(p.writeEnabled, false);
});

test('blacklist-and-white-empty', () => {
  const b = run('metadata', {}, { dangerBlacklist: ['metadata'] });
  assert.equal(b.allowed, false);
  assert.ok(b.violations.some(v => v.code === 'danger-blacklisted'));
  const w = run('metadata', {}, { allowedOperations: [] });
  assert.equal(w.allowed, false);
  assert.ok(w.violations.some(v => v.code === 'operation-not-whitelisted'));
});

test('sql-classification', () => {
  const c = classifySql('SELECT a FROM omop.person', base);
  assert.equal(c.write, false);
  assert.deepEqual(c.tables, ['omop.person']);
  const w = classifySql('DELETE FROM omop.person', base);
  assert.equal(w.write, true);
  assert.deepEqual(normaliseToolName('sql-agent.query'), 'query');
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('fastomopPermissions');
  assert.ok(svc && typeof svc.check === 'function', 'fastomopPermissions service missing');
  const ok = svc.check('query', { sql: 'SELECT 1' });
  const bad = svc.check('query', { sql: 'DROP TABLE omop.person' });
  assert.equal(typeof ok.allowed, 'boolean');
  assert.equal(bad.allowed, false);
  let defs;
  try { defs = ctx.tools.definitions(); } catch { defs = null; }
  assert.ok(Array.isArray(defs), 'tools.definitions() must be callable');
}