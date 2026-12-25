export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') assert.fail('unexpected role: ' + role);

  const sidA = 'rc-' + globalThis.crypto.randomUUID();
  const psvc = ctx.reflect.get('sessionPersistence');
  assert.ok(psvc, 'sessionPersistence service must be provided');

  try {
    // 1) 持久化服务句柄接口：create / append / read / flush / close / open
    const h = await psvc.create({ id: sidA });
    assert.equal(h.id, sidA);
    await h.append([{
      type: 'plugin:copilot-long-shord-memory/lesson',
      data: { id: 'rc-lesson-' + globalThis.crypto.randomUUID(), text: 'Keep head low during sellar approach', stage: 'EXPOSure' },
    }]);
    const r = await h.read(0);
    assert.equal(r.eventState, 'detached');
    assert.ok(Array.isArray(r.events));
    await h.flush();
    await h.close();

    // 再次打开读回，验证教训随持久化存储落盘
    const h2 = await psvc.open(sidA, 'read');
    const r2 = await h2.read(0);
    assert.ok(r2.events.some(e => e.type === 'plugin:copilot-long-shord-memory/lesson'));
    await h2.close();

    // list 返回会话快照（含 header.id）
    const snap = await psvc.list();
    assert.ok(snap.some(s => s.header && s.header.id === sidA));

    // 2) 正常路径：注册工具记录教训 -> 长时 section 注入
    const lessonText = 'Use cotton pad for middle turbinate-' + globalThis.crypto.randomUUID().slice(0, 8);
    const lessonCallId = 'rc-lesson-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: lessonCallId,
        name: 'copilot_long_shord_memory_record_lesson',
        arguments: JSON.stringify({ text: lessonText, stage: 'exposure', sessionId: sidA }),
      }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find(x => x.callId === lessonCallId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true);

    const asm = await ctx.systemPrompt.assemble({});
    const longTxt = (asm.contexts || []).map(c => c.text || '').join('\n');
    assert.ok(longTxt.includes(lessonText), 'long-term memory section must inject accumulated lesson');

    // 在尚未注入短时条目时，短时 section 不应出现该内容（隔离）
    assert.ok(!longTxt.includes('carotid visible'), 'no historical short-term leak');

    // 3) 短时记忆：按当前会话 + 当前 stage/role 检索
    const ingCallId = 'rc-ing-call-' + globalThis.crypto.randomUUID();
    const ing = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: ingCallId,
        name: 'copilot_long_shord_memory_ingest',
        arguments: JSON.stringify({ kind: 'environment/data', stage: 'Resection', role: 'main_surgeon', text: 'carotid visible', sessionId: sidA }),
      }],
      signal: new AbortController().signal,
    });
    const ingHit = ing.results.find(x => x.callId === ingCallId);
    assert.ok(ingHit);
    assert.equal(ingHit.result.isError, false, ingHit.result.error?.message);
    assert.equal(ingHit.result.value.ok, true);

    const scCallId = 'rc-sc-call-' + globalThis.crypto.randomUUID();
    const sc = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: scCallId,
        name: 'copilot_long_shord_memory_set_scope',
        arguments: JSON.stringify({ stage: 'resection', role: 'main_surgeon' }),
      }],
      signal: new AbortController().signal,
    });
    const scHit = sc.results.find(x => x.callId === scCallId);
    assert.ok(scHit);
    assert.equal(scHit.result.isError, false, scHit.result.error?.message);
    assert.equal(scHit.result.value.ok, true);

    const asm2 = await ctx.systemPrompt.assemble({});
    const shorTxt = (asm2.contexts || []).map(c => c.text || '').join('\n');
    assert.ok(shorTxt.includes('carotid visible'), 'short-term memory must appear for matching stage/role');

    // 换角色应检索不到（同 stage 不同 role 的过滤）
    const scOtherId = 'rc-sc-other-call-' + globalThis.crypto.randomUUID();
    const scOther = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: scOtherId,
        name: 'copilot_long_shord_memory_set_scope',
        arguments: JSON.stringify({ stage: 'resection', role: 'anesthetist' }),
      }],
      signal: new AbortController().signal,
    });
    const scOtherHit = scOther.results.find(x => x.callId === scOtherId);
    assert.ok(scOtherHit);
    assert.equal(scOtherHit.result.isError, false, scOtherHit.result.error?.message);
    const asmOther = await ctx.systemPrompt.assemble({});
    const otherTxt = (asmOther.contexts || []).map(c => c.text || '').join('\n');
    assert.ok(!otherTxt.includes('carotid visible'), 'short-term entry must not appear for a different role');

    // 回到匹配 scope，再验证会话结束清空短时、保留长时
    const scBackId = 'rc-sc-back-call-' + globalThis.crypto.randomUUID();
    const scBack = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: scBackId,
        name: 'copilot_long_shord_memory_set_scope',
        arguments: JSON.stringify({ stage: 'resection', role: 'main_surgeon' }),
      }],
      signal: new AbortController().signal,
    });
    assert.equal(scBack.results.find(x => x.callId === scBackId).result.isError, false);

    const endCallId = 'rc-end-call-' + globalThis.crypto.randomUUID();
    const end = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: endCallId,
        name: 'copilot_long_shord_memory_end_session',
        arguments: JSON.stringify({ sessionId: sidA }),
      }],
      signal: new AbortController().signal,
    });
    const endHit = end.results.find(x => x.callId === endCallId);
    assert.ok(endHit);
    assert.equal(endHit.result.isError, false, endHit.result.error?.message);
    assert.equal(endHit.result.value.ok, true);
    assert.equal(endHit.result.value.cleared, true);

    const asm3 = await ctx.systemPrompt.assemble({});
    const afterTxt = (asm3.contexts || []).map(c => c.text || '').join('\n');
    assert.ok(!afterTxt.includes('carotid visible'), 'short-term memory must be cleared after session end');
    assert.ok(afterTxt.includes(lessonText), 'long-term memory must survive session end');

    // 4) 边界/拒绝路径：空 text 调用记录教训工具必须报错
    const badCallId = 'rc-bad-call-' + globalThis.crypto.randomUUID();
    const bad = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: badCallId,
        name: 'copilot_long_shord_memory_record_lesson',
        arguments: JSON.stringify({ text: '   ' }),
      }],
      signal: new AbortController().signal,
    });
    const badHit = bad.results.find(x => x.callId === badCallId);
    assert.ok(badHit);
    assert.ok(badHit.result.isError === true || badHit.result.value?.ok === false,
      'empty lesson text must be rejected');

    // 无 sessionId 结束会话：返回业务级拒绝（不崩溃）
    const noSidCallId = 'rc-nosid-call-' + globalThis.crypto.randomUUID();
    const noSid = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: noSidCallId,
        name: 'copilot_long_shord_memory_end_session',
        arguments: JSON.stringify({}),
      }],
      signal: new AbortController().signal,
    });
    const noSidHit = noSid.results.find(x => x.callId === noSidCallId);
    assert.ok(noSidHit);
    assert.equal(noSidHit.result.isError, false, noSidHit.result.error?.message);
    assert.equal(noSidHit.result.value.ok, false);
  } finally {
    try { await ctx.sessionPersistence.flush(); } catch { }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') assert.fail('unexpected role: ' + role);

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (Array.isArray(raw) && typeof raw[0]?.text === 'object') {
      try { return JSON.parse(raw[0].text.text); } catch { return raw[0].text; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  }

  // 1) 真实回合：模型调用记录教训工具，确认工具结果与长时注入
  const uniqueLesson = 'Always preserve the residual gland wings-' + globalThis.crypto.randomUUID().slice(0, 8);
  const result = await runTask({
    prompt: 'Record a surgical lesson for the Copilot and then confirm.',
    responses: [
      {
        tool: 'copilot_long_shord_memory_record_lesson',
        arguments: { text: uniqueLesson, stage: 'resection' },
      },
      'Lesson recorded.',
    ],
  });
  assert.ok(result.requests.length >= 2, 'expected tool call round and follow-up');

  const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'copilot_long_shord_memory_record_lesson');
  assert.ok(call?.data?.callId);
  const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message);
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  assert.equal(payload.ok, true);

  // 2) 新回合的请求上下文必须注入刚累积的长时教训（跨会话持久化）
  const result2 = await runTask({
    prompt: 'Plan the next step with accumulated experience.',
    responses: ['Planning complete.'],
  });
  assert.ok(result2.requests.length >= 1, 'expected at least one planning request');
  const injectedTxt = (result2.requests[0].messages || [])
    .map(m => (Array.isArray(m.content) ? m.content.map(c => c.text || '').join('\n') : (m.content || '')))
    .join('\n');
  assert.ok(injectedTxt.includes(uniqueLesson), 'long-term lesson must be injected into later session planning context');

  // 3) 无端点/空文本的非法调用应被拒绝（边界路径）
  const result3 = await runTask({
    prompt: 'Try recording an empty lesson.',
    responses: [
      { tool: 'copilot_long_shord_memory_record_lesson', arguments: { text: '' } },
      'Done.',
    ],
  });
  const badCall = result3.events.find(e => e.type === 'tool/call' && e.data.name === 'copilot_long_shord_memory_record_lesson');
  assert.ok(badCall?.data?.callId);
  const badMsg = result3.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === badCall.data.callId)?.data?.message;
  assert.ok(badMsg);
  assert.ok(badMsg.isError === true || (unwrap(badMsg.content)?.ok === false),
    'empty lesson text must not be accepted in real round');
}
