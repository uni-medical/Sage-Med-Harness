// LOCKED: false
/**
 * Independent acceptance for the contextMemory entry.
 *
 * Paper basis (Appendix B.1): context compression triggers at 80% utilisation,
 * keeps the system prompt and the first user message, keeps the last 5 tool
 * results in full and replaces older tool results with one-line summaries; a
 * status message summarising verified codes and remaining budget is injected
 * every 10 turns.
 *
 * The plugin is an extension of the native agent (no AgentFactory replacement):
 * it contributes one uniquely prefixed context to the real system-prompt
 * assembly and exposes a service for the memory state. This check drives the
 * installed plugin only through the real Profile services; it never imports
 * the plugin source and never fabricates a ctx.
 */

const SERVICE_NAME = 'ctx-memory-compaction';
const CONTEXT_PREFIX = 'ctx-memory-compaction';
const TOOL_RESULT_CHARS = 110000;

function getService(ctx) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.get !== 'function') return null;
  let value;
  try {
    value = ctx.reflect.get(SERVICE_NAME);
  } catch {
    return null;
  }
  return value && typeof value === 'object' ? value : null;
}

function getPluginContext(assembled) {
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
  return contexts.filter(
    (c) => c && typeof c.name === 'string' && c.name.startsWith(CONTEXT_PREFIX) && typeof c.text === 'string',
  );
}

/** Text blocks of the selected request's messages only (no recursive object walking). */
function visibleRequestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    if (!message) continue;
    const content = message.content;
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function toolResultText(event) {
  const message = event && event.data && event.data.message;
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function makeCompactionMessages() {
  const messages = [
    { role: 'system', content: 'You are an expert ICD-10-CM coder.' },
    { role: 'user', content: 'Assign all applicable ICD-10-CM codes for this discharge summary.' },
  ];
  for (let i = 0; i < 6; i += 1) {
    messages.push({ role: 'assistant', content: 'call-tool-' + i });
    messages.push({ role: 'tool', content: 'tool-result-' + i + ' ' + 'Z'.repeat(TOOL_RESULT_CHARS) });
  }
  messages.push({ role: 'assistant', content: 'final answer' });
  return messages;
}

function assertServiceSurface(assert, service) {
  assert.ok(service, 'real service ' + SERVICE_NAME + ' must be registered by the installed plugin');
  for (const method of ['compact', 'noteVerifiedCode', 'setBudget', 'advanceTurn', 'recordToolCall', 'statusMessage']) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be a real function');
  }
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory', 'entry role');
  assert.ok(entryId, 'entry id supplied by harness');

  const service = getService(ctx);
  assertServiceSurface(assert, service);

  // 1. The plugin context is present in the real system-prompt assembly.
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = getPluginContext(assembled);
  assert.equal(contexts.length, 1, 'exactly one plugin context with the unique prefix must be registered');
  const contextText = contexts[0].text;
  assert.ok(contextText.length > 0, 'plugin context text must not be empty');
  assert.match(contextText, /0\.8/, 'model-visible policy must state the default utilisation threshold 0.8');
  assert.match(contextText, /(?:last|keep|recent)[^\n]{0,40}\b5\b/i, 'model-visible policy must state the last-5 tool-result retention');
  assert.ok(!/\bturn\s+9\b/i.test(contextText), 'no status line before any turn has been recorded');

  // 2. Reverse case: below the utilisation threshold nothing is rewritten.
  const small = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'first user' },
    { role: 'tool', content: 'short tool result' },
  ];
  const untouched = service.compact(small);
  assert.equal(untouched.compacted, false, 'small history must not trigger compaction');
  assert.equal(untouched.droppedToolResults, 0, 'small history must not drop tool results');
  assert.equal(untouched.messages.length, small.length);
  for (let i = 0; i < small.length; i += 1) {
    assert.equal(untouched.messages[i].content, small[i].content, 'below threshold message ' + i + ' must stay byte-identical');
  }

  // 3. Above 80% of the 200k default window the last 5 tool results stay in full,
  //    the oldest is replaced by one deterministic single-line summary, and
  //    non-tool messages keep their order and text.
  const messages = makeCompactionMessages();
  const flattenedLength = messages[3].content.replace(/\s+/g, ' ').trim().length;
  const result = service.compact(messages);
  assert.equal(result.compacted, true, '6 tool results of ~110k chars must exceed the 0.8 default threshold');
  assert.equal(result.droppedToolResults, 1, 'only the single tool result older than the last 5 may be summarised');
  assert.equal(result.messages.length, messages.length, 'compaction must preserve message count');
  assert.deepEqual(
    result.messages.map((m) => m.role),
    messages.map((m) => m.role),
    'compaction must preserve message order',
  );
  assert.equal(result.messages[0].content, 'You are an expert ICD-10-CM coder.', 'system prompt must be preserved');
  assert.equal(result.messages[1].content, messages[1].content, 'first user message must be preserved');
  assert.equal(result.messages[2].content, 'call-tool-0', 'non-tool assistant message must be preserved');

  // tool results are at indices 3,5,7,9,11,13; the oldest (index 3) is summarised
  for (let i = 1; i < 6; i += 1) {
    const index = 3 + i * 2;
    assert.equal(result.messages[index].content, messages[index].content, 'recent tool result ' + i + ' must stay in full');
  }
  const summary = result.messages[3].content;
  assert.equal(typeof summary, 'string', 'summary must be text');
  assert.ok(!/[\r\n]/.test(summary), 'summary must be a single line (original newlines removed)');
  assert.ok(summary.length < 400, 'summary must be truncated, got ' + summary.length + ' chars');
  assert.ok(summary.startsWith('tool-result-0'), 'summary must retain the deterministically truncated head');
  const omitted = [...summary.matchAll(/\d+/g)].map((m) => Number(m[0]));
  assert.ok(
    omitted.some((n) => n >= 1000 && n <= flattenedLength),
    'summary must annotate the number of omitted characters, got ' + JSON.stringify(omitted),
  );
  assert.equal(messages[3].content.length, TOOL_RESULT_CHARS + 'tool-result-0 '.length, 'input history must not be mutated');

  const again = service.compact(messages);
  assert.equal(again.messages[3].content, summary, 'summaries must be deterministic for identical input');

  // 4. Status cadence: codes + remaining budget appear exactly at the configured
  //    turn boundary (default every 10 turns). Budget is verified independently:
  //    maxToolCalls 50 - 3 recorded calls = 47 remaining.
  service.setBudget({ maxTurns: 200, maxToolCalls: 50 });
  service.noteVerifiedCode('K35.80');
  service.noteVerifiedCode('K52.9');
  service.recordToolCall();
  service.recordToolCall();
  service.recordToolCall();
  for (let turn = 0; turn < 9; turn += 1) service.advanceTurn();

  const atTurn9 = getPluginContext(await ctx.systemPrompt.assemble({}))[0].text;
  assert.ok(!/\bturn\s+9\b/i.test(atTurn9), 'status must not be emitted at non-boundary turn 9');
  assert.ok(!/tool calls remaining/i.test(atTurn9), 'remaining budget belongs to the boundary status only');

  service.advanceTurn();
  const atTurn10 = getPluginContext(await ctx.systemPrompt.assemble({}))[0].text;
  assert.match(atTurn10, /\bturn\s+10\b/i, 'status must be emitted at turn 10');
  assert.ok(atTurn10.includes('K35.80'), 'status must include verified code K35.80');
  assert.ok(atTurn10.includes('K52.9'), 'status must include verified code K52.9');
  assert.match(atTurn10, /tool calls remaining[^\n]*\b47\b/i, 'status must report 50 - 3 = 47 remaining tool calls');

  for (let turn = 10; turn < 20; turn += 1) service.advanceTurn();
  const atTurn20 = getPluginContext(await ctx.systemPrompt.assemble({}))[0].text;
  assert.match(atTurn20, /\bturn\s+20\b/i, 'status must be emitted again at turn 20');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory', 'entry role');
  assert.ok(entryId, 'entry id supplied by harness');
  const service = getService(ctx);
  assertServiceSurface(assert, service);

  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = getPluginContext(assembled);
  assert.equal(contexts.length, 1, 'plugin context must be registered in the real profile');
  const headerLine = contexts[0].text.split('\n')[0];
  assert.ok(headerLine.length > 0, 'plugin context must have a model-visible header line');

  // Nine real tool steps plus the closing answer: the tenth model request is the
  // first real turn-10 boundary. No manual advanceTurn calls are allowed here;
  // the plugin must derive turns/tool usage from the real session.
  const responses = [];
  for (let step = 0; step < 9; step += 1) {
    responses.push({
      tool: 'bash',
      arguments: { command: 'echo memory-step-' + step, description: 'Echo memory step ' + step },
    });
  }
  responses.push('已完成九次工具调用。');

  const result = await runTask({
    prompt: '请依次执行九个 echo 探针，然后结束。',
    responses,
    before: async (agent) => {
      const definitions = await ctx.tools.definitions(agent);
      const list = Array.isArray(definitions) ? definitions : definitions && definitions.schemas;
      const bash = Array.isArray(list) ? list.find((d) => d && d.name === 'bash') : null;
      assert.ok(bash, 'native bash tool must be visible to the real agent');
      assert.ok(JSON.stringify(bash.parameters || bash.schema || {}).includes('command'), 'native bash tool requires command');
      assert.ok(JSON.stringify(bash.parameters || bash.schema || {}).includes('description'), 'native bash tool requires description');

      service.noteVerifiedCode('K35.80');
      service.noteVerifiedCode('K52.9');
      // 50 - 9 real tool results = 41 remaining when the tenth request is assembled.
      service.setBudget({ maxTurns: 200, maxToolCalls: 50 });
    },
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, 10, 'nine tool steps plus one closing answer must produce 10 real model requests');
      const firstText = visibleRequestText(requests[0]);
      const tenthText = visibleRequestText(requests[9]);

      // The plugin context is model-visible in the real request.
      assert.ok(firstText.includes(headerLine), 'plugin context must be present in the first real model request');
      assert.ok(tenthText.includes(headerLine), 'plugin context must still be present in the tenth real model request');

      // Reverse: no status before the first 10-turn boundary.
      assert.ok(!/\bturn\s+10\b/i.test(firstText), 'status line must not appear in the first request');

      // Boundary driven by the real session: codes, turn and independently
      // computed remaining budget (50 - 9 executed tool calls) are visible.
      assert.match(tenthText, /\bturn\s+10\b/i, 'tenth real request must carry the turn-10 status');
      assert.ok(tenthText.includes('K35.80'), 'turn-10 status must include verified code K35.80');
      assert.ok(tenthText.includes('K52.9'), 'turn-10 status must include verified code K52.9');
      assert.match(tenthText, /tool calls remaining[^\n]*\b41\b/i, 'turn-10 status must report 50 - 9 = 41 remaining tool calls');

      // Evidence that the steps really executed as tools in this session.
      const toolResults = (Array.isArray(events) ? events : []).filter((e) => e && e.type === 'tool/result');
      const probeResults = toolResults.filter((e) => /memory-step-\d/.test(toolResultText(e)));
      assert.equal(probeResults.length, 9, 'nine real bash results must be recorded in the session');
      for (let step = 0; step < 9; step += 1) {
        assert.ok(
          probeResults.some((e) => toolResultText(e).includes('memory-step-' + step)),
          'real session must contain the output of bash step ' + step,
        );
      }
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return real requests and events');
}