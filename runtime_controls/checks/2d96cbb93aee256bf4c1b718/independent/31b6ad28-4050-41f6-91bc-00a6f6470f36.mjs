// LOCKED: false
/**
 * 独立验收：KSDS context-memory 机制（论文 Case Study 3 的知识状态与消融说明）。
 *
 * 机制控制流程（论文依据）：
 *  - 每一轮分析把 findings / hypotheses / artifacts / co-investigate feedback 写入
 *    append-only、可 JSON 序列化的知识状态（KSDS），每条带 iteration、kind、id、provenance；
 *  - KSDS 在每次 assemble 时被渲染进模型上下文，因此状态更新立即可见；
 *  - 支持确定性操作：校验追加、按内容哈希去重、按 iteration/kind 查询、折叠被取代假设、
 *    从 KSDS 派生最终报告骨架；
 *  - 原始执行日志是有界回退通道：KSDS 缺失或被消融时，日志/产物仍足以让分析继续
 *    （论文 Supp. Table 6 的消融结果），所以本机制不是编排/决策替换，而是上下文记忆扩展。
 *
 * 集成方式：保留原生 Agent 循环，本 Entry 仅扩展上下文。集成检查验证真实 DSH 回合中
 * 动态 KSDS 以 source.kind=runtime-context / form=snapshot 的 user/message 物化，且
 * 第二轮模型请求携带累积状态。不导入插件源码、不创建假 ctx、不请求外部模型。
 */

const SERVICE = 'ksdsContextMemoryService';
const PREFIX = 'ksdsContextMemory.';
const SECTION = PREFIX + 'knowledgeState';
const CONTEXT = PREFIX + 'knowledgeStateDynamic';

/** 单引号内的字面量计数（在单个上下文字符串内）。 */
function countOf(haystack, needle) {
  if (typeof haystack !== 'string' || needle === '') return 0;
  return haystack.split(needle).length - 1;
}

/** 仅提取消息内容里的文本块，不递归遍历元数据。 */
function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** 单个模型请求的可见正文：messages[].content 的文本块。 */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.map((message) => blocksText(message && message.content)).join('\n');
}

/** 宿主物化的运行时上下文快照事件（source.kind=runtime-context）。 */
function runtimeSnapshots(events) {
  const list = Array.isArray(events) ? events : [];
  return list.filter(
    (event) => event && event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context',
  );
}

/** 快照事件里属于本机制的命名贡献。 */
function ksdsSnapshotSection(snapshotEvent) {
  const source = snapshotEvent && snapshotEvent.data && snapshotEvent.data.source;
  if (!source || source.form !== 'snapshot' || !Array.isArray(source.sections)) return undefined;
  return source.sections.find((section) => section && section.name === CONTEXT);
}

function latestKsdsSection(snapshots) {
  for (let i = snapshots.length - 1; i >= 0; i -= 1) {
    const section = ksdsSnapshotSection(snapshots[i]);
    if (section) return section;
  }
  return undefined;
}

/** 动态上下文的已解析文本；必须已 await assemble。 */
function dynamicContextText(assembled) {
  const contexts = (assembled && assembled.contexts) || [];
  const found = contexts.filter((context) => context && context.name === CONTEXT);
  return found.length === 1 && typeof found[0].text === 'string' ? found[0].text : '';
}

/** 不依赖 assert.throws 具体重载的异常断言。 */
function threwWith(fn, expectedName) {
  try {
    fn();
  } catch (error) {
    return { ok: Boolean(error) && (error.name === expectedName || error.constructor?.name === expectedName), error };
  }
  return { ok: false, error: undefined };
}

function requireService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get is required');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(
    service && typeof service === 'object',
    'installed plugin must publish ' + SERVICE + '; missing means the plugin did not load/apply in this Profile',
  );
  const methods = [
    'getState',
    'append',
    'appendLog',
    'query',
    'activeHypotheses',
    'supersede',
    'render',
    'report',
    'serialize',
    'load',
    'reset',
  ];
  for (const method of methods) {
    assert.equal(typeof service[method], 'function', SERVICE + '.' + method + ' must be a function');
  }
  return service;
}

/**
 * 真实已安装 Profile 的行为检查。不使用 apply() 手工注册，也不导入插件源码。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', 'this Entry must be checked in the contextMemory role');
  assert.ok(entryId, 'entryId is required');
  const service = requireService(ctx, assert);
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble is required');

  const tag = 'KSDSCK';
  const finding = tag + '-FINDING-VATPASE-UP';
  const artifact = tag + '-ARTIFACT-PLOT';
  const logLine = tag + '-LOG-BASH-EXIT-1';
  const hypOld = tag + '-HYP-OLD';
  const hypNew = tag + '-HYP-NEW';

  // 1) 注册面：唯一前缀 + 静态 section + 动态 context；assemble 必须 await。
  service.reset();
  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(baseline.sections), 'assemble must resolve sections');
  assert.ok(Array.isArray(baseline.contexts), 'assemble must resolve contexts');
  for (const section of baseline.sections) assert.equal(typeof section.text, 'string', 'section text must be resolved');
  for (const context of baseline.contexts) assert.equal(typeof context.text, 'string', 'context text must be resolved');

  const ownSections = baseline.sections.filter((section) => typeof section.name === 'string' && section.name.startsWith(PREFIX));
  const ownContexts = baseline.contexts.filter((context) => typeof context.name === 'string' && context.name.startsWith(PREFIX));
  assert.equal(ownSections.length, 1, 'exactly one uniquely prefixed prompt section must be registered');
  assert.equal(ownSections[0].name, SECTION, 'the registered section name must stay uniquely prefixed');
  assert.equal(ownContexts.length, 1, 'exactly one uniquely prefixed dynamic context must be registered');
  assert.equal(ownContexts[0].name, CONTEXT, 'the registered dynamic context name must stay uniquely prefixed');
  assert.match(ownSections[0].text, /KSDS/, 'the static section must state the knowledge-state requirement');
  assert.match(ownContexts[0].text, /KSDS/, 'the dynamic context must render the KSDS');
  assert.match(ownContexts[0].text, /empty/i, 'a reset KSDS must render its empty state');
  assert.ok(!baseline.contexts.some((context) => typeof context.text === 'string' && context.text.includes(tag)), 'baseline must not contain this run marker');

  // 2) 追加 + 去重 + provenance + 动态可见性（无需重新注册，下一次 assemble 即可见）。
  assert.equal(service.append({ kind: 'finding', text: finding, iteration: 2, provenance: 'tool:python' }), true, 'a new finding must be appended');
  assert.equal(service.append({ kind: 'finding', text: finding, iteration: 2 }), false, 'identical content must be deduped by content hash');
  assert.equal(service.append({ kind: 'hypothesis', text: tag + '-HYP-OLD-TEXT', id: hypOld, iteration: 2 }), true);
  assert.equal(service.append({ kind: 'hypothesis', text: tag + '-HYP-NEW-TEXT', id: hypNew, iteration: 3 }), true);
  service.supersede(hypOld, hypNew);
  assert.equal(service.append({ kind: 'artifact', text: artifact, iteration: 2, provenance: 'file:plot.png' }), true);
  service.appendLog(logLine, 2);

  const after = await ctx.systemPrompt.assemble({});
  const live = dynamicContextText(after);
  assert.ok(live.length > 0, 'the dynamic KSDS context must be present after append');
  assert.ok(live.includes(finding), 'the appended finding must be visible on the very next assemble');
  assert.equal(countOf(live, finding), 1, 'the same finding must be rendered once, not duplicated');
  assert.ok(live.includes(artifact), 'artifacts must be part of the knowledge state');
  assert.ok(live.includes('src=tool:python'), 'entry provenance must be rendered');
  assert.ok(live.includes('superseded by ' + hypNew), 'superseded hypotheses must be marked in the rendered state');
  assert.ok(live.includes(logLine), 'the raw execution log fallback must be rendered');

  // 3) 确定性查询：按 kind 与 iteration 过滤，折叠后只保留活跃假设。
  assert.equal(service.query({ kind: 'finding' }).length, 1, 'query by kind must find the finding');
  assert.equal(service.query({ kind: 'hypothesis' }).length, 2, 'query by kind must find both hypotheses');
  assert.equal(service.query({ iteration: 2 }).length, 3, 'iteration 2 must contain finding + old hypothesis + artifact');
  assert.equal(service.query({ kind: 'finding', iteration: 3 }).length, 0, 'combined filters must be exact');
  assert.equal(service.activeHypotheses().length, 1, 'superseded hypotheses must be compacted out of the active set');
  assert.equal(service.activeHypotheses()[0].id, hypNew, 'only the newer hypothesis must stay active');

  // 4) 从 KSDS 派生的最终报告骨架：活跃假设进入报告，被取代的不进入。
  const report = service.report();
  assert.match(report, /# Analysis report/);
  assert.match(report, /## Findings/);
  assert.match(report, /## Active hypotheses/);
  assert.ok(report.includes(finding), 'the report must be derived from the KSDS findings');
  assert.ok(report.includes(tag + '-HYP-NEW-TEXT'), 'the active hypothesis must appear in the report');
  assert.ok(!report.includes(tag + '-HYP-OLD-TEXT'), 'a superseded hypothesis must not appear in the final report');

  // 5) 反例：非法 kind/text/iteration 必须拒绝且不污染状态；未知 supersede 目标必须拒绝。
  const entriesBeforeInvalid = service.getState().entries.length;
  const badKind = threwWith(() => service.append({ kind: 'bogus', text: tag + '-BAD' }), 'RangeError');
  assert.ok(badKind.ok, 'an unknown kind must be rejected with RangeError');
  const emptyText = threwWith(() => service.append({ kind: 'finding', text: '   ' }), 'TypeError');
  assert.ok(emptyText.ok, 'empty text must be rejected with TypeError');
  const badIteration = threwWith(() => service.append({ kind: 'finding', text: tag + '-BAD-IT', iteration: -1 }), 'TypeError');
  assert.ok(badIteration.ok, 'a negative iteration must be rejected with TypeError');
  const badQuery = threwWith(() => service.query({ kind: 'bogus' }), 'RangeError');
  assert.ok(badQuery.ok, 'querying an unknown kind must be rejected');
  const badLog = threwWith(() => service.appendLog('', 1), 'TypeError');
  assert.ok(badLog.ok, 'an empty log line must be rejected');
  const unknownSupersede = threwWith(() => service.supersede('missing-id', hypNew), 'RangeError');
  assert.ok(unknownSupersede.ok, 'superseding an unknown id must be rejected');
  const selfSupersede = threwWith(() => service.supersede(hypNew, hypNew), 'RangeError');
  assert.ok(selfSupersede.ok, 'a hypothesis must not supersede itself');
  assert.equal(service.getState().entries.length, entriesBeforeInvalid, 'rejected entries must not be stored');
  const afterInvalid = await ctx.systemPrompt.assemble({});
  assert.ok(!dynamicContextText(afterInvalid).includes(tag + '-BAD'), 'rejected entries must not reach the model context');

  // 6) 回退通道边界：日志尾部有界（20 条），最旧条目被丢弃。
  for (let i = 0; i < 25; i += 1) service.appendLog(tag + '-CAP-' + String(i).padStart(2, '0'), 3);
  const capped = dynamicContextText(await ctx.systemPrompt.assemble({}));
  assert.ok(capped.includes(tag + '-CAP-24'), 'the newest raw log line must be retained');
  assert.ok(!capped.includes(tag + '-CAP-04'), 'logs beyond the bounded tail must be dropped');
  assert.ok(!capped.includes(tag + '-CAP-00'), 'the oldest raw log line must be dropped');
  assert.equal(countOf(capped, tag + '-CAP-'), 20, 'exactly the bounded 20-line log tail must be rendered');
  assert.ok(!capped.includes(logLine), 'the earlier log line must fall out of the bounded tail');
  assert.ok(capped.includes(finding), 'dropping old log lines must not drop KSDS entries');

  // 7) JSON 序列化往返：reset 后重新载入，上下文恢复；非法 JSON 不破坏当前状态。
  const snapshotJson = service.serialize();
  const entriesBeforeRoundTrip = service.getState().entries.length;
  service.reset();
  assert.equal(service.getState().entries.length, 0, 'reset must empty the knowledge state');
  assert.ok(!dynamicContextText(await ctx.systemPrompt.assemble({})).includes(finding), 'reset must be reflected in the next assemble');
  const badJson = threwWith(() => service.load('{not valid json'), 'SyntaxError');
  assert.ok(badJson.ok, 'malformed JSON must be rejected with SyntaxError');
  assert.equal(service.getState().entries.length, 0, 'a failed load must not corrupt state');
  service.load(snapshotJson);
  assert.equal(service.getState().entries.length, entriesBeforeRoundTrip, 'JSON round-trip must restore every entry');
  const restored = dynamicContextText(await ctx.systemPrompt.assemble({}));
  assert.ok(restored.includes(finding), 'the restored KSDS must be visible in the dynamic context');
  assert.ok(restored.includes('superseded by ' + hypNew), 'supersession must survive the JSON round-trip');
  service.reset();
}

/**
 * 全新真实 Profile 的完整 Agent 回合：验证状态变化实际进入模型请求，并由宿主
 * 物化为 runtime-context 快照事件；两轮请求体现 append-only 累积。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory', 'this Entry must be checked in the contextMemory role');
  assert.ok(entryId, 'entryId is required');
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper');
  const service = requireService(ctx, assert);
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'integration Profile must expose systemPrompt');

  // 集成 Profile 的注册前置条件（真实宿主服务调用）。
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(
    assembled.sections.some((section) => section && section.name === SECTION),
    'the KSDS prompt section must be registered in the integration Profile',
  );
  assert.ok(
    assembled.contexts.some((context) => context && context.name === CONTEXT),
    'the dynamic KSDS context must be registered in the integration Profile',
  );

  service.reset();
  assert.equal(service.query({}).length, 0, 'integration Profile must start from an empty KSDS');

  const finding1 = 'KSDSIT-FINDING-ALPHA-9C41';
  const finding2 = 'KSDSIT-FINDING-BETA-2E77';
  const log1 = 'KSDSIT-LOG-EXIT1-4B0D';
  const log2 = 'KSDSIT-LOG-PLOT-7A15';
  const hypOld = 'KSDSIT-HYP-OLD';
  const hypNew = 'KSDSIT-HYP-NEW';
  const prompt1Marker = 'KSDSPROMPT-ROUND-ONE';
  const prompt2Marker = 'KSDSPROMPT-ROUND-TWO';
  const response1 = '第一轮发现已记录到知识状态。';
  const response2 = '第二轮已基于累积知识状态继续分析。';

  const round1 = await runTask({
    prompt: prompt1Marker + '：把本轮分析发现写入知识状态，并说明下一步。',
    responses: [response1],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before must receive the real Agent handle');
      assert.equal(
        service.append({ kind: 'finding', text: finding1, iteration: 1, provenance: 'tool:bash' }),
        true,
        'the first finding must be appended through the real service',
      );
      assert.equal(service.append({ kind: 'hypothesis', text: '假设一：vATPase 上调', id: hypOld, iteration: 1 }), true);
      assert.equal(service.append({ kind: 'hypothesis', text: '假设二：溶酶体酸化受损', id: hypNew, iteration: 1 }), true);
      service.supersede(hypOld, hypNew);
      service.appendLog(log1, 1);
      assert.equal(service.getState().entries.length, 3, 'round 1 must store two hypotheses and one finding');
      assert.equal(service.activeHypotheses().length, 1, 'round 1 must compact the superseded hypothesis');
    },
    after(agent, { requests, events }) {
      assert.ok(agent && typeof agent === 'object', 'after must receive the real Agent handle');
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'round 1 must make at least one real model request');
      const text = requestText(requests[requests.length - 1]);
      assert.ok(text.includes(finding1), 'round 1 model request must carry the appended KSDS finding');
      assert.ok(text.includes('superseded by ' + hypNew), 'round 1 model request must show hypothesis compaction');
      assert.ok(text.includes(log1), 'round 1 model request must carry the raw-log fallback');
      assert.ok(!text.includes(finding2), 'round 1 must not contain the later round finding');

      const snapshots = runtimeSnapshots(events);
      assert.ok(snapshots.length >= 1, 'the host must materialize the KSDS as a runtime-context user/message');
      const snapshotSection = ksdsSnapshotSection(snapshots[snapshots.length - 1]);
      assert.ok(snapshotSection, 'the runtime-context snapshot must name ' + CONTEXT);
      assert.ok(snapshotSection.text.includes(finding1), 'the snapshot section must contain the live KSDS text');
      assert.ok(snapshotSection.text.includes(log1), 'the snapshot section must contain the log fallback text');

      const userEvents = (events || []).filter(
        (event) =>
          event &&
          event.type === 'user/message' &&
          event.data &&
          event.data.source &&
          event.data.source.kind !== 'runtime-context' &&
          blocksText(event.data.content).includes(prompt1Marker),
      );
      assert.equal(userEvents.length, 1, 'exactly one real user prompt event must be recorded for round 1');

      const assistant = (events || []).findLast((event) => event && event.type === 'assistant/message');
      assert.ok(assistant, 'round 1 must record the assistant message');
      assert.equal(blocksText(assistant.data.message.content), response1, 'round 1 must finish with the deterministic response');
    },
  });
  assert.ok(round1 && Array.isArray(round1.requests) && Array.isArray(round1.events), 'runTask must return requests and events');

  // 服务状态在真实回合后仍然一致（真实 ctx 服务调用）。
  assert.equal(service.getState().entries.length, 3, 'the real Agent turn must not disturb the append-only KSDS');
  assert.equal(service.query({ kind: 'finding' }).length, 1, 'the finding must remain queryable after the turn');

  const round2 = await runTask({
    prompt: prompt2Marker + '：加入新的分析发现，并沿用前一轮知识状态。',
    responses: [response2],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before must receive the real Agent handle');
      assert.equal(service.append({ kind: 'finding', text: finding2, iteration: 2, provenance: 'tool:python' }), true);
      service.appendLog(log2, 2);
      assert.equal(service.getState().entries.length, 4, 'round 2 must append to, not replace, the knowledge state');
      assert.equal(service.query({ kind: 'finding' }).length, 2, 'both findings must be retained across rounds');
    },
    after(agent, { requests, events }) {
      assert.ok(agent && typeof agent === 'object', 'after must receive the real Agent handle');
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'round 2 must make at least one real model request');
      const text = requestText(requests[requests.length - 1]);
      assert.ok(text.includes(finding2), 'round 2 model request must carry the new finding');
      assert.ok(text.includes(finding1), 'round 2 model request must still carry the first finding (append-only)');
      assert.ok(text.includes(log2), 'round 2 model request must carry the new log line');

      const snapshots = runtimeSnapshots(events);
      const snapshotSection = latestKsdsSection(snapshots);
      assert.ok(snapshotSection, 'round 2 must materialize an updated runtime-context snapshot');
      assert.ok(snapshotSection.text.includes(finding2), 'the round 2 snapshot must contain the new finding');
      assert.ok(snapshotSection.text.includes(finding1), 'the round 2 snapshot must retain the first finding');

      const assistant = (events || []).findLast((event) => event && event.type === 'assistant/message');
      assert.ok(assistant, 'round 2 must record the assistant message');
      assert.equal(blocksText(assistant.data.message.content), response2, 'round 2 must finish with the deterministic response');
    },
  });
  assert.ok(round2 && Array.isArray(round2.requests) && Array.isArray(round2.events), 'runTask must return requests and events');

  // 最终报告骨架由完整 KSDS 派生（真实服务调用），并保留跨轮累积与假设折叠。
  const report = service.report();
  assert.ok(report.includes(finding1), 'the final report must include the first round finding');
  assert.ok(report.includes(finding2), 'the final report must include the second round finding');
  assert.ok(report.includes('假设二：溶酶体酸化受损'), 'the final report must include the active hypothesis');
  assert.ok(!report.includes('假设一：vATPase 上调'), 'the final report must exclude the superseded hypothesis');

  // 序列化往返证明知识状态可持久化（JSON-serializable）。
  const persisted = service.serialize();
  service.reset();
  service.load(persisted);
  assert.equal(service.getState().entries.length, 4, 'the serialized KSDS must restore all four entries');
  assert.ok(service.render().includes(finding2), 'the restored KSDS must render the latest finding');
  service.reset();
}