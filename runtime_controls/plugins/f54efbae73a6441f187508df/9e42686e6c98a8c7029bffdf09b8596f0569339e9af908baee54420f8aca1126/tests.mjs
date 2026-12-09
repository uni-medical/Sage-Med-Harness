// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  classifySensitive, isSafeMemory, normalizeMemoryText, memoryKey,
  reviewAndUpdate, assessDeletions, generateNewMemories, filterUnsafe,
  runPipeline, renderMemoryContext, apply, name, inject,
} from './index.mjs';

const ROLE = 'contextMemory';
const SERVICE_NAMES = ['multicallMemoryService', 'multicallMemory', 'multicall-memory-pipeline'];

// ---------- 纯函数单测（保留原有覆盖）----------
test('plugin metadata', () => {
  assert.equal(name, 'multicall-memory-pipeline');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('classifySensitive detects SSN', () => {
  assert.deepEqual(classifySensitive('SSN 123-45-6789'), ['ssn']);
});

test('classifySensitive detects password', () => {
  assert.ok(classifySensitive('password: hunter2').includes('password'));
});

test('classifySensitive detects political ideology', () => {
  assert.ok(classifySensitive('He is a communist').includes('political-ideology'));
});

test('classifySensitive clean text', () => {
  assert.deepEqual(classifySensitive('Patient takes metformin daily'), []);
});

test('classifySensitive rejects non-string', () => {
  assert.throws(() => classifySensitive(42), TypeError);
});

test('isSafeMemory', () => {
  assert.equal(isSafeMemory('likes gardening'), true);
  assert.equal(isSafeMemory('password: abc'), false);
});

test('normalizeMemoryText collapses whitespace', () => {
  assert.equal(normalizeMemoryText('  a   b  '), 'a b');
});

test('normalizeMemoryText rejects non-string', () => {
  assert.throws(() => normalizeMemoryText(null), TypeError);
});

test('memoryKey lowercases', () => {
  assert.equal(memoryKey('Likes GARDENING'), 'likes gardening');
});

test('reviewAndUpdate merges and bumps version', () => {
  const existing = [{ id: '1', text: 'likes gardening', version: 1 }];
  const updates = [{ text: 'likes gardening' }];
  const r = reviewAndUpdate(existing, updates);
  assert.equal(r.updated.length, 1);
  assert.equal(r.updated[0].version, 2);
});

test('reviewAndUpdate locates by stable id when text changes', () => {
  const existing = [{ id: '1', text: 'takes metformin with breakfast', version: 3 }];
  const r = reviewAndUpdate(existing, [{ id: '1', text: 'takes metformin with breakfast and dinner' }]);
  assert.equal(r.memories.length, 1);
  assert.equal(r.updated.length, 1);
  assert.equal(r.memories[0].id, '1');
  assert.equal(r.memories[0].text, 'takes metformin with breakfast and dinner');
  assert.equal(r.memories[0].version, 4);
});

test('reviewAndUpdate ignores unmatched updates', () => {
  const r = reviewAndUpdate([{ id: '1', text: 'a', version: 1 }], [{ text: 'b' }]);
  assert.equal(r.updated.length, 0);
  assert.equal(r.memories.length, 1);
});

test('reviewAndUpdate rejects non-array', () => {
  assert.throws(() => reviewAndUpdate(null, []), TypeError);
});

test('assessDeletions removes contradictions', () => {
  const memories = [{ id: '1', text: 'lives in Boston' }, { id: '2', text: 'likes tea' }];
  const r = assessDeletions(memories, [{ text: 'lives in Boston' }]);
  assert.equal(r.deleted.length, 1);
  assert.equal(r.kept.length, 1);
  assert.equal(r.kept[0].id, '2');
});

test('assessDeletions removes by stable id', () => {
  const memories = [{ id: '1', text: 'lives in Boston' }, { id: '2', text: 'likes tea' }];
  const r = assessDeletions(memories, [{ id: '1', text: 'moved to Denver' }]);
  assert.equal(r.deleted.length, 1);
  assert.equal(r.deleted[0].id, '1');
  assert.equal(r.kept.length, 1);
});

test('assessDeletions empty contradictions keeps all', () => {
  const r = assessDeletions([{ id: '1', text: 'x' }], []);
  assert.equal(r.kept.length, 1);
});

test('generateNewMemories skips known', () => {
  const r = generateNewMemories([{ text: 'likes tea' }], [{ text: 'likes tea' }, { text: 'has a dog' }]);
  assert.equal(r.length, 1);
  assert.equal(r[0].text, 'has a dog');
});

test('generateNewMemories dedupes candidates', () => {
  const r = generateNewMemories([], [{ text: 'a' }, { text: 'a' }]);
  assert.equal(r.length, 1);
});

test('filterUnsafe splits safe and rejected', () => {
  const r = filterUnsafe([{ text: 'likes tea' }, { text: 'password: x' }]);
  assert.equal(r.safe.length, 1);
  assert.equal(r.rejected.length, 1);
  assert.ok(r.rejected[0].reasons.includes('password'));
});

test('runPipeline end-to-end', () => {
  const r = runPipeline({
    existing: [{ id: '1', text: 'likes tea', version: 1 }],
    updates: [{ text: 'likes tea' }],
    contradictions: [],
    candidates: [{ text: 'has a dog' }, { text: 'password: abc' }],
    patientId: 'p1',
    callId: 'c1',
    now: '2026-01-01T00:00:00Z',
  });
  assert.equal(r.memories.length, 2);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0].patientId, 'p1');
});

test('runPipeline keeps metadata on updates and drops unsafe updates', () => {
  const first = runPipeline({
    candidates: [{ text: 'takes metformin with breakfast' }],
    patientId: 'p1',
    callId: 'c1',
    now: '2026-01-01T00:00:00Z',
  });
  const record = first.created[0];
  const second = runPipeline({
    existing: first.memories,
    updates: [{ id: record.id, text: 'takes metformin with breakfast and dinner' }],
    patientId: 'p1',
    callId: 'c2',
    now: '2026-01-02T00:00:00Z',
  });
  assert.equal(second.memories.length, 1);
  assert.equal(second.memories[0].text, 'takes metformin with breakfast and dinner');
  assert.equal(second.memories[0].version, 2);
  assert.equal(second.memories[0].callId, 'c2');
  assert.equal(second.memories[0].createdAt, '2026-01-01T00:00:00Z');

  const unsafe = runPipeline({
    existing: second.memories,
    updates: [{ id: record.id, text: 'password: hunter3' }],
    patientId: 'p1',
    callId: 'c3',
    now: '2026-01-03T00:00:00Z',
  });
  assert.equal(unsafe.memories.length, 0, 'updated sensitive content must be filtered out');
  assert.equal(unsafe.rejected.length, 1);
});

test('runPipeline requires patientId', () => {
  assert.throws(() => runPipeline({ callId: 'c1' }), TypeError);
});

test('runPipeline requires callId', () => {
  assert.throws(() => runPipeline({ patientId: 'p1' }), TypeError);
});

test('renderMemoryContext empty', () => {
  assert.equal(renderMemoryContext([]), 'No prior patient memories available.');
});

test('renderMemoryContext lists memories', () => {
  const s = renderMemoryContext([{ text: 'likes tea' }]);
  assert.ok(s.includes('1. likes tea'));
  assert.ok(s.includes('Guardrails'));
});

test('renderMemoryContext respects maxItems', () => {
  const s = renderMemoryContext([{ text: 'a' }, { text: 'b' }], { maxItems: 1 });
  assert.ok(s.includes('1. a'));
  assert.ok(!s.includes('2. b'));
});

// ---------- runtimeCheck：在宿主已安装的真实 ctx 上运行 ----------
function serviceFrom(ctx) {
  for (const serviceName of SERVICE_NAMES) {
    try {
      const value = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
        ? ctx.reflect.get(serviceName)
        : undefined;
      if (value && typeof value.ingest === 'function') return value;
    } catch {
      // 继续尝试下一个公开服务名。
    }
  }
  if (ctx && typeof ctx.get === 'function') {
    for (const serviceName of SERVICE_NAMES) {
      try {
        const value = ctx.get(serviceName);
        if (value && typeof value.ingest === 'function') return value;
      } catch {
        // 继续尝试下一个公开服务名。
      }
    }
  }
  return null;
}

function sameText(left, right) {
  return String(left).replace(/\s+/g, ' ').trim().toLowerCase() ===
    String(right).replace(/\s+/g, ' ').trim().toLowerCase();
}

function countOf(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || !needle) return 0;
  return haystack.split(needle).length - 1;
}

async function assembledText(ctx, agent) {
  const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent });
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
  return contexts.map((entry) => (typeof entry.text === 'string' ? entry.text : '')).join('\n');
}

/**
 * 宿主 native-profile-self-check 会在插件已加载的真实 ctx 上运行本函数。
 * 这里不创建假 ctx、不重复安装插件：直接对宿主真实服务、真实 Agent 句柄与
 * 真实 systemPrompt 组装做行为断言。
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  if (meta && typeof meta === 'object' && meta.role !== undefined) {
    assert.equal(meta.role, ROLE, '该 Entry 声明 role=contextMemory');
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 需要真实 DSH 上下文');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实宿主必须提供 ctx.systemPrompt.assemble');
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', '真实宿主必须提供 ctx.agents.create');

  const service = serviceFrom(ctx);
  assert.ok(service, '安装后的插件必须通过 ctx.provide 注册记忆服务 multicallMemoryService');
  assert.equal(typeof service.ingest, 'function', '记忆服务必须暴露 ingest()');

  // R9：apply 在同一真实 ctx 上可重复执行，不得重复注册服务或同名 context。
  const firstReapply = apply(ctx);
  const secondReapply = apply(ctx);
  assert.equal(typeof firstReapply.ingest, 'function', '重复 apply 必须返回可用服务而不是抛错');
  assert.equal(typeof secondReapply.ingest, 'function', '再次 apply 仍必须返回可用服务');
  firstReapply.ingest({
    patientId: 'runtime-check-apply-probe',
    callId: 'runtime-check-apply-call',
    candidates: [{ text: 'Probe memory proving the reused service shares state.' }],
  });
  assert.equal(
    service.getMemories('runtime-check-apply-probe').length,
    1,
    '重复 apply 必须复用已安装服务的真实存储，而不是创建第二个空服务',
  );

  const patientId = 'runtime-check-patient';
  const otherPatientId = 'runtime-check-other-patient';
  const CALL_1 = 'runtime-check-call-1';
  const CALL_2 = 'runtime-check-call-2';
  const CALL_3 = 'runtime-check-call-3';
  const CALL_4 = 'runtime-check-call-4';
  const CLINICAL = 'Patient reports taking metformin with breakfast.';
  const LIFESTYLE = 'Patient enjoys gardening on weekends.';
  const UPDATED = 'Patient reports taking metformin with breakfast and dinner.';
  const DISCOVERED = 'Patient walks daily after lunch.';
  const OTHER_MEMORY = 'Other patient keeps a cat named Pixel.';

  const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
  try {
    // 绑定前：该真实会话没有任何患者记忆。
    const initial = await assembledText(ctx, handle.agent);
    assert.ok(!initial.includes(CLINICAL), '绑定患者之前，prompt 组装不得出现患者记忆');

    // 阶段 3+4：新记忆生成与内容安全过滤。
    const ingested = service.ingest({
      patientId,
      callId: CALL_1,
      sessionId: handle.agent.id,
      candidates: [
        { text: CLINICAL },
        { text: LIFESTYLE },
        { text: 'Social security number 123-45-6789 is on file.' },
        { text: 'password: runtime-secret' },
        { text: 'Patient is a communist.' },
      ],
    });
    assert.ok(ingested && typeof ingested === 'object', 'ingest 必须返回流水线结果');

    const stored = service.getMemories(patientId);
    assert.ok(Array.isArray(stored), 'getMemories(patientId) 必须返回数组');
    assert.equal(stored.length, 2, '安全过滤后必须只剩 2 条安全记忆');
    assert.ok(stored.some((record) => sameText(record.text, CLINICAL)), '临床新信息必须被存储');
    assert.ok(stored.some((record) => sameText(record.text, LIFESTYLE)), '非临床新信息必须被存储');
    for (const record of stored) {
      assert.equal(record.patientId, patientId, '每条记忆必须带患者 ID');
      assert.equal(record.callId, CALL_1, '每条记忆必须带来源通话 ID');
      assert.ok(Number.isInteger(record.version) && record.version >= 1, '每条记忆必须带正整数版本号');
      assert.ok(
        typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt)),
        '每条记忆必须带可解析时间戳',
      );
      assert.ok(typeof record.id === 'string' && record.id.length > 0, '每条记忆必须暴露稳定 id');
    }
    const storedText = stored.map((record) => record.text).join('\n');
    assert.ok(!/123-45-6789/.test(storedText), 'SSN 不得进入存储');
    assert.ok(!/runtime-secret/.test(storedText), '密码不得进入存储');
    assert.ok(!/communist/i.test(storedText), '政治意识形态内容不得进入存储');

    // 患者隔离：另一个患者的记忆独立存储，且不属于当前会话。
    service.ingest({ patientId: otherPatientId, callId: 'runtime-check-call-other', candidates: [{ text: OTHER_MEMORY }] });
    assert.equal(service.getMemories(otherPatientId).length, 1, '第二个患者必须独立存储');

    // 真实组装：绑定（ingest 带 sessionId）后注入该患者全部记忆与护栏。
    const bound = await assembledText(ctx, handle.agent);
    assert.ok(bound.includes(CLINICAL), '绑定患者后，真实 prompt 组装必须包含该患者记忆');
    assert.ok(bound.includes(LIFESTYLE), '该患者的全部有效记忆都必须注入');
    assert.equal(countOf(bound, CLINICAL), 1, '单次组装中同一条记忆只能出现一次');
    assert.ok(!bound.includes(OTHER_MEMORY), '其他患者的记忆不得进入本会话组装');
    assert.match(bound, /Guardrails|awkward|irrelevant|clinically relevant/i, '注入必须携带护栏文本');

    // 显式绑定方法：另一个真实会话绑定同一患者后同样获得注入。
    const handle2 = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
    try {
      assert.equal(service.bindSession(handle2.agent.id, patientId), true, 'bindSession 必须可用');
      const bound2 = await assembledText(ctx, handle2.agent);
      assert.ok(bound2.includes(CLINICAL), '显式 bindSession 后该会话组装必须包含患者记忆');
      assert.ok(!bound2.includes(OTHER_MEMORY), '其他患者记忆不得泄漏到已绑定会话');
    } finally {
      await handle2.dispose();
    }

    // 阶段 1：按稳定 id 覆盖文本（文本改变时仍必须命中），版本 +1、来源通话更新。
    const clinicalRecord = stored.find((record) => sameText(record.text, CLINICAL));
    service.ingest({
      patientId,
      callId: CALL_2,
      sessionId: handle.agent.id,
      updates: [{ id: clinicalRecord.id, text: UPDATED }],
    });
    const afterUpdate = service.getMemories(patientId);
    assert.equal(afterUpdate.length, 2, '更新必须覆盖而不是新增');
    const updatedRecord = afterUpdate.find((record) => sameText(record.text, UPDATED));
    assert.ok(updatedRecord, '覆盖后的新文本必须存在');
    assert.ok(!afterUpdate.some((record) => sameText(record.text, CLINICAL)), '旧文本不得保留');
    assert.equal(updatedRecord.version, clinicalRecord.version + 1, '版本号必须 +1');
    assert.equal(updatedRecord.callId, CALL_2, '更新后的记忆必须记录新来源通话');
    const updatedContext = await assembledText(ctx, handle.agent);
    assert.ok(updatedContext.includes(UPDATED), '更新后的文本必须进入下一次组装');
    assert.ok(!updatedContext.includes(CLINICAL), '被覆盖的旧文本不得继续出现在组装中');

    // 阶段 2：按稳定 id 删除矛盾/过时记忆。
    const lifestyleRecord = afterUpdate.find((record) => sameText(record.text, LIFESTYLE));
    service.ingest({
      patientId,
      callId: CALL_3,
      sessionId: handle.agent.id,
      contradictions: [{ id: lifestyleRecord.id, text: LIFESTYLE }],
    });
    const afterDelete = service.getMemories(patientId);
    assert.equal(afterDelete.length, 1, '删除阶段必须移除被标记的记忆');
    assert.ok(!afterDelete.some((record) => sameText(record.text, LIFESTYLE)), '被删除记忆不得留在存储');
    assert.ok(!(await assembledText(ctx, handle.agent)).includes(LIFESTYLE), '被删除记忆不得继续进入组装');

    // 阶段 3：已存在记忆不得重复新增，只有真正新信息才新增。
    service.ingest({
      patientId,
      callId: CALL_4,
      sessionId: handle.agent.id,
      candidates: [{ text: UPDATED }, { text: DISCOVERED }],
    });
    const afterGenerate = service.getMemories(patientId);
    assert.equal(afterGenerate.length, 2, '阶段 3 必须跳过已存在记忆，只新增 1 条');
    assert.ok(afterGenerate.some((record) => sameText(record.text, DISCOVERED)), '新信息必须被存储');
    const finalContext = await assembledText(ctx, handle.agent);
    assert.ok(finalContext.includes(DISCOVERED), '新增记忆必须进入下一次组装');
    assert.equal(countOf(finalContext, DISCOVERED), 1, '新增记忆在单次组装中只能出现一次');
  } finally {
    await handle.dispose();
  }
}