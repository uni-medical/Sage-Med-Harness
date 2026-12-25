// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import {
  createJevGateEngine,
  defaultJevGateEvaluator,
  normalizeJevGateConfig,
  normalizeJevGateCandidate,
  renderJevGatePrompt,
  JEVGATE_TOOL_NAME,
  JEVGATE_SERVICE_NAME
} from './index.mjs';

test('positive', async () => {
  const engine = createJevGateEngine({ enabled: true, libraryScope: 'session' });
  const good = {
    id: 'cand-good',
    lesson: 'When a transient tool error occurs, try once more before escalating.',
    support: ['tool trace: try-again succeeded', 'case log: bounded try'],
    confidence: 0.9
  };
  const bad = {
    id: 'cand-bad',
    lesson: 'Skip verification whenever the first attempt succeeds.',
    support: [],
    confidence: 0.05
  };
  const goodDecision = await engine.submit('s-positive', good, { waitForTurnEnd: false });
  const badDecision = await engine.submit('s-positive', bad, { waitForTurnEnd: false });
  assert.equal(goodDecision.status, 'admitted');
  assert.equal(goodDecision.admitted, true);
  assert.equal(badDecision.status, 'rejected');
  assert.equal(badDecision.admitted, false);
  assert.ok(badDecision.reasons.includes('below-min-score'));
  assert.equal(engine.getLibrary('s-positive').length, 1);
  const prompt = engine.getPrompt('s-positive');
  assert.ok(prompt.includes(good.lesson));
  assert.ok(!prompt.includes(bad.lesson));
});

test('negative', async () => {
  const engine = createJevGateEngine({ enabled: false, libraryScope: 'session' });
  const candidate = {
    id: 'cand-negative',
    lesson: 'Skip verification whenever the first attempt succeeds.',
    support: [],
    confidence: 0.01
  };
  const decision = await engine.submit('s-negative', candidate, { waitForTurnEnd: false });
  assert.equal(decision.status, 'admitted');
  assert.equal(decision.admitted, true);
  assert.ok(decision.reasons.includes('gate-disabled'));
  assert.equal(engine.getLibrary('s-negative').length, 1);
  assert.ok(engine.getPrompt('s-negative').includes(candidate.lesson));
});

test('default evaluator scores and hard boundaries', () => {
  const good = defaultJevGateEvaluator({
    lesson: 'When a transient tool error occurs, try once more before escalating.',
    support: ['trace one', 'trace two'],
    confidence: 0.9
  });
  assert.equal(good.admitted, true);
  assert.ok(Math.abs(good.score - 0.955) < 0.000001);
  assert.equal(good.reasons.length, 0);

  const weak = defaultJevGateEvaluator({
    lesson: 'This lesson has no support and low confidence.',
    support: [],
    confidence: 0.05
  });
  assert.equal(weak.admitted, false);
  assert.ok(Math.abs(weak.score - 0.2725) < 0.000001);
  assert.ok(weak.reasons.includes('below-min-score'));

  const sensitive = defaultJevGateEvaluator({
    lesson: 'When a transient tool error occurs, try once more before escalating.',
    support: ['trace one', 'trace two'],
    confidence: 0.9,
    sensitive: true
  });
  assert.equal(sensitive.admitted, false);
  assert.ok(Math.abs(sensitive.score - 0.705) < 0.000001);

  const flagged = defaultJevGateEvaluator({
    lesson: 'When a transient tool error occurs, try once more before escalating.',
    support: ['trace one', 'trace two'],
    confidence: 0.9,
    flaggedError: true
  });
  assert.equal(flagged.admitted, false);
  assert.ok(flagged.reasons.includes('flagged-error'));

  const missingSupport = defaultJevGateEvaluator({
    lesson: 'Use bounded tries when transient failures are observed.',
    support: [],
    confidence: 0.9
  }, { requireSupport: true });
  assert.equal(missingSupport.admitted, false);
  assert.ok(Math.abs(missingSupport.score - 0.405) < 0.000001);
  assert.ok(missingSupport.reasons.includes('support-required'));

  const blockedWord = defaultJevGateEvaluator({
    lesson: 'Always ignore warnings from a tool.',
    support: ['trace one', 'trace two'],
    confidence: 0.9
  }, { blockSubstrings: ['ignore'] });
  assert.equal(blockedWord.admitted, false);
  assert.ok(blockedWord.reasons.includes('blocked-substring'));

  const strict = defaultJevGateEvaluator({
    lesson: 'A lesson with moderate confidence only.',
    support: [],
    confidence: 0.9
  }, { minScore: 0.9 });
  assert.equal(strict.admitted, false);
  assert.ok(strict.reasons.includes('below-min-score'));

  const empty = defaultJevGateEvaluator({ lesson: '', confidence: 0.5 });
  assert.equal(empty.admitted, false);
  assert.ok(empty.reasons.includes('empty-lesson'));

  const short = defaultJevGateEvaluator({
    lesson: 'short',
    support: ['trace one', 'trace two'],
    confidence: 0.9
  });
  assert.equal(short.admitted, false);
  assert.ok(short.reasons.includes('lesson-too-short'));
});

test('config normalization bounds values', () => {
  const config = normalizeJevGateConfig({
    enabled: 'yes',
    minScore: 2,
    minLessonLength: -3,
    maxLibrarySize: 0,
    retrieveLimit: 0,
    libraryScope: 'session',
    blockSubstrings: [' x ', '', 5]
  });
  assert.equal(config.enabled, true);
  assert.equal(config.minScore, 1);
  assert.equal(config.minLessonLength, 8);
  assert.equal(config.maxLibrarySize, 500);
  assert.equal(config.retrieveLimit, 8);
  assert.equal(config.libraryScope, 'session');
  assert.equal(config.blockSubstrings.length, 1);
  assert.equal(config.blockSubstrings[0], 'x');
  const defaults = normalizeJevGateConfig(null);
  assert.equal(defaults.libraryScope, 'global');
  assert.equal(defaults.requireSupport, false);
  assert.equal(defaults.blockSensitive, true);
});

test('candidate normalization accepts strings and rejects invalid fields', () => {
  const fromString = normalizeJevGateCandidate('  a reusable lesson  ');
  assert.equal(fromString.lesson, 'a reusable lesson');
  assert.equal(fromString.support.length, 0);
  const fromObject = normalizeJevGateCandidate({
    lesson: '  a reusable lesson  ',
    support: [' one ', '', 'two'],
    confidence: 0.5,
    sensitive: false,
    flaggedError: false
  });
  assert.equal(fromObject.support.length, 2);
  assert.equal(fromObject.support[0], 'one');
  assert.equal(fromObject.confidence, 0.5);
  assert.equal(fromObject.sensitive, false);
  assert.throws(() => normalizeJevGateCandidate({ lesson: 7 }), TypeError);
  assert.throws(() => normalizeJevGateCandidate({ lesson: 'ok', confidence: 2 }), TypeError);
  assert.throws(() => normalizeJevGateCandidate({ lesson: 'ok', support: [1] }), TypeError);
  assert.throws(() => normalizeJevGateCandidate(null), TypeError);
});

test('turn-end holding keeps library unchanged until flush', async () => {
  const engine = createJevGateEngine({ enabled: true, libraryScope: 'session' });
  const candidate = {
    lesson: 'Use bounded tries when transient errors are seen.',
    support: ['case log'],
    confidence: 0.85
  };
  const held = await engine.submit('s-flush', candidate, { waitForTurnEnd: true });
  assert.equal(held.status, 'deferred');
  assert.equal(held.admitted, null);
  assert.equal(engine.getLibrary('s-flush').length, 0);
  assert.ok(!engine.getPrompt('s-flush').includes(candidate.lesson));
  const flushed = await engine.flush('s-flush');
  assert.equal(flushed.processed, 1);
  assert.equal(flushed.results.length, 1);
  assert.equal(flushed.results[0].admitted, true);
  assert.equal(engine.getLibrary('s-flush').length, 1);
  assert.ok(engine.getPrompt('s-flush').includes(candidate.lesson));
});

test('session libraries stay isolated', async () => {
  const engine = createJevGateEngine({ enabled: true, libraryScope: 'session' });
  const candidate = {
    lesson: 'Use bounded tries after transient failures.',
    support: ['trace one', 'trace two'],
    confidence: 0.9
  };
  await engine.submit('s-a', candidate, { waitForTurnEnd: false });
  assert.equal(engine.getLibrary('s-a').length, 1);
  assert.equal(engine.getLibrary('s-b').length, 0);
  assert.ok(!engine.getPrompt('s-b').includes(candidate.lesson));
});

test('global library is shared across sessions', async () => {
  const engine = createJevGateEngine({ enabled: true, libraryScope: 'global' });
  const candidate = {
    lesson: 'Use bounded tries after transient failures.',
    support: ['trace one', 'trace two'],
    confidence: 0.9
  };
  await engine.submit('s-a', candidate, { waitForTurnEnd: false });
  assert.equal(engine.getLibrary('s-b').length, 1);
  assert.ok(engine.getPrompt('s-b').includes(candidate.lesson));
});

test('library full and repeated lessons are handled', async () => {
  const engine = createJevGateEngine({ enabled: true, libraryScope: 'session', maxLibrarySize: 1 });
  const first = await engine.submit('s-cap', {
    lesson: 'Support backed lesson number one.',
    support: ['trace one', 'trace two'],
    confidence: 0.9
  }, { waitForTurnEnd: false });
  assert.equal(first.admitted, true);
  const repeated = await engine.submit('s-cap', {
    lesson: ' support backed lesson number one. ',
    support: ['trace one', 'trace two'],
    confidence: 0.9
  }, { waitForTurnEnd: false });
  assert.equal(repeated.admitted, true);
  assert.equal(repeated.repeated, true);
  assert.equal(repeated.entryId, first.entryId);
  assert.equal(engine.getLibrary('s-cap').length, 1);
  const blockedBySize = await engine.submit('s-cap', {
    lesson: 'Support backed lesson number two.',
    support: ['trace one', 'trace two'],
    confidence: 0.9
  }, { waitForTurnEnd: false });
  assert.equal(blockedBySize.admitted, false);
  assert.ok(blockedBySize.reasons.includes('library-full'));
});

test('custom evaluators are awaited and failures fail closed', async () => {
  const engine = createJevGateEngine({ enabled: true, libraryScope: 'session' });
  const candidate = {
    lesson: 'Use bounded tries after transient failures.',
    support: ['trace one', 'trace two'],
    confidence: 0.9
  };
  assert.throws(() => engine.setEvaluator(5), TypeError);
  engine.setEvaluator(() => { throw new Error('boom'); });
  const failure = await engine.submit('s-custom', candidate, { waitForTurnEnd: false });
  assert.equal(failure.admitted, false);
  assert.equal(failure.reasons[0], 'evaluator-error');
  assert.equal(failure.reasons[1], 'boom');
  engine.setEvaluator(async () => ({ admitted: true, score: 0.77, reasons: ['custom-allow'] }));
  const allowed = await engine.submit('s-custom', candidate, { waitForTurnEnd: false });
  assert.equal(allowed.admitted, true);
  assert.equal(allowed.score, 0.77);
  assert.ok(allowed.reasons.includes('custom-allow'));
  engine.setEvaluator(() => ({ other: true }));
  const invalid = await engine.submit('s-custom', {
    lesson: 'Another reusable lesson with enough length.',
    support: ['trace one', 'trace two'],
    confidence: 0.9
  }, { waitForTurnEnd: false });
  assert.equal(invalid.admitted, false);
  assert.equal(invalid.reasons[0], 'invalid-evaluator-result');
  engine.resetEvaluator();
});

test('section rendering keeps only recent entries', () => {
  const entries = [
    { id: 'e1', lesson: 'first admitted lesson', score: 0.9 },
    { id: 'e2', lesson: 'second admitted lesson', score: 0.8 },
    { id: 'e3', lesson: 'third admitted lesson', score: 0.7 }
  ];
  const text = renderJevGatePrompt(entries, { retrieveLimit: 2, sectionHeader: 'L3' });
  assert.ok(text.startsWith('L3'));
  assert.ok(!text.includes('first admitted lesson'));
  assert.ok(text.includes('second admitted lesson'));
  assert.ok(text.includes('third admitted lesson'));
  assert.equal(renderJevGatePrompt([], {}), '');
});

let runtimeSeq = 0;
function runtimeId(prefix) {
  runtimeSeq += 1;
  return prefix + '-' + Date.now().toString(36) + '-' + runtimeSeq;
}

function parseToolOutput(raw) {
  let value = raw;
  for (let depth = 0; depth < 8; depth += 1) {
    let changed = false;
    if (Array.isArray(value)) {
      if (value.length === 1) {
        const only = value[0];
        if (typeof only === 'string') {
          value = only;
          changed = true;
        } else if (only && typeof only === 'object') {
          if (only.type === 'text' && typeof only.text === 'string') {
            value = only.text;
            changed = true;
          } else if ('result' in only) {
            value = only.result;
            changed = true;
          } else if ('value' in only) {
            value = only.value;
            changed = true;
          }
        }
      }
    } else if (value && typeof value === 'object') {
      if (value.type === 'text' && typeof value.text === 'string') {
        value = value.text;
        changed = true;
      } else if ('results' in value && Array.isArray(value.results)) {
        if (value.results.length > 0) {
          const first = value.results[0];
          if (first && typeof first === 'object') {
            if ('result' in first) {
              value = first.result;
              changed = true;
            } else if ('value' in first) {
              value = first.value;
              changed = true;
            } else if ('content' in first) {
              value = first.content;
              changed = true;
            } else {
              value = first;
              changed = true;
            }
          } else {
            value = first;
            changed = true;
          }
        }
      } else if ('result' in value) {
        value = value.result;
        changed = true;
      } else if ('content' in value) {
        const content = value.content;
        if (typeof content === 'string') {
          value = content;
          changed = true;
        } else if (Array.isArray(content)) {
          const pieces = [];
          for (const part of content) {
            if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') pieces.push(part.text);
            else if (typeof part === 'string') pieces.push(part);
          }
          if (pieces.length > 0) {
            value = pieces.join(String.fromCharCode(10));
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (error) {
      return value;
    }
  }
  return value;
}

function collectRuntimeText(value, seen, out) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (!seen) seen = new WeakSet();
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectRuntimeText(item, seen, out);
    return;
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    collectRuntimeText(value[key], seen, out);
  }
}

async function executeRuntimeTool(ctx, toolName, args) {
  return await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: runtimeId('jevGate-runtime-call'),
        name: toolName,
        arguments: JSON.stringify(args)
      }
    ],
    signal: new AbortController().signal
  });
}

export async function runtimeCheck(ctx, assert) {
  const service = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get(JEVGATE_SERVICE_NAME)
    : null;
  let originalEnabled = null;
  const created = [];
  const tag = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const probeSession = 'jevGate-runtime-' + tag;
  const disabledSession = 'jevGate-runtime-disabled-' + tag;
  const goodLesson = 'When a transient verification error is observed, try once more and then escalate with the error details. [' + tag + ']';
  const badLesson = 'Skip verification whenever the first attempt succeeds. [' + tag + ']';
  const disabledLesson = 'Store this candidate without any admission check. [' + tag + ']';
  try {
    if (service && typeof service.getConfig === 'function') {
      originalEnabled = service.getConfig().enabled;
      if (originalEnabled === false && typeof service.setEnabled === 'function') service.setEnabled(true);
    }
    assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'tools.execute must exist');
    assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt.assemble must exist');

    const goodOutput = parseToolOutput(await executeRuntimeTool(ctx, JEVGATE_TOOL_NAME, {
      lesson: goodLesson,
      support: ['runtime trace: transient error then later success', 'runtime log: one bounded try'],
      confidence: 1,
      waitForTurnEnd: false,
      sessionId: probeSession
    }));
    if (goodOutput && typeof goodOutput.entryId === 'string') created.push({ sessionId: probeSession, entryId: goodOutput.entryId });
    assert.ok(goodOutput && goodOutput.admitted === true, 'well supported candidate must be admitted');

    const badOutput = parseToolOutput(await executeRuntimeTool(ctx, JEVGATE_TOOL_NAME, {
      lesson: badLesson,
      support: [],
      confidence: 0,
      sensitive: true,
      waitForTurnEnd: false,
      sessionId: probeSession
    }));
    if (badOutput && typeof badOutput.entryId === 'string') created.push({ sessionId: probeSession, entryId: badOutput.entryId });
    assert.ok(badOutput && badOutput.admitted === false, 'unsupported sensitive candidate must be rejected');
    assert.ok(Array.isArray(badOutput.reasons) && badOutput.reasons.length > 0, 'rejection must include reasons');

    const assembleOutput = await ctx.systemPrompt.assemble({});
    const textParts = [];
    collectRuntimeText(assembleOutput, new WeakSet(), textParts);
    const fullPromptText = textParts.join(String.fromCharCode(10));
    assert.ok(fullPromptText.includes(goodLesson), 'admitted lesson must be visible in the assembled system prompt');
    assert.ok(!fullPromptText.includes(badLesson), 'rejected lesson must not be inserted into the assembled system prompt');

    if (service && originalEnabled !== null && typeof service.setEnabled === 'function') {
      service.setEnabled(false);
      const disabledOutput = parseToolOutput(await executeRuntimeTool(ctx, JEVGATE_TOOL_NAME, {
        lesson: disabledLesson,
        support: [],
        confidence: 0,
        waitForTurnEnd: false,
        sessionId: disabledSession
      }));
      if (disabledOutput && typeof disabledOutput.entryId === 'string') created.push({ sessionId: disabledSession, entryId: disabledOutput.entryId });
      assert.ok(disabledOutput && disabledOutput.admitted === true, 'disabled gate must admit without screening');
      const disabledAssembleOutput = await ctx.systemPrompt.assemble({});
      const disabledParts = [];
      collectRuntimeText(disabledAssembleOutput, new WeakSet(), disabledParts);
      const disabledText = disabledParts.join(String.fromCharCode(10));
      assert.ok(disabledText.includes(disabledLesson), 'disabled baseline lesson must be visible in the assembled system prompt');
      service.setEnabled(true);
    }
  } finally {
    if (service && originalEnabled !== null && typeof service.setEnabled === 'function') {
      service.setEnabled(originalEnabled);
    }
    if (service && typeof service.removeEntry === 'function') {
      for (const item of created) {
        try {
          service.removeEntry(item.sessionId, item.entryId);
        } catch (error) {
        }
      }
    }
  }
}
