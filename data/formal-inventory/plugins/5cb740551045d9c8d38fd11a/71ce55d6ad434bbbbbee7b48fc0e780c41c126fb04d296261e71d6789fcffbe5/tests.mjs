// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  buildCaseAnchor,
  appendObservation,
  renderObservationDigest,
} from './index.mjs';

const SERVICE = 'ctxmemory-case-anchor';
const ANCHOR = `${SERVICE}:case-anchor`;
const OBSERVATION = `${SERVICE}:tool-observations`;

function contextText(assembled, contextName) {
  const entry = (assembled.contexts ?? []).find((candidate) => candidate && candidate.name === contextName);
  return entry && typeof entry.text === 'string' ? entry.text : undefined;
}

test('exports plugin identity and injection list', () => {
  assert.equal(name, 'ctxmemory-case-anchor');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('buildCaseAnchor renders only supplied fields', () => {
  const out = buildCaseAnchor({
    chiefComplaint: 'abdominal pain',
    historySummary: 'two days of epigastric pain',
    preAdmissionMedications: ['metformin 500 mg'],
  });
  assert.match(out.text, /Chief complaint: abdominal pain/);
  assert.match(out.text, /History summary: two days of epigastric pain/);
  assert.match(out.text, /Pre-admission medications: metformin 500 mg/);
  assert.deepEqual(out.omitted, []);
});

test('buildCaseAnchor omits missing fields without inventing content', () => {
  const out = buildCaseAnchor({ chiefComplaint: 'cough' });
  assert.match(out.text, /Chief complaint: cough/);
  assert.doesNotMatch(out.text, /History summary:/);
  assert.doesNotMatch(out.text, /Pre-admission medications:/);
  assert.deepEqual(out.omitted, ['historySummary', 'preAdmissionMedications']);
});

test('buildCaseAnchor handles empty and non-object input', () => {
  for (const input of [null, undefined, 42, 'text', {}]) {
    const out = buildCaseAnchor(input);
    assert.equal(typeof out.text, 'string');
    assert.ok(out.text.length > 0);
    assert.match(out.text, /No case fields were supplied/);
  }
});

test('buildCaseAnchor ungrounded mode drops case fields', () => {
  const out = buildCaseAnchor(
    { chiefComplaint: 'abdominal pain', historySummary: 'secret history' },
    { ungrounded: true },
  );
  assert.doesNotMatch(out.text, /abdominal pain/);
  assert.doesNotMatch(out.text, /secret history/);
  assert.match(out.text, /No case material is anchored/);
});

test('buildCaseAnchor lean mode records omitted planning component', () => {
  const out = buildCaseAnchor({ chiefComplaint: 'fever' }, { budgetMode: 'lean' });
  assert.ok(out.omitted.includes('explicitPlanningInstruction'));
  assert.match(out.text, /plan implicitly/);
});

test('appendObservation keeps order and trims by count', () => {
  let buffer = [];
  for (let i = 0; i < 5; i += 1) {
    const result = appendObservation(buffer, `obs-${i}`, { maxObservations: 3 });
    buffer = result.entries;
  }
  assert.deepEqual(buffer, ['obs-2', 'obs-3', 'obs-4']);
});

test('appendObservation reports dropped count', () => {
  const first = appendObservation([], 'a', { maxObservations: 2 });
  const second = appendObservation(first.entries, 'b', { maxObservations: 2 });
  const third = appendObservation(second.entries, 'c', { maxObservations: 2 });
  assert.equal(third.dropped, 1);
  assert.deepEqual(third.entries, ['b', 'c']);
});

test('appendObservation trims by character budget', () => {
  const result = appendObservation(['aaaa', 'bbbb', 'cccc'], 'dddd', {
    maxObservations: 10,
    maxObservationChars: 9,
  });
  assert.deepEqual(result.entries, ['cccc', 'dddd']);
  assert.equal(result.dropped, 2);
});

test('appendObservation rejects blank and non-string input', () => {
  for (const bad of ['', '   ', null, undefined, 7, {}]) {
    const result = appendObservation(['keep'], bad);
    assert.equal(result.rejected, true);
    assert.deepEqual(result.entries, ['keep']);
  }
});

test('appendObservation does not mutate the input buffer', () => {
  const original = ['x'];
  appendObservation(original, 'y');
  assert.deepEqual(original, ['x']);
});

test('renderObservationDigest reports empty state', () => {
  assert.match(renderObservationDigest([]), /No tool observations/);
});

test('renderObservationDigest numbers entries and reports trimming', () => {
  const text = renderObservationDigest(['WBC 12.5', 'CT: appendicitis'], 2);
  assert.match(text, /2 retained, 2 older observation\(s\) trimmed/);
  assert.match(text, /1\. WBC 12\.5/);
  assert.match(text, /2\. CT: appendicitis/);
});

/** 只在 node:test 里使用的宿主形状桩：注册表 + 真实签名的 assemble/reflect.get。 */
function makeFakeCtx() {
  const contexts = [];
  const provided = new Map();
  return {
    contexts,
    provided,
    systemPrompt: {
      context(entry) {
        contexts.push(entry);
      },
      async assemble() {
        const resolved = contexts
          .slice()
          .sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
          .map((entry) => ({
            name: entry.name,
            order: entry.order,
            text: typeof entry.text === 'function' ? entry.text({}) : entry.text,
          }));
        return { sections: [], contexts: resolved, variables: {}, tools: [] };
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
    reflect: {
      get(key) {
        return provided.get(key);
      },
    },
  };
}

test('apply registers prefixed contexts and a service', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, { caseInfo: { chiefComplaint: 'abdominal pain' } });
  assert.equal(ctx.contexts.length, 2);
  for (const entry of ctx.contexts) {
    assert.ok(entry.name.startsWith('ctxmemory-case-anchor:'));
  }
  assert.ok(ctx.provided.has('ctxmemory-case-anchor'));

  const assembled = await ctx.systemPrompt.assemble({});
  assert.deepEqual(assembled.contexts.map((entry) => entry.name), [ANCHOR, OBSERVATION]);
  for (const entry of assembled.contexts) {
    assert.equal(typeof entry.text, 'string');
  }
  assert.match(contextText(assembled, ANCHOR), /abdominal pain/);
});

test('apply service updates are visible in the next assemble', async () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  const before = await ctx.systemPrompt.assemble({});
  assert.match(contextText(before, OBSERVATION), /No tool observations/);

  service.recordObservation('Blood test: WBC 12.5 K/uL');
  const after = await ctx.systemPrompt.assemble({});
  assert.match(contextText(after, OBSERVATION), /WBC 12\.5/);
  assert.notEqual(contextText(before, OBSERVATION), contextText(after, OBSERVATION));
});

test('apply service rejects blank observations', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  const result = service.recordObservation('   ');
  assert.equal(result.accepted, false);
  assert.equal(result.count, 0);
  assert.deepEqual(service.getObservations(), { entries: [], dropped: 0 });
});

test('apply honours configured case fields and the count budget', async () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {
    caseInfo: {
      chiefComplaint: 'right lower quadrant pain',
      historySummary: 'migrating pain over 12 hours',
      preAdmissionMedications: ['ondansetron 4 mg'],
    },
    maxObservations: 2,
  });

  const anchor = contextText(await ctx.systemPrompt.assemble({}), ANCHOR);
  assert.match(anchor, /Chief complaint: right lower quadrant pain/);
  assert.match(anchor, /History summary: migrating pain over 12 hours/);
  assert.match(anchor, /Pre-admission medications: ondansetron 4 mg/);

  service.recordObservation('Radiology report: hyperemic distended appendix');
  service.recordObservation('Blood test: WBC 12.5 K/uL');
  service.recordObservation('Urine test: leukocytes unavailable');
  const state = service.getObservations();
  assert.deepEqual(state.entries, ['Blood test: WBC 12.5 K/uL', 'Urine test: leukocytes unavailable']);
  assert.equal(state.dropped, 1);

  const digest = contextText(await ctx.systemPrompt.assemble({}), OBSERVATION);
  assert.match(digest, /2 retained, 1 older observation\(s\) trimmed/);
  assert.ok(!digest.includes('hyperemic distended appendix'));
});

test('apply lean and ungrounded modes are exposed through the service', async () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {
    budgetMode: 'lean',
    ungrounded: true,
    caseInfo: { chiefComplaint: 'abdominal pain' },
  });

  assert.equal(service.getBudgetMode(), 'lean');
  assert.equal(service.isUngrounded(), true);
  const state = service.getCaseAnchor();
  assert.ok(state.omitted.includes('explicitPlanningInstruction'));
  assert.match(state.text, /No case material is anchored/);
  assert.ok(!state.text.includes('abdominal pain'));

  const assembled = await ctx.systemPrompt.assemble({});
  assert.equal(contextText(assembled, ANCHOR), state.text);
});

/**
 * 真实 Profile 自检：插件已由 cordis.patch.yml 挂载，这里只读取已挂载的服务与真实装配结果，
 * 不再调用 apply()（重复注册同名上下文会被宿主拒绝）。
 */
export async function runtimeCheck(ctx, assert, helpers = {}) {
  assert.ok(
    ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'host must expose systemPrompt.assemble',
  );
  assert.ok(
    ctx.reflect && typeof ctx.reflect.get === 'function',
    'host must expose ctx.reflect.get for the mounted service lookup',
  );

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `mounted plugin must publish its state service under "${SERVICE}"`);
  for (const method of ['getCaseAnchor', 'getObservations', 'recordObservation', 'getBudgetMode', 'isUngrounded']) {
    assert.equal(typeof service[method], 'function', `state service must expose ${method}()`);
  }

  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(
    Array.isArray(assembled.contexts) && assembled.contexts.length > 0,
    'host assembly must resolve the registered prompt contexts',
  );
  const anchor = contextText(assembled, ANCHOR);
  const digest = contextText(assembled, OBSERVATION);
  assert.equal(typeof anchor, 'string', 'case anchor context must be registered under the plugin prefix');
  assert.equal(typeof digest, 'string', 'observation digest context must be registered under the plugin prefix');
  assert.match(anchor, /do not introduce symptoms, findings, diagnoses or treatments/i);
  assert.match(digest, /No tool observations/i);

  const names = assembled.contexts.map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, 'registered context names must stay unique');
  assert.equal(names.filter((entryName) => entryName === ANCHOR).length, 1);

  const anchorState = service.getCaseAnchor();
  assert.equal(anchorState.text, anchor, 'service view must equal the assembled anchor text');
  assert.equal(
    contextText(await ctx.systemPrompt.assemble({}), ANCHOR),
    anchor,
    'anchor assembly must be deterministic across assemblies',
  );

  const initial = service.getObservations();
  assert.deepEqual(initial, { entries: [], dropped: 0 }, 'observation state must start empty');
  assert.equal(service.recordObservation('   ').accepted, false, 'blank observations must be rejected');
  assert.deepEqual(service.getObservations(), { entries: [], dropped: 0 });

  const first = service.recordObservation('Radiology report (CT, abdomen): hyperemic distended appendix');
  assert.equal(first.accepted, true);
  assert.equal(first.count, 1);
  const oneDigest = contextText(await ctx.systemPrompt.assemble({}), OBSERVATION);
  assert.ok(oneDigest.includes('hyperemic distended appendix'), 'recorded observation must reach the next assembly');
  assert.notEqual(oneDigest, digest, 'observation state changes must change the assembled context');

  for (let index = 0; index < 500; index += 1) service.recordObservation(`observation-${index}`);
  const appended = 501;
  const bounded = service.getObservations();
  assert.ok(bounded.entries.length >= 1 && bounded.entries.length < appended, 'observation buffer must be count-bounded');
  assert.equal(bounded.dropped, appended - bounded.entries.length, 'reported trim count must equal removed observations');
  assert.ok(bounded.entries[bounded.entries.length - 1].includes('observation-499'), 'newest observation must be retained');
  assert.ok(!bounded.entries.some((entry) => entry.includes('hyperemic distended appendix')), 'oldest observation must be trimmed first');

  const trimmedDigest = contextText(await ctx.systemPrompt.assemble({}), OBSERVATION);
  const header = /(\d+) retained, (\d+) older observation\(s\) trimmed/.exec(trimmedDigest);
  assert.ok(header, 'digest must report retained and trimmed counts after trimming');
  assert.equal(Number(header[1]), bounded.entries.length, 'digest retained count must match plugin state');
  assert.equal(Number(header[2]), bounded.dropped, 'digest trimmed count must match plugin state');

  for (let index = 0; index < 40; index += 1) service.recordObservation(`char-${index}:${'c'.repeat(3000)}`);
  const charState = service.getObservations();
  const retainedChars = charState.entries.reduce((sum, entry) => sum + entry.length, 0);
  assert.ok(retainedChars < 40 * 3000, 'observation buffer must bound retained characters');
  assert.ok(charState.dropped >= bounded.dropped, 'trim count must not decrease');
  assert.ok(charState.entries[charState.entries.length - 1].startsWith('char-39:'), 'newest long observation must be retained');
  assert.ok(contextText(await ctx.systemPrompt.assemble({}), OBSERVATION).includes('char-39:'));

  const snapshot = service.getObservations();
  snapshot.entries.push('tampered-value');
  assert.equal(service.getObservations().entries.length, charState.entries.length, 'state query must return a defensive copy');

  assert.equal(service.getBudgetMode(), 'full', 'default budget mode must be the full prompt');
  assert.equal(service.isUngrounded(), false, 'default case anchoring must stay grounded');
}

test('runtimeCheck verifies the mounted plugin through the host surface only', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, {});
  const registered = ctx.contexts.length;
  await runtimeCheck(ctx, assert, {});
  assert.equal(ctx.contexts.length, registered, 'runtimeCheck must not register its own contexts');
});