// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeText,
  tokenize,
  normalizeCard,
  normalizeWiki,
  scoreCard,
  routeDiagnosis,
  fallbackVerdict,
  normalizeVerdict,
  buildJudgmentPrompt,
  judge,
  runJudgmentLoop,
  buildFeedback,
  cosineSimilarity,
  outcomeSignal,
  creditAssignment,
} from './index.mjs';

const WIKI = [
  {
    id: 'IDC',
    name: 'invasive ductal carcinoma',
    aliases: ['ductal carcinoma nos'],
    organ: 'breast',
    terms: ['desmoplasia', 'tubule formation', 'nuclear atypia'],
    differentials: ['ILC'],
  },
  {
    id: 'ILC',
    name: 'invasive lobular carcinoma',
    aliases: [],
    organ: 'breast',
    terms: ['single file', 'e cadherin loss'],
    differentials: ['IDC'],
  },
  {
    id: 'LUAD',
    name: 'lung adenocarcinoma',
    aliases: [],
    organ: 'lung',
    terms: ['glandular', 'mucin'],
    differentials: [],
  },
];

// 受控知识库，用于验算 6/2/1 权重与同器官竞争规则。
const WIKI_CTRL = [
  {
    id: 'A',
    name: 'alpha tumor',
    aliases: ['alpha neoplasm'],
    organ: 'breast',
    terms: ['desmoplasia', 'tubule formation'],
    differentials: ['B'],
  },
  {
    id: 'B',
    name: 'beta tumor',
    organ: 'breast',
    terms: ['single file'],
    differentials: ['A'],
  },
  {
    id: 'C',
    name: 'gamma sarcoma',
    organ: 'soft tissue',
    terms: ['pleomorphism'],
    differentials: [],
  },
];

const WIKI_DELTA = [
  { id: 'X', name: 'x lesion', organ: 'breast', terms: ['t1', 't2'], differentials: [] },
  {
    id: 'Y',
    name: 'y lesion',
    organ: 'breast',
    terms: ['t1', 't2', 't3', 't4', 't5', 't6'],
    differentials: [],
  },
];

function scoreOf(verdict, id) {
  const entry = (Array.isArray(verdict && verdict.scores) ? verdict.scores : []).find(
    (s) => s && s.id === id,
  );
  return entry ? entry.score : undefined;
}

test('normalizeText lowercases and collapses punctuation', () => {
  assert.equal(normalizeText('  Invasive-Ductal  CARCINOMA!! '), 'invasive ductal carcinoma');
  assert.equal(normalizeText(null), '');
  assert.equal(normalizeText(42), '');
});

test('tokenize splits on non-alphanumeric', () => {
  assert.deepEqual(tokenize('a-b_c d'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(tokenize(''), []);
});

test('normalizeCard rejects invalid input', () => {
  assert.throws(() => normalizeCard(null), TypeError);
  assert.throws(() => normalizeCard({ name: 'x' }), TypeError);
  assert.throws(() => normalizeCard({ id: 'x' }), TypeError);
  const c = normalizeCard({ id: 'a', name: 'A', aliases: 'b', terms: ['t'] });
  assert.deepEqual(c.aliases, ['b']);
  assert.deepEqual(c.terms, ['t']);
  assert.equal(c.organ, '');
});

test('normalizeWiki rejects duplicates and non-arrays', () => {
  assert.throws(() => normalizeWiki('x'), TypeError);
  assert.throws(
    () => normalizeWiki([{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }]),
    /duplicate/,
  );
});

test('scoreCard applies 6/2/1 weighting', () => {
  const card = normalizeCard(WIKI[0]);
  const docTokens = tokenize('invasive ductal carcinoma of the breast with desmoplasia');
  const docSet = new Set(docTokens);
  // name 6 + organ 2 + one overlapping term (desmoplasia) 1 = 9
  assert.equal(scoreCard(docTokens, docSet, card), 9);
});

test('scoreCard counts a multi-word term once', () => {
  const card = normalizeCard(WIKI[0]);
  const docTokens = tokenize('invasive ductal carcinoma of the breast with tubule formation');
  const docSet = new Set(docTokens);
  // 'tubule formation' is one term: 6 + 2 + 1 = 9
  assert.equal(scoreCard(docTokens, docSet, card), 9);
});

test('scoreCard does not award name points for substring-only match', () => {
  const card = normalizeCard(WIKI[0]);
  const docTokens = tokenize('noninvasive ductal carcinomatosis');
  const docSet = new Set(docTokens);
  assert.equal(scoreCard(docTokens, docSet, card), 0);
});

test('routeDiagnosis ranks by score with stable tie-break', () => {
  const ranked = routeDiagnosis('lung adenocarcinoma with mucin', WIKI);
  assert.equal(ranked[0].card.id, 'LUAD');
  assert.ok(ranked[0].score > ranked[1].score);
  const tie = routeDiagnosis('unrelated text', WIKI);
  assert.deepEqual(
    tie.map((r) => r.card.id),
    ['IDC', 'ILC', 'LUAD'],
  );
  assert.ok(tie.every((r) => r.score === 0));
  assert.throws(() => routeDiagnosis(null, WIKI), TypeError);
});

test('fallbackVerdict passes on strong unambiguous match', () => {
  const v = fallbackVerdict('invasive ductal carcinoma of the breast', WIKI, {
    tauRoute: 6,
    delta: 2,
  });
  assert.equal(v.verdict, 'pass');
  assert.equal(v.matched.id, 'IDC');
  assert.equal(v.reason, 'threshold-pass');
});

test('fallbackVerdict revises when below threshold', () => {
  const v = fallbackVerdict('some vague tissue', WIKI, { tauRoute: 6, delta: 2 });
  assert.equal(v.verdict, 'revise');
  assert.equal(v.reason, 'below-threshold');
  assert.ok(v.missing.length > 0);
});

test('fallbackVerdict revises when same-organ competitor is close', () => {
  const wiki = [
    { id: 'A', name: 'alpha tumor', organ: 'breast', terms: ['x'] },
    { id: 'B', name: 'beta tumor', organ: 'breast', terms: ['x'] },
  ];
  const v = fallbackVerdict('alpha tumor beta tumor x', wiki, { tauRoute: 1, delta: 10 });
  assert.equal(v.verdict, 'revise');
  assert.equal(v.reason, 'organ-competitor');
  assert.match(v.reason, /competitor/);
});

test('fallbackVerdict uses strict tau and inclusive delta boundaries', () => {
  const tieSame = fallbackVerdict('alpha tumor and beta tumor of the breast', WIKI_CTRL, {
    tauRoute: 6,
    delta: 2,
  });
  assert.equal(tieSame.verdict, 'revise');
  assert.equal(scoreOf(tieSame, 'A'), 8);
  assert.equal(scoreOf(tieSame, 'B'), 8);
  const tieCross = fallbackVerdict(
    'alpha tumor of the breast and gamma sarcoma of soft tissue',
    WIKI_CTRL,
    { tauRoute: 6, delta: 2 },
  );
  assert.equal(tieCross.verdict, 'pass', 'cross-organ equal score is not a competitor');
  // top = 8: strict > means tau 8 fails, tau 7 passes
  assert.equal(
    fallbackVerdict('alpha tumor of the breast', WIKI_CTRL, { tauRoute: 8, delta: 2 }).verdict,
    'revise',
  );
  assert.equal(
    fallbackVerdict('alpha tumor of the breast', WIKI_CTRL, { tauRoute: 7, delta: 2 }).verdict,
    'pass',
  );
  // X=10 vs Y=8: delta 2 blocks (8 >= 10-2), delta 1 does not
  const deltaTwo = fallbackVerdict('x lesion of the breast with t1 t2 t3 t4 t5 t6', WIKI_DELTA, {
    delta: 2,
  });
  assert.equal(scoreOf(deltaTwo, 'X'), 10);
  assert.equal(scoreOf(deltaTwo, 'Y'), 8);
  assert.equal(deltaTwo.verdict, 'revise');
  const deltaOne = fallbackVerdict('x lesion of the breast with t1 t2 t3 t4 t5 t6', WIKI_DELTA, {
    delta: 1,
  });
  assert.equal(deltaOne.verdict, 'pass');
});

test('fallbackVerdict handles empty wiki', () => {
  const v = fallbackVerdict('anything', [], {});
  assert.equal(v.verdict, 'revise');
  assert.equal(v.reason, 'empty-wiki');
});

test('normalizeVerdict validates verdict field', () => {
  assert.throws(() => normalizeVerdict(null), TypeError);
  assert.throws(() => normalizeVerdict({ verdict: 'maybe' }), /invalid verdict/);
  const v = normalizeVerdict({ verdict: 'pass', supported: 'x' });
  assert.deepEqual(v.supported, ['x']);
  assert.equal(v.preferred, null);
});

test('buildJudgmentPrompt includes matched and differential cards', () => {
  const built = buildJudgmentPrompt('invasive ductal carcinoma of the breast', WIKI);
  assert.equal(built.matched.id, 'IDC');
  assert.equal(built.differentials.length, 1);
  assert.equal(built.differentials[0].id, 'ILC');
  assert.ok(built.prompt.includes('DRAFT DIAGNOSIS'));
  assert.ok(built.prompt.includes('DIFFERENTIAL CARDS'));
});

test('judge uses injected judge function and normalizes output', async () => {
  const v = await judge('invasive ductal carcinoma of the breast', WIKI, {
    judge: async () => ({ verdict: 'revise', missing: ['tubule formation'], preferred: 'IDC' }),
  });
  assert.equal(v.verdict, 'revise');
  assert.deepEqual(v.missing, ['tubule formation']);
  assert.equal(v.preferred, 'IDC');
});

test('judge falls back when no judge function provided', async () => {
  const v = await judge('invasive ductal carcinoma of the breast', WIKI, { tauRoute: 6, delta: 2 });
  assert.equal(v.verdict, 'pass');
});

test('normalizeVerdict keeps structured citations', () => {
  const v = normalizeVerdict({
    verdict: 'revise',
    missing: ['m'],
    citations: [
      { cardId: 'B', field: 'name', text: 'beta tumor' },
      'bare string is not a citation',
      { field: 'name' },
      null,
    ],
  });
  assert.deepEqual(v.citations, [{ cardId: 'B', field: 'name', text: 'beta tumor' }]);
  const empty = normalizeVerdict({ verdict: 'pass' });
  assert.deepEqual(empty.citations, []);
});

test('buildFeedback produces reexamine instruction on revise', () => {
  const fb = buildFeedback({ verdict: 'revise', missing: ['m1'], preferred: 'IDC' });
  assert.equal(fb.action, 'reexamine');
  assert.deepEqual(fb.missing, ['m1']);
  assert.ok(fb.instruction.includes('20x'));
  const none = buildFeedback({ verdict: 'pass' });
  assert.equal(none.action, 'none');
});

test('runJudgmentLoop stops at pass', async () => {
  const res = await runJudgmentLoop('invasive ductal carcinoma of the breast', WIKI, {
    tauRoute: 6,
    delta: 2,
    maxIterations: 3,
  });
  assert.equal(res.verdict.verdict, 'pass');
  assert.equal(res.iterations, 0);
  assert.equal(res.exhausted, false);
});

test('runJudgmentLoop revises then passes via reexamine', async () => {
  let calls = 0;
  const res = await runJudgmentLoop('vague tissue', WIKI, {
    tauRoute: 6,
    delta: 2,
    maxIterations: 3,
    reexamine: async (fb) => {
      calls += 1;
      assert.equal(fb.action, 'reexamine');
      return 'invasive ductal carcinoma of the breast';
    },
  });
  assert.equal(calls, 1);
  assert.equal(res.verdict.verdict, 'pass');
  assert.equal(res.iterations, 1);
  assert.equal(res.trace.length, 2);
});

test('runJudgmentLoop exhausts at maxIterations', async () => {
  const res = await runJudgmentLoop('vague tissue', WIKI, {
    tauRoute: 6,
    delta: 2,
    maxIterations: 1,
    reexamine: async () => 'still vague tissue',
  });
  assert.equal(res.verdict.verdict, 'revise');
  assert.equal(res.iterations, 1);
  assert.equal(res.exhausted, true);
});

test('runJudgmentLoop rejects negative maxIterations', async () => {
  await assert.rejects(
    () => runJudgmentLoop('x', WIKI, { maxIterations: -1 }),
    /maxIterations/,
  );
});

test('cosineSimilarity computes known values', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
  assert.throws(() => cosineSimilarity([1], [1, 2]), /length mismatch/);
  assert.throws(() => cosineSimilarity([], []), /empty vector/);
  assert.throws(() => cosineSimilarity([1, NaN], [1, 1]), TypeError);
});

test('outcomeSignal uses embed function', () => {
  const embed = (t) => (t.includes('ductal') ? [1, 0] : [0, 1]);
  assert.equal(outcomeSignal('ductal', 'ductal', embed), 1);
  assert.equal(outcomeSignal('ductal', 'lobular', embed), 0);
  assert.throws(() => outcomeSignal('a', 'b', null), TypeError);
});

test('creditAssignment computes controlled advantage', () => {
  const out = creditAssignment([
    { memoryId: 'm1', retrieved: true, outcome: 1 },
    { memoryId: 'm1', retrieved: true, outcome: 0.8 },
    { memoryId: 'm1', retrieved: false, outcome: 0.2 },
    { memoryId: 'm2', retrieved: true, outcome: 0.5 },
    { memoryId: 'm2', retrieved: false, outcome: 0.5 },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].memoryId, 'm1');
  assert.ok(Math.abs(out[0].advantage - 0.7) < 1e-9);
  assert.equal(out[1].memoryId, 'm2');
  assert.equal(out[1].advantage, 0);
  assert.throws(() => creditAssignment('x'), TypeError);
  assert.throws(() => creditAssignment([{ memoryId: 1, outcome: 1 }]), TypeError);
});

test('apply registers service and observes session events', () => {
  const provided = new Map();
  const handlers = new Map();
  const fakeCtx = {
    provide: (k, v) => provided.set(k, v),
    on: (evt, fn) => handlers.set(evt, fn),
  };
  const svc = apply(fakeCtx, { wiki: WIKI, tauRoute: 6, delta: 2 });
  assert.equal(provided.get('pathloopJudgment'), svc);
  assert.equal(svc.wikiSize(), 3);
  const handler = handlers.get('session/event');
  assert.equal(typeof handler, 'function');
  handler({ id: 's1' }, { type: 'step/start' });
  handler({ id: 's1' }, { type: 'pathloop-judgment/verdict', data: { verdict: 'revise' } });
  const st = svc.stats();
  assert.equal(st.totalEvents, 2);
  assert.equal(st.verdicts.revise, 1);
  assert.equal(svc.sessionStats('s1').events, 2);
  assert.equal(svc.sessionStats('missing'), null);
});

test('apply ships a usable default wiki for zero-config installs', async () => {
  const fakeCtx = { provide: () => {}, on: () => {} };
  const svc = apply(fakeCtx, {});
  assert.ok(svc.wikiSize() >= 2, 'zero-config install must ship a default wiki');
  const pass = await svc.judge('invasive ductal carcinoma of the breast with desmoplasia');
  assert.equal(pass.verdict, 'pass');
  assert.ok(pass.matched && pass.matched.id, 'pass verdict must name the matched card');
  assert.ok(pass.matched.score >= 8, `default wiki match must include name+organ, got ${pass.matched.score}`);
  const revise = await svc.judge('zzqx vrtq plmn');
  assert.equal(revise.verdict, 'revise');
  assert.ok(revise.missing.length > 0);
});

test('service call-level options override install config', async () => {
  const fakeCtx = { provide: () => {}, on: () => {} };
  const svc = apply(fakeCtx, { wiki: WIKI, tauRoute: 6, delta: 2 });
  // installed wiki would pass 'alpha tumor...' only via the controlled card, so
  // the override must be observable through scores and verdict.
  const strong = await svc.judge('alpha tumor of the breast with desmoplasia', { wiki: WIKI_CTRL });
  assert.equal(strong.verdict, 'pass');
  assert.equal(strong.matched.id, 'A');
  assert.equal(strong.matched.score, 9);
  assert.equal(scoreOf(strong, 'B'), 2);
  assert.equal(scoreOf(strong, 'C'), 0);
  // same text against the installed wiki is unrouteable (revise)
  const installed = await svc.judge('alpha tumor of the breast with desmoplasia');
  assert.equal(installed.verdict, 'revise');
  // tau override is strict
  const tau = await svc.judge('alpha tumor of the breast', { wiki: WIKI_CTRL, tauRoute: 8 });
  assert.equal(tau.verdict, 'revise');
  // delta override reaches the fallback through runLoop
  const loop = await svc.runLoop('x lesion of the breast with t1 t2 t3 t4 t5 t6', {
    wiki: WIKI_DELTA,
    delta: 1,
  });
  assert.equal(loop.verdict.verdict, 'pass');
  assert.equal(loop.verdict.matched.id, 'X');
});

test('service runLoop returns feedback, trace and exhaustion semantics', async () => {
  const fakeCtx = { provide: () => {}, on: () => {} };
  const svc = apply(fakeCtx, {});
  const feedbacks = [];
  const loop = await svc.runLoop('zzqx vrtq plmn', {
    wiki: WIKI_CTRL,
    maxIterations: 2,
    reexamine: async (fb) => {
      feedbacks.push(fb);
      return 'alpha tumor of the breast with desmoplasia';
    },
  });
  assert.equal(feedbacks.length, 1);
  assert.equal(feedbacks[0].action, 'reexamine');
  assert.ok(feedbacks[0].instruction.includes(String(feedbacks[0].missing[0])));
  assert.match(feedbacks[0].instruction, /20\s*[x×]/i);
  assert.equal(loop.iterations, 1);
  assert.equal(loop.verdict.verdict, 'pass');
  assert.equal(loop.verdict.matched.id, 'A');
  assert.equal(loop.trace.length, 2);
  assert.equal(loop.exhausted, false);

  const exhausted = await svc.runLoop('zzqx vrtq plmn', {
    wiki: WIKI_CTRL,
    maxIterations: 2,
    reexamine: async () => 'zzqx vrtq plmn',
  });
  assert.equal(exhausted.iterations, 2);
  assert.equal(exhausted.verdict.verdict, 'revise');
  assert.equal(exhausted.exhausted, true);
  await assert.rejects(
    () => svc.runLoop('zzqx vrtq plmn', { wiki: WIKI_CTRL, maxIterations: -1 }),
    /maxIterations/,
  );
});

test('service rejects invalid wiki and verdict inputs', async () => {
  const fakeCtx = { provide: () => {}, on: () => {} };
  const svc = apply(fakeCtx, {});
  await assert.rejects(
    () => svc.judge('x', { judge: async () => ({ verdict: 'maybe' }) }),
    /invalid|verdict/i,
  );
  await assert.rejects(() => svc.judge('x', { wiki: [{ id: 'broken' }] }), TypeError);
  await assert.rejects(
    () => svc.judge('x', { wiki: [{ id: 'dup', name: 'one' }, { id: 'dup', name: 'two' }] }),
    /duplicate/,
  );
  assert.throws(() => svc.route(null), TypeError);
  assert.ok(Array.isArray(svc.route('')));
});

test('apply rejects invalid wiki config', () => {
  const fakeCtx = { provide: () => {}, on: () => {} };
  assert.throws(() => apply(fakeCtx, { wiki: 'nope' }), TypeError);
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

// ---------- 真实 DSH Profile 运行时检查 ----------

export async function runtimeCheck(ctx, assert, info = {}) {
  const entryId = info.entryId ?? 'pathloop-judgment-feedback';
  const role = info.role ?? 'evaluationFeedback';
  assert.equal(role, 'evaluationFeedback', 'runtimeCheck expects evaluationFeedback role');

  // 1) 服务必须由真实宿主提供
  const svc = ctx.pathloopJudgment;
  assert.ok(svc, `service pathloopJudgment not provided for entry ${entryId}`);
  for (const method of [
    'judge',
    'runLoop',
    'buildFeedback',
    'outcomeSignal',
    'creditAssignment',
    'stats',
    'sessionStats',
    'wikiSize',
    'route',
  ]) {
    assert.equal(typeof svc[method], 'function', `service must expose ${method}()`);
  }

  // 2) 零配置安装（patch 不传 config）时默认知识库必须可路由
  assert.ok(
    svc.wikiSize() >= 2,
    `zero-config install must ship at least two default cards, got ${svc.wikiSize()}`,
  );
  const defaultStrong = await svc.judge(
    'invasive ductal carcinoma of the breast with desmoplasia',
  );
  assert.equal(defaultStrong.verdict, 'pass', JSON.stringify(defaultStrong));
  assert.ok(defaultStrong.matched && defaultStrong.matched.id, 'pass verdict must name a card');
  assert.ok(
    defaultStrong.matched.score >= 8,
    `default match must include name+organ, got ${defaultStrong.matched.score}`,
  );
  const defaultVague = await svc.judge('zzqx vrtq plmn');
  assert.equal(defaultVague.verdict, 'revise');
  assert.ok(defaultVague.missing.length > 0);

  // 3) 真实会话：创建并发布原生事件，验证插件观察链路
  const before = svc.stats().totalEvents;
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session must be created');
  const sessionId = String(session.id ?? session.sessionId ?? '');
  assert.ok(sessionId, 'session must have an id');
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  const observed = svc.sessionStats(sessionId);
  assert.ok(observed, `plugin must observe real session ${sessionId}`);
  assert.equal(observed.events, 2, `expected exactly 2 observed events, got ${observed.events}`);
  assert.ok(svc.stats().totalEvents - before >= 2);
  assert.equal(svc.sessionStats('pathloop-missing-session'), null);

  // 4) 调用级 wiki/threshold 覆盖：受控知识库与手算分数
  const strong = await svc.judge('alpha tumor of the breast with desmoplasia', {
    wiki: WIKI_CTRL,
  });
  assert.equal(strong.verdict, 'pass');
  assert.equal(strong.matched.id, 'A');
  assert.equal(strong.matched.score, 9, `A = 6+2+1 = 9, got ${strong.matched.score}`);
  assert.equal(scoreOf(strong, 'B'), 2);
  assert.equal(scoreOf(strong, 'C'), 0);
  assert.equal(
    (await svc.judge('alpha tumor of the breast', { wiki: WIKI_CTRL, tauRoute: 8 })).verdict,
    'revise',
  );
  assert.equal(
    (await svc.judge('alpha tumor of the breast', { wiki: WIKI_CTRL, tauRoute: 7 })).verdict,
    'pass',
  );
  const tieSame = await svc.judge('alpha tumor and beta tumor of the breast', {
    wiki: WIKI_CTRL,
  });
  assert.equal(tieSame.verdict, 'revise');
  assert.match(String(tieSame.reason), /competitor|竞争/i);
  const tieCross = await svc.judge(
    'alpha tumor of the breast and gamma sarcoma of soft tissue',
    { wiki: WIKI_CTRL },
  );
  assert.equal(tieCross.verdict, 'pass');

  // 5) 注入裁决函数：提示词包含原描述 + 匹配卡 + 鉴别卡
  let seenPrompt = null;
  const modelVerdict = await svc.judge('alpha tumor of the breast with desmoplasia', {
    wiki: WIKI_CTRL,
    judge: async (prompt) => {
      seenPrompt = String(prompt);
      return {
        verdict: 'revise',
        supported: ['alpha tumor'],
        missing: ['tubule formation'],
        preferred: 'beta tumor',
        diff: ['B'],
        corrected: 'alpha tumor with tubule formation',
        citations: [{ cardId: 'B', field: 'name', text: 'beta tumor' }],
      };
    },
  });
  assert.ok(typeof seenPrompt === 'string');
  assert.match(seenPrompt, /DRAFT DIAGNOSIS/);
  assert.match(seenPrompt, /MATCHED CARD/);
  assert.match(seenPrompt, /alpha tumor/);
  assert.match(seenPrompt, /DIFFERENTIAL CARDS/);
  assert.match(seenPrompt, /beta tumor/);
  assert.match(seenPrompt, /desmoplasia/);
  assert.equal(modelVerdict.verdict, 'revise');
  assert.deepEqual(modelVerdict.missing, ['tubule formation']);
  assert.equal(modelVerdict.preferred, 'beta tumor');
  assert.equal(modelVerdict.corrected, 'alpha tumor with tubule formation');
  assert.deepEqual(modelVerdict.supported, ['alpha tumor']);
  assert.equal(modelVerdict.citations[0].cardId, 'B');

  // 6) 拒绝/缺失输入路径
  await assert.rejects(
    () => svc.judge('x', { judge: async () => ({ verdict: 'bogus' }) }),
    /invalid|verdict/i,
  );
  await assert.rejects(() => svc.judge('x', { wiki: [{ id: 'broken' }] }), TypeError);
  assert.throws(() => svc.route(null), TypeError);
  assert.ok(Array.isArray(svc.route('')));

  // 7) 闭环：revise 后经 reexamine 达到 pass
  const feedbacks = [];
  const loop = await svc.runLoop('zzqx vrtq plmn', {
    wiki: WIKI_CTRL,
    maxIterations: 2,
    reexamine: async (fb) => {
      feedbacks.push(fb);
      return 'alpha tumor of the breast with desmoplasia';
    },
  });
  assert.equal(feedbacks.length, 1);
  assert.equal(feedbacks[0].action, 'reexamine');
  assert.ok(feedbacks[0].instruction.includes(String(feedbacks[0].missing[0])));
  assert.match(feedbacks[0].instruction, /20\s*[x×]/i);
  assert.equal(loop.iterations, 1);
  assert.equal(loop.verdict.verdict, 'pass');
  assert.equal(loop.verdict.matched.id, 'A');
  assert.equal(loop.trace.length, 2);
  assert.equal(loop.exhausted, false);

  const exhausted = await svc.runLoop('zzqx vrtq plmn', {
    wiki: WIKI_CTRL,
    maxIterations: 1,
    reexamine: async () => 'zzqx vrtq plmn',
  });
  assert.equal(exhausted.iterations, 1);
  assert.equal(exhausted.verdict.verdict, 'revise');
  assert.equal(exhausted.exhausted, true);
  await assert.rejects(
    () => svc.runLoop('zzqx vrtq plmn', { wiki: WIKI_CTRL, maxIterations: -1 }),
    /maxIterations/,
  );

  // 8) 结果信号与信用分配在真实服务上可用
  const embed = (t) => (t.includes('alpha') ? [1, 0] : [0, 1]);
  assert.equal(svc.outcomeSignal('alpha tumor', 'alpha lesion', embed), 1);
  assert.equal(svc.outcomeSignal('alpha tumor', 'beta tumor', embed), 0);
  assert.throws(() => svc.outcomeSignal('alpha', 'beta', null), TypeError);
  const credit = svc.creditAssignment([
    { memoryId: 'm1', retrieved: true, outcome: 1 },
    { memoryId: 'm1', retrieved: true, outcome: 0.8 },
    { memoryId: 'm1', retrieved: true, outcome: 0.6 },
    { memoryId: 'm1', retrieved: false, outcome: 0.2 },
    { memoryId: 'm1', retrieved: false, outcome: 0.4 },
    { memoryId: 'm2', retrieved: true, outcome: 0.5 },
    { memoryId: 'm2', retrieved: false, outcome: 0.5 },
  ]);
  assert.ok(Math.abs(credit[0].advantage - 0.5) < 1e-9);
  assert.equal(credit[0].retrievedCount, 3);
  assert.equal(credit[0].notRetrievedCount, 2);
  assert.equal(credit[1].advantage, 0);

  // 9) 会话统计持续增长
  const after = svc.stats().totalEvents;
  assert.ok(after >= before, 'event counter must be monotonic');
  return { entryId, role, observedEvents: after, verdicts: svc.stats().verdicts };
}