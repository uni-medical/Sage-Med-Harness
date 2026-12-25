// LOCKED: false
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDesignState, createDesignContextStore, renderDesignContext } from './index.mjs';

const RAW_TOKEN = 'RAW_ROW_TOKEN_901';
const STAT_TOKEN = 'AGG_STAT_TOKEN_902';

test('positive', () => {
  const store = createDesignContextStore();
  const first = store.set('design-session', {
    mainHypothesis: 'Main hypothesis H',
    iteration: 1,
    history: [{ subHypothesis: 'sub-hypothesis one', outcome: 'not refuted' }],
    tables: [{ name: 'orders', schema: { columns: [{ name: 'order_id', type: 'text' }] } }]
  });
  assert.equal(first.historyCount, 1);
  assert.equal(first.historyAdded, 1);

  const second = store.set('design-session', {
    mainHypothesis: 'Main hypothesis H',
    iteration: 2,
    history: [
      { subHypothesis: 'sub-hypothesis one', outcome: 'not refuted' },
      { subHypothesis: 'sub-hypothesis two', outcome: 'refuted at p=0.01' }
    ],
    tables: [{
      name: 'orders',
      schema: {
        columns: [{ name: 'order_id', type: 'text' }, { name: 'amount', type: 'number' }],
        rawRows: [{ secret: RAW_TOKEN }],
        summaryStats: { mean: STAT_TOKEN }
      },
      rawRows: [{ secret: RAW_TOKEN }],
      summaryStats: { mean: STAT_TOKEN }
    }],
    rawRows: [{ secret: RAW_TOKEN }],
    summaryStats: { mean: STAT_TOKEN }
  });

  assert.equal(second.historyCount, 2);
  assert.equal(second.historyAdded, 1);
  assert.equal(second.tableCount, 1);
  assert.equal(second.excluded.rawRowsSubmitted, true);
  assert.equal(second.excluded.summaryStatsSubmitted, true);
  assert.ok(second.excluded.schemaKeysRemoved.includes('rawRows'));
  assert.ok(second.excluded.schemaKeysRemoved.includes('summaryStats'));

  const state = store.get('design-session');
  assert.equal(state.history.length, 2);
  const text = renderDesignContext(state);
  assert.ok(text.includes('Main hypothesis H'));
  assert.ok(text.includes('sub-hypothesis one'));
  assert.ok(text.includes('sub-hypothesis two'));
  assert.ok(text.includes('refuted at p=0.01'));
  assert.ok(text.includes('orders'));
  assert.ok(text.includes('order_id'));
  assert.ok(!text.includes(RAW_TOKEN));
  assert.ok(!text.includes(STAT_TOKEN));
  assert.equal(state.tables[0].schema.rawRows, undefined);
  assert.equal(state.tables[0].schema.summaryStats, undefined);
});

test('negative', () => {
  const store = createDesignContextStore();
  assert.equal(store.get('design-session'), undefined);
  assert.equal(renderDesignContext(store.get('design-session')), '');

  store.set('session-a', {
    mainHypothesis: 'Hypothesis A',
    history: [{ subHypothesis: 'sub A', outcome: 'result A' }],
    tables: [{ name: 'table_a', schema: { columns: [{ name: 'a' }] } }]
  });
  assert.equal(store.get('session-b'), undefined);
  assert.equal(renderDesignContext(store.get('session-b')), '');
});

test('history resets when main hypothesis changes', () => {
  const store = createDesignContextStore();
  store.set('s', { mainHypothesis: 'H1', history: [{ subHypothesis: 'h1', outcome: 'o1' }] });
  const next = store.set('s', { mainHypothesis: 'H2', history: [{ subHypothesis: 'h2', outcome: 'o2' }] });
  assert.equal(next.historyCount, 1);
  assert.equal(next.historyAdded, 1);
  const text = renderDesignContext(store.get('s'));
  assert.equal(text.includes('h1'), false);
  assert.ok(text.includes('h2'));
});

test('empty history and tables are valid and JSON schema strings parse', () => {
  const built = buildDesignState({ mainHypothesis: 'H' });
  assert.equal(built.state.history.length, 0);
  assert.equal(built.state.tables.length, 0);
  assert.ok(renderDesignContext(built.state).includes('(none)'));

  const built2 = buildDesignState({
    mainHypothesis: 'H',
    tables: [{ name: 't', schema: '{"columns":[{"name":"c"}]}' }]
  });
  assert.equal(built2.state.tables[0].schema.columns[0].name, 'c');
});

test('rejects invalid inputs', () => {
  assert.throws(() => buildDesignState({}), /mainHypothesis/);
  assert.throws(() => buildDesignState({ mainHypothesis: 'H', iteration: 1.5 }), /iteration/);
  assert.throws(() => buildDesignState({ mainHypothesis: 'H', history: 'not-an-array' }), /history/);
  assert.throws(() => buildDesignState({ mainHypothesis: 'H', tables: [{ name: 't', schema: '{bad' }] }), /schema/);
});

function collectText(value, seen = new Set(), depth = 0) {
  if (value === null || value === undefined) return '';
  const kind = typeof value;
  if (kind === 'string') return value + '\n';
  if (kind === 'number' || kind === 'boolean') return String(value) + '\n';
  if (kind !== 'object') return '';
  if (seen.has(value) || depth > 12) return '';
  seen.add(value);
  if (Array.isArray(value)) {
    let result = '';
    for (const item of value) result += collectText(item, seen, depth + 1);
    return result;
  }
  let result = '';
  for (const key of Object.keys(value)) result += collectText(value[key], seen, depth + 1);
  return result;
}

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const hypothesis = 'H-' + uid;
  const rawToken = 'RAW-' + uid;
  const statToken = 'STAT-' + uid;
  const subOne = 'sub-one-' + uid;
  const outOne = 'res-one-' + uid;
  const subTwo = 'sub-two-' + uid;
  const outTwo = 'res-two-' + uid;
  const tableName = 'table_' + uid;
  const columnName = 'column_' + uid;

  const before = await ctx.systemPrompt.assemble({});
  assert.ok(!collectText(before).includes(hypothesis), 'unset hypothesis should not appear before injection');

  const callId = globalThis.crypto.randomUUID();
  const Controller = globalThis.AbortController ?? (typeof AbortController === 'function' ? AbortController : undefined);
  assert.ok(typeof Controller === 'function', 'AbortController must be available');
  const signal = new Controller().signal;

  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'cmem_set_design_ctx',
      arguments: JSON.stringify({
        mainHypothesis: hypothesis,
        iteration: 2,
        history: [
          { subHypothesis: subOne, outcome: outOne },
          { subHypothesis: subTwo, outcome: outTwo }
        ],
        tables: [{
          name: tableName,
          schema: {
            columns: [{ name: columnName, type: 'text' }],
            rawRows: [{ token: rawToken }],
            summaryStats: { token: statToken }
          },
          rawRows: [{ token: rawToken }],
          summaryStats: { token: statToken }
        }],
        rawRows: [{ token: rawToken }],
        summaryStats: { token: statToken }
      })
    }],
    signal
  });

  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'design context tool result must exist');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  const value = item.value;
  assert.equal(value.accepted, true);
  assert.equal(value.historyCount, 2);
  assert.ok(!collectText(value).includes(rawToken), 'tool result must not echo raw rows');
  assert.ok(!collectText(value).includes(statToken), 'tool result must not echo aggregate statistics');

  const after = await ctx.systemPrompt.assemble({});
  const text = collectText(after);
  assert.ok(text.includes(hypothesis), 'assembled prompt must include main hypothesis');
  assert.ok(text.includes(subOne), 'assembled prompt must include prior sub-hypothesis');
  assert.ok(text.includes(outOne), 'assembled prompt must include outcome');
  assert.ok(text.includes(tableName), 'assembled prompt must include table metadata');
  assert.ok(text.includes(columnName), 'assembled prompt must include schema column');
  assert.ok(!text.includes(rawToken), 'assembled prompt must exclude raw rows');
  assert.ok(!text.includes(statToken), 'assembled prompt must exclude aggregate statistics');
}