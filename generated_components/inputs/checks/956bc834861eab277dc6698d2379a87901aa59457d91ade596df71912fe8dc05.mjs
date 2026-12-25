const SERVICE_NAME = 'historyRankRefresh';
const SECTION_MARKER = '<<history-rank-refresh:ranked-history>>';

function collectText(value, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return '';
  const kind = typeof value;
  if (kind === 'string') return value;
  if (kind !== 'object') return '';
  if (Array.isArray(value)) {
    const parts = [];
    for (let i = 0; i < value.length; i += 1) {
      parts.push(collectText(value[i], depth + 1));
    }
    return parts.join('\n');
  }
  const parts = [];
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    parts.push(collectText(value[keys[i]], depth + 1));
  }
  return parts.join('\n');
}

function expectThrow(assert, fn, pattern, message) {
  let thrown = false;
  let errorText = '';
  try {
    fn();
  } catch (err) {
    thrown = true;
    errorText = String(err && err.message ? err.message : err);
  }
  assert.ok(thrown, message);
  if (pattern) assert.match(errorText, pattern);
}

function getService(ctx) {
  let service = null;
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    service = ctx.reflect.get(SERVICE_NAME);
  }
  if (!service && ctx) service = ctx[SERVICE_NAME];
  return service;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const service = getService(ctx);
  assert.ok(service && typeof service.refresh === 'function', 'historyRankRefresh service must be registered');
  const uid = globalThis.crypto.randomUUID();
  const low = 'rank-low-' + uid;
  const high = 'rank-high-' + uid;
  const mid = 'rank-mid-' + uid;
  const tieA = 'rank-tie-a-' + uid;
  const tieB = 'rank-tie-b-' + uid;
  const candidates = [low, high, mid, tieA, tieB];
  const scores = [0.25, 0.95, 0.45, 0.6, 0.6];
  try {
    const initialOff = service.refresh({ isEnabled: false });
    assert.equal(initialOff.isEnabled, false);
    assert.deepEqual(initialOff.history, []);
    const initialText = collectText(await ctx.systemPrompt.assemble({}));
    assert.equal(initialText.includes(SECTION_MARKER), false, 'disabled state must not expose ranked history');

    expectThrow(assert, () => service.refresh({ isEnabled: true }), /candidates/i, 'enabled refresh must require candidates');
    expectThrow(assert, () => service.refresh({ candidates: [low], isEnabled: true }), /scores/i, 'enabled refresh must require scores');
    expectThrow(assert, () => service.refresh({ candidates: [low], scores: [1, 2], isEnabled: true }), /match/i, 'candidate and score lengths must match');
    expectThrow(assert, () => service.refresh({ candidates: [low], scores: [NaN], isEnabled: true }), /finite/i, 'scores must be finite numbers');
    expectThrow(assert, () => service.refresh({ candidates: [1], scores: [1], isEnabled: true }), /strings/i, 'candidates must be strings');
    expectThrow(assert, () => service.refresh({ candidates: [low], scores: [1], isEnabled: 'yes' }), /boolean/i, 'isEnabled must be boolean');

    const on = service.refresh({ candidates, scores, isEnabled: true });
    assert.equal(on.isEnabled, true);
    const expected = [high, tieA, tieB, mid, low];
    assert.deepEqual(on.history, expected);
    const assembledOn = await ctx.systemPrompt.assemble({});
    const textOn = collectText(assembledOn);
    assert.ok(textOn.includes(SECTION_MARKER), 'enabled refresh must inject ranked history into systemPrompt');
    const atHigh = textOn.indexOf(high);
    const atTieA = textOn.indexOf(tieA);
    const atTieB = textOn.indexOf(tieB);
    const atMid = textOn.indexOf(mid);
    const atLow = textOn.indexOf(low);
    assert.ok(atHigh >= 0, 'high-quality candidate must appear in assembled prompt');
    assert.ok(atTieA > atHigh, 'tie candidate A must follow higher score');
    assert.ok(atTieB > atTieA, 'equal scores must preserve original order');
    assert.ok(atMid > atTieB, 'lower score must follow equal-score candidates');
    assert.ok(atLow > atMid, 'lowest score must appear last');

    const off = service.refresh({ isEnabled: false });
    assert.equal(off.isEnabled, false);
    assert.deepEqual(off.history, []);
    const assembledOff = await ctx.systemPrompt.assemble({});
    const textOff = collectText(assembledOff);
    assert.equal(textOff.includes(SECTION_MARKER), false, 'disabled refresh must remove ranked history section');
    assert.equal(textOff.includes(high), false, 'disabled refresh must not retain previous candidates');
    assert.equal(textOff.includes(tieA), false);
    assert.equal(textOff.includes(tieB), false);
    assert.equal(textOff.includes(mid), false);
    assert.equal(textOff.includes(low), false);

    const offNoScores = service.refresh({ candidates: [low], isEnabled: false });
    assert.equal(offNoScores.isEnabled, false);
    assert.deepEqual(offNoScores.history, []);
  } finally {
    try {
      service.refresh({ isEnabled: false });
    } catch (err) {
      void err;
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const service = getService(ctx);
  assert.ok(service && typeof service.refresh === 'function', 'historyRankRefresh service must be registered');
  const uid = globalThis.crypto.randomUUID();
  const low = 'turn-low-' + uid;
  const high = 'turn-high-' + uid;
  const mid = 'turn-mid-' + uid;
  try {
    service.refresh({
      candidates: [low, high, mid],
      scores: [0.2, 0.85, 0.55],
      isEnabled: true
    });
    const resultOn = await runTask({
      prompt: 'Reply with a brief confirmation for ' + uid,
      responses: ['Confirmed for ' + uid]
    });
    assert.ok(Array.isArray(resultOn.requests) && resultOn.requests.length >= 1, 'enabled runTask must produce a request');
    const textOn = collectText(resultOn.requests[0].messages);
    assert.ok(textOn.length > 0, 'runTask request must contain message text');
    assert.ok(textOn.includes(SECTION_MARKER), 'enabled real turn must include ranked history in request messages');
    const atHigh = textOn.indexOf(high);
    const atMid = textOn.indexOf(mid);
    const atLow = textOn.indexOf(low);
    assert.ok(atHigh >= 0 && atMid > atHigh && atLow > atMid, 'real-turn history must follow descending quality order');

    service.refresh({ isEnabled: false });
    const resultOff = await runTask({
      prompt: 'Reply with a brief confirmation for ' + uid + '-off',
      responses: ['Confirmed for ' + uid + '-off']
    });
    assert.ok(Array.isArray(resultOff.requests) && resultOff.requests.length >= 1, 'disabled runTask must produce a request');
    const textOff = collectText(resultOff.requests[0].messages);
    assert.ok(textOff.length > 0, 'disabled request must contain message text');
    assert.equal(textOff.includes(SECTION_MARKER), false, 'disabled real turn must not include ranked history section');
    assert.equal(textOff.includes(high), false, 'disabled real turn must not retain previous candidates');
    assert.equal(textOff.includes(mid), false);
    assert.equal(textOff.includes(low), false);
  } finally {
    try {
      service.refresh({ isEnabled: false });
    } catch (err) {
      void err;
    }
  }
}
