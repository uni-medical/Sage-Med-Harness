// LOCKED: false
/**
 * Independent host-behavior acceptance for the contextMemory Entry.
 *
 * Mechanism under test (declared, paper-aligned subset):
 *  - deterministic prefixed memory service: archive validated procedures
 *    (name/params/code/tags/successRate), recall by token overlap + tag match;
 *  - instrument resource status table (available/busy/offline + lease holder);
 *  - temporary literature snippets;
 *  - all three injected into the REAL prompt assembly through
 *    ctx.systemPrompt.section/context and refreshed on every assemble.
 *
 * The check talks only to services/materialized in the current real DSH
 * profile. It does not import old source files or enumerate the inventory,
 * so a repaired version with a new Entry/version id is still exercised.
 */

const SERVICE = 'autodnaTaskMemory';

const PROC_ID = 'review-probe-proc-1';
const PROC_NAME = 'review probe enzymatic synthesis profile';
const PROC_CODE = 'def run(): return "extension-deblock-wash"';
const PROC_TAG = 'review-synthesis-tag';
const RES_ID = 'review-heater';
const HOLDER = 'review-polyA-lease';
const LIT_TEXT = 'Review literature: B&W buffer improves wash efficiency for enzymatic synthesis.';
const LIT_SOURCE = 'review-literature-source';

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function messageText(message) {
  return message && typeof message === 'object' ? contentText(message.content) : '';
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map(messageText).join('\n');
}

function allMessages(requests) {
  const out = [];
  for (const request of requests) {
    if (!request || !Array.isArray(request.messages)) continue;
    for (const message of request.messages) out.push(message);
  }
  return out;
}

function runtimeContextMessages(requests) {
  return allMessages(requests).filter(
    (message) => message && message.source && message.source.kind === 'runtime-context',
  );
}

function commonPrefix(values) {
  if (!Array.isArray(values) || values.length === 0) return '';
  let prefix = String(values[0]);
  for (const value of values.slice(1)) {
    const text = String(value);
    let i = 0;
    while (i < prefix.length && i < text.length && prefix[i] === text[i]) i += 1;
    prefix = prefix.slice(0, i);
    if (prefix.length === 0) break;
  }
  return prefix;
}

function assertThrowsTypeError(assert, fn, label) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof TypeError, `${label} must reject with TypeError`);
}

function findService(ctx) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  return ctx.reflect.get(SERVICE);
}

function assertMemoryService(assert, memory, where) {
  assert.ok(memory, `${where}: the real profile must expose the ${SERVICE} service`);
  for (const method of [
    'archiveProcedure',
    'listProcedures',
    'getProcedure',
    'retrieve',
    'setResource',
    'releaseResource',
    'listResources',
    'availableResources',
    'addLiterature',
    'listLiterature',
    'clearLiterature',
  ]) {
    assert.equal(typeof memory[method], 'function', `${where}: ${SERVICE}.${method} must be a function`);
  }
}

/** Runtime phase: real service state changes must change real prompt assembly. */
export async function runtimeCheck(ctx, assert, info = {}) {
  const { entryId, role } = info;
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real host ctx');
  assert.ok(
    ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'runtimeCheck requires the real async systemPrompt.assemble',
  );

  const memory = findService(ctx);
  assertMemoryService(assert, memory, 'runtimeCheck');

  // A fresh profile must not contain seeded fixture state.
  assert.equal(memory.listProcedures().length, 0, 'fresh profile must start with no archived procedures');
  assert.equal(memory.listResources().length, 0, 'fresh profile must start with no instrument resources');
  assert.equal(memory.listLiterature().length, 0, 'fresh profile must start with no literature snippets');

  const before = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(before.sections), 'assemble().sections must be an array');
  assert.ok(Array.isArray(before.contexts), 'assemble().contexts must be an array');
  const beforeText = [...before.sections, ...before.contexts].map((s) => s.text).join('\n');
  assert.ok(!beforeText.includes(PROC_NAME), 'probe procedure must not pre-exist in the assembled prompt');

  // Mutate the real memory service, then re-assemble: the injection is dynamic.
  const archived = memory.archiveProcedure({
    id: PROC_ID,
    name: PROC_NAME,
    params: { coCl2: 1.2, tween20: true },
    code: PROC_CODE,
    tags: [PROC_TAG],
    successRate: 0.98,
  });
  assert.equal(archived.id, PROC_ID, 'archiveProcedure must keep the caller-supplied deterministic id');
  assert.equal(archived.params.coCl2, 1.2);

  const resource = memory.setResource(RES_ID, { status: 'busy', holder: HOLDER });
  assert.equal(resource.resourceId, RES_ID);
  assert.equal(resource.status, 'busy');
  assert.equal(resource.holder, HOLDER);

  const literature = memory.addLiterature({ text: LIT_TEXT, source: LIT_SOURCE });
  assert.ok(literature && typeof literature.id === 'string' && literature.id.length > 0, 'literature needs an id');
  assert.equal(literature.text, LIT_TEXT);

  const after = await ctx.systemPrompt.assemble({});
  const sectionText = after.sections.map((s) => s.text).join('\n');
  const contextText = after.contexts.map((c) => c.text).join('\n');
  assert.notEqual(
    beforeText,
    `${sectionText}\n${contextText}`,
    'every assemble must refresh from current memory state instead of caching the first result',
  );

  const probeSection = after.sections.find(
    (entry) => typeof entry.text === 'string' && entry.text.includes(PROC_NAME),
  );
  assert.ok(probeSection, 'archived procedure must be injected into an assembled prompt section');
  for (const expected of [PROC_ID, 'coCl2=1.2', 'tween20=true', '0.980', PROC_TAG]) {
    assert.ok(probeSection.text.includes(expected), `knowledge section must expose ${expected}`);
  }

  const resourceContribution = after.contexts.find(
    (entry) => typeof entry.text === 'string' && entry.text.includes(RES_ID),
  );
  assert.ok(resourceContribution, 'instrument resource status must be injected as a prompt context');
  assert.ok(resourceContribution.text.includes('busy'), 'busy resource status must be rendered');
  assert.ok(resourceContribution.text.includes(HOLDER), 'resource lease holder must be rendered');

  const literatureContribution = after.contexts.find(
    (entry) => typeof entry.text === 'string' && entry.text.includes(LIT_TEXT),
  );
  assert.ok(literatureContribution, 'literature snippet must be injected as a prompt context');
  assert.ok(literatureContribution.text.includes(LIT_SOURCE), 'literature source must be rendered');

  // Contributions must be uniquely prefixed and non-colliding.
  const contributionNames = [probeSection.name, resourceContribution.name, literatureContribution.name];
  assert.equal(new Set(contributionNames).size, 3, 'the three contributions need distinct names');
  const prefix = commonPrefix(contributionNames);
  assert.ok(prefix.length >= 1, 'the three contributions must share a non-empty unique prefix');

  // Deterministic recall: same query -> same order/scores; token overlap ranks first.
  memory.archiveProcedure({
    id: 'review-probe-proc-2',
    name: 'rpa nucleic acid test',
    params: { interval: 5 },
    tags: ['diagnostics'],
    successRate: 0.9,
  });
  const query = { text: 'enzymatic dna synthesis tween-20', tags: [PROC_TAG] };
  const hitsA = memory.retrieve(query, { limit: 3 });
  const hitsB = memory.retrieve(query, { limit: 3 });
  assert.deepEqual(
    hitsA.map((hit) => [hit.id, hit.score]),
    hitsB.map((hit) => [hit.id, hit.score]),
    'retrieve must be deterministic for identical state and query',
  );
  assert.equal(hitsA[0].id, PROC_ID, 'the token/tag overlapping procedure must rank first');
  assert.ok(hitsA[0].score > hitsA[1].score, 'overlap score must separate the archive candidates');
  assert.ok(hitsA[0].score > 0 && hitsA[0].score <= 1, 'similarity score must be bounded in (0,1]');
  assert.equal(hitsA[0].params.coCl2, 1.2, 'recalled hit must carry reusable params');
  assert.equal(hitsA[0].code, PROC_CODE, 'recalled hit must carry reusable code');
  assert.equal(memory.retrieve(query, { limit: 1 }).length, 1, 'retrieve limit must cap the result count');
  assert.equal(
    memory.retrieve({ text: 'zebrafish genome assembly' }, { minScore: 0.5 }).length,
    0,
    'minScore must filter unrelated archives',
  );

  // Tag match must change the ordering, independent of the exact weighted formula.
  memory.archiveProcedure({ id: 'review-probe-proc-3', name: 'shared token set alpha', tags: ['probe-tag'] });
  memory.archiveProcedure({ id: 'review-probe-proc-4', name: 'shared token set alpha', tags: ['other-tag'] });
  const tagged = memory.retrieve({ text: 'shared token set alpha', tags: ['probe-tag'] }, { limit: 2 });
  assert.equal(tagged.length, 2, 'two archives with the same name tokens must both be recalled');
  assert.equal(tagged[0].id, 'review-probe-proc-3', 'matching tag must outrank a non-matching tag');
  assert.ok(tagged[0].score > tagged[1].score, 'tag hit must increase the deterministic score');

  // Boundaries: malformed state must be rejected, not silently stored.
  assertThrowsTypeError(assert, () => memory.archiveProcedure(null), 'archiveProcedure(null)');
  assertThrowsTypeError(assert, () => memory.archiveProcedure({ name: '' }), 'archiveProcedure(empty name)');
  assertThrowsTypeError(assert, () => memory.archiveProcedure({ name: 'x', params: [] }), 'archiveProcedure(array params)');
  assertThrowsTypeError(assert, () => memory.archiveProcedure({ name: 'x', successRate: 2 }), 'archiveProcedure(successRate=2)');
  assertThrowsTypeError(assert, () => memory.archiveProcedure({ name: 'x', tags: [1] }), 'archiveProcedure(non-string tag)');
  assertThrowsTypeError(assert, () => memory.retrieve(null), 'retrieve(null)');
  assertThrowsTypeError(assert, () => memory.retrieve({ text: '' }), 'retrieve(empty text)');
  assertThrowsTypeError(assert, () => memory.setResource('', { status: 'available' }), 'setResource(empty id)');
  assertThrowsTypeError(assert, () => memory.setResource('x', { status: 'weird' }), 'setResource(invalid status)');

  // Resource lifecycle is reflected by the next real assembly.
  assert.equal(
    memory.availableResources().some((r) => r.resourceId === RES_ID),
    false,
    'a busy leased resource must not be listed as available',
  );
  const released = memory.releaseResource(RES_ID);
  assert.ok(released && released.status === 'available', 'releaseResource must return the released record');
  assert.equal(released.holder, null, 'releaseResource must clear the lease holder');
  assert.ok(
    memory.availableResources().some((r) => r.resourceId === RES_ID),
    'released resource must be listed as available',
  );
  assert.equal(memory.releaseResource('review-missing-resource'), null, 'releasing an unknown resource must be a no-op');

  const afterRelease = await ctx.systemPrompt.assemble({});
  const releaseContext = afterRelease.contexts.find(
    (entry) => typeof entry.text === 'string' && entry.text.includes(RES_ID),
  );
  assert.ok(releaseContext, 'resource contribution must remain registered after release');
  assert.ok(releaseContext.text.includes('available'), 'released status must appear in the refreshed prompt');
  assert.ok(!releaseContext.text.includes(HOLDER), 'released resource must not retain stale lease text');

  // Temporary literature must actually disappear after clear.
  assert.equal(memory.clearLiterature(), 1, 'clearLiterature must report the number removed');
  const afterClear = await ctx.systemPrompt.assemble({});
  const clearedText = afterClear.contexts.map((c) => c.text).join('\n');
  assert.ok(!clearedText.includes(LIT_TEXT), 'cleared literature must disappear from the next assembly');
  assert.ok(!clearedText.includes(LIT_SOURCE), 'cleared literature source must disappear too');
  assert.ok(
    afterClear.sections.some((s) => typeof s.text === 'string' && s.text.includes(PROC_NAME)),
    'archived procedure knowledge must survive resource/literature refresh',
  );

  return { entryId: entryId ?? null, role: role ?? 'contextMemory', ok: true };
}

/** Integration phase: real deterministic Agent turns must receive the injected context. */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'integrationCheck must run in the contextMemory role');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask harness');

  const memory = findService(ctx);
  assertMemoryService(assert, memory, 'integrationCheck');

  const INTEG_PROC_ID = 'review-integration-proc-1';
  const INTEG_PROC_NAME = 'review integration rpa isothermal procedure';
  const INTEG_HOLDER = 'review-cleanup-lease';
  const INTEG_LIT = 'Review literature note: B&W buffer is the preferred wash buffer after extension.';
  const INTEG_SOURCE = 'review-integration-literature';

  let phase = 0;
  let serviceCalls = 0;

  function serviceFor(agent, where) {
    let service;
    if (agent && agent.ctx && agent.ctx.reflect && typeof agent.ctx.reflect.get === 'function') {
      service = agent.ctx.reflect.get(SERVICE);
    }
    if (!service) service = findService(ctx);
    assert.ok(service, `${where}: the real agent context must expose the ${SERVICE} service`);
    serviceCalls += 1;
    return service;
  }

  function runtimeSnapshot(requests, where) {
    const runtimeMessages = runtimeContextMessages(requests);
    assert.ok(
      runtimeMessages.length >= 1,
      `${where}: the host must materialize the contribution as a source.kind=runtime-context user message`,
    );
    const snapshot = runtimeMessages[runtimeMessages.length - 1];
    assert.equal(snapshot.source.form, 'snapshot', `${where}: runtime context must be a snapshot`);
    assert.ok(
      Array.isArray(snapshot.source.sections) && snapshot.source.sections.length >= 1,
      `${where}: snapshot must name the contributing sections`,
    );
    return snapshot;
  }

  function assistantTexts(events) {
    return events
      .filter((event) => event && event.type === 'assistant/message')
      .map((event) => contentText(event.data && event.data.message && event.data.message.content));
  }

  await runTask({
    prompt: '请结合当前仪器占用状态与已归档的 RPA 流程，说明下一步如何安排等温孵育。',
    responses: ['加热器当前被占用，我会改用可用的热循环仪执行等温孵育，并直接复用已归档的 RPA 流程。'],
    before(agent) {
      const service = serviceFor(agent, 'before#1');
      service.archiveProcedure({
        id: INTEG_PROC_ID,
        name: INTEG_PROC_NAME,
        params: { temperature: 39, interval: 5 },
        tags: ['rpa', 'isothermal'],
        successRate: 0.93,
      });
      service.setResource(RES_ID, { status: 'busy', holder: INTEG_HOLDER });
      service.addLiterature({ text: INTEG_LIT, source: INTEG_SOURCE });
      phase = 1;
      assert.equal(service.listProcedures().length, 1, 'before#1 must archive exactly the review procedure');
      assert.equal(service.listLiterature().length, 1, 'before#1 must add exactly the review literature');
    },
    after(agent, result) {
      const { requests, events } = result;
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the real turn must issue a model request');
      const snapshot = runtimeSnapshot(requests, 'turn#1');
      const snapshotText = snapshot.source.sections.map((section) => section.text).join('\n');
      const messageTextValue = messageText(snapshot);

      assert.ok(
        messageTextValue.includes(INTEG_PROC_NAME),
        'turn#1: archived procedure knowledge must be visible in the runtime context message',
      );
      assert.ok(
        messageTextValue.includes(INTEG_HOLDER),
        'turn#1: busy resource lease must be visible in the runtime context message',
      );
      assert.ok(
        messageTextValue.includes(INTEG_LIT),
        'turn#1: literature snippet must be visible in the runtime context message',
      );
      assert.ok(snapshotText.includes(INTEG_HOLDER), 'turn#1: snapshot sections must carry the lease fact');
      assert.ok(snapshotText.includes(INTEG_LIT), 'turn#1: snapshot sections must carry the literature fact');
      assert.ok(
        requestText(requests[0]).includes(INTEG_PROC_NAME),
        'turn#1: the knowledge prompt section must reach the real model request',
      );

      const replies = assistantTexts(events);
      assert.ok(
        replies.some((text) => text.includes('热循环仪')),
        'turn#1: the real turn must persist the deterministic assistant reply',
      );
      const userTexts = events
        .filter(
          (event) =>
            event &&
            event.type === 'user/message' &&
            !(event.data && event.data.source && event.data.source.kind === 'runtime-context'),
        )
        .map((event) => contentText(event.data && event.data.content));
      assert.ok(
        userTexts.some((text) => text.includes('等温孵育')),
        'turn#1: the real user prompt must be persisted as a surface message',
      );
    },
  });
  assert.equal(phase, 1, 'the first real turn must complete');

  await runTask({
    prompt: '加热器状态已更新，请重新检查资源并从知识库复用流程。',
    responses: ['加热器现已可用，我将释放租约后的加热器用于等温孵育，流程仍取自已归档条目。'],
    before(agent) {
      const service = serviceFor(agent, 'before#2');
      const released = service.releaseResource(RES_ID);
      assert.ok(released && released.status === 'available', 'before#2 must release the real resource lease');
      assert.equal(service.clearLiterature(), 1, 'before#2 must clear the real temporary literature');
      assert.ok(
        service.availableResources().some((entry) => entry.resourceId === RES_ID),
        'before#2 must observe the resource as available',
      );
      phase = 2;
    },
    after(agent, result) {
      const { requests, events } = result;
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the second real turn must issue a model request');
      const snapshot = runtimeSnapshot(requests, 'turn#2');
      const snapshotText = snapshot.source.sections.map((section) => section.text).join('\n');
      const messageTextValue = messageText(snapshot);

      assert.ok(messageTextValue.includes(RES_ID), 'turn#2: refreshed resource context must still be injected');
      assert.ok(messageTextValue.includes('available'), 'turn#2: refreshed resource status must be visible');
      assert.ok(
        !messageTextValue.includes(INTEG_HOLDER),
        'turn#2: released lease must disappear from the refreshed model context',
      );
      assert.ok(
        !snapshotText.includes(INTEG_LIT),
        'turn#2: cleared literature must disappear from the refreshed model context',
      );
      assert.ok(
        requestText(requests[0]).includes(INTEG_PROC_NAME),
        'turn#2: archived procedure knowledge must remain available across turns',
      );

      const replies = assistantTexts(events);
      assert.ok(
        replies.some((text) => text.includes('现已可用')),
        'turn#2: the second real turn must persist its deterministic assistant reply',
      );
    },
  });
  assert.equal(phase, 2, 'the second real turn must complete');
  assert.ok(serviceCalls >= 2, 'both real turns must call the real memory service');

  return { entryId: entryId ?? null, role, ok: true, turns: 2 };
}