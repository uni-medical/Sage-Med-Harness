// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  createEncounter,
  recordPhysicianMessage,
  recordPatientMessage,
  runToolWithRetry,
  submitToolResult,
  finalize,
  isTerminal,
  buildPolicyText,
  normalizeConfig,
  clinicalEvidence,
  createClinicalTemplates,
  TOOL_NAMES,
  TOOL_SPECS,
  TERMINAL_TOOL,
  DEFAULT_MAX_TURNS,
  DEFAULT_MAX_TOOL_RETRIES,
  SERVICE_KEY,
  SECTION_NAME,
  RESULT_SCHEMA,
} from './index.mjs';

/** 构造一个只记录注册动作的假 ctx；不是服务替身，只用于检查插件面。 */
function createFakeCtx() {
  const registered = [];
  const sections = [];
  const provided = new Map();
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    tools: {
      register: (definition) => {
        registered.push(definition);
        return () => {};
      },
    },
    systemPrompt: {
      section: (section) => {
        sections.push(section);
        return () => {};
      },
    },
  };
  return { ctx, registered, sections, provided };
}

/** 工具执行上下文替身：只承载真实 exec 中本插件使用的字段。 */
function createFakeExec(extra = {}) {
  const calls = { conclude: 0, defer: 0 };
  return {
    calls,
    callId: 'call-1',
    name: 'tool',
    arguments: {},
    signal: new AbortController().signal,
    deferContext: () => {
      calls.defer += 1;
      return () => {};
    },
    concludeTurn: () => {
      calls.conclude += 1;
    },
    ...extra,
  };
}

function definitionOf(registered, toolName) {
  const found = registered.find((d) => d.name === toolName);
  assert.ok(found, `tool "${toolName}" must be registered`);
  return found;
}

/* ------------------------------------------------------------ plugin surface */

test('exports plugin identity and injects systemPrompt plus tools', () => {
  assert.equal(name, 'onprem-clinical-encounter');
  assert.deepEqual(inject, ['systemPrompt', 'tools']);
  assert.equal(SERVICE_KEY, 'onpremClinicalEncounter');
  assert.equal(SECTION_NAME, 'onpremClinicalEncounter.policy');
});

test('defaults are 10 turns and 2 retries', () => {
  const cfg = normalizeConfig(undefined);
  assert.equal(cfg.maxTurns, 10);
  assert.equal(cfg.maxToolRetries, 2);
  assert.equal(DEFAULT_MAX_TURNS, 10);
  assert.equal(DEFAULT_MAX_TOOL_RETRIES, 2);
});

test('normalizeConfig rejects invalid values', () => {
  assert.throws(() => normalizeConfig({ maxTurns: 0 }), TypeError);
  assert.throws(() => normalizeConfig({ maxTurns: 1.5 }), TypeError);
  assert.throws(() => normalizeConfig({ maxToolRetries: -1 }), TypeError);
  assert.throws(() => normalizeConfig({ maxToolRetries: '2' }), TypeError);
});

test('tool names match the documented diagnostic toolset', () => {
  assert.deepEqual(TOOL_NAMES, [
    'physical_exam',
    'laboratory_test',
    'urine_test',
    'radiology',
    'microbiology',
    'prescribe_medication',
    'request_procedure',
    'admission',
  ]);
  assert.equal(TERMINAL_TOOL, 'admission');
  assert.equal(TOOL_SPECS.length, TOOL_NAMES.length);
  assert.deepEqual(
    TOOL_SPECS.map((spec) => spec.name),
    TOOL_NAMES,
  );
});

test('clinical templates are model-visible JSON schemas', () => {
  const templates = createClinicalTemplates();
  assert.equal(templates.length, TOOL_NAMES.length);
  for (const template of templates) {
    assert.equal(typeof template.description, 'string');
    assert.ok(template.description.trim().length > 0, `${template.name} needs a description`);
    const params = template.parameters;
    assert.equal(params.type, 'object', `${template.name} parameters must be an object schema`);
    assert.equal(typeof params.properties, 'object', `${template.name} needs properties`);
    assert.ok(Array.isArray(params.required), `${template.name} needs a top-level required array`);
    for (const key of params.required) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(params.properties, key),
        `${template.name}.required must only name declared properties (${key})`,
      );
    }
  }
  const admission = templates.find((t) => t.name === 'admission');
  assert.ok(admission.parameters.required.includes('diagnosis'));
  assert.ok(admission.parameters.required.includes('reasoning'));
});

/* --------------------------------------------------------- encounter machine */

test('createEncounter seeds history with chief complaint', () => {
  const s = createEncounter({ chiefComplaint: 'abdominal pain', caseId: 'c1' });
  assert.equal(s.caseId, 'c1');
  assert.equal(s.turn, 0);
  assert.equal(s.status, 'active');
  assert.equal(s.history.length, 1);
  assert.deepEqual(s.history[0], {
    role: 'patient',
    kind: 'utterance',
    text: 'abdominal pain',
  });
});

test('createEncounter rejects missing or blank chief complaint', () => {
  assert.throws(() => createEncounter({}), TypeError);
  assert.throws(() => createEncounter({ chiefComplaint: '   ' }), TypeError);
  assert.throws(() => createEncounter(null), TypeError);
});

test('runToolWithRetry succeeds on first attempt', async () => {
  const s = createEncounter({ chiefComplaint: 'pain' });
  let calls = 0;
  const res = await runToolWithRetry(s, { name: 'radiology', args: { modality: 'CT' } }, async () => {
    calls += 1;
    return 'CT report: normal';
  });
  assert.equal(calls, 1);
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 1);
  assert.equal(res.observation, 'CT report: normal');
});

test('runToolWithRetry retries then succeeds', async () => {
  const s = createEncounter({ chiefComplaint: 'pain' }, { maxToolRetries: 2 });
  let calls = 0;
  const res = await runToolWithRetry(s, { name: 'laboratory_test' }, async () => {
    calls += 1;
    if (calls < 3) throw new Error('transient');
    return 'WBC 12.5';
  });
  assert.equal(calls, 3);
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 3);
  assert.equal(res.observation, 'WBC 12.5');
});

test('runToolWithRetry falls back after exhausting retries', async () => {
  const s = createEncounter({ chiefComplaint: 'pain' }, { maxToolRetries: 1 });
  let calls = 0;
  const res = await runToolWithRetry(s, { name: 'microbiology' }, async () => {
    calls += 1;
    throw new Error('service down');
  });
  assert.equal(calls, 2);
  assert.equal(res.ok, false);
  assert.equal(res.attempts, 2);
  assert.match(res.observation, /microbiology failed after 2 attempt/);
  assert.match(res.observation, /service down/);
});

test('runToolWithRetry rejects unknown tool and non-function executor', async () => {
  const s = createEncounter({ chiefComplaint: 'pain' });
  await assert.rejects(() => runToolWithRetry(s, { name: 'surgery' }, async () => 'x'), /unknown tool/);
  await assert.rejects(() => runToolWithRetry(s, { name: 'radiology' }, null), TypeError);
});

test('submitToolResult appends observation and advances turn', () => {
  const s = createEncounter({ chiefComplaint: 'pain' });
  const out = submitToolResult(s, { name: 'physical_exam' }, { ok: true, attempts: 1, observation: 'T 100.0F HR 125' });
  assert.equal(out.terminated, false);
  assert.equal(s.turn, 1);
  assert.equal(s.history.length, 2);
  assert.equal(s.history[1].role, 'tool');
  assert.equal(s.history[1].text, 'T 100.0F HR 125');
});

test('admission terminates with diagnosis and reasoning', () => {
  const s = createEncounter({ chiefComplaint: 'pain' });
  const out = submitToolResult(
    s,
    { name: 'admission', args: { diagnosis: 'Acute appendicitis', reasoning: 'RLQ pain + CT' } },
    { ok: true, attempts: 1, observation: 'admitted' },
  );
  assert.equal(out.terminated, true);
  assert.equal(out.termination, 'admission');
  assert.equal(isTerminal(s), true);
  const fin = finalize(s);
  assert.equal(fin.diagnosis, 'Acute appendicitis');
  assert.equal(fin.reasoning, 'RLQ pain + CT');
  assert.equal(fin.termination, 'admission');
});

test('admission without diagnosis or reasoning is rejected', () => {
  const s = createEncounter({ chiefComplaint: 'pain' });
  assert.throws(
    () => submitToolResult(s, { name: 'admission', args: { reasoning: 'r' } }, { ok: true, observation: 'x' }),
    TypeError,
  );
  assert.throws(
    () => submitToolResult(s, { name: 'admission', args: { diagnosis: 'd' } }, { ok: true, observation: 'x' }),
    TypeError,
  );
});

test('turn limit terminates the encounter', () => {
  const s = createEncounter({ chiefComplaint: 'pain' }, { maxTurns: 2 });
  const r1 = submitToolResult(s, { name: 'physical_exam' }, { ok: true, observation: 'a' });
  assert.equal(r1.terminated, false);
  const r2 = submitToolResult(s, { name: 'urine_test' }, { ok: true, observation: 'b' });
  assert.equal(r2.terminated, true);
  assert.equal(r2.termination, 'turn-limit');
  assert.equal(s.turn, 2);
  assert.equal(finalize(s).diagnosis, null);
});

test('operations on terminated encounter are rejected', () => {
  const s = createEncounter({ chiefComplaint: 'pain' }, { maxTurns: 1 });
  submitToolResult(s, { name: 'physical_exam' }, { ok: true, observation: 'a' });
  assert.throws(() => recordPhysicianMessage(s, 'hello'), /not active/);
  assert.throws(() => recordPatientMessage(s, 'hello'), /not active/);
  assert.throws(() => submitToolResult(s, { name: 'radiology' }, { ok: true, observation: 'b' }), /not active/);
});

test('finalize rejects non-terminated encounter', () => {
  const s = createEncounter({ chiefComplaint: 'pain' });
  assert.throws(() => finalize(s), /not terminated/);
});

test('policy text mentions tools, no plan tool, and turn limit', () => {
  const text = buildPolicyText({ maxTurns: 7 });
  assert.match(text, /physical_exam/);
  assert.match(text, /admission/);
  assert.match(text, /no explicit planning tool/);
  assert.match(text, /retried/);
  assert.match(text, /7 tool turns/);
});

/* ------------------------------------------------------------ on-prem bench */

test('clinicalEvidence returns objective observations for menu tests', () => {
  assert.match(clinicalEvidence('physical_exam', { region: 'right lower quadrant' }), /right lower quadrant/i);
  assert.match(clinicalEvidence('laboratory_test', { test: 'Complete Blood Count' }), /complete blood count/i);
  assert.match(clinicalEvidence('urine_test', { test: 'urinalysis' }), /urinalysis/i);
  assert.match(clinicalEvidence('radiology', { study: 'CT abdomen/pelvis' }), /CT abdomen\/pelvis/i);
  assert.match(clinicalEvidence('microbiology', { specimen: 'blood', test: 'blood culture' }), /blood culture/i);
  assert.match(clinicalEvidence('prescribe_medication', { medication: 'ceftriaxone', dose: '2 g' }), /ceftriaxone/i);
  assert.match(clinicalEvidence('request_procedure', { procedure: 'laparoscopic appendectomy' }), /appendectomy/i);
});

test('clinicalEvidence rejects tests that are not on the on-premise menu', () => {
  assert.throws(() => clinicalEvidence('laboratory_test', { test: 'zzz_absent_panel_9f3' }), /not on the on-premise/);
  assert.throws(() => clinicalEvidence('urine_test', { test: 'zzz_absent_panel_9f3' }), /not on the on-premise/);
  assert.throws(() => clinicalEvidence('radiology', { study: 'zzz_absent_panel_9f3' }), /not on the on-premise/);
  assert.throws(() => clinicalEvidence('microbiology', { specimen: 'blood', test: 'zzz_absent_panel_9f3' }), /not on the on-premise/);
});

/* ------------------------------------------------------- apply / real tools */

test('apply provides the service, registers 8 tools, and injects the policy', () => {
  const { ctx, registered, sections, provided } = createFakeCtx();
  const svc = apply(ctx, { maxTurns: 3 });
  assert.equal(provided.get(SERVICE_KEY), svc);
  assert.equal(svc.maxTurns, 3);
  assert.deepEqual(
    registered.map((d) => d.name),
    TOOL_NAMES,
  );
  for (const definition of registered) {
    assert.equal(typeof definition.execute, 'function', `${definition.name} must be executable`);
    assert.ok(definition.output && typeof definition.output.schema === 'object', `${definition.name} needs output.schema`);
    assert.equal(typeof definition.output.render, 'function', `${definition.name} needs output.render`);
  }
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION_NAME);
  assert.ok(sections[0].name.startsWith('onpremClinicalEncounter'));
  assert.match(sections[0].text, /3 tool turns/);
  assert.match(sections[0].text, /admission/);
  const referenced = TOOL_NAMES.filter((toolName) => sections[0].text.includes(toolName));
  assert.ok(referenced.length >= 4, `policy must reference real tool names, got [${referenced.join(', ')}]`);
});

test('apply fails loudly when the real registries are missing', () => {
  assert.throws(() => apply({ provide: () => {} }, {}), /tools/);
  assert.throws(() => apply({ provide: () => {}, tools: { register: () => {} } }, {}), /systemPrompt/);
});

test('physical_exam executes against the bench and appends the observation', async () => {
  const { ctx, registered, provided } = createFakeCtx();
  apply(ctx, {});
  const svc = provided.get(SERVICE_KEY);
  const exec = createFakeExec();
  const value = await definitionOf(registered, 'physical_exam').execute({ region: 'right lower quadrant' }, exec);
  assert.equal(value.tool, 'physical_exam');
  assert.equal(value.ok, true);
  assert.equal(value.attempts, 1);
  assert.equal(value.terminal, false);
  assert.match(value.observation, /right lower quadrant/i);
  assert.equal(exec.calls.conclude, 0, 'a non-terminal tool must not end the turn');
});

test('admission returns the terminal result and concludes the native turn', async () => {
  const { ctx, registered } = createFakeCtx();
  apply(ctx, {});
  const exec = createFakeExec();
  const value = await definitionOf(registered, 'admission').execute(
    { diagnosis: 'Acute appendicitis', reasoning: 'RLQ tenderness with supportive CT' },
    exec,
  );
  assert.equal(value.terminal, true);
  assert.equal(value.ok, true);
  assert.match(value.observation, /Acute appendicitis/);
  assert.equal(exec.calls.conclude, 1, 'admission must conclude the turn exactly once');
});

test('a failed test order becomes an explicit observation instead of ending the turn', async () => {
  const { ctx, registered } = createFakeCtx();
  apply(ctx, { maxToolRetries: 2 });
  const exec = createFakeExec();
  const value = await definitionOf(registered, 'laboratory_test').execute({ test: 'zzz_absent_panel_9f3' }, exec);
  assert.equal(value.ok, false);
  assert.equal(value.attempts, 3);
  assert.equal(value.terminal, false);
  assert.match(value.observation, /fail/i);
  assert.match(value.observation, /attempt/i);
  assert.match(value.observation, /zzz_absent_panel_9f3/);
  assert.equal(exec.calls.conclude, 0, 'a recovered failure must keep the encounter open');
});

test('the turn cap ends the encounter after the configured number of tool orders', async () => {
  const { ctx, registered, provided } = createFakeCtx();
  apply(ctx, { maxTurns: 2 });
  const svc = provided.get(SERVICE_KEY);
  // 真实回合中 exec.agent 一定存在；encounter 按 agent 归属，同一个 agent 共享状态。
  const agent = { session: null };
  const exam = definitionOf(registered, 'physical_exam');
  const first = await exam.execute({ region: 'abdomen' }, createFakeExec({ agent }));
  assert.equal(first.terminal, false);
  const exec = createFakeExec({ agent });
  const second = await exam.execute({ region: 'abdomen' }, exec);
  assert.equal(second.terminal, true);
  assert.match(second.observation, /turn limit \(2\)/i);
  assert.equal(exec.calls.conclude, 1, 'the turn cap must end the native turn through the tool result');
  assert.equal(svc.maxTurns, 2);
  const state = svc.encounterOf(agent);
  assert.equal(state.turn, 2);
  assert.equal(state.status, 'terminated');
  assert.equal(svc.finalize(state).termination, 'turn-limit');
});

test('the output schema describes exactly the returned result shape', async () => {
  const { ctx, registered } = createFakeCtx();
  apply(ctx, {});
  const value = await definitionOf(registered, 'urine_test').execute({ test: 'urinalysis' }, createFakeExec());
  assert.deepEqual(Object.keys(value).sort(), Object.keys(RESULT_SCHEMA.properties).sort());
  for (const key of RESULT_SCHEMA.required) assert.ok(Object.prototype.hasOwnProperty.call(value, key));
});

/* --------------------------------------------------------- real host probe */

/**
 * 在真实 DSH 运行时中校验：服务、真实工具注册表、可执行性、真实提示组装。
 * 这里不复制插件逻辑，只断言宿主可见的行为。
 */
export async function runtimeCheck(ctx, assert, options = {}) {
  assert.ok(ctx, 'ctx is required');
  const role = options.role;

  const service =
    typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : ctx[SERVICE_KEY];
  assert.ok(service, `service ${SERVICE_KEY} must be provided by the plugin`);
  assert.equal(service.name, 'onprem-clinical-encounter');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const byName = new Map(definitions.map((d) => [d && d.name, d]));
  for (const toolName of TOOL_NAMES) {
    const definition = byName.get(toolName);
    assert.ok(definition, `clinical tool "${toolName}" must be registered in the real tool registry`);
    assert.ok(ctx.tools.executable(toolName), `clinical tool "${toolName}" must be resolvable by the registry`);
  }

  const admission = byName.get('admission');
  assert.ok(Array.isArray(admission.parameters.required));
  assert.ok(admission.parameters.required.some((key) => /diagnos/i.test(key)));
  assert.ok(admission.parameters.required.some((key) => /reason/i.test(key)));

  assert.ok(ctx.systemPrompt, 'systemPrompt service is required');
  const assembled = await ctx.systemPrompt.assemble({});
  const names = (assembled.sections || []).map((s) => s.name);
  assert.ok(
    names.includes(SECTION_NAME),
    'policy section must be present in the assembled prompt, got: ' + names.join(','),
  );
  const section = assembled.sections.find((s) => s.name === SECTION_NAME);
  assert.match(section.text, /admission/);
  assert.match(section.text, /retr/);

  // 真实执行一次注册表中的工具定义：成功的检查必须产出观察文本。
  const exec = {
    callId: 'runtime-check-call',
    name: 'physical_exam',
    arguments: {},
    signal: new AbortController().signal,
    deferContext: () => () => {},
    concludeTurn: () => {},
  };
  const examResult = await byName.get('physical_exam').execute({ region: 'abdomen' }, exec);
  assert.equal(examResult.ok, true);
  assert.equal(examResult.terminal, false);
  assert.ok(String(examResult.observation).length > 0, 'a successful tool must return a textual observation');

  // 缺失输入路径：不在清单内的检查必须以显式失败观察返回，而不是抛给宿主。
  const labResult = await byName.get('laboratory_test').execute({ test: 'zzz_absent_panel_9f3' }, exec);
  assert.equal(labResult.ok, false);
  assert.ok(labResult.attempts >= 2, 'the declared retry policy must be visible in the attempt count');
  assert.match(labResult.observation, /zzz_absent_panel_9f3/);

  if (role) assert.equal(role, 'orchestration');
}