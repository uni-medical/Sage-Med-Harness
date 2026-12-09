// LOCKED: false
// 独立验收：PaperQA2（arXiv:2409.13740v2）风格的状态化工具编排（role=orchestration）。
//
// 论文机制（必须真的驱动 DSH 执行，不能降级为“存在但未执行的服务/静态提示”）：
//   1. 多步工具循环 paper_search -> gather_evidence -> citations_traversal -> generate_answer；
//   2. 排序/择优：gather 结果按 score 排序后取 top-k 作为证据；answer 必须引用这些证据键；
//   3. 引用遍历：theta_o = ceil(alpha * |Dprev|)，排除已知论文，保留被后续引用次数最高的论文，上限 l；
//   4. 合法性：未 paper_search 不得 gather；无证据不得 generate / traversal；
//   5. 终止：generate 完成、或尝试次数/预算（maxSearches / maxSteps）耗尽后拒绝继续调度；
//   6. 状态快照（论文/证据/尝试/成本/是否结束）随每一步回写到模型可见上下文。
//
// 约束：不导入插件源码、不复制安装自测、不构造假 ctx、不发起外部模型请求。
// runtimeCheck 走真实已安装 Profile 的 ctx.reflect 服务；integrationCheck 走真实 Agent 回合（runTask）。
// 不依赖任何旧版本 ID：工具按语义后缀发现，服务按声明名发现。

const SERVICE = 'paperqa2Orchestrator';
const CANONICAL = ['paper_search', 'gather_evidence', 'citations_traversal', 'generate_answer'];

const norm = (v) => String(v == null ? '' : v).toLowerCase().replace(/[^a-z0-9]/g, '');

function canonicalOf(name) {
  const n = norm(name);
  if (!n) return null;
  for (const c of CANONICAL) {
    const cc = norm(c);
    if (n === cc || n.endsWith(cc)) return c;
  }
  return null;
}

function findTool(defs, canonical) {
  const list = Array.isArray(defs) ? defs : [];
  return list.find((d) => canonicalOf(d && d.name) === canonical);
}

function valueForSchema(schema) {
  if (!schema || typeof schema !== 'object') return 'protein folding';
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) return schema.const;
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === 'string') return 'protein folding';
  if (type === 'integer' || type === 'number') return 1;
  if (type === 'boolean') return false;
  if (type === 'array') return [];
  if (type === 'object') return buildArgsFromSchema({ parameters: schema });
  return 'protein folding';
}

// 从工具 JSON Schema 构造确定性参数：必填项取顶层 required，值按类型/枚举给出；
// overrides 只在字段确实存在于 properties 时生效（避免向严格校验器塞未知字段）。
function buildArgsFromSchema(def, overrides = {}) {
  const params = def && typeof def.parameters === 'object' && def.parameters ? def.parameters : {};
  const props = params.properties && typeof params.properties === 'object' ? params.properties : {};
  const required = Array.isArray(params.required) ? params.required.filter((k) => typeof k === 'string') : [];
  const keys = new Set(required);
  for (const key of Object.keys(overrides)) if (Object.prototype.hasOwnProperty.call(props, key)) keys.add(key);
  if (keys.size === 0 && required.length === 0) for (const key of Object.keys(props)) keys.add(key);
  const args = {};
  for (const key of keys) {
    const schema = props[key] || {};
    const value = Object.prototype.hasOwnProperty.call(overrides, key) ? overrides[key] : valueForSchema(schema);
    args[key] = schemaTypeCompatible(schema, value) ? value : valueForSchema(schema);
  }
  return args;
}

function schemaTypeCompatible(schema, value) {
  const type = Array.isArray(schema && schema.type) ? schema.type[0] : schema && schema.type;
  if (!type) return true;
  if (type === 'string') return typeof value === 'string';
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'number') return typeof value === 'number';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return true;
}

function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

// 只读取会话消息体（messages[].content 的文本块），不递归扫描事件元数据。
function requestText(req) {
  const messages = req && Array.isArray(req.messages) ? req.messages : [];
  return messages.map((m) => blocksText(m && m.content)).join('\n');
}

function collectToolEvents(events) {
  const calls = new Map();
  const results = [];
  const list = Array.isArray(events) ? events : [];
  for (const ev of list) {
    const type = String((ev && (ev.type || ev.name)) || '');
    const data = (ev && ev.data) || {};
    if (type === 'tool/call' && data && typeof data === 'object') {
      if (data.callId) calls.set(String(data.callId), { name: String(data.name || ''), arguments: data.arguments });
      continue;
    }
    if (type === 'tool/result') {
      const message = data.message || {};
      results.push({
        callId: message.toolCallId != null ? String(message.toolCallId) : null,
        isError: message.isError === true,
        text: blocksText(message.content),
        errorReason: String((data.error && (data.error.reason || data.error.code)) || ''),
      });
    }
  }
  return { calls, results };
}

function lastNumber(text, field) {
  if (typeof text !== 'string' || !text) return null;
  let out = null;
  let m = null;
  const json = new RegExp('"' + field + '"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)', 'g');
  while ((m = json.exec(text)) !== null) out = Number(m[1]);
  if (out !== null) return out;
  const form = new RegExp('(?:^|[^A-Za-z0-9_])' + field + '\\s*[=:]\\s*(-?\\d+)', 'gi');
  while ((m = form.exec(text)) !== null) out = Number(m[1]);
  return out;
}

function lastBool(text, field) {
  if (typeof text !== 'string' || !text) return null;
  let out = null;
  let m = null;
  const json = new RegExp('"' + field + '"\\s*:\\s*(true|false)', 'gi');
  while ((m = json.exec(text)) !== null) out = m[1].toLowerCase() === 'true';
  if (out !== null) return out;
  const form = new RegExp('(?:^|[^A-Za-z0-9_])' + field + '\\s*[=:]\\s*(true|false|1|0)', 'gi');
  while ((m = form.exec(text)) !== null) out = /^(true|1)$/i.test(m[1]);
  return out;
}

function lastStringArray(text, field) {
  if (typeof text !== 'string' || !text) return null;
  const re = new RegExp('"' + field + '"\\s*:\\s*\\[([^\\]]*)\\]', 'g');
  let m = null;
  let last = null;
  while ((m = re.exec(text)) !== null) last = m[1];
  if (last === null) return null;
  return last
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => s.replace(/^"(.*)"$/s, '$1'));
}

function stateOf(value) {
  if (value && typeof value === 'object' && value.state && typeof value.state === 'object') return value.state;
  return value;
}

function countOf(snap, names) {
  if (!snap || typeof snap !== 'object') return NaN;
  for (const name of names) {
    const v = snap[name];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (Array.isArray(v)) return v.length;
  }
  return NaN;
}

function idListOf(snap) {
  const arr = snap && Array.isArray(snap.papers) ? snap.papers : [];
  const ids = [];
  for (const item of arr) {
    if (typeof item === 'string') ids.push(item);
    else if (item && typeof item.id === 'string') ids.push(item.id);
  }
  return ids;
}

function deepFindKey(value, key, depth = 0) {
  if (depth > 6 || value == null) return undefined;
  if (Array.isArray(value)) {
    for (const v of value) {
      const r = deepFindKey(v, key, depth + 1);
      if (r !== undefined) return r;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(value, key)) return value[key];
  for (const v of Object.values(value)) {
    const r = deepFindKey(v, key, depth + 1);
    if (r !== undefined) return r;
  }
  return undefined;
}

// 把“抛异常 / 返回 {ok:false}”统一为拒绝，便于同一断言覆盖两种实现风格。
async function attempt(fn) {
  try {
    const value = await fn();
    if (value && typeof value === 'object' && value.ok === false) {
      return { ok: false, value, reason: String(value.reason || value.message || value.error || '') };
    }
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error, reason: String((error && (error.message || error.code)) || error || '') };
  }
}

// ---------------------------------------------------------------------------
// runtimeCheck：真实 Profile 中已安装服务的状态机行为（不经过任何模型）
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // role 由宿主按已激活 Entry 声明提供；加载失败时宿主可能不提供 role，
  // 此时由后续“服务/工具必须存在”的断言给出真正的失败证据。
  assert.ok(role === undefined || role === 'orchestration', `检查仅适用于 orchestration Entry，实际 role=${String(role)}`);
  assert.ok(entryId, 'entryId 必须由检查框架提供');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `真实 ctx 中必须注册 ${SERVICE} 服务`);
  for (const method of ['start', 'step', 'prompt']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE} 必须暴露 ${method}()`);
  }

  const started = await attempt(() => svc.start('Which mechanism explains protein folding cooperativity?'));
  assert.equal(started.ok, true, `start() 必须接受问题：${started.reason}`);
  const id = started.value && typeof started.value === 'object' ? started.value.id : started.value;
  assert.ok(id, 'start() 必须返回运行 id');

  // 1) 顺序合法性：未搜索前不得 gather / traversal / generate，且拒绝原因必须点名前置状态。
  const preGather = await attempt(() => svc.step(id, 'gather_evidence', { query: 'protein folding', chunks: [] }));
  assert.equal(preGather.ok, false, '未 paper_search 时 gather_evidence 必须被拒绝');
  assert.match(preGather.reason, /paper|search/i);

  const preGenerate = await attempt(() => svc.step(id, 'generate_answer', {}));
  assert.equal(preGenerate.ok, false, '无证据时 generate_answer 必须被拒绝');
  assert.match(preGenerate.reason, /evidence|gather/i);

  const preTraversal = await attempt(() => svc.step(id, 'citations_traversal', { citations: {} }));
  assert.equal(preTraversal.ok, false, '无证据时 citations_traversal 必须被拒绝');
  assert.match(preTraversal.reason, /evidence|gather/i);

  // 2) 合法搜索推进状态；提示快照随状态变化（不是静态提示）。
  const search = await attempt(() =>
    svc.step(id, 'paper_search', {
      query: 'protein folding',
      papers: [{ id: 'pqa2-p1' }, { id: 'pqa2-p2' }],
    }),
  );
  assert.equal(search.ok, true, `paper_search 必须被接受：${search.reason}`);
  const afterSearch = stateOf(search.value);
  assert.ok(countOf(afterSearch, ['papers']) >= 1, '搜索后论文数必须 >= 1');
  const promptAfterSearch = String(await svc.prompt(id));
  assert.ok(promptAfterSearch.length > 0, 'prompt(id) 必须返回状态提示文本');

  // 3) 证据排序：score 决定 top-k 顺序（构造 9,8,7,6,5 且达到默认 minEvidenceForAnswer=5）。
  const chunks = [9, 8, 7, 6, 5].map((score, i) => ({
    key: `ev-${i + 1}`,
    score,
    paperId: i % 2 === 0 ? 'pqa2-p1' : 'pqa2-p2',
    summary: `evidence summary ${i + 1}`,
  }));
  const gather = await attempt(() => svc.step(id, 'gather_evidence', { query: 'protein folding evidence', chunks }));
  assert.equal(gather.ok, true, `gather_evidence 必须被接受：${gather.reason}`);
  const afterGather = stateOf(gather.value);
  assert.ok(countOf(afterGather, ['evidence']) >= 5, 'gather 后证据数必须 >= 5（默认 answer 门槛）');
  const promptAfterGather = String(await svc.prompt(id));
  assert.notEqual(promptAfterGather, promptAfterSearch, '状态快照必须随证据增长变化');
  assert.match(promptAfterGather, /evidence/i);

  // 4) 引用遍历：alpha=1/3，|Dprev|={p1,p2} => theta=ceil(2/3)=1；
  //    c-x/c-y 被 2 篇引用、c-z 被 1 篇引用，全部达到 theta 且 <= l=12，且排除已知论文。
  const traversal = await attempt(() =>
    svc.step(id, 'citations_traversal', {
      citations: { 'pqa2-p1': ['c-x', 'c-y', 'c-z'], 'pqa2-p2': ['c-x', 'c-y'] },
    }),
  );
  assert.equal(traversal.ok, true, `证据达阈值后 citations_traversal 必须被接受：${traversal.reason}`);
  const afterTraversal = stateOf(traversal.value);
  const paperIds = idListOf(afterTraversal);
  assert.ok(countOf(afterTraversal, ['traversals']) >= 1, '遍历后 traversals 必须 >= 1');
  assert.ok(paperIds.includes('c-x'), '被 2 篇来源引用的论文必须保留');
  assert.ok(paperIds.includes('c-z'), '达到 theta=ceil(1/3*2)=1 的引用必须保留（alpha 取整）');
  assert.equal(
    countOf(afterTraversal, ['papers']),
    countOf(afterGather, ['papers']) + 3,
    '遍历必须恰好加入 3 篇新论文（排除已知论文、全部达到 theta、未超 l=12）',
  );

  // 5) 答案生成：按 score 排序引用证据并终结运行。
  const generate = await attempt(() => svc.step(id, 'generate_answer', {}));
  assert.equal(generate.ok, true, `证据充足时 generate_answer 必须被接受：${generate.reason}`);
  const afterGenerate = stateOf(generate.value);
  assert.equal(afterGenerate && afterGenerate.finished, true, 'generate_answer 后运行必须标记 finished');
  const answerKeys = deepFindKey(afterGenerate, 'evidenceKeys');
  assert.ok(Array.isArray(answerKeys) && answerKeys.length > 0, '答案必须记录所用证据键');
  assert.equal(answerKeys[0], 'ev-1', `最高分证据必须排第一，实际=${JSON.stringify(answerKeys)}`);
  assert.ok(answerKeys.includes('ev-5'), '所有保留证据键都必须可引用');

  // 6) 终止后不得继续调度。
  const postFinish = await attempt(() => svc.step(id, 'paper_search', { query: 'more', papers: [{ id: 'p9' }] }));
  assert.equal(postFinish.ok, false, '运行结束后任何工具都必须被拒绝');
  assert.match(postFinish.reason, /finish|not allowed|already|closed|terminat/i);

  // 7) 尝试次数/预算终止：重复搜索最终必须出现显式预算拒绝（默认 maxSearches=4 / maxSteps=12）。
  const started2 = await attempt(() => svc.start('Budget termination question?'));
  assert.equal(started2.ok, true, 'start() 必须可重复创建运行');
  const id2 = started2.value && typeof started2.value === 'object' ? started2.value.id : started2.value;
  assert.ok(id2, '第二个运行必须有 id');
  let budgetReason = null;
  for (let i = 0; i < 24 && budgetReason === null; i += 1) {
    const r = await attempt(() => svc.step(id2, 'paper_search', { query: `protein folding ${i}`, papers: [{ id: `budget-${i}` }] }));
    if (!r.ok) budgetReason = r.reason;
  }
  assert.ok(budgetReason, '尝试次数/预算耗尽后必须拒绝继续调度（不得无限循环）');
  assert.match(budgetReason, /max|limit|steps|budget|exhaust|attempt|terminat/i);

  // 8) 状态提示必须真实物化到系统提示装配结果（若该服务声明了提示段）。
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble 必须返回 sections');
  const own = assembled.sections.filter((s) => /paperqa/i.test(String((s && s.name) || '')));
  for (const section of own) {
    assert.ok(typeof section.text === 'string' && section.text.trim().length > 0, '编排提示段文本不得为空');
  }
}

// ---------------------------------------------------------------------------
// integrationCheck：真实 Agent 回合中，编排决策是否真的驱动工具执行与上下文
// ---------------------------------------------------------------------------
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  // role 由宿主按已激活 Entry 声明提供；加载失败时宿主可能不提供 role，
  // 此时由后续“服务/工具必须存在”的断言给出真正的失败证据。
  assert.ok(role === undefined || role === 'orchestration', `检查仅适用于 orchestration Entry，实际 role=${String(role)}`);
  assert.ok(entryId, 'entryId 必须由检查框架提供');
  assert.equal(typeof runTask, 'function', '集成检查需要 runTask');

  // 阶段一：真实 Agent 回合内读取工具定义（真实 ctx 服务调用）。
  let defs = [];
  const stage1 = await runTask({
    prompt: '阶段一：列出当前可用的 PaperQA2 编排工具，然后结束。',
    responses: ['已确认编排工具可见。'],
    before(agent) {
      defs = ctx.tools.definitions(agent);
    },
  });
  assert.ok(stage1 && Array.isArray(stage1.requests) && stage1.requests.length >= 1, 'runTask 必须返回真实模型请求');
  assert.ok(Array.isArray(stage1.events) && stage1.events.length >= 1, 'runTask 必须返回真实会话事件');
  assert.ok(requestText(stage1.requests[0]).includes('阶段一'), '初始请求必须包含任务提示');

  const tools = {};
  for (const canonical of CANONICAL) tools[canonical] = findTool(defs, canonical);
  for (const canonical of CANONICAL) {
    assert.ok(tools[canonical], `真实 Agent 中必须注册模型可见的 ${canonical} 工具（不能只有服务或静态提示）`);
    const params = tools[canonical].parameters;
    assert.ok(params && typeof params === 'object', `${canonical} 必须带 JSON Schema 参数`);
    assert.ok(params.properties && typeof params.properties === 'object', `${canonical} 参数必须声明 properties`);
  }

  const searchArgs = buildArgsFromSchema(tools.paper_search, {
    query: 'protein folding',
    q: 'protein folding',
    keywords: 'protein folding',
    search_query: 'protein folding',
  });
  const gatherArgs = buildArgsFromSchema(tools.gather_evidence, {
    query: 'protein folding evidence',
    q: 'protein folding evidence',
    phrase: 'protein folding evidence',
  });
  const traversalArgs = buildArgsFromSchema(tools.citations_traversal);
  const generateArgs = buildArgsFromSchema(tools.generate_answer);

  // 阶段二：真实循环。先违规（gather/generate 在状态不足时）、再合法推进、再验证终止门禁。
  const plan = [
    { tool: tools.gather_evidence.name, arguments: gatherArgs },
    { tool: tools.generate_answer.name, arguments: generateArgs },
    { tool: tools.paper_search.name, arguments: searchArgs },
    { tool: tools.gather_evidence.name, arguments: gatherArgs },
    { tool: tools.citations_traversal.name, arguments: traversalArgs },
  ];
  for (let round = 0; round < 3; round += 1) {
    plan.push({ tool: tools.generate_answer.name, arguments: generateArgs });
    if (round < 2) {
      plan.push({ tool: tools.paper_search.name, arguments: searchArgs });
      plan.push({ tool: tools.gather_evidence.name, arguments: gatherArgs });
    }
  }
  plan.push('PaperQA2 编排循环已结束：结论由上述已收集证据支持。');

  const result = await runTask({
    prompt: '使用 PaperQA2 编排工具循环，回答：蛋白折叠协同性由什么机制解释？',
    responses: plan,
    before(agent) {
      defs = ctx.tools.definitions(agent);
    },
  });
  const requests = result && Array.isArray(result.requests) ? result.requests : [];
  const events = result && Array.isArray(result.events) ? result.events : [];
  const { calls, results } = collectToolEvents(events);
  const nameOf = (r) => (r && r.callId && calls.get(r.callId) ? calls.get(r.callId).name : '');
  const keyOf = (r) => canonicalOf(nameOf(r));

  assert.ok(requests.length >= 5, `真实回合必须产生多步请求（实际 ${requests.length}）`);
  assert.ok(results.length >= 4, `真实回合必须执行工具调用（实际 ${results.length}）`);
  for (const r of results) {
    if (!r.callId) continue;
    assert.ok(calls.has(r.callId), `工具结果必须有可回放的工具调用事件（callId=${r.callId}）`);
  }
  assert.ok(events.some((ev) => String((ev && ev.type) || '').startsWith('assistant/')), '最终回答必须作为助手消息落盘');

  // A. 状态不足的两类违规必须在真实执行中被拒绝，且原因由实际状态决定（互斥原因）。
  const r0 = results[0];
  const r1 = results[1];
  assert.equal(keyOf(r0), 'gather_evidence', '首个调用应为未搜索前的 gather_evidence');
  assert.equal(keyOf(r1), 'generate_answer', '第二个调用应为无证据时的 generate_answer');
  assert.equal(r0.isError, true, '未搜索时 gather_evidence 必须执行失败');
  assert.match(`${r0.text} ${r0.errorReason}`, /paper|search/i);
  assert.equal(r1.isError, true, '无证据时 generate_answer 必须执行失败');
  assert.match(`${r1.text} ${r1.errorReason}`, /evidence|gather/i);

  // B. 合法路径必须真的派发；状态快照必须进入模型可见上下文并在不同状态间变化。
  const r2 = results[2];
  assert.equal(r2.isError, false, `合法 paper_search 必须执行成功：${r2.text.slice(0, 200)}`);
  assert.equal(keyOf(r2), 'paper_search');
  // requests[i+1] 携带第 i 个工具结果；搜索是第 3 个调用，其快照出现在 requests[3]。
  const beforeSearch = lastNumber(requestText(requests[1] || requests[0]), 'papers');
  const afterSearch = lastNumber(requestText(requests[3] || requests[requests.length - 1]), 'papers');
  assert.ok(afterSearch !== null, '搜索后必须把状态快照回写到模型可见上下文（papers 字段缺失）');
  assert.ok(afterSearch >= 1, `搜索后快照论文数必须 >= 1，实际=${afterSearch}`);
  assert.ok((afterSearch) > (beforeSearch === null ? -1 : beforeSearch), '论文数必须由搜索真实推进（快照不能是常量）');

  const r3 = results[3];
  assert.equal(r3.isError, false, `状态满足后 gather_evidence 必须执行成功：${r3.text.slice(0, 200)}`);
  const evidenceBefore = lastNumber(requestText(requests[3] || requests[requests.length - 1]), 'evidence');
  const evidenceAfter = lastNumber(requestText(requests[4] || requests[requests.length - 1]), 'evidence');
  assert.ok(evidenceAfter !== null, 'gather 后快照必须包含 evidence 字段');
  assert.ok(evidenceAfter >= 1, `gather 后证据数必须 >= 1，实际=${evidenceAfter}`);
  assert.ok(evidenceBefore !== null && evidenceBefore >= 1, 'gather 步骤的上下文必须携带搜索后的论文快照');
  const gatherKeys = lastStringArray(r3.text, 'evidenceKeys');
  assert.ok(Array.isArray(gatherKeys) && gatherKeys.length >= 1, 'gather 结果必须回写证据键（answer 需要引用）');

  // C. 引用遍历：成功则必须累计 traversals 且不破坏已有集合；被阈值拒绝也必须是“状态原因”而非未知工具。
  const r4 = results[4];
  if (r4 && r4.isError === false) {
    const traversals = lastNumber(r4.text, 'traversals');
    assert.ok(traversals !== null && traversals >= 1, '遍历成功后快照必须记录 traversals');
    assert.notEqual(lastBool(r4.text, 'finished'), true, '遍历不得直接终结运行');
  } else if (r4) {
    assert.match(`${r4.text} ${r4.errorReason}`, /evidence|score|threshold|paper/i);
    assert.doesNotMatch(`${r4.text} ${r4.errorReason}`, /unknown tool|not found|invalid schema/i);
  }

  // D. 终止：generate_answer 成功（并引用已收集证据键），或尝试次数/预算耗尽后显式停止。
  let termIndex = -1;
  let termReason = '';
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (keyOf(r) === 'generate_answer' && r.isError === false) {
      termIndex = i;
      termReason = 'generate_answer';
      break;
    }
    if (lastBool(r.text, 'finished') === true && results.length === i + 1) {
      termIndex = i;
      termReason = 'finished-snapshot';
      break;
    }
  }
  assert.ok(termIndex >= 0, '编排必须产生可观测的终止（generate 成功，或预算/步数耗尽后 finished）');

  if (termReason === 'generate_answer') {
    const genText = results[termIndex].text;
    assert.ok(genText.length >= 40, 'generate_answer 必须回写非平凡的答案内容');
    assert.ok(gatherKeys.some((k) => genText.includes(k)), '答案必须引用已收集的证据键（证据接地）');
    const remaining = results.slice(termIndex + 1);
    if (remaining.length > 0) {
      assert.ok(remaining.some((r) => r.isError === true), '终止后的工具调用必须被拒绝');
      const denied = remaining.find((r) => r.isError === true);
      assert.match(`${denied.text} ${denied.errorReason}`, /finish|not allowed|already|closed|terminat/i);
    } else {
      assert.equal(results.length, termIndex + 1, '终止后不得继续执行工具');
    }
  } else {
    assert.equal(results.length, termIndex + 1, '预算终止必须发生在最后一轮，且不得继续执行工具');
    assert.ok(results[termIndex].text.length > 0, '预算终止必须回写可观测状态');
  }

  // E. 快照不得是静态提示：不同请求的上下文必须携带不同状态数值。
  const texts = requests.map((req) => requestText(req));
  const distinct = new Set(texts.filter((t) => t.length > 0));
  assert.ok(distinct.size >= 3, '每步上下文必须携带新的执行状态（快照不能恒定）');
}

// 预检脚本使用（不参与准入断言），便于用真实本文件的解析器做夹具一致性核对。
export const reviewFixtures = {
  CANONICAL,
  canonicalOf,
  findTool,
  buildArgsFromSchema,
  valueForSchema,
  blocksText,
  requestText,
  collectToolEvents,
  lastNumber,
  lastBool,
  lastStringArray,
  stateOf,
  countOf,
  idListOf,
  deepFindKey,
};