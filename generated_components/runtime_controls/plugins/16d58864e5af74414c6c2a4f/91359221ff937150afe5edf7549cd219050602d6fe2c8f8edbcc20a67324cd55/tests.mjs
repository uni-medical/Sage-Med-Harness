// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractKeyPoints, buildSummary, renderInjection, shouldCondense, apply, name, inject } from './index.mjs';

const Ev = (type, data) => ({ type, data });
const cfg = { maxSummaryEntries: 20, instructionMaxChars: 120, recentWindow: 6, maxContextChars: 99999 };

test('positive', () => {
  const err = Ev('tool/result', { isError: true, tool: 'BWA', content: 'BWA-MEM index out of range', toolCallId: 'c1' });
  const fix = Ev('tool/result', { isError: false, tool: 'BWA', content: 'bwa-mem -x 2 --out out.bam', __relatedError: true });
  const s = buildSummary([err, fix], cfg);
  assert.ok(s.includes('[ERR] BWA'), '应提取错误点');
  assert.ok(s.includes('[FIX] BWA'), '应提取修正要点');
  assert.ok(shouldCondense(err, cfg), '错误结果应触发');
  const inj = renderInjection({ summary: s, summaryCount: 1 }, cfg);
  assert.ok(inj.startsWith('[medCtxMem]'), '注入片带有插件前缀');
});

test('negative', () => {
  assert.equal(buildSummary([Ev('tool/result', { isError: false, tool: 'x', content: 'ok' })], cfg), '', '无错误无步骤时摘要为空');
  assert.equal(renderInjection({ summary: '', summaryCount: 0 }, cfg), '', '无摘要时不注入');
  assert.equal(shouldCondense(Ev('assistant/message', { kind: 'stream' }), cfg), false, '非完成事件不触发');
});

test('extract-dedup', () => {
  const e = Ev('tool/result', { isError: true, tool: 'BWA', content: 'same error' });
  const pts = extractKeyPoints([e, e], cfg);
  assert.equal(pts.length, 1, '重复错误只保留一条');
  assert.equal(name, 'med-ctx-mem');
  assert.ok(inject.includes('systemPrompt'));
});

test('assemble-state', async () => {
  const sections = [];
  const handlers = [];
  const fakeCtx = {
    on: (n, fn) => handlers.push({ n, fn }),
    sessionQuery: { readSession: async () => ({ events: [] }) },
    systemPrompt: { section: (s) => { sections.push(s); } },
    effect: (fn) => { fn(); },
  };
  const ret = await apply(fakeCtx, cfg);
  assert.equal(ret, undefined, 'apply 必须返回 void');
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'medCtxMem-summary');
});

/** 真实宿主探测：在已加载本插件的 Profile 中由准验器调用。 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(name === 'med-ctx-mem', 'plugin name');
  const before = await ctx.systemPrompt.assemble({});
  assert.ok(before && typeof before === 'object', 'assemble 为对象');
  assert.ok(Array.isArray(before?.sections ?? []), 'assemble 返回 sections');
  const sec = (before.sections ?? []).find(s => s && String(s.name ?? '').startsWith('medCtxMem-'));
  assert.ok(sec, '已注册 medCtxMem 前缀分段');
  const secText = typeof sec.text === 'function' ? sec.text(before) : sec.text;
  assert.equal(typeof secText === 'string' ? secText : '', '', '空会话无记忆时不注入');
}
