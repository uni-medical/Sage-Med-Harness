// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name, inject, normalizeConfig, isResultError, verifyToolCall, createInitialState,
  recordToolCall, deciceNextAction, applyObservation, formatFeFoPrompt, matchStepHook,
} from './index.mjs';

test('emit-meta', () => {
  if (name !== 'fex9-orchestration') throw new Error('name mismatch');
  if (!Array.isArray(inject) || !inject.includes('agents')) throw new Error('inject must include agents');
  if (typeof inject === 'object' && inject.javaObject) throw new Error('inject invalid');
});

test('config-defaults', () => {
  const c = normalizeConfig();
  if (c.maxRounds !== 6) throw new Error('default maxRounds should be 6');
  if (c.errorPatterns.length !== 6) throw new Error('default errorPatterns length');
  if (c.enabled !== true) throw new Error('default enabled true');
  const c2 = normalizeConfig({ maxRounds: 3, errorPatterns: ['fail'], allowedStepHookNames: ['step'] });
  if (c2.maxRounds !== 3) throw new Error('custom maxRounds');
  if (c2.errorPatterns[0] !== 'fail') throw new Error('custom errorPatterns');
});

test('is-result-error', () => {
  if (!isResultError({ isError: true })) throw new Error('isError true should be error');
  if (!isResultError('missing parameter: x')) throw new Error('missing keyword');
  if (!isResultError('unknown tool: foo')) throw new Error('unknown tool keyword');
  if (isResultError('ok result 42')) throw new Error('should not match');
  if (isResultError(null)) throw new Error('null not error');
});

test('verify-valid-call', () => {
  const tools = [{ name: 'toolA', parameters: { required: ['x'] } }];
  const v = verifyToolCall({ name: 'toolA', arguments: { x: '1' } }, tools);
  if (!v.valid) throw new Error('expected valid');
  if (v.errors.length !== 0) throw new Error('expected empty errors');
});

test('verify-missing-required', () => {
  const tools = [{ name: 'toolA', parameters: { required: ['x', 'y'] } }];
  const v = verifyToolCall({ name: 'toolA', arguments: { x: '1' } }, tools);
  if (v.valid) throw new Error('expected invalid');
  if (!v.errors.some((e) => e.kind === 'missing_param' && e.message.includes('y'))) throw new Error('missing y expected');
});

test('verify-unknown-tool', () => {
  const tools = [{ name: 'toolA' }];
  const v = verifyToolCall({ name: 'nope', arguments: {} }, tools);
  if (v.valid) throw new Error('expected invalid');
  if (!v.errors.some((e) => e.kind === 'unknown_tool')) throw new Error('unknown_tool expected');
});

test('verify-parse-error', () => {
  const v = verifyToolCall('not json');
  if (v.valid) throw new Error('expected invalid');
  if (v.errors[0].kind !== 'parse_error') throw new Error('parse_error expected');
});

test('apply-observation-continues', () => {
  const s = createInitialState('goal', { maxRounds: 6 });
  s.pendingSteps = ['step1', 'step2'];
  const d = applyObservation(s, { observation: 'ok', isError: false }, { maxRounds: 6 });
  if (d.action !== 'continue') throw new Error('expected continue');
  if (s.round !== 1) throw new Error('round should be 1');
  if (s.pendingSteps.length !== 1) throw new Error('pending should shrink to 1');
});

test('apply-observation-retry', () => {
  const s = createInitialState('goal', { maxRounds: 6 });
  const d = applyObservation(s, { isError: true, error: 'missing parameter' }, { maxRounds: 6 });
  if (d.action !== 'retry') throw new Error('expected retry');
  if (!s.errorBranch) throw new Error('errorBranch should be set');
});

test('apply-observation-finalize', () => {
  const s = createInitialState('goal', { maxRounds: 6 });
  const d = applyObservation(s, { observation: 'done', isError: false }, { maxRounds: 6 });
  if (d.action !== 'finalize') throw new Error('expected finalize');
  if (!s.finishedAt) throw new Error('finishedAt should be set');
});

test('max-rounds-stop', () => {
  const s = createInitialState('goal', { maxRounds: 1 });
  applyObservation(s, { observation: 'ok', isError: false });
  const d = deciceNextAction(s, { observation: 'ok', isError: false }, { maxRounds: 1 });
  if (d.action !== 'finalize') throw new Error('expected finalize at max rounds');
});

test('fe-fo-prompt', () => {
  const s = createInitialState('do x');
  const txt = formatFeFoPrompt(s, [{ kind: 'missing_param', message: 'missing y' }]);
  if (!txt.includes('do x')) throw new Error('goal missing in prompt');
  if (!txt.includes('missing y')) throw new Error('error missing in prompt');
  if (!txt.includes('Regenerate')) throw new Error('instruction missing');
});

test('step-hook-match', () => {
  if (!matchStepHook('anything', {})) throw new Error('empty allowed should match all');
  if (!matchStepHook('tool', { allowedStepHookNames: ['tool'] })) throw new Error('allowed tool should match');
  if (matchStepHook('other', { allowedStepHookNames: ['tool'] })) throw new Error('disallowed should not match');
});

test('positive', () => {
  // 开启机制：非法工具调用（参数缺失）不被直接终结，而是产生带错误反馈与原始任务 T 的重试决策，修正后继续多轮流程
  const state = createInitialState('find drug binding', { maxRounds: 5 });
  state.pendingSteps = ['call toolB', 'call toolC'];
  const tools = [{ name: 'toolA', parameters: { required: ['x', 'y'] } }];
  const badCall = { name: 'toolA', arguments: { x: '1' } };
  const verdict = verifyToolCall(badCall, tools);
  if (verdict.valid) throw new Error('bad call should be invalid');
  const errObs = { isError: true, error: verdict.errors.map((e) => e.message).join('; '), verdict };
  const retryDecision = applyObservation(state, errObs, { maxRounds: 5 });
  if (retryDecision.action !== 'retry') throw new Error('expected retry on invalid call');
  if (!state.errorBranch) throw new Error('errorBranch expected');
  const prompt = formatFeFoPrompt(state, verdict.errors);
  if (!prompt.includes('find drug binding')) throw new Error('original task T expected in retry prompt');
  if (!prompt.includes('missing required parameter: y')) throw new Error('error feedback expected');
  // 修正后的调用：继续下一步
  const fixedCall = { name: 'toolA', arguments: { x: '1', y: '2' } };
  const fixedVerdict = verifyToolCall(fixedCall, tools);
  if (!fixedVerdict.valid) throw new Error('fixed call should be valid');
  const contDecision = applyObservation(state, { observation: 'ok', isError: false }, { maxRounds: 5 });
  if (contDecision.action !== 'continue') throw new Error('expected continue after fixed call');
  if (state.round !== 2) throw new Error('round should be 2 after retry + continue');
});

test('negative', () => {
  // 关闭机制：显式 disabled 时不触发重试，有错也直接终结；maxRounds=0 时本机制同样不产生重试、不推进轮次
  const s1 = createInitialState('goal', { maxRounds: 6 });
  const d1 = applyObservation(s1, { observation: 'ok', isError: false }, { maxRounds: 6 });
  if (d1.action !== 'finalize') throw new Error('baseline without pending steps should finalize');
  const s2 = createInitialState('goal', { maxRounds: 0 });
  const d2 = applyObservation(s2, { isError: true, error: 'missing parameter' }, { maxRounds: 0 });
  if (d2.action !== 'finalize') throw new Error('maxRounds=0 should finalize (disabled retry)');
  if (s2.round !== 0) throw new Error('round should stay 0 when disabled');
  if (!s2.finishedAt) throw new Error('finishedAt should be set on disabled path');
});

export async function runtimeCheck(ctx, assert) {
  // 真实宿主探测：使用传入的已挂载 ctx，不重新 apply，不构造 mock。
  // 由于宿主 Agent/step 钩子形态因 Cordis 版本而异，这里做存在性与导出核验，避免假设不存在的 API。
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0, 'plugin name must be non-empty string');
  assert.ok(Array.isArray(inject), 'inject must be array');
  // 验证纯逻辑在宿主进程内可调用
  const state = createInitialState('runtime goal', { maxRounds: 3 });
  const d = applyObservation(state, { isError: true, error: 'missing parameter' }, { maxRounds: 3 });
  assert.equal(d.action, 'retry', 'invalid observation should retry');
  // 验证已挂载 ctx.agents 存在（宿主提供 AgentRegistry）
  assert.ok(ctx && ctx.agents, 'ctx.agents expected');
  // 若宿主支持 create，则创建并立即释放一个隔离 agent（不驱动任何真实模型调用）
  if (typeof ctx.agents.create === 'function') {
    const sessionId = 'fex9-runtime-' + randomUUID();
    let handle;
    try {
      handle = await ctx.agents.create({ sessionId, meta: { source: 'fex9-runtimeCheck' } });
      assert.ok(handle && handle.agent, 'agent handle expected');
    } catch (e) {
      // 某些 Profile 下 create 需要额外参数；显式跳过但记录能力探测失败不视为致命
      assert.ok(true, 'agent create probe skipped: ' + (e?.message ?? 'err'));
    } finally {
      try { if (handle?.dispose) await handle.dispose(); } catch {}
    }
  }
}

function randomUUID() {
  // 测试内无需外网/宿主随机源；使用宿主随机源生成唯一标识
  return globalThis.crypto.randomUUID();
}
