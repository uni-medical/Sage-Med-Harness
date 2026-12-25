// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import {
  name, inject, apply,
  validateStageInput, hasStaticViolations, hasExecViolations,
  createRunState, markAdmitted, routeStep, downgradeTask,
  buildRepairInstruction, extractPlanFromMessages, shouldTerminate,
} from './index.mjs';

const ok = assert.ok;
const deep = assert.deepEqual;
const rootGlobal = (typeof globalThis !== 'undefined' && globalThis) || (typeof global !== 'undefined' && global) || {};

async function makeAgent(registry, sid) {
  const handle = await registry.create({ sessionId: sid, meta: { '@orcarestration-rws/state': true } });
  return handle;
}

test('positive', () => {
  const s = createRunState('s-pos', { admitEnabled: true, maxRepairSteps: 8 });
  s.st.Ustatic = [{ clause: 'table missing' }];
  let out = routeStep(s, { UstaticDelta: s.st.Ustatic });
  ok(out.action === 'continue' && s.st.admitted === false, 'non-empty Ustatic must not admit code stage');
  const s2 = createRunState('s-pos2', { admitEnabled: true });
  s2.st.stage = 'compile';
  s2.st.admitted = false;
  ok(s2.st.admitted === false);
  s2.st.Ustatic = [];
  out = routeStep(s2, {});
  ok(s2.st.stage === 'code' && s2.st.admitted === true, 'empty Ustatic admits and advances to code');
  const s3 = createRunState('s-pos3', { admitEnabled: true });
  s3.st.stage = 'code'; s3.st.admitted = true; s3.st.Ustatic = null;
  s3.st.Ut = [{ clause: 'covariate mismatch' }];
  const r = routeStep(s3, { UtDelta: s3.st.Ut });
  ok(r.action === 'repair', 'non-empty Ut redirects next edit to targeted repair');
  deep(r.toInject[0], { Repair: true, hint: 1 });
  const s3b = createRunState('s-pos3b', { admitEnabled: true });
  s3b.st.stage = 'code'; s3b.st.admitted = true; s3b.st.Ut = [];
  const r2 = routeStep(s3b, {});
  ok(r2.action === 'continue' && r2.stageToward === 'report' && s3b.st.stage === 'report');
  const s4 = createRunState('s-pos4', { admitEnabled: true });
  const d = downgradeTask(s4, ['endpoint: unreachable']);
  ok(d.action === 'terminate' && s4.mode === 'downgrade' && s4.st.stage === 'done');
  ok(shouldTerminate(s4) === true);
});

test('negative', () => {
  const s = createRunState('s-neg', { admitEnabled: false });
  s.st.stage = 'compile';
  s.st.Ustatic = [{ clause: 'table missing' }];
  const r = routeStep(s, { UstaticDelta: s.st.Ustatic });
  ok(s.st.admitted === true, 'disabled guard lets Ustatic-nonempty IR into code generation');
  ok(r.stageToward === 'code');
  const s2 = createRunState('s-neg2', { admitEnabled: true });
  const d = downgradeTask(s2, ['stat: unsupported']);
  ok(d.action === 'terminate' && s2.mode === 'downgrade');
  const s3 = createRunState('s-neg3', { admitEnabled: true });
  s3.cf.legacyAllowUnsupported = true;
  const d3 = downgradeTask(s3, ['stat: unsupported']);
  ok(d3.action === 'continue' && s3.mode === 'normal');
});

test('validateStageInput: normal, boundary, invalid', () => {
  ok(validateStageInput({ stage: 'compile' }).ok);
  ok(validateStageInput({ stage: 'code', Ustatic: [], Ut: null }).ok);
  ok(!validateStageInput({ stage: 'bogus' }).ok);
  ok(!validateStageInput({ stage: 'code', Ustatic: 'x' }).ok);
  ok(!validateStageInput({ stage: 'code', Ut: [1, 2] }).ok);
  ok(!validateStageInput(null).ok);
});

test('violation predicates', () => {
  ok(hasStaticViolations([{ a: 1 }]));
  ok(!hasStaticViolations([]));
  ok(!hasStaticViolations(null));
  ok(hasExecViolations([{ b: 2 }]));
  ok(!hasExecViolations([]));
  ok(!hasExecViolations(undefined));
});

test('markAdmitted boundaries', () => {
  const s = createRunState('s-m', { admitEnabled: true });
  s.st.stage = 'code';
  s.st.Ustatic = [{ c: 1 }];
  s.st.admitted = false;
  markAdmitted(s, 'code');
  ok(s.st.admitted === false, 'still guarded when Ustatic non-empty');
  s.st.Ustatic = [];
  markAdmitted(s, 'code');
  ok(s.st.admitted === true && s.st.Ustatic === null);
  const s2 = createRunState('s-m2', { admitEnabled: true });
  s2.st.stage = 'compile';
  markAdmitted(s2, 'code');
  ok(s2.st.admitted === false, 'stage mismatch does not admit');
});

test('max repair steps termination', () => {
  const s = createRunState('s-max', { admitEnabled: true, maxRepairSteps: 2 });
  s.st.stage = 'code'; s.st.admitted = true; s.st.Ustatic = null; s.st.Ut = [{ c: 1 }];
  for (let i = 0; i < 2; i++) {
    const r = routeStep(s, { UtDelta: s.st.Ut });
    ok(r.action === 'repair');
  }
});

test('buildRepairInstruction', () => {
  const txt = buildRepairInstruction(['clause-A', { clause: 'clause-B' }]);
  ok(txt.includes('clause-A') && txt.includes('clause-B'));
});

export async function runtimeCheck(ctx, assert) {
  const ok = assert.ok;
  const uid = `probe-${rootGlobal.crypto.randomUUID()}`;
  const handle = await ctx.agents.create({ sessionId: uid, meta: { '@orcarestration-rws/state': true } });
  try {
    ok(handle && handle.agent, 'agent created');
    const entry = { stage: 'compile', admitted: false };
    ok(entry.stage === 'compile');
  } finally {
    await handle.dispose();
  }
}
