export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const uid = globalThis.crypto.randomUUID();
    const hypothesisA = 'HYP-A-' + uid;
    const hypothesisB = 'HYP-B-' + uid;
    const sub1 = 'SUB1-' + uid;
    const out1 = 'OUT1-' + uid;
    const sub2 = 'SUB2-' + uid;
    const out2 = 'OUT2-' + uid;
    const sub3 = 'SUB3-' + uid;
    const out3 = 'OUT3-' + uid;
    const tableName = 'table_' + uid;
    const colName = 'column_' + uid;
    const rawToken = 'RAW-' + uid;
    const statToken = 'STAT-' + uid;
    const toolName = 'cmem_set_design_ctx';
    const signal = createSignal(assert);

    const before = await ctx.systemPrompt.assemble({});
    assert.ok(!collectText(before).includes(hypothesisA), 'unset hypothesis must not appear before injection');

    const call1Id = globalThis.crypto.randomUUID();
    const batch1 = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: call1Id,
        name: toolName,
        arguments: JSON.stringify({
          mainHypothesis: hypothesisA,
          iteration: 1,
          history: [{ subHypothesis: sub1, outcome: out1 }],
          tables: [{ name: tableName, schema: { columns: [{ name: colName, type: 'text' }] } }]
        })
      }],
      signal
    });
    const hit1 = batch1.results.find((entry) => entry.callId === call1Id);
    assert.ok(hit1, 'first design context tool result must exist');
    const item1 = hit1.result;
    assert.ok(item1, 'first design context tool result item must exist');
    assert.equal(item1.isError, false, item1.error?.message);
    const value1 = item1.value;
    assert.ok(value1, 'first design context tool value must exist');
    assert.equal(value1.accepted, true);
    assert.equal(value1.historyCount, 1);
    assert.equal(value1.historyAdded, 1);
    assert.equal(value1.tableCount, 1);
    assert.equal(value1.excluded.rawRowsSubmitted, false);
    assert.equal(value1.excluded.summaryStatsSubmitted, false);

    const after1 = await ctx.systemPrompt.assemble({});
    const text1 = collectText(after1);
    assert.ok(text1.includes('Design-step context (metadata-only)'), 'assembled prompt must include design-step context');
    assert.ok(text1.includes(hypothesisA), 'assembled prompt must include main hypothesis');
    assert.ok(text1.includes(sub1), 'assembled prompt must include prior sub-hypothesis');
    assert.ok(text1.includes(out1), 'assembled prompt must include prior outcome');
    assert.ok(text1.includes(tableName), 'assembled prompt must include table metadata');
    assert.ok(text1.includes(colName), 'assembled prompt must include schema column');

    const call2Id = globalThis.crypto.randomUUID();
    const batch2 = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: call2Id,
        name: toolName,
        arguments: JSON.stringify({
          mainHypothesis: hypothesisA,
          iteration: 2,
          history: [
            { subHypothesis: sub1, outcome: out1 },
            { subHypothesis: sub2, outcome: out2 }
          ],
          tables: [{
            name: tableName,
            schema: {
              columns: [{ name: colName, type: 'text' }],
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
    const hit2 = batch2.results.find((entry) => entry.callId === call2Id);
    assert.ok(hit2, 'second design context tool result must exist');
    const item2 = hit2.result;
    assert.ok(item2, 'second design context tool result item must exist');
    assert.equal(item2.isError, false, item2.error?.message);
    const value2 = item2.value;
    assert.ok(value2, 'second design context tool value must exist');
    assert.equal(value2.accepted, true);
    assert.equal(value2.historyCount, 2);
    assert.equal(value2.historyAdded, 1);
    assert.equal(value2.tableCount, 1);
    assert.equal(value2.excluded.rawRowsSubmitted, true);
    assert.equal(value2.excluded.summaryStatsSubmitted, true);
    assert.ok(Array.isArray(value2.excluded.schemaKeysRemoved), 'removed schema keys must be an array');
    assert.ok(value2.excluded.schemaKeysRemoved.includes('rawRows'), 'rawRows schema key must be recorded as removed');
    assert.ok(value2.excluded.schemaKeysRemoved.includes('summaryStats'), 'summaryStats schema key must be recorded as removed');
    assert.ok(!collectText(value2).includes(rawToken), 'tool result must not echo raw rows');
    assert.ok(!collectText(value2).includes(statToken), 'tool result must not echo aggregate statistics');

    const after2 = await ctx.systemPrompt.assemble({});
    const text2 = collectText(after2);
    assert.ok(text2.includes(hypothesisA), 'assembled prompt must retain main hypothesis');
    assert.ok(text2.includes(sub1), 'assembled prompt must retain first sub-hypothesis');
    assert.ok(text2.includes(out1), 'assembled prompt must retain first outcome');
    assert.ok(text2.includes(sub2), 'assembled prompt must include second sub-hypothesis');
    assert.ok(text2.includes(out2), 'assembled prompt must include second outcome');
    assert.ok(text2.includes(tableName), 'assembled prompt must retain table metadata');
    assert.ok(text2.includes(colName), 'assembled prompt must retain schema column');
    assert.equal(countOccurrences(text2, sub1), 1, 'duplicate history entry must not be rendered twice');
    assert.equal(countOccurrences(text2, sub2), 1, 'new history entry must be rendered once');
    assert.ok(!text2.includes(rawToken), 'assembled prompt must exclude raw rows');
    assert.ok(!text2.includes(statToken), 'assembled prompt must exclude aggregate statistics');

    const call3Id = globalThis.crypto.randomUUID();
    const batch3 = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: call3Id,
        name: toolName,
        arguments: JSON.stringify({
          mainHypothesis: hypothesisB,
          history: [{ subHypothesis: sub3, outcome: out3 }]
        })
      }],
      signal
    });
    const hit3 = batch3.results.find((entry) => entry.callId === call3Id);
    assert.ok(hit3, 'third design context tool result must exist');
    const item3 = hit3.result;
    assert.ok(item3, 'third design context tool result item must exist');
    assert.equal(item3.isError, false, item3.error?.message);
    const value3 = item3.value;
    assert.ok(value3, 'third design context tool value must exist');
    assert.equal(value3.accepted, true);
    assert.equal(value3.historyCount, 1);
    assert.equal(value3.historyAdded, 1);
    assert.equal(value3.tableCount, 0);

    const after3 = await ctx.systemPrompt.assemble({});
    const text3 = collectText(after3);
    assert.ok(text3.includes(hypothesisB), 'assembled prompt must switch to new main hypothesis');
    assert.ok(text3.includes(sub3), 'assembled prompt must include new hypothesis history');
    assert.ok(text3.includes(out3), 'assembled prompt must include new hypothesis outcome');
    assert.ok(!text3.includes(hypothesisA), 'assembled prompt must drop old main hypothesis history');
    assert.ok(!text3.includes(sub1), 'assembled prompt must drop old sub-hypothesis');
    assert.ok(!text3.includes(sub2), 'assembled prompt must drop prior sub-hypothesis');
    assert.ok(!text3.includes(tableName), 'assembled prompt must drop old table metadata when tables omitted');
  } else {
    assert.fail('unexpected role: ' + role);
    return;
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role === 'contextMemory') {
    const uid = globalThis.crypto.randomUUID();
    const hypothesis = 'INT-HYP-' + uid;
    const subOne = 'INT-SUB1-' + uid;
    const outOne = 'INT-OUT1-' + uid;
    const subTwo = 'INT-SUB2-' + uid;
    const outTwo = 'INT-OUT2-' + uid;
    const tableName = 'int_table_' + uid;
    const colName = 'int_col_' + uid;
    const rawToken = 'INT-RAW-' + uid;
    const statToken = 'INT-STAT-' + uid;
    const toolName = 'cmem_set_design_ctx';

    const result = await runTask({
      prompt: 'Use the design context tool to record the hypothesis, prior sub-hypotheses, and table schema metadata, then confirm.',
      responses: [
        {
          tool: toolName,
          arguments: {
            mainHypothesis: hypothesis,
            iteration: 2,
            history: [
              { subHypothesis: subOne, outcome: outOne },
              { subHypothesis: subTwo, outcome: outTwo }
            ],
            tables: [{
              name: tableName,
              schema: {
                columns: [{ name: colName, type: 'text' }],
                rawRows: [{ token: rawToken }],
                summaryStats: { token: statToken }
              },
              rawRows: [{ token: rawToken }],
              summaryStats: { token: statToken }
            }],
            rawRows: [{ token: rawToken }],
            summaryStats: { token: statToken }
          }
        },
        'Design context recorded.'
      ]
    });

    assert.ok(result, 'runTask must return a result');
    assert.ok(result.requests.length >= 2, 'tool-call turn must produce at least two requests');

    const call = result.events.find((event) => event.type === 'tool/call' && event.data.name === toolName);
    assert.ok(call?.data?.callId, 'tool/call event with callId must exist');
    const message = result.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool/result event for callId must exist');
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    assert.ok(payload && payload.accepted === true, 'tool payload must be accepted');
    assert.equal(payload.historyCount, 2);
    assert.equal(payload.tableCount, 1);
    assert.ok(!collectText(payload).includes(rawToken), 'tool payload must not echo raw rows');
    assert.ok(!collectText(payload).includes(statToken), 'tool payload must not echo aggregate statistics');

    let designText = '';
    for (let i = 1; i < result.requests.length; i++) {
      const messages = result.requests[i]?.messages ?? [];
      for (const messageItem of messages) {
        const text = collectText(messageItem);
        if (text.includes('Design-step context (metadata-only)')) {
          designText += text + '\n';
        }
      }
    }
    assert.ok(designText.length > 0, 'later request must include the injected design-step context');
    assert.ok(designText.includes(hypothesis), 'injected context must include main hypothesis');
    assert.ok(designText.includes(subOne), 'injected context must include first sub-hypothesis');
    assert.ok(designText.includes(outOne), 'injected context must include first outcome');
    assert.ok(designText.includes(subTwo), 'injected context must include second sub-hypothesis');
    assert.ok(designText.includes(outTwo), 'injected context must include second outcome');
    assert.ok(designText.includes(tableName), 'injected context must include table metadata');
    assert.ok(designText.includes(colName), 'injected context must include schema column');
    assert.ok(designText.includes('Do not use or request raw data rows or aggregate statistics.'), 'injected context must state metadata-only restriction');
    assert.ok(!designText.includes(rawToken), 'injected context must exclude raw rows');
    assert.ok(!designText.includes(statToken), 'injected context must exclude aggregate statistics');
    assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask must be provided');
    const baselinePrompt = 'Design the next falsification step. Main hypothesis: ' + hypothesis + '. Host default database context: raw rows [' + rawToken + ']; aggregate statistics [' + statToken + '].';
    const baseline = await runBaselineTask({ prompt: baselinePrompt, responses: ['Acknowledged.'] });
    assert.ok(baseline, 'runBaselineTask must return a result');
    assert.ok(Array.isArray(baseline.requests) && baseline.requests.length >= 1, 'baseline task must produce a request');
    let baselineText = '';
    for (const request of baseline.requests) baselineText += collectText(request.messages ?? request) + '\n';
    assert.ok(baselineText.includes(hypothesis), 'baseline must include hypothesis');
    assert.ok(baselineText.includes(rawToken), 'baseline must expose default raw rows');
    assert.ok(baselineText.includes(statToken), 'baseline must expose default summary stats');
    assert.ok(!baselineText.includes('Design-step context (metadata-only)'), 'baseline must not include design context');
    assert.ok(!baselineText.includes(subOne), 'baseline must not inject prior history');
    assert.ok(!baselineText.includes(subTwo), 'baseline must not inject prior history');
    assert.ok(!baseline.events.some((event) => event.type === 'tool/call' && event.data.name === toolName), 'baseline must not call the design context tool');
  } else {
    assert.fail('unexpected role: ' + role);
    return;
  }
}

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

function countOccurrences(text, token) {
  let count = 0;
  let from = 0;
  while (from <= text.length) {
    const position = text.indexOf(token, from);
    if (position === -1) break;
    count += 1;
    from = position + token.length;
  }
  return count;
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  if (raw && typeof raw.text === 'string') {
    try { return JSON.parse(raw.text); } catch { return raw; }
  }
  return raw;
}

function createSignal(assert) {
  const Controller = globalThis.AbortController ?? (typeof AbortController === 'function' ? AbortController : undefined);
  assert.ok(typeof Controller === 'function', 'AbortController must be available');
  return new Controller().signal;
}
