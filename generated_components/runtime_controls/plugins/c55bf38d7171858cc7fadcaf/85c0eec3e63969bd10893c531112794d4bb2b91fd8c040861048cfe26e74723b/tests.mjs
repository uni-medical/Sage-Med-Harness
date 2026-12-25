// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSentenceRoute } from './index.mjs';

function initial(sentenceId, deviceRelated, duplicate, initialClassification) {
  return { sentenceId, stage: 'initial', deviceRelated, duplicate, initialClassification };
}

function secondary(sentenceId, secondaryClassification) {
  return { sentenceId, stage: 'secondary', secondaryClassification };
}

test('positive', () => {
  assert.equal(resolveSentenceRoute(initial('p-device-unclassified', true, false, 'unclassified'), true).nextSlot, 'review');
  assert.equal(resolveSentenceRoute(initial('p-device-classified', true, false, 'classified'), true).nextSlot, 'review');
  assert.equal(resolveSentenceRoute(initial('p-duplicate-unclassified', false, true, 'unclassified'), true).nextSlot, 'review');
  assert.equal(resolveSentenceRoute(secondary('p-secondary-unclassified', 'unclassified'), true).nextSlot, 'review');
  assert.equal(resolveSentenceRoute(secondary('p-secondary-other', 'Other'), true).nextSlot, 'review');
});

test('negative', () => {
  const baseEvent = initial('n-dedicated-device-unclassified', true, false, 'unclassified');
  assert.equal(resolveSentenceRoute(baseEvent, true).nextSlot, 'review');
  assert.equal(resolveSentenceRoute(baseEvent, false).nextSlot, 'secondary');
  assert.equal(resolveSentenceRoute(initial('n-duplicate-unclassified', false, true, 'unclassified'), false).nextSlot, 'secondary');
  assert.equal(resolveSentenceRoute(secondary('n-secondary-other', 'Other'), false).nextSlot, 'terminal');
  assert.equal(resolveSentenceRoute(secondary('n-secondary-unclassified', 'unclassified'), false).nextSlot, 'terminal');
});

test('boundary and unchanged paths', () => {
  assert.equal(resolveSentenceRoute(initial('b-duplicate-classified', false, true, 'classified'), true).nextSlot, 'anatomical');
  assert.equal(resolveSentenceRoute(initial('b-unclassified', false, false, 'unclassified'), true).nextSlot, 'secondary');
  assert.equal(resolveSentenceRoute(initial('b-classified', false, false, 'classified'), true).nextSlot, 'anatomical');
  assert.equal(resolveSentenceRoute(secondary('b-secondary-classified', 'Vitro'), true).nextSlot, 'anatomical');
  assert.equal(resolveSentenceRoute(initial('b-disabled-unclassified', false, false, 'unclassified'), false).nextSlot, 'secondary');
  assert.equal(resolveSentenceRoute(initial('b-disabled-classified', false, false, 'classified'), false).nextSlot, 'anatomical');
  assert.equal(resolveSentenceRoute(secondary('b-disabled-secondary-classified', 'Vitro'), false).nextSlot, 'anatomical');
  assert.equal(resolveSentenceRoute(initial('b-disabled-device-classified', true, false, 'classified'), false).nextSlot, 'anatomical');
});

test('invalid inputs rejected', () => {
  const valid = initial('v-initial', false, false, 'classified');
  assert.throws(() => resolveSentenceRoute(valid, 'true'), TypeError);
  assert.throws(() => resolveSentenceRoute(null, true), TypeError);
  assert.throws(() => resolveSentenceRoute([], true), TypeError);
  assert.throws(() => resolveSentenceRoute({ ...valid, stage: 'other' }, true), TypeError);
  assert.throws(() => resolveSentenceRoute({ ...valid, deviceRelated: 'yes' }, true), TypeError);
  assert.throws(() => resolveSentenceRoute({ ...valid, duplicate: 1 }, true), TypeError);
  assert.throws(() => resolveSentenceRoute({ ...valid, initialClassification: 'Other' }, true), TypeError);
  assert.throws(() => resolveSentenceRoute({ ...valid, sentenceId: '' }, true), TypeError);
  assert.throws(() => resolveSentenceRoute({ sentenceId: 'v-seccondary', stage: 'secondary', secondaryClassification: '' }, true), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medAgent3RoutingControl');
  assert.ok(service, 'medAgent3RoutingControl service not registered');
  assert.equal(typeof service.routeSentence, 'function');
  assert.equal(typeof service.isEnabled, 'function');
  assert.equal(typeof service.setEnabled, 'function');

  const base = `rc-${globalThis.crypto.randomUUID()}`;
  const seen = [];
  const off = ctx.on('medAgent3RoutingControl/slot', (payload) => {
    if (payload && typeof payload.sentenceId === 'string' && payload.sentenceId.startsWith(base)) seen.push(payload);
  }, { global: true });
  const prior = service.isEnabled();
  const initialEvent = (suffix, deviceRelated, duplicate, initialClassification) => ({
    sentenceId: `${base}:${suffix}`,
    stage: 'initial',
    deviceRelated,
    duplicate,
    initialClassification
  });
  const secondaryEvent = (suffix, secondaryClassification) => ({
    sentenceId: `${base}:${suffix}`,
    stage: 'secondary',
    secondaryClassification
  });

  try {
    service.setEnabled(true);
    const rDevice = service.routeSentence(initialEvent('device', true, false, 'unclassified'));
    assert.equal(rDevice.nextSlot, 'review');
    assert.equal(rDevice.sentenceId, `${base}:device`);
    assert.equal(service.routeSentence(initialEvent('duplicate', false, true, 'unclassified')).nextSlot, 'review');
    assert.equal(service.routeSentence(initialEvent('unclassified', false, false, 'unclassified')).nextSlot, 'secondary');
    assert.equal(service.routeSentence(initialEvent('classified', false, false, 'classified')).nextSlot, 'anatomical');
    assert.equal(service.routeSentence(initialEvent('duplicate-classified', false, true, 'classified')).nextSlot, 'anatomical');
    assert.equal(service.routeSentence(secondaryEvent('sec-other', 'Other')).nextSlot, 'review');
    assert.equal(service.routeSentence(secondaryEvent('sec-unclassified', 'unclassified')).nextSlot, 'review');
    assert.equal(service.routeSentence(secondaryEvent('sec-classified', 'Vitro')).nextSlot, 'anatomical');

    service.setEnabled(false);
    assert.equal(service.routeSentence(initialEvent('disabled-device', true, false, 'unclassified')).nextSlot, 'secondary');
    assert.equal(service.routeSentence(secondaryEvent('disabled-other', 'Other')).nextSlot, 'terminal');

    await Promise.resolve();
    const find = (suffix) => seen.filter((payload) => payload.sentenceId === `${base}:${suffix}`);
    const deviceEvents = find('device');
    assert.equal(deviceEvents.length, 1, 'device event must be delivered once');
    assert.equal(deviceEvents[0].nextSlot, 'review');
    assert.equal(deviceEvents.filter((payload) => payload.nextSlot === 'secondary').length, 0, 'device event must not enter secondary slot');
    assert.equal(find('unclassified').length, 1);
    assert.equal(find('unclassified')[0].nextSlot, 'secondary');
    assert.equal(find('sec-other').length, 1);
    assert.equal(find('sec-other')[0].nextSlot, 'review');
    assert.equal(find('disabled-device')[0].nextSlot, 'secondary');
    assert.equal(find('disabled-other')[0].nextSlot, 'terminal');
    assert.equal(deviceEvents.concat(find('sec-other')).every((payload) => payload.nextSlot !== 'terminal'), true);
  } finally {
    service.setEnabled(prior);
    if (typeof off === 'function') off();
    else if (off && typeof off.dispose === 'function') off.dispose();
  }
}
