// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { filterSources, evaluateAcceptance, filterToolName, acceptToolName } from './index.mjs';

const pre = { id: 'pre', publishedDate: '2021-12-31' };
const on = { id: 'on', updatedDate: '2022-01-01' };
const post = { id: 'post', publishedDate: '2022-05-10' };
const missing = { id: 'missing' };
const rawSources = [pre, on, post, missing];
const enabledPolicy = { enabled: true, windowStartDate: '2022-01-01' };
const disabledPolicy = { enabled: false, windowStartDate: '2022-01-01' };

test('positive', () => {
  const result = filterSources(rawSources, enabledPolicy);
  assert.equal(result.filterApplied, true);
  assert.equal(result.windowInvalid, false);
  assert.equal(result.windowStartDate, '2022-01-01');
  assert.equal(result.excludedCount, 3);
  assert.deepEqual(result.sources, [pre]);
});

test('negative', () => {
  const result = filterSources(rawSources, disabledPolicy);
  assert.equal(result.filterApplied, false);
  assert.equal(result.windowInvalid, false);
  assert.equal(result.excludedCount, 0);
  assert.deepEqual(result.sources, rawSources);
});

test('disabled or unset window leaves sources unchanged', () => {
  const unset = filterSources(rawSources, { enabled: true });
  assert.equal(unset.filterApplied, false);
  assert.deepEqual(unset.sources, rawSources);
  const noPolicy = filterSources(rawSources, null);
  assert.equal(noPolicy.filterApplied, false);
  assert.deepEqual(noPolicy.sources, rawSources);
  const disabledBadWindow = filterSources(rawSources, { enabled: false, windowStartDate: 'not-a-date' });
  assert.equal(disabledBadWindow.filterApplied, false);
  assert.deepEqual(disabledBadWindow.sources, rawSources);
});

test('strict cutoff and timezone boundary', () => {
  const before = { id: 'before', publishedDate: '2021-12-31T23:59:59Z' };
  const equal = { id: 'equal', publishedDate: '2022-01-01T00:00:00Z' };
  const offset = { id: 'offset', publishedDate: '2022-01-01T00:30:00+01:00' };
  const updatedLater = { id: 'updated-later', publishedDate: '2021-12-01', updatedDate: '2022-01-02T00:00:00Z' };
  const result = filterSources([before, equal, offset, updatedLater], enabledPolicy);
  assert.deepEqual(result.sources, [before, offset]);
  assert.equal(result.excludedCount, 2);
});

test('custom window start is used', () => {
  const low = { id: 'low', publishedDate: '2020-05-31' };
  const edge = { id: 'edge', updatedDate: '2020-06-01' };
  const newer = { id: 'newer', publishedDate: '2021-01-01' };
  const custom = filterSources([low, edge, newer], { enabled: true, windowStartDate: '2020-06-01' });
  assert.deepEqual(custom.sources, [low]);
  const later = filterSources([low, edge, newer], enabledPolicy);
  assert.deepEqual(later.sources, [low, edge, newer]);
});

test('missing and invalid source dates excluded when filtering', () => {
  const yearOnly = { id: 'year-only', publishedDate: '2021' };
  const emptyDate = { id: 'empty', publishedDate: '' };
  const mixedInvalid = { id: 'mixed', publishedDate: '2021-01-01', updatedDate: '2021-13-01' };
  const result = filterSources([pre, missing, yearOnly, emptyDate, mixedInvalid], enabledPolicy);
  assert.deepEqual(result.sources, [pre]);
  assert.equal(result.excludedCount, 4);
});

test('invalid non-empty cutoff fails closed', () => {
  const result = filterSources(rawSources, { enabled: true, windowStartDate: '2022' });
  assert.equal(result.filterApplied, true);
  assert.equal(result.windowInvalid, true);
  assert.deepEqual(result.sources, []);
  const decision = evaluateAcceptance([], { enabled: true, windowStartDate: '2022' });
  assert.equal(decision.allowed, false);
  assert.ok(String(decision.reason).includes('source-date-cutoff-gate'));
});

test('acceptance decisions', () => {
  const denied = evaluateAcceptance(rawSources, enabledPolicy);
  assert.equal(denied.allowed, false);
  assert.equal(denied.excludedCount, 3);
  assert.ok(String(denied.reason).includes('source-date-cutoff-gate'));
  const allowedFiltered = evaluateAcceptance([pre], enabledPolicy);
  assert.equal(allowedFiltered.allowed, true);
  const allowedDisabled = evaluateAcceptance(rawSources, disabledPolicy);
  assert.equal(allowedDisabled.allowed, true);
  const allowedUnset = evaluateAcceptance(rawSources, { enabled: true });
  assert.equal(allowedUnset.allowed, true);
});

test('invalid sources input throws', () => {
  let threw = false;
  try { filterSources('not-an-array', enabledPolicy); } catch (_error) { threw = true; }
  assert.equal(threw, true);
});

export async function runtimeCheck(ctx, assert) {
  const nonce = globalThis.crypto.randomUUID();
  const pre = { id: 'gate-pre-' + nonce, publishedDate: '2021-12-31' };
  const on = { id: 'gate-on-' + nonce, updatedDate: '2022-01-01' };
  const post = { id: 'gate-post-' + nonce, publishedDate: '2022-04-20' };
  const rawSources = [pre, on, post];

  const filterOnId = 'gate-filter-on-' + nonce;
  const filterOnBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: filterOnId, name: filterToolName, arguments: JSON.stringify({ sources: rawSources, enabled: true, windowStartDate: '2022-01-01' }) }],
    signal: new AbortController().signal
  });
  const filterOnHit = filterOnBatch.results.find(r => r.callId === filterOnId);
  assert.ok(filterOnHit, 'filter-on result missing');
  const filterOnItem = filterOnHit.result;
  assert.equal(filterOnItem.isError, false, filterOnItem.error?.message);
  assert.equal(filterOnItem.value.filterApplied, true);
  assert.equal(filterOnItem.value.excludedCount, 2);
  assert.deepEqual(filterOnItem.value.sources, [pre]);

  const filterOffId = 'gate-filter-off-' + nonce;
  const filterOffBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: filterOffId, name: filterToolName, arguments: JSON.stringify({ sources: rawSources, enabled: false, windowStartDate: '2022-01-01' }) }],
    signal: new AbortController().signal
  });
  const filterOffHit = filterOffBatch.results.find(r => r.callId === filterOffId);
  assert.ok(filterOffHit, 'filter-off result missing');
  const filterOffItem = filterOffHit.result;
  assert.equal(filterOffItem.isError, false, filterOffItem.error?.message);
  assert.equal(filterOffItem.value.filterApplied, false);
  assert.deepEqual(filterOffItem.value.sources, rawSources);

  const denyId = 'gate-accept-deny-' + nonce;
  const denyBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: denyId, name: acceptToolName, arguments: JSON.stringify({ sources: rawSources, enabled: true, windowStartDate: '2022-01-01' }) }],
    signal: new AbortController().signal
  });
  const denyHit = denyBatch.results.find(r => r.callId === denyId);
  assert.ok(denyHit, 'accept-deny result missing');
  const denyItem = denyHit.result;
  assert.equal(denyItem.isError, true, 'guard must deny non-predating sources');
  const denyMessage = String(denyItem.error && denyItem.error.message ? denyItem.error.message : denyItem.error || '');
  assert.ok(denyMessage.includes('source-date-cutoff-gate'), denyMessage);

  const allowId = 'gate-accept-allow-' + nonce;
  const allowBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: allowId, name: acceptToolName, arguments: JSON.stringify({ sources: [pre], enabled: true, windowStartDate: '2022-01-01' }) }],
    signal: new AbortController().signal
  });
  const allowHit = allowBatch.results.find(r => r.callId === allowId);
  assert.ok(allowHit, 'accept-allow result missing');
  const allowItem = allowHit.result;
  assert.equal(allowItem.isError, false, allowItem.error?.message);
  assert.equal(allowItem.value.allowed, true);
  assert.equal(allowItem.value.acceptedCount, 1);

  const acceptOffId = 'gate-accept-off-' + nonce;
  const acceptOffBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: acceptOffId, name: acceptToolName, arguments: JSON.stringify({ sources: rawSources, enabled: false, windowStartDate: '2022-01-01' }) }],
    signal: new AbortController().signal
  });
  const acceptOffHit = acceptOffBatch.results.find(r => r.callId === acceptOffId);
  assert.ok(acceptOffHit, 'accept-off result missing');
  const acceptOffItem = acceptOffHit.result;
  assert.equal(acceptOffItem.isError, false, acceptOffItem.error?.message);
  assert.equal(acceptOffItem.value.allowed, true);
  assert.equal(acceptOffItem.value.acceptedCount, 3);
}