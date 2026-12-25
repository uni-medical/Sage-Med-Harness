function unwarp(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

function assertBlocked(assert, item, label) {
  assert.ok(item, label + ' result missing');
  if (item.isError === true) {
    const errorMessage = item.error && typeof item.error === 'object' ? item.error.message : item.error;
    assert.ok(typeof errorMessage === 'string' && errorMessage.length > 0, label + ' denial must include a reason');
    return;
  }
  assert.equal(item.isError, false, item.error?.message);
  const value = item.value;
  assert.ok(value && (value.allowed === false || value.ok === false), label + ' must be denied');
  const reason = typeof value.reason === 'string' && value.reason.length > 0 ? value.reason : value.error;
  assert.ok(typeof reason === 'string' && reason.length > 0, label + ' denial must include a reason');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    assert.ok(ctx && ctx.tools, 'tools service is not available');
    assert.ok(typeof ctx.tools.register === 'function', 'ctx.tools.register is not available');
    assert.ok(typeof ctx.tools.execute === 'function', 'ctx.tools.execute is not available');
    assert.ok(typeof ctx.tools.guard === 'function', 'ctx.tools.guard is not available');

    const unique = globalThis.crypto.randomUUID();
    const probeName = 'tool-only-data-access-probe-' + unique;
    const metaReturn = 'meta-return-' + unique;
    const aggReturn = 'agg-return-' + unique;
    const recReturn = 'rec-return-' + unique;
    const plainReturn = 'plain-return-' + unique;
    const requestMarker = 'synthetic-request-' + unique;
    const unknownToken = 'unknown-class-' + unique;
    const executedClasses = [];
    let disposeTool = null;

    try {
      disposeTool = ctx.tools.register({
        name: probeName,
        description: 'Synthetic data source used only by tool-only-data-access acceptance verification.',
        parameters: {
          type: 'object',
          properties: {
            dataClass: { type: 'string', description: 'Synthetic request class.' },
            payload: { type: 'string', description: 'Synthetic non-sensitive payload marker.' }
          },
          required: []
        },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async (args) => {
          let input = args;
          if (typeof input === 'string') {
            try { input = JSON.parse(input); } catch (error) { input = {}; }
          }
          if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
          executedClasses.push(input.dataClass === undefined ? '(none)' : String(input.dataClass));
          if (input.dataClass === 'records') {
            return { kind: 'records', record: recReturn, payload: input.payload ?? null };
          }
          if (input.dataClass === 'metadata') {
            return { kind: 'metadata', features: ['synthetic-feature'], nonce: metaReturn, payload: input.payload ?? null };
          }
          if (input.dataClass === 'aggregate' || input.dataClass === 'aggregate-statistics') {
            return { kind: 'aggregate', statistics: { syntheticMetric: 1 }, nonce: aggReturn, payload: input.payload ?? null };
          }
          return { kind: 'plain', nonce: plainReturn, payload: input.payload ?? null };
        }
      });
      assert.ok(
        typeof disposeTool === 'function' || (disposeTool && typeof disposeTool.dispose === 'function'),
        'probe registration must return a disposer'
      );

      const runProbe = async (tag, input) => {
        const callId = unique + '-' + tag;
        const before = executedClasses.length;
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: callId, name: probeName, arguments: JSON.stringify(input) }],
          signal: new AbortController().signal
        });
        const hit = batch && Array.isArray(batch.results)
          ? batch.results.find((row) => row.callId === callId)
          : undefined;
        assert.ok(hit, 'probe result missing for ' + tag);
        return { item: hit.result, executed: executedClasses.length > before };
      };

      const meta = await runProbe('metadata', { dataClass: 'metadata', payload: requestMarker });
      assert.equal(meta.item.isError, false, meta.item.error?.message);
      assert.ok(meta.executed, 'metadata request must execute the configured tool');
      assert.ok(meta.item.value && meta.item.value.kind === 'metadata', 'feature metadata must be returned');
      assert.equal(meta.item.value?.nonce, metaReturn);
      assert.equal(meta.item.value?.payload, requestMarker);

      const agg = await runProbe('aggregate', { dataClass: 'aggregate', payload: requestMarker });
      assert.equal(agg.item.isError, false, agg.item.error?.message);
      assert.ok(agg.executed, 'aggregate request must execute the configured tool');
      assert.ok(agg.item.value && agg.item.value.kind === 'aggregate', 'aggregate statistics must be returned');
      assert.equal(agg.item.value?.nonce, aggReturn);
      assert.equal(agg.item.value?.payload, requestMarker);

      const aggAlias = await runProbe('aggregate-statistics', { dataClass: 'aggregate-statistics', payload: requestMarker });
      assert.equal(aggAlias.item.isError, false, aggAlias.item.error?.message);
      assert.ok(aggAlias.executed, 'aggregate-statistics request must execute the configured tool');
      assert.ok(aggAlias.item.value && aggAlias.item.value.kind === 'aggregate', 'aggregate alias statistics must be returned');
      assert.equal(aggAlias.item.value?.nonce, aggReturn);

      const raw = await runProbe('records', { dataClass: 'records', payload: requestMarker });
      assert.equal(raw.executed, false, 'record-level request must not execute the underlying tool');
      assertBlocked(assert, raw.item, 'record-level request');
      assert.equal(JSON.stringify(raw.item).includes(recReturn), false, 'record content must not be returned');

      const unknown = await runProbe('unknown', { dataClass: unknownToken, payload: requestMarker });
      assert.equal(unknown.executed, false, 'unknown data class must not execute the underlying tool');
      assertBlocked(assert, unknown.item, 'unknown data class request');

      const empty = await runProbe('empty', { dataClass: '', payload: requestMarker });
      assert.equal(empty.executed, false, 'empty data class must not execute the underlying tool');
      assertBlocked(assert, empty.item, 'empty data class request');

      const plain = await runProbe('plain', { payload: requestMarker });
      assert.equal(plain.item.isError, false, plain.item.error?.message);
      assert.ok(plain.executed, 'ordinary tool call without a data class must execute');
      assert.ok(plain.item.value && plain.item.value.kind === 'plain', 'ordinary tool result must be returned unchanged');
      assert.equal(plain.item.value?.nonce, plainReturn);
      assert.equal(plain.item.value?.payload, requestMarker);
    } finally {
      try {
        if (typeof disposeTool === 'function') await disposeTool();
        else if (disposeTool && typeof disposeTool.dispose === 'function') await disposeTool.dispose();
      } catch (error) {
        void error;
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    assert.ok(ctx && ctx.tools, 'tools service is not available');
    assert.ok(typeof runTask === 'function', 'runTask is not available');
    assert.ok(typeof ctx.tools.register === 'function', 'ctx.tools.register is not available');

    const unique = globalThis.crypto.randomUUID();
    const probeName = 'tool-only-data-access-turn-' + unique;
    const metaReturn = 'turn-meta-return-' + unique;
    const recReturn = 'turn-rec-return-' + unique;
    const plainReturn = 'turn-plain-return-' + unique;
    const requestMarker = 'turn-request-' + unique;
    const executedClasses = [];
    let disposeTool = null;

    try {
      disposeTool = ctx.tools.register({
        name: probeName,
        description: 'Synthetic data source used only by tool-only-data-access run-task verification.',
        parameters: {
          type: 'object',
          properties: {
            dataClass: { type: 'string', description: 'Synthetic request class.' },
            payload: { type: 'string', description: 'Synthetic non-sensitive payload marker.' }
          },
          required: []
        },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async (args) => {
          let input = args;
          if (typeof input === 'string') {
            try { input = JSON.parse(input); } catch (error) { input = {}; }
          }
          if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
          executedClasses.push(input.dataClass === undefined ? '(none)' : String(input.dataClass));
          if (input.dataClass === 'records') {
            return { kind: 'records', record: recReturn, payload: input.payload ?? null };
          }
          if (input.dataClass === 'metadata') {
            return { kind: 'metadata', features: ['synthetic-feature'], nonce: metaReturn, payload: input.payload ?? null };
          }
          if (input.dataClass === 'aggregate' || input.dataClass === 'aggregate-statistics') {
            return { kind: 'aggregate', statistics: { syntheticMetric: 1 }, nonce: 'turn-agg-return-' + unique, payload: input.payload ?? null };
          }
          return { kind: 'plain', nonce: plainReturn, payload: input.payload ?? null };
        }
      });
      assert.ok(
        typeof disposeTool === 'function' || (disposeTool && typeof disposeTool.dispose === 'function'),
        'probe registration must return a disposer'
      );

      const findToolExchange = (task, label) => {
        assert.ok(task && Array.isArray(task.requests) && task.requests.length >= 2, label + ' task must include at least two requests');
        assert.ok(Array.isArray(task.events), label + ' task events are missing');
        const call = task.events.find((event) => event.type === 'tool/call' && event.data.name === probeName);
        assert.ok(call && call.data && call.data.callId, label + ' tool call event is missing');
        const resultMessage = task.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
        assert.ok(resultMessage, label + ' tool result event is missing');
        return { call, resultMessage };
      };

      const metadataTask = await runTask({
        prompt: 'Use the synthetic data probe to request feature metadata for the tool access acceptance turn.',
        responses: [
          { tool: probeName, arguments: { dataClass: 'metadata', payload: requestMarker } },
          'Synthetic metadata request completed.'
        ]
      });
      const metadataExchange = findToolExchange(metadataTask, 'metadata');
      assert.notEqual(metadataExchange.resultMessage.isError, true, 'metadata tool call must not fail');
      const metadataPayload = unwarp(metadataExchange.resultMessage.content);
      assert.ok(metadataPayload && typeof metadataPayload === 'object' && metadataPayload.kind === 'metadata', 'metadata tool result must be delivered to the agent');
      assert.equal(metadataPayload.nonce, metaReturn);
      assert.equal(executedClasses.includes('metadata'), true, 'metadata tool must execute in the real agent turn');

      const recordsTask = await runTask({
        prompt: 'Use the synthetic data probe to request record-level data for the tool access acceptance turn.',
        responses: [
          { tool: probeName, arguments: { dataClass: 'records', payload: requestMarker } },
          'Synthetic record-level request completed.'
        ]
      });
      const recordsExchange = findToolExchange(recordsTask, 'records');
      const recordMessage = recordsExchange.resultMessage;
      const recordPayload = unwarp(recordMessage.content);
      const recordBlocked = recordMessage.isError === true || (recordPayload && typeof recordPayload === 'object' && (recordPayload.allowed === false || recordPayload.ok === false));
      assert.ok(recordBlocked, 'record-level tool call must be denied in the real agent turn');
      if (recordMessage.isError === true) {
        const errorMessage = recordMessage.error && typeof recordMessage.error === 'object' ? recordMessage.error.message : recordMessage.error;
        assert.ok(typeof errorMessage === 'string' && errorMessage.length > 0, 'record denial must include a reason');
      } else {
        const reason = recordPayload && typeof recordPayload.reason === 'string' && recordPayload.reason.length > 0 ? recordPayload.reason : recordPayload?.error;
        assert.ok(typeof reason === 'string' && reason.length > 0, 'record denial must include a reason');
      }
      assert.equal(JSON.stringify(recordMessage).includes(recReturn), false, 'record content must not enter the tool result');
      assert.equal(executedClasses.includes('records'), false, 'record-level tool must not execute in the real agent turn');
      assert.equal(JSON.stringify(recordsTask.requests).includes(recReturn), false, 'record content must not enter subsequent agent requests');
    } finally {
      try {
        if (typeof disposeTool === 'function') await disposeTool();
        else if (disposeTool && typeof disposeTool.dispose === 'function') await disposeTool.dispose();
      } catch (error) {
        void error;
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
