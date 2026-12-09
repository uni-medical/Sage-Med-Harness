// Independent acceptance check for the contextMemory entry (HetMedAgent shared memory).
//
// This file is deliberately independent of the candidate source directory: it imports
// nothing from it and only drives the real services exposed by the installed Entry in a
// real DSH profile. It does not create a fake context, does not assert mere existence,
// and never contacts an external model.

const PATIENT_A = 'memory-A-75y-female-EF62';
const PATIENT_B = 'memory-B-61y-male-CXR';
const MSG_A = 'dispatch ECHO and ECG specialists for risk stratification';
const MSG_B = 'second session acuity review';

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map((message) => contentText(message && message.content)).join('\n');
}

function eventUserText(events) {
  const parts = [];
  for (const event of events) {
    if (event && event.type === 'user/message' && event.data) {
      parts.push(contentText(event.data.content));
    }
  }
  return parts.join('\n');
}

function count(haystack, needle) {
  let total = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return total;
    total += 1;
    from = at + needle.length;
  }
}

function memoryService(ctx, assert) {
  const service = ctx.reflect.get('hetmedSharedMemoryService');
  assert.ok(service, 'the installed entry must provide hetmedSharedMemoryService');
  for (const method of ['getState', 'setPatientContext', 'setModalities', 'setTasks', 'appendInteraction', 'render']) {
    assert.equal(typeof service[method], 'function', 'hetmedSharedMemoryService.' + method + ' must be callable');
  }
  return service;
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof entryId, 'string');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'real DSH session store is required');
  const service = memoryService(ctx, assert);

  const cwd = process.cwd();
  const sessionA = ctx.sessions.create(undefined, { meta: { cwd } });
  const sessionB = ctx.sessions.create(undefined, { meta: { cwd } });
  assert.notEqual(sessionA.id, sessionB.id, 'two real sessions must have distinct identities');

  // V(C), L(C), D(C): each real session drives its own state.
  service.setPatientContext(sessionA, PATIENT_A);
  service.setModalities(sessionA, ['ECHO', 'ECG', 'ECHO']);
  service.setTasks(sessionA, ['risk stratification', 'severity assessment', 'risk stratification']);
  service.setPatientContext(sessionB, PATIENT_B);
  service.setModalities(sessionB, ['CXR']);
  service.setTasks(sessionB, ['acuity assessment']);

  const textA = service.render(sessionA);
  const textB = service.render(sessionB);
  for (const label of ['V(C)', 'L(C)', 'D(C)', 'H(C)']) {
    assert.ok(textA.includes(label), 'rendered Context(C) must expose ' + label);
  }
  assert.ok(textA.includes(PATIENT_A), 'session A patient context must be rendered');
  assert.ok(!textA.includes(PATIENT_B), 'session A must not render session B patient context');
  assert.ok(textB.includes(PATIENT_B), 'session B patient context must be rendered');
  assert.ok(!textB.includes(PATIENT_A), 'session B must not render session A patient context');

  // Modality registry and task list are deduplicated; task order is preserved.
  assert.equal(count(textA, 'ECHO'), 1, 'duplicate modalities must be recorded once');
  assert.equal(count(textA, 'ECG'), 1, 'each modality must appear once');
  assert.equal(count(textA, 'risk stratification'), 1, 'duplicate tasks must be recorded once');
  assert.ok(textA.indexOf('risk stratification') < textA.indexOf('severity assessment'), 'task order must be preserved');

  // Empty session: stable structure and no leakage.
  const sessionEmpty = ctx.sessions.create(undefined, { meta: { cwd } });
  const textEmpty = service.render(sessionEmpty);
  for (const label of ['V(C)', 'L(C)', 'D(C)', 'H(C)']) {
    assert.ok(textEmpty.includes(label), 'empty Context(C) must keep ' + label);
  }
  assert.ok(!textEmpty.includes(PATIENT_A), 'empty session must not expose another session');

  // H(C): real append/eviction behavior. The source declares a default of 20 records,
  // and the entry has no configuration that could change it.
  for (let i = 0; i < 22; i += 1) {
    service.appendInteraction(sessionA, {
      agent: i % 2 === 0 ? 'orchestrator' : 'echo',
      message: 'hist-' + String(i).padStart(2, '0'),
    });
  }
  const withHistory = service.render(sessionA);
  const kept = withHistory.match(/hist-\d\d/g) || [];
  assert.equal(kept.length, 20, 'the most recent 20 interactions must be retained');
  assert.equal(new Set(kept).size, 20, 'retained interactions must be unique');
  assert.ok(withHistory.includes('hist-21') && withHistory.includes('hist-02'), 'the newest 20 interactions must remain');
  assert.ok(!withHistory.includes('hist-00') && !withHistory.includes('hist-01'), 'older interactions must be evicted');
  assert.ok(withHistory.includes(PATIENT_A), 'history updates must not drop V(C)');

  // The rendered output must change when the mechanism input changes.
  service.appendInteraction(sessionA, { agent: 'reasoning', message: 'hist-22' });
  const updated = service.render(sessionA);
  assert.ok(updated.includes('hist-22'), 'a newly appended interaction must be rendered');
  assert.ok(!updated.includes('hist-02'), 'the oldest retained interaction must be evicted');
  assert.equal((updated.match(/hist-\d\d/g) || []).length, 20, 'history bound must still hold after update');

  // Invalid inputs must be rejected by the real mechanism, not silently stored.
  assert.throws(() => service.setPatientContext(sessionA, 42), TypeError);
  assert.throws(() => service.setModalities(sessionA, 'ECHO'), TypeError);
  assert.throws(() => service.appendInteraction(sessionA, { agent: '', message: 'x' }), TypeError);

  // Call the real prompt assembler. Without an Agent there is no session to render,
  // so presence of a section is not required, but no session memory may leak globally.
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && Array.isArray(assembled.sections) && Array.isArray(assembled.contexts), 'real systemPrompt.assemble must return a prompt assembly');
  const globalText = assembled.contexts
    .map((context) => (context && typeof context.text === 'string' ? context.text : ''))
    .join('\n');
  assert.ok(!globalText.includes(PATIENT_A), 'global assembly must not leak per-session patient context');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof entryId, 'string');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask helper');
  const service = memoryService(ctx, assert);
  let firstSession;
  let secondSession;

  // First real Agent turn: the memory is written on the real Agent session before the
  // first prompt assembly, then read from the model-visible request and durable events.
  await runTask({
    prompt: 'Report the shared-memory patient, modalities, tasks, and interaction history for this session.',
    responses: ['Shared memory read: patient, modalities, tasks, and history are present.'],
    before(agent) {
      assert.ok(agent && agent.session && agent.session.id, 'a real Agent session is required');
      firstSession = agent.session;
      service.setPatientContext(firstSession, PATIENT_A);
      service.setModalities(firstSession, ['ECHO', 'ECG']);
      service.setTasks(firstSession, ['risk stratification', 'severity assessment']);
      service.appendInteraction(firstSession, { agent: 'orchestrator', message: MSG_A });
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the real Agent must issue a model request');
      const text = requestText(requests[0]);
      assert.ok(text.includes(PATIENT_A), 'first request must carry V(C) for the current session');
      assert.ok(text.includes('ECHO') && text.includes('ECG'), 'first request must carry L(C)');
      assert.ok(text.includes('risk stratification') && text.includes('severity assessment'), 'first request must carry D(C)');
      assert.ok(text.includes(MSG_A), 'first request must carry H(C)');
      assert.equal(count(text, PATIENT_A), 1, 'V(C) must be injected exactly once per request');
      assert.ok(eventUserText(events).includes(PATIENT_A), 'injected context must persist as a real user-role snapshot');

      // Independently compare the real service state with what the model saw.
      const stateText = service.render(firstSession);
      assert.ok(stateText.includes(PATIENT_A) && stateText.includes(MSG_A), 'service state must match the injected context');
    },
  });

  // Second, fresh real Agent turn: a different session must not inherit the first
  // session's patient, modalities, tasks, or history.
  await runTask({
    prompt: 'Report the shared-memory patient, modalities, tasks, and interaction history for this session.',
    responses: ['Second session shared memory read.'],
    before(agent) {
      assert.ok(agent && agent.session && agent.session.id, 'a real Agent session is required');
      secondSession = agent.session;
      assert.notEqual(secondSession.id, firstSession.id, 'runTask must drive a fresh real session');
      service.setPatientContext(secondSession, PATIENT_B);
      service.setModalities(secondSession, ['CXR']);
      service.setTasks(secondSession, ['acuity assessment']);
      service.appendInteraction(secondSession, { agent: 'clinician', message: MSG_B });
    },
    after(agent, { requests }) {
      const text = requestText(requests[0]);
      assert.ok(text.includes(PATIENT_B), 'second request must carry its own V(C)');
      assert.ok(text.includes('CXR'), 'second request must carry its own L(C)');
      assert.ok(text.includes('acuity assessment'), 'second request must carry its own D(C)');
      assert.ok(text.includes(MSG_B), 'second request must carry its own H(C)');
      assert.ok(!text.includes(PATIENT_A), 'patient context must not leak across sessions');
      assert.ok(!text.includes(MSG_A), 'interaction history must not leak across sessions');
      assert.equal(count(text, PATIENT_B), 1, 'second-session V(C) must be injected exactly once');

      const firstState = service.render(firstSession);
      const secondState = service.render(secondSession);
      assert.ok(firstState.includes(PATIENT_A) && !firstState.includes(PATIENT_B), 'first session state must remain isolated');
      assert.ok(secondState.includes(PATIENT_B) && !secondState.includes(PATIENT_A), 'second session state must remain isolated');
    },
  });
}