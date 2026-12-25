// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import {
  name, inject, resolveConfig, createMemory, tokenize, computeRelevance,
  classfyItem, extractLabeledFacts, gateCandidate, applyInduction, retrieveMemory,
  buildMemorySection, redactText
} from './index.mjs';
test('positive', () => {
  const cfg = resolveConfig({
    sharedL0: ['安全规则-甲'],
    sharedL1: ['工具索引-乙'],
    sensitivePatterns: ['secret-[0-9]+']
  });
  const episode = {
    id: 'ep-pos',
    query: '晚餐计划 mealplan',
    userText: '偏好：不吃辣',
    replyText: '已给出晚餐建议',
    facts: [
      { key: 'pref:no-spicy-food', kind: 'pref', value: 'no spicy food', trust: 0.9 },
      { key: 'alergy', value: 'peanuts', visibility: 'private' }
    ],
    reusable: [
      { id: 'mealplan-proc', title: '晚餐调整流程', steps: ['检查偏好', '生成晚餐变体'], verified: true, trust: 0.92, conditions: ['late mealplan'] }
    ],
    events: [{ id: 'ev-feedback', summary: 'mealplan 反馈良好', kind: 'feedback' }],
    timestamp: 1000
  };
  const out = applyInduction(createMemory(cfg), episode, cfg, 1000);
  assert.ok(out.result.classified.L2 >= 2, 'L2 should retain statement facts');
  assert.ok(out.result.classified.L3Admitted === 1, 'gate should admit the verified procedure');
  assert.ok(out.memory.L3.length === 1 && out.memory.L3[0].id === 'mealplan-proc', 'L3 procedure should be stored by id');
  assert.ok(out.memory.L2.some(f => f.key === 'alergy' && f.value === 'peanuts'), 'L2 allergy fact should be stored');
  assert.ok(out.memory.L4.some(e => e.summary.includes('反馈良好')), 'L4 event trace should be stored');
  const section = buildMemorySection(out.memory, 'mealplan spicy', cfg);
  assert.ok(section.includes('no spicy food'), 'assembled context should include relevant L2 fact');
  assert.ok(section.includes('晚餐调整流程'), 'assembled context should include admitted L3 reusable');
  assert.ok(section.includes('L0 共享行为与安全规则'), 'shared L0 should be fixed-loaded');
  const picked = retrieveMemory(out.memory, 'peanuts', cfg);
  assert.ok(picked.facts.length === 1 && picked.facts[0].key === 'alergy', 'selective retrieval should return the matching fact only');
});
test('negative', () => {
  const cfg = resolveConfig({ sensitivePatterns: ['secret-[0-9]+'] });
  const skipped = applyInduction(createMemory(cfg), {
    id: 'ep-neg-skip',
    excludeFromWriteback: true,
    query: 'baseline should not persist',
    facts: [{ key: 'preference', value: 'negative-should-not-appear' }],
    reusable: [{ id: 'neg-proc', title: 'neg procedure', steps: ['x'], trust: 0.99 }],
    events: [{ summary: 'negative event' }]
  }, cfg, 2000);
  assert.ok(skipped.result.skipped === true, 'excluded episode should be skipped');
  assert.ok(skipped.memory.L2.length === 0 && skipped.memory.L3.length === 0 && skipped.memory.L4.length === 0, 'excluded episode should not write layers');
  const filtered = applyInduction(skipped.memory, {
    id: 'ep-neg-filter',
    facts: [{ key: 'secret-note', value: 'secret-123 blocker', sensitive: true }],
    reusable: [{ id: 'bad-proc', title: 'bad', steps: ['a'], contradicted: true, trust: 0.99 }],
    events: [{ summary: 'secret-456 trace', sensitive: true }]
  }, cfg, 2001);
  assert.ok(filtered.memory.L2.length === 0 && filtered.memory.L3.length === 0 && filtered.memory.L4.length === 0, 'sensitive or rejected items should not be stored');
  assert.ok(filtered.result.classified.L3Rejected === 1, 'contradicted procedure should be rejected by gate');
  const section = buildMemorySection(filtered.memory, 'anything', cfg);
  assert.ok(!section.includes('negative-should-not-appear'), 'preference from skipped episode must not appear');
  assert.ok(!section.includes('secret-123') && !section.includes('secret-456'), 'sensitive content must not leak into context');
  assert.ok(section.includes('无与当前任务相关的已存记忆'), 'empty memory baseline should render no matching memory');
});
test('tokenize and relevance', () => {
  const tokens = tokenize('No-Spicy FOOD 晚餐时间');
  assert.ok(tokens.includes('no') && tokens.includes('spicy') && tokens.includes('food'), 'latin tokens should be normalized');
  assert.ok(tokens.includes('晚餐') && tokens.includes('时间'), 'CJK bigrams should be emitted');
  assert.ok(computeRelevance(['spicy'], ['no spicy food']) === 1, 'relevance should count overlap');
  assert.ok(computeRelevance(['finance'], ['no spicy food']) === 0, 'unrelated text should score zero');
  assert.ok(name === 'healthjev-context-memory' && inject.includes('systemPrompt'), 'plugin metadata should be stable');
});
test('classification and gate', () => {
  const cfg = resolveConfig({ gateMinTrust: 0.8, sharedL0: ['rule'], sharedL1: ['tool'] });
  assert.ok(classfyItem({ key: 'k', value: 'v' }, cfg) === 'L2', 'key-value item is L2');
  assert.ok(classfyItem({ title: 'p', steps: ['a'] }, cfg) === 'L3', 'steps item is L3');
  assert.ok(classfyItem({ summary: 's' }, cfg) === 'L4', 'summary item is L4');
  assert.ok(classfyItem({ key: 'k', value: 'v', sensitive: true }, cfg) === 'exclude', 'sensitive item is excluded');
  const added = gateCandidate({ id: 'p1', title: 'P1', steps: ['s1', 's2'], trust: 0.9, verified: true }, [], cfg);
  assert.ok(added.admitted === true && added.action === 'add', 'valid candidate should be admitted');
  const rev = gateCandidate({ id: 'p1', title: 'P1', steps: ['s3'], trust: 0.9 }, [{ id: 'p1', title: 'P1', steps: ['s1'] }], cfg);
  assert.ok(rev.admitted === true && rev.action === 'revise', 'same id should revise');
  const low = gateCandidate({ id: 'p2', title: 'P2', steps: ['s'], trust: 0.2 }, [], cfg);
  assert.ok(low.admitted === false && low.reason === 'low_trust', 'low trust should be rejected');
  const bad = gateCandidate({ id: 'p3', title: 'P3', steps: ['s'], contradicted: true, trust: 0.99 }, [], cfg);
  assert.ok(bad.admitted === false && bad.reason === 'rejected', 'contradicted lesson should be rejected');
  const sens = gateCandidate({ id: 'p4', title: 'P4', steps: ['s'], sensitive: true, trust: 0.99 }, [], cfg);
  assert.ok(sens.admitted === false && sens.reason === 'sensitive', 'sensitive lesson should be rejected');
  const induced = applyInduction(createMemory(cfg), { id: 'ep-l0', facts: [{ key: 'rule', value: 'x', layer: 'L0' }] }, cfg, 10);
  assert.ok(induced.result.classified.L0L1 === 1 && induced.memory.L0.length === 1 && induced.memory.L0[0] === 'rule', 'L0-L1 should not be modified by induction');
});
test('fact upsert and retract', () => {
  const cfg = resolveConfig({});
  let out = applyInduction(createMemory(cfg), { id: 'e1', facts: [{ key: 'medication', value: 'aspirin', trust: 0.7 }] }, cfg, 100);
  assert.ok(out.memory.L2.length === 1 && out.memory.L2[0].value === 'aspirin', 'new fact should be added');
  out = applyInduction(out.memory, { id: 'e2', facts: [{ key: 'medication', value: 'metformin', trust: 0.8 }] }, cfg, 200);
  assert.ok(out.memory.L2.length === 1, 'same key should not duplicate');
  assert.ok(out.memory.L2[0].value === 'metformin' && out.memory.L2[0].version === 2, 'latest value should replace old value');
  assert.ok(out.memory.L2[0].support === 2, 'support should increase');
  out = applyInduction(out.memory, { id: 'e3', facts: [{ key: 'new-alergy', value: 'penicillin', replaces: 'medication' }] }, cfg, 300);
  assert.ok(!out.memory.L2.some(f => f.key === 'medication'), 'replaced fact should be removed');
  assert.ok(out.memory.L2.some(f => f.key === 'new-alergy'), 'replacement fact should be added');
  out = applyInduction(out.memory, { id: 'e4', retractFacts: ['new-alergy'] }, cfg, 400);
  assert.ok(out.memory.L2.length === 0, 'retracted fact should be dropped');
});
test('sensitive expiry and redaction', () => {
  const cfg = resolveConfig({ sensitivePatterns: ['secret-[0-9]+'], redaction: '[X]' });
  assert.ok(redactText('token secret-123 token', cfg) === 'token [X] token', 'redaction should replace matched text');
  let out = applyInduction(createMemory(cfg), {
    id: 's1',
    facts: [
      { key: 'preference', value: 'secret-999' },
      { key: 'routine', value: 'walk', validUntil: 500 }
    ],
    events: [{ summary: 'call secret-777' }]
  }, cfg, 1000);
  assert.ok(out.memory.L2.length === 0, 'sensitive and expired facts should be excluded');
  assert.ok(out.memory.L4.length === 0, 'sensitive event should be excluded');
  out = applyInduction(out.memory, { id: 's2', events: [{ id: 'plain', summary: 'plain event trace' }] }, cfg, 1001);
  assert.ok(out.memory.L4.length === 1 && out.memory.L4[0].summary === 'plain event trace', 'plain event should be retained');
  const redacted = applyInduction(createMemory(cfg), { id: 's3', query: 'call secret-123' }, cfg, 1002);
  assert.ok(redacted.memory.L4.length === 1 && redacted.memory.L4[0].summary.includes('[X]') && !redacted.memory.L4[0].summary.includes('secret-123'), 'automatic episode summary should be redacted');
});
test('labeled facts and bounded retrieval', () => {
  const cfg = resolveConfig({ maxRetrievedFacts: 2, maxRetrievedEpisodes: 1 });
  const text = ['偏好：不吃辣', '用药: aspiriin'].join(String.fromCharCode(10));
  const facts = extractLabeledFacts(text, cfg);
  assert.ok(facts.length === 2, 'two labeled facts should be extracted');
  assert.ok(facts.some(f => f.kind === '偏好' && f.value === '不吃辣'), 'Chinese preference label should be extracted');
  assert.ok(facts.some(f => f.kind === '用药' && f.value === 'aspiriin'), 'medication label should be extracted');
  const out = applyInduction(createMemory(cfg), {
    id: 'r1',
    facts: [
      { key: 'food', value: 'mealplan weekly', kind: 'pref' },
      { key: 'finance', value: 'budget report', kind: 'goal' }
    ],
    reusable: [{ id: 'p-food', title: 'mealplan procedure', steps: ['pick mealplan'], verified: true }],
    events: [{ id: 'ev-food', summary: 'mealplan feedback' }]
  }, cfg, 1000);
  const r1 = retrieveMemory(out.memory, 'mealplan', cfg);
  assert.ok(r1.facts.length === 1 && r1.facts[0].key === 'food', 'task-relevant fact should be selected');
  assert.ok(r1.reusable.length === 1 && r1.reusable[0].id === 'p-food', 'task-relevant reusable should be selected');
  assert.ok(r1.episodes.length === 1 && r1.episodes[0].id === 'ev-food', 'task-relevant trace should be selected');
  const r2 = retrieveMemory(out.memory, 'finance', cfg);
  assert.ok(r2.facts.length === 1 && r2.facts[0].key === 'finance', 'finance query should select finance fact');
  assert.ok(r2.reusable.length === 0, 'unrelated reusable should be omitted');
  const r3 = retrieveMemory(out.memory, '', cfg);
  assert.ok(r3.facts.length === 2, 'empty query should return bounded recent facts');
});
test('prompt bounds', () => {
  const cfg = resolveConfig({ maxPromptChars: 120 });
  const out = applyInduction(createMemory(cfg), { id: 'b1', facts: [{ key: 'k', value: 'x'.repeat(500) }] }, cfg, 1);
  const section = buildMemorySection(out.memory, 'k', cfg);
  assert.ok(section.length <= 120, 'prompt section should respect maxPromptChars');
});
function collectText(value, depth = 0, seen = new Set()) {
  if (depth > 8 || value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return '';
  if (seen.has(value)) return '';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => collectText(item, depth + 1, seen)).filter(Boolean).join(String.fromCharCode(10));
  const parts = [];
  for (const key of ['text', 'content', 'sections', 'contexts', 'variables', 'tools', 'message', 'value']) {
    if (key in value) parts.push(collectText(value[key], depth + 1, seen));
  }
  if (parts.length === 0) {
    for (const item of Object.values(value)) parts.push(collectText(item, depth + 1, seen));
  }
  return parts.filter(Boolean).join(String.fromCharCode(10));
}
function getCtxmemService(ctx) {
  try { const svc = ctx.reflect.get('ctxmemService'); if (svc) return svc; } catch (_err) {}
  try { if (ctx.ctxmemService) return ctx.ctxmemService; } catch (_err) {}
  return null;
}
export async function runtimeCheck(ctx, assert) {
  const check = (condition, message) => {
    const pass = Boolean(condition);
    if (assert && typeof assert.ok === 'function') {
      assert.ok(pass, message);
      if (!pass) throw new Error(message);
      return;
    }
    if (typeof assert === 'function') {
      assert(pass, message);
      if (!pass) throw new Error(message);
      return;
    }
    if (!pass) throw new Error(message);
  };
  const svc = getCtxmemService(ctx);
  check(svc && typeof svc.recordEpisode === 'function' && typeof svc.activateSession === 'function', 'ctxmemService is not mounted');
  const seed = 'ctxmem-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const positiveSession = seed + '-positive';
  const negativeSession = seed + '-negative';
  const factToken = seed + '-NO-SPICY-FOOD';
  const reusableTitle = seed + ' mealplan adaptation';
  const reusableId = seed + '-reusable';
  try {
    svc.resetSession(positiveSession);
    svc.resetSession(negativeSession);
    svc.activateSession(positiveSession);
    const induction = svc.recordEpisode(positiveSession, {
      id: 'episode:' + seed,
      query: 'mealplan planning ' + factToken,
      userText: '偏好：' + factToken,
      replyText: 'suggested mealplan options',
      facts: [{ key: 'pref:spicy', value: factToken, kind: 'pref', trust: 0.92 }],
      reusable: [{ id: reusableId, title: reusableTitle, steps: ['check ' + factToken, 'choose mealplan'], verified: true, trust: 0.94, conditions: ['late mealplan'] }],
      events: [{ id: seed + '-event', summary: 'mealplan feedback ' + seed, kind: 'feedback' }],
      timestamp: Date.now()
    });
    check(induction && induction.classified && induction.classified.L2 >= 1, 'induction did not update L2');
    check(induction.classified.L3Admitted === 1, 'gate did not admit the verified reusable');
    check(induction.classified.L4 >= 1, 'induction did not write L4');
    const assembledPositive = await ctx.systemPrompt.assemble({});
    const positiveText = collectText(assembledPositive);
    check(positiveText.includes(factToken), 'assembled system promp does not include the induced L2 fact');
    check(positiveText.includes(reusableTitle), 'assembled system promp does not include the admitted L3 reusable');
    svc.activateSession(negativeSession);
    const assembledNegative = await ctx.systemPrompt.assemble({});
    const negativeText = collectText(assembledNegative);
    check(!negativeText.includes(factToken), 'memory leaked into another session');
    check(!negativeText.includes(reusableTitle), 'reusable leaked into another session');
    check(negativeText.includes('无与当前任务相关的已存记忆'), 'empty session did not render the empty-memory baseline');
    const picked = svc.retrieve(positiveSession, factToken);
    check(picked && Array.isArray(picked.facts) && picked.facts.some(item => item.key === 'pref:spicy'), 'service retrieval did not return the induced fact');
    svc.activateSession(positiveSession);
    const assembledAgain = await ctx.systemPrompt.assemble({});
    check(collectText(assembledAgain).includes(factToken), 'induced memory did not persist across assemblies');
  } finally {
    try { svc.resetSession(positiveSession); } catch (_err) {}
    try { svc.resetSession(negativeSession); } catch (_err) {}
    try { svc.activateSession(null); } catch (_err) {}
  }
}
