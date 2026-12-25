// LOCKED: false
import { test } from 'node:test';
import {
  name,
  inject,
  apply,
  DEFAULT_ORCHESTRATION_CONFIG,
  ORCHESTRATION_STAGES,
  normalizePolicy,
  normalizeCandidates,
  summarizeCandidates,
  evaluateOrchestration,
  buildNextTurnPrompt
} from './index.mjs';

function fail(message) {
  throw new Error(message);
}

function check(condition, message) {
  if (!condition) {
    fail(message);
  }
}

function checkEqual(actual, expected, message) {
  if (actual !== expected) {
    fail(message + ': expected ' + String(expected) + ', got ' + String(actual));
  }
}

function expectThrow(fn, message) {
  let threw = false;
  try {
    fn();
  } catch (error) {
    threw = true;
  }
  if (!threw) {
    fail(message);
  }
}

test('positive', function () {
  checkEqual(DEFAULT_ORCHESTRATION_CONFIG.maxTurns, 10, 'default maxTurns');
  checkEqual(DEFAULT_ORCHESTRATION_CONFIG.pmaxThreshold, 0.97, 'default pmaxThreshold');
  checkEqual(DEFAULT_ORCHESTRATION_CONFIG.deltaPmaxThreshold, 0.85, 'default delta threshold');

  const low = [{ id: 'a', confidence: 0.60 }, { id: 'b', confidence: 0.30 }];
  const maxTurnStop = evaluateOrchestration({ turn: 10, candidates: low });
  check(maxTurnStop.shouldStop === true, 'turn 10 must stop');
  checkEqual(maxTurnStop.reason, 'max_turns', 'turn reason');
  checkEqual(maxTurnStop.finalCandidate.id, 'a', 'final candidate');
  checkEqual(maxTurnStop.nextPhase, 'evaluate', 'stop phase');
  check(maxTurnStop.nextTurn === null, 'stop next turn null');

  const pmaxStop = evaluateOrchestration({ turn: 1, candidates: [{ id: 'a', confidence: 0.98 }, { id: 'b', confidence: 0.20 }] });
  check(pmaxStop.shouldStop === true, 'pmax threshold must stop');
  checkEqual(pmaxStop.reason, 'pmax_threshold', 'pmax reason');
  checkEqual(pmaxStop.finalCandidate.id, 'a', 'pmax final');
  checkEqual(pmaxStop.pmax, 0.98, 'pmax value');

  const deltaStop = evaluateOrchestration({ turn: 1, candidates: [{ id: 'a', confidence: 0.90 }, { id: 'b', confidence: 0.04 }] });
  check(deltaStop.shouldStop === true, 'delta threshold must stop');
  checkEqual(deltaStop.reason, 'delta_pmax_threshold', 'delta reason');
  checkEqual(deltaStop.deltaPmax, 0.86, 'delta value');

  const continueResult = evaluateOrchestration({ turn: 1, candidates: low });
  check(continueResult.shouldStop === false, 'low uncertainty must continue');
  checkEqual(continueResult.reason, 'continue', 'continue reason');
  check(continueResult.finalCandidate === null, 'continue no final candidate');
  checkEqual(continueResult.nextPhase, 'generate_question', 'continue phase');
  checkEqual(continueResult.nextTurn, 2, 'continue next turn');

  const custom = evaluateOrchestration({ turn: 1, candidates: low, policy: { maxTurns: 2, pmaxThreshold: 0.55, deltaPmaxThreshold: 0.20 } });
  check(custom.shouldStop === true, 'custom thresholds must stop');
  checkEqual(custom.reason, 'pmax_threshold', 'custom pmax reason');
  checkEqual(custom.policy.maxTurns, 2, 'custom maxTurns');

  const customMax = evaluateOrchestration({ turn: 2, candidates: [{ id: 'a', confidence: 0.20 }, { id: 'b', confidence: 0.10 }], policy: { maxTurns: 2, pmaxThreshold: 0.55, deltaPmaxThreshold: 0.20 } });
  check(customMax.shouldStop === true, 'custom max turn must stop');
  checkEqual(customMax.reason, 'max_turns', 'custom max reason');
});

test('negative', function () {
  const lowCandidates = [{ id: 'a', confidence: 0.60 }, { id: 'b', confidence: 0.30 }];
  const snapshot = JSON.stringify(lowCandidates);
  const baseline = evaluateOrchestration({ turn: 1, candidates: lowCandidates });
  check(baseline.shouldStop === false, 'baseline no stop below thresholds');
  checkEqual(baseline.reason, 'continue', 'baseline reason');
  check(baseline.finalCandidate === null, 'baseline no final candidate');
  check(baseline.finalCandidates === null, 'baseline no final candidate list');
  checkEqual(baseline.nextPhase, 'generate_question', 'baseline next phase');
  checkEqual(baseline.nextTurn, 2, 'baseline next turn');
  checkEqual(JSON.stringify(lowCandidates), snapshot, 'evaluation must not mutate host candidate state');

  const pmaxBoundary = evaluateOrchestration({ turn: 1, candidates: [{ id: 'x', confidence: 0.97 }, { id: 'y', confidence: 0.20 }] });
  check(pmaxBoundary.shouldStop === false, 'strict pmax threshold must not stop at equality');
  checkEqual(pmaxBoundary.reason, 'continue', 'pmax boundary reason');

  const deltaBoundary = evaluateOrchestration({ turn: 1, candidates: [{ id: 'x', confidence: 0.90 }, { id: 'y', confidence: 0.05 }] });
  check(deltaBoundary.shouldStop === false, 'strict delta threshold must not stop at equality');
  checkEqual(deltaBoundary.deltaPmax, 0.85, 'delta boundary value');

  const single = evaluateOrchestration({ turn: 1, candidates: [{ id: 'x', confidence: 0.50 }] });
  check(single.shouldStop === false, 'single candidate without threshold must continue');
  checkEqual(single.deltaPmax, 0, 'single candidate gap is zero');

  const turnNine = evaluateOrchestration({ turn: 9, candidates: lowCandidates });
  check(turnNine.shouldStop === false, 'turn 9 must not stop below thresholds');
  checkEqual(turnNine.nextTurn, 10, 'turn 9 next turn 10');
});

test('plugin exports and config', function () {
  checkEqual(name, 'med-orchestration-loop', 'plugin name');
  check(Array.isArray(inject), 'inject is array');
  check(inject.indexOf('agents') !== -1, 'agents injected');
  check(inject.indexOf('tools') !== -1, 'tools injected');
  check(typeof apply === 'function', 'apply exported');
  checkEqual(ORCHESTRATION_STAGES.length, 3, 'stage count');
  checkEqual(ORCHESTRATION_STAGES[0], 'generate_question', 'stage 0');
  checkEqual(ORCHESTRATION_STAGES[1], 'await_response', 'stage 1');
  checkEqual(ORCHESTRATION_STAGES[2], 'update_state', 'stage 2');
});

test('candidate summary and validation', function () {
  const summary = summarizeCandidates([{ id: 'b', confidence: 0.2 }, { id: 'a', confidence: 0.7 }, { id: 'c', confidence: 0.2 }]);
  checkEqual(summary.top1.id, 'a', 'top1');
  checkEqual(summary.pmax, 0.7, 'pmax');
  checkEqual(summary.deltaPmax, 0.5, 'delta');
  checkEqual(summary.candidates[0].id, 'a', 'sorted first');
  checkEqual(summary.candidates[1].id, 'b', 'stable tie first');
  checkEqual(summary.candidates[2].id, 'c', 'stable tie second');
  const single = summarizeCandidates([{ id: 'only', confidence: 0.4 }]);
  checkEqual(single.deltaPmax, 0, 'single gap');
  expectThrow(function () { normalizeCandidates([]); }, 'empty candidates must throw');
  expectThrow(function () { normalizeCandidates([{ id: 'a', confidence: 0.5 }, { id: 'a', confidence: 0.2 }]); }, 'duplicate ids must throw');
  expectThrow(function () { normalizeCandidates([{ id: 'a', confidence: 1.2 }]); }, 'confidence > 1 must throw');
  expectThrow(function () { normalizeCandidates([{ id: '', confidence: 0.5 }]); }, 'empty id must throw');
  expectThrow(function () { normalizeCandidates([{ id: 'a', confidence: 0 / 0 }]); }, 'NaN confidence must throw');
});

test('policy normalization', function () {
  const partial = normalizePolicy({ maxTurns: 5 });
  checkEqual(partial.maxTurns, 5, 'maxTurns override');
  checkEqual(partial.pmaxThreshold, 0.97, 'pmax default');
  checkEqual(partial.deltaPmaxThreshold, 0.85, 'delta default');
  check(Object.isFrozen(partial), 'policy must be frozen');
  expectThrow(function () { normalizePolicy({ maxTurns: 0 }); }, 'maxTurns 0');
  expectThrow(function () { normalizePolicy({ maxTurns: 1.5 }); }, 'maxTurns non-integer');
  expectThrow(function () { normalizePolicy({ pmaxThreshold: 1.1 }); }, 'pmax out of range');
  expectThrow(function () { normalizePolicy({ deltaPmaxThreshold: -0.1 }); }, 'delta negative');
  expectThrow(function () { normalizePolicy({ pmaxThreshold: 0 / 0 }); }, 'pmax NaN');
});

test('next turn prompt stage order', function () {
  const prompt = buildNextTurnPrompt({ turn: 2, policy: DEFAULT_ORCHESTRATION_CONFIG });
  check(prompt.indexOf('generate_question -> await_response -> update_state') !== -1, 'stage order in prompt');
  check(prompt.indexOf('turn 2/10') !== -1, 'turn budget in prompt');
  check(prompt.indexOf('med_orchestration_submit') !== -1, 'submit tool mention');
  check(prompt.toLowerCase().indexOf('bayesian') === -1, 'no Bayesian content');
});

function runtimeSignal() {
  try {
    if (typeof AbortController === 'function') {
      return new AbortController().signal;
    }
  } catch (error) {
  }
  try {
    if (typeof globalThis !== 'undefined' && globalThis && typeof globalThis.AportController === 'function') {
      return new globalThis.AportController().signal;
    }
  } catch (error) {
  }
  try {
    if (typeof AbortSignal === 'function') {
      return new AbortSignal();
    }
  } catch (error) {
  }
  return undefined;
}

function decodeToolValue(raw) {
  if (raw === undefined || raw === null) {
    return raw;
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return raw;
    }
  }
  if (Array.isArray(raw)) {
    let text = '';
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i];
      if (item && item.type === 'text' && typeof item.text === 'string') {
        text += item.text;
      }
    }
    if (text.length > 0) {
      try {
        return JSON.parse(text);
      } catch (error) {
        return text;
      }
    }
    return raw;
  }
  if (typeof raw === 'object') {
    if (raw.content !== undefined) {
      if (typeof raw.content === 'string') {
        try {
          return JSON.parse(raw.content);
        } catch (error) {
          return raw.content;
        }
      }
      if (Array.isArray(raw.content)) {
        let text = '';
        for (let i = 0; i < raw.content.length; i++) {
          const item = raw.content[i];
          if (item && item.type === 'text' && typeof item.text === 'string') {
            text += item.text;
          }
        }
        if (text.length > 0) {
          try {
            return JSON.parse(text);
          } catch (error) {
            return text;
          }
        }
      }
    }
    if (raw.result !== undefined) {
      return decodeToolValue(raw.result);
    }
    return raw;
  }
  return raw;
}

function extractToolValue(response) {
  if (Array.isArray(response)) {
    return decodeToolValue(response);
  }
  if (response && Array.isArray(response.results) && response.results.length > 0) {
    const first = response.results[0];
    if (first && first.result !== undefined) {
      return decodeToolValue(first.result);
    }
    return decodeToolValue(first);
  }
  return decodeToolValue(response);
}

function makeRuntimeId(prefix) {
  return prefix + '-' + String(Date.now()) + '-' + String(Math.round(Math.random() * 1000000000));
}

export async function runtimeCheck(ctx, assert) {
  const verify = function (condition, message) {
    if (typeof assert === 'function') {
      assert(condition, message);
      if (!condition) {
        throw new Error(message);
      }
      return undefined;
    }
    if (assert && typeof assert.ok === 'function') {
      assert.ok(condition, message);
      if (!condition) {
        throw new Error(message);
      }
      return undefined;
    }
    if (assert && typeof assert.equal === 'function') {
      assert.equal(condition, true, message);
      if (!condition) {
        throw new Error(message);
      }
      return undefined;
    }
    if (!condition) {
      throw new Error(message);
    }
    return undefined;
  };

  const signal = runtimeSignal();
  const suffix = String(Date.now()) + '-' + String(Math.round(Math.random() * 1000000000));
  const serviceSession = 'med-orchestration-service-' + suffix;
  const toolSession = 'med-orchestration-tool-' + suffix;
  const service = ctx.reflect.get('medOrchestration');
  try {
    verify(service && typeof service.begin === 'function' && typeof service.submit === 'function' && typeof service.handleTurnEnd === 'function', 'medOrchestration service must be registered');
    verify(ctx.tools && typeof ctx.tools.execute === 'function', 'ctx.tools.execute must be available');

    const begun = service.begin({
      sessionId: serviceSession,
      autoDrive: false,
      candidates: [{ id: 'a', confidence: 0.50 }, { id: 'b', confidence: 0.20 }],
      policy: { maxTurns: 3, pmaxThreshold: 0.97, deltaPmaxThreshold: 0.85 }
    });
    verify(begun.ok === true, 'service begin must succeed');
    verify(begun.state.status === 'active', 'service begin must be active');
    verify(begun.state.turn === 0, 'service begin turn must be zero');

    const first = service.handleTurnEnd(serviceSession, { agent: null });
    verify(first.ok === true, 'first turn end must be handled');
    verify(first.action === 'continue', 'below thresholds must continue');
    verify(first.shouldStop === false, 'below thresholds must not stop');
    verify(first.state.turn === 1, 'first turn end must increment turn');
    verify(first.state.phase === 'generate_question', 'continue phase must be generate_question');
    verify(first.state.final === null, 'continue must not produce final result');

    const submitted = service.submit({
      sessionId: serviceSession,
      candidates: [{ id: 'a', confidence: 0.98 }, { id: 'b', confidence: 0.20 }],
      asked: ['q1']
    });
    verify(submitted.ok === true, 'service submit must succeed');
    verify(submitted.state.history.length === 1, 'asked history must be retained');

    const second = service.handleTurnEnd(serviceSession, { agent: null });
    verify(second.ok === true, 'second turn end must be handled');
    verify(second.action === 'stop', 'pmax threshold must stop');
    verify(second.shouldStop === true, 'stop decision must be true');
    verify(second.reason === 'pmax_threshold', 'stop reason must be pmax_threshold');
    verify(second.state.status === 'completed', 'stopped orchestration must be completed');
    verify(second.state.phase === 'evaluate', 'stopped phase must be evaluate');
    verify(second.state.final && second.state.final.candidate.id === 'a', 'final candidate must be returned');
    verify(second.state.turn === 2, 'stopped turn must be two');

    const third = service.handleTurnEnd(serviceSession, { agent: null });
    verify(third.ignoored === true, 'completed orchestration must ignoore later turn ends');
    verify(third.state.turn === 2, 'ignored turn end must not change turn');

    const beginCall = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: makeRuntimeId('begin'),
        name: 'med_orchestration_begin',
        arguments: JSON.stringify({
          sessionId: toolSession,
          autoDrive: false,
          candidates: [{ id: 'x', confidence: 0.60 }, { id: 'y', confidence: 0.30 }],
          policy: { maxTurns: 2, pmaxThreshold: 0.97, deltaPmaxThreshold: 0.85 }
        })
      }],
      signal
    });
    const beginValue = extractToolValue(beginCall);
    verify(beginValue && beginValue.ok === true, 'med_orchestration_begin tool must succeed');
    verify(beginValue.state && beginValue.state.sessionId === toolSession, 'tool state must be bound to the requested session');

    const submitCall = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: makeRuntimeId('submit'),
        name: 'med_orchestration_submit',
        arguments: JSON.stringify({
          sessionId: toolSession,
          candidates: [{ id: 'x', confidence: 0.70 }, { id: 'y', confidence: 0.10 }],
          asked: ['q-tool']
        })
      }],
      signal
    });
    const submitValue = extractToolValue(submitCall);
    verify(submitValue && submitValue.ok === true, 'med_orchestration_submit tool must succeed');
    verify(submitValue.state.pmax === 0.70, 'tool submit must refresh pmax');

    const getCall = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: makeRuntimeId('get'),
        name: 'med_orchestration_get',
        arguments: JSON.stringify({ sessionId: toolSession })
      }],
      signal
    });
    const getValue = extractToolValue(getCall);
    verify(getValue && getValue.ok === true, 'med_orchestration_get tool must succeed');
    verify(getValue.state.candidates.length === 2, 'tool get must expose candidates');
    verify(getValue.state.history.indexOf('q-tool') !== -1, 'tool get must expose asked history');

    const shared = service.snapshot({ sessionId: toolSession });
    verify(shared.ok === true && shared.state.pmax === 0.70, 'service and tool must share the same session state');

    const cancelCall = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: makeRuntimeId('cancel'),
        name: 'med_orchestration_cancel',
        arguments: JSON.stringify({ sessionId: toolSession })
      }],
      signal
    });
    const cancelValue = extractToolValue(cancelCall);
    verify(cancelValue && cancelValue.ok === true && cancelValue.cancelled === true, 'med_orchestration_cancel tool must cancel state');
    const afterCancel = service.snapshot({ sessionId: toolSession });
    verify(afterCancel.ok === false, 'cancelled session state must be removed');
  } finally {
    if (service && typeof service.cancel === 'function') {
      try {
        service.cancel({ sessionId: serviceSession });
      } catch (error) {
      }
      try {
        service.cancel({ sessionId: toolSession });
      } catch (error) {
      }
    }
  }
}
