// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, resolvePacsRoute } from './index.mjs';

test('positive', () => {
  const route = resolvePacsRoute({
    packageAvailable: false,
    callIntent: { resource: 'series' }
  });
  assert.equal(route.fallback, true);
  assert.equal(route.transport, 'native-pacsclient');
  assert.equal(route.restPath, '/series');
  assert.equal(route.resource, 'series');
});

test('negative', () => {
  const route = resolvePacsRoute({
    packageAvailable: true,
    callIntent: { resource: 'series' }
  });
  assert.equal(route.fallback, false);
  assert.equal(route.transport, 'dicomm-mcp');
  assert.equal(route.restPath, null);
  assert.equal(route.resource, 'series');
});

test('fallback covers the three Orthanc REST resources', () => {
  const s1 = resolvePacsRoute({ packageAvailable: false, callIntent: { resource: 'studies' } });
  const s2 = resolvePacsRoute({ packageAvailable: false, callIntent: { resource: 'series' } });
  const s3 = resolvePacsRoute({ packageAvailable: false, callIntent: { resource: 'instances' } });
  assert.equal(s1.restPath, '/studies');
  assert.equal(s2.restPath, '/series');
  assert.equal(s3.restPath, '/instances');
  assert.equal(s1.transport, 'native-pacsclient');
  assert.equal(s2.transport, 'native-pacsclient');
  assert.equal(s3.transport, 'native-pacsclient');
});

test('available package stays on dicomm-mcp for every resource', () => {
  for (const resource of ['studies', 'series', 'instances']) {
    const route = resolvePacsRoute({ packageAvailable: true, callIntent: { resource } });
    assert.equal(route.fallback, false);
    assert.equal(route.transport, 'dicomm-mcp');
    assert.equal(route.restPath, null);
  }
});

test('rejects malformed inputs', () => {
  assert.throws(() => resolvePacsRoute(null));
  assert.throws(() => resolvePacsRoute({ packageAvailable: 'false', callIntent: { resource: 'studies' } }));
  assert.throws(() => resolvePacsRoute({ packageAvailable: false, callIntent: { resource: 'patients' } }));
  assert.throws(() => resolvePacsRoute({ packageAvailable: false, callIntent: null }));
});

test('plugin identity and inject list', () => {
  assert.equal(name, 'orchestration-pacs-fallback');
  assert.equal(inject.length, 1);
  assert.equal(inject[0], 'tools');
});

export async function runtimeCheck(ctx, assert) {
  const availableId = globalThis.crypto.randomUUID();
  const fallbackId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: availableId,
        name: 'orchestrationPacsTransport',
        arguments: JSON.stringify({
          packageAvailable: true,
          callIntent: { resource: 'studies' }
        })
      },
      {
        type: 'tool-call',
        id: fallbackId,
        name: 'orchestrationPacsTransport',
        arguments: JSON.stringify({
          packageAvailable: false,
          callIntent: { resource: 'instances' }
        })
      }
    ],
    signal: new AbortController().signal
  });

  const availableHit = batch.results.find(r => r.callId === availableId);
  assert.ok(availableHit, 'available batch result is required');
  const availableItem = availableHit.result;
  assert.equal(availableItem.isError, false, availableItem.error?.message);
  assert.equal(availableItem.value.fallback, false);
  assert.equal(availableItem.value.transport, 'dicomm-mcp');
  assert.equal(availableItem.value.restPath, null);
  assert.equal(availableItem.value.resource, 'studies');

  const fallbackHit = batch.results.find(r => r.callId === fallbackId);
  assert.ok(fallbackHit, 'fallback batch result is required');
  const fallbackItem = fallbackHit.result;
  assert.equal(fallbackItem.isError, false, fallbackItem.error?.message);
  assert.equal(fallbackItem.value.fallback, true);
  assert.equal(fallbackItem.value.transport, 'native-pacsclient');
  assert.equal(fallbackItem.value.restPath, '/instances');
  assert.equal(fallbackItem.value.resource, 'instances');
}
