// LOCKED: false
// Unit tests + live runtime self-check for the EMR-AGENT evaluation feedback
// plugin. `node --test tests.mjs` runs the deterministic unit tests; the host
// validation harness additionally calls the exported `runtimeCheck(ctx, assert)`
// against a real plugin context.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SERVICE_NAME,
  CONTEXT_NAME,
  apply,
  classifySqlError,
  nextRecoveryAction,
  extractToolResultText,
  looksLikeToolFailure,
  classifyToolResultObservation,
  cohortF1,
  mappingF1,
  mappingBalancedAccuracy,
  aggregateTrials,
  twoStageThreshold,
} from './index.mjs';

const SYNTAX_ERR = 'ERROR:  syntax error at or near "FROM"\nLINE 1: SELECT FROM vitalperiodic;';
const SCHEMA_ERR =
  'ERROR:  column "heartrate" does not exist\n' +
  'LINE 1: SELECT heartrate FROM vitalperiodic LIMIT 1;\n        ^';

/** A real `tool/result` payload shape: ToolResultMessage inside `message`. */
function toolResult(text, isError, extra = {}) {
  return {
    turn: 0,
    step: 0,
    message: {
      role: 'tool',
      source: { kind: 'tool', callId: 'call-1' },
      toolCallId: 'call-1',
      content: [{ type: 'text', text }],
      isError,
    },
    ...extra,
  };
}

test('classifySqlError separates syntax errors, schema mismatches, and the rest', () => {
  const syntax = classifySqlError(SYNTAX_ERR);
  assert.equal(syntax.class, 'syntax_error');
  assert.equal(syntax.recovery, 'regenerate');

  const schema = classifySqlError(SCHEMA_ERR);
  assert.equal(schema.class, 'wrong_schema');
  assert.equal(schema.recovery, 'schema_relink');

  const net = classifySqlError('connection reset by peer');
  assert.equal(net.class, 'unknown');
  assert.equal(net.recovery, 'manual_review');

  assert.equal(classifySqlError('').class, 'unknown');
  assert.equal(classifySqlError(null).class, 'unknown');
});

test('nextRecoveryAction honours the paper retry budget and terminates', () => {
  const syntax = classifySqlError(SYNTAX_ERR);
  assert.equal(nextRecoveryAction(syntax, { syntaxRetries: 0 }, { maxSyntaxRetries: 5 }).action, 'regenerate');
  const exhausted = nextRecoveryAction(syntax, { syntaxRetries: 5 }, { maxSyntaxRetries: 5 });
  assert.equal(exhausted.action, 'give_up');
  assert.match(exhausted.reason, /budget|exhaust/i);

  const schema = classifySqlError(SCHEMA_ERR);
  assert.equal(nextRecoveryAction(schema, { schemaRetries: 0 }, { maxSchemaRetries: 5 }).action, 'schema_relink');
  assert.equal(nextRecoveryAction(schema, { schemaRetries: 2 }, { maxSchemaRetries: 2 }).action, 'give_up');

  assert.equal(nextRecoveryAction(classifySqlError('boom'), {}, {}).action, 'manual_review');
  assert.equal(nextRecoveryAction(null, {}, {}).action, 'manual_review');
});

test('real tool/result payloads are parsed from message content and error.reason', () => {
  assert.equal(extractToolResultText(toolResult(SCHEMA_ERR, true)), SCHEMA_ERR);
  assert.equal(
    extractToolResultText({ turn: 0, step: 0, error: { name: 'HarnessError', reason: 'sqlite is locked' } }),
    'sqlite is locked',
  );

  const schemaObservation = classifyToolResultObservation(toolResult(SCHEMA_ERR, true));
  assert.equal(schemaObservation.classification.class, 'wrong_schema');
  assert.equal(schemaObservation.classification.recovery, 'schema_relink');

  // A successful query result is not a recovery trigger.
  assert.equal(classifyToolResultObservation(toolResult('QUERY OK: 1 row', false)), null);
  // An unrelated transport failure is not misrouted into SQL regeneration.
  assert.equal(classifyToolResultObservation(toolResult('connection reset by peer', true)), null);
  assert.equal(looksLikeToolFailure(toolResult('QUERY OK: 1 row', false)), false);
});

test('cohortF1 scores ICU-stay selection with F1 over ID sets', () => {
  const r = cohortF1(['icu-1', 'icu-2', 'icu-3', 'icu-9'], ['icu-1', 'icu-2', 'icu-4']);
  assert.equal(r.tp, 2);
  assert.equal(r.fp, 2);
  assert.equal(r.fn, 1);
  assert.ok(Math.abs(r.f1 - 4 / 7) < 1e-12);

  const deduped = cohortF1(['icu-1', 'icu-1', 'icu-2'], ['icu-1', 'icu-2']);
  assert.ok(Math.abs(deduped.f1 - 1) < 1e-12);
  assert.throws(() => cohortF1(null, []), TypeError);
});

test('mappingF1 and balanced accuracy score concept mapping', () => {
  const gold = new Map([
    ['heart rate', new Set(['211', '212'])],
    ['invasive systolic arterial pressure', new Set(['220', '221'])],
  ]);
  const pred = new Map([
    ['heart rate', new Set(['211', '999'])],
    ['invasive systolic arterial pressure', new Set(['220', '300'])],
  ]);

  const f1 = mappingF1(pred, gold);
  assert.equal(f1.tp, 2);
  assert.equal(f1.fp, 2);
  assert.equal(f1.fn, 2);
  assert.ok(Math.abs(f1.f1 - 0.5) < 1e-12);

  const bacc = mappingBalancedAccuracy(pred, gold);
  assert.ok(Math.abs(bacc.balancedAccuracy - 0.25) < 1e-12);
});

test('aggregateTrials reports mean and standard error over repeated trials', () => {
  const three = aggregateTrials([0.5, 0.6, 0.7]);
  assert.equal(three.n, 3);
  assert.ok(Math.abs(three.mean - 0.6) < 1e-12);
  assert.ok(Math.abs(three.sem - Math.sqrt(0.01 / 3)) < 1e-12);

  const single = aggregateTrials([0.42]);
  assert.ok(Math.abs(single.mean - 0.42) < 1e-12);
  assert.equal(single.sem, 0);

  assert.throws(() => aggregateTrials([]), TypeError);
  assert.throws(() => aggregateTrials([0.1, Number.NaN]), TypeError);
});

test('twoStageThreshold applies the first and the user similarity thresholds', () => {
  const candidates = [
    { id: 'a', score: 95 },
    { id: 'b', score: 85 },
    { id: 'c', score: 80 },
    { id: 'd', score: 90 },
    { id: 'e', score: 79.9 },
  ];
  const result = twoStageThreshold(candidates, 80, 90);
  assert.deepEqual(result.stage1.map((c) => c.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(result.stage2.map((c) => c.id), ['a', 'd']);
  assert.throws(() => twoStageThreshold([{ id: 'a', score: 95 }], -1, 90), RangeError);
});

/**
 * Live self-check against the already-installed plugin instance. Reads the
 * published service with `ctx.reflect`, never re-applies the plugin, and
 * awaits a real `systemPrompt.assemble({})` before inspecting the context.
 */
export async function runtimeCheck(ctx, assert, options = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'a real plugin context is required');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `service "${SERVICE_NAME}" must be readable via ctx.reflect`);

  const baseline = service.snapshot();
  assert.equal(baseline.errorCounts.syntax_error, 0);
  assert.equal(baseline.errorCounts.wrong_schema, 0);

  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembled.contexts), 'assemble must resolve to {sections, contexts}');
  const contexts = assembled.contexts.filter((entry) => entry.name === CONTEXT_NAME);
  assert.equal(contexts.length, 1, 'exactly one evaluation feedback context must be registered');
  const text = String(typeof contexts[0].text === 'function' ? contexts[0].text() : contexts[0].text);
  assert.match(text, /evaluation feedback state/i);
  assert.match(text, /syntax_error=0, wrong_schema=0, unknown=0/);
  assert.match(text, /first=80/);
  assert.match(text, /syntax=0\/\d+, schema=0\/\d+/);

  // A real session tool/result must drive the classification and the routing.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  // `tool/call` is a log-only session event (SURFACE_EVENT_TYPES holds only
  // system/developer/user/assistant messages and tool/result), so it must be
  // appended without a surface marker; `tool/result` requires one.
  session.append(
    'tool/call',
    { turn: 0, step: 0, callId: 'self-check-schema', name: 'sql_execute', arguments: '{"query":"SELECT heartrate FROM vitalperiodic"}' },
  );
  session.append(
    'tool/result',
    {
      turn: 0,
      step: 0,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'self-check-schema' },
        toolCallId: 'self-check-schema',
        content: [{ type: 'text', text: SCHEMA_ERR }],
        isError: true,
      },
    },
    { surfaceOp: 'append' },
  );

  const afterEvent = service.snapshot();
  assert.equal(afterEvent.errorCounts.wrong_schema, 1, 'a real schema error must be classified exactly once');
  assert.equal(afterEvent.lastClassification.class, 'wrong_schema');
  assert.equal(afterEvent.lastRecovery.action, 'schema_relink');

  const refreshed = await ctx.systemPrompt.assemble({});
  const refreshedText = String(
    (() => {
      const entry = refreshed.contexts.find((c) => c.name === CONTEXT_NAME);
      return entry ? (typeof entry.text === 'function' ? entry.text() : entry.text) : '';
    })(),
  );
  assert.match(refreshedText, /wrong_schema=1/);
  assert.match(refreshedText, /last recovery action: schema_relink/);

  // Direct routing of a syntax error, then the bounded budget terminates.
  const syntax = service.recordSqlError(SYNTAX_ERR);
  assert.equal(syntax.classification.class, 'syntax_error');
  assert.equal(syntax.action.action, 'regenerate');
  let giveUp = null;
  for (let i = 0; i < 20 && giveUp === null; i += 1) {
    const result = service.recordSqlError(SYNTAX_ERR);
    if (result.action.action === 'give_up') giveUp = result;
  }
  assert.ok(giveUp, 'repeated syntax errors must exhaust the retry budget');
  assert.match(giveUp.action.reason, /budget|exhaust/i);
  const terminal = service.recordSqlError(SYNTAX_ERR);
  assert.equal(terminal.action.action, 'give_up', 'give_up must stay terminal');

  if (options.entryId !== undefined) assert.ok(typeof options.entryId === 'string');
  return { ok: true, wrongSchema: afterEvent.errorCounts.wrong_schema };
}

test('the plugin exports the DSH plugin contract', () => {
  assert.equal(typeof apply, 'function');
});