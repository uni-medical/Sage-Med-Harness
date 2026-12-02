// LOCKED: false
// LOCKED: false
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {__internals} from './index.mjs';

const {
  SERVICE_KEY,
  STATEMENT_TYPES,
  validateStatement,
  validateEvaluation,
  rubricFor,
  extractCandidateStatements,
  sessionEventText,
  createReviewStore,
} = __internals;

const PROBE_TIMEOUT_MS = 20000;

function assistantText(statements) {
  return '分析：候选陈述如下。\n```json\n' + JSON.stringify({statements}) + '\n```';
}

function blockStatements() {
  return [
    {id: 'native-da-1', text: 'Hypothermia increased nucleotide salvage flux in the analysed dataset.', type: 'data_analysis'},
    {id: 'native-in-1', text: 'The salvage shift is an inference about a temperature-dependent program.', type: 'interpretation'},
    {id: 'native-bad-1', text: 'This salvage program is the most important discovery in the field.', type: 'opinion'},
  ];
}

/** 数据：真实 Profile 的 LLM 注册表；算法：确定性文本响应，覆盖一次真实 Agent 回合所需的最小适配器契约。 */
function deterministicAdapter(text, requestLog) {
  const adapter = {
    providerInfo(provider) {
      return {id: provider, name: provider};
    },
    providerRetryPolicy() {
      return undefined;
    },
    imageRequestPricing() {
      return undefined;
    },
    imageRequestTarget() {
      return undefined;
    },
    listModels() {
      return Promise.resolve([]);
    },
    async prepareCall(provider, model) {
      return {model: {provider, id: model, name: model}, stream: (options) => adapter.stream(options)};
    },
    async *stream(options) {
      requestLog.push(options);
      yield {type: 'block-start', index: 0, blockType: 'text'};
      yield {type: 'text-delta', index: 0, text};
      yield {type: 'block-end', index: 0, block: {type: 'text', text}};
      yield {type: 'finish', reason: {kind: 'stop'}};
    },
  };
  return adapter;
}

async function withTimeout(promise, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' did not settle within ' + PROBE_TIMEOUT_MS + 'ms')), PROBE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('validateStatement accepts known types and rejects malformed input', () => {
  const ok = validateStatement({id: ' s1 ', text: ' A claim. ', type: 'Data_Analysis'});
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, {id: 's1', text: 'A claim.', type: 'data_analysis'});
  assert.equal(validateStatement({id: 'x', text: 'claim', type: 'opinion'}).ok, false);
  assert.equal(validateStatement({id: '', text: 'claim', type: 'literature'}).ok, false);
  assert.equal(validateStatement({id: 'x', text: '   ', type: 'interpretation'}).ok, false);
  assert.equal(validateStatement(null).ok, false);
});

test('validateEvaluation normalizes verdicts and requires explanations', () => {
  const ok = validateEvaluation({statementId: 's1', verdict: ' refuted ', explanation: 'Not reproducible.'});
  assert.equal(ok.ok, true);
  assert.equal(ok.value.verdict, 'REFUTED');
  assert.equal(ok.value.evidence, null);
  assert.equal(validateEvaluation({statementId: 's1', verdict: 'MAYBE', explanation: 'x'}).ok, false);
  assert.equal(validateEvaluation({statementId: 's1', verdict: 'SUPPORTED', explanation: '  '}).ok, false);
  assert.equal(validateEvaluation({statementId: 's1', verdict: 'SUPPORTED', explanation: 'x', evidence: ' '}).ok, false);
});

test('rubricFor dispatches distinct type-specific instructions', () => {
  const seen = new Set();
  for (const type of STATEMENT_TYPES) {
    const rubric = rubricFor(type);
    assert.equal(typeof rubric.instructions, 'string');
    assert.ok(rubric.instructions.trim().length >= 40);
    seen.add(rubric.instructions.trim());
  }
  assert.equal(seen.size, STATEMENT_TYPES.length);
  assert.match(rubricFor('data_analysis').instructions, /code|analysis|replicat/i);
  assert.match(rubricFor('literature').instructions, /literature|paper|source/i);
  assert.match(rubricFor('interpretation').instructions, /context|infer|report/i);
  assert.equal(rubricFor('opinion'), null);
});

test('store registers statements and rejects duplicate ids and duplicate text', () => {
  const store = createReviewStore();
  assert.equal(store.summary().overall.total, 0);
  assert.equal(store.addStatement({id: 'a', text: 'Claim A.', type: 'data_analysis'}).ok, true);
  assert.equal(store.addStatement({id: 'a', text: 'Claim A extended.', type: 'data_analysis'}).ok, false);
  assert.equal(store.addStatement({id: 'b', text: 'Claim A.', type: 'literature'}).ok, false);
  assert.equal(store.addStatement({id: 'c', text: 'Claim C.', type: 'literature'}).ok, true);
  assert.deepEqual(store.listStatements().map((s) => s.id), ['a', 'c']);
  assert.equal(store.getStatement('c').text, 'Claim C.');
  assert.equal(store.getStatement('missing'), null);
});

test('store requires evidence only for decided data_analysis claims', () => {
  const store = createReviewStore();
  store.addStatement({id: 'd1', text: 'Hypothermia raises IMP.', type: 'data_analysis'});
  store.addStatement({id: 'i1', text: 'The shift is temperature driven.', type: 'interpretation'});
  assert.equal(store.submitEvaluation({statementId: 'd1', verdict: 'SUPPORTED', explanation: 'Replicated.'}).ok, false);
  assert.equal(store.submitEvaluation({statementId: 'd1', verdict: 'UNSURE', explanation: 'No flux data.'}).ok, true);
  assert.equal(store.submitEvaluation({statementId: 'i1', verdict: 'REFUTED', explanation: 'Context does not exclude activation.'}).ok, true);
  assert.equal(store.submitEvaluation({statementId: 'missing', verdict: 'SUPPORTED', explanation: 'x'}).ok, false);
  assert.equal(store.listEvaluations().length, 2);
});

test('store computes per-type accuracy with UNSURE excluded from the denominator', () => {
  const store = createReviewStore();
  const statements = [
    {id: 'rt-d1', text: 'Hypothermia increases IMP relative to normothermia.', type: 'data_analysis'},
    {id: 'rt-d2', text: 'Pyrimidine salvage products increase under hypothermia.', type: 'data_analysis'},
    {id: 'rt-d3', text: 'Nucleotide pools are preserved by salvage flux.', type: 'data_analysis'},
    {id: 'rt-l1', text: 'Nucleotide salvage is an energy-efficient strategy during hypoxia.', type: 'literature'},
    {id: 'rt-l2', text: 'Carnosine chelates transition metals at the bilayer.', type: 'literature'},
    {id: 'rt-i1', text: 'The salvage shift reflects temperature, not chemogenetic activation.', type: 'interpretation'},
  ];
  for (const statement of statements) assert.equal(store.addStatement(statement).ok, true);
  assert.equal(store.submitEvaluation({statementId: 'rt-d1', verdict: 'SUPPORTED', explanation: 'Reproduced.', evidence: 'notebook:rt-d1.ipynb'}).ok, true);
  assert.equal(store.submitEvaluation({statementId: 'rt-d2', verdict: 'REFUTED', explanation: 'Not reproduced.', evidence: 'notebook:rt-d2.ipynb'}).ok, true);
  assert.equal(store.submitEvaluation({statementId: 'rt-d3', verdict: 'UNSURE', explanation: 'No flux measurements.'}).ok, true);
  assert.equal(store.submitEvaluation({statementId: 'rt-l1', verdict: 'SUPPORTED', explanation: 'Primary literature agrees.', evidence: 'doi:10.1152/ajpcell.00001'}).ok, true);

  const summary = store.summary();
  assert.equal(summary.perType.data_analysis.evaluated, 3);
  assert.equal(summary.perType.data_analysis.unsure, 1);
  assert.equal(summary.perType.data_analysis.accuracy, 0.5);
  assert.equal(summary.perType.data_analysis.coverage, 1);
  assert.equal(summary.perType.literature.accuracy, 1);
  assert.equal(summary.perType.literature.coverage, 0.5);
  assert.equal(summary.perType.interpretation.accuracy, null);
  assert.equal(summary.overall.accuracy, 2 / 3);
  assert.equal(summary.overall.coverage, 4 / 6);
});

test('store renders a structured report matching its summary', () => {
  const store = createReviewStore();
  store.addStatement({id: 'd1', text: 'Hypothermia increases IMP.', type: 'data_analysis'});
  store.addStatement({id: 'd2', text: 'Salvage products increase.', type: 'data_analysis'});
  store.addStatement({id: 'l1', text: 'Salvage is energy efficient.', type: 'literature'});
  store.submitEvaluation({statementId: 'd1', verdict: 'SUPPORTED', explanation: 'Reproduced.', evidence: 'notebook:d1.ipynb'});
  store.submitEvaluation({statementId: 'd2', verdict: 'REFUTED', explanation: 'Not reproduced.', evidence: 'notebook:d2.ipynb'});

  const report = store.report();
  assert.equal(typeof report, 'string');
  for (const type of STATEMENT_TYPES) assert.ok(report.includes(type));
  assert.match(report, /unsure/i);
  assert.match(report, /(^|[^0-9])0?\.5([^0-9]|$)|50(\.0+)?\s*%/);
  assert.ok(/total=2/.test(report) && /total=1/.test(report));
});

test('extractCandidateStatements reads fenced json blocks and drops unknown types', () => {
  const candidates = extractCandidateStatements(assistantText(blockStatements()));
  assert.equal(candidates.length, 2);
  assert.deepEqual(candidates.map((c) => c.id), ['native-da-1', 'native-in-1']);
  assert.equal(candidates[0].type, 'data_analysis');
  assert.equal(candidates[1].type, 'interpretation');
});

test('extractCandidateStatements derives stable ids and ignores prose without blocks', () => {
  const text = assistantText([{text: 'A claim without an id.', type: 'literature'}]);
  const first = extractCandidateStatements(text);
  const second = extractCandidateStatements(text);
  assert.equal(first.length, 1);
  assert.equal(first[0].id, second[0].id);
  assert.match(first[0].id, /^auto-li-[0-9a-f]{8}$/);
  assert.deepEqual(extractCandidateStatements('No structured candidates here.'), []);
});

test('sessionEventText reads assistant message text only', () => {
  const assistant = {type: 'assistant/message', data: {turn: 1, step: 1, message: {content: [{type: 'text', text: 'hello'}]}}};
  const user = {type: 'user/message', data: {content: [{type: 'text', text: 'hello'}]}};
  assert.equal(sessionEventText(assistant), 'hello');
  assert.equal(sessionEventText(user), '');
  assert.equal(sessionEventText(null), '');
});

/**
 * 原生契约：在已安装的真实 DSH Profile 中读取插件服务，并用一次真实 Agent 回合验证
 * assistant 输出 → 候选陈述登记 → 人工结论汇总的机制；不伪造 ctx，不自动判定。
 */
export async function runtimeCheck(ctx, assertCheck) {
  assertCheck.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the installed DSH context');
  assertCheck.equal(typeof ctx.reflect?.get, 'function', 'runtimeCheck must run inside a real DSH context');
  const service = ctx.reflect.get(SERVICE_KEY);
  assertCheck.ok(service && typeof service === 'object', 'plugin must provide "' + SERVICE_KEY + '" through ctx.provide');
  for (const method of ['addStatement', 'submitEvaluation', 'getStatement', 'listStatements', 'listEvaluations', 'rubricFor', 'summary', 'report']) {
    assertCheck.equal(typeof service[method], 'function', 'service must expose ' + method + '()');
  }

  const baseline = service.summary();
  assertCheck.equal(baseline.overall.total, 0, 'a fresh Profile must start without registered statements');
  assertCheck.equal(service.listStatements().length, 0, 'a fresh Profile must start without pending statements');
  assertCheck.equal(service.submitEvaluation({statementId: 'nope', verdict: 'SUPPORTED', explanation: 'x'}).ok, false, 'unknown statements must be rejected');
  assertCheck.equal(service.addStatement({id: 'native-bad', text: 'claim', type: 'opinion'}).ok, false, 'unknown statement types must be rejected');
  assertCheck.equal(service.listStatements().length, 0, 'rejected statements must not change the pending set');

  const rubrics = STATEMENT_TYPES.map((type) => rubricFor(type).instructions.trim());
  assertCheck.equal(new Set(rubrics).size, STATEMENT_TYPES.length, 'each statement type must get its own rubric');

  const provider = 'kosmos-runtime-check-' + globalThis.crypto.randomUUID();
  const requestLog = [];
  const registration = ctx.llm.registerAdapter([provider], deterministicAdapter(assistantText(blockStatements()), requestLog));
  let handle;
  try {
    handle = await ctx.agents.create({
      sessionId: globalThis.crypto.randomUUID(),
      meta: {cwd: process.cwd()},
      agentOptions: {provider, model: 'kosmos-statement-review-check', maxTokens: 512},
    });
    assertCheck.ok(handle && handle.agent && typeof handle.agent.followup === 'function', 'the host must return a real Agent handle');
    handle.agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      content: [{type: 'text', text: '请把候选陈述整理为一个 json 代码块。'}],
      source: {kind: 'user'},
    });
    await withTimeout(handle.agent.whenIdle(), 'runtimeCheck Agent turn');
    assertCheck.equal(requestLog.length, 1, 'the real Agent turn must make exactly one model request');

    const registered = service.listStatements();
    assertCheck.equal(registered.length, 2, 'only the two valid candidate statements may be registered');
    assertCheck.equal(registered[0].type, 'data_analysis', 'the registered statement must keep its declared type');
    assertCheck.equal(registered[1].type, 'interpretation', 'the registered statement must keep its declared type');
    assertCheck.ok(!registered.some((s) => s.id === 'native-bad-1'), 'statements with unknown types must be dropped');

    const afterRegistration = service.summary();
    assertCheck.equal(afterRegistration.overall.evaluated, 0, 'registration must not create verdicts');
    assertCheck.equal(service.listEvaluations().length, 0, 'registration must not write evaluations');
    assertCheck.ok(service.report().includes('data_analysis'), 'the report must cover registered statement types');

    const interp = registered[1];
    assertCheck.equal(service.submitEvaluation({statementId: interp.id, verdict: 'SUPPORTED', explanation: 'Reasonable inference from the report context.'}).ok, true, 'interpretation verdicts may omit evidence');
    assertCheck.equal(service.submitEvaluation({statementId: interp.id, verdict: 'MAYBE', explanation: 'x'}).ok, false, 'undeclared verdicts must be rejected');

    const judged = service.summary();
    assertCheck.equal(judged.perType.interpretation.supported, 1, 'submitted verdicts must be aggregated');
    assertCheck.equal(judged.perType.interpretation.accuracy, 1, 'a single supported claim yields accuracy 1');
    assertCheck.equal(service.addStatement({id: registered[0].id, text: 'Duplicate id claim.', type: 'literature'}).ok, false, 'duplicate ids must be rejected after registration');
  } finally {
    if (handle) {
      try {
        handle.agent.cancel({kind: 'user'});
        await handle.dispose();
      } catch {
        // 清理失败不能掩盖真实契约断言。
      }
    }
    registration();
  }
  return {ok: true};
}

/** 集成相位复用同一真实机制验证；独立检查提供自己的 runTask 版本。 */
export async function integrationCheck(ctx, assertCheck) {
  return runtimeCheck(ctx, assertCheck);
}