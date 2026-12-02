// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { __internals, name, inject, apply } from './index.mjs';

const {
  mergeEntries,
  appendRound,
  mergeAllStates,
  pruneState,
  renderState,
  createState,
  createMemoryStore,
  entryKey,
  sessionIdOf,
  isScopeTaggedContext,
} = __internals;

function countOccurrences(text, pattern) {
  return (text.match(pattern) ?? []).length;
}

function promptText(assembly) {
  const parts = [];
  for (const item of [...(assembly?.sections ?? []), ...(assembly?.contexts ?? [])]) {
    parts.push(typeof item?.text === 'string' ? item.text : '');
  }
  return parts.join('\n');
}

test('plugin metadata', () => {
  assert.equal(name, 'pathagent-state-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('mergeEntries deduplicates by magnification and location', () => {
  const a = [{ magnification: 5, location: { x: 10, y: 20 }, description: 'first', round: 1 }];
  const b = [{ magnification: 5, location: { x: 10, y: 20 }, description: 'second', round: 2 }];
  const merged = mergeEntries(a, b);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].description, 'second');
  assert.equal(merged[0].round, 1);
});

test('mergeEntries keeps same location at different magnifications distinct', () => {
  const merged = mergeEntries(
    [{ magnification: 5, location: { x: 10, y: 20 }, description: 'five', round: 1 }],
    [{ magnification: 40, location: { x: 10, y: 20 }, description: 'forty', round: 2 }]
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map(entryKey), ['5|10|20', '40|10|20']);
});

test('mergeEntries keeps distinct locations', () => {
  const merged = mergeEntries(
    [{ magnification: 5, location: { x: 0, y: 0 }, description: 'a', round: 1 }],
    [{ magnification: 5, location: { x: 1, y: 0 }, description: 'b', round: 1 }]
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map(entryKey), ['5|0|0', '5|1|0']);
});

test('mergeEntries rejects invalid input', () => {
  assert.throws(() => mergeEntries(null, []), TypeError);
  assert.throws(() => mergeEntries([], [{ magnification: -1, location: { x: 0, y: 0 }, description: 'x' }]), RangeError);
  assert.throws(() => mergeEntries([], [{ magnification: 0, location: { x: 0, y: 0 }, description: 'x' }]), RangeError);
  assert.throws(() => mergeEntries([], [{ magnification: 5, location: { x: 0 }, description: 'x' }]), TypeError);
  assert.throws(() => mergeEntries([], [{ magnification: 5, location: { x: 0, y: 0 }, description: '   ' }]), TypeError);
});

test('appendRound accumulates entries and actions without mutating input', () => {
  const s0 = createState();
  const s1 = appendRound(s0, 'explore', [{ magnification: 5, location: { x: 1, y: 2 }, description: 'tumor nests' }]);
  const s2 = appendRound(s1, 'zoom', [{ magnification: 20, location: { x: 1, y: 2 }, description: 'atypia' }]);
  assert.equal(s0.entries.length, 0);
  assert.equal(s0.round, 0);
  assert.equal(s1.round, 1);
  assert.equal(s2.round, 2);
  assert.equal(s2.entries.length, 2);
  assert.deepEqual(s2.actions.map((a) => a.action), ['explore', 'zoom']);
  assert.equal(s2.findings.length, 2);
});

test('appendRound rejects empty action', () => {
  assert.throws(() => appendRound(createState(), '', []), TypeError);
});

test('appendRound rejects invalid entries without changing the input state', () => {
  const s1 = appendRound(createState(), 'explore', [
    { magnification: 5, location: { x: 3, y: 4 }, description: 'kept' },
  ]);
  assert.throws(
    () => appendRound(s1, 'zoom', [{ magnification: 0, location: { x: 1, y: 1 }, description: 'bad' }]),
    RangeError
  );
  assert.throws(
    () => appendRound(s1, 'zoom', [{ magnification: 5, location: { x: 1 }, description: 'bad' }]),
    TypeError
  );
  assert.equal(s1.round, 1);
  assert.equal(s1.entries.length, 1);
  assert.equal(s1.actions.length, 1);
  assert.equal(s1.findings.length, 1);
});

test('mergeAllStates unions entries across rounds without double-counting traces', () => {
  const s1 = appendRound(createState(), 'a', [{ magnification: 5, location: { x: 0, y: 0 }, description: 'p1' }]);
  const s2 = appendRound(s1, 'b', [{ magnification: 10, location: { x: 5, y: 5 }, description: 'p2' }]);
  const merged = mergeAllStates([s1, s2]);
  assert.equal(merged.entries.length, 2);
  assert.equal(merged.actions.length, 2, 'S2 already contains round 1; merging must not count it twice');
  assert.equal(merged.findings.length, 2);
  assert.equal(merged.round, 2);
  assert.deepEqual(merged.actions.map((a) => a.action), ['a', 'b']);
});

test('mergeAllStates deduplicates identical trace records across branches', () => {
  const base = appendRound(createState(), 'explore', [
    { magnification: 5, location: { x: 0, y: 0 }, description: 'base' },
  ]);
  const left = appendRound(base, 'zoom', [{ magnification: 40, location: { x: 0, y: 0 }, description: 'left' }]);
  const right = appendRound(base, 'zoom', [{ magnification: 40, location: { x: 0, y: 0 }, description: 'right' }]);
  const merged = mergeAllStates([base, left, right]);
  assert.equal(merged.actions.length, 2);
  assert.equal(merged.findings.length, 2);
  assert.equal(merged.round, 2);
});

test('mergeAllStates rejects non-array input', () => {
  assert.throws(() => mergeAllStates(null), TypeError);
});

test('pruneState enforces entry cap keeping latest rounds', () => {
  let s = createState();
  for (let i = 0; i < 5; i += 1) {
    s = appendRound(s, `r${i}`, [{ magnification: 5, location: { x: i, y: 0 }, description: `d${i}` }]);
  }
  const pruned = pruneState(s, { maxEntries: 2, maxChars: 100000 });
  assert.equal(pruned.entries.length, 2);
  assert.deepEqual(pruned.entries.map((e) => e.round), [4, 5]);
});

test('pruneState enforces char cap', () => {
  let s = createState();
  s = appendRound(s, 'a', [{ magnification: 5, location: { x: 0, y: 0 }, description: 'x'.repeat(100) }]);
  s = appendRound(s, 'b', [{ magnification: 5, location: { x: 1, y: 0 }, description: 'y'.repeat(100) }]);
  const pruned = pruneState(s, { maxEntries: 10, maxChars: 150 });
  assert.equal(pruned.entries.length, 1);
});

test('pruneState keeps the full action trace while trimming entries', () => {
  let s = createState();
  for (let i = 0; i < 20; i += 1) {
    s = appendRound(s, `action-${i}`, [
      { magnification: 5, location: { x: i, y: 0 }, description: `${'z'.repeat(900)}-${i}` },
    ]);
  }
  const pruned = pruneState(s, {});
  assert.ok(pruned.entries.length < 20);
  assert.equal(pruned.actions.length, 20);
  assert.equal(pruned.findings.length, 20);
});

test('renderState groups one location once with all magnifications and the action trace', () => {
  let s = appendRound(createState(), 'explore', [
    { magnification: 5, location: { x: 10, y: 20 }, description: 'dense cells' },
  ]);
  s = appendRound(s, 'zoom', [
    { magnification: 40, location: { x: 10, y: 20 }, description: 'nuclei' },
  ]);
  const text = renderState(s, {});
  const line = text.split('\n').find((entry) => entry.includes('dense cells'));
  assert.ok(line.includes('nuclei'));
  assert.ok(line.includes('5x'));
  assert.ok(line.includes('40x'));
  assert.ok(line.includes('(10, 20)'));
  assert.equal(countOccurrences(text, /10/g), 1);
  assert.match(text, /round 1: explore/);
  assert.match(text, /round 2: zoom/);
});

test('renderState handles empty state', () => {
  assert.match(renderState(createState(), {}), /\(empty\)/);
});

test('memory store isolates sessions and clears only the target', () => {
  const store = createMemoryStore({});
  store.append({ id: 's1' }, 'a', [{ magnification: 5, location: { x: 0, y: 0 }, description: 'one' }]);
  store.append({ id: 's2' }, 'b', [{ magnification: 5, location: { x: 1, y: 1 }, description: 'two' }]);
  assert.equal(store.get({ id: 's1' }).entries.length, 1);
  assert.equal(store.get({ id: 's2' }).entries.length, 1);
  assert.match(store.render({ id: 's1' }), /one/);
  assert.doesNotMatch(store.render({ id: 's1' }), /two/);
  store.clear({ id: 's1' });
  assert.equal(store.get({ id: 's1' }).entries.length, 0);
  assert.equal(store.get({ id: 's2' }).entries.length, 1);
});

test('memory store requires a real session and rejects invalid appends atomically', () => {
  const store = createMemoryStore({});
  assert.throws(() => store.append(undefined, 'a', []), TypeError);
  assert.throws(() => store.append('', 'a', []), TypeError);
  store.append({ session: { id: 's1' } }, 'ok', [
    { magnification: 5, location: { x: 2, y: 3 }, description: 'kept' },
  ]);
  const before = store.get('s1');
  assert.throws(
    () => store.append('s1', 'bad', [{ magnification: 0, location: { x: 1, y: 1 }, description: 'x' }]),
    RangeError
  );
  const after = store.get('s1');
  assert.equal(after.round, before.round);
  assert.equal(after.entries.length, before.entries.length);
  assert.equal(after.actions.length, before.actions.length);
  assert.equal(after.findings.length, before.findings.length);
});

test('sessionIdOf resolves the real agent session and no implicit default bucket', () => {
  assert.equal(sessionIdOf({ agent: { session: { id: 'agent-session' } } }), 'agent-session');
  assert.equal(sessionIdOf({ scope: { session: { id: 'scoped-session' } } }), 'scoped-session');
  assert.equal(sessionIdOf({ scope: 'raw-session-id' }), 'raw-session-id');
  assert.equal(sessionIdOf({}), undefined);
  assert.equal(sessionIdOf(undefined), undefined);
});

// 真实宿主检查：使用传入的 ctx，不创建 mock ctx，也不发起模型回合。
export async function runtimeCheck(ctx, assertFn) {
  const assert = assertFn || ((value, message) => {
    if (!value) throw new Error(message || 'assertion failed');
  });
  assert.equal(typeof ctx?.agents?.create, 'function', 'contextMemory runtimeCheck 需要真实 ctx.agents.create');
  assert.equal(typeof ctx?.systemPrompt?.assemble, 'function', 'contextMemory runtimeCheck 需要真实 ctx.systemPrompt.assemble');

  const service = ctx.pathagentStateMemory;
  assert.ok(service && typeof service === 'object', 'contextMemory 插件必须通过真实 ctx 暴露 pathagentStateMemory');
  for (const method of ['appendRound', 'getState', 'setState', 'render', 'clear']) {
    assert.equal(typeof service[method], 'function', `pathagentStateMemory.${method} 必须是可调用函数`);
  }

  const tag = globalThis.crypto.randomUUID().slice(0, 8).toUpperCase();
  const markerA = `ZZRTA${tag}`;
  const markerB = `ZZRTB${tag}`;
  const handles = [];
  const createAgent = async () => {
    const handle = await ctx.agents.create({
      sessionId: globalThis.crypto.randomUUID(),
      meta: { cwd: process.cwd() },
    });
    handles.push(handle);
    assert.ok(handle?.agent?.session?.id, 'agents.create 必须返回真实 Agent 会话句柄');
    return handle;
  };

  try {
    const first = await createAgent();
    const second = await createAgent();
    const sessionA = first.agent.session;
    const sessionB = second.agent.session;

    // 应用作用域持有可写句柄；Agent 作用域内只经 systemPrompt 注入读取，
    // 直接读该属性得到 undefined（可空读取，而不是 inject 异常或第二个可写句柄）。
    assert.equal(typeof ctx.pathagentStateMemory?.appendRound, 'function', '应用作用域必须能读到记忆服务');
    assert.equal(first.agent.ctx.pathagentStateMemory, undefined, 'Agent 作用域内不得暴露应用级记忆句柄');
    assert.equal(second.agent.ctx.pathagentStateMemory, undefined, '每个 Agent 作用域都不得暴露应用级记忆句柄');

    service.appendRound(sessionA, `explore-${tag}`, [
      { magnification: 5, location: { x: 4242, y: 2424 }, description: `${markerA} dense tumor cell nests` },
    ]);
    service.appendRound(sessionA, `zoom-${tag}`, [
      { magnification: 40, location: { x: 4242, y: 2424 }, description: `${markerA} hyperchromatic nuclei` },
    ]);
    const stateA = service.getState(sessionA);
    assert.equal(stateA.entries.length, 2, '5x 与 40x 同坐标必须是两个条目');
    assert.equal(stateA.round, 2, 'appendRound 必须推进轮次');
    assert.equal(stateA.actions.length, 2, '每轮只追加一条动作');
    assert.equal(stateA.findings.length, 2, '每轮只追加一条发现');
    const renderedA = service.render(sessionA);
    assert.match(renderedA, new RegExp(markerA));
    assert.equal(countOccurrences(renderedA, new RegExp(markerA, 'g')), 2, '两个放大倍数的描述都应渲染');
    assert.equal(countOccurrences(renderedA, /4242/g), 1, '同一坐标在渲染中只出现一次');

    service.appendRound(sessionB, `explore-${tag}`, [
      { magnification: 20, location: { x: 777, y: 888 }, description: `${markerB} session B only` },
    ]);
    assert.equal(service.getState(sessionB).entries.length, 1, '会话 B 有独立记忆');
    assert.equal(service.getState(sessionA).entries.length, 2, '写入会话 B 不得影响会话 A');
    assert.doesNotMatch(service.render(sessionA), new RegExp(markerB));
    assert.doesNotMatch(service.render(sessionB), new RegExp(markerA));

    const firstText = promptText(await ctx.systemPrompt.assemble({ agent: first.agent, scope: first.agent }));
    const secondText = promptText(await ctx.systemPrompt.assemble({ agent: second.agent, scope: second.agent }));
    assert.match(firstText, new RegExp(markerA), '会话 A 的系统提示必须包含自己的记忆');
    assert.doesNotMatch(firstText, new RegExp(markerB), '会话 A 的系统提示不得包含会话 B 的记忆');
    assert.match(secondText, new RegExp(markerB), '会话 B 的系统提示必须包含自己的记忆');
    assert.doesNotMatch(secondText, new RegExp(markerA), '会话 B 的系统提示不得包含会话 A 的记忆');

    const before = service.getState(sessionA);
    assert.throws(
      () => service.appendRound(sessionA, `bad-${tag}`, [{ magnification: 0, location: { x: 1, y: 1 }, description: 'bad' }]),
      RangeError
    );
    assert.throws(
      () => service.appendRound(sessionA, `bad-${tag}`, [{ magnification: 5, location: { x: 1 }, description: 'bad' }]),
      TypeError
    );
    const after = service.getState(sessionA);
    assert.equal(after.entries.length, before.entries.length, '非法条目不得进入状态');
    assert.equal(after.round, before.round, '非法追加不得推进轮次');
    assert.equal(after.actions.length, before.actions.length, '非法追加不得写动作轨迹');

    service.clear(sessionB);
    assert.equal(service.getState(sessionB).entries.length, 0, 'clear 清空目标会话');
    assert.equal(service.getState(sessionA).entries.length, 2, 'clear 不得影响其他会话');

    for (let index = 1; index <= 40; index += 1) {
      const marker = `CAP${tag}${String(index).padStart(2, '0')}`;
      service.appendRound(sessionB, `capture-${tag}-${index}`, [
        { magnification: 5, location: { x: index, y: 0 }, description: `${marker} ${'z'.repeat(1000)}` },
      ]);
    }
    const capped = service.render(sessionB);
    assert.ok(capped.includes(`CAP${tag}40`), '容量裁剪必须保留最新轮次');
    assert.ok(!capped.includes(`CAP${tag}01`), '容量裁剪必须丢弃最旧轮次');
    assert.equal(countOccurrences(capped, new RegExp(`capture-${tag}-1\\b`, 'g')), 1, '动作轨迹索引完整且唯一');
  } finally {
    for (const handle of handles.reverse()) {
      try {
        handle?.agent?.cancel?.({ kind: 'user' });
      } catch {}
      try {
        await handle?.dispose?.();
      } catch {}
    }
  }
}
test('scope tag detection keeps the memory handle at application scope', () => {
  const root = {};
  root.root = root;
  assert.equal(isScopeTaggedContext(root), false, '应用根上下文不算作用域');

  const scope = { root };
  scope[Symbol('dsh.scope')] = { ctx: scope, session: { id: 'session-x' } };
  assert.equal(isScopeTaggedContext(scope), true, '宿主作用域上下文（标签负载指回自身）必须被识别');

  const foreign = { root };
  foreign[Symbol('dsh.scope')] = { session: { id: 'session-y' } };
  assert.equal(isScopeTaggedContext(foreign), false, '标签负载没有指回该上下文时不算作用域');

  const cyclic = { root };
  cyclic[Symbol('dsh.scope')] = cyclic;
  assert.equal(isScopeTaggedContext(cyclic), false, '自引用负载不能冒认为作用域');

  assert.equal(isScopeTaggedContext(undefined), false);
  assert.equal(isScopeTaggedContext(null), false);
  assert.equal(isScopeTaggedContext('ctx'), false);
});
