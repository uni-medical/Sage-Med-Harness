// LOCKED: false
/**
 * CLINES 四阶段编排 Entry —— 独立宿主行为验收。
 *
 * 论文依据（CLINES, medRxiv 2025.12.01.25341355, §2.1/Fig.1/Fig.2）：
 *   阶段1 按句子/段落边界把长病历切到约 768 token，超长句硬切，每块携带 admission/discharge 锚点；
 *   阶段2 按叙述顺序抽取实体，保留字符偏移与上下文窗口；
 *   阶段3 逐实体增强：术语归一化候选排序、显式/相对日期（相对日期用锚点推断并标记 inferred）、属性抽取；
 *   阶段4 跨块去重/链接，按目标模式导出（i2b2/json/csv）。
 * 该 Entry 声明为 orchestration 机制并替换 @deepseek-ai/dsh-agent-loop，因此验收同时覆盖：
 *   (A) 真实 AgentFactory：经公共 ctx.agents.create/resume 创建/恢复真实 Agent，注册表发布、dispose 回收；
 *   (B) 流水线以原生模型可见工具执行，且由不同输入状态（长/短病历、不同锚点）产生可观测的不同输出；
 *   (C) 替换后的编排层在真实模型回合里执行该工具、把工具结果回灌给下一次请求，并把编排结果写回会话；
 *   (D) 会话日志可由原生 ctx.sessionQuery.readSession 重放，自定义记录必须是 SDK 的可忽略 plugin 记录。
 *
 * 集成契约（由本检查固定，供修复者实现；均为原生 DSH 能力，不沿用旧源码自创接口）：
 *   - 工具名 clines_pipeline，parameters 是 JSON Schema object，必填 note(string)；
 *   - 入参除 note 外还可选 lexicon / anchors / maxTokens / format(json|csv|i2b2)；
 *   - 返回值是 JSON：{ chunkCount, chunks:[{index,start,end,tokens,anchors}],
 *                      entities:[{canonical,term,offset,chunkIndices,mentionCount,
 *                                 attributes:{assertion,value,unit,route,frequency},
 *                                 dates:{start,end,inferred}}],
 *                      links:[...], export:string }；
 *   - entities[].offset 是相对整篇 note 的绝对字符偏移，entities 按 offset 升序；
 *   - 每次流水线运行向会话写一条 plugin:clines-pipeline-orchestrator/audit 记录（SDK 标注 ignorable）。
 */

const PIPELINE_TOOL = 'clines_pipeline';
const AUDIT_TYPE = 'plugin:clines-pipeline-orchestrator/audit';

const FILLER =
  'The patient reports intermittent discomfort with exertion, relieved by rest, and the team continues to monitor vital signs closely. ';

const LEXICON = [
  { term: 'chest pain', canonical: 'Chest pain', type: 'finding' },
  { term: 'pneumonia', canonical: 'Pneumonia', type: 'finding' },
  { term: 'docetaxel', canonical: 'Docetaxel', type: 'medication' },
  { term: 'glucose', canonical: 'Glucose', type: 'lab' },
  { term: 'core needle biopsy', canonical: 'Core needle biopsy', type: 'procedure' },
];

// 长病历：chars/4 的 token 下界 > 768，必然需要 >= 2 块；chest pain 出现在首尾两块。
const LONG_NOTE = [
  'Admission 2018-01-09.',
  'Discharge 2018-01-13.',
  'Patient denies chest pain.',
  FILLER.repeat(2),
  'Glucose 617 mg/dl on 2018-01-10.',
  FILLER.repeat(20),
  'Possible pneumonia.',
  FILLER.repeat(20),
  'Started docetaxel 6 mg/kg IV q3w.',
  'Core needle biopsy performed 3 days post admission.',
  'Chest pain resolved on Jan 11.',
].join(' ');

// 短病历：单块；锚点改成 2019-03-01，相对日期必须随锚点改变。
const SHORT_NOTE =
  'Glucose 617 mg/dl on 2019-03-02. Patient denies chest pain. Core needle biopsy performed 3 days post admission.';

function longArgs() {
  return {
    note: LONG_NOTE,
    lexicon: LEXICON,
    anchors: { admission: '2018-01-09', discharge: '2018-01-13' },
    maxTokens: 768,
    format: 'i2b2',
  };
}

function shortArgs() {
  return {
    note: SHORT_NOTE,
    lexicon: LEXICON,
    anchors: { admission: '2019-03-01' },
    maxTokens: 768,
    format: 'csv',
  };
}

/* ------------------------------ helpers ------------------------------ */

function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block.text === 'string') return block.text;
      return '';
    })
    .join('\n');
}

function toolResultMessage(entry) {
  if (!entry || typeof entry !== 'object') return {};
  return entry.message && typeof entry.message === 'object' ? entry.message : entry;
}

function toolResultText(entry) {
  const message = toolResultMessage(entry);
  const text = blocksText(message.content);
  if (text) return text;
  if (typeof entry.text === 'string') return entry.text;
  if (typeof message.text === 'string') return message.text;
  try {
    return JSON.stringify(entry);
  } catch {
    return '';
  }
}

function toolResultIsError(entry) {
  if (!entry || typeof entry !== 'object') return true;
  const message = toolResultMessage(entry);
  return Boolean(message.isError ?? entry.isError ?? entry.error);
}

function parseJson(text) {
  if (typeof text !== 'string') return undefined;
  try {
    return JSON.parse(text);
  } catch {}
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {}
  }
  return undefined;
}

function firstResult(batch) {
  const results = batch && Array.isArray(batch.results) ? batch.results : [];
  const entry = results[0];
  return entry && entry.result !== undefined ? entry.result : entry;
}

function runTool(ctx, args, callId) {
  return ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: PIPELINE_TOOL,
        arguments: JSON.stringify(args),
      },
    ],
    signal: new AbortController().signal,
  });
}

function entityMap(entities) {
  const map = new Map();
  for (const entity of Array.isArray(entities) ? entities : []) {
    const key = String(entity.canonical ?? entity.term ?? '').toLowerCase();
    if (key) map.set(key, entity);
  }
  return map;
}

function datesOf(entity) {
  if (entity && entity.dates && typeof entity.dates === 'object') return entity.dates;
  return {
    start: entity?.start ?? null,
    end: entity?.end ?? null,
    inferred: entity?.inferred,
  };
}

function attributesOf(entity) {
  if (entity && entity.attributes && typeof entity.attributes === 'object') return entity.attributes;
  return entity || {};
}

function assertToolSchema(assert, definition) {
  const parameters = definition.parameters;
  assert.ok(parameters && typeof parameters === 'object', 'tool parameters must be a JSON Schema object');
  assert.equal(parameters.type, 'object');
  assert.ok(parameters.properties && typeof parameters.properties === 'object', 'parameters.properties');
  assert.ok(parameters.properties.note, 'note argument must be declared');
  assert.equal(parameters.properties.note.type, 'string');
  assert.ok(Array.isArray(parameters.required), 'required must be a top-level array (not per-field required:true)');
  assert.ok(parameters.required.includes('note'), 'note must be required');
}

function assertChunkCoverage(assert, note, chunks) {
  assert.ok(Array.isArray(chunks) && chunks.length >= 1, 'chunks must be a non-empty array');
  assert.equal(chunks[0].start, 0, 'first chunk starts at offset 0');
  assert.equal(chunks[chunks.length - 1].end, note.length, 'last chunk ends at note length');
  for (let i = 0; i < chunks.length; i += 1) {
    assert.equal(chunks[i].index, i, 'chunk indices are sequential');
    assert.ok(chunks[i].start < chunks[i].end, 'chunk has content');
    assert.equal(note.slice(chunks[i].start, chunks[i].end), chunks[i].text, 'chunk text matches its offsets');
    if (i > 0) assert.equal(chunks[i].start, chunks[i - 1].end, 'chunks cover the note without gaps or overlap');
    assert.ok(Number.isInteger(chunks[i].tokens) && chunks[i].tokens <= 768, 'chunk respects the 768-token budget');
    assert.equal(chunks[i].anchors?.admission, '2018-01-09', 'admission anchor propagated to every chunk');
    assert.equal(chunks[i].anchors?.discharge, '2018-01-13', 'discharge anchor propagated to every chunk');
  }
}

function assertEntityOffsets(assert, note, entities) {
  assert.ok(Array.isArray(entities) && entities.length >= 4, 'extraction must find the planted entities');
  let previous = -1;
  for (const entity of entities) {
    const offset = Number(entity.offset);
    assert.ok(Number.isInteger(offset) && offset >= 0, 'entity offset must be an absolute character offset');
    assert.ok(offset >= previous, 'entities preserve narrative order (non-decreasing absolute offsets)');
    previous = offset;
    const surface = String(entity.term ?? entity.canonical ?? '');
    assert.ok(surface.length > 0, 'entity surface is present');
    assert.equal(
      note.slice(offset, offset + surface.length).toLowerCase(),
      surface.toLowerCase(),
      `entity offset ${offset} must address its surface text`,
    );
  }
}

function assertTurnLifecycle(assert, events) {
  let open = 0;
  let turns = 0;
  for (const event of events) {
    if (event.type === 'turn/start') {
      open += 1;
      turns += 1;
    } else if (event.type === 'turn/end') {
      assert.ok(open > 0, 'turn/end must close an open turn');
      open -= 1;
    }
  }
  assert.equal(open, 0, 'every turn/start is closed by turn/end');
  return turns;
}

function assertReplayableLog(assert, events) {
  assert.ok(Array.isArray(events), 'session log must be an array');
  let expected = 0;
  for (const event of events) {
    assert.equal(event.seq, expected, 'session event seq must be contiguous');
    expected += 1;
    assert.equal(typeof event.type, 'string', 'event type');
    assert.ok(event.data && typeof event.data === 'object', 'event data object');
    if (event.type.startsWith('plugin:')) {
      assert.equal(event.ignorable, true, `custom record ${event.type} must be ignorable for replay`);
    }
    if (['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'].includes(event.type)) {
      assert.ok(event.surfaceOp, `${event.type} must carry surface placement`);
    }
  }
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((message) => blocksText(message?.content)).join('\n');
}

/* ------------------------------ layer 1 ------------------------------ */

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration');
  assert.ok(ctx && ctx.agents && typeof ctx.agents.create === 'function', 'public ctx.agents.create is required');
  assert.ok(typeof ctx.agents.resume === 'function', 'public ctx.agents.resume is required');
  assert.ok(ctx.tools && typeof ctx.tools.execute === 'function', 'real tool executor is required');
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', 'real session query is required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'real session store is required');

  const sessionId = `review-clines-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const cwd = process.cwd();
  const handle = await ctx.agents.create({ sessionId, meta: { cwd } });
  assert.ok(handle && handle.agent && typeof handle.dispose === 'function', 'create must return {agent,dispose}');
  const agent = handle.agent;

  // (A) 真实 Agent 契约：真实 session、注册表发布、SDK 接口面
  assert.equal(agent.session.header.id, sessionId, 'agent drives the requested real session');
  assert.equal(agent.session.header.cwd, cwd, 'session cwd is the real working directory');
  assert.equal(ctx.agents.get(sessionId), agent, 'replacement factory must publish the agent in the registry');
  for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
    assert.equal(typeof agent[method], 'function', `agent.${method} must exist`);
  }
  assert.ok(agent.ctx && agent.options !== undefined && agent.model && agent.inbox, 'agent carries ctx/options/model/inbox');
  assert.equal(typeof agent.status, 'string');
  assert.equal(typeof agent.session.append, 'function', 'agent.session is the real appendable session');

  const maintenance = await agent.runMaintenance(async () => 'maintenance-ok');
  assert.equal(maintenance, 'maintenance-ok', 'runMaintenance must run the caller task and return its value');
  agent.cancel({ kind: 'user' });
  await agent.whenIdle();
  assert.equal(agent.status, 'idle', 'cancelled agent must settle to idle');

  // (B) 阶段1-4：模型可见工具 + 真实执行 + 状态变化
  const definitions = ctx.tools.definitions(agent);
  assert.ok(Array.isArray(definitions) && definitions.length > 0, 'real tool definitions');
  const definition = definitions.find((item) => item.name === PIPELINE_TOOL);
  assert.ok(definition, `plugin must register the model-visible tool ${PIPELINE_TOOL}`);
  assert.match(String(definition.description ?? ''), /CLINES/i);
  assertToolSchema(assert, definition);

  const longEntry = firstResult(await runTool(ctx, longArgs(), 'review-call-long'));
  assert.equal(toolResultIsError(longEntry), false, `long-note pipeline call failed: ${toolResultText(longEntry)}`);
  const longJson = parseJson(toolResultText(longEntry));
  assert.ok(longJson && typeof longJson === 'object', 'pipeline must return a JSON object');

  assert.ok(Number.isInteger(longJson.chunkCount) && longJson.chunkCount >= 2, 'long note must split into >= 2 chunks');
  assertChunkCoverage(assert, LONG_NOTE, longJson.chunks);
  assertEntityOffsets(assert, LONG_NOTE, longJson.entities);

  const longEntities = entityMap(longJson.entities);
  const pain = longEntities.get('chest pain');
  assert.ok(pain, 'chest pain must be extracted from both halves');
  assert.equal(pain.mentionCount ?? pain.mentions?.length, 2, 'stage 4 must merge the repeated mention');
  assert.ok(Array.isArray(pain.chunkIndices) && pain.chunkIndices.length === 2, 'merged entity cites both chunks');
  assert.equal(pain.chunkIndices[0], 0);
  assert.equal(pain.chunkIndices[1], longJson.chunkCount - 1);

  const pneumonia = longEntities.get('pneumonia');
  assert.ok(pneumonia, 'pneumonia must be extracted');
  assert.equal(attributesOf(pneumonia).assertion, 'possible', 'assertion status must come from local context');

  const docetaxel = longEntities.get('docetaxel');
  assert.ok(docetaxel, 'docetaxel must be extracted');
  const docetaxelAttributes = attributesOf(docetaxel);
  assert.equal(docetaxelAttributes.value, 6, 'numerical value');
  assert.equal(String(docetaxelAttributes.unit).toLowerCase(), 'mg/kg', 'unit');
  assert.equal(String(docetaxelAttributes.route).toLowerCase(), 'iv', 'route');
  assert.equal(String(docetaxelAttributes.frequency).toLowerCase(), 'q3w', 'frequency');

  const glucose = longEntities.get('glucose');
  assert.ok(glucose, 'glucose must be extracted');
  const glucoseDates = datesOf(glucose);
  assert.equal(glucoseDates.start, '2018-01-10', 'explicit ISO date is normalized');
  assert.equal(glucoseDates.inferred, false, 'explicit date is not inferred');
  assert.equal(attributesOf(glucose).value, 617, 'lab value');

  const biopsy = longEntities.get('core needle biopsy');
  assert.ok(biopsy, 'core needle biopsy must be extracted');
  const biopsyDates = datesOf(biopsy);
  assert.equal(biopsyDates.start, '2018-01-12', 'relative date resolved from the admission anchor (+3 days)');
  assert.equal(biopsyDates.inferred, true, 'relative date must be flagged inferred');

  const exportRows = parseJson(String(longJson.export));
  assert.ok(Array.isArray(exportRows), 'i2b2 export must serialize rows');
  const glucoseRow = exportRows.find((row) => String(row.concept_cd ?? row.concept ?? '').toLowerCase() === 'glucose');
  assert.ok(glucoseRow, 'export contains the glucose concept');
  assert.equal(glucoseRow.start_date, '2018-01-10');
  assert.equal(glucoseRow.inferred, false);
  const painRow = exportRows.find((row) => String(row.concept_cd ?? row.concept ?? '').toLowerCase() === 'chest pain');
  assert.ok(painRow, 'export contains the merged chest pain concept');
  assert.equal(painRow.mention_count, 2, 'export preserves cross-chunk mention count');

  // 反例：不支持的模式与缺失输入必须是真实工具错误，而不是静默成功
  const badFormat = firstResult(await runTool(ctx, { ...shortArgs(), format: 'xml' }, 'review-call-bad-format'));
  assert.equal(toolResultIsError(badFormat), true, 'unsupported export format must surface a tool error');
  const badNote = firstResult(await runTool(ctx, { lexicon: LEXICON, format: 'json' }, 'review-call-bad-note'));
  assert.equal(toolResultIsError(badNote), true, 'missing note must surface a tool error');

  // 状态变化：短病历单块；锚点改变后相对日期随锚点移动（不是常量）
  const shortEntry = firstResult(await runTool(ctx, shortArgs(), 'review-call-short'));
  assert.equal(toolResultIsError(shortEntry), false, `short-note pipeline call failed: ${toolResultText(shortEntry)}`);
  const shortJson = parseJson(toolResultText(shortEntry));
  assert.ok(shortJson && typeof shortJson === 'object', 'short-note pipeline JSON');
  assert.equal(shortJson.chunkCount, 1, 'short note must stay in one chunk');
  const shortEntities = entityMap(shortJson.entities);
  const shortBiopsy = shortEntities.get('core needle biopsy');
  assert.ok(shortBiopsy, 'short-note biopsy extraction');
  assert.equal(datesOf(shortBiopsy).start, '2019-03-04', 'relative date follows the new admission anchor');
  assert.equal(datesOf(shortBiopsy).inferred, true);
  const shortGlucose = shortEntities.get('glucose');
  assert.ok(shortGlucose, 'short-note glucose extraction');
  assert.equal(datesOf(shortGlucose).start, '2019-03-02');
  assert.ok(String(shortJson.export).includes('Glucose'), 'csv export contains the concept');

  // (D) 可重放日志 + 生命周期
  const snapshot = await ctx.sessionQuery.readSession(sessionId);
  assert.ok(snapshot && Array.isArray(snapshot.events), 'native readSession returns events');
  assert.equal(snapshot.session.id, sessionId);
  assertReplayableLog(assert, snapshot.events);

  await handle.dispose();
  assert.equal(ctx.agents.get(sessionId), undefined, 'dispose must unregister the agent');

  // (A) resume 走公共 API 的 persisted-session 字段
  const resumed = await ctx.agents.resume({ resumeSessionId: sessionId, meta: { cwd } });
  assert.ok(resumed && resumed.agent, 'resume must return a real agent handle');
  assert.equal(resumed.agent.session.header.id, sessionId, 'resume keeps the session identity');
  assert.ok(Array.isArray((await ctx.sessionQuery.readSession(sessionId)).events), 'resumed session replays');
  await resumed.dispose();
}

/* ------------------------------ layer 2 / 3 ------------------------------ */

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof runTask, 'function');
  assert.ok(ctx.loader && typeof ctx.loader.import === 'function', 'ctx.loader.import is required');
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk.appendPluginRecord, 'function', 'native appendPluginRecord must be available');

  let longToolJson;
  let longSessionId;

  const longRun = await runTask({
    prompt: `Process this discharge note through the CLINES pipeline, then report the structured result.\n${LONG_NOTE}`,
    responses: [{ tool: PIPELINE_TOOL, arguments: longArgs() }, 'Structured export completed.'],
    before: async (agent) => {
      const definition = ctx.tools.definitions(agent).find((item) => item.name === PIPELINE_TOOL);
      assert.ok(definition, 'the replacement loop must expose the CLINES pipeline tool to the model');
      assert.match(String(definition.description ?? ''), /CLINES/i);
      assertToolSchema(assert, definition);
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 2, 'the turn must make a follow-up request carrying the tool result');
      assert.ok(requestText(requests[0]).includes('Glucose 617'), 'stage input must reach the model request');
      assert.ok(Array.isArray(events) && events.length > 0, 'real session events');
      assert.ok(assertTurnLifecycle(assert, events) >= 1, 'the turn must have a legal turn/start..turn/end lifecycle');

      const results = events.filter((event) => event.type === 'tool/result');
      const match = results.find((event) => {
        const parsed = parseJson(toolResultText(event.data?.message));
        return parsed && Number.isInteger(parsed.chunkCount);
      });
      assert.ok(match, 'the real loop must execute the pipeline tool and record its result');
      assert.notEqual(match.data.message.isError, true, 'pipeline tool result must not be an error');
      longToolJson = parseJson(toolResultText(match.data.message));
      assert.ok(longToolJson.chunkCount >= 2, 'long note drives multi-chunk scheduling');
      const callId = match.data.message.toolCallId;
      assert.ok(typeof callId === 'string' && callId.length > 0, 'tool result carries its toolCallId');
      const call = events.find((event) => event.type === 'tool/call' && event.data?.callId === callId);
      assert.ok(call, 'tool/result must pair with the preceding tool/call');
      if (typeof call.data.name === 'string') assert.equal(call.data.name, PIPELINE_TOOL);
      assert.ok(
        requestText(requests[1]).includes('Chest pain') || requestText(requests[1]).includes('chunkCount'),
        'the tool result must be fed back into the next model request',
      );

      longSessionId = agent.session.id;
      const snapshot = await ctx.sessionQuery.readSession(longSessionId);
      assertReplayableLog(assert, snapshot.events);
      const audit = snapshot.events.find((event) => event.type === AUDIT_TYPE);
      assert.ok(audit, `pipeline run must append ${AUDIT_TYPE} through appendPluginRecord`);
      assert.equal(audit.ignorable, true, 'audit record is an ignorable plugin record');
      const auditData = parseJson(JSON.stringify(audit.data));
      assert.ok(auditData && auditData.chunkCount === longToolJson.chunkCount, 'audit chunk count mirrors the tool result');
      assert.ok(JSON.stringify(audit.data).toLowerCase().includes('chest pain'), 'audit records the aggregated entities');
    },
  });

  assert.ok(longRun && Array.isArray(longRun.requests), 'runTask returns real requests');
  assert.ok(longToolJson, 'long pipeline result captured');

  let shortToolJson;
  const shortRun = await runTask({
    prompt: `Structure this short note through the CLINES pipeline.\n${SHORT_NOTE}`,
    responses: [{ tool: PIPELINE_TOOL, arguments: shortArgs() }, 'Short export completed.'],
    after: async (agent, { requests, events }) => {
      const match = events
        .filter((event) => event.type === 'tool/result')
        .find((event) => {
          const parsed = parseJson(toolResultText(event.data?.message));
          return parsed && Number.isInteger(parsed.chunkCount);
        });
      assert.ok(match, 'short note pipeline tool result');
      assert.notEqual(match.data.message.isError, true);
      shortToolJson = parseJson(toolResultText(match.data.message));
      assert.equal(shortToolJson.chunkCount, 1, 'short note stays in one chunk (state-dependent scheduling)');
      const entities = entityMap(shortToolJson.entities);
      assert.equal(datesOf(entities.get('core needle biopsy')).start, '2019-03-04', 'anchor change moves the inferred date');
      assert.ok(Array.isArray(requests) && requests.length >= 2, 'short turn also feeds the tool result back');

      const snapshot = await ctx.sessionQuery.readSession(agent.session.id);
      assertReplayableLog(assert, snapshot.events);
      const audit = snapshot.events.find((event) => event.type === AUDIT_TYPE);
      assert.ok(audit && audit.ignorable === true, 'short run appends an ignorable audit record');
      assert.equal(parseJson(JSON.stringify(audit.data)).chunkCount, 1);
    },
  });

  assert.ok(shortRun && Array.isArray(shortRun.events), 'runTask returns real events');
  assert.ok(shortToolJson, 'short pipeline result captured');
  assert.equal(longToolJson.chunkCount >= 2 && shortToolJson.chunkCount === 1, true, 'different note states yield different orchestration');
}

/** Fixture facts shared with the offline consistency precheck; not a host contract. */
export const fixtures = { LONG_NOTE, SHORT_NOTE, LEXICON, longArgs, shortArgs };