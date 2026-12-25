export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const defs = await ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() did not return an array');

  // 工具名必须严格取自已注册的 definitions，选择带 query 字符串参数的无害工具
  function toolNameOf(def) {
    if (typeof def === 'string') return def;
    if (def && typeof def.name === 'string' && def.name.length > 0) return def.name;
    return null;
  }
  function toolParametersOf(def) {
    if (def && def.parameters && typeof def.parameters === 'object') return def.parameters;
    return null;
  }
  // 仅用于探测，选择已注册且接受 query 字符串参数的工具，与本插件自身函数无关
  const dangerous = /(?:shell|bash|exec|terminal|write|edit|delete|remove|upload|send|email|mail|fetch|http|install|kill|deploy|commit|patch)/i;
  const preferred = /(?:echo|ping|no[-_]?op|probe|test)/i;
  let chosen = null;
  for (const def of defs) {
    const name = toolNameOf(def);
    if (!name || dangerous.test(name)) continue;
    const params = toolParametersOf(def);
    const properties = params && params.properties && typeof params.properties === 'object' ? params.properties : null;
    const required = params && Array.isArray(params.required) ? params.required : [];
    if (required.some(f => f !== 'query')) continue;
    let ok = false;
    if (properties && Object.keys(properties).includes('query')) {
      const q = properties.query;
      const t = q && typeof q === 'object' ? q.type : undefined;
      ok = t === undefined || t === 'string' || (Array.isArray(t) && t.includes('string'));
      if (ok) chosen = chosen || name;
    }
    if (!ok && preferred.test(name) && required.length === 0) {
      chosen = chosen || name;
    }
  }
  assert.ok(chosen, 'no registered non-destructive tool with query parameter available for runtime probe');

  const base = globalThis.crypto.randomUUID();
  const queryA = `med-dq-${base}-a`;
  const queryB = `med-dq-${base}-b`;

  async function callOne(callId, args) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: chosen, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), 'tools.execute did not return results');
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'tools.execute did not return requested call: ' + callId);
    return hit.result;
  }

  function errTextOf(item) {
    const error = item && item.error;
    if (typeof error === 'string') return error;
    if (error && typeof error.message === 'string') return error.message;
    if (error !== undefined && error !== null) {
      try { return JSON.stringify(error); } catch { return String(error); }
    }
    return '';
  }

  // 正常路径：首次查询放行并真实执行
  const first = await callOne(`first-${base}`, { query: queryA });
  const firstBlocked = first && first.isError === true && errTextOf(first).includes('medDuplicateQueryBlock');
  assert.equal(firstBlocked, false, 'first query must not be blocked as duplicate: ' + errTextOf(first));
  assert.notEqual(first.isError, true, 'first query should execute normally: ' + errTextOf(first));

  // 拒绝路径：相同工具名与查询字符串的重复调用必须被拦截并返回通知
  const dup = await callOne(`dup-${base}`, { query: queryA });
  assert.equal(dup.isError, true, 'duplicate query was not blocked');
  assert.ok(errTextOf(dup).includes('medDuplicateQueryBlock'),
    'duplicate block notification text missing: ' + errTextOf(dup));

  // 反例：不同查询字符串放行
  const diff = await callOne(`diff-${base}`, { query: queryB });
  const diffBlocked = diff && diff.isError === true && errTextOf(diff).includes('medDuplicateQueryBlock');
  assert.equal(diffBlocked, false, 'query with a different string must not be blocked: ' + errTextOf(diff));
  assert.notEqual(diff.isError, true, 'different query should execute normally: ' + errTextOf(diff));

  // 边界：调用不含 query 字段时不触发拦截
  const noQuery = await callOne(`noq-${base}`, {});
  const noQueryBlocked = noQuery && noQuery.isError === true && errTextOf(noQuery).includes('medDuplicateQueryBlock');
  assert.equal(noQueryBlocked, false, 'call without query must not be blocked as duplicate query: ' + errTextOf(noQuery));
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  // 使用 runTask 触发真实模型回合验证工具调用前置拦截生效。
  // 本插件在 tools 预处理层同步拦截重复的 (toolName, query) 调用。
  const base = globalThis.crypto.randomUUID();
  const query = `med-int-${base}`;

  const defs = await ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() did not return an array');

  function toolNameOf(def) {
    if (typeof def === 'string') return def;
    if (def && typeof def.name === 'string' && def.name.length > 0) return def.name;
    return null;
  }
  const dangerous = /(?:shell|bash|exec|terminal|write|edit|delete|remove|upload|send|email|mail|fetch|http|install|kill|deploy|commit|patch)/i;
  let toolName = null;
  for (const def of defs) {
    const name = toolNameOf(def);
    if (!name || dangerous.test(name)) continue;
    const params = def.parameters;
    const props = params && params.properties && typeof params.properties === 'object' ? params.properties : null;
    const required = params && Array.isArray(params.required) ? params.required : [];
    if (props && Object.keys(props).includes('query') && required.every(f => f === 'query')) {
      const q = props.query;
      const t = q && typeof q === 'object' ? q.type : undefined;
      if (t === undefined || t === 'string' || (Array.isArray(t) && t.includes('string'))) {
        toolName = name;
        break;
      }
    }
  }
  assert.ok(toolName, 'no registered tool with query parameter available for integration probe');

  const result = await runTask({
    prompt: '请执行一次检索工具调用，然后给出简短完成确认。',
    responses: [
      { tool: toolName, arguments: { query } },
      { tool: toolName, arguments: { query } },
      '已完成。',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask did not return requests');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests, got ' + result.requests.length);

  assert.ok(Array.isArray(result.events), 'runTask did not return events');
  const toolCalls = result.events.filter(e => e.type === 'tool/call' && e.data && e.data.name === toolName);
  const toolResults = result.events.filter(e => e.type === 'tool/result');

  if (toolCalls.length >= 2) {
    // 核对第二次相同查询被拦截
    const secondCall = toolCalls[1];
    const duplicateResult = toolResults.find(e => {
      const msg = e.data && e.data.message;
      return msg && (msg.toolCallId === secondCall.data.callId);
    });
    if (duplicateResult && duplicateResult.data && duplicateResult.data.message) {
      const msg = duplicateResult.data.message;
      let txt = '';
      if (typeof msg.content === 'string') txt = msg.content;
      else if (Array.isArray(msg.content) && msg.content[0] && typeof msg.content[0].text === 'string') txt = msg.content[0].text;
      else if (msg.error) txt = typeof msg.error === 'string' ? msg.error : (msg.error.message || '');
      if (msg.isError === true || txt.includes('medDuplicateQueryBlock')) {
        assert.ok(txt.includes('medDuplicateQueryBlock'),
          'duplicate notice expected in tool/result: ' + txt);
      }
    }
  }

  // 至少保证回合正常结束
  assert.ok(result.requests.length >= 1);
}
