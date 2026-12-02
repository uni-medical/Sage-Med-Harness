/**
 * Independent acceptance checks for Entry dsh-plugin:user/added/cf4369d5ebb5384a51752f69
 * Role: contextMemory. Mechanism under test: shared-state + checkpoint dynamic context.
 *
 * Evidence only from the live host: the plugin's real registration
 * (`systemPrompt.context`), the real `phdcSharedState` service, the real model
 * requests produced by `runTask`, and the real session log read back through
 * `ctx.sessionQuery.readSession`.
 *
 * No plugin module imports, no fabricated ctx, no fake events, no external model
 * calls, no read of the old entry's source tree.
 */

const SERVICE_NAMES = ['phdcSharedState', 'phdc-shared-state', 'sharedState'];

/** A rendered shared-state summary must say it is the shared collection state. */
const SUMMARY_MARK = /shared collection state/i;
const TASK_MARK = /task contract/i;
const NAMESPACED = /[\/:.]/;

const STATUS = {
  valid: 'valid',
  candidate: 'candidate',
};

function isFn(value) {
  return typeof value === 'function';
}

function json(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function countOf(text, pattern) {
  const match = pattern.exec(text);
  return match ? Number(match[1]) : null;
}

function expectThrows(assert, label, fn, ErrorType) {
  let error = null;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error !== null, label + ': the real service must reject this input');
  assert.ok(
    error instanceof ErrorType || (error && error.constructor && error.constructor.name === ErrorType.name),
    label + ': expected ' + ErrorType.name + ', got ' + (error && error.constructor && error.constructor.name) + ' (' + (error && error.message) + ')',
  );
  return error;
}

function resolveSharedState(ctx, assert) {
  const tried = [];
  for (const name of SERVICE_NAMES) {
    let value;
    try {
      value = ctx.reflect.get(name, false);
    } catch {
      value = undefined;
    }
    if (!value) value = ctx[name];
    tried.push(name + '=' + (value ? 'present' : 'absent'));
    if (value && typeof value === 'object') return { name, service: value, tried };
  }
  assert.ok(
    false,
    'host does not expose the shared-state service under any documented name (' + tried.join(', ') + '); the mechanism must provide a readable store service',
  );
  return null;
}

function requireCapabilities(service, assert) {
  for (const method of [
    'addSource',
    'addDocument',
    'addEvidenceFragment',
    'setRecordAssessment',
    'summary',
    'checkpoint',
    'restore',
  ]) {
    assert.ok(isFn(service[method]), 'shared-state service must expose ' + method + '() as part of its documented contract');
  }
}

function contextEntries(assembly) {
  return assembly && Array.isArray(assembly.contexts) ? assembly.contexts.filter((entry) => entry && typeof entry.name === 'string') : [];
}

async function readStateContext(ctx, assert, label) {
  assert.ok(ctx.systemPrompt && isFn(ctx.systemPrompt.assemble), 'host must expose systemPrompt.assemble()');
  const assembly = await ctx.systemPrompt.assemble({});
  const entries = contextEntries(assembly);
  assert.ok(entries.length > 0, label + ': systemPrompt.assemble() must resolve at least one dynamic context');
  const candidates = entries.filter((entry) => SUMMARY_MARK.test(textOfContent(entry.text)));
  assert.equal(
    candidates.length,
    1,
    label + ': exactly one registered dynamic context must render the shared collection state (found ' + candidates.map((c) => c.name).join(', ') + ')',
  );
  const entry = candidates[0];
  assert.ok(NAMESPACED.test(entry.name), label + ': dynamic context name must carry a plugin namespace/prefix, got ' + entry.name);
  return { entry, text: typeof entry.text === 'string' ? entry.text : '' };
}

function assertSummaryRendered(assert, text, summary, label) {
  assert.match(text, SUMMARY_MARK);
  assert.match(text, TASK_MARK);
  assert.equal(countOf(text, /sources?\s*[:=]?\s*(\d+)/i), summary.sourceCount, label + ': rendered source count must equal the service summary');
  assert.equal(countOf(text, /documents?\s*[:=]?\s*(\d+)/i), summary.documentCount, label + ': rendered document count must equal the service summary');
  assert.equal(countOf(text, /evidence\s*fragments?\s*[:=]?\s*(\d+)/i), summary.fragmentCount, label + ': rendered fragment count must equal the service summary');
  assert.equal(countOf(text, /record\s*assessments?\s*[:=]?\s*(\d+)/i), summary.assessmentCount, label + ': rendered assessment count must equal the service summary');
  assert.equal(countOf(text, /revision\s*[:=]?\s*(\d+)/i), summary.revision, label + ': rendered revision must equal the service summary revision');
}

function assertStatusRendered(assert, text, status, count, label) {
  assert.ok(text.includes(status + '=' + count), label + ': rendered summary must expose assessment status ' + status + '=' + count);
}

function messageOfEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const data = event.data;
  if (!data || typeof data !== 'object') return null;
  return data.message && typeof data.message === 'object' ? data.message : data;
}

function isRuntimeContextMessage(message) {
  return Boolean(message && message.source && message.source.kind === 'runtime-context');
}

function assistantText(events) {
  return events
    .filter((event) => event && event.type === 'assistant/message')
    .map((event) => textOfContent((messageOfEvent(event) || {}).content))
    .join('\n');
}

function requestMessages(result, label, assert) {
  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, label + ': runTask() must return the real model requests');
  const request = result.requests[result.requests.length - 1] || {};
  const messages = Array.isArray(request.messages)
    ? request.messages
    : Array.isArray(request.request && request.request.messages)
      ? request.request.messages
      : null;
  assert.ok(Array.isArray(messages) && messages.length > 0, label + ': the real model request must carry chat messages');
  return messages;
}

function runtimeContextMessages(messages) {
  return messages.filter((message) => isRuntimeContextMessage(message) || isRuntimeContextMessage(messageOfEvent({ data: message })));
}

function assertRuntimeContextMessage(assert, messages, expectedText, summary, label) {
  const runtimeMessages = messages.filter((message) => {
    const candidate = message && message.source ? message : messageOfEvent({ data: message });
    return isRuntimeContextMessage(candidate) && (candidate.role === 'user' || message.role === 'user');
  });
  assert.equal(runtimeMessages.length, 1, label + ': exactly one runtime-context user message may appear in a single request (per-request dedupe), found ' + runtimeMessages.length);
  const message = runtimeMessages[0].source ? runtimeMessages[0] : messageOfEvent({ data: runtimeMessages[0] });
  assert.equal(message.role, 'user', label + ': the materialized runtime context must be a user message');
  assert.equal(message.source.kind, 'runtime-context', label + ': runtime context must be materialized with source.kind === "runtime-context"');
  if (message.source.form !== undefined) {
    assert.equal(message.source.form, 'snapshot', label + ': runtime context snapshot form must be "snapshot"');
  }
  const body = textOfContent(message.content);
  const lines = expectedText.split('\n').filter(Boolean);
  assert.ok(
    body.includes(expectedText) || lines.every((line) => body.includes(line)),
    label + ': the model-visible user message must contain the dynamic context text. Expected section text:\n' + expectedText + '\nActual:\n' + body,
  );
  assertSummaryRendered(assert, body, summary, label);
  const sections = message.source.sections;
  assert.ok(Array.isArray(sections) && sections.length > 0, label + ': runtime-context snapshot must carry its resolved source.sections');
  assert.ok(
    sections.some((section) => typeof section.text === 'string' && (section.text === expectedText || lines.every((line) => section.text.includes(line)))),
    label + ': source.sections must carry the plugin section text',
  );
  // Dedupe must be counted inside this one request body, not across requests.
  const occurrences = body.split('Shared collection state').length - 1;
  assert.equal(occurrences, 1, label + ': the shared-state summary must appear exactly once in one request body');
  return message;
}

function promptVisible(assert, messages, marker, label) {
  const texts = messages.map((message) => textOfContent(message.content)).join('\n');
  assert.ok(texts.includes(marker), label + ': the real user prompt must be visible to the model');
}

function findEventMessage(events, expectedText) {
  return events
    .filter((event) => event && event.type === 'user/message')
    .map((event) => messageOfEvent(event))
    .filter(Boolean)
    .find((message) => isRuntimeContextMessage(message) && (textOfContent(message.content).includes(expectedText.split('\n')[0]) || expectedText.split('\n').every((line) => textOfContent(message.content).includes(line))));
}

function lastUserMessageText(events, marker) {
  return events
    .filter((event) => event && event.type === 'user/message')
    .map((event) => textOfContent((messageOfEvent(event) || {}).content))
    .filter((text) => text.includes(marker))
    .join('\n');
}

function newToken(prefix) {
  return prefix + ':' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 8);
}

function fixtureFragment(token, suffix) {
  return {
    fragmentId: 'review:fragment:' + token + ':' + suffix,
    sourceUrl: 'https://example.org/review/' + token + '/document.html',
    documentHash: 'sha256:' + token.repeat(4),
    retrievedAt: '2026-11-23T00:00:00.000Z',
    text: 'Shared-state acceptance sentence: cases rose by 4.2% inside the review window.',
    charStart: 120,
    charEnd: 200,
    tableContext: { headers: ['week', 'cases'], rowIndex: 3, notes: ['table row context'] },
    jsonPointer: '/results/0/segment',
    headingContext: 'Results',
  };
}

async function waitForSession(ctx, sessionId, predicate, label, assert) {
  let snapshot = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    snapshot = await ctx.sessionQuery.readSession(sessionId);
    if (snapshot && Array.isArray(snapshot.events) && predicate(snapshot)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(snapshot, label + ': readSession(' + sessionId + ') must return a session log snapshot');
  assert.ok(
    snapshot && Array.isArray(snapshot.events) && predicate(snapshot),
    label + ': readSession(' + sessionId + ') must persist the runtime-context user message and the assistant reply; got types ' +
      (snapshot && snapshot.events ? snapshot.events.map((event) => event.type).join(',') : 'none'),
  );
  return snapshot;
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(typeof entryId === 'string' && /^dsh-plugin:/.test(entryId), 'entryId must be the real DSH entry id');
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck must receive the real DSH context');

  const resolved = resolveSharedState(ctx, assert);
  const service = resolved.service;
  requireCapabilities(service, assert);
  const token = newToken('runtime');

  const baseline = await readStateContext(ctx, assert, 'baseline');
  const s0 = service.summary();
  assert.ok(Number.isInteger(s0.revision) && s0.revision >= 0, 'shared-state summary must expose a non-negative integer revision');
  const baselineAgain = await readStateContext(ctx, assert, 'baseline-repeat');
  assert.equal(baselineAgain.text, baseline.text, 'the dynamic context must be deterministic while the shared state is unchanged');

  const sourceId = 'review:source:' + token;
  const documentId = 'review:document:' + token;
  const fragmentId = 'review:fragment:' + token;
  const validRecordId = 'review:record:valid:' + token;

  service.addSource({ sourceId, canonicalUrl: 'https://example.org/review/' + token, title: 'Review fixture source' });
  service.addDocument({
    documentId,
    sourceId,
    documentHash: 'sha256:' + token.repeat(4),
    retrievedAt: '2026-11-23T00:00:00.000Z',
    mediaType: 'text/html',
  });
  const fragmentInput = fixtureFragment(token, 'a');
  service.addEvidenceFragment(fragmentInput);
  service.setRecordAssessment({ recordId: validRecordId, status: STATUS.valid, reasons: ['review fixture'] });

  const s1 = service.summary();
  assert.equal(s1.revision, s0.revision + 4, 'each recorded shared-state operation must advance the revision exactly once');
  assert.equal(s1.sourceCount, s0.sourceCount + 1, 'addSource must be reflected in the shared-state summary');
  assert.equal(s1.documentCount, s0.documentCount + 1, 'addDocument must be reflected in the shared-state summary');
  assert.equal(s1.fragmentCount, s0.fragmentCount + 1, 'addEvidenceFragment must be reflected in the shared-state summary');
  assert.equal(s1.assessmentCount, s0.assessmentCount + 1, 'setRecordAssessment must be reflected in the shared-state summary');
  assert.equal(s1.statusCounts.valid, (s0.statusCounts.valid || 0) + 1, 'assessment status counts must be tracked per status');

  const seeded = await readStateContext(ctx, assert, 'after-seed');
  assert.notEqual(seeded.text, baseline.text, 'mutating the shared state must change the dynamic context rendered by systemPrompt.assemble()');
  assertSummaryRendered(assert, seeded.text, s1, 'after-seed');
  assertStatusRendered(assert, seeded.text, STATUS.valid, s1.statusCounts.valid, 'after-seed');

  const stored = service.getEvidenceFragment(fragmentId);
  assert.ok(stored && typeof stored === 'object', 'the service must return the stored evidence fragment');
  assert.equal(stored.fragmentId, fragmentInput.fragmentId, 'evidence fragment must keep its id');
  assert.equal(stored.sourceUrl, fragmentInput.sourceUrl, 'evidence fragment must keep its source URL');
  assert.equal(stored.documentHash, fragmentInput.documentHash, 'evidence fragment must keep its document hash');
  assert.equal(stored.retrievedAt, fragmentInput.retrievedAt, 'evidence fragment must keep its retrieval time');
  assert.equal(stored.charStart, fragmentInput.charStart, 'evidence fragment must keep its start character offset');
  assert.equal(stored.charEnd, fragmentInput.charEnd, 'evidence fragment must keep its end character offset');
  assert.equal(stored.jsonPointer, fragmentInput.jsonPointer, 'evidence fragment must keep its JSON pointer');
  assert.equal(stored.headingContext, fragmentInput.headingContext, 'evidence fragment must keep its heading context');
  assert.ok(stored.tableContext && typeof stored.tableContext === 'object', 'evidence fragment must keep its table row/column context');
  assert.equal(json(stored.tableContext.headers), json(fragmentInput.tableContext.headers), 'table context headers must be preserved');
  assert.equal(stored.tableContext.rowIndex, fragmentInput.tableContext.rowIndex, 'table context row index must be preserved');
  assert.equal(json(stored.tableContext.notes), json(fragmentInput.tableContext.notes), 'table context notes must be preserved');

  const assessment = service.getRecordAssessment(validRecordId);
  assert.ok(assessment && typeof assessment === 'object', 'the service must return the stored record assessment');
  assert.equal(assessment.recordId, validRecordId, 'record assessment must keep its record id');
  assert.equal(assessment.status, STATUS.valid, 'record assessment must keep its status');

  const checkpoint = service.checkpoint();
  assert.ok(checkpoint && typeof checkpoint === 'object', 'checkpoint() must return a snapshot object');
  assert.ok(Number.isInteger(checkpoint.version) && checkpoint.version >= 1, 'checkpoint() must be versioned');
  assert.ok(checkpoint.fingerprints && typeof checkpoint.fingerprints.task === 'string', 'checkpoint() must fingerprint the task contract');
  assert.ok(typeof checkpoint.fingerprints.config === 'string', 'checkpoint() must fingerprint the configuration');
  assert.ok(typeof checkpoint.fingerprints.policies === 'string', 'checkpoint() must fingerprint the policies');

  const cpDocumentId = 'review:document:cp:' + token;
  const candidateRecordId = 'review:record:candidate:' + token;
  service.addDocument({
    documentId: cpDocumentId,
    sourceId,
    documentHash: 'sha256:' + token.repeat(8),
    retrievedAt: '2026-11-23T01:00:00.000Z',
  });
  service.setRecordAssessment({ recordId: candidateRecordId, status: STATUS.candidate, reasons: ['later addition'] });
  const s2 = service.summary();
  assert.equal(s2.revision, s1.revision + 2, 'later operations must advance the revision');
  assert.equal(s2.documentCount, s1.documentCount + 1, 'later addDocument must be reflected in the summary');
  assert.equal(s2.statusCounts.candidate, 1, 'later assessment status must be reflected in the summary');

  const mutated = await readStateContext(ctx, assert, 'after-later-mutation');
  assert.notEqual(mutated.text, seeded.text, 'a second state mutation must change the rendered context again');
  assertSummaryRendered(assert, mutated.text, s2, 'after-later-mutation');
  assertStatusRendered(assert, mutated.text, STATUS.candidate, 1, 'after-later-mutation');
  assertStatusRendered(assert, mutated.text, STATUS.valid, s1.statusCounts.valid, 'after-later-mutation');

  const restored = service.restore(checkpoint);
  assert.equal(restored.ok, true, 'restore() of a matching checkpoint must succeed');
  assert.equal(json(restored.mismatches), json([]), 'successful restore must report no fingerprint mismatches');
  const restoredSummary = service.summary();
  assert.equal(restoredSummary.revision, s1.revision, 'restore must revert the state revision');
  assert.equal(restoredSummary.documentCount, s1.documentCount, 'restore must revert the document registry');
  assert.equal(restoredSummary.fragmentCount, s1.fragmentCount, 'restore must revert the evidence fragments');
  assert.equal(restoredSummary.statusCounts.candidate, undefined, 'restore must revert later assessment statuses');
  const restoredContext = await readStateContext(ctx, assert, 'after-restore');
  assert.equal(restoredContext.text, seeded.text, 'restore must revert the model-visible dynamic context to the checkpointed summary');
  assert.deepEqual(service.getEvidenceFragment(fragmentId), stored, 'restore must keep the checkpointed evidence fragment');

  const mismatchTask = service.restore(checkpoint, { taskContract: { reviewToken: token } });
  assert.equal(mismatchTask.ok, false, 'restore must reject a checkpoint whose task-contract fingerprint does not match');
  assert.equal(json(mismatchTask.mismatches), json(['task']), 'task-contract mismatch must be reported as "task"');
  const mismatchConfig = service.restore(checkpoint, { config: { reviewToken: token } });
  assert.equal(mismatchConfig.ok, false, 'restore must reject a checkpoint whose config fingerprint does not match');
  assert.equal(json(mismatchConfig.mismatches), json(['config']), 'config mismatch must be reported as "config"');
  const mismatchPolicies = service.restore(checkpoint, { policies: { reviewToken: token } });
  assert.equal(mismatchPolicies.ok, false, 'restore must reject a checkpoint whose policy fingerprint does not match');
  assert.equal(json(mismatchPolicies.mismatches), json(['policies']), 'policy mismatch must be reported as "policies"');

  const afterRejects = await readStateContext(ctx, assert, 'after-rejected-restores');
  assert.equal(afterRejects.text, seeded.text, 'rejected restores must not mutate the shared state');
  const afterRejectsSummary = service.summary();
  assert.equal(afterRejectsSummary.revision, s1.revision, 'rejected restores must not mutate the revision');

  expectThrows(assert, 'charEnd < charStart', () => service.addEvidenceFragment({ ...fragmentInput, fragmentId: fragmentId + ':bad-range', charStart: 10, charEnd: 9 }), RangeError);
  expectThrows(assert, 'jsonPointer without leading slash', () => service.addEvidenceFragment({ ...fragmentInput, fragmentId: fragmentId + ':bad-pointer', jsonPointer: 'results/0' }), TypeError);
  expectThrows(assert, 'unknown assessment status', () => service.setRecordAssessment({ recordId: validRecordId + ':bad', status: 'approved' }), TypeError);
  expectThrows(assert, 'missing canonicalUrl', () => service.addSource({ sourceId: sourceId + ':bad' }), TypeError);
  expectThrows(assert, 'unsupported checkpoint version', () => service.restore({ ...checkpoint, version: checkpoint.version + 999 }), Error);

  const finalSummary = service.summary();
  assert.equal(finalSummary.revision, s1.revision, 'rejected inputs must not advance the shared-state revision');
  assert.equal(finalSummary.fragmentCount, s1.fragmentCount, 'rejected inputs must not register evidence fragments');
  const finalContext = await readStateContext(ctx, assert, 'final');
  assert.equal(finalContext.text, seeded.text, 'rejected inputs must leave the rendered context unchanged');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(typeof entryId === 'string' && /^dsh-plugin:/.test(entryId), 'entryId must be the real DSH entry id');
  assert.ok(typeof runTask === 'function', 'integrationCheck requires the host-provided runTask()');
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck must receive the real DSH context');
  assert.ok(ctx.sessionQuery && isFn(ctx.sessionQuery.readSession), 'host must expose ctx.sessionQuery.readSession()');

  const resolved = resolveSharedState(ctx, assert);
  const service = resolved.service;
  requireCapabilities(service, assert);
  const token = newToken('integration');

  const baseline = await readStateContext(ctx, assert, 'integration-baseline');
  const s0 = service.summary();

  const sourceId = 'review:source:' + token;
  const documentId = 'review:document:' + token;
  const validRecordId = 'review:record:valid:' + token;
  service.addSource({ sourceId, canonicalUrl: 'https://example.org/review/' + token, title: 'Integration fixture source' });
  service.addDocument({ documentId, sourceId, documentHash: 'sha256:' + token.repeat(4), retrievedAt: '2026-11-23T00:00:00.000Z' });
  service.addEvidenceFragment(fixtureFragment(token, 'integration'));
  service.setRecordAssessment({ recordId: validRecordId, status: STATUS.valid, reasons: ['integration fixture'] });
  const sA = service.summary();
  assert.equal(sA.revision, s0.revision + 4, 'phase A must perform four real shared-state operations before the first turn');
  const expectedA = await readStateContext(ctx, assert, 'integration-phase-a');
  const checkpoint = service.checkpoint();
  assert.ok(checkpoint && Number.isInteger(checkpoint.version), 'integration must be able to checkpoint the shared state');

  let sidA = null;
  const markerA = 'review-check-phase-a-' + token;
  const replyA = 'Shared collection state acknowledged for phase A.';
  const runA = await runTask({
    prompt: 'Summarize the shared collection state for the reviewer. Marker: ' + markerA,
    responses: [replyA],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0, 'before(agent) must expose the real session id');
      sidA = agent.session.id;
    },
  });
  const messagesA = requestMessages(runA, 'phase A', assert);
  assert.equal(runA.requests.length, 1, 'phase A must issue exactly one real model request');
  promptVisible(assert, messagesA, markerA, 'phase A');
  assertRuntimeContextMessage(assert, messagesA, expectedA.text, sA, 'phase A');
  assert.ok(assistantText(runA.events).includes(replyA), 'phase A must persist the deterministic assistant reply');
  const runtimeEventA = findEventMessage(runA.events, expectedA.text);
  assert.ok(runtimeEventA, 'phase A must append the runtime-context snapshot as a real session user message');
  assert.equal(runtimeEventA.source.kind, 'runtime-context', 'the persisted runtime-context user message must keep its source kind');
  assert.equal(runtimeEventA.role, 'user', 'the persisted runtime context must be a user message');

  const documentId2 = 'review:document:2:' + token;
  const candidateRecordId = 'review:record:candidate:' + token;
  service.addDocument({ documentId: documentId2, sourceId, documentHash: 'sha256:' + token.repeat(8), retrievedAt: '2026-11-23T02:00:00.000Z' });
  service.setRecordAssessment({ recordId: candidateRecordId, status: STATUS.candidate, reasons: ['integration addition'] });
  const sB = service.summary();
  assert.equal(sB.revision, sA.revision + 2, 'phase B must perform two real shared-state operations');
  const expectedB = await readStateContext(ctx, assert, 'integration-phase-b');
  assert.notEqual(expectedB.text, expectedA.text, 'new shared-state changes must produce a different dynamic context before the second turn');
  assert.ok(expectedB.text.includes(STATUS.candidate + '=1'), 'phase B context must expose the newly recorded assessment status');

  let sidB = null;
  const markerB = 'review-check-phase-b-' + token;
  const replyB = 'Updated shared collection state acknowledged for phase B.';
  const runB = await runTask({
    prompt: 'Re-read the shared collection state after the update. Marker: ' + markerB,
    responses: [replyB],
    before(agent) {
      sidB = agent.session.id;
    },
  });
  const messagesB = requestMessages(runB, 'phase B', assert);
  assert.equal(runB.requests.length, 1, 'phase B must issue exactly one real model request');
  promptVisible(assert, messagesB, markerB, 'phase B');
  const contextB = assertRuntimeContextMessage(assert, messagesB, expectedB.text, sB, 'phase B');
  const bodyB = textOfContent(contextB.content);
  assert.ok(bodyB.includes(STATUS.candidate + '=1'), 'phase B model request must expose the updated assessment status');
  assert.ok(assistantText(runB.events).includes(replyB), 'phase B must persist the deterministic assistant reply');
  assert.ok(findEventMessage(runB.events, expectedB.text), 'phase B must append the new runtime-context snapshot as a real session user message');

  const mismatch = service.restore(checkpoint, { taskContract: { reviewToken: token } });
  assert.equal(mismatch.ok, false, 'integration must reject a checkpoint restore whose task fingerprint does not match');
  assert.equal(json(mismatch.mismatches), json(['task']), 'integration mismatch must be reported as "task"');
  const rejected = await readStateContext(ctx, assert, 'integration-after-rejected-restore');
  assert.equal(rejected.text, expectedB.text, 'a rejected restore must not change the model-visible context');

  const restored = service.restore(checkpoint);
  assert.equal(restored.ok, true, 'integration must restore the matching checkpoint');
  const sC = service.summary();
  assert.equal(sC.revision, sA.revision, 'restore must revert the shared-state revision');
  assert.equal(sC.documentCount, sA.documentCount, 'restore must revert the document registry');
  assert.equal(sC.statusCounts.candidate, undefined, 'restore must revert the later assessment status');
  const expectedC = await readStateContext(ctx, assert, 'integration-phase-c');
  assert.equal(expectedC.text, expectedA.text, 'checkpoint restore must revert the dynamic context to the checkpointed summary');

  let sidC = null;
  const markerC = 'review-check-phase-c-' + token;
  const replyC = 'Restored shared collection state acknowledged for phase C.';
  const runC = await runTask({
    prompt: 'Read the shared collection state after the checkpoint restore. Marker: ' + markerC,
    responses: [replyC],
    before(agent) {
      sidC = agent.session.id;
    },
  });
  const messagesC = requestMessages(runC, 'phase C', assert);
  assert.equal(runC.requests.length, 1, 'phase C must issue exactly one real model request');
  promptVisible(assert, messagesC, markerC, 'phase C');
  const contextC = assertRuntimeContextMessage(assert, messagesC, expectedC.text, sC, 'phase C');
  const bodyC = textOfContent(contextC.content);
  assert.ok(bodyC.includes('revision ' + sA.revision), 'phase C model request must expose the restored revision');
  assert.ok(!bodyC.includes(STATUS.candidate + '=1'), 'phase C model request must not expose the reverted assessment status');
  assert.ok(assistantText(runC.events).includes(replyC), 'phase C must persist the deterministic assistant reply');

  for (const phase of [
    { label: 'phase A', sessionId: sidA, expectedText: expectedA.text, reply: replyA },
    { label: 'phase B', sessionId: sidB, expectedText: expectedB.text, reply: replyB },
    { label: 'phase C', sessionId: sidC, expectedText: expectedC.text, reply: replyC },
  ]) {
    assert.ok(typeof phase.sessionId === 'string' && phase.sessionId.length > 0, phase.label + ': real session id must be captured');
    const snapshot = await waitForSession(
      ctx,
      phase.sessionId,
      (candidate) =>
        candidate.events.some((event) => event.type === 'user/message' && findEventMessage([event], phase.expectedText)) &&
        candidate.events.some((event) => event.type === 'assistant/message' && textOfContent((messageOfEvent(event) || {}).content).includes(phase.reply)),
      phase.label,
      assert,
    );
    assert.equal(snapshot.session.id, phase.sessionId, phase.label + ': readSession must return the same session');
    assert.ok(snapshot.events.length > 0, phase.label + ': persisted session log must not be empty');
    let previousSeq = -1;
    for (const event of snapshot.events) {
      assert.ok(Number.isInteger(event.seq) && event.seq > previousSeq, phase.label + ': persisted events must carry strictly increasing sequence numbers');
      assert.ok(typeof event.type === 'string' && event.type.length > 0, phase.label + ': persisted events must carry a legal event type');
      assert.ok(typeof event.time === 'number', phase.label + ': persisted events must carry a timestamp');
      previousSeq = event.seq;
    }
    const contextEvents = snapshot.events.filter((event) => event.type === 'user/message' && findEventMessage([event], phase.expectedText));
    assert.equal(contextEvents.length, 1, phase.label + ': the plugin context must be persisted exactly once per turn (dedupe)');
  }
}