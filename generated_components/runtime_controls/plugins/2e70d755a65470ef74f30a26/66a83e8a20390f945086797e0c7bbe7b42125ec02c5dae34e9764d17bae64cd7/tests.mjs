// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  initState, processStep, splitHistory, summarizeCompose, buildPromptView,
  stepCounterKey, summaryKey
} from './index.mjs';

const ok = (cond, msg) => assert.ok(cond, msg);
const eq = (a, b, msg) => assert.deepEqual(a, b, msg);

// 纯逻辑：窗口划分与触发粒度
function unitSplit() {
  const h = [['a1','o1'],['a2','o2'],['a3','o3'],['a4','o4']];
  let s = { ...initState(2, 4096, 'Q'), history: h.slice(0, 3), step: 3 };
  const r = processStep(s, h[3], { prompt: 'Q' });
  ok(r.triggered === true, '第 4 步应触发摘要');
  eq(r.Hdist, [['a1','o1'],['a2','o2']], 'Hdist 应为前 2 对');
  eq(r.Hrec, [['a3','o3'],['a4','o4']], 'Hrec 应为最近 2 对');
}

function unitTrigger() {
  let s = initState(3, 4096, 'Q1');
  const r1 = processStep(s, ['a1','o1'], { prompt: 'Q1' });
  ok(r1.triggered === false, 'j=1 不应触发');
  const r2 = processStep(r1.state, ['a2','o2'], { prompt: 'Q1' });
  ok(r2.triggered === false, 'j=2 不应触发');
  const r3 = processStep(r2.state, ['a3','o3'], { prompt: 'Q1' });
  ok(r3.triggered === true, 'j=3 应触发');
  ok(r3.state.step === 3, 'step 应为 3');
  ok(String(r3.state.summary).length > 0, '应生成摘要');
  ok(r3.summary.length > 0, '返回摘要');
  ok(r3.within === true, '窗口内应保留完整历史');
  ok(r3.view.includes('[PAIR]'), '视图应含原始交互对');
}

function unitRetention() {
  let s = initState(2, 4096, 'Q');
  for (let i = 1; i <= 5; i++) {
    const r = processStep(s, ['a' + i, 'o' + i], { prompt: 'Q' });
    s = r.state;
    ok(s.history.length === i, '完整原始历史应保留: ' + i);
    if (r.triggered) ok(String(s.summary || '').includes('a' + i) || String(s.summary || '').includes('Rec'), '触发步摘要应基于近期窗口');
  }
  ok(s.history.length === 5, '历史不应被压缩');
}

function unitSummaryReplacement() {
  let s = initState(2, 4096, 'Q');
  const r1 = processStep(s, ['a1','o1'], { prompt: 'Q' });
  s = r1.state;
  const r2 = processStep(s, ['a2','o2'], { prompt: 'Q' });
  s = r2.state;
  const firstSum = s.summary;
  const r3 = processStep(s, ['a3','o3'], { prompt: 'Q' });
  s = r3.state;
  const r4 = processStep(s, ['a4','o4'], { prompt: 'Q' });
  s = r4.state;
  ok(s.summary !== firstSum, '触发时摘要应被替换');
  ok(s.summary.includes('Prev:'), '新摘要应综合旧摘要历史');
}

function unitWindowThreshold() {
  let s = initState(1, 6, 'Q');
  const r1 = processStep(s, ['a1','o1'], { prompt: 'Q' });
  ok(r1.within === false, '超阈值应标记非窗口内');
  const v = buildPromptView(r1.state);
  ok(v.length > 6, '超阈值视图长度应大于阈值');
}

function unitQueryIsolation() {
  let a = initState(2, 4096, 'Q');
  let b = initState(2, 4096, 'Q');
  for (let i = 1; i <= 2; i++) {
    a = processStep(a, ['a' + i, 'o' + i], { prompt: 'Q' }).state;
    b = processStep(b, ['b' + i, 'o' + i], { prompt: 'Q' }).state;
  }
  ok(a.summary !== b.summary, '不同轨迹应产生不同摘要');
}

test('positive', () => {
  let s = initState(3, 4096, 'hidden cancer');
  const r1 = processStep(s, ['a1','o1'], { prompt: 'hidden cancer' });
  const r3 = processStep(processStep(r1.state, ['a2','o2'], { prompt: 'hidden cancer' }).state, ['a3','o3'], { prompt: 'hidden cancer' });
  ok(r3.triggered === true, '第 3 步应触发回溯摘要');
  ok(r3.state.history.length === 3, '原始历史完整保留');
  ok(String(r3.state.summary).includes('Rec:'), '摘要含近期窗口');
  ok(r3.view.includes('[SUMMARY]') && r3.view.includes('[PAIR]'), '视图同时含摘要与完整历史');
});

test('negative', () => {
  let s = initState(3, 4096, 'hidden cancer');
  const r1 = processStep(s, ['a1','o1'], { prompt: 'hidden cancer' });
  const r2 = processStep(r1.state, ['a2','o2'], { prompt: 'hidden cancer' });
  ok(r1.triggered === false && r2.triggered === false, '未达窗口步不应触发');
  ok(r1.state.history.length === 1 && r2.state.history.length === 2, '历史仍只追加');
  ok(!r2.state.summary, '未触发前不应有摘要');
});

test('unit: split', unitSplit);
test('unit: trigger', unitTrigger);
test('unit: retention', unitRetention);
test('unit: replacement', unitSummaryReplacement);
test('unit: threshold', unitWindowThreshold);
test('unit: isolation', unitQueryIsolation);

export async function runtimeCheck(ctx, assert) {
  const store = ctx.reflect?.get?.('dsh-retro-sum');
  assert.ok(store && typeof store.observeStep === 'function', '应注册 dsh-retro-sum 服务');
  store.states.delete('default');
  const asm0 = await ctx.systemPrompt.assemble({});
  assert.ok(asm0 && asm0.sections, 'assemble 应返回 sections');
  const before = JSON.stringify(asm0.sections);
  const tag = 'rc-' + Date.now();
  const w = store.windowSize ?? 10;
  const total = w * 3;
  let last = null;
  for (let i = 1; i <= total; i++) {
    last = await store.observeStep('default', [tag + '-a' + i, 'o' + i], { prompt: 'Q' });
    assert.ok(last.triggered === (i % w === 0), '触发应与窗口步对齐: ' + i);
  }
  assert.ok(last.triggered === true, '第 ' + total + ' 步应触发');
  assert.ok(last.state.history.length === total, '原始历史应完整保留');
  const asm1 = await ctx.systemPrompt.assemble({});
  const after = JSON.stringify(asm1.sections);
  assert.ok(after !== before, '状态更新后 assemble 应答即反映变化');
  assert.ok(after.includes('[SUMMARY]') && after.includes('[PAIR]'), '上下文应同时含摘要与原始历史');
  store.states.delete('default');
}
