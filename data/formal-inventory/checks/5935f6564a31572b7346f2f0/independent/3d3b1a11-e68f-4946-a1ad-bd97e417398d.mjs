// 独立验收：PathWISE 结构化跨阶段上下文机制（角色 contextMemory）。
// 只通过当前已安装的真实服务与真实 DSH Agent 回合断言，不导入插件源码/自测。
//
// 论文依据（路径 WISE Phase 1/4a/4b/5 与 3.5 节）：
// - Phase 1 视觉解析产物必须先通过严格模式校验（必填字段、类型、引用完整性）才进入下游；
// - Phase 4b 在生成路由提示前，用确定性解析器从定义库提取 library/version + nodeId→defineName
//   符号表，并注入带插件前缀的 prompt section，强制精确符号复用；
// - Phase 5 把最终选中的节点回指 Phase 1 源表示，恢复原文与视觉属性（颜色/加粗/大写）；
// - 不通过校验的产物被拒绝且不得覆盖最近一次有效上下文。

const SERVICE = 'pathwise-structured-context.context';
const SYMBOL_SECTION = 'pathwise-structured-context.symbols';
const SOURCE_CONTEXT = 'pathwise-structured-context.source-map';
const PLUGIN_PREFIX = 'pathwise-structured-context.';

function sectionText(assembled, name) {
  const hit = (assembled?.sections ?? []).find((s) => s.name === name);
  return hit && typeof hit.text === 'string' ? hit.text : null;
}

function contextText(assembled, name) {
  const hit = (assembled?.contexts ?? []).find((c) => c.name === name);
  return hit && typeof hit.text === 'string' ? hit.text : null;
}

/** 只读取消息 content 中的文本块；不递归收集对象里的字符串。 */
function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block.text === 'string' && (block.type === undefined || block.type === 'text')) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function messageText(message) {
  return blockText(message?.content);
}

function requestText(request) {
  const messages = request?.messages ?? [];
  return messages.map((m) => `[${m.role}]\n${messageText(m)}`).join('\n');
}

function systemText(request) {
  const messages = request?.messages ?? [];
  return messages.filter((m) => m.role === 'system').map(messageText).join('\n');
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

const DIAGRAM = {
  nodes: [
    {
      id: 'n1',
      type: 'start_block',
      text: 'Suspected colorectal referral',
      visual: { background: '#ffffff' },
    },
    {
      id: 'n2',
      type: 'criteria_block',
      text: 'FIT > 10',
      visual: { bold: true },
    },
    {
      id: 'n3',
      type: 'end_block',
      text: 'Colonoscopy referral',
      visual: { background: '#ff0000', uppercase: true },
    },
  ],
  edges: [
    { from: 'n1', to: 'n2' },
    { from: 'n2', to: 'n3' },
  ],
};

const DEFINITIONS = {
  libraryName: 'ColorectalPathway',
  version: '2.1.0',
  definitions: [
    { nodeId: 'n2', defineName: 'FITAboveTen', computable: true },
    { nodeId: 'n3', defineName: 'ColonoscopyAction', computable: false },
  ],
};

/** 真实 Profile 内的服务级行为：校验闸门、符号表、注入、复用核验、回指。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(entryId, 'entryId required');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `真实服务 ${SERVICE} 必须存在`);
  for (const method of ['registerDiagram', 'registerDefinitions', 'checkReuse', 'resolve', 'snapshot']) {
    assert.equal(typeof service[method], 'function', `服务缺少 ${method}`);
  }

  /* ---------- 1. 页面/阶段上文的空态：显式提示，不编造符号 ---------- */
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  const emptySection = sectionText(emptyAssembly, SYMBOL_SECTION);
  assert.equal(typeof emptySection, 'string', '必须存在带插件前缀的符号 prompt section');
  assert.ok(SYMBOL_SECTION.startsWith(PLUGIN_PREFIX), 'section 名必须带插件前缀');
  assert.match(emptySection, /No upstream symbol table registered yet/);
  assert.match(emptySection, /Do not invent library names, versions, or define names/);
  assert.equal(countOccurrences(emptySection, 'Library:'), 0, '空态不得伪造库名');

  const initial = service.snapshot();
  assert.equal(initial.hasDiagram, false);
  assert.equal(initial.hasDefinitions, false);
  assert.equal(initial.symbolTable, null);

  /* ---------- 2. 模式校验闸门：必填字段 / 类型 / 引用完整性 ---------- */
  const badDiagram = service.registerDiagram({
    nodes: [
      { id: 'a', type: 'start_block', text: 'x' },
      { id: 'a', type: 'criteria_block', text: 'y' },
      { id: 'b', type: 'criteria_block', text: 42 },
      { id: 'c', type: 'not_a_node_type', text: 'z' },
    ],
    edges: [{ from: 'a', to: 'ghost' }],
  });
  assert.equal(badDiagram.ok, false, '非法图必须被拒绝');
  assert.ok(badDiagram.errors.some((e) => e.includes('duplicate')), '重复 id 必须报错');
  assert.ok(badDiagram.errors.some((e) => e.includes('type invalid')), '非法节点类型必须报错');
  assert.ok(badDiagram.errors.some((e) => e.includes('text must be a string')), '类型错误必须报错');
  assert.ok(badDiagram.errors.some((e) => e.includes('unknown node')), '引用完整性必须报错');
  assert.equal(service.snapshot().hasDiagram, false, '被拒产物不得登记');
  assert.ok(service.snapshot().lastErrors.length >= 4, '失败必须留下可读错误');
  assert.match(sectionText(await ctx.systemPrompt.assemble({}), SYMBOL_SECTION), /No upstream symbol table registered yet/);

  /* ---------- 3. 合法图登记 + 视觉属性规范化（供回指使用） ---------- */
  const diagramRes = service.registerDiagram(DIAGRAM);
  assert.equal(diagramRes.ok, true);
  assert.equal(service.snapshot().hasDiagram, true);
  const normalizedEnd = diagramRes.value.nodes.find((n) => n.id === 'n3');
  assert.equal(normalizedEnd.visual.background, '#ff0000');
  assert.equal(normalizedEnd.visual.uppercase, true);
  assert.equal(diagramRes.value.edges.length, 2);

  /* ---------- 4. 非法定义库不得生成符号表 ---------- */
  const badDefs = service.registerDefinitions({
    libraryName: 'OverwriteAttempt',
    version: '9.9.9',
    definitions: [
      { nodeId: 'n2', defineName: 'SameName' },
      { nodeId: 'n3', defineName: 'SameName' },
      { nodeId: 'n1' },
    ],
  });
  assert.equal(badDefs.ok, false);
  assert.ok(badDefs.errors.some((e) => e.includes('defineName duplicate')), '定义名重复必须报错');
  assert.ok(badDefs.errors.some((e) => e.includes('defineName must be a non-empty string')));
  assert.equal(service.snapshot().hasDefinitions, false, '非法定义不得登记');
  assert.equal(service.snapshot().symbolTable, null, '非法定义不得产生符号表');
  const afterBad = sectionText(await ctx.systemPrompt.assemble({}), SYMBOL_SECTION);
  assert.ok(!afterBad.includes('OverwriteAttempt'), '非法库名不得进入提示');

  /* ---------- 5. 合法定义库 → 确定性符号表 → 注入文本 ---------- */
  const defsRes = service.registerDefinitions(DEFINITIONS);
  assert.equal(defsRes.ok, true);
  const table = defsRes.value;
  assert.equal(table.libraryName, 'ColorectalPathway');
  assert.equal(table.version, '2.1.0');
  assert.match(table.digest, /^[0-9a-f]{64}$/, '符号表必须带确定性摘要');
  assert.deepEqual(table.bindings, [
    { nodeId: 'n2', defineName: 'FITAboveTen' },
    { nodeId: 'n3', defineName: 'ColonoscopyAction' },
  ]);
  assert.equal(table.bindings.length, DEFINITIONS.definitions.length, '绑定数须等于定义数（含 false 占位）');

  const boundAssembly = await ctx.systemPrompt.assemble({});
  const symbols = sectionText(boundAssembly, SYMBOL_SECTION);
  assert.match(symbols, /Library: ColorectalPathway v2\.1\.0/);
  assert.ok(symbols.includes(table.digest), '注入文本必须携带摘要');
  assert.ok(symbols.includes('- n2 -> FITAboveTen'));
  assert.ok(symbols.includes('- n3 -> ColonoscopyAction'));
  assert.equal(countOccurrences(symbols, 'Library: ColorectalPathway'), 1, '同一 section 内不得重复注入');

  const sourceMap = contextText(boundAssembly, SOURCE_CONTEXT);
  assert.equal(typeof sourceMap, 'string', '源表示 context 必须注册');
  assert.ok(SOURCE_CONTEXT.startsWith(PLUGIN_PREFIX));
  assert.ok(sourceMap.includes('Suspected colorectal referral'));
  assert.ok(sourceMap.includes('n2 | criteria_block | FIT > 10'));
  assert.ok(sourceMap.includes('Colonoscopy referral'));

  /* ---------- 6. 输入变化 → 注入变化（精确符号，非自由生成） ---------- */
  const redefs = {
    libraryName: 'ColorectalPathway',
    version: '2.2.0',
    definitions: [
      { nodeId: 'n2', defineName: 'FITStrictlyAboveTen' },
      { nodeId: 'n3', defineName: 'ColonoscopyAction' },
    ],
  };
  const redefsRes = service.registerDefinitions(redefs);
  assert.equal(redefsRes.ok, true);
  assert.notEqual(redefsRes.value.digest, table.digest, '绑定变化必须改变摘要');

  const symbols2 = sectionText(await ctx.systemPrompt.assemble({}), SYMBOL_SECTION);
  assert.ok(symbols2.includes('- n2 -> FITStrictlyAboveTen'));
  assert.ok(!symbols2.includes('FITAboveTen'), '旧符号不得残留');
  assert.ok(symbols2.includes('v2.2.0'));

  // 同一输入重复登记 → 摘要与注入稳定
  const repeat = service.registerDefinitions(redefs);
  assert.equal(repeat.ok, true);
  assert.equal(repeat.value.digest, redefsRes.value.digest, '符号表提取必须确定性');
  const symbols3 = sectionText(await ctx.systemPrompt.assemble({}), SYMBOL_SECTION);
  assert.equal(symbols3, symbols2, '同一状态两次组装的注入文本必须一致');

  /* ---------- 7. 失败反馈：非法重登记不覆盖最近有效上下文 ---------- */
  const rejectedOverwrite = service.registerDefinitions({
    libraryName: 'OverwriteAttempt',
    version: '9.9.9',
    definitions: [{ nodeId: 'n2' }],
  });
  assert.equal(rejectedOverwrite.ok, false);
  assert.ok(service.snapshot().lastErrors.length > 0, '拒绝必须反馈具体错误');
  const afterReject = sectionText(await ctx.systemPrompt.assemble({}), SYMBOL_SECTION);
  assert.ok(afterReject.includes('- n2 -> FITStrictlyAboveTen'), '有效符号必须保留');
  assert.ok(!afterReject.includes('OverwriteAttempt'), '被拒库名不得覆盖');

  /* ---------- 8. 下游精确复用核验（接受正确、拒绝编造/未知） ---------- */
  const reuseOk = service.checkReuse([
    { nodeId: 'n2', defineName: 'FITStrictlyAboveTen' },
    { nodeId: 'n3', defineName: 'ColonoscopyAction' },
  ]);
  assert.equal(reuseOk.ok, true, '精确复用必须通过');

  const invented = service.checkReuse([{ nodeId: 'n2', defineName: 'InventedDefinition' }]);
  assert.equal(invented.ok, false, '编造符号必须被拒');
  assert.ok(invented.errors.some((e) => e.includes('mismatch')));

  const unknownNode = service.checkReuse([{ nodeId: 'zzz', defineName: 'FITStrictlyAboveTen' }]);
  assert.equal(unknownNode.ok, false);
  assert.ok(unknownNode.errors.some((e) => e.includes('not in symbol table')));

  /* ---------- 9. 最终产物回指源表示（文本 + 视觉属性） ---------- */
  const resolved = service.resolve('n3');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.value.id, 'n3');
  assert.equal(resolved.value.text, 'Colonoscopy referral');
  assert.equal(resolved.value.visual.background, '#ff0000', '必须恢复背景色');
  assert.equal(resolved.value.visual.uppercase, true, '必须恢复大写视觉信号');

  const missing = service.resolve('missing-node');
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => e.includes('node not found')));

  // 源表示上下文与回指在定义库变化后仍指向 Phase 1 原文
  const finalAssembly = await ctx.systemPrompt.assemble({});
  assert.ok(contextText(finalAssembly, SOURCE_CONTEXT).includes('Suspected colorectal referral'));
  assert.equal(service.resolve('n2').value.text, 'FIT > 10');
}

/**
 * 全新真实 DSH Profile 中的行为验收：真实 Agent 回合，确定性模型响应。
 * 通过 before(agent) 用真实服务登记上游产物，检查模型实际收到的请求与持久化事件。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(entryId, 'entryId required');
  assert.equal(typeof runTask, 'function', 'runTask 必须可用');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `真实服务 ${SERVICE} 必须存在`);
  assert.equal(service.snapshot().hasDefinitions, false, '初始不得已有定义库上下文');

  // 真实上下文注册（非构造 ctx）：空态注入必须进入真实系统提示
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  assert.match(sectionText(emptyAssembly, SYMBOL_SECTION), /No upstream symbol table registered yet/);

  /* ---------- 回合 1：空态下的真实模型请求 ---------- */
  const turnEmpty = await runTask({
    prompt: 'Assemble the routing context now.',
    responses: ['No upstream symbols are registered, so I will not invent any.'],
  });
  assert.ok(Array.isArray(turnEmpty.requests) && turnEmpty.requests.length >= 1, '必须产生真实模型请求');
  const emptyRequest = turnEmpty.requests[0];
  assert.ok(Array.isArray(emptyRequest.messages));
  assert.equal(countOccurrences(systemText(emptyRequest), 'No upstream symbol table registered yet'), 1);
  assert.equal(countOccurrences(systemText(emptyRequest), 'Library:'), 0);
  const emptyAssistant = (turnEmpty.events ?? []).filter((e) => e.type === 'assistant/message');
  assert.ok(emptyAssistant.length >= 1, '真实回合必须产生 assistant/message 事件');

  /* ---------- 回合 2：登记上游产物后，符号表与源表示真实进入模型上下文 ---------- */
  let registered = null;
  let diagramRegistered = null;
  const turnBound = await runTask({
    prompt: 'Generate the routing library using only the upstream symbols.',
    responses: ['Routing will reuse FITAboveTen and ColonoscopyAction exactly as registered.'],
    before: async (agent) => {
      assert.ok(agent, 'before 必须收到真实 Agent');
      assert.ok(agent.session, '真实 Agent 必须持有 session');
      assert.ok(agent.session.header, 'session 必须带真实 header');

      diagramRegistered = service.registerDiagram(DIAGRAM);
      assert.equal(diagramRegistered.ok, true);
      registered = service.registerDefinitions(DEFINITIONS);
      assert.equal(registered.ok, true);
      assert.equal(service.snapshot().hasDefinitions, true);

      // 同一真实服务立刻组装，确认状态已生效
      assert.match(
        sectionText(await ctx.systemPrompt.assemble({}), SYMBOL_SECTION),
        /Library: ColorectalPathway v2\.1\.0/,
      );
    },
    after: async (agent, result) => {
      assert.ok(agent.session, 'after 仍必须持有真实 Agent');
      const request = result.requests[0];
      const system = systemText(request);
      assert.equal(countOccurrences(system, 'Library: ColorectalPathway v2.1.0'), 1, '库名须恰好注入一次');
      assert.equal(countOccurrences(system, `Symbol digest: ${registered.value.digest}`), 1, '摘要须进入系统提示');
      assert.ok(system.includes('- n2 -> FITAboveTen'));
      assert.ok(system.includes('- n3 -> ColonoscopyAction'));
      assert.ok(system.includes('FIT > 10'), '源文本回指须进入真实请求');
      assert.ok(system.includes('Colonoscopy referral'));

      const userInput = request.messages.filter((m) => m.role === 'user').map(messageText).join('\n');
      assert.ok(userInput.includes('Generate the routing library using only the upstream symbols.'));

      // 持久化事件：源表示作为 runtime-context 快照真实落盘
      const runtimeContext = (result.events ?? []).filter(
        (e) => e.type === 'user/message' && e.data?.source?.kind === 'runtime-context',
      );
      assert.ok(runtimeContext.length >= 1, '必须存在 runtime-context 用户消息');
      const runtimeText = runtimeContext.map((e) => messageText(e.data)).join('\n');
      assert.ok(runtimeText.includes('Source diagram nodes (id | type | text):'));
      assert.ok(runtimeText.includes('n2 | criteria_block | FIT > 10'));

      const assistant = (result.events ?? []).filter((e) => e.type === 'assistant/message');
      assert.ok(assistant.length >= 1);
      assert.ok(
        assistant.some((e) => blockText(e.data?.message?.content).includes('FITAboveTen')),
        '模型响应必须看到并使用已注册符号',
      );
    },
  });
  assert.ok(turnBound.requests.length >= 1);

  /* ---------- 回合 3：非法产物被拒后，真实提示仍保持最近有效符号 ---------- */
  const turnRejected = await runTask({
    prompt: 'Retry with the rejected library name.',
    responses: ['The invalid library was rejected; the last validated symbols remain authoritative.'],
    before: async () => {
      assert.equal(service.snapshot().hasDefinitions, true, '上一回合登记的有效上下文必须保留');
      const rejectedDefs = service.registerDefinitions({
        libraryName: 'OverwriteAttempt',
        version: '9.9.9',
        definitions: [
          { nodeId: 'n2', defineName: 'FITAboveTen' },
          { nodeId: 'n3', defineName: 'FITAboveTen' },
        ],
      });
      assert.equal(rejectedDefs.ok, false);
      assert.ok(rejectedDefs.errors.some((e) => e.includes('defineName duplicate')));

      const rejectedDiagram = service.registerDiagram({
        nodes: [
          { id: 'a', type: 'start_block', text: 'x' },
          { id: 'a', type: 'criteria_block', text: 'y' },
          { id: 'c', type: 'not_a_node_type', text: 'z' },
        ],
        edges: [{ from: 'a', to: 'ghost' }],
      });
      assert.equal(rejectedDiagram.ok, false);
      assert.ok(rejectedDiagram.errors.some((e) => e.includes('unknown node')));
      assert.ok(rejectedDiagram.errors.some((e) => e.includes('type invalid')));
      assert.ok(service.snapshot().lastErrors.length > 0, '拒绝必须留下可诊断错误');
    },
    after: async (agent, result) => {
      const system = systemText(result.requests[0]);
      assert.ok(!system.includes('OverwriteAttempt'), '被拒库名不得进入真实模型上下文');
      assert.ok(system.includes('Library: ColorectalPathway v2.1.0'), '最近有效符号必须保留');
      assert.ok(system.includes('- n2 -> FITAboveTen'));
      assert.ok(system.includes('Colonoscopy referral'), '源表示回指必须保留');
    },
  });
  assert.ok(turnRejected.requests.length >= 1);
}