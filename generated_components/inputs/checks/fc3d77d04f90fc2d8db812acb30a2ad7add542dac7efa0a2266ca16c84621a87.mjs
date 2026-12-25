export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_NAME = 'veritasProvenanceFilterContext';
  const TAG_KEY = 'provenanceTag';
  const INFERRED_TAG = 'inferred';
  const prefix = 'ctxm-' + String(globalThis.crypto.randomUUID());

  const deviceName = prefix + '-device';
  const patientName = prefix + '-patient';
  const ehrName = prefix + '-ehr';
  const inferredName = prefix + '-inferred';

  const deviceValue = prefix + '-device-value';
  const patientValue = prefix + '-patient-value';
  const ehrValue = prefix + '-ehr-value';
  const inferredValue = prefix + '-inferred-value';

  const mixedParameters = [
    { name: deviceName, value: deviceValue, [TAG_KEY]: 'device-verified' },
    { name: patientName, value: patientValue, [TAG_KEY]: 'patient-reported' },
    { name: ehrName, value: ehrValue, [TAG_KEY]: 'EHR-derived' },
    { name: inferredName, value: inferredValue, [TAG_KEY]: INFERRED_TAG }
  ];

  function collectStrings(value, out, depth) {
    if (depth > 8 || value === null || value === undefined) {
      return;
    }
    if (typeof value === 'string') {
      out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        collectStrings(value[index], out, depth + 1);
      }
      return;
    }
    if (value instanceof Map) {
      for (const entry of value) {
        collectStrings(entry[1], out, depth + 1);
      }
      return;
    }
    if (typeof value === 'object') {
      const keys = Object.keys(value);
      for (let index = 0; index < keys.length; index += 1) {
        collectStrings(value[keys[index]], out, depth + 1);
      }
    }
  }

  async function readAssembledText() {
    const assembled = await ctx.systemPrompt.assemble({});
    const parts = [];
    collectStrings(assembled && assembled.sections, parts, 0);
    collectStrings(assembled && assembled.contexts, parts, 0);
    return parts.join('\n');
  }

  let callSeq = 0;
  async function executeRaw(parameters) {
    callSeq += 1;
    const callId = 'ctxm-call-' + prefix + '-' + callSeq;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ parameters: parameters })
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), '工具执行应返回 results 数组');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, '未找到按 callId 匹配的工具结果');
    return hit.result;
  }

  async function executeOk(parameters) {
    const item = await executeRaw(parameters);
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : '工具应正常执行');
    return item.value;
  }

  async function executeErr(parameters) {
    const item = await executeRaw(parameters);
    assert.equal(item.isError, true, '非法输入应产生协议级拒绝');
    return item.error;
  }

  try {
    // 先清空同一底桶，制造未触发基线
    await executeOk([]);
    const baseline = await readAssembledText();
    assert.ok(!baseline.includes(deviceName), '基线上下文不应含本用例字段');
    assert.ok(!baseline.includes(inferredName), '基线上下文不应含本用例 inferred 字段');

    // 正例：四项输入中恰好一项标签为 inferred，独立推导保留 4-1=3 项
    const snapshot = JSON.stringify(mixedParameters);
    const filteredValue = await executeOk(mixedParameters);

    assert.ok(filteredValue && Array.isArray(filteredValue.filteredParameters), '结果应含 filteredParameters');
    assert.equal(filteredValue.filteredParameters.length, 3);
    assert.equal(filteredValue.excludedInferredCount, 1);
    assert.equal(
      filteredValue.filteredParameters.map((item) => item.name).join('|'),
      [deviceName, patientName, ehrName].join('|')
    );
    for (let index = 0; index < filteredValue.filteredParameters.length; index += 1) {
      assert.notEqual(filteredValue.filteredParameters[index][TAG_KEY], INFERRED_TAG);
    }
    assert.equal(filteredValue.filteredParameters[0].value, deviceValue);
    assert.equal(filteredValue.filteredParameters[1].value, patientValue);
    assert.equal(filteredValue.filteredParameters[2].value, ehrValue);

    assert.ok(filteredValue.filteredPrompt.includes(deviceName));
    assert.ok(filteredValue.filteredPrompt.includes(deviceValue));
    assert.ok(filteredValue.filteredPrompt.includes(patientName));
    assert.ok(filteredValue.filteredPrompt.includes(ehrName));
    assert.ok(!filteredValue.filteredPrompt.includes(inferredName));
    assert.ok(!filteredValue.filteredPrompt.includes(inferredValue));

    // 已经写入的上下文在后续系统提示组装中同样排除 inferred
    const afterText = await readAssembledText();
    assert.ok(afterText.includes(deviceName), '后续系统提示应含 device-verified 字段');
    assert.ok(afterText.includes(deviceValue));
    assert.ok(afterText.includes(patientName));
    assert.ok(afterText.includes(ehrName));
    assert.ok(!afterText.includes(inferredName), '后续系统提示不得含 inferred 名称');
    assert.ok(!afterText.includes(inferredValue), '后续系统提示不得含 inferred 值');

    // 不修改原始输入
    assert.equal(JSON.stringify(mixedParameters), snapshot);

    // 边界路径：缺少 provenance tag 应拒绝，且不覆盖既有上下文
    const missingName = prefix + '-missing-tag';
    await executeErr([{ name: missingName, value: prefix + '-missing-value' }]);
    const afterMissing = await readAssembledText();
    assert.ok(afterMissing.includes(deviceName), '缺少标签的非法调用不得清空既有上下文');
    assert.ok(afterMissing.includes(deviceValue));
    assert.ok(!afterMissing.includes(missingName), '缺少标签的字段不得进入上下文');

    // 边界路径：四类之外的标签应拒绝，且不覆盖既有上下文
    const unknownName = prefix + '-unknown-tag';
    await executeErr([{ name: unknownName, value: prefix + '-unknown-value', [TAG_KEY]: 'LLM-generated' }]);
    const afterUnknown = await readAssembledText();
    assert.ok(afterUnknown.includes(deviceName), '未知标签的非法调用不得清空既有上下文');
    assert.ok(afterUnknown.includes(deviceValue));
    assert.ok(!afterUnknown.includes(unknownName), '未知标签字段不得进入上下文');

    // 合法 JSON 字符串输入路径
    const jsonName = prefix + '-json-ehr';
    const jsonValue = prefix + '-json-ehr-value';
    const jsonFiltered = await executeOk(JSON.stringify([
      { name: jsonName, value: jsonValue, [TAG_KEY]: 'EHR-derived' }
    ]));
    assert.equal(jsonFiltered.filteredParameters.length, 1);
    assert.equal(jsonFiltered.excludedInferredCount, 0);
    assert.ok(jsonFiltered.filteredPrompt.includes(jsonName));
    assert.ok(jsonFiltered.filteredPrompt.includes(jsonValue));
    const afterJson = await readAssembledText();
    assert.ok(afterJson.includes(jsonName), 'JSON 字符串输入经过滤后应出现在系统提示中');
    assert.ok(afterJson.includes(jsonValue));

    // 全部为 inferred 时过滤结果为空，且系统提示不出现该字段
    const onlyInferredName = prefix + '-only-inferred';
    const onlyInferredValue = prefix + '-only-inferred-value';
    const onlyInferred = await executeOk([
      { name: onlyInferredName, value: onlyInferredValue, [TAG_KEY]: INFERRED_TAG }
    ]);
    assert.equal(onlyInferred.filteredParameters.length, 0);
    assert.equal(onlyInferred.filteredPrompt, '');
    assert.equal(onlyInferred.excludedInferredCount, 1);

    const afterOnlyInferred = await readAssembledText();
    assert.ok(!afterOnlyInferred.includes(onlyInferredName), '全 inferred 时系统提示不得含该名称');
    assert.ok(!afterOnlyInferred.includes(onlyInferredValue), '全 inferred 时系统提示不得含该值');
  } finally {
    try {
      await executeRaw([]);
    } catch (_ignored) {
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_NAME = 'veritasProvenanceFilterContext';
  const TAG_KEY = 'provenanceTag';
  const INFERRED_TAG = 'inferred';
  const prefix = 'ctxm-int-' + String(globalThis.crypto.randomUUID());

  const deviceName = prefix + '-device';
  const patientName = prefix + '-patient';
  const ehrName = prefix + '-ehr';
  const inferredName = prefix + '-inferred';

  const deviceValue = prefix + '-device-value';
  const patientValue = prefix + '-patient-value';
  const ehrValue = prefix + '-ehr-value';
  const inferredValue = prefix + '-inferred-value';

  const parameters = [
    { name: deviceName, value: deviceValue, [TAG_KEY]: 'device-verified' },
    { name: patientName, value: patientValue, [TAG_KEY]: 'patient-reported' },
    { name: ehrName, value: ehrValue, [TAG_KEY]: 'EHR-derived' },
    { name: inferredName, value: inferredValue, [TAG_KEY]: INFERRED_TAG }
  ];

  function unwarp(raw) {
    if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
      try {
        return JSON.parse(raw[0].text);
      } catch (_error) {
        return raw;
      }
    }
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch (_error) {
        return raw;
      }
    }
    if (raw && typeof raw.content === 'string') {
      try {
        return JSON.parse(raw.content);
      } catch (_error) {
        return raw;
      }
    }
    if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
      try {
        return JSON.parse(raw.content[0].text);
      } catch (_error) {
        return raw;
      }
    }
    return raw;
  }

  const result = await runTask({
    prompt: '在 specialist 上下文组装前执行 provenance 过滤，前缀 ' + prefix,
    responses: [
      { tool: TOOL_NAME, arguments: { parameters: parameters } },
      'provenance 过滤完成'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask 应返回 requests 数组');
  assert.ok(result.requests.length >= 2, '工具调用后应有至少两个请求');
  assert.ok(Array.isArray(result.events), 'runTask 应返回 events 数组');

  const call = result.events.find((event) => (
    event && event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME
  ));
  assert.ok(call && call.data && call.data.callId, '应有可关联的 tool/call 事件与 callId');

  const resultEvent = result.events.find((event) => (
    event && event.type === 'tool/result' &&
    event.data && event.data.message &&
    event.data.message.toolCallId === call.data.callId
  ));
  assert.ok(resultEvent, '应按 toolCallId 找到对应的 tool/result 事件');

  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true, '工具执行不应报错');

  const payload = unwarp(message.content);
  assert.ok(payload && typeof payload === 'object', '工具结果应解码为业务对象');
  assert.ok(Array.isArray(payload.filteredParameters), '工具结果应含 filteredParameters 数组');

  // 独立推导：四项输入中恰好一项标签为 inferred，保留 4-1=3 项，排除 1 项
  assert.equal(payload.filteredParameters.length, 3);
  assert.equal(payload.excludedInferredCount, 1);
  assert.equal(
    payload.filteredParameters.map((item) => item.name).join('|'),
    [deviceName, patientName, ehrName].join('|')
  );
  for (let index = 0; index < payload.filteredParameters.length; index += 1) {
    assert.notEqual(payload.filteredParameters[index][TAG_KEY], INFERRED_TAG);
  }

  assert.ok(typeof payload.filteredPrompt === 'string', 'filteredPrompt 应是字符串');
  assert.ok(payload.filteredPrompt.includes(deviceName));
  assert.ok(payload.filteredPrompt.includes(deviceValue));
  assert.ok(payload.filteredPrompt.includes(patientName));
  assert.ok(payload.filteredPrompt.includes(ehrName));
  assert.ok(!payload.filteredPrompt.includes(inferredName));
  assert.ok(!payload.filteredPrompt.includes(inferredValue));
}
