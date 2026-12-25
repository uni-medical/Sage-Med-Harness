// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, apply, shouldStopDiscussion, evaluateDiscussionRound } from './index.mjs';

test('positive', () => {
  assert.equal(shouldStopDiscussion({ roundCount: 3, maxRounds: 3, declines: [false, false] }), true);
  assert.equal(shouldStopDiscussion({ roundCount: 1, maxRounds: 5, declines: [true, true] }), true);
  const reached = evaluateDiscussionRound({ roundCount: 2, maxRounds: 2, declines: [false, false] });
  assert.equal(reached.stop, true);
  assert.equal(reached.reason, 'max-rounds');
  const declined = evaluateDiscussionRound({ roundCount: 1, maxRounds: 5, declines: [true, true] });
  assert.equal(declined.stop, true);
  assert.equal(declined.reason, 'all-declined');
});

test('negative', () => {
  assert.equal(shouldStopDiscussion({ roundCount: 3, maxRounds: 3, declines: [true, true], enabled: false }), false);
  const result = evaluateDiscussionRound({ roundCount: 1, maxRounds: 5, declines: [true, true], enabled: false });
  assert.equal(result.stop, false);
  assert.equal(result.reason, 'disabled');
});

test('below limit with partial declines continues', () => {
  const result = evaluateDiscussionRound({ roundCount: 2, maxRounds: 3, declines: [true, false] });
  assert.equal(result.stop, false);
  assert.equal(result.reason, 'continue');
  assert.equal(result.allDeclined, false);
});

test('empty responses and zero round boundary', () => {
  assert.equal(shouldStopDiscussion({ roundCount: 0, maxRounds: 1, declines: [] }), false);
  assert.equal(shouldStopDiscussion({ roundCount: 0, maxRounds: 1, declines: [true] }), true);
});

test('invalid inputs throw', () => {
  assert.throws(() => shouldStopDiscussion({ roundCount: 1, maxRounds: 0, declines: [] }), /maxRounds/);
  assert.throws(() => shouldStopDiscussion({ roundCount: 1, declines: [] }), /maxRounds/);
  assert.throws(() => shouldStopDiscussion({ roundCount: -1, maxRounds: 2, declines: [] }), /roundCount/);
  assert.throws(() => shouldStopDiscussion({ roundCount: 1, maxRounds: 2, declines: [1] }), /declines/);
  assert.throws(() => shouldStopDiscussion({ roundCount: 1, maxRounds: 2, declines: [], enabled: 'yes' }), /enabled/);
});

test('exports and disabled evaluation without limit', () => {
  assert.equal(name, 'discussion-round-limit-stop');
  assert.equal(Array.isArray(inject), true);
  assert.equal(typeof apply, 'function');
  assert.equal(shouldStopDiscussion({ roundCount: 5, declines: [true], enabled: false }), false);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('discussionRoundLimitStop');
  assert.ok(service, 'discussionRoundLimitStop 服务未注册');
  const id = globalThis.crypto.randomUUID();
  const sidStop = `drls-stop-${id}`;
  const sidDecline = `drls-decline-${id}`;
  const sidOff = `drls-off-${id}`;
  try {
    service.configureSession(sidStop, { maxRounds: 2, enabled: true });
    service.reportDeclines(sidStop, [false, false]);
    const first = service.handleRoundEnd(sidStop, { roundCount: 1 });
    assert.equal(first.stop, false, '第一轮未达上限且无人退出，应继续');
    assert.equal(first.reason, 'continue');
    assert.equal(service.getState(sidStop).stopped, false);

    service.reportDeclines(sidStop, [false, false]);
    const second = service.handleRoundEnd(sidStop, { roundCount: 2 });
    assert.equal(second.stop, true, '达到最大轮数应终止');
    assert.equal(second.reason, 'max-rounds');
    assert.equal(service.getState(sidStop).stopped, true);

    service.configureSession(sidDecline, { maxRounds: 5, enabled: true });
    service.reportDeclines(sidDecline, [true, true]);
    const decline = service.handleRoundEnd(sidDecline, { roundCount: 1 });
    assert.equal(decline.stop, true, '全体不再贡献应终止');
    assert.equal(decline.reason, 'all-declined');

    service.configureSession(sidOff, { maxRounds: 2, enabled: false });
    service.reportDeclines(sidOff, [true, true]);
    const off = service.handleRoundEnd(sidOff, { roundCount: 2 });
    assert.equal(off.stop, false, '停用后即使满足条件也应继续');
    assert.equal(off.reason, 'disabled');
    assert.equal(service.getState(sidOff).stopped, false);
  } finally {
    service.releaseSession(sidStop);
    service.releaseSession(sidDecline);
    service.releaseSession(sidOff);
  }
}