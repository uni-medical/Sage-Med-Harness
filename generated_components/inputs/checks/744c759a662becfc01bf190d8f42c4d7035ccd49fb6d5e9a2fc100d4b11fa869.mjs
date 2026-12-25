const SERVICE_NAME = 'retrievalEvidenceIntegrationControl';
const DEFAULT_SCOPE = '__retrieval_default__';

function nonEmpty(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function collectText(value, output, seen, depth) {
  if (value === null || value === undefined || depth > 12) return;
  if (typeof value === 'string') {
    output.push(value);
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      collectText(value[index], output, seen, depth + 1);
    }
    return;
  }
  if (typeof value.text === 'string') output.push(value.text);
  else if (value.text && typeof value.text === 'object') collectText(value.text, output, seen, depth + 1);
  if (typeof value.content === 'string') output.push(value.content);
  else if (value.content && typeof value.content === 'object') collectText(value.content, output, seen, depth + 1);
  if (value.sections !== undefined) collectText(value.sections, output, seen, depth + 1);
  if (value.contexts !== undefined) collectText(value.contexts, output, seen, depth + 1);
  if (value.messages !== undefined) collectText(value.messages, output, seen, depth + 1);
  if (value.parts !== undefined) collectText(value.parts, output, seen, depth + 1);
}

function readText(value) {
  const output = [];
  collectText(value, output, new Set(), 0);
  return output.length > 0 ? output.join('\n') : '';
}

function candidateSessionIds(agent) {
  const ids = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ids.push(trimmed);
  };
  if (agent && typeof agent === 'object') {
    add(agent.sessionId);
    if (typeof agent.session === 'string') add(agent.session);
    if (agent.session && typeof agent.session === 'object') {
      add(agent.session.sessionId);
      add(agent.session.id);
    }
    if (agent.meta && typeof agent.meta === 'object') {
      add(agent.meta.sessionId);
      if (agent.meta.session && typeof agent.meta.session === 'object') {
        add(agent.meta.session.id);
        add(agent.meta.session.sessionId);
      }
    }
    add(agent.id);
  }
  return ids;
}

function isTypeError(error) {
  return error instanceof TypeError || Boolean(error && error.name === 'TypeError');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') assert.fail('unexpected role: ' + role);

  const ctrl = ctx.reflect.get(SERVICE_NAME);
  assert.ok(ctrl && typeof ctrl === 'object', SERVICE_NAME + ' service must be registered');
  for (const methodName of ['getState', 'setEnabled', 'handleRequest', 'acceptEvidence', 'reset']) {
    assert.equal(typeof ctrl[methodName], 'function', SERVICE_NAME + '.' + methodName + ' must be callable');
  }

  const initial = ctrl.getState();
  const initialEnabled = initial && typeof initial.enabled === 'boolean' ? initial.enabled : true;
  const rid = globalThis.crypto.randomUUID();
  const marker = '[' + SERVICE_NAME + ']';
  const evidenceId = 'rc-ev-' + rid;
  const sourceRef = 'rc-ref-' + rid;
  const evidenceText = 'synthetic runtime evidence ' + rid;
  const query = 'synthetic retrieval query ' + rid;

  const originalExecute = ctx.tools.execute;
  const receivedCalls = [];
  ctx.tools.execute = async (batch) => {
    const batchCalls = batch && Array.isArray(batch.calls) ? batch.calls : [];
    for (let index = 0; index < batchCalls.length; index += 1) {
      const call = batchCalls[index];
      receivedCalls.push({ id: call.id, name: call.name, arguments: call.arguments });
    }
    return await originalExecute.call(ctx.tools, batch);
  };

  try {
    ctrl.reset();
    ctrl.setEnabled(true);

    const callsBeforePending = receivedCalls.length;
    const pending = await ctrl.handleRequest({
      requestId: 'rc-need-' + rid,
      needEvidence: true,
      query
    });
    assert.equal(pending.enabled, true);
    assert.equal(pending.needEvidence, true);
    assert.ok(
      pending.status === 'insufficient' || pending.status === 'ready',
      'enabled evidence request must yield an insufficient or ready state, got ' + pending.status
    );
    const pc = receivedCalls.slice(callsBeforePending);
    if (pending.callTrace) {
      assert.equal(pc.length, 1, 'trace must match one new call');
      assert.equal(pc[0].id, pending.callTrace.id, 'call id must match trace');
      assert.equal(pc[0].name, pending.callTrace.toolName, 'call target must match trace');
      assert.equal(pending.callTrace.query, query, 'trace query must match request');
      assert.ok(Object.values(JSON.parse(pc[0].arguments)).includes(query), 'call arguments must carry query');
    } else {
      assert.equal(pc.length, 0, 'no trace means no new call');
      assert.equal(pending.status, 'insufficient', 'no retrieval must be insufficient');
    }

    let badNeedRejected = false;
    try {
      await ctrl.handleRequest({ needEvidence: 'yes', query });
    } catch (error) {
      badNeedRejected = isTypeError(error);
    }
    assert.ok(badNeedRejected, 'non-boolean needEvidence must be rejected');

    let badQueryRejected = false;
    try {
      await ctrl.handleRequest({ needEvidence: true, query: 42 });
    } catch (error) {
      badQueryRejected = isTypeError(error);
    }
    assert.ok(badQueryRejected, 'non-string query must be rejected');

    const pendingPrompt = readText(await ctx.systemPrompt.assemble({}));
    assert.ok(pendingPrompt.includes(marker), 'need-evidence request must mount the dynamic evidence section');
    if (pending.status === 'insufficient') {
      assert.ok(pendingPrompt.includes('Evidence insufficient'), 'insufficient retrieval must be marked in the prompt');
      assert.ok(!pendingPrompt.includes('Citation associations:'), 'insufficient retrieval must not expose citation associations');
    } else {
      assert.ok(!pendingPrompt.includes('Evidence insufficient'), 'ready retrieval must not be marked insufficient');
    }

    const accepted = await ctrl.acceptEvidence([
      { id: evidenceId, sourceRef, text: evidenceText },
      { id: evidenceId, sourceRef: 'dup-' + rid, text: 'duplicate ' + rid },
      { id: '', sourceRef: 'bad-' + rid, text: 'bad ' + rid }
    ]);
    assert.equal(accepted.status, 'ready');
    assert.equal(accepted.evidence.length, 1);
    assert.equal(accepted.evidence[0].id, evidenceId);
    assert.equal(accepted.evidence[0].sourceRef, sourceRef);
    assert.equal(accepted.evidence[0].text, evidenceText);
    assert.equal(accepted.citations.length, 1);
    assert.equal(accepted.citations[0].label, 'E1');
    assert.equal(accepted.citations[0].evId, evidenceId);
    assert.equal(accepted.citations[0].sourceRef, sourceRef);

    const readyPrompt = readText(await ctx.systemPrompt.assemble({}));
    assert.ok(readyPrompt.includes(marker), 'accepted evidence must mount the dynamic evidence section');
    assert.ok(readyPrompt.includes(evidenceText), 'accepted evidence text must appear in the assembled prompt');
    assert.ok(readyPrompt.includes(sourceRef), 'accepted source must appear in the assembled prompt');
    assert.ok(readyPrompt.includes('[E1]'), 'citation label must appear in the assembled prompt');
    assert.ok(readyPrompt.includes('Citation associations:'), 'citation associations must appear in the prompt');
    assert.ok(
      readyPrompt.includes('[E1] -> ' + sourceRef + ' (' + evidenceId + ')'),
      'citation association must bind label to evidence id and source ref'
    );
    assert.ok(!readyPrompt.includes('Evidence insufficient'), 'integrated evidence must not be marked insufficient');

    const callsBeforeStopped = receivedCalls.length;
    const stopped = ctrl.setEnabled(false);
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.status, 'disabled');
    assert.equal(stopped.evidence.length, 0);
    assert.equal(stopped.citations.length, 0);
    assert.equal(stopped.callTrace, null);
    assert.equal(receivedCalls.length, callsBeforeStopped, 'stopping must not call retrieval');

    const stoppedPrompt = readText(await ctx.systemPrompt.assemble({}));
    assert.ok(!stoppedPrompt.includes(marker), 'disabled control must not render the evidence section');
    assert.ok(!stoppedPrompt.includes(evidenceText), 'disabled control must not leak cleared evidence');

    const callsBeforeDisabledRequest = receivedCalls.length;
    const disabledRequest = await ctrl.handleRequest({
      requestId: 'rc-off-' + rid,
      needEvidence: true,
      query
    });
    assert.equal(disabledRequest.status, 'disabled');
    assert.equal(disabledRequest.evidence.length, 0);
    assert.equal(disabledRequest.citations.length, 0);
    assert.equal(disabledRequest.callTrace, null);
    assert.equal(receivedCalls.length, callsBeforeDisabledRequest, 'disabled request must not call retrieval');

    ctrl.setEnabled(true);
    const callsBeforeNotNeeded = receivedCalls.length;
    const notNeeded = await ctrl.handleRequest({
      requestId: 'rc-nn-' + rid,
      needEvidence: false
    });
    assert.equal(notNeeded.status, 'not-needed');
    assert.equal(notNeeded.evidence.length, 0);
    assert.equal(notNeeded.citations.length, 0);
    assert.equal(receivedCalls.length, callsBeforeNotNeeded, 'not-needed state must not call retrieval');

    const notNeededPrompt = readText(await ctx.systemPrompt.assemble({}));
    assert.ok(!notNeededPrompt.includes(marker), 'not-needed state must not render the evidence section');
    assert.ok(!notNeededPrompt.includes(evidenceText), 'not-needed state must not retain cleared evidence');

    ctrl.reset();
    const afterReset = ctrl.getState();
    assert.equal(afterReset.status, 'not-needed');
    assert.equal(afterReset.evidence.length, 0);
    assert.equal(afterReset.callTrace, null);
  } finally {
    try {
      ctrl.setEnabled(initialEnabled);
    } finally {
      try {
        ctrl.reset();
      } finally {
        ctx.tools.execute = originalExecute;
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') assert.fail('unexpected role: ' + role);

  const ctrl = ctx.reflect.get(SERVICE_NAME);
  assert.ok(ctrl && typeof ctrl === 'object', SERVICE_NAME + ' service must be registered');
  for (const methodName of ['getState', 'setEnabled', 'handleRequest', 'acceptEvidence', 'reset']) {
    assert.equal(typeof ctrl[methodName], 'function', SERVICE_NAME + '.' + methodName + ' must be callable');
  }

  const initial = ctrl.getState();
  const initialEnabled = initial && typeof initial.enabled === 'boolean' ? initial.enabled : true;
  const rid = globalThis.crypto.randomUUID();
  const marker = '[' + SERVICE_NAME + ']';
  const evidenceId = 'int-ev-' + rid;
  const sourceRef = 'int-ref-' + rid;
  const evidenceText = 'synthetic integration evidence ' + rid;
  const preparedScopes = [];
  const preparedRecords = [];

  try {
    const positive = await runTask({
      prompt: 'Please handle this synthetic integration turn ' + rid + '.',
      responses: ['Acknowledged synthetic integration turn ' + rid + '.'],
      async before(agent) {
        ctrl.setEnabled(true);
        const scopes = [undefined];
        const seen = new Set();
        seen.add(DEFAULT_SCOPE);
        for (const candidate of candidateSessionIds(agent)) {
          if (!seen.has(candidate)) {
            seen.add(candidate);
            scopes.push(candidate);
          }
        }
        for (let index = 0; index < scopes.length; index += 1) {
          const scope = scopes[index];
          preparedScopes.push(scope);
          ctrl.reset(scope);
          const scopeFields = scope === undefined ? {} : { sessionId: scope };
          const pending = await ctrl.handleRequest({
            ...scopeFields,
            requestId: 'int-need-' + rid + '-' + index,
            needEvidence: true,
            query: 'synthetic integration retrieval ' + rid
          });
          const accepted = await ctrl.acceptEvidence(
            [{ id: evidenceId, sourceRef, text: evidenceText }],
            scopeFields
          );
          preparedRecords.push({
            scope,
            pendingStatus: pending.status,
            acceptedStatus: accepted.status
          });
        }
      }
    });

    assert.ok(preparedRecords.length > 0, 'integration before hook must prepare at least one evidence scope');
    assert.ok(
      preparedRecords.some((entry) => entry.acceptedStatus === 'ready'),
      'at least one prepared scope must accept evidence'
    );
    assert.ok(positive.requests.length >= 1, 'positive runTask must issue at least one model request');

    const positivePrompt = readText(positive.requests[0].messages);
    assert.ok(positivePrompt.includes(marker), 'real turn must include the dynamic evidence section');
    assert.ok(positivePrompt.includes(evidenceText), 'real turn must include accepted synthetic evidence');
    assert.ok(positivePrompt.includes(sourceRef), 'real turn must include the evidence source reference');
    assert.ok(positivePrompt.includes('[E1]'), 'real turn must include the citation label');
    assert.ok(positivePrompt.includes('Citation associations:'), 'real turn must include citation associations');
    assert.ok(!positivePrompt.includes('Evidence insufficient'), 'real turn with accepted evidence must not mark insufficient');

    let sawReadyState = false;
    for (const entry of preparedRecords) {
      if (entry.acceptedStatus !== 'ready') continue;
      const snap = ctrl.getState(entry.scope);
      if (
        snap &&
        snap.status === 'ready' &&
        Array.isArray(snap.evidence) &&
        snap.evidence.some((item) => item.id === evidenceId)
      ) {
        sawReadyState = true;
      }
    }
    assert.ok(sawReadyState, 'service must expose ready evidence for the prepared scope');

    ctrl.setEnabled(false);
    const stopped = ctrl.getState();
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.status, 'disabled');
    assert.equal(stopped.evidence.length, 0);
    assert.equal(stopped.callTrace, null);

    const negative = await runTask({
      prompt: 'Please handle this negative synthetic integration turn ' + rid + '.',
      responses: ['Acknowledged negative synthetic integration turn ' + rid + '.']
    });
    assert.ok(negative.requests.length >= 1, 'negative runTask must issue at least one model request');
    const negativePrompt = readText(negative.requests[0].messages);
    assert.ok(!negativePrompt.includes(marker), 'disabled control must not inject the evidence section in a real turn');
    assert.ok(!negativePrompt.includes(evidenceText), 'disabled control must not inject cleared evidence in a real turn');
    assert.ok(!negativePrompt.includes('[E1]'), 'disabled control must not inject a citation label in a real turn');
  } finally {
    try {
      ctrl.setEnabled(initialEnabled);
    } finally {
      try {
        ctrl.reset();
      } finally {
        for (const scope of preparedScopes) {
          if (scope !== undefined) ctrl.reset(scope);
        }
      }
    }
  }
}
