// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateFallback,
  readVectorQueryResult,
  extractVectorResultFromEvent,
} from './index.mjs';

test('positive', () => {
  const decision = evaluateFallback({
    hasRelevantInfo: false,
    fallbackEnabled: true,
    openfdaToolName: 'openfdaLabel',
    openfdaToolAvailable: true,
    query: 'synthetic query',
  });
  assert.equal(decision.action, 'call-openfda');
  assert.equal(decision.path, 'openfda');
  assert.equal(decision.toolName, 'openfdaLabel');
  assert.equal(decision.query, 'synthetic query');
});

test('negative', () => {
  const decision = evaluateFallback({
    hasRelevantInfo: true,
    fallbackEnabled: true,
    openfdaToolName: 'openfdaLabel',
    openfdaToolAvailable: true,
    query: 'synthetic query',
  });
  assert.equal(decision.action, 'none');
  assert.equal(decision.path, 'vector');
  assert.equal(decision.reason, 'relevant-info-present');
  assert.equal(decision.query, undefined);
});

test('fallback switch off blocks invocation', () => {
  const decision = evaluateFallback({
    hasRelevantInfo: false,
    fallbackEnabled: false,
    openfdaToolName: 'openfdaLabel',
    openfdaToolAvailable: true,
    query: 'synthetic query',
  });
  assert.equal(decision.action, 'none');
  assert.equal(decision.path, 'vector');
  assert.equal(decision.reason, 'fallback-disabled');
});

test('unavailable openfda tool blocks invocation', () => {
  const decision = evaluateFallback({
    hasRelevantInfo: false,
    fallbackEnabled: true,
    openfdaToolName: 'openfdaLabel',
    openfdaToolAvailable: false,
    query: 'synthetic query',
  });
  assert.equal(decision.action, 'none');
  assert.equal(decision.reason, 'openfda-tool-unavailable');
});

test('missing query blocks invocation', () => {
  const decision = evaluateFallback({
    hasRelevantInfo: false,
    fallbackEnabled: true,
    openfdaToolName: 'openfdaLabel',
    openfdaToolAvailable: true,
    query: '   ',
  });
  assert.equal(decision.action, 'none');
  assert.equal(decision.reason, 'query-missing');
});

test('vector result reader requires explicit flag', () => {
  const parsed = readVectorQueryResult(JSON.stringify({
    type: 'vector-query-result',
    query: ' synthetic query ',
    hasRelevantInfo: false,
  }));
  assert.equal(parsed.query, 'synthetic query');
  assert.equal(parsed.hasRelevantInfo, false);
  assert.equal(
    readVectorQueryResult({ type: 'vector-query-result', query: 'synthetic query' }),
    null,
  );
  assert.equal(readVectorQueryResult('{broken'), null);
});

test('nested vector result is extracted from session event', () => {
  const found = extractVectorResultFromEvent({
    type: 'tool/result',
    data: {
      result: {
        value: {
          kind: 'vector-query-result',
          query: 'nested query',
          hasRelevantInfo: false,
        },
      },
    },
  });
  assert.equal(found.query, 'nested query');
  assert.equal(found.hasRelevantInfo, false);
  const unrelated = extractVectorResultFromEvent({
    type: 'tool/result',
    data: { value: { other: true } },
  });
  assert.equal(unrelated, null);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('openfdaVectorFallback');
  assert.ok(service, 'openfdaVectorFallback service is unavailable');
  const suffix = globalThis.crypto.randomUUID();
  const probeName = 'openfda-label-probe-' + suffix;
  const probeCalls = [];
  ctx.tools.register({
    name: probeName,
    description: 'Synthetic host probe for openfda vector fallback verification.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      probeCalls.push(args.query);
      return { probe: true, query: args.query };
    },
  });
  const positiveSession = 'fallback-positive-' + suffix;
  const presentSession = 'fallback-present-' + suffix;
  const disabledSession = 'fallback-disabled-' + suffix;
  const missingToolSession = 'fallback-missing-tool-' + suffix;
  try {
    const positiveConfig = service.configure(positiveSession, {
      fallbackEnabled: true,
      openfdaToolName: probeName,
    });
    assert.equal(positiveConfig.ok, true, positiveConfig.reason);
    const positive = await service.reportVectorResult(positiveSession, {
      kind: 'vector-query-result',
      query: 'synthetic openfda query',
      hasRelevantInfo: false,
    });
    assert.equal(positive.action, 'call-openfda');
    assert.equal(positive.invoked, true, positive.reason);
    assert.equal(positive.path, 'openfda');
    assert.equal(positive.isError, false);
    assert.equal(probeCalls.length, 1);
    assert.equal(probeCalls[0], 'synthetic openfda query');

    const presentConfig = service.configure(presentSession, {
      fallbackEnabled: true,
      openfdaToolName: probeName,
    });
    assert.equal(presentConfig.ok, true, presentConfig.reason);
    const present = await service.reportVectorResult(presentSession, {
      kind: 'vector-query-result',
      query: 'synthetic openfda query',
      hasRelevantInfo: true,
    });
    assert.equal(present.action, 'none');
    assert.equal(present.invoked, false);
    assert.equal(present.reason, 'relevant-info-present');
    assert.equal(probeCalls.length, 1);

    const disabledConfig = service.configure(disabledSession, {
      fallbackEnabled: false,
      openfdaToolName: probeName,
    });
    assert.equal(disabledConfig.ok, true, disabledConfig.reason);
    const disabled = await service.reportVectorResult(disabledSession, {
      kind: 'vector-query-result',
      query: 'synthetic openfda query',
      hasRelevantInfo: false,
    });
    assert.equal(disabled.action, 'none');
    assert.equal(disabled.invoked, false);
    assert.equal(disabled.reason, 'fallback-disabled');
    assert.equal(probeCalls.length, 1);

    const missingToolConfig = service.configure(missingToolSession, {
      fallbackEnabled: true,
      openfdaToolName: 'missing-openfda-tool-' + suffix,
    });
    assert.equal(missingToolConfig.ok, true, missingToolConfig.reason);
    const missingTool = await service.reportVectorResult(missingToolSession, {
      kind: 'vector-query-result',
      query: 'synthetic openfda query',
      hasRelevantInfo: false,
    });
    assert.equal(missingTool.action, 'none');
    assert.equal(missingTool.invoked, false);
    assert.equal(missingTool.reason, 'openfda-tool-unavailable');
    assert.equal(probeCalls.length, 1);
  } finally {
    service.clear(positiveSession);
    service.clear(presentSession);
    service.clear(disabledSession);
    service.clear(missingToolSession);
  }
}
