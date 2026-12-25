// Deterministic, dependency-free ESM acceptance checks for agent3-routing-control.

const SERVICE_NAME = 'medAgent3RoutingControl';
const SLOT_EVENT = 'medAgent3RoutingControl/slot';

function bindSub(ctx, name, listener) {
  const off = ctx.on(name, listener, { global: true });
  if (typeof off === 'function') return off;
  if (off && typeof off.dispose === 'function') return () => off.dispose();
  return () => {};
}

function initialEvent(sentenceId, deviceRelated, duplicate, initialClassification) {
  return { sentenceId, stage: 'initial', deviceRelated, duplicate, initialClassification };
}

function secondaryEvent(sentenceId, secondaryClassification) {
  return { sentenceId, stage: 'secondary', secondaryClassification };
}

function tail(record, expected) {
  for (const [key, value] of Object.entries(expected)) {
    if (record[key] !== value) return false;
  }
  return true;
}

async function checkRuntime(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `${SERVICE_NAME} service not registered`);
  assert.equal(typeof service.routeSentence, 'function', 'routeSentence must be provided');
  assert.equal(typeof service.isEnabled, 'function', 'isEnabled must be provided');
  assert.equal(typeof service.setEnabled, 'function', 'setEnabled must be provided');

  const prior = service.isEnabled();
  const base = `rc-${globalThis.crypto.randomUUID()}`;
  const seen = [];
  const off = bindSub(ctx, SLOT_EVENT, (payload) => {
    if (payload && typeof payload.sentenceId === 'string' && payload.sentenceId.startsWith(base)) {
      seen.push(payload);
    }
  });

  const records = (suffix) => seen.filter((p) => p.sentenceId === `${base}:${suffix}`);

  try {
    service.setEnabled(true);
    assert.equal(service.isEnabled(), true, 'setEnabled(true) must be observable');

    // Positive / intervention paths.
    const rDevice = service.routeSentence(initialEvent(`${base}:device`, true, false, 'unclassified'));
    assert.deepEqual(
      { sentenceId: rDevice.sentenceId, nextSlot: rDevice.nextSlot },
      { sentenceId: `${base}:device`, nextSlot: 'review' },
      'device-related sentence must route to review'
    );
    assert.equal(typeof rDevice.reason, 'string');

    const rDeviceClassified = service.routeSentence(initialEvent(`${base}:device-cls`, true, false, 'classified'));
    assert.equal(rDeviceClassified.nextSlot, 'review', 'device-related sentence routes to review regardless of initial classification');

    const rDupUncls = service.routeSentence(initialEvent(`${base}:dup-uncls`, false, true, 'unclassified'));
    assert.equal(rDupUncls.nextSlot, 'review', 'duplicate + unclassified must route directly to review');

    const rSecOther = service.routeSentence(secondaryEvent(`${base}:sec-other`, 'Other'));
    assert.equal(rSecOther.nextSlot, 'review', 'secondary Other must be upgraded to review');

    const rSecUncls = service.routeSentence(secondaryEvent(`${base}:sec-uncls`, 'unclassified'));
    assert.equal(rSecUncls.nextSlot, 'review', 'secondary unclassified must be upgraded to review');

    // Unchanged paths.
    const rUncls = service.routeSentence(initialEvent(`${base}:uncls`, false, false, 'unclassified'));
    assert.equal(rUncls.nextSlot, 'secondary', 'plain unclassified must go to secondary');

    const rCls = service.routeSentence(initialEvent(`${base}:cls`, false, false, 'classified'));
    assert.equal(rCls.nextSlot, 'anatomical', 'classified must go to anatomical');

    const rDupCls = service.routeSentence(initialEvent(`${base}:dup-cls`, false, true, 'classified'));
    assert.equal(rDupCls.nextSlot, 'anatomical', 'duplicate but classified stays anatomical');

    const rSecCls = service.routeSentence(secondaryEvent(`${base}:sec-cls`, 'Vitro'));
    assert.equal(rSecCls.nextSlot, 'anatomical', 'secondary specific classification goes anatomical');

    // Disabled baseline.
    service.setEnabled(false);
    assert.equal(service.isEnabled(), false, 'setEnabled(false) must be observable');

    const rDeviceOff = service.routeSentence(initialEvent(`${base}:device-off`, true, false, 'unclassified'));
    assert.equal(rDeviceOff.nextSlot, 'secondary', 'disabled: device sentence falls back to secondary');

    const rDupOff = service.routeSentence(initialEvent(`${base}:dup-off`, false, true, 'unclassified'));
    assert.equal(rDupOff.nextSlot, 'secondary', 'disabled: duplicate unclassified falls back to secondary');

    const rSecOtherOff = service.routeSentence(secondaryEvent(`${base}:sec-other-off`, 'Other'));
    assert.equal(rSecOtherOff.nextSlot, 'terminal', 'disabled: secondary Other terminates');

    const rSecUnclsOff = service.routeSentence(secondaryEvent(`${base}:sec-uncls-off`, 'unclassified'));
    assert.equal(rSecUnclsOff.nextSlot, 'terminal', 'disabled: secondary unclassified terminates');

    await Promise.resolve();

    // Event bus delivery: exactly one notification per routed sentence with consistent payload.
    assert.equal(records('device').length, 1, 'device event delivered once');
    assert.ok(tail(records('device')[0], { nextSlot: 'review' }), 'device event payload must say review');
    assert.equal(records('device').filter((p) => p.nextSlot === 'secondary').length, 0, 'device event never enters secondary');
    assert.equal(records('dup-uncls').length, 1);
    assert.ok(tail(records('dup-uncls')[0], { nextSlot: 'review' }));
    assert.equal(records('sec-other').length, 1);
    assert.ok(tail(records('sec-other')[0], { nextSlot: 'review' }));
    assert.equal(records('sec-uncls').length, 1);
    assert.ok(tail(records('sec-uncls')[0], { nextSlot: 'review' }));
    assert.equal(records('uncls').length, 1);
    assert.ok(tail(records('uncls')[0], { nextSlot: 'secondary' }));
    assert.equal(records('cls').length, 1);
    assert.ok(tail(records('cls')[0], { nextSlot: 'anatomical' }));
    assert.equal(records('device-off').length, 1);
    assert.ok(tail(records('device-off')[0], { nextSlot: 'secondary' }));
    assert.equal(records('sec-other-off').length, 1);
    assert.ok(tail(records('sec-other-off')[0], { nextSlot: 'terminal' }));

    // Boundary / rejection paths.
    assert.throws(() => service.setEnabled('true'), TypeError, 'non-boolean enable flag rejected');
    assert.equal(service.isEnabled(), false, 'rejected enable flag must not change state');
    assert.throws(() => service.routeSentence(null), TypeError, 'null event rejected');
    assert.throws(
      () => service.routeSentence({ sentenceId: `${base}:bad-stage`, stage: 'bogus' }),
      TypeError,
      'unknown stage rejected'
    );
    assert.throws(
      () => service.routeSentence(initialEvent(`${base}:bad-flag`, 'yes', false, 'classified')),
      TypeError,
      'non-boolean deviceRelated rejected'
    );
  } finally {
    service.setEnabled(prior);
    off();
  }
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role === 'orchestration') {
    await checkRuntime(ctx, assert);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  // The plugin registers no tools; a single completed model turn suffices.
  const result = await runTask({
    prompt: 'Compute the sentence routing decision summary for the synthetic event set. Reply with a brief confirmation.',
    responses: ['Radiology sentence routing controls reviewed; no model-side tools required.']
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(result.requests.length >= 1, 'at least one model request observed');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  const end = [...result.events].reverse().find((e) => e.type === 'turn/end');
  assert.ok(end, 'turn/end event must be present');
  assert.equal(end.data?.reason?.kind, 'completed', 'task turn must complete normally');

  // Re-check the live service mounted in the integration host.
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `${SERVICE_NAME} service not registered in integration host`);
  const prior = service.isEnabled();
  const base = `ic-${globalThis.crypto.randomUUID()}`;
  try {
    service.setEnabled(true);
    const hit = service.routeSentence(initialEvent(`${base}:device`, true, false, 'unclassified'));
    assert.equal(hit.nextSlot, 'review', 'device sentence routed to review');
  } finally {
    service.setEnabled(prior);
  }
}
