// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  tokenize,
  isNumericOnly,
  splitSentences,
  filterSentence,
  normalizeTimestamp,
  normalizeAge,
  buildProfile,
  selectWindow,
  groupByCategory,
  renderProfile,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'care-ad-timeline-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('tokenize splits on whitespace and rejects non-strings', () => {
  assert.deepEqual(tokenize('a b  c'), ['a', 'b', 'c']);
  assert.deepEqual(tokenize('   '), []);
  assert.deepEqual(tokenize(null), []);
  assert.deepEqual(tokenize(42), []);
});

test('isNumericOnly detects numeric-only content', () => {
  assert.equal(isNumericOnly('123'), true);
  assert.equal(isNumericOnly('12.5'), true);
  assert.equal(isNumericOnly('1,234'), true);
  assert.equal(isNumericOnly('123 mg'), false);
  assert.equal(isNumericOnly(''), false);
  assert.equal(isNumericOnly('...'), false);
});

test('splitSentences splits on punctuation and newlines', () => {
  assert.deepEqual(splitSentences('One. Two! Three?'), ['One.', 'Two!', 'Three?']);
  assert.deepEqual(splitSentences('Line one\nLine two'), ['Line one', 'Line two']);
  assert.deepEqual(splitSentences(''), []);
  assert.deepEqual(splitSentences(null), []);
});

test('filterSentence enforces token bounds and numeric rule', () => {
  assert.equal(filterSentence('too short').keep, false);
  assert.equal(filterSentence('too short').reason, 'too-few-tokens');
  assert.equal(filterSentence('patient reports memory loss today').keep, true);
  assert.equal(filterSentence('123 456 789').reason, 'numeric-only');
  const long = Array.from({ length: 130 }, (_, i) => `w${i}`).join(' ');
  assert.equal(filterSentence(long).reason, 'too-many-tokens');
  assert.equal(filterSentence('').reason, 'empty');
  assert.equal(filterSentence(undefined).reason, 'not-a-string');
});

test('normalizeTimestamp accepts Date, number, ISO string', () => {
  assert.equal(normalizeTimestamp(new Date('2020-01-01T00:00:00Z')), Date.parse('2020-01-01T00:00:00Z'));
  assert.equal(normalizeTimestamp(1000), 1000);
  assert.equal(normalizeTimestamp('2020-01-01T00:00:00Z'), Date.parse('2020-01-01T00:00:00Z'));
  assert.equal(normalizeTimestamp('not a date'), null);
  assert.equal(normalizeTimestamp(NaN), null);
  assert.equal(normalizeTimestamp(undefined), null);
});

test('normalizeAge accepts non-negative numbers', () => {
  assert.equal(normalizeAge(70), 70);
  assert.equal(normalizeAge('72.5'), 72.5);
  assert.equal(normalizeAge(-1), null);
  assert.equal(normalizeAge('abc'), null);
  assert.equal(normalizeAge(null), null);
});

test('buildProfile filters, classifies, sorts chronologically', () => {
  const notes = [
    { timestamp: '2020-06-01T00:00:00Z', age: 72, text: 'Patient reports forgetting names. 123 456 789. Short.' },
    { timestamp: '2018-01-01T00:00:00Z', age: 70, text: 'Family notes increasing confusion at home.' },
  ];
  const classify = (s) => (s.includes('forgetting') ? 'cognitive' : s.includes('confusion') ? 'notice' : null);
  const { entries, dropped } = buildProfile(notes, classify);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].category, 'notice');
  assert.equal(entries[1].category, 'cognitive');
  assert.equal(entries[0].age, 70);
  assert.equal(entries[1].age, 72);
  assert.ok(dropped.numericOnly >= 1);
  assert.ok(dropped.tooFewTokens >= 1);
});

test('buildProfile rejects bad inputs', () => {
  assert.throws(() => buildProfile('nope', () => 'x'), TypeError);
  assert.throws(() => buildProfile([], null), TypeError);
});

test('buildProfile drops unclassified and bad timestamps', () => {
  const notes = [
    { timestamp: 'bad', age: 70, text: 'Patient reports memory loss today.' },
    { timestamp: '2020-01-01T00:00:00Z', age: 70, text: 'Patient reports memory loss today.' },
  ];
  const { entries, dropped } = buildProfile(notes, () => null);
  assert.equal(entries.length, 0);
  assert.equal(dropped.badTimestamp, 1);
  assert.equal(dropped.unclassified, 1);
});

test('selectWindow respects cutoff', () => {
  const entries = [
    { seq: 0, timestamp: 100, age: 70, category: 'a', text: 'x' },
    { seq: 1, timestamp: 200, age: 71, category: 'a', text: 'y' },
    { seq: 2, timestamp: 300, age: 72, category: 'a', text: 'z' },
  ];
  assert.equal(selectWindow(entries, 200).length, 2);
  assert.equal(selectWindow(entries, null).length, 3);
  assert.equal(selectWindow(entries, 50).length, 0);
  assert.deepEqual(selectWindow(null, 100), []);
});

test('groupByCategory preserves order', () => {
  const entries = [
    { seq: 0, timestamp: 1, age: 70, category: 'a', text: '1' },
    { seq: 1, timestamp: 2, age: 70, category: 'b', text: '2' },
    { seq: 2, timestamp: 3, age: 70, category: 'a', text: '3' },
  ];
  const groups = groupByCategory(entries);
  assert.equal(groups.get('a').length, 2);
  assert.equal(groups.get('a')[1].text, '3');
  assert.equal(groups.get('b').length, 1);
});

test('renderProfile is deterministic and bounded', () => {
  const entries = [
    { seq: 0, timestamp: Date.parse('2020-01-01T00:00:00Z'), age: 70, category: 'cognitive', text: 'Patient reports memory loss.' },
  ];
  const a = renderProfile(entries);
  const b = renderProfile(entries);
  assert.equal(a, b);
  assert.ok(a.includes('cognitive'));
  assert.ok(a.includes('2020-01-01'));
  assert.ok(a.includes('age 70'));
  const empty = renderProfile([]);
  assert.ok(empty.includes('no qualifying entries'));
  const bounded = renderProfile(entries, { maxChars: 40 });
  assert.ok(bounded.length <= 40);
});

function makeFakeCtx() {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  return {
    sections,
    contexts,
    provided,
    systemPrompt: {
      section(spec) { sections.push(spec); return spec; },
      context(spec) { contexts.push(spec); return spec; },
      assemble() {
        return {
          sections: sections.map((s) => ({ name: s.name, order: s.order, text: typeof s.text === 'function' ? s.text() : s.text })),
          contexts: contexts.map((c) => ({ name: c.name, order: c.order, text: typeof c.text === 'function' ? c.text() : c.text })),
          variables: {},
          tools: [],
        };
      },
    },
    provide(key, value) { provided.set(key, value); },
  };
}

test('apply registers prefixed section and reflects updates in assemble', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  assert.equal(ctx.sections.length, 1);
  assert.ok(ctx.sections[0].name.startsWith('careAdTimelineMemory'));
  const before = ctx.systemPrompt.assemble();
  assert.ok(before.sections[0].text.includes('no qualifying entries'));
  svc.ingest(
    [{ timestamp: '2020-01-01T00:00:00Z', age: 70, text: 'Patient reports memory loss today.' }],
    () => 'cognitive',
  );
  const after = ctx.systemPrompt.assemble();
  assert.ok(after.sections[0].text.includes('memory loss'));
  assert.notEqual(before.sections[0].text, after.sections[0].text);
  assert.ok(ctx.provided.has('careAdTimelineMemoryService'));
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

test('service cutoff hides later entries from assembled prompt', () => {
  const ctx = makeFakeCtx();
  const svc = apply(ctx, {});
  svc.ingest(
    [
      { timestamp: '2018-01-01T00:00:00Z', age: 70, text: 'Family notes increasing confusion at home.' },
      { timestamp: '2021-01-01T00:00:00Z', age: 73, text: 'Patient reports forgetting names often.' },
    ],
    (s) => (s.includes('confusion') ? 'notice' : 'cognitive'),
  );
  svc.setCutoff('2019-01-01T00:00:00Z');
  const text = ctx.systemPrompt.assemble().sections[0].text;
  assert.ok(text.includes('confusion'));
  assert.ok(!text.includes('forgetting names'));
  const snap = svc.snapshot();
  assert.equal(snap.windowEntries, 1);
  assert.equal(snap.totalEntries, 2);
});

/** 断言调用抛出 TypeError；不依赖宿主 assert 的 throws 方法形态。 */
function expectTypeError(check, run, message) {
  let error = null;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  check.ok(error, `${message}：应抛出错误`);
  check.ok(error instanceof TypeError, `${message}：应抛出 TypeError`);
}

function findByPrefix(list, prefix) {
  if (!Array.isArray(list)) return undefined;
  return list.find((item) => item && typeof item.name === 'string' && item.name.startsWith(prefix));
}

/**
 * 真实 Profile 检查。插件已由 Profile 激活，因此只能读取其注册的服务；
 * 对同一个 ctx 再次 apply 会重复注册全局 prompt section 并中断安装。
 * 真实宿主 systemPrompt.assemble 是异步的，必须 await。
 */
export async function runtimeCheck(ctx, check) {
  check.ok(ctx && typeof ctx === 'object', '真实 DSH ctx 必须存在');
  check.equal(typeof ctx.reflect?.get, 'function', '需要 ctx.reflect.get 读取已注册服务');

  const service = ctx.reflect.get('careAdTimelineMemoryService');
  check.ok(service && typeof service === 'object', '激活的插件应通过 ctx.provide 注册 careAdTimelineMemoryService');
  for (const method of ['setSubject', 'ingest', 'append', 'setCutoff', 'snapshot', 'render', 'reset']) {
    check.equal(typeof service[method], 'function', `service.${method} 必须是函数`);
  }

  service.reset();
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  const emptySection = findByPrefix(emptyAssembly.sections, 'careAdTimelineMemory');
  check.ok(emptySection, 'assemble 应包含 careAdTimelineMemory 前缀的 prompt section');
  check.equal(typeof emptySection.text, 'string', 'section.text 应为当次渲染的字符串');
  check.ok(emptySection.text.includes('no qualifying entries'), '空画像时 section 应说明没有可用条目');
  const emptyContext = findByPrefix(emptyAssembly.contexts, 'careAdTimelineMemory');
  check.ok(emptyContext, '插件应注册 careAdTimelineMemory 前缀的运行时上下文');
  check.ok(emptyContext.text.includes('entries=0/0'), '运行时上下文应暴露空观察窗口摘要');

  service.setSubject('subject-1');
  const ingested = service.ingest(
    [
      {
        timestamp: '2017-03-01T00:00:00Z',
        age: 68,
        text: 'Spouse reports patient repeats questions frequently. 123 456 789. Fine.',
      },
      { timestamp: '2022-09-01T00:00:00Z', age: 73, text: 'Patient needs help managing finances now.' },
    ],
    (sentence) =>
      sentence.includes('repeats') ? 'notice' : sentence.includes('finances') ? 'functional' : null,
  );
  check.equal(ingested.count, 2, '两个由调用方分类的句子应进入画像');
  check.equal(ingested.dropped.tooFewTokens, 1, "'Fine.' 应作为过短句丢弃");
  check.equal(ingested.dropped.numericOnly, 1, '纯数字噪声应被丢弃');

  service.setCutoff('2018-01-01T00:00:00Z');
  const snap = service.snapshot();
  check.equal(snap.subjectId, 'subject-1');
  check.equal(snap.totalEntries, 2, '总条目数应包含窗口外条目');
  check.equal(snap.windowEntries, 1, 'cutoff 应把观察窗口收缩到 1 条');
  check.equal(typeof snap.entries[0].timestamp, 'number', 'snapshot.entries[0].timestamp 应为数字时间戳');

  const afterAssembly = await ctx.systemPrompt.assemble({});
  const afterSection = findByPrefix(afterAssembly.sections, 'careAdTimelineMemory');
  check.ok(afterSection, 'section still present');
  check.equal(typeof afterSection.text, 'string');
  check.ok(afterSection.text.includes('repeats questions'), 'windowed entry visible');
  check.ok(afterSection.text.includes('notice'), 'category label visible');
  check.ok(!afterSection.text.includes('managing finances'), 'post-cutoff entry excluded');
  check.ok(!afterSection.text.includes('123 456 789'), 'numeric noise never injected');
  check.ok(emptySection.text !== afterSection.text, 'assembled text changed after update');

  const afterContext = findByPrefix(afterAssembly.contexts, 'careAdTimelineMemory');
  check.ok(afterContext && afterContext.text.includes('entries=1/2'), '运行时上下文摘要随观察窗口更新');
  check.ok(afterContext.text !== emptyContext.text, '运行时上下文不得缓存旧摘要');

  expectTypeError(check, () => service.ingest('not-an-array', () => 'x'), 'ingest 应拒绝非数组 notes');
  expectTypeError(check, () => service.ingest([], null), 'ingest 应要求调用方提供分类器');

  check.equal(service.setCutoff(null), null, 'setCutoff(null) 应清除观察窗口');
  const restored = await ctx.systemPrompt.assemble({});
  const fullSection = findByPrefix(restored.sections, 'careAdTimelineMemory');
  check.ok(fullSection && fullSection.text.includes('managing finances'), 'cutoff cleared restores entry');

  service.reset();
  const resetAssembly = await ctx.systemPrompt.assemble({});
  const resetSection = findByPrefix(resetAssembly.sections, 'careAdTimelineMemory');
  check.ok(resetSection && resetSection.text.includes('no qualifying entries'), 'reset 应清空画像');
}

/**
 * 自测：用本文件内的假 ctx 跑一遍 runtimeCheck 自身，保证真实宿主阶段不会因实现错误中断。
 * 假 ctx 只补 reflect 与异步 assemble，服务仍由插件 apply 真实注册。
 */
test('runtimeCheck runs against an activated ctx and counts assertions', async () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  ctx.reflect = { get: (key) => ctx.provided.get(key) };
  ctx.systemPrompt.assemble = async () => {
    const snap = service.snapshot();
    return {
      sections: ctx.sections.map((s) => ({ name: s.name, order: s.order, text: typeof s.text === 'function' ? s.text() : s.text })),
      contexts: ctx.contexts.map((c) => ({ name: c.name, order: c.order, text: typeof c.text === 'function' ? c.text() : c.text })),
      variables: {},
      tools: [],
      snap,
    };
  };
  let counted = 0;
  const counting = new Proxy(assert, {
    apply(target, self, args) { counted += 1; return Reflect.apply(target, self, args); },
    get(target, key) {
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? (...args) => { counted += 1; return Reflect.apply(value, target, args); } : value;
    },
  });
  await runtimeCheck(ctx, counting);
  assert.ok(counted >= 20, `runtimeCheck should assert real behavior, counted ${counted}`);
  assert.equal(service.snapshot().totalEntries, 0, 'runtimeCheck leaves the service reset');
});
