// LOCKED: false
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  renderContext,
  mergeProfile,
  readProfile,
  normalizeUserId,
  sessionUserId,
  loadStore,
  pruneEmpty,
} from './index.mjs';

/* ------------------------------------------------------------------ */
/* 本地 node:test 单元测试：只验证纯逻辑与状态转移，不依赖宿主 */
/* ------------------------------------------------------------------ */

test('positive', () => {
  // 同一 userId 写入画像后，读回应包含参数、项目历史与工具配置，且注入文本反映这些状态
  const store = new Map();
  const merged = mergeProfile({}, {
    parameters: { depth: 'deep' },
    toolConfigs: { publisher: { enabled: true } },
    projects: [{ name: 'alpha' }],
  });
  store.set('u1', merged);
  const profile = readProfile(store, 'u1');
  assert.ok(profile);
  assert.equal(profile.parameters.depth, 'deep');
  assert.equal(profile.toolConfigs.publisher.enabled, true);
  assert.equal(profile.projects.length, 1);
  const text = renderContext('u1', profile);
  assert.ok(text.includes('parameters: depth=deep'));
  assert.ok(text.includes('toolConfigs: publisher={"enabled":true}'));
  assert.ok(text.includes('projects(recent): {"name":"alpha"}'));
});

test('negative', () => {
  // 未提供 userId 或该 id 无存储记录时，不注入任何用户画像内容
  assert.equal(renderContext('', null), '');
  const store = new Map();
  assert.equal(readProfile(store, 'u1'), null);
  assert.equal(renderContext('u1', readProfile(store, 'u1')), '');
  assert.equal(sessionUserId({}), '');
  assert.equal(sessionUserId({ session: { metadata: {} } }), '');
});

test('mergeProfile 增量合并与删除边界', () => {
  const base = mergeProfile({}, { parameters: { a: 1, b: 2 }, toolConfigs: { t1: { on: true }, t2: { on: false } } });
  const next = mergeProfile(base, {
    parameters: { a: 9 },
    toolConfigs: { t3: { on: true } },
    toolConfigRemovals: ['t1', 'missing'],
    projects: ['p1', 'p2'],
  });
  assert.deepEqual(next.parameters, { a: 9, b: 2 });
  assert.equal(next.toolConfigs.t1, undefined);
  assert.equal(next.toolConfigs.t2.on, false);
  assert.equal(next.toolConfigs.t3.on, true);
  assert.deepEqual(next.projects, ['p1', 'p2']);
});

test('mergeProfile 项目历史上限与时间戳', () => {
  const arr = [];
  for (let i = 0; i < 25; i++) arr.push(`p${i}`);
  const out = mergeProfile({}, { projects: arr });
  assert.equal(out.projects.length, 20);
  assert.equal(out.projects[0], 'p5');
  assert.ok(typeof out.updatedAt === 'string' && out.updatedAt.length > 0);
});

test('pruneEmpty 清空对象与空数组', () => {
  assert.deepEqual(pruneEmpty({ a: {}, b: [], c: null, d: 'x' }), { d: 'x' });
});

test('sessionUserId 从多个候选位置解析且优先显式 userId', () => {
  assert.equal(sessionUserId({ userId: ' u1 ', session: { metadata: { userId: 'u2' } } }), 'u1');
  assert.equal(sessionUserId({ session: { metadata: { profile: { userId: 'u3' } } } }), 'u3');
  assert.equal(sessionUserId({ agent: { profile: { userId: 'u4' } } }), 'u4');
  assert.equal(normalizeUserId('   '), '');
  assert.equal(normalizeUserId(123), '');
});

test('readProfile 忽略仅含空结构或纯空白的记录', () => {
  const store = new Map();
  store.set('u1', { parameters: {}, projects: [], toolConfigs: {} });
  assert.equal(readProfile(store, 'u1'), null);
  assert.equal(readProfile(new Map(), 'unknown'), null);
  assert.equal(readProfile({ u1: { parameters: {}, projects: [] } }, 'u1'), null);
});

/* ------------------------------------------------------------------ */
/* 真实宿主探测：由准入验证器在已安装本插件的 DSH Profile 中调用 */
/* ------------------------------------------------------------------ */

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx.tools?.execute === 'function', '宿主 tools 服务可用');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '宿主 systemPrompt 服务可用');

  const signal = new AbortController().signal;
  const uid = `probe-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const callTool = async (toolName, argsObj) => {
    const id = `probe-${toolName}-${uid}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(argsObj) }],
      signal,
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, `工具 ${toolName} 返回批次项`);
    return hit.result;
  };

  // 1. 写入画像前：该用户 id 无记录，注入文本不应出现
  const before = await ctx.systemPrompt.assemble({});
  assert.equal(renderText(before).includes(`[user-profile:${uid}]`), false, '写入前不注入画像');

  // 2. 写入用户参数、工具配置与项目历史
  const saveItem = await callTool('medUserProfileSave', {
    userId: uid,
    parameters: { verbosity: 'detailed' },
    toolConfigs: { retriver: { topK: 5 } },
    projects: [{ name: 'demo-project' }],
    sessionSummary: '总结了检索任务',
  });
  assert.equal(saveItem.isError, false, saveItem.error?.message);
  assert.equal(saveItem.value.saved, true);

  // 3. 读回验证
  const rdItem = await callTool('medUserProfileRead', { userId: uid });
  assert.equal(rdItem.isError, false, rdItem.error?.message);
  assert.equal(rdItem.value.found, true);
  assert.equal(rdItem.value.profile.parameters.verbosity, 'detailed');

  // 4. 注入文本应在装配结果中可见（当系统提示接收带用户 id 的上下文时）
  const asm = await ctx.systemPrompt.assemble({ session: { metadata: { userId: uid } } });
  const txt = renderText(asm);
  assert.ok(txt.includes(`[user-profile:${uid}]`), '有用户 id 时注入画像片段');
  assert.ok(txt.includes('verbosity=detailed'), '注入文本包含已保存的用户参数');

  // 5. 不同用户 id 不应串扰
  const otherAsm = await ctx.systemPrompt.assemble({ session: { metadata: { userId: `${uid}-other` } } });
  assert.equal(renderText(otherAsm).includes(`[user-profile:${uid}-other]`), false);

  // 6. 清空后再装配不再注入
  const clrItem = await callTool('medUserProfileClear', { userId: uid });
  assert.equal(clrItem.isError, false, clrItem.error?.message);
  assert.equal(clrItem.value.cleared, true);
  const afterAsm = await ctx.systemPrompt.assemble({ session: { metadata: { userId: uid } } });
  assert.equal(renderText(afterAsm).includes(`[user-profile:${uid}]`), false, '清空后不再注入');



}

function renderText(asm) {
  if (!asm) return '';
  try {
    return JSON.stringify(asm);
  } catch {
    return String(asm);
  }
}
