// LOCKED: false
// 独立验收：只调用当前 Profile 中已安装的真实服务与真实 DSH 宿主，不导入插件源码。
const SERVICE_NAME = 'icdagent_structured_context_service';
const PREFIX = 'icdagent-structured-context';
const STATE_NAME = `${PREFIX}:state`;
const FORMAT_NAME = `${PREFIX}:format`;

function getService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `当前 Profile 必须已注册 ${SERVICE_NAME}`);
  assert.equal(typeof service.buildRationaleDocument, 'function');
  assert.equal(typeof service.parseRationaleDocument, 'function');
  assert.equal(typeof service.buildVerificationContext, 'function');
  assert.equal(typeof service.renderVerificationContext, 'function');
  assert.equal(typeof service.extractCodes, 'function');
  assert.equal(typeof service.snapshot, 'function');
  return service;
}

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  return blockText(message.content);
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map(messageText).filter(Boolean).join('\n');
}

function eventText(event) {
  if (!event || typeof event !== 'object') return '';
  if (event.type === 'assistant/message') return messageText(event.data && event.data.message);
  return messageText(event.data);
}

function contextText(assembled, name) {
  const found = (assembled.contexts || []).find((item) => item.name === name);
  return found && typeof found.text === 'string' ? found.text : null;
}

const NOTE_A = 'the note documents DMII diet controlled';
const NOTE_B = 'the note documents CAD s/p CABG';
const DOC_EXPECTED =
  `|E11.9| is supported because ${NOTE_A}\n\n` +
  `|I25.10| is supported because ${NOTE_B}\n\n` +
  'Therefore, the correct ICD codes are |E11.9|, |I25.10|.';

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory');
  const service = getService(ctx, assert);

  const before = await ctx.systemPrompt.assemble({});
  const format = (before.sections || []).find((item) => item.name === FORMAT_NAME);
  assert.ok(format, '真实 systemPrompt 必须包含带唯一前缀的格式 section');
  assert.equal(typeof format.text, 'string');
  assert.ok(format.text.includes('Structured rationale documents use the separator'));
  assert.ok(format.text.includes('|CODE|'));
  assert.equal(
    contextText(before, STATE_NAME),
    'No structured rationale document has been assembled yet.',
    '初始动态上下文应反映尚未组装的状态'
  );

  const doc = service.buildRationaleDocument([
    { code: 'E11.9', rationale: NOTE_A },
    { code: 'I25.10', rationale: NOTE_B },
  ]);
  assert.equal(doc, DOC_EXPECTED, '生成端必须按分隔符拼接理由段并追加结论句');
  assert.equal(doc.split('\n\n').length, 3);

  const afterBuild = await ctx.systemPrompt.assemble({});
  assert.equal(
    contextText(afterBuild, STATE_NAME),
    'Structured rationale document revision 1: 2 rationale paragraph(s), 2 code(s) in conclusion.',
    'assemble 必须反映刚组装的文档状态'
  );

  const parsed = service.parseRationaleDocument(doc);
  assert.deepEqual(parsed.entries, [
    { code: 'E11.9', rationale: NOTE_A },
    { code: 'I25.10', rationale: NOTE_B },
  ]);
  assert.deepEqual(parsed.codes, ['E11.9', 'I25.10'], '结论句代码列表必须被解析');
  assert.match(parsed.conclusion, /Therefore, the correct ICD codes are/);

  const malformed = service.parseRationaleDocument(
    'free text without code\n\n|A1| is supported because evidence\n\nTherefore, the correct ICD codes are |A1|.'
  );
  assert.equal(malformed.entries.length, 2);
  assert.equal(malformed.entries[0].code, null, '不合规中段应保留为未解析理由');
  assert.equal(malformed.entries[0].rationale, 'free text without code');
  assert.equal(malformed.entries[1].code, 'A1');
  assert.deepEqual(malformed.codes, ['A1']);

  const afterParse = await ctx.systemPrompt.assemble({});
  assert.equal(
    contextText(afterParse, STATE_NAME),
    'Structured rationale document revision 2: 1 rationale paragraph(s), 1 code(s) in conclusion.',
    '解析输入变化必须改变模型可见动态上下文'
  );

  assert.deepEqual(service.extractCodes('candidate |A1| and |B2| here'), ['A1', 'B2']);
  assert.deepEqual(service.extractCodes('no wrapped codes here'), []);

  const fragments = service.buildVerificationContext(
    {
      sourceText: 'clinical note body',
      candidateCode: 'E11.9',
      candidateRationale: 'DMII diet controlled',
      codeDescription: 'Type 2 diabetes mellitus without complications',
    },
    { rejectedCandidates: [{ code: 'I25.10', description: 'Atherosclerotic heart disease' }] }
  );
  assert.equal(fragments.length, 3, '验证上下文必须是固定三元组并追加被拒候选');
  assert.deepEqual(fragments.map((item) => item.kind), ['source', 'candidate', 'rejected']);
  assert.equal(fragments[0].text, 'clinical note body');
  assert.ok(fragments[1].text.includes('|E11.9|: Type 2 diabetes mellitus without complications'));
  assert.ok(fragments[1].text.includes('Rationale: DMII diet controlled'));
  assert.equal(fragments[2].text, '|I25.10|: Atherosclerotic heart disease');

  const rendered = service.renderVerificationContext(fragments);
  assert.ok(rendered.includes('[source] clinical note body'));
  assert.ok(rendered.includes('[candidate] |E11.9|'));
  assert.ok(rendered.includes('[rejected] |I25.10|'));

  const snapshot = service.snapshot();
  assert.equal(snapshot.revision, 3, '每次服务调用都应推进观测修订');
  assert.equal(snapshot.lastVerification.length, 3);

  const finalAssembly = await ctx.systemPrompt.assemble({});
  assert.equal(
    contextText(finalAssembly, STATE_NAME),
    'Structured rationale document revision 3: 1 rationale paragraph(s), 1 code(s) in conclusion.'
  );

  assert.throws(() => service.buildRationaleDocument([{ code: 'A1', rationale: '   ' }]), TypeError);
  assert.throws(() => service.buildVerificationContext({ sourceText: 'only source' }), TypeError);
  assert.throws(() => service.parseRationaleDocument(''), TypeError);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory');
  let service = null;
  const prompt = '请依据结构化理由文档核对 ICD 候选编码。';
  const answer = '已依据结构化理由文档完成核对。';

  const initial = await ctx.systemPrompt.assemble({});
  assert.equal(
    contextText(initial, STATE_NAME),
    'No structured rationale document has been assembled yet.',
    '真实服务初始状态应可见'
  );

  const result = await runTask({
    prompt,
    responses: [answer],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent');
      service = getService(ctx, assert);
      service.buildRationaleDocument([
        { code: 'E11.9', rationale: NOTE_A },
        { code: 'I25.10', rationale: NOTE_B },
      ]);
    },
    after(agent, { requests, events }) {
      assert.ok(agent && typeof agent === 'object');
      assert.ok(Array.isArray(requests) && requests.length > 0, '真实回合必须产生模型请求');
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件');

      const firstText = requestText(requests[0]);
      assert.ok(firstText.includes(prompt), '首个请求必须包含真实用户任务');
      assert.ok(
        firstText.includes('Structured rationale documents use the separator'),
        '模型请求必须包含插件注册的格式 section'
      );
      assert.ok(
        firstText.includes('Structured rationale document revision 1: 2 rationale paragraph(s), 2 code(s) in conclusion.'),
        '模型请求必须包含由真实服务调用更新后的动态上下文'
      );
      assert.ok(
        firstText.includes('|E11.9| is supported because the note documents DMII diet controlled'),
        '动态上下文状态必须对应用实际构造的文档'
      );

      assert.ok(
        events.some((event) => event.type === 'user/message' && eventText(event).includes(prompt)),
        '会话事件必须保留真实用户消息'
      );
      assert.ok(
        events.some((event) => event.type === 'assistant/message' && eventText(event).includes(answer)),
        '会话事件必须保留确定性模型回复'
      );

      assert.ok(service, 'before 中必须取得真实服务');
      const snapshot = service.snapshot();
      assert.equal(snapshot.revision, 1);
      assert.deepEqual(snapshot.lastParsed.codes, ['E11.9', 'I25.10']);
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events));
  const observed = await ctx.systemPrompt.assemble({});
  assert.equal(
    contextText(observed, STATE_NAME),
    'Structured rationale document revision 1: 2 rationale paragraph(s), 2 code(s) in conclusion.',
    '任务结束后真实服务状态仍须与模型看到的上下文一致'
  );
}