// LOCKED: false
function collectText(value, out) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) collectText(value[key], out);
  }
  return out;
}

function decodeToolContent(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch (error) { return raw; }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const uid = globalThis.crypto.randomUUID();
  const a = 'a_' + uid;
  const b = 'b_' + uid;
  const c = 'c_' + uid;
  const low = 'low_' + uid;
  const mid = 'mid_' + uid;
  const high = 'high_' + uid;
  // 独立推导：a=false 恒为 low；a=true,b=false 恒为 mid；a=true,b=true 恒为 high；c 不改变类别。
  const rows = [
    { values: { [a]: false, [b]: false, [c]: false }, category: low },
    { values: { [a]: false, [b]: false, [c]: true }, category: low },
    { values: { [a]: false, [b]: true, [c]: false }, category: low },
    { values: { [a]: false, [b]: true, [c]: true }, category: low },
    { values: { [a]: true, [b]: false, [c]: false }, category: mid },
    { values: { [a]: true, [b]: false, [c]: true }, category: mid },
    { values: { [a]: true, [b]: true, [c]: false }, category: high },
    { values: { [a]: true, [b]: true, [c]: true }, category: high }
  ];
  const mainInputs = [
    { id: a, status: 'unknown', domain: [true, false] },
    { id: b, status: 'unknown', domain: [true, false] },
    { id: c, status: 'unknown', domain: [true, false] }
  ];
  const callTool = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'selectiveClarify', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'missing tool result for ' + callId);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const readPrompt = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    return collectText(assembled, []).join('\n');
  };
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(definitions.some((item) => item && item.name === 'selectiveClarify'), 'selectiveClarify must be registered');
  const markerA = '[selective-clarify] ask only about ' + a + '.';
  const markerB = '[selective-clarify] ask only about ' + b + '.';
  const determinedText = '[selective-clarify] decision determined; no clarifying question.';
  try {
    const cleared = await callTool({ action: 'clear' });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.active, false);
    const before = await readPrompt();
    assert.ok(!before.includes('[selective-clarify]'), 'inactive mechanism must not inject its section');
    const noTask = await callTool({ action: 'answer', inputId: a, answer: { status: 'known', value: true } });
    assert.equal(noTask.ok, false);
    assert.equal(noTask.reason, 'no active task');
    const badSpec = await callTool({ action: 'set', task: { inputs: [{ id: a, status: 'unknown' }], rows } });
    assert.equal(badSpec.ok, false);
    assert.equal(badSpec.reason, 'unknown input requires domain');
    const setValue = await callTool({ action: 'set', task: { inputs: mainInputs, rows } });
    assert.equal(setValue.ok, true);
    assert.equal(setValue.active, true);
    assert.equal(setValue.done, false);
    assert.equal(setValue.reason, 'clarify');
    assert.equal(setValue.focus, a);
    // 初始 a,b 未知且类别可为 {low,mid,high}；c 对任何补全都不改变类别，故不得成为焦点。
    assert.deepEqual([...setValue.possibleCategories].sort(), [high, low, mid].sort());
    const prompt0 = await readPrompt();
    assert.ok(prompt0.includes(markerA), 'expected focus a in assembled system prompt');
    assert.ok(!prompt0.includes('[selective-clarify] ask only about ' + c + '.'), 'irrelevant c must not be asked');
    const badAnswer = await callTool({ action: 'answer', inputId: a, answer: { status: 'known', value: 1 } });
    assert.equal(badAnswer.ok, false);
    assert.equal(badAnswer.reason, 'answer value outside input domain');
    const promptAfterBad = await readPrompt();
    assert.ok(promptAfterBad.includes(markerA), 'rejected answer must leave focus unchanged');
    const answerA = await callTool({ action: 'answer', inputId: a, answer: { status: 'known', value: true } });
    assert.equal(answerA.ok, true);
    assert.equal(answerA.done, false);
    assert.equal(answerA.reason, 'clarify');
    // a=true 后类别范围缩为 {mid,high}；b 可改变 mid/high，下一焦点转为 b。
    assert.equal(answerA.focus, b);
    assert.deepEqual([...answerA.possibleCategories].sort(), [high, mid].sort());
    const prompt1 = await readPrompt();
    assert.ok(prompt1.includes(markerB), 'expected focus b after answer');
    assert.ok(!prompt1.includes(markerA), 'old focus a must disappear');
    const answerB = await callTool({ action: 'answer', inputId: b, answer: { status: 'known', value: true } });
    assert.equal(answerB.ok, true);
    assert.equal(answerB.done, true);
    assert.equal(answerB.reason, 'determined');
    assert.equal(answerB.focus, null);
    assert.deepEqual([...answerB.possibleCategories].sort(), [high]);
    const prompt2 = await readPrompt();
    assert.ok(prompt2.includes(determinedText), 'determined category must emit no-question signal');
    assert.ok(!prompt2.includes('[selective-clarify] ask only about '), 'determined category must not ask');
    const reset = await callTool({ action: 'set', task: { inputs: mainInputs, rows } });
    assert.equal(reset.focus, a);
    const absentA = await callTool({ action: 'answer', inputId: a, answer: { status: 'absent' } });
    assert.equal(absentA.ok, true);
    assert.equal(absentA.done, true);
    assert.equal(absentA.reason, 'determined');
    assert.equal(absentA.focus, null);
    // a 显式缺席固定为 false，类别唯一为 low。
    assert.deepEqual([...absentA.possibleCategories].sort(), [low]);
    const prompt3 = await readPrompt();
    assert.ok(prompt3.includes(determinedText), 'absent fixed fact must stop clarification');
    assert.ok(!prompt3.includes('[selective-clarify] ask only about '), 'absent fixed fact must not ask');
  } finally {
    try { await callTool({ action: 'clear' }); } catch (error) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const uid = globalThis.crypto.randomUUID();
  const a = 'a_' + uid;
  const b = 'b_' + uid;
  const c = 'c_' + uid;
  const low = 'low_' + uid;
  const mid = 'mid_' + uid;
  const high = 'high_' + uid;
  // 独立推导：类别表与运行期一致，初始焦点为 a，c 不可改变类别。
  const rows = [
    { values: { [a]: false, [b]: false, [c]: false }, category: low },
    { values: { [a]: false, [b]: false, [c]: true }, category: low },
    { values: { [a]: false, [b]: true, [c]: false }, category: low },
    { values: { [a]: false, [b]: true, [c]: true }, category: low },
    { values: { [a]: true, [b]: false, [c]: false }, category: mid },
    { values: { [a]: true, [b]: false, [c]: true }, category: mid },
    { values: { [a]: true, [b]: true, [c]: false }, category: high },
    { values: { [a]: true, [b]: true, [c]: true }, category: high }
  ];
  const result = await runTask({
    prompt: '请通过 selectiveClarify 设置当前三值事实任务，并汇报下一项待澄清输入。',
    responses: [
      {
        tool: 'selectiveClarify',
        arguments: {
          action: 'set',
          task: {
            inputs: [
              { id: a, status: 'unknown', domain: [true, false] },
              { id: b, status: 'unknown', domain: [true, false] },
              { id: c, status: 'unknown', domain: [true, false] }
            ],
            rows
          }
        }
      },
      '已完成状态初始化。'
    ]
  });
  assert.ok(Array.isArray(result.requests), 'requests must be an array');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests');
  const callEvent = result.events.find((event) => event.type === 'tool/call' && event.data?.name === 'selectiveClarify');
  assert.ok(callEvent?.data?.callId, 'missing selectiveClarify tool call event');
  const message = result.events.find((event) =>
    event.type === 'tool/result' && event.data?.message?.toolCallId === callEvent.data.callId
  )?.data?.message;
  assert.ok(message, 'missing tool result for selectiveClarify');
  assert.ok(message.isError !== true, 'selectiveClarify returned protocol error');
  const payload = decodeToolContent(message.content);
  assert.equal(payload.ok, true);
  assert.equal(payload.active, true);
  assert.equal(payload.done, false);
  assert.equal(payload.reason, 'clarify');
  assert.equal(payload.focus, a);
  assert.deepEqual([...payload.possibleCategories].sort(), [high, low, mid].sort());
  const markerA = '[selective-clarify] ask only about ' + a + '.';
  const requestTexts = result.requests.map((request) => collectText(request.messages, []).join('\n'));
  assert.ok(!requestTexts[0].includes(markerA), 'mechanism must be inactive before tool state is set');
  assert.ok(
    requestTexts.slice(1).some((text) => text.includes(markerA)),
    'following model request must carry only the selected clarification focus'
  );
}
