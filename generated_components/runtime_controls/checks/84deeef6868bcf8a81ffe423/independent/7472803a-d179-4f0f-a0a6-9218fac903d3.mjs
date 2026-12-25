function errorMessage(err) {
  if (err && typeof err.message === 'string') return err.message;
  return String(err);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function payloadText(payload) {
  if (!payload) return '';
  const parts = [];
  if (Array.isArray(payload.content)) {
    for (const part of payload.content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part.text === 'string') parts.push(part.text);
    }
  } else if (typeof payload.content === 'string') {
    parts.push(payload.content);
  } else if (typeof payload.text === 'string') {
    parts.push(payload.text);
  }
  return parts.join('\n');
}

function collectStrings(value, out, seen, depth) {
  if (depth > 10 || value === null || value === undefined) return;
  const kind = typeof value;
  if (kind === 'string') {
    out.push(value);
    return;
  }
  if (kind !== 'object' && kind !== 'function') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, seen, depth + 1);
    return;
  }
  for (const key of Object.keys(value)) {
    collectStrings(value[key], out, seen, depth + 1);
  }
}

function requestText(request) {
  const texts = [];
  const target = request && request.messages !== undefined ? request.messages : request;
  collectStrings(target, texts, new Set(), 0);
  return texts.join('\n');
}

function requestHasText(request, needle) {
  return requestText(request).indexOf(needle) !== -1;
}

function sessionIdOf(agent) {
  if (agent && agent.session && isNonEmptyString(agent.session.id)) return agent.session.id;
  if (agent && isNonEmptyString(agent.id)) return agent.id;
  return null;
}

function installSpy(agent, rec) {
  if (!agent || rec.wrapped) return;
  rec.wrapped = true;
  if (typeof agent.followup === 'function') {
    const original = agent.followup;
    try {
      agent.followup = function(...args) {
        rec.followups.push(args[0]);
        return original.apply(this, args);
      };
      rec.rawFollowup = original;
    } catch (err) {
      rec.spyError = (rec.spyError ? rec.spyError + ';' : '') + 'followup:' + errorMessage(err);
    }
  }
  if (typeof agent.cancel === 'function') {
    const original = agent.cancel;
    try {
      agent.cancel = function(...args) {
        rec.cancels.push(args.length);
        return original.apply(this, args);
      };
      rec.rawCancel = original;
    } catch (err) {
      rec.spyError = (rec.spyError ? rec.spyError + ';' : '') + 'cancel:' + errorMessage(err);
    }
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const api = ctx.reflect.get('maxRoundForcedConclusion');
  assert.ok(api && typeof api === 'object', 'service maxRoundForcedConclusion is not registered');
  assert.equal(typeof api.configure, 'function', 'configure service is missing');
  assert.equal(typeof api.getStatus, 'function', 'getStatus service is missing');
  assert.equal(typeof api.reportInteractionRound, 'function', 'reportInteractionRound service is missing');
  assert.equal(typeof api.markConclusive, 'function', 'markConclusive service is missing');
  assert.equal(typeof api.getState, 'function', 'getState service is missing');
  assert.equal(typeof api.clearSession, 'function', 'clearSession service is missing');

  const tag = globalThis.crypto.randomUUID();
  const terminalPrompt = 'Acceptance terminal prompt ' + tag + ': use only available information and provide the best possible diagnosis.';
  const records = [];

  let cfg = api.configure({});
  assert.equal(cfg.ok, false, 'empty configuration must keep the plugin inactive');
  assert.ok(Array.isArray(cfg.errors), 'configuration errors must be an array');
  assert.ok(cfg.errors.includes('missing:maxInteractionRounds'), 'missing maxInteractionRounds must be reported');
  assert.ok(cfg.errors.includes('missing:conclusionPrompt'), 'missing conclusionPrompt must be reported');

  let status = api.getStatus();
  assert.equal(status.plugin, 'max-round-forced-conclusion');
  assert.equal(status.ready, false);
  assert.equal(status.maxInteractionRounds, null);
  assert.equal(status.hasPrompt, false);
  assert.ok(status.errors.includes('missing:maxInteractionRounds'));
  assert.ok(status.errors.includes('missing:conclusionPrompt'));

  cfg = api.configure({ maxInteractionRounds: 0, conclusionPrompt: terminalPrompt });
  assert.equal(cfg.ok, false);
  assert.ok(cfg.errors.includes('invalid:maxInteractionRounds'));

  cfg = api.configure({ maxInteractionRounds: 3, conclusionPrompt: '   ' });
  assert.equal(cfg.ok, false);
  assert.ok(cfg.errors.includes('invalid:conclusionPrompt'));

  async function createTracked(label) {
    const sessionId = 'max-round-check-' + role + '-' + label + '-' + tag;
    const handle = await ctx.agents.create({ sessionId });
    assert.ok(handle && handle.agent, 'agent creation failed for ' + label);
    const rec = {
      sessionId,
      handle,
      agent: handle.agent,
      followups: [],
      cancels: [],
      wrapped: false,
      spyError: null
    };
    for (let i = 0; i < 8; i = i + 1) {
      if (api.getState(sessionId).found) break;
      await Promise.resolve();
    }
    assert.equal(api.getState(sessionId).found, true, 'new agent session was not tracked: ' + sessionId);
    installSpy(handle.agent, rec);
    records.push(rec);
    return rec;
  }

  try {
    const disabled = await createTracked('config-disabled');
    assert.equal(disabled.spyError, null, 'host calls could not be observed: ' + disabled.spyError);
    const disabledAttempt = api.reportInteractionRound(disabled.sessionId);
    assert.equal(disabledAttempt.action, 'none', 'inactive plugin must not perform an action');
    assert.equal(disabledAttempt.reason, 'config-invalid');
    assert.ok(Array.isArray(disabledAttempt.configErrors));
    assert.ok(disabledAttempt.configErrors.includes('invalid:conclusionPrompt'));
    assert.equal(disabled.followups.length, 0);
    assert.equal(disabled.cancels.length, 0);
    assert.equal(api.getState(disabled.sessionId).round, 0);

    cfg = api.configure({ maxInteractionRounds: 3, conclusionPrompt: terminalPrompt });
    assert.equal(cfg.ok, true, 'valid configuration must be accepted');
    assert.equal(cfg.errors.length, 0);
    status = api.getStatus();
    assert.equal(status.ready, true);
    assert.equal(status.maxInteractionRounds, 3);
    assert.equal(status.hasPrompt, true);

    const below = await createTracked('below-limit');
    assert.equal(below.spyError, null, 'host calls could not be observed: ' + below.spyError);
    let belowState = api.getState(below.sessionId);
    assert.equal(belowState.found, true);
    assert.equal(belowState.round, 0);
    assert.equal(belowState.phase, 'running');
    assert.equal(belowState.conclusive, false);

    for (let i = 1; i < 3; i = i + 1) {
      const step = api.reportInteractionRound(below.sessionId);
      assert.equal(step.action, 'none', 'round below the limit must not force a conclusion');
      assert.equal(step.round, i);
      assert.equal(below.followups.length, 0);
      assert.equal(below.cancels.length, 0);
    }
    belowState = api.getState(below.sessionId);
    assert.equal(belowState.round, 2);
    assert.equal(belowState.phase, 'running');
    assert.equal(belowState.conclusive, false);

    const force = await createTracked('force');
    assert.equal(force.spyError, null, 'host calls could not be observed: ' + force.spyError);
    for (let i = 1; i < 3; i = i + 1) {
      const step = api.reportInteractionRound(force.sessionId);
      assert.equal(step.action, 'none');
      assert.equal(step.round, i);
      assert.equal(force.followups.length, 0);
      assert.equal(force.cancels.length, 0);
    }

    const forced = api.reportInteractionRound(force.sessionId);
    assert.equal(forced.action, 'force');
    assert.equal(forced.phase, 'forcing');
    assert.equal(forced.round, 3);
    assert.equal(force.followups.length, 1, 'terminal prompt must be injected once at the round limit');
    assert.ok(payloadText(force.followups[0]).includes(terminalPrompt), 'injected terminal prompt must be the configured one');
    assert.equal(force.cancels.length, 0, 'session must not end before the terminal answer turn/end');
    let forceState = api.getState(force.sessionId);
    assert.equal(forceState.found, true);
    assert.equal(forceState.round, 3);
    assert.equal(forceState.conclusive, false);
    assert.equal(forceState.phase, 'forcing');

    const ended = api.reportInteractionRound(force.sessionId);
    assert.equal(ended.action, 'end');
    assert.equal(ended.ended, true);
    assert.equal(ended.phase, 'ended');
    assert.equal(ended.round, 3);
    assert.equal(force.cancels.length, 1, 'agent.cancel must be called once after the terminal turn/end');
    assert.equal(force.followups.length, 1);
    assert.equal(api.getState(force.sessionId).found, false, 'ended session state must be cleared');

    const afterEnd = api.reportInteractionRound(force.sessionId);
    assert.equal(afterEnd.action, 'none');
    assert.equal(force.cancels.length, 1);
    assert.equal(force.followups.length, 1);

    const conclusive = await createTracked('conclusive');
    assert.equal(conclusive.spyError, null, 'host calls could not be observed: ' + conclusive.spyError);
    const firstRound = api.reportInteractionRound(conclusive.sessionId);
    assert.equal(firstRound.action, 'none');
    assert.equal(firstRound.round, 1);
    const marked = api.markConclusive(conclusive.sessionId, true);
    assert.ok(marked && typeof marked === 'object');
    for (let i = 0; i < 4; i = i + 1) {
      const step = api.reportInteractionRound(conclusive.sessionId);
      assert.equal(step.action, 'none', 'conclusive session must not be forced');
    }
    assert.equal(conclusive.followups.length, 0, 'conclusive session must not receive the terminal prompt');
    assert.equal(conclusive.cancels.length, 0, 'conclusive session must not be canceled by this rule');
  } finally {
    for (const rec of records) {
      try {
        api.clearSession(rec.sessionId);
      } catch (err) {}
      try {
        if (rec.agent && typeof rec.agent.cancel === 'function') {
          const result = rec.agent.cancel();
          if (result && typeof result.then === 'function') {
            try {
              await result;
            } catch (err) {}
          }
        }
      } catch (err) {}
      try {
        if (rec.handle && typeof rec.handle.dispose === 'function') {
          await rec.handle.dispose();
        }
      } catch (err) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const api = ctx.reflect.get('maxRoundForcedConclusion');
  assert.ok(api && typeof api === 'object', 'service maxRoundForcedConclusion is not registered');
  assert.equal(typeof runTask, 'function', 'runTask is required for integrationCheck');

  const tag = globalThis.crypto.randomUUID();
  const terminalPrompt = 'Integration terminal prompt ' + tag + ': provide the best possible diagnosis from available information.';
  const observed = [];

  try {
    let cfg = api.configure({ maxInteractionRounds: 2, conclusionPrompt: terminalPrompt });
    assert.equal(cfg.ok, true);

    const negative = {
      followups: [],
      cancels: [],
      wrapped: false,
      spyError: null,
      sessionId: null,
      agent: null
    };
    observed.push(negative);

    const negativeResult = await runTask({
      prompt: 'Integration task ' + tag + ': answer normally in this one round.',
      responses: ['Below-limit answer.', 'This second response must not be requested below the limit.'],
      before(agent) {
        negative.agent = agent;
        negative.sessionId = sessionIdOf(agent);
        installSpy(agent, negative);
      },
      after(agent) {
        if (!negative.sessionId) negative.sessionId = sessionIdOf(agent);
      }
    });

    assert.ok(negativeResult && Array.isArray(negativeResult.requests), 'runTask did not return requests');
    assert.ok(negativeResult.requests.length >= 1, 'expected at least one model request');
    for (const req of negativeResult.requests) {
      assert.equal(requestHasText(req, terminalPrompt), false, 'terminal prompt must not be injected before the round limit');
    }
    assert.equal(
      negative.followups.filter((payload) => payloadText(payload).includes(terminalPrompt)).length,
      0,
      'below-limit session must not receive the terminal prompt'
    );
    assert.ok(isNonEmptyString(negative.sessionId), 'could not resolve the negative session id');
    const negativeState = api.getState(negative.sessionId);
    assert.equal(negativeState.found, true, 'below-limit session must remain tracked');
    assert.equal(negativeState.round, 1, 'one real turn/end must be counted');
    assert.equal(negativeState.phase, 'running');
    assert.equal(negativeState.conclusive, false);

    cfg = api.configure({ maxInteractionRounds: 1, conclusionPrompt: terminalPrompt });
    assert.equal(cfg.ok, true);

    const positive = {
      followups: [],
      cancels: [],
      wrapped: false,
      spyError: null,
      sessionId: null,
      agent: null
    };
    observed.push(positive);

    const positiveResult = await runTask({
      prompt: 'Integration task ' + tag + ': provide an initial answer.',
      responses: [
        'Initial answer before the forced conclusion.',
        'Best possible diagnosis using only the available information.'
      ],
      before(agent) {
        positive.agent = agent;
        positive.sessionId = sessionIdOf(agent);
        installSpy(agent, positive);
      },
      after(agent) {
        if (!positive.sessionId) positive.sessionId = sessionIdOf(agent);
      }
    });

    assert.ok(positiveResult && Array.isArray(positiveResult.requests), 'runTask did not return requests');
    assert.ok(positiveResult.requests.length >= 2, 'forced terminal prompt must produce another real model request');
    assert.equal(
      requestHasText(positiveResult.requests[0], terminalPrompt),
      false,
      'terminal prompt must not appear in the first request before the turn/end'
    );
    assert.equal(
      requestHasText(positiveResult.requests[1], terminalPrompt),
      true,
      'second request must contain the configured terminal prompt'
    );
    const injected = positive.followups.filter((payload) => payloadText(payload).includes(terminalPrompt));
    assert.equal(injected.length, 1, 'terminal prompt must be injected exactly once');
    assert.ok(isNonEmptyString(positive.sessionId), 'could not resolve the positive session id');
    const positiveState = api.getState(positive.sessionId);
    assert.equal(positiveState.found, false, 'forcing session must be ended and its state cleared');
    assert.ok(positive.cancels.length >= 1, 'host agent.cancel must be invoked to end the session');
  } finally {
    for (const rec of observed) {
      if (rec.sessionId) {
        try {
          api.clearSession(rec.sessionId);
        } catch (err) {}
      }
      try {
        if (rec.agent && typeof rec.agent.cancel === 'function') {
          const result = rec.agent.cancel();
          if (result && typeof result.then === 'function') {
            try {
              await result;
            } catch (err) {}
          }
        }
      } catch (err) {}
    }
  }
}
