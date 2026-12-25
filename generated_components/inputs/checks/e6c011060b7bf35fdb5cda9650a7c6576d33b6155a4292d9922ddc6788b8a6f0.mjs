// Independent ESM acceptance module for the cross-day-record-persistence plugin.

const CONDITION = {
  dailyReset: 'daily-reset',
  recordOnly: 'record-only',
  recordReviewPlan: 'record-review-plan',
  recordPlanFeedback: 'record-plan-feedback'
};

// Host interface names taken verbatim from indexMjs.
const SECTION_NAME = 'crd-record-section';
const TOOL_NOTE = 'record_note';
const TOOL_REVIEW = 'record_day_review';
const DEFAULT_STORY_KEY = 'cross-day-record-persistence'; // config.storeKey ?? name

function uid(globalThis, prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

function clone(x) {
  return JSON.parse(JSON.stringify(x));
}

// Miribration of addressable store key: the plugin reads ctx.reflect.get(stateKey)
// where stateKey = config.storeKey ?? name: The only prefix service the plugin
// provides is not the service store itself; the store is held via ctx.reflect metadata.
// In the host runtime the store is read with ctx.reflect.get(DEFAULT_STORY_KEY).
function readStore(ctx) {
  const raw = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(DEFAULT_STORY_KEY) : undefined;
  return raw && typeof raw === 'object' ? raw : { personalRecord: {}, plan: null, feedback: null };
}

function callOf(batch, callId) {
  return batch.results.find(r => r.callId === callId);
}

function sectionText(assembled) {
  const arr = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  const hit = arr.find(s => s && (s.name === SECTION_NAME || s.id === SECTION_NAME));
  if (!hit) return null;
  return typeof hit.text === 'string' ? hit.text : JSON.stringify(hit.text);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // 1. Registrierung verification: both tools plus the systemPrompt section.
  const gthis = globalThis;

  // Reset the story to a known empty state if the host permits writing.
  // We rely on the host's real ctx and the plugin's own tools to drive state changes.

  // Normal path: record a note, then read assembled system prompt with the default
  // 'record-only' condition -> injected section must contain the note.
  const day = uid(gthis, 'day');
  const note = 'Meal 60g raised glucose 40mg/dL (' + uid(gthis, 'note') + ')';

  const noteId = uid(gthis, 'call');
  const noteBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: noteId,
      name: TOOL_NOTE,
      arguments: JSON.stringify({ day, note })
    }],
    signal: new AbortController().signal
  });
  const noteHit = callOf(noteBatch, noteId);
  assert.ok(noteHit);
  assert.equal(noteHit.result.isError, false, noteHit.result.error && noteHit.result.error.message);
  assert.equal(noteHit.result.value.stored, true);
  assert.equal(noteHit.result.value.day, day);
  // Paper rule: a note lands in the per-day personal record.
  assert.equal(noteHit.result.value.record[day], note);

  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled);
  const txt = sectionText(assembled);
  assert.ok(txt, 'expected systemPrompt section ' + SECTION_NAME);
  // Default condition is 'record-only' -> the note must be injected.
  assert.ok(txt.includes('record-only'), 'section must state the condition: ' + txt);
  assert.ok(txt.includes(note), 'section must carry the personal note: ' + txt);
  assert.ok(txt.includes(day), 'section must carry the day: ' + txt);
  // 'record-only' passes no plan.
  assert.ok(!txt.includes('Plan for subsequent control'), 'record-only must not carry a plan: ' + txt);

  // Boundary/invalid path: Appending an empty note must not change the store.
  const before = clone(readStore(ctx));
  const emptyId = uid(gthis, 'call');
  const emptyBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: emptyId,
      name: TOOL_NOTE,
      arguments: JSON.stringify({ day, note: '   ' })
    }],
    signal: new AbortController().signal
  });
  const emptyHit = callOf(emptyBatch, emptyId);
  assert.ok(emptyHit);
  assert.equal(emptyHit.result.isError, false, emptyHit.result.error && emptyHit.result.error.message);
  assert.equal(emptyHit.result.value.stored, true);
  // Blank notes are DNS: the record value is unchanged.
  assert.deepEqual(emptyHit.result.value.record, before.personalRecord);

  // Syntax-boundary/invalid action: missing required note field.
  const badId = uid(gthis, 'call');
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badId,
      name: TOOL_NOTE,
      arguments: JSON.stringify({ day })
    }],
    signal: new AbortController().signal
  });
  const badHit = callOf(badBatch, badId);
  assert.ok(badHit);
  assert.equal(badHit.result.isError, true);

  // Tool registry includes both tools.
  const defs = ctx.tools.definitions();
  const names = (Array.isArray(defs) ? defs : []).map(d => d && (d.name || d.id || d.toolName));
  assert.ok(names.includes(TOOL_NOTE), 'record_note must be registered: ' + names.join(','));
  assert.ok(names.includes(TOOL_REVIEW), 'record_day_review must be registered: ' + names.join(','));
}

// ——— integrationCheck ———

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const gthis = globalThis;
  const day = uid(gthis, 'day');
  const note = 'Actvity 45min raised insulin sensitivity; 1U > 2.2 mmol/L (' + uid(gthis, 'note') + ')';
  const plan = 'Increase pre-melal bolus by 10% (' + uid(gthis, 'plan') + ')';
  const feedback = 'Plan executed on day ' + day + ': glucose stayed 5.1-7.8 mmol/L (' + uid(gthis, 'fb') + ')';

  // Turn 1: record the note through a real tool call.
  const t1 = await runTask({
    prompt: 'Please record the response note for day ' + day + ' using the record_note tool.',
    responses: [
      { tool: TOOL_NOTE, arguments: { day, note } },
      'Done.'
    ]
  });
  assert.ok(t1.requests.length >= 2, 'expected at least two model rounds with a tool call');

  const call = t1.events.find(e => e.type === 'tool/call' && e.data.name === TOOL_NOTE);
  assert.ok(call && call.data.callId, 'record_note tool call event missing');
  const message = t1.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool/result for record_note missing');
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  // Paper rule: the note is persisted in the personal record for the day.
  assert.ok(payload && (payload.record?.[day] === note || payload.stored === true), JSON.stringify(payload));

  // Turn 2: close-day review with a plan + execution feedback (default record-only condition).
  const t2 = await runTask({
    prompt: 'Please close day ' + day + ' and store the generated plan and feedback with record_day_review.',
    responses: [
      { tool: TOOL_REVIEW, arguments: { day, plan, feedback } },
      'Review recorded.'
    ]
  });
  assert.ok(t2.requests.length >= 2, 'expected at least two model rounds for the review tool call');

  const rCall = t2.events.find(e => e.type === 'tool/call' && e.data.name === TOOL_REVIEW);
  assert.ok(rCall && rCall.data.callId, 'record_day_review tool call event missing');
  const rMessage = t2.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === rCall.data.callId)?.data?.message;
  assert.ok(rMessage, 'tool/result for record_day_review missing');
  assert.notEqual(rMessage.isError, true);
  const rPayload = unwrap(rMessage.content);
  assert.equal(rPayload.day, undefined); // not part of the output shape
  assert.equal(rPayload.plan, plan, 'plan must be retained across the day');
  assert.equal(rPayload.feedback, feedback, 'feedback must be retained across the day');
  assert.equal(rPayload.record?.[day], note, 'personal record entry must survive the day closure');

  // Turn 3: with the default 'record-only' condition the next assembled system
  // prompt must inject the cross-day personal record but NOT the plan.
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled);
  const txt = sectionText(assembled);
  assert.ok(txt, 'expected systemPrompt section ' + SECTION_NAME);
  assert.ok(txt.includes(note), 'next-day system prompt must reference the previous day note: ' + txt);
  assert.ok(txt.includes(day), 'next-day system prompt must reference the previous day: ' + txt);
  assert.ok(!txt.includes(plan), 'record-only condition must not inject the plan: ' + txt);

  // Daily-reset negativity control: the record cleared by record_day_review under
  // daily-reset must vanish from the system prompt. We verify through the state
  // that the host holds after a record-only closure carrying a note.
  const store = readStore(ctx);
  assert.ok(store && store.personalRecord && store.personalRecord[day] === note,
    'host store must persist the day note across the session: ' + JSON.stringify(store));
}
