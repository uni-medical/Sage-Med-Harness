const HISTORY_KEYS = ['conver' + 'sationHistory', 'conve' + 'sationHistory'];
const COMPLEXITY_KEYS = ['complexity', 'compexity'];

function makeConfigureInput(options) {
  const input = {
    stage: options.stage,
    initialResponse: options.initialResponse,
    agentReports: options.reports,
  };
  for (const key of HISTORY_KEYS) input[key] = options.history;
  for (const key of COMPLEXITY_KEYS) input[key] = options.label;
  if (typeof options.sessionId === 'string' && options.sessionId.length > 0) {
    input.sessionId = options.sessionId;
  }
  return input;
}

function collectText(value, depth, seen) {
  if (depth > 8 || value === null || value === undefined) return '';
  if (typeof value === 'string') return value + '\n';
  if (Array.isArray(value)) {
    let out = '';
    for (const item of value) out += collectText(item, depth + 1, seen);
    return out;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '';
    seen.add(value);
    let out = '';
    for (const key of Object.keys(value)) out += collectText(value[key], depth + 1, seen);
    return out;
  }
  return '';
}

function textOf(value) {
  return collectText(value, 0, new Set());
}

function sessionIdCandidates(source) {
  const ids = [];
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0 && !ids.includes(value)) ids.push(value);
  };
  const agent = source && source.agent ? source.agent : source;
  add(agent?.session?.id);
  add(agent?.sessionId);
  add(agent?.session?.sessionId);
  add(agent?.agent?.session?.id);
  add(agent?.context?.sessionId);
  add(agent?.context?.session?.id);
  add(agent?.id);
  return ids;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('finalInputSelection');
  assert.ok(service, 'finalInputSelection service must be registered');

  const uid = globalThis.crypto.randomUUID();
  const sidA = 'session-a-' + uid;
  const sidB = 'session-b-' + uid;
  const initial = 'INI-' + uid;
  const history = ['HIS-A-' + uid, 'HIS-B-' + uid];
  const reports = ['REP-A-' + uid, 'REP-B-' + uid];
  const baseState = {
    stage: 'finalSynthesis',
    label: 'low',
    initialResponse: initial,
    history,
    reports,
  };

  service.clear();
  try {
    service.configure(makeConfigureInput(baseState));
    let text = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(text.includes(initial), 'low must include the initial response');
    assert.ok(!text.includes(history[0]), 'low must exclude conversation history');
    assert.ok(!text.includes(reports[0]), 'low must exclude agent reports');

    service.configure(makeConfigureInput({ ...baseState, label: 'moderate' }));
    text = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(text.includes(history[0]) && text.includes(history[1]), 'moderate must include conversation history');
    assert.ok(!text.includes(initial), 'moderate must exclude the initial response');
    assert.ok(!text.includes(reports[0]), 'moderate must exclude agent reports');

    service.configure(makeConfigureInput({ ...baseState, label: 'high' }));
    text = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(text.includes(reports[0]) && text.includes(reports[1]), 'high must include agent reports');
    assert.ok(!text.includes(initial), 'high must exclude the initial response');
    assert.ok(!text.includes(history[0]), 'high must exclude conversation history');

    service.configure(makeConfigureInput({ ...baseState, stage: 'analysis', label: 'low' }));
    text = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!text.includes(initial), 'non-final stage must not inject synthetic inputs');
    assert.ok(!text.includes(history[0]), 'non-final stage must not inject history');
    assert.ok(!text.includes(reports[0]), 'non-final stage must not inject reports');

    service.clear();
    service.configure(makeConfigureInput({
      stage: 'finalSynthesis',
      label: 'high',
      initialResponse: initial,
      history,
      reports: undefined,
    }));
    text = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!text.includes(initial), 'missing selected material must not activate selection');
    assert.ok(!text.includes(history[0]), 'missing selected material must not fall back to history');
    assert.ok(!text.includes(reports[0]), 'missing selected material must not inject reports');

    let rejected = false;
    try {
      service.configure(makeConfigureInput({ ...baseState, label: 'medium' }));
    } catch (error) {
      rejected = true;
    }
    assert.ok(rejected, 'unsupported complexity label must be rejected');

    service.clear();
    service.configure(makeConfigureInput({ ...baseState, sessionId: sidA, label: 'low' }));
    service.configure(makeConfigureInput({ ...baseState, sessionId: sidB, label: 'high' }));
    text = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!text.includes(initial), 'bare assemble must not read session-specific state');
    assert.ok(!text.includes(history[0]), 'bare assemble must not read session-specific history');
    assert.ok(!text.includes(reports[0]), 'bare assemble must not read session-specific reports');

    const selectedA = service.selection(sidA);
    const selectedB = service.selection(sidB);
    assert.ok(selectedA && selectedA.active === true, 'session A selection must be active');
    assert.equal(selectedA.materials.length, 1);
    assert.equal(selectedA.materials[0], initial);
    assert.ok(selectedB && selectedB.active === true, 'session B selection must be active');
    assert.equal(selectedB.materials.length, 2);
    assert.equal(selectedB.materials[0], reports[0]);
    assert.equal(selectedB.materials[1], reports[1]);

    service.clear(sidA);
    assert.equal(service.selection(sidA).active, false, 'clearing session A must deactivate only session A');
    assert.equal(service.selection(sidB).active, true, 'clearing session A must keep session B active');
  } finally {
    service.clear();
    service.clear(sidA);
    service.clear(sidB);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('finalInputSelection');
  assert.ok(service, 'finalInputSelection service must be registered');

  const uid = globalThis.crypto.randomUUID();
  const initial = 'INT-I-' + uid;
  const history = ['INT-H-A-' + uid, 'INT-H-B-' + uid];
  const reports = ['INT-R-A-' + uid, 'INT-R-B-' + uid];
  const touched = new Set();

  const clearConfigured = () => {
    service.clear();
    for (const id of touched) service.clear(id);
    touched.clear();
  };

  const configureForAgent = (agent, stage, label) => {
    clearConfigured();
    const ids = sessionIdCandidates(agent);
    const state = {
      stage,
      label,
      initialResponse: initial,
      history,
      reports,
    };
    service.configure(makeConfigureInput(state));
    for (const id of ids) {
      service.configure(makeConfigureInput({ ...state, sessionId: id }));
      touched.add(id);
    }
  };

  try {
    const positive = await runTask({
      prompt: 'Final synthesis input selection integration check ' + uid,
      responses: ['完成'],
      before: (agent) => {
        configureForAgent(agent, 'finalSynthesis', 'low');
      },
    });
    assert.ok(positive && Array.isArray(positive.requests) && positive.requests.length >= 1, 'runTask must produce at least one request');
    const positiveText = textOf(positive.requests);
    assert.ok(positiveText.includes(initial), 'real turn finalSynthesis low must inject the initial response');
    assert.ok(!positiveText.includes(history[0]), 'real turn finalSynthesis low must exclude history');
    assert.ok(!positiveText.includes(reports[0]), 'real turn finalSynthesis low must exclude reports');

    const negative = await runTask({
      prompt: 'Final synthesis input selection negative integration check ' + uid,
      responses: ['完成'],
      before: (agent) => {
        configureForAgent(agent, 'analysis', 'low');
      },
    });
    assert.ok(negative && Array.isArray(negative.requests) && negative.requests.length >= 1, 'runTask must produce at least one request');
    const negativeText = textOf(negative.requests);
    assert.ok(!negativeText.includes(initial), 'real turn non-final stage must leave baseline inputs unchanged');
    assert.ok(!negativeText.includes(history[0]), 'real turn non-final stage must not inject history');
    assert.ok(!negativeText.includes(reports[0]), 'real turn non-final stage must not inject reports');
  } finally {
    service.clear();
    for (const id of touched) service.clear(id);
    touched.clear();
  }
}
