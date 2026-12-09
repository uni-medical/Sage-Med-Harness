// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SPECIALISTS,
  apply,
  assembleEvidenceInput,
  buildDispatchPlan,
  createHistory,
  normalizeModalities,
  normalizeSpecialists,
  parseCasePrompt,
  runWithConcurrency,
  selectActiveSpecialists,
} from './index.mjs';

const REGISTRY = normalizeSpecialists(DEFAULT_SPECIALISTS);

test('normalizeModalities deduplicates, trims and sorts modality names', () => {
  assert.deepEqual(normalizeModalities([' Echo ', 'ecg', 'ECHO']), ['ecg', 'echo']);
  assert.deepEqual(normalizeModalities({ echo: true, ecg: true, text: false }), ['ecg', 'echo']);
  assert.deepEqual(normalizeModalities(undefined), []);
  assert.throws(() => normalizeModalities(42), /array or object/);
});

test('normalizeSpecialists normalizes ids, modalities and tasks and rejects duplicates', () => {
  const normalized = normalizeSpecialists([
    { id: ' b ', modalities: ['ECG'], tasks: [' Risk-Stratification '] },
    { id: 'a', modalities: ['echo'] },
  ]);
  assert.deepEqual(normalized.map((item) => item.id), ['a', 'b']);
  assert.deepEqual(normalized[1].modalities, ['ecg']);
  assert.deepEqual(normalized[1].tasks, ['risk-stratification']);
  assert.throws(() => normalizeSpecialists([{ id: 'a', modalities: ['ecg'] }, { id: 'a', modalities: ['echo'] }]), /duplicate/);
});

test('φ activates by modality intersection and optional task binding', () => {
  assert.deepEqual(selectActiveSpecialists(REGISTRY, ['ecg', 'echo'], ['risk-stratification']), [
    'ecg-risk-specialist', 'ecg-specialist', 'echo-specialist',
  ]);
  assert.deepEqual(selectActiveSpecialists(REGISTRY, ['ecg'], []), ['ecg-specialist']);
  assert.deepEqual(selectActiveSpecialists(REGISTRY, ['echo'], ['risk-stratification']), ['echo-specialist']);
  assert.deepEqual(selectActiveSpecialists(REGISTRY, [], ['risk-stratification']), []);
  assert.deepEqual(selectActiveSpecialists(REGISTRY, ['__unknown__'], ['risk-stratification']), []);
});

test('dispatch plan carries patient context, task subset and modality references', () => {
  const plan = buildDispatchPlan({
    specialists: REGISTRY,
    availableModalities: ['ecg', 'echo'],
    tasks: ['risk-stratification'],
    patientContext: '62-year-old man with exertional chest pain',
    modalityData: { ecg: 'ST depression', echo: 'LVEF 35%' },
  });
  assert.deepEqual(plan.map((item) => item.agent), ['ecg-risk-specialist', 'ecg-specialist', 'echo-specialist']);
  assert.deepEqual(plan[0].tasks, ['risk-stratification']);
  assert.deepEqual(plan[1].tasks, ['risk-stratification']);
  assert.deepEqual(plan[2].modalityRefs, [{ modality: 'echo', reference: 'LVEF 35%' }]);
  for (const item of plan) assert.equal(item.patientContext, '62-year-old man with exertional chest pain');
});

test('evidence assembly is deterministic and excludes degraded specialists', () => {
  const first = assembleEvidenceInput({
    patientContext: 'case',
    tasks: ['risk-stratification'],
    results: [
      { agent: 'ecg-specialist', findings: 'finding one', confidence: 0.8, weight: 0.3 },
      { agent: 'echo-specialist', findings: 'finding two' },
    ],
  });
  const second = assembleEvidenceInput({
    patientContext: 'case',
    tasks: ['risk-stratification'],
    results: [
      { agent: 'ecg-specialist', findings: 'finding one', confidence: 0.8, weight: 0.3 },
      { agent: 'echo-specialist', findings: 'finding two' },
    ],
  });
  assert.equal(first, second);
  assert.match(first, /## Specialist Evidence/);
  assert.match(first, /agent: ecg-specialist \| confidence: 0\.8 \| weight: 0\.3 \| findings: finding one/);
  assert.ok(!first.includes('agent: ecg-risk-specialist'));
});

test('empty activation evidence is explicit and does not invoke a runner', async () => {
  const service = apply(fakeCtx());
  let calls = 0;
  const result = await service.orchestrate({
    availableModalities: ['__unknown__'],
    tasks: [],
    patientContext: 'case',
    modalityData: {},
    runner: async () => { calls += 1; return { findings: 'should not run' }; },
  });
  assert.equal(calls, 0);
  assert.deepEqual(result.plan, []);
  assert.match(result.evidence, /\(no specialist evidence available\)/);
});

test('orchestrate dispatches concurrently, retries once and records degradation', async () => {
  const service = apply(fakeCtx());
  const attempts = new Map();
  let inFlight = 0;
  let maxInFlight = 0;
  const result = await service.orchestrate({
    availableModalities: ['ecg', 'echo'],
    tasks: ['risk-stratification'],
    patientContext: 'case',
    modalityData: { ecg: 'ecg data', echo: 'echo data' },
    runner: async (item) => {
      const attempt = (attempts.get(item.agent) || 0) + 1;
      attempts.set(item.agent, attempt);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (item.agent === 'ecg-specialist' && attempt === 1) throw new Error('transient transport error');
        if (item.agent === 'echo-specialist') throw new Error('endpoint unavailable');
        return { findings: 'finding from ' + item.agent, confidence: 0.8, weight: 0.3 };
      } finally {
        inFlight -= 1;
      }
    },
  });
  assert.ok(maxInFlight >= 2);
  assert.equal(attempts.get('ecg-specialist'), 2);
  assert.equal(attempts.get('echo-specialist'), 2);
  assert.deepEqual(result.results.map((item) => item.agent), ['ecg-risk-specialist', 'ecg-specialist']);
  assert.deepEqual(result.errors.map((item) => item.agent), ['echo-specialist']);
  assert.ok(result.evidence.includes('finding from ecg-specialist'));
  assert.ok(!result.evidence.includes('agent: echo-specialist'));
  assert.deepEqual(service.getState().lastErrors.map((item) => item.agent), ['echo-specialist']);
});

test('orchestrate rejects a missing runner', async () => {
  const service = apply(fakeCtx());
  await assert.rejects(() => service.orchestrate({
    availableModalities: ['ecg'],
    tasks: [],
    patientContext: 'case',
    modalityData: {},
  }), /runner/i);
});

test('history is a bounded ring buffer', () => {
  const history = createHistory(4);
  for (let index = 0; index < 6; index += 1) history.append({ kind: 'plan', agents: [String(index)] });
  assert.equal(history.size(), 4);
  assert.equal(history.limit, 4);
  assert.deepEqual(history.list().map((entry) => entry.agents[0]), ['2', '3', '4', '5']);
});

test('runWithConcurrency retries failures and preserves input order', async () => {
  let firstAttempt = 0;
  const results = await runWithConcurrency([0, 1, 2], async (item) => {
    if (item === 0 && firstAttempt === 0) { firstAttempt += 1; throw new Error('transient'); }
    if (item === 2) throw new Error('permanent');
    await new Promise((resolve) => setTimeout(resolve, 5));
    return 'ok' + item;
  }, { maxConcurrency: 2, maxRetries: 1 });
  assert.deepEqual(results[0], { ok: true, value: 'ok0' });
  assert.deepEqual(results[1], { ok: true, value: 'ok1' });
  assert.equal(results[2].ok, false);
  assert.match(results[2].error, /permanent/);
});

test('parseCasePrompt extracts only explicitly marked case input', () => {
  const parsed = parseCasePrompt([{
    role: 'user',
    content: [{
      type: 'text',
      text: [
        'AVAILABLE_MODALITIES: ecg, echo',
        'TASKS: risk-stratification',
        'PATIENT_CONTEXT: 62-year-old man with exertional chest pain',
        'MODALITY_DATA ecg: ST depression V4-V6',
        'MODALITY_DATA echo: LVEF 35%',
      ].join('\n'),
    }],
  }]);
  assert.deepEqual(parsed.availableModalities, ['ecg', 'echo']);
  assert.deepEqual(parsed.tasks, ['risk-stratification']);
  assert.equal(parsed.patientContext, '62-year-old man with exertional chest pain');
  assert.deepEqual(parsed.modalityData, { ecg: 'ST depression V4-V6', echo: 'LVEF 35%' });
  assert.equal(parseCasePrompt([{ role: 'user', content: [{ type: 'text', text: 'ordinary chat' }] }]), null);
});

function fakeCtx() {
  const contexts = [];
  return {
    systemPrompt: {
      context(entry) { contexts.push(entry); },
    },
    provide() {},
    on() {},
    logger: { warn() {} },
    contexts,
  };
}

/**
 * 原生安装探针在没有 role 参数时也调用本函数；独立验收会传入 role。
 * 因此这里只在 role 明确给出时校验角色，但仍必须由真实 ctx 服务驱动全部断言。
 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration', 'Entry must install with orchestration role');
  const service = (ctx.reflect && typeof ctx.reflect.get === 'function')
    ? ctx.reflect.get('hetmedOrchestrator')
    : ctx.hetmedOrchestrator;
  assert.ok(service && typeof service === 'object', 'real profile does not expose hetmedOrchestrator');

  const registry = service.specialists;
  assert.ok(Array.isArray(registry) && registry.length >= 2, 'default specialist registry is missing');
  assert.ok(new Set(registry.map((item) => item.id)).size === registry.length, 'specialist ids must be unique');
  assert.ok(registry.some((item) => item.tasks.length > 0), 'registry needs a task-bound specialist');
  const modalities = [...new Set(registry.flatMap((item) => item.modalities))].sort();
  assert.ok(modalities.length >= 2, 'registry needs at least two modalities');

  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const context = contexts.find((item) => item.name === 'hetmedOrchestrator.state');
  assert.ok(context, 'system prompt lacks hetmedOrchestrator.state');
  const initialText = typeof context.text === 'function' ? context.text() : String(context.text || '');
  assert.match(initialText, /## HetMedAgent Orchestration State/);
  assert.match(initialText, /Last activated specialists: \(none\)/);
  for (const specialist of registry) assert.ok(initialText.includes(specialist.id));

  const tasks = [...new Set(registry.flatMap((item) => item.tasks))].sort();
  const plan = service.buildDispatchPlan({
    availableModalities: modalities,
    tasks,
    patientContext: 'case',
    modalityData: Object.fromEntries(modalities.map((item) => [item, item + ' data'])),
  });
  assert.deepEqual(plan.map((item) => item.agent), service.selectActiveSpecialists(modalities, tasks));
  assert.ok(plan.length >= 2);

  const attempts = new Map();
  const result = await service.orchestrate({
    availableModalities: modalities,
    tasks,
    patientContext: 'case',
    modalityData: Object.fromEntries(modalities.map((item) => [item, item + ' data'])),
    runner: async (item) => {
      const attempt = (attempts.get(item.agent) || 0) + 1;
      attempts.set(item.agent, attempt);
      if (item.agent === 'ecg-specialist' && attempt === 1) throw new Error('transient');
      return { findings: 'finding from ' + item.agent, confidence: 0.8, weight: 0.3 };
    },
  });
  assert.deepEqual(result.results.map((item) => item.agent), plan.map((item) => item.agent));
  assert.equal(attempts.get('ecg-specialist'), 2);
  assert.match(result.evidence, /## Specialist Evidence/);
  assert.match(result.evidence, /agent: ecg-specialist \| confidence: 0\.8 \| weight: 0\.3 \| findings: finding from ecg-specialist/);
  assert.deepEqual(service.getState().lastPlan, plan);

  const empty = await service.orchestrate({
    availableModalities: ['__unknown__'],
    tasks,
    patientContext: 'case',
    modalityData: {},
    runner: async () => ({ findings: 'not used' }),
  });
  assert.deepEqual(empty.plan, []);
  assert.match(empty.evidence, /\(no specialist evidence available\)/);

  await assert.rejects(() => service.orchestrate({
    availableModalities: modalities, tasks, patientContext: 'case', modalityData: {},
  }), /runner/i);

  assert.ok(service.history.limit > 0 && service.history.limit <= 100, 'history window is not bounded');
  assert.ok(service.history.size() >= 2, 'history did not record plan/collect');

  // 重新组装 prompt：assemble 返回的 context.text 是装配时快照字符串，
  // 不会在同一对象上随服务状态更新，因此必须重新 await assemble 再读取。
  const reassembled = await ctx.systemPrompt.assemble({});
  const reassembledContexts = Array.isArray(reassembled.contexts) ? reassembled.contexts : [];
  const finalContext = reassembledContexts.find((item) => item.name === 'hetmedOrchestrator.state');
  assert.ok(finalContext, 'reassembled system prompt lacks hetmedOrchestrator.state');
  const finalText = typeof finalContext.text === 'function' ? finalContext.text() : String(finalContext.text || '');
  assert.match(finalText, /Registered specialists: /);
  assert.ok(
    finalText.includes('Interaction history entries: ' + service.history.size()),
    'prompt context did not reflect current interaction history size',
  );
  assert.notEqual(finalText, initialText, 'prompt context did not reflect orchestration state');
}
