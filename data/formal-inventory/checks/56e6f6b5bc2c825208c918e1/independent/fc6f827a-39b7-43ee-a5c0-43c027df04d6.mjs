// LOCKED: false
/**
 * 独立验收：MedZERO 受控知识累积记忆层（role: contextMemory）。
 *
 * 只调用已安装插件在真实宿主 ctx 中注册的服务/提示组装器，不导入插件源码或自测，
 * 不伪造 ctx。论文依据：式(9) 因果可见、式(11) 前沿带筛选、式(12) 去重并入持久层、
 * 式(13) 检索可见集合 = base ∪ persistent；角色声明还要求动态上下文每次 assemble
 * 反映最新状态。
 *
 * 冻结的可观测契约（修复者可改内部实现，但须保留这些外部面）：
 *  - ctx.provide('medzero-ckaStore', store)；store 暴露
 *    addBase/beginRound/commitTemp/visibleNow/discardTemp/curate/snapshot/renderContext
 *  - ctx.systemPrompt.context 注册一个名称以 'medzero-cka' 开头的动态上下文
 *  - 渲染文本含头行 round=/step=/base=/temp=/persistent=、frontier band=[smin,smax]、
 *    可见条目与持久条目列表、以及“当前步条目不能作为自身证据”的规则说明
 */

const SERVICE = 'medzero-ckaStore';
const PREFIX = 'medzero-cka';

const BASE = '独立验收-基础条目';
const TEMP0 = '独立验收-探索步0';
const TEMP1 = '独立验收-探索步1';
const PERSIST_SMIN = '独立验收-持久-下界';
const PERSIST_SMAX = '独立验收-持久-上界';
const SHARED = '独立验收-共享条目';
const EXTRA = '独立验收-附加条目';
const REJECT_EASY = '独立验收-拒绝-过易';
const REJECT_HARD = '独立验收-拒绝-过难';
const REJECT_NONE = '独立验收-拒绝-无有效映射';

function countOf(text, needle) {
  return text.split(needle).length - 1;
}

function throwsTypeError(fn) {
  try {
    fn();
  } catch (error) {
    return error instanceof TypeError || (error !== null && typeof error === 'object' && error.name === 'TypeError');
  }
  return false;
}

function sectionText(assembly, assert) {
  const contexts = assembly !== null && typeof assembly === 'object' && Array.isArray(assembly.contexts)
    ? assembly.contexts
    : [];
  const mine = contexts.filter((entry) => entry !== null && typeof entry === 'object'
    && typeof entry.name === 'string' && entry.name.startsWith(PREFIX));
  assert.equal(mine.length, 1, `应恰好注册一个 ${PREFIX}* 动态上下文，实际 ${mine.length} 个`);
  assert.equal(typeof mine[0].text, 'string', '动态上下文 text 必须是字符串');
  return mine[0].text;
}

function requireStore(ctx, assert) {
  assert.ok(ctx !== null && typeof ctx === 'object', 'ctx 必须存在');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble 必须可用');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get 必须可用');
  const store = ctx.reflect.get(SERVICE);
  assert.ok(store !== null && typeof store === 'object',
    `插件必须通过 provide 暴露可驱动的记忆服务 "${SERVICE}"（仅注册静态上下文无法验证两层记忆机制）`);
  for (const method of ['addBase', 'beginRound', 'commitTemp', 'visibleNow', 'discardTemp', 'curate', 'snapshot', 'renderContext']) {
    assert.equal(typeof store[method], 'function', `${SERVICE}.${method} 必须是函数`);
  }
  return store;
}

/** 真实宿主上验证两层记忆的状态迁移、因果可见、前沿带准入、去重与动态上下文刷新。 */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', 'Entry 角色必须是 contextMemory');
  const store = requireStore(ctx, assert);

  // 1) 初始状态：只注册上下文，无任何知识
  const initialText = sectionText(await ctx.systemPrompt.assemble({}), assert);
  assert.match(initialText, /round=0 step=0 base=0 temp=0 persistent=0/, '初始头行必须反映空状态');
  assert.match(initialText, /frontier band=\[0\.3,0\.8\]/, '默认前沿带必须为 [0.3,0.8]');
  assert.ok(initialText.includes('visible knowledge: (empty)'), '初始可见集合应为空');
  assert.ok(initialText.includes('current step are not evidence'),
    '渲染文本必须声明“当前步条目不能作为自身证据”的因果规则');
  assert.equal(countOf(initialText, 'visible knowledge: (empty)'), 1, '同一次 assemble 内不得重复注入');
  assert.ok(!initialText.includes('persistent curated knowledge'), '无持久条目时不得渲染持久段');

  // 2) 进入优化轮：基础层 + 临时层，按提交顺序可见
  store.addBase([{ head: BASE, relation: 'treats', tail: '基础靶点' }]);
  assert.equal(store.beginRound(), 1, 'beginRound 必须开启第 1 轮');
  const commit0 = store.commitTemp([{ head: TEMP0, relation: 'supports', tail: '证据-0' }]);
  assert.equal(commit0.step, 0, '第 1 次提交的步号必须是 0');
  assert.equal(commit0.count, 1, '第 1 次提交应记录 1 条临时条目');

  let snap = store.snapshot();
  assert.equal(snap.round, 1, 'snapshot.round');
  assert.equal(snap.step, 1, 'snapshot.step 应在提交后前进到 1');
  assert.equal(snap.baseCount, 1, 'snapshot.baseCount');
  assert.equal(snap.tempCount, 1, 'snapshot.tempCount');
  assert.equal(snap.persistentCount, 0, 'curate 之前不得有持久条目');
  assert.equal(snap.visibleCount, 2, '可见集合应为 base + 已提交 temp');
  assert.equal(snap.visibleCount, store.visibleNow().length, 'snapshot.visibleCount 必须与 visibleNow 一致');
  assert.deepEqual(store.visibleNow().map((t) => t.head), [BASE, TEMP0], '可见顺序应为 base 后接已提交 temp');
  assert.ok(commit0.step < snap.step, '可见的临时条目必须来自严格更早的步（因果可见式9）');

  const step1Text = sectionText(await ctx.systemPrompt.assemble({}), assert);
  assert.match(step1Text, /round=1 step=1 base=1 temp=1 persistent=0/, '状态变化后 assemble 必须反映最新头行');
  assert.equal(countOf(step1Text, BASE), 1, '基础条目在单次渲染中只能出现一次');
  assert.equal(countOf(step1Text, TEMP0), 1, '已提交临时条目在单次渲染中只能出现一次');

  const commit1 = store.commitTemp([{ head: TEMP1, relation: 'supports', tail: '证据-1' }]);
  assert.equal(commit1.step, 1, '第 2 次提交的步号必须是 1');
  snap = store.snapshot();
  assert.equal(snap.step, 2, '第 2 次提交后 step=2');
  assert.equal(snap.tempCount, 2, '第 2 次提交后 tempCount=2');
  assert.deepEqual(store.visibleNow().map((t) => t.head), [BASE, TEMP0, TEMP1], '后续步可见此前全部已提交临时条目');
  assert.ok(commit1.step < snap.step, '新提交条目对当前步仍不是“自身证据”');
  const step2Text = sectionText(await ctx.systemPrompt.assemble({}), assert);
  assert.ok(step2Text.includes(TEMP1), '新提交临时条目必须进入下一次 assemble');
  assert.match(step2Text, /step=2/, '头行 step 必须为 2');

  // 3) 输入契约反例：非法临时条目 / 非法候选必须被拒绝
  assert.equal(throwsTypeError(() => store.commitTemp('nope')), true, 'commitTemp 必须拒绝非数组输入');
  assert.equal(throwsTypeError(() => store.curate([{ id: 'bad', mappedOptions: 'A', triplets: [] }])), true,
    'curate 必须拒绝 mappedOptions 不是数组的候选');

  // 4) 轮结束：临时层整体丢弃，基础层保留
  assert.equal(store.discardTemp(), 2, 'discardTemp 必须报告丢弃的临时条目数');
  snap = store.snapshot();
  assert.equal(snap.step, 0, 'discardTemp 后步号归零');
  assert.equal(snap.tempCount, 0, 'discardTemp 后临时层为空');
  assert.equal(snap.visibleCount, 1, '丢弃后可见集合只剩基础层');
  assert.deepEqual(store.visibleNow().map((t) => t.head), [BASE], '丢弃后不得残留临时条目');
  const roundEndText = sectionText(await ctx.systemPrompt.assemble({}), assert);
  assert.equal(countOf(roundEndText, TEMP0), 0, '优化轮结束后临时条目必须从上下文消失');
  assert.equal(countOf(roundEndText, TEMP1), 0, '优化轮结束后全部临时条目必须从上下文消失');
  assert.equal(countOf(roundEndText, BASE), 1, '基础层在轮结束后仍保留');

  // 5) 优化后“生成-筛选”通道：下界/上界闭区间、至少一个有效映射、去重
  const candidates = [
    { id: 'smin-0.30', mappedOptions: ['A', 'A', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],
      triplets: [{ head: PERSIST_SMIN, relation: 'supports', tail: '下界证据' }] },
    { id: 'smax-0.80', mappedOptions: ['A', 'A', 'A', 'A', 'B'],
      triplets: [{ head: PERSIST_SMAX, relation: 'supports', tail: '上界证据' }] },
    { id: 'too-easy-1.00', mappedOptions: ['A', 'A', 'A', 'A', 'A'],
      triplets: [{ head: REJECT_EASY, relation: 'supports', tail: '过易噪声' }] },
    { id: 'too-hard-0.20', mappedOptions: ['A', 'B', 'C', 'D', 'E'],
      triplets: [{ head: REJECT_HARD, relation: 'supports', tail: '过难噪声' }] },
    { id: 'no-valid', mappedOptions: [null, '', undefined],
      triplets: [{ head: REJECT_NONE, relation: 'supports', tail: '无映射噪声' }] },
    { id: 'dup-a', mappedOptions: ['A', 'A', 'B', 'B', 'C'],
      triplets: [{ head: SHARED, relation: 'supports', tail: '共享证据' }, { head: EXTRA, relation: 'supports', tail: '附加证据' }] },
    { id: 'dup-b', mappedOptions: ['B', 'B', 'B', 'C', 'A'],
      triplets: [{ head: SHARED, relation: 'supports', tail: '共享证据' }] },
  ];

  const curation = store.curate(candidates);
  assert.equal(curation.round, 1, 'curate 应记录当前轮次');
  assert.equal(curation.retained, 4, '只有 4 个候选同时满足“至少一个有效映射”与 [0.3,0.8]（闭区间）');
  assert.equal(curation.added, 4, '去重后应新增 4 条持久条目');
  assert.equal(typeof curation.digest, 'string', 'curate 必须返回持久条目摘要');
  assert.equal(curation.digest.length, 16, '摘要长度应为 16');
  assert.equal(store.persistent.length, 4, '持久层应恰有 4 条去重条目');
  assert.deepEqual(store.persistent.map((t) => t.head), [PERSIST_SMIN, PERSIST_SMAX, SHARED, EXTRA],
    '持久条目顺序应为首次出现顺序，共享条目只保留一份');

  const curatedText = sectionText(await ctx.systemPrompt.assemble({}), assert);
  assert.match(curatedText, /round=1 step=0 base=1 temp=0 persistent=4/, 'curate 后头行必须反映持久层数量');
  assert.ok(curatedText.includes('persistent curated knowledge'), '存在持久条目时必须渲染持久段');
  for (const head of [PERSIST_SMIN, PERSIST_SMAX, SHARED, EXTRA]) {
    assert.equal(countOf(curatedText, head), 1, `持久条目 ${head} 在单次渲染中只能出现一次`);
  }
  for (const head of [REJECT_EASY, REJECT_HARD, REJECT_NONE]) {
    assert.equal(countOf(curatedText, head), 0, `被筛掉的候选条目 ${head} 不得进入持久层或可见上下文`);
  }

  // 重复筛选必须幂等（去重并入，不重复累积）
  const again = store.curate(candidates);
  assert.equal(again.added, 0, '相同候选再次筛选不得重复并入');
  assert.equal(again.digest, curation.digest, '相同候选的摘要必须稳定');
  assert.equal(store.persistent.length, 4, '重复筛选后持久层数量不变');

  // 式(13)：检索可见集合 = base ∪ persistent（临时层已丢弃）
  const visibleHeads = store.visibleNow().map((t) => t.head);
  assert.equal(visibleHeads.filter((head) => head === BASE).length, 1, '基础条目在并集中只能出现一次');
  for (const head of [PERSIST_SMIN, PERSIST_SMAX, SHARED, EXTRA]) {
    assert.equal(visibleHeads.filter((h) => h === head).length, 1,
      `式(13)：检索可见集合应为 base ∪ persistent，持久条目 ${head} 必须恰好出现一次`);
  }
  for (const head of [REJECT_EASY, REJECT_HARD, REJECT_NONE]) {
    assert.equal(visibleHeads.includes(head), false, `被筛掉的条目 ${head} 不得出现在检索可见集合`);
  }

  // 跨层同键去重：与基础条目相同的持久条目在并集中不得重复
  const baseCopy = { head: BASE, relation: 'treats', tail: '基础靶点' };
  const overlap = store.curate([{ id: 'overlap-base', mappedOptions: ['A', 'A', 'B', 'B', 'C'], triplets: [baseCopy] }]);
  assert.equal(overlap.retained, 1, '覆盖基础条目的候选本身在带内，应被保留');
  assert.equal(store.visibleNow().map((t) => t.head).filter((head) => head === BASE).length, 1,
    '式(13) 并集语义：base 与 persistent 的同键条目在检索可见集合中只能出现一次');
}

// ---------- integration：真实 Agent 回合 ----------

function textBlocks(message) {
  const content = message !== null && typeof message === 'object' && Array.isArray(message.content)
    ? message.content
    : [];
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text);
}

/** 单个消息正文中的运行时上下文快照（只读取 content 文本块）。 */
function snapshotTexts(source) {
  const out = [];
  if (!Array.isArray(source)) return out;
  for (const item of source) {
    if (item === null || typeof item !== 'object') continue;
    for (const text of textBlocks(item)) {
      if (text.includes('frontier band=')) out.push(text);
    }
  }
  return out;
}

function userMessageTexts(events) {
  const out = [];
  if (!Array.isArray(events)) return out;
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'user/message') continue;
    const data = event.data;
    if (data === null || typeof data !== 'object' || typeof data.role === 'undefined') continue;
    for (const text of textBlocks(data)) out.push(text);
  }
  return out;
}

function assertLatestSnapshot(requests, assert, label) {
  const snapshots = [];
  for (const request of Array.isArray(requests) ? requests : []) {
    for (const text of snapshotTexts(request && request.messages)) snapshots.push(text);
  }
  assert.ok(snapshots.length >= 1, `${label}：模型请求中必须出现含 frontier band 的运行时上下文快照`);
  return snapshots[snapshots.length - 1];
}

/**
 * 真实 Agent 回合：before 通过真实记忆服务写入层状态，after 断言该状态实际进入
 * 模型可见正文与持久化会话事件；第二阶段验证轮结束丢弃与优化后筛选通道。
 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', 'Entry 角色必须是 contextMemory');
  assert.equal(typeof runTask, 'function', 'runTask 必须可用');
  const store = requireStore(ctx, assert);

  const FIRST_BASE = '集成验收-基础条目';
  const FIRST_TEMP = '集成验收-探索条目';
  const SECOND_PERSIST = '集成验收-持久条目';
  const SECOND_REJECT = '集成验收-拒绝条目';
  const SECOND_NONE = '集成验收-无映射条目';

  const first = await runTask({
    prompt: '请报出当前可见知识中的基础条目与临时探索条目。',
    responses: ['基础条目与临时探索条目均已进入当前上下文。'],
    before() {
      store.addBase([{ head: FIRST_BASE, relation: 'treats', tail: '集成靶点' }]);
      store.beginRound();
      store.commitTemp([{ head: FIRST_TEMP, relation: 'supports', tail: '集成证据' }]);
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '第一阶段必须产生真实模型请求');
      const snapshot = assertLatestSnapshot(requests, assert, '第一阶段');
      assert.match(snapshot, /round=\d+ step=1 base=1 temp=1 persistent=0/,
        '第一阶段上下文快照必须反映 base/temp 状态');
      assert.equal(countOf(snapshot, FIRST_BASE), 1, '基础条目应在单次快照正文中恰好出现一次');
      assert.equal(countOf(snapshot, FIRST_TEMP), 1, '临时条目应在单次快照正文中恰好出现一次');
      assert.ok(snapshot.includes('frontier band=[0.3,0.8]'), '上下文必须携带前沿带配置');

      const admitted = userMessageTexts(events).filter((text) => text.includes('frontier band='));
      assert.ok(admitted.length >= 1, '运行时上下文必须作为真实 user/message 事件持久化');
      assert.ok(admitted.some((text) => text.includes(FIRST_BASE) && text.includes(FIRST_TEMP)),
        '持久化快照正文必须包含本轮写入的两层条目');
    },
  });
  assert.ok(first, '第一阶段 runTask 必须返回结果');

  const second = await runTask({
    prompt: '临时层已结束；请仅依据持久层报出经过筛选的条目。',
    responses: ['已按持久层筛选结果更新。'],
    before() {
      // 优化轮结束：临时层整体丢弃；持久层只能由独立“优化后筛选”通道写入。
      store.discardTemp();
      store.curate([
        { id: 'integ-in-band', mappedOptions: ['A', 'A', 'B', 'B', 'C'],
          triplets: [{ head: SECOND_PERSIST, relation: 'supports', tail: '集成持久证据' }] },
        { id: 'integ-too-easy', mappedOptions: ['A', 'A', 'A', 'A', 'A'],
          triplets: [{ head: SECOND_REJECT, relation: 'supports', tail: '集成噪声' }] },
        { id: 'integ-no-valid', mappedOptions: [null, ''],
          triplets: [{ head: SECOND_NONE, relation: 'supports', tail: '集成无映射噪声' }] },
      ]);
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '第二阶段必须产生真实模型请求');
      const snapshot = assertLatestSnapshot(requests, assert, '第二阶段');
      assert.match(snapshot, /round=\d+ step=0 base=1 temp=0 persistent=1/,
        '轮结束并筛选后，上下文必须反映 temp=0、persistent=1');
      assert.equal(countOf(snapshot, SECOND_PERSIST), 1, '筛选通过的持久条目必须进入模型可见正文');
      assert.equal(countOf(snapshot, SECOND_REJECT), 0, '一致度过高的候选条目不得进入持久层');
      assert.equal(countOf(snapshot, SECOND_NONE), 0, '无有效映射的候选条目不得进入持久层');
      assert.equal(countOf(snapshot, FIRST_TEMP), 0, '优化轮结束后临时条目必须从最新上下文快照消失');
      assert.equal(countOf(snapshot, FIRST_BASE), 1, '基础层必须继续可见');

      const admitted = userMessageTexts(events).filter((text) => text.includes('frontier band='));
      assert.ok(admitted.length >= 1, '第二阶段运行时上下文也必须持久化为 user/message 事件');
      assert.ok(admitted.some((text) => text.includes(SECOND_PERSIST)),
        '持久化快照正文必须包含筛选后并入的条目');
    },
  });
  assert.ok(second, '第二阶段 runTask 必须返回结果');
}