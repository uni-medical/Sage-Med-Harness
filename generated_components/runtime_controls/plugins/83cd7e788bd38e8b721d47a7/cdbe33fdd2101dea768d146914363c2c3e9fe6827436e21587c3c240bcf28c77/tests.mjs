// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseFinalDiagnosisMarker,
  evaluateEpisodeOutput,
  extractLastAssistantText
} from './index.mjs';

const activeState = () => ({
  sessionId: 'session-unit',
  episodeId: 'episode-unit',
  status: 'active',
  terminalDiagnosis: null,
  terminalText: null,
  rewardTriggered: false,
  stopReason: null
});

test('positive', () => {
  const initial = activeState();
  const output = '我已获得足够信息，最终诊断如下 [DIAGNOSIS: 肺炎]';
  const result = evaluateEpisodeOutput(initial, output);
  assert.equal(result.triggered, true);
  assert.ok(result.nextState);
  assert.equal(result.nextState.status, 'terminated');
  assert.equal(result.nextState.terminalDiagnosis, '肺炎');
  assert.equal(result.nextState.terminalText, '[DIAGNOSIS: 肺炎]');
  assert.equal(result.nextState.rewardTriggered, true);
  assert.equal(result.nextState.stopReason, 'final-diagnosis');
  const second = evaluateEpisodeOutput(result.nextState, output);
  assert.equal(second.triggered, false);
  assert.equal(second.nextState.rewardTriggered, true);
  assert.equal(second.reason, 'episodeNotActive');
});

test('negative', () => {
  const initial = activeState();
  const result = evaluateEpisodeOutput(initial, '请告诉我疼痛的具体位置。');
  assert.equal(result.triggered, false);
  assert.equal(result.nextState, initial);
  assert.equal(result.nextState.status, 'active');
  assert.equal(result.nextState.terminalDiagnosis, null);
  assert.equal(result.nextState.rewardTriggered, false);
  assert.equal(result.reason, 'noFinalMarker');
  const inMiddle = evaluateEpisodeOutput(initial, '[DIAGNOSIS: 肺炎] 还需要继续询问。');
  assert.equal(inMiddle.triggered, false);
  assert.equal(inMiddle.nextState.status, 'active');
  const lowercase = evaluateEpisodeOutput(initial, '结论 [diagnosis: 肺炎]');
  assert.equal(lowercase.triggered, false);
});

test('parse marker extraction', () => {
  assert.equal(parseFinalDiagnosisMarker(42), null);
  assert.equal(parseFinalDiagnosisMarker('普通回答'), null);
  assert.equal(parseFinalDiagnosisMarker('[DIAGNOSIS: 肺炎] 后续'), null);
  const trailing = parseFinalDiagnosisMarker('说明 [DIAGNOSIS: 肺炎] \n');
  assert.ok(trailing);
  assert.equal(trailing.diagnosis, '肺炎');
  assert.equal(trailing.markerText, '[DIAGNOSIS: 肺炎]');
  const earlier = parseFinalDiagnosisMarker('前缀 [DIAGNOSIS: 胃炎] 修正 [DIAGNOSIS: 肺炎]');
  assert.ok(earlier);
  assert.equal(earlier.diagnosis, '肺炎');
});

test('extract last assistant text', () => {
  const history = [
    { type: 'user/message', data: { content: [{ type: 'text', text: '医生你好' }] } },
    { type: 'assistant/message', data: { content: [{ type: 'text', text: '请描述症状' }] } },
    { type: 'tool/result', data: { content: '检查结果' } },
    { type: 'assistant/message', data: { content: [{ type: 'text', text: '最终 [DIAGNOSIS: 胃炎]' }] } }
  ];
  assert.equal(extractLastAssistantText(history), '最终 [DIAGNOSIS: 胃炎]');
  assert.equal(extractLastAssistantText({ messages: [{ role: 'assistant', content: '你好' }] }), '你好');
  assert.equal(extractLastAssistantText({ events: [{ type: 'turn/end', data: { turnId: 1 } }] }), '');
  assert.equal(extractLastAssistantText(null), '');
});

export async function runtimeCheck(ctx, assert) {
  const serviceName = 'medexEpisodeStopControl';
  const service = ctx.reflect.get(serviceName);
  assert.ok(service, 'medexEpisodeStopControl service not registered');
  const sessionId = `med-check-${globalThis.crypto.randomUUID()}`;
  let created = null;
  try {
    created = await ctx.agents.create({ sessionId });
    assert.ok(created && created.agent, 'agent creation failed');
    const agent = created.agent;
    assert.equal(typeof agent.cancel, 'function', 'agent.cancel must exist');
    const missing = service.registerEpisode({ sessionId });
    assert.equal(missing.ok, false);
    assert.ok(typeof missing.reason === 'string' && missing.reason.includes('rewardCallback'));
    let rewardCount = 0;
    let received = null;
    const registration = service.registerEpisode({
      sessionId,
      agent,
      rewardCallback: (payload) => {
        rewardCount += 1;
        received = payload;
      }
    });
    assert.equal(registration.ok, true, registration.reason);
    assert.equal(service.isAcceptingTurns(sessionId), true);
    const negative = await service.submitModelOutput(sessionId, '请再说明是否有发热。');
    assert.equal(negative.triggered, false);
    assert.equal(rewardCount, 0);
    assert.equal(service.getEpisodeState(sessionId).status, 'active');
    assert.equal(service.isAcceptingTurns(sessionId), true);
    const positiveOutput = '信息充分，最终诊断 [DIAGNOSIS: 合成验证诊断]';
    const positive = await service.submitModelOutput(sessionId, positiveOutput);
    assert.equal(positive.triggered, true);
    assert.equal(positive.status, 'terminated');
    assert.equal(positive.diagnosis, '合成验证诊断');
    assert.equal(rewardCount, 1);
    assert.ok(received);
    assert.equal(received.diagnosis, '合成验证诊断');
    assert.equal(service.isAcceptingTurns(sessionId), false);
    assert.equal(service.getEpisodeState(sessionId).status, 'terminated');
    const duplicate = await service.submitModelOutput(sessionId, positiveOutput);
    assert.equal(duplicate.triggered, false);
    assert.equal(rewardCount, 1);
  } finally {
    try {
      service?.clearEpisode(sessionId);
    } catch (error) {}
    if (created && typeof created.dispose === 'function') {
      try {
        await created.dispose();
      } catch (error) {}
    }
  }
}
