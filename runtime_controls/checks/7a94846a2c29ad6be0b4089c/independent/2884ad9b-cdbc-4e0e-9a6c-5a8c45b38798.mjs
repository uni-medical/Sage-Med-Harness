// LOCKED: false
/**
 * 独立验收：CLH 检索上下文装配层（role=contextMemory）。
 *
 * 依据（论文 4.2 / D.1 / 附录 C）：CLH 的 Step 2/3/4 把「候选字母索引词条（top-k）」「仅被候选码引用的
 * 章节指南」「候选码的指示性注释」作为真实提示上下文交给下游。本 Entry 声明用无依赖词法检索
 * （token 重叠 + IDF）替代向量检索，并要求每次 assemble 反映当前状态。因此验收关注：
 *   1) 宿主可驱动词条索引/章节指南/指示注释，并按 token 重叠与 IDF 排序（top-k）；
 *   2) 只选被候选码引用的章节（按编码前三字符前缀）与仅附着于候选码的注释；
 *   3) 真实 systemPrompt 装配与真实 Agent 回合中，上下文随状态变化而变化（非静态提示）。
 * 纯函数细节（tokenize/chapterKeyOf/异常类型）由安装自测覆盖；此处只经真实服务与真实宿主断言。
 *
 * 已安装实例的挂载不带 config（generated plugin 的 cordis.patch.yml 只 insert 模块），因此词条/指南/注释
 * 必须存在宿主可调用的装载入口，否则真实安装中检索永远是空集，声明的机制不可观测。
 * 接受两种装载形状：service.setResources({terms,guidelines,instructionalNotes})，
 * 或 service.setIndex(terms) + service.setGuidelines(map) + service.setInstructionalNotes(map)。
 */

const RESOURCES = {
  terms: [
    {term: 'Sepsis, anthrax', code: 'A22.7'},
    {term: 'Sepsis, postprocedural', code: 'T81.44'},
    {term: 'Sepsis, due to device', code: 'T82.7'},
    {term: 'Dementia, Alzheimer', code: 'G30.9'},
  ],
  guidelines: {
    A22: 'Chapter A22 guideline text.',
    T81: 'Chapter T81 guideline text.',
    G30: 'Chapter G30 guideline text.',
  },
  instructionalNotes: {
    'A22.7': 'Code first underlying condition.',
    'T81.44': 'Use additional code for complication.',
  },
};

const SNIPPET = 'postprocedural sepsis after surgery';
const EMPTY_MARKER = 'no retrieval context selected';

/** 消息正文只取文本块；不递归收集对象里的字符串。 */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
}

/** 原始请求正文：按消息顺序拼接模型可见文本。 */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.map((message) => contentText(message.content)).filter((text) => text.length > 0).join('\n---\n');
}

/** 先按原文分行，再规范化单行，避免把整段请求当成一行。 */
function linesOf(text) {
  return String(text).split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

function assembledText(assembly) {
  const parts = [];
  for (const key of ['sections', 'contexts']) {
    const list = assembly && Array.isArray(assembly[key]) ? assembly[key] : [];
    for (const item of list) if (item && typeof item.text === 'string') parts.push(item.text);
  }
  return parts.join('\n');
}

function collectsText(collection) {
  return Array.isArray(collection) ? collection.filter((item) => item && typeof item.text === 'string') : [];
}

function expectThrow(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

/** 数据：真实服务与固定词条/指南/注释；算法：按声明接受两种装载形状，缺失入口时明确失败。 */
function seedResources(service, assert) {
  if (typeof service.setResources === 'function') {
    service.setResources(RESOURCES);
    return 'setResources';
  }
  if (typeof service.setIndex === 'function' && typeof service.setGuidelines === 'function' && typeof service.setInstructionalNotes === 'function') {
    service.setIndex(RESOURCES.terms);
    service.setGuidelines(RESOURCES.guidelines);
    service.setInstructionalNotes(RESOURCES.instructionalNotes);
    return 'setIndex/setGuidelines/setInstructionalNotes';
  }
  assert.fail(
    'installed instance exposes no host-callable resource loader: the plugin is mounted without config, so the ' +
      'alphabetical-index terms, chapter guidelines and instructional notes can never be populated; retrieval, ' +
      'chapter selection and note collection are then unobservable in a real installation. Provide ' +
      'service.setResources({terms,guidelines,instructionalNotes}) or setIndex/setGuidelines/setInstructionalNotes.',
  );
}

/** 数据：真实插件服务；算法：在真实 systemPrompt 装配上逐项验证排序、章节选择、注释收集与动态渲染。 */
export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'contextMemory');
  assert.ok(ctx && typeof ctx === 'object', 'real host ctx is required');
  assert.equal(typeof ctx.reflect.get, 'function', 'host ctx must expose reflect.get for registered services');

  const service = ctx.reflect.get('clhRetrievalContext');
  assert.ok(service, 'registered service clhRetrievalContext is missing; the Entry did not load or did not provide it');
  assert.equal(typeof service.setSnippets, 'function', 'service must expose setSnippets');
  assert.equal(typeof service.setCandidateCodes, 'function', 'service must expose setCandidateCodes');
  assert.equal(typeof service.snapshot, 'function', 'service must expose snapshot');

  const before = await ctx.systemPrompt.assemble({});
  const beforeText = assembledText(before);
  assert.ok(!beforeText.includes('T81.44'), 'fresh instance must not render candidate codes it never received');
  assert.ok(!beforeText.includes('Chapter T81 guideline text.'), 'fresh instance must not render guidelines it never received');

  const mode = seedResources(service, assert);

  // (a) 词条索引 + token 重叠/IDF 排序 + top-k
  const returned = service.setSnippets([SNIPPET]);
  const snapshot = service.snapshot();
  assert.ok(snapshot && Array.isArray(snapshot.terms), 'snapshot must expose the retrieved terms');
  const hits = snapshot.terms;
  assert.equal(hits.length, 3, 'query tokens must retrieve exactly the three sepsis index terms, got ' + JSON.stringify(hits));
  assert.equal(hits[0] && hits[0].code, 'T81.44', 'the term matching both query tokens must rank first, got ' + JSON.stringify(hits[0]));
  assert.ok(hits.every((hit) => hit && hit.code !== 'G30.9'), 'a term sharing no query token must not be retrieved');
  if (Array.isArray(returned)) assert.deepEqual(returned.map((hit) => hit.code), hits.map((hit) => hit.code), 'setSnippets return value must match the ranked state');

  // (b) 装配后的提示必须反映检索状态（动态 provider，而不是静态文案）
  const retrievedAssembly = await ctx.systemPrompt.assemble({});
  const retrievedText = assembledText(retrievedAssembly);
  const retrievedLines = linesOf(retrievedText);
  assert.ok(
    retrievedLines.some((line) => line.includes('T81.44') && line.toLowerCase().includes('postprocedural')),
    'assembled prompt must render the retrieved index term with its code; lines: ' + JSON.stringify(retrievedLines),
  );
  assert.ok(
    retrievedLines.some((line) => line.includes(SNIPPET)),
    'assembled prompt must render the selected evidence snippet',
  );
  const contributions = [...collectsText(retrievedAssembly.sections), ...collectsText(retrievedAssembly.contexts)];
  assert.ok(contributions.some((item) => item.text.includes('T81.44')), 'retrieved terms must appear in a registered section or context contribution');

  // (c) 仅被候选码引用的章节 + 仅附着于候选码的指示注释
  const onlyT81 = service.setCandidateCodes(['T81.44']);
  assert.ok(onlyT81 && Array.isArray(onlyT81.chapters), 'setCandidateCodes must report the selected chapters');
  assert.deepEqual(onlyT81.chapters.map((chapter) => chapter.chapter), ['T81'], 'only the chapter referenced by T81.44 may be selected');
  assert.deepEqual(onlyT81.instructionalNotes.map((note) => note.code), ['T81.44'], 'only notes attached to candidate codes may be collected');

  const t81Assembly = await ctx.systemPrompt.assemble({});
  const t81Text = assembledText(t81Assembly);
  assert.ok(t81Text.includes('Chapter T81 guideline text.'), 'assembled prompt must render the referenced chapter guideline');
  assert.ok(!t81Text.includes('Chapter A22 guideline text.'), 'assembled prompt must not render an unreferenced chapter guideline');
  assert.ok(!t81Text.includes('Chapter G30 guideline text.'), 'assembled prompt must not render an unreferenced chapter guideline');
  assert.ok(linesOf(t81Text).some((line) => line.includes('T81.44') && line.includes('Use additional code for complication.')), 'assembled prompt must render the instructional note attached to the candidate code');

  const wider = service.setCandidateCodes(['A22.7', 'T81.44', 'Z99.9', 'T81.44']);
  assert.deepEqual(wider.chapters.map((chapter) => chapter.chapter), ['A22', 'T81'], 'referenced chapters must be selected once each, sorted');
  assert.deepEqual(wider.instructionalNotes.map((note) => note.code), ['A22.7', 'T81.44'], 'duplicate candidate codes must not duplicate notes');
  const widerText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(widerText.includes('Chapter A22 guideline text.') && widerText.includes('Chapter T81 guideline text.'), 'both referenced chapter guidelines must render');
  assert.ok(!widerText.includes('Chapter G30 guideline text.'), 'Z99.9 must not pull an unrelated chapter guideline');

  // 反例：无重叠的片段必须清空检索词，且不得残留旧词条
  const none = service.setSnippets(['fracture of femur']);
  assert.deepEqual(none, [], 'a snippet with no index-token overlap must retrieve nothing');
  const noneText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(!noneText.includes('Sepsis, postprocedural'), 'stale retrieved terms must disappear after the snippets change');
  assert.ok(noneText.includes('fracture of femur'), 'the new snippet must still render');

  // 反例：非法输入必须被拒绝，不能静默接受
  assert.ok(expectThrow(() => service.setSnippets('not-an-array')), 'setSnippets must reject a non-array');
  assert.ok(expectThrow(() => service.setSnippets([42])), 'setSnippets must reject non-string snippets');
  assert.ok(expectThrow(() => service.setCandidateCodes([''])), 'setCandidateCodes must reject an empty code');
  assert.ok(expectThrow(() => service.setCandidateCodes([null])), 'setCandidateCodes must reject a non-string code');

  // 清空后装配的提示不得残留先前机制状态
  service.setSnippets([]);
  service.setCandidateCodes([]);
  const clearedText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(!clearedText.includes('T81.44'), 'cleared state must not leave candidate codes in the prompt');
  assert.ok(!clearedText.includes('Chapter T81 guideline text.'), 'cleared state must not leave chapter guidelines in the prompt');
  assert.ok(!clearedText.includes(SNIPPET), 'cleared state must not leave evidence snippets in the prompt');
  assert.ok(clearedText.trim() === '' || clearedText.includes(EMPTY_MARKER), 'cleared state must either omit the contribution or report that no retrieval context is selected');

  assert.ok(typeof mode === 'string' && mode.length > 0, 'resource seeding must be observable');
}

/**
 * 集成：在全新真实 Profile 的真实 Agent 回合中，验证该层改变模型实际收到的上下文。
 * 先跑基线回合（未选题材），再设置词条/候选码后跑第二回合，比较真实请求正文与持久化事件。
 */
export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask helper');
  const service = ctx.reflect.get('clhRetrievalContext');
  assert.ok(service, 'registered service clhRetrievalContext is missing in the integration profile');

  service.setSnippets([]);
  service.setCandidateCodes([]);
  seedResources(service, assert);

  const baseline = await runTask({
    prompt: '读取当前检索上下文并回复就绪。',
    responses: ['基线回合已就绪。'],
    async after(agent, {requests, events}) {
      assert.ok(requests.length > 0, 'baseline task must make a real model request');
      const text = requestText(requests[0]);
      assert.ok(!text.includes('T81.44'), 'baseline request must not contain codes that were never selected');
      assert.ok(!text.includes('Chapter T81 guideline text.'), 'baseline request must not contain guidelines that were never selected');
      const emptySnapshot = service.snapshot();
      assert.deepEqual(emptySnapshot.terms, [], 'baseline service state must hold no retrieved terms');
      assert.deepEqual(emptySnapshot.chapters, [], 'baseline service state must hold no selected chapters');
      const baselineAssembly = await ctx.systemPrompt.assemble({});
      assert.ok(!assembledText(baselineAssembly).includes('T81.44'), 'baseline host assembly must not render candidate codes');
      const userMessages = events.filter((event) => event.type === 'user/message').map((event) => contentText(event.data && event.data.content));
      assert.ok(userMessages.length > 0, 'baseline turn must persist real user/message events');
    },
  });

  let retrievalRanking = null;
  const updated = await runTask({
    prompt: '基于当前检索上下文准备编码提示。',
    responses: ['已按检索上下文准备编码提示。'],
    before(agent) {
      service.setSnippets([SNIPPET]);
      retrievalRanking = service.snapshot().terms.map((hit) => hit.code);
      assert.deepEqual(retrievalRanking, ['T81.44', 'A22.7', 'T82.7'], 'retrieved ranking must be computed by the real service inside the integration turn, got ' + JSON.stringify(retrievalRanking));
      const selection = service.setCandidateCodes(['T81.44', 'A22.7', 'Z99.9']);
      assert.deepEqual(selection.chapters.map((chapter) => chapter.chapter), ['A22', 'T81'], 'only referenced chapters may reach the prompt in the integration turn');
    },
    after(agent, {requests, events}) {
      assert.deepEqual(retrievalRanking, ['T81.44', 'A22.7', 'T82.7'], 'before() must have driven the real service');
      assert.ok(requests.length > 0, 'updated task must make a real model request');
      const text = requestText(requests[0]);
      const lines = linesOf(text);
      assert.ok(lines.some((line) => line.includes('T81.44') && line.toLowerCase().includes('postprocedural')), 'model request must contain the retrieved index term and code, lines: ' + JSON.stringify(lines.filter((line) => line.includes('T81')).slice(0, 20)));
      assert.ok(lines.some((line) => line.includes('Chapter T81 guideline text.')), 'model request must contain the referenced chapter guideline');
      assert.ok(!lines.some((line) => line.includes('Chapter G30 guideline text.')), 'model request must not contain an unreferenced chapter guideline');
      assert.ok(lines.some((line) => line.includes('T81.44') && line.includes('Use additional code for complication.')), 'model request must contain the instructional note');
      assert.ok(lines.some((line) => line.includes(SNIPPET)), 'model request must contain the selected evidence snippet');
      const userTexts = events.filter((event) => event.type === 'user/message').map((event) => contentText(event.data && event.data.content));
      assert.ok(userTexts.some((messageText) => linesOf(messageText).some((line) => line.includes('T81.44'))), 'the retrieval context must be persisted as a real user-role message');
    },
  });

  const updatedText = requestText(updated.requests[0]);
  const baselineText = requestText(baseline.requests[0]);
  assert.notEqual(updatedText, baselineText, 'the mechanism must change the text the model actually receives');
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembledText(assembled).includes('T81.44'), 'host assembly after the turn must keep rendering the selected state');
  assert.ok(assembled.sections.length + assembled.contexts.length > 0, 'host assembly must retain its registered contributions');
}