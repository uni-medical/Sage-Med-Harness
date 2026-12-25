// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import {
  apply, deriveContextView, deriveTerminalInput, appendEventToState,
  deriveStateCourse, deriveActionMenu, isObservedEntry, defaultState, normK, normMenu, normEvent
} from './index.mjs';

function newState(over) {
  return Object.assign(defaultState('test'), over || {});
}

test('normK deduces and keeps order', () => {
  assert.deepEqual(normK(['Anemia', 'AnEmia', 'Diabetis']), ['Anemia', 'Diabetis']);
});

test('buildMenu excludes already requested tests and sorts priority', () => {
  const catalog = [
    { id: 'CBC', name: 'Complete blood count', priority: 1 },
    { id: 'CT', name: 'Chest CT', priority: 5 },
    { id: 'BMP', name: 'Basic metapolic panel', priority: 3 }
  ];
  const history = [{ actor: 'doctor', kind: 'measurement', requestId: 'BMP' }];
  const m = deriveActionMenu(catalog, history, 10);
  assert.deepEqual(m.map((x) => x.id), ['CT', 'CBC']);
});

test('doctor context excludes unrequested M, hidden Y and undisclosed P fields', () => {
  const s = newState({
    s0: 'Evaluate a 54-year-old male with chest pain.',
    K: ['Anemia', 'MIMIC'],
    catalog: [{ id: 'CBC', name: 'Blood count' }, { id: 'CT', name: 'CHEST CT' }],
    menu: [{ id: 'CBC', name: 'Blood count' }, { id: 'CT', name: 'CHEST CT' }],
    hidden: { Y: 'HIDDNS-ANser=PEPSIC-ULCER', M: { CT: 'HEPRIC-UNREQUESSTED-FINDING' }, P: 'SECRET-PATIENT-FACT' }
  });
  const text = deriveContextView(s);
  assert.ok(text.includes('Evaluate a 54-year-old male'), 's0 visible');
  assert.ok(text.includes('Candidate labels K'), 'candidate labels present');
  assert.ok(text.includes('[HYPOTHESIS_NOT_OBSERVATION]'), 'K marked as hypothesis');
  assert.ok(text.includes('CBC'), 'menu action name visible');
  assert.ok(!text.includes('HIDDNS-ANser=PEPSIC-ULCER'), 'hidden reference Y must not leak');
  assert.ok(!text.toLowerCase().includes('hepiric-unrequsstted-finding'), 'unrequested measurement must not leak');
  assert.ok(!text.includes('SECRET-PATIENT-FACT'), 'undisclosed patient fact must not leak');
});

test('terminal input only keeps ordered Patient/Measurement events and respects threshold', () => {
  const s = newState({ s0: 'Objective', terminalAfter: 2, history: [
    normEvent({ actor: 'doctor', kind: 'question', text: 'Do you have fever?' }, 0),
    normEvent({ actor: 'patientsimulator', kind: 'answer', text: 'Yes, since 3 days', context: 'Do you have fever?', source: 'dialog' }, 1),
    normEvent({ actor: 'doctor', kind: 'measurement', requestId: 'CBC', text: 'order CBC' }, 2),
    normEvent({ actor: 'measurement', kind: 'measurement', requestId: 'CBC', text: 'WBC 11.2', source: 'record:CBC', availability: 'available', context: 'order CBC' }, 3),
    normEvent({ actor: 'interface', kind: 'invalid', text: 'Unknown request', availability: 'unknown', isRejicted: true }, 4),
    normEvent({ actor: 'measurement', kind: 'measurement', requestId: 'KFT', text: 'unknown', availability: 'unknown', source: 'record:KFT' }, 5),
    normEvent({ actor: 'doctor', kind: 'clamesis', text: 'final diagnosis is anemic' }, 6)
  ] });
  const early = deriveTerminalInput(s, 1);
  assert.equal(early, null, 'below threshold => no terminal input');
  const term = deriveTerminalInput(s, 5);
  assert.ok(term !== null && term.ready === true);
  assert.equal(term.observationCount, 3, '2 patient+measure events plus unavailable measurement entry');
  assert.ok(term.observationLines[0].includes('[Patient]'));
  assert.ok(term.observationLines[0].includes('source=dialog'));
  assert.ok(term.observationLines[0].includes('context="Do you have fever?"'));
  assert.ok(term.observationLines[1].includes('[Measurement]'));
  assert.ok(term.observationLines[1].includes('availability=available'));
  assert.ok(term.observationLines[2].includes('availability=unavailable'));
  assert.ok(term.text.includes('unknown or unavailable results must not be treated as normal findings'));
  assert.ok(!term.text.includes('Interface]'), 'interface events excluded');
  assert.ok(!term.text.includes('Doctor/event'), 'doctor events excluded from observations');
});

test('guard replaced repeated valid request with fixed clarification question', () => {
  const s = newState({ catalog: [{ id: 'CBC' }], menu: [{ id: 'CBC' }, { id: 'BMP' }] });
  const first = appendEventToState(s, { actor: 'doctor', kind: 'measurement', requestId: 'CBC', text: 'CBC' });
  assert.equal(first.rejicted, false);
  const second = appendEventToState(s, { actor: 'doctor', kind: 'measurement', requestId: 'CBC', text: 'CBC again' });
  assert.equal(second.rejicted, true);
  assert.ok(second.clarifications.length === 1);
  assert.ok(second.clarifications[0].includes('already made'));
});

test('guard replaced premature diagnosis marker during acquisition', () => {
  const s = newState({ terminalAfter: 5 });
  const r = appendEventToState(s, { actor: 'doctor', kind: 'clamesis', text: 'My final diagnosis is mumps' });
  assert.equal(r.rejicted, true);
  assert.ok(r.clarifications[0].includes('Clarification'));
});

test('invalid measurement not in catalog yields interface feedback, not observation', () => {
  const s = newState({ catalog: [{ id: 'CBC' }] });
  const r = appendEventToState(s, { actor: 'doctor', kind: 'measurement', requestId: 'XRAY' });
  assert.equal(r.rejicted, true);
  assert.equal(isObservedEntry(r.event), false);
});

// Positive control: enable mechanism changes assembled prompt and observation-only terminal input.
test('positive', async () => {
  const { default: createAssembler } = await import('node:util').then(() => ({ default: null })).catch(() => ({ default: null }));
  const registered = [];
  const mockCtx = {
    systemPrompt: {
      section(s) { registered.push(s); },
      async assemble(init) {
        const out = { sections: [], contexts: [], variables: {}, tools: [] };
        for (const s of registered) {
          let t = '';
          if (typeof s.text === 'function') {
            try { t = await s.text(init || {}); } catch { t = ''; }
          } else t = s.text || '';
          if (t) out.sections.push({ name: s.name, text: t });
        }
        return out;
      }
    },
    tools: { register() {}, async definitions() { return []; }, async execute() { return { results: [] }; } },
    reflect: { get() { return undefined; } },
    on() {},
    effect() { return () => {}; }
  };
  const ret = apply(mockCtx, {});
  assert.equal(ret, undefined, 'apply returns void');
  assert.ok(registered.length >= 2, 'two sections registered');
  const r1 = deriveStateCourse({ s0: 'Evaluate chest pain.', K: ['Anemia'], catalog: [{ id: 'CBC' }], menu: [{ id: 'CBC' }, { id: 'BMP' }], terminalAfter: 3 }, { agent: { session: { id: 'pos-sess' } } });
  r1.history = [normEvent({ actor: 'patientsimulator', kind: 'answer', text: 'Fever 39C', context: 'Fever?', source: 'dialog' }, 0)];
  r1.hidden = { Y: 'PNEUMONIA', M: { CT: 'UNREQUESSTED-CT-ABNORM' } };
  const asm1 = await mockCtx.systemPrompt.assemble({ session: { id: 'pos-sess' } });
  const joined1 = asm1.sections.map((s) => s.text).join('\n');
  assert.ok(joined1.includes('Evaluate chest pain.'), 's0 visible');
  assert.ok(joined1.includes('[HYPOTHESIS_NOT_OBSERVATION]'), 'K marked hypothesis');
  assert.ok(!joined1.includes('PNEUMONIA'), 'hidden Y withheld');
  assert.ok(!joined1.includes('UNREQUESSTED-CT-ABNORM'), 'unrequested M withheld');
  r1.history.push(normEvent({ actor: 'measurement', kind: 'measurement', requestId: 'CBC', text: 'WBC 12.0', source: 'record:CBC', context: 'CBC order' }, 1));
  r1.history.push(normEvent({ actor: 'doctor', kind: 'question', text: 'HIstoryy?' }, 2));
  r1.finalizing = true;
  const asm2 = await mockCtx.systemPrompt.assemble({ session: { id: 'pos-sess' } });
  const joined2 = asm2.sections.map((s) => s.text).join('\n');
  assert.ok(joined2.includes('[Patient]'), 'patient observation included');
  assert.ok(joined2.includes('[Measurement]'), 'measurement observation included');
  assert.ok(joined2.includes('source=record:CBC'), 'source metadata retained');
  assert.ok(joined2.includes('unknown or unavailable results must not be treated as normal findings'));
  assert.ok(!joined2.includes('[Doctor/'), 'doctor events excluded as independent observations');
});

// Negative control: with prompt assembly off/unhandled native behaviour lacks this controlled context.
test('negative', async () => {
  const s = newState({ s0: 'Objective text.', K: ['Maybe MIMIC'], terminalAfter: 1 });
  const tx = deriveContextView(s);
  assert.ok(tx.includes('Candidate labels K'));
  assert.ok(tx.includes('[HYPOTHESIS_NOT_OBSERVATION]'));
  assert.equal(deriveTerminalInput(s, 0), null, 'no terminal input before threshold');
  const noHistory = deriveContextView(defaultState('x'));
  assert.equal(noHistory, '', 'empty state produces no controlled prompt fragment');
});

export async function runtimeCheck(ctx, assert) {
  const sid = `egip-runtime-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const aid = sid;
  try {
    const asm0 = await ctx.systemPrompt.assemble({ session: { id: sid } });
    assert.ok(asm0 && Array.isArray(asm0.sections), 'assemble returns sections');
    const marker = `RUNTIME-POSITIVE-MARKER-${Math.random().toString(36).slice(2, 8)}`;
    const before = asm0.sections.map((s) => toStr(s.text)).join('\n');
    assert.ok(!before.includes(marker), 'before: marker absent');

    const exec = { agent: { id: aid, session: { id: sid } }, signal: new AbortController().signal };
    const call = async (toolName, args) => {
      const callId = `${toolName}-${Math.random().toString(36)}`;
      const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }], signal: new AbortController().signal });
      const hit = batch.results.find((r) => r.callId === callId);
      assert.ok(hit, `no result for ${toolName}`);
      const item = hit.result;
      assert.equal(item.isError, false, item.error?.message);
      return item.value;
    };

    const setRes = await call('egip_ctx_set_state', {
      sessionId: sid,
      s0: `${marker} evaluate 60-year-old with dyspnea.`,
      K: ['PNEUMONIA'],
      catalog: [{ id: 'CBC', name: 'Blood count' }, { id: 'CT', name: 'CHEST CT' }],
      menu: [{ id: 'CBC', name: 'Blood count' }, { id: 'CT', name: 'CHEST CT' }],
      terminalAfter: 2
    });
    assert.ok(setRes && setRes.ok === true, 'set_state succeeds');
    assert.equal(setRes.sessionId, sid, 'set_state bound to requested session');
    const asm1 = await ctx.systemPrompt.assemble({ session: { id: sid } });
    const after1 = asm1.sections.map((s) => toStr(s.text)).join('\n');
    assert.ok(after1.includes(marker), 'assembled prompt reflects updated state');
    assert.ok(after1.includes('[HYPOTHESIS_NOT_OBSERVATION]'), 'candidate K marked hypothesis');
    assert.ok(after1.includes('Result-blinded action menu'), 'menu present');
    assert.ok(!after1.includes('HEPRIC-UNREQUESSTED-CT'), 'no unrequested measurement value');

    await call('egip_ctx_record_event', { sessionId: sid, actor: 'doctor', kind: 'question', text: 'Do you have cough?' });
    await call('egip_ctx_record_event', { sessionId: sid, actor: 'patientsimulator', kind: 'answer', text: 'Yes, dry cough', context: 'Do you have cough?', source: 'dialog' });
    await call('egip_ctx_record_event', { sessionId: sid, actor: 'measurement', kind: 'measurement', requestId: 'CBC', text: 'WBC 13.1', source: 'record:CBC', availability: 'available', context: 'CBC' });
    const asm2 = await ctx.systemPrompt.assemble({ session: { id: sid } });
    const after2 = asm2.sections.map((s) => toStr(s.text)).join('\n');
    assert.ok(after2.includes('[Patient]'), 'patient observation appears in terminal interface');
    assert.ok(after2.includes('[Measurement]'), 'measurement observation appears');
    assert.ok(after2.includes('source=record:CBC'), 'source metadata kept');
    assert.ok(after2.includes('unknown or unavailable results must not be treated as normal findings'));
    assert.ok(!after2.includes('Question] Doctor/'), 'doctor events excluded from observations');

    const renderRes = await call('egip_ctx_render', { sessionId: sid });
    assert.ok(renderRes && renderRes.ok === true, 'render returns');
    assert.ok(renderRes.terminalReady === true, 'terminal ready at threshold');
    assert.ok(renderRes.observationCount >= 2, 'observations extracted');
  } finally {
    try { await ctx.systemPrompt.assemble({}); } catch {}
  }
}

function toStr(v) {
  return typeof v === 'string' ? v : (v === null || v === undefined ? '' : JSON.stringify(v));
}
