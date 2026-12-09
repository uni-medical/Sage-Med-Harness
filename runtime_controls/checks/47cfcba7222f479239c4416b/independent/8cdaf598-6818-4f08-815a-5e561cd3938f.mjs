// LOCKED: false
/**
 * 独立验收：检索式上下文记忆（harness.role=contextMemory 的扩展，不是 ReAct 替换）。
 *
 * 论文依据（Nature Cancer 2025, doi:10.1038/s43018-025-00991-6, Agent composition: RAG）：
 *   - 指南正文按 512 / 256 / 128 token 三种粒度切段，相邻段共享 50 token 重叠；
 *   - 段向量入本地向量库，query 用同一嵌入做余弦稠密检索取 top 40；
 *   - 每个子查询重排后只保留 top 10；
 *   - 先把用户问题分解为最多 12 个子查询，逐子查询检索，再跨子查询合并去重；
 *   - 片段以 'Source [x]:' 前缀拼成模型上下文，供最终回答引用；
 *   - 检索发生在回答生成前、由流水线强制执行，属于对原生 Agent 的上下文扩展：
 *     论文的工具选择/多轮循环仍由模型驱动，故集成方式为扩展而非循环替换。
 *
 * 本文件只消费当前 Profile 中真实安装并注册的检索服务与真实 systemPrompt：
 *   - ctx.reflect.get('ctxmem-rag-retrieval.service')
 *   - ctx.systemPrompt.assemble({}) 的动态上下文
 * 不导入插件源码/自测/纯函数，不构造假 ctx，不发起外部模型请求，不绑定旧 Entry hash。
 */

const SERVICE = 'ctxmem-rag-retrieval.service';
const CONTEXT_NAME = 'ctxmem-rag-retrieval.retrieved';

function tokenWords(text) {
  return String(text).split(/\s+/).filter(Boolean);
}
function countOf(haystack, needle) {
  return String(haystack).split(String(needle)).length - 1;
}
function sourceNumbers(text) {
  const out = [];
  const re = /Source \[(\d+)\]:/g;
  let m;
  while ((m = re.exec(String(text))) !== null) out.push(Number(m[1]));
  return out;
}
function assembledContextText(assembly) {
  const list = (assembly && assembly.contexts) || [];
  const hit = list.find(c => c && c.name === CONTEXT_NAME);
  return hit ? String(hit.text ?? '') : undefined;
}
/** 只从 messages[].content 的文本块取正文，不递归收集整个对象的字符串。 */
function blockText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(b => {
        if (typeof b === 'string') return b;
        if (b && typeof b.text === 'string' && (b.type === 'text' || b.type === undefined)) return b.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content.text === 'string') return content.text;
  return '';
}
function requestText(request) {
  const msgs = (request && request.messages) || [];
  return msgs.map(m => blockText(m && m.content)).filter(Boolean).join('\n');
}
/** 真实事件形状：user/message 的 data 即 UserMessage；assistant/message 的正文在 data.message。 */
function eventText(event) {
  if (!event || !event.data) return '';
  if (event.type === 'user/message') return blockText(event.data.content);
  if (event.type === 'assistant/message') {
    const msg = event.data.message || event.data;
    return blockText(msg && msg.content);
  }
  return '';
}
function makeWords(head, count, tag) {
  const out = [head];
  for (let i = 0; i < count; i++) out.push(`${tag}${i}`);
  return out;
}

/** runtimeCheck：在安装该 Entry 的真实 Profile 内验证声明的检索机制。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', '角色必须是 contextMemory');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 应为非空字符串（不绑定具体版本）');
  assert.ok(ctx && typeof ctx === 'object', '需要真实宿主 ctx');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '需要真实 systemPrompt 服务');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '需要 ctx.reflect.get 读取已注册服务');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `插件应通过 ctx.provide 注册 ${SERVICE}`);
  for (const method of ['addDocument', 'setQuery', 'getQuery', 'retrieve', 'buildContext', 'size']) {
    assert.equal(typeof svc[method], 'function', `检索服务应暴露 ${method}()`);
  }

  // 动态上下文注册在真实 systemPrompt 上，assemble 时求值。
  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(((baseline && baseline.contexts) || []).some(c => c && c.name === CONTEXT_NAME),
    `assemble 结果应包含动态上下文 ${CONTEXT_NAME}`);

  // 反例（边界）：没有当前查询时上下文必须为空，而不是空壳 Source 前缀。
  svc.setQuery('');
  assert.equal(assembledContextText(await ctx.systemPrompt.assemble({})), '', '无查询时动态上下文应为空');
  assert.equal(svc.buildContext(''), '', '空查询不应产生检索片段');

  // ---- 语料：docA 401 词（多粒度 + 重叠），docB 短文档（跨粒度同文本），docC 无关干扰 ----
  const docAWords = makeWords('qdoc1', 400, 'filler');
  docAWords[2] = 'qbraf9';        // 第 3 词：仅覆盖起始 0 的窗口
  docAWords[150] = 'dabrafenib';  // 第 151 词：仅覆盖 128 窗口 [78,205] 等
  const docA = docAWords.join(' ');
  const docB = 'qros19 crizotinib entrectinib qdoc2 treatment option for ros1 fusion patients short note';
  const docC = 'cafeteria hours and parking notes qdoc3 unrelated oncology evidence';

  const sizeBefore = svc.size();
  const idsA = svc.addDocument(docA);
  assert.ok(Array.isArray(idsA) && idsA.length >= 2, '长文档应被切成多个片段');
  assert.equal(svc.size() - sizeBefore, idsA.length, '向量库增长应与片段编号数量一致');
  svc.addDocument(docB);
  svc.addDocument(docC);

  // ---- 查询 A：内容相关性 + Source 前缀 + 编号连续 ----
  svc.setQuery('qbraf9 dabrafenib targeted therapy');
  const textA = assembledContextText(await ctx.systemPrompt.assemble({}));
  assert.ok(typeof textA === 'string' && textA.length > 0, '有查询时动态上下文应非空');
  assert.ok(textA.startsWith('Source [1]:'), "片段必须以 'Source [1]:' 前缀开头");
  assert.ok(textA.includes('qbraf9'), '查询命中的 qbraf9 片段应进入上下文');
  assert.ok(textA.includes('dabrafenib'), '查询命中的 dabrafenib 片段应进入上下文');
  const numsA = sourceNumbers(textA);
  assert.ok(numsA.length >= 2, '应返回多个片段');
  assert.deepEqual(numsA, numsA.map((_, i) => i + 1), 'Source 编号应从 1 连续递增');

  // 同一查询再次 assemble 必须确定性重建。
  assert.equal(assembledContextText(await ctx.systemPrompt.assemble({})), textA,
    '同一查询应确定性重建相同上下文');

  // ---- 单子查询结构：top-10 上限、合并去重、多粒度 ----
  const passages = svc.retrieve('qbraf9 dabrafenib targeted therapy');
  assert.ok(Array.isArray(passages) && passages.length >= 2, '检索应返回片段数组');
  assert.ok(passages.length <= 10, `单子查询重排后最多 10 个片段，实际 ${passages.length}`);
  assert.deepEqual(passages.map(p => p.source), passages.map((_, i) => i + 1), 'Source 编号从 1 连续');
  const texts = passages.map(p => String(p && p.text));
  assert.equal(new Set(texts).size, texts.length, '同一请求结果内片段文本应去重');

  // 用词表（fillerN）识别 docA 的片段，而不是用只在起始窗口出现的标记：
  // 窗口 [78,205] 不含第 0 词，用首词过滤会把真实存在的第二个 128 词窗口丢掉。
  const docAChunks = texts.filter(t => tokenWords(t).some(w => /^filler\d+$/.test(w)));
  assert.ok(docAChunks.length >= 3, `长文档应贡献多个片段，实际 ${docAChunks.length}`);
  const docALens = docAChunks.map(t => tokenWords(t).length);
  assert.ok(new Set(docALens).size >= 2, `同一文档应出现多个分块粒度，实际长度 ${docALens.join(',')}`);
  assert.ok(Math.min(...docALens) <= 128, '应存在不超过 128 词的细粒度片段');
  assert.ok(Math.max(...docALens) >= 200, '应存在不少于 200 词的粗粒度片段');

  // 50 词重叠：相邻 128 词窗口共享的恰好是 50 词（按文本独立核对，不读源码）。
  const small = docAChunks.map(t => tokenWords(t)).filter(w => w.length === 128);
  assert.ok(small.length >= 2, `同一文档应同时返回两个 128 词窗口，实际 ${small.length}`);
  let pair = null;
  for (let i = 0; i < small.length && !pair; i++) {
    for (let j = 0; j < small.length && !pair; j++) {
      if (i === j) continue;
      const a = small[i], b = small[j];
      if (JSON.stringify(a.slice(-50)) === JSON.stringify(b.slice(0, 50))) pair = { a, b };
    }
  }
  assert.ok(pair, '相邻 128 词窗口应共享 50 词重叠（前窗尾 50 词 = 后窗首 50 词）');
  assert.notEqual(pair.a.join(' '), pair.b.join(' '), '重叠的两个窗口必须是不同片段');
  assert.notEqual(JSON.stringify(pair.a.slice(-51)), JSON.stringify(pair.b.slice(0, 51)),
    '重叠应恰好为 50 词，而不是 51 词或更多');

  // ---- 查询变化：上下文按当前查询重建，相关性顺序随之变化 ----
  svc.setQuery('qros19 crizotinib ros1 fusion');
  const textB = assembledContextText(await ctx.systemPrompt.assemble({}));
  assert.ok(typeof textB === 'string' && textB.length > 0, '切换查询后上下文应重建');
  assert.notEqual(textB, textA, '不同查询应产生不同上下文文本');
  const firstA = textA.split('\n\n')[0];
  const firstB = textB.split('\n\n')[0];
  assert.ok(firstA.includes('qbraf9'), '查询 A 的首片段应命中 qbraf9');
  assert.ok(firstB.includes('qros19'), '查询 B 的首片段应命中 qros19');
  assert.equal(countOf(textB, 'qros19'), 1, '同一文档在 512/256/128 三粒度下的相同文本只能合并出现一次');

  // ---- 跨子查询合并去重：同一片段被两个子查询命中时只保留一次 ----
  svc.addDocument('qm1 qm2 shared evidence passage for merge check');
  const mergedText = svc.buildContext('qm1 evidence. qm2 review.');
  assert.ok(mergedText.includes('qm1'), '子查询命中片段应进入合并结果');
  assert.ok(mergedText.includes('Source [1]:'), '合并结果仍带 Source 前缀');
  assert.equal(countOf(mergedText, 'qm1'), 1, '跨子查询重复命中的同一片段只应出现一次');
  const mergedNums = sourceNumbers(mergedText);
  assert.deepEqual(mergedNums, mergedNums.map((_, i) => i + 1), '合并后 Source 编号仍从 1 连续');

  // ---- top-10 上限（上限实际生效）：12 篇等强相关文档竞争 ----
  for (let i = 0; i < 12; i++) {
    svc.addDocument(makeWords('qlimit', 599, `h${i}x`).join(' '));
  }
  const limited = svc.retrieve('qlimit');
  assert.equal(limited.length, 10, `12 篇等强相关文档竞争时应恰好截断为 10 个片段，实际 ${limited.length}`);
  assert.equal(new Set(limited.map(p => String(p.text))).size, 10, '截断后的 10 个片段互不重复');

  // ---- 查询分解上限 12 个子查询 ----
  // 12 篇长文档各含唯一子查询词；8 篇后置文档（qlateN）含高相关短文本。
  for (let i = 0; i < 12; i++) {
    svc.addDocument(makeWords(`qearly${i}`, 599, `g${i}y`).join(' '));
  }
  for (let i = 0; i < 8; i++) {
    svc.addDocument(`qlate${i} note`);
  }
  const earlyClauses = Array.from({ length: 12 }, (_, i) => `qearly${i}`);
  const lateClauses = Array.from({ length: 8 }, (_, i) => `qlate${i}`);

  // 正控：后置子查询的目标文档本身是可被真实检索到的强相关片段。
  const lateProbe = svc.retrieve('qlate0');
  assert.ok(lateProbe.length >= 1 && String(lateProbe[0].text).includes('qlate0'),
    '后置子查询目标文档应可被真实检索命中（保证下面的相等断言不是空断言）');

  svc.setQuery(earlyClauses.join('. '));
  const text12 = assembledContextText(await ctx.systemPrompt.assemble({}));
  assert.ok(typeof text12 === 'string' && text12.length > 0, '12 子句查询应产生上下文');
  const covered = earlyClauses.filter(c => text12.includes(c)).length;
  assert.ok(covered >= 8, `多子查询应合并覆盖大多数主题，实际 ${covered}/12`);
  assert.deepEqual(sourceNumbers(text12), sourceNumbers(text12).map((_, i) => i + 1),
    '多子查询合并后 Source 编号仍从 1 连续');

  // 追加 8 个高相关子句后上下文不得改变 => 子查询总数被截断在 12。
  // 未截断的实现必然把 qlateN（重排分远高于长文档）并入合并结果，文本随之不同。
  svc.setQuery([...earlyClauses, ...lateClauses].join('. '));
  const text20 = assembledContextText(await ctx.systemPrompt.assemble({}));
  assert.equal(text20, text12, '20 个子句与仅前 12 个子句必须产生相同上下文（子查询上限 12）');

  // ---- 边界：非法输入在真实服务边缘被拒绝 ----
  assert.throws(() => svc.setQuery(123), TypeError, 'setQuery 非字符串应抛 TypeError');
  assert.throws(() => svc.addDocument(42), TypeError, 'addDocument 非字符串应抛 TypeError');

  // 复位：不给后续检查留下待检索查询。
  svc.setQuery('');
  assert.equal(assembledContextText(await ctx.systemPrompt.assemble({})), '');
}

/** integrationCheck：另一个全新真实 Profile，验证机制实际改变真实 Agent 模型可见上下文。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', '角色必须是 contextMemory');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '需要真实宿主 ctx');
  assert.equal(typeof runTask, 'function', '需要 runTask 驱动真实 Agent 回合');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 应为非空字符串（不绑定版本）');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.addDocument === 'function' && typeof svc.setQuery === 'function',
    `真实 Profile 中应安装并可调用 ${SERVICE}`);
  const assembled0 = await ctx.systemPrompt.assemble({});
  assert.ok(((assembled0 && assembled0.contexts) || []).some(c => c && c.name === CONTEXT_NAME),
    '真实 Profile 中动态上下文应已注册');

  const factA = 'qint9 pembrolizumab recommended for msi high cholangiocarcinoma after progression';
  const factB = 'qint2 olaparib maintenance discussed for brca altered pancreatic cancer';
  svc.addDocument(factA);
  svc.addDocument(factB);
  assert.ok(svc.size() >= 2, '真实服务应接受文档并建立索引');

  // 服务侧正控：同一查询在真实服务上可渲染带 Source 前缀的片段。
  svc.setQuery('qint9 pembrolizumab');
  const control = svc.buildContext('qint9 pembrolizumab');
  assert.ok(control.includes('Source [1]:') && control.includes(factA),
    '真实服务应把相关片段渲染为 Source [1] 上下文');

  // 第一回合：任务输入由真实服务写入当前查询，动态上下文进入真实模型请求。
  const run1 = await runTask({
    prompt: '请依据上下文给出证据摘要。',
    responses: ['依据 Source [1] 的证据，qint9 患者可考虑 pembrolizumab。'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 应收到真实 Agent 句柄');
      svc.setQuery('qint9 pembrolizumab');
      assert.equal(svc.getQuery(), 'qint9 pembrolizumab', '任务输入应通过真实服务写入当前查询');
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '第一回合应产生真实模型请求');
      const visible = requests.map(r => requestText(r)).filter(Boolean);
      assert.ok(visible.length >= 1, '模型请求正文应可读');
      const hit = visible.find(t => t.includes('Source [1]:') && t.includes('qint9'));
      assert.ok(hit, '模型可见请求正文应包含 Source [1] 检索片段（动态上下文进入真实请求）');
      assert.equal(countOf(hit, factA), 1, '单个请求正文内同一片段只应出现一次（去重）');
      assert.ok(!hit.includes(factB) || hit.indexOf(factA) < hit.indexOf(factB),
        '相关片段应排在无关片段之前');
      assert.ok(events.some(e => e.type === 'user/message' && eventText(e).includes('证据摘要')),
        '真实用户消息事件应落盘');
      assert.ok(events.some(e => e.type === 'assistant/message' && eventText(e).includes('pembrolizumab')),
        '真实助手回答事件应落盘');
    },
  });
  assert.ok(Array.isArray(run1.requests) && run1.requests.length >= 1, 'runTask 应返回原始请求');

  // 第二回合：新查询 -> 模型可见上下文按查询重建（不是静态提示）。
  const run2 = await runTask({
    prompt: '请依据上下文给出第二份证据摘要。',
    responses: ['依据 Source [1] 的证据，qint2 患者可讨论 olaparib。'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 应收到真实 Agent 句柄');
      svc.setQuery('qint2 olaparib brca');
      assert.equal(svc.getQuery(), 'qint2 olaparib brca');
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '第二回合应产生真实模型请求');
      const visible = requests.map(r => requestText(r)).filter(Boolean);
      const hit = visible.find(t => t.includes('Source [1]:') && t.includes('qint2'));
      assert.ok(hit, '第二回合模型可见上下文应随新查询重建');
      assert.equal(countOf(hit, factB), 1, '第二回合同一片段在单个请求内只出现一次');
      assert.ok(!hit.includes(factA) || hit.indexOf(factB) < hit.indexOf(factA),
        '新查询下 factB 应排在 factA 之前（重排随查询变化）');
      assert.ok(events.some(e => e.type === 'assistant/message' && eventText(e).includes('olaparib')),
        '第二回合助手回答应落盘');
    },
  });

  const turn1Text = run1.requests.map(r => requestText(r)).join('\n');
  const turn2Text = run2.requests.map(r => requestText(r)).join('\n');
  assert.notEqual(turn1Text, turn2Text, '不同查询下模型可见上下文应不同（非静态提示）');
  assert.ok(turn1Text.includes('Source [1]:') && turn1Text.includes('qint9'),
    '第一回合请求正文应带 Source 前缀与命中片段');
  assert.ok(turn2Text.includes('qint2'), '第二回合请求正文应携带新查询命中的片段');
}