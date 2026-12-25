function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const suffix = globalThis.crypto.randomUUID();
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const definition = definitions.find((item) => item?.name === 'orchestrationPacsTransport' || item?.function?.name === 'orchestrationPacsTransport');
  assert.ok(definition, 'orchestrationPacsTransport must be registered');

  const availableId = 'available-studies-' + suffix;
  const fallbackStudiesId = 'fallback-studies-' + suffix;
  const fallbackSeriesId = 'fallback-series-' + suffix;
  const fallbackInstancesId = 'fallback-instances-' + suffix;
  const batch = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: availableId, name: 'orchestrationPacsTransport', arguments: JSON.stringify({ packageAvailable: true, callIntent: { resource: 'studies' } }) },
      { type: 'tool-call', id: fallbackStudiesId, name: 'orchestrationPacsTransport', arguments: JSON.stringify({ packageAvailable: false, callIntent: { resource: 'studies' } }) },
      { type: 'tool-call', id: fallbackSeriesId, name: 'orchestrationPacsTransport', arguments: JSON.stringify({ packageAvailable: false, callIntent: { resource: 'series' } }) },
      { type: 'tool-call', id: fallbackInstancesId, name: 'orchestrationPacsTransport', arguments: JSON.stringify({ packageAvailable: false, callIntent: { resource: 'instances' } }) }
    ],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch must return results');

  const availableHit = batch.results.find((entry) => entry.callId === availableId);
  assert.ok(availableHit, 'available-path result must exist');
  const availableItem = availableHit.result;
  assert.ok(availableItem, 'available-path item must exist');
  assert.equal(availableItem.isError, false, availableItem.error?.message);
  const availableValue = availableItem.value;
  assert.ok(availableValue, 'available-path value must exist');
  assert.equal(availableValue.fallback, false);
  assert.equal(availableValue.transport, 'dicomm-mcp');
  assert.equal(availableValue.resource, 'studies');
  assert.equal(availableValue.restPath, null);

  const fallbackCases = [
    { id: fallbackStudiesId, resource: 'studies', restPath: '/studies' },
    { id: fallbackSeriesId, resource: 'series', restPath: '/series' },
    { id: fallbackInstancesId, resource: 'instances', restPath: '/instances' }
  ];
  for (const expected of fallbackCases) {
    const hit = batch.results.find((entry) => entry.callId === expected.id);
    assert.ok(hit, 'fallback result must exist for ' + expected.resource);
    const item = hit.result;
    assert.ok(item, 'fallback item must exist for ' + expected.resource);
    assert.equal(item.isError, false, item.error?.message);
    const value = item.value;
    assert.ok(value, 'fallback value must exist for ' + expected.resource);
    assert.equal(value.fallback, true);
    assert.equal(value.transport, 'native-pacsclient');
    assert.equal(value.resource, expected.resource);
    assert.equal(value.restPath, expected.restPath);
  }

  const invalidId = 'invalid-resource-' + suffix;
  const invalidBatch = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: invalidId, name: 'orchestrationPacsTransport', arguments: JSON.stringify({ packageAvailable: false, callIntent: { resource: 'patients' } }) }
    ],
    signal: new AbortController().signal
  });
  assert.ok(invalidBatch && Array.isArray(invalidBatch.results), 'invalid-input batch must return results');
  const invalidHit = invalidBatch.results.find((entry) => entry.callId === invalidId);
  assert.ok(invalidHit, 'invalid-input result must exist');
  const invalidItem = invalidHit.result;
  assert.ok(invalidItem, 'invalid-input item must exist');
  assert.equal(invalidItem.isError, true, 'resource outside the Orthanc enum must be a protocol error');
  assert.ok(invalidItem.error, 'protocol error detail must be present');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const suffix = globalThis.crypto.randomUUID();

  const availableRun = await runTask({
    prompt: 'Resolve the PACS transport route for an available package, run ' + suffix,
    responses: [
      { tool: 'orchestrationPacsTransport', arguments: { packageAvailable: true, callIntent: { resource: 'studies' } } },
      'Route resolved.'
    ]
  });
  assert.ok(availableRun && Array.isArray(availableRun.requests), 'available run must return requests');
  assert.ok(availableRun.requests.length >= 2, 'available run must include prompt and completion');
  assert.ok(Array.isArray(availableRun.events), 'available run must return events');
  const availableCall = availableRun.events.find((event) => event.type === 'tool/call' && event.data.name === 'orchestrationPacsTransport');
  assert.ok(availableCall?.data?.callId, 'available tool call must have a callId');
  const availableMessage = availableRun.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === availableCall.data.callId)?.data?.message;
  assert.ok(availableMessage, 'available tool result message must exist');
  assert.notEqual(availableMessage.isError, true);
  const availablePayload = unwrap(availableMessage.content);
  assert.ok(availablePayload && typeof availablePayload === 'object', 'available payload must be an object');
  assert.equal(availablePayload.fallback, false);
  assert.equal(availablePayload.transport, 'dicomm-mcp');
  assert.equal(availablePayload.resource, 'studies');
  assert.equal(availablePayload.restPath, null);

  const fallbackRun = await runTask({
    prompt: 'Resolve the PACS transport fallback route for an unavailable package, run ' + suffix,
    responses: [
      { tool: 'orchestrationPacsTransport', arguments: { packageAvailable: false, callIntent: { resource: 'series' } } },
      'Fallback route resolved.'
    ]
  });
  assert.ok(fallbackRun && Array.isArray(fallbackRun.requests), 'fallback run must return requests');
  assert.ok(fallbackRun.requests.length >= 2, 'fallback run must include prompt and completion');
  assert.ok(Array.isArray(fallbackRun.events), 'fallback run must return events');
  const fallbackCall = fallbackRun.events.find((event) => event.type === 'tool/call' && event.data.name === 'orchestrationPacsTransport');
  assert.ok(fallbackCall?.data?.callId, 'fallback tool call must have a callId');
  const fallbackMessage = fallbackRun.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === fallbackCall.data.callId)?.data?.message;
  assert.ok(fallbackMessage, 'fallback tool result message must exist');
  assert.notEqual(fallbackMessage.isError, true);
  const fallbackPayload = unwrap(fallbackMessage.content);
  assert.ok(fallbackPayload && typeof fallbackPayload === 'object', 'fallback payload must be an object');
  assert.equal(fallbackPayload.fallback, true);
  assert.equal(fallbackPayload.transport, 'native-pacsclient');
  assert.equal(fallbackPayload.resource, 'series');
  assert.equal(fallbackPayload.restPath, '/series');
}
