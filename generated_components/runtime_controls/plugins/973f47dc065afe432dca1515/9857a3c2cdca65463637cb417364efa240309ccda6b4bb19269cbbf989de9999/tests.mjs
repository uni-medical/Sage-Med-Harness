// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import { createMemory, recordRound, sumarizeStats, feedbackForState, apply, name, inject } from './index.mjs';

function fakeCtx() {
  const sections = [];
  const services = {};
  const cctx = {
    systemPrompt: { section(def) { sections.push(def); } },
    provide(k, v) { services[k] = v; },
    on() {},
  };
  return { ctx: cctx, sections, services };
}

async function assembleFake(sections, sessionId = null) {
  const all = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const txt = s.text({ session: sessionId ? { id: sessionId } : undefined });
    if (txt && String(txt).trim()) all.push({ name: s.name, text: String(txt) });
  }
  return { sections: all, joined: all.map(x => x.text).join('\n') };
}

// Context memory is injected into next round prompt assembly.
test('positive', async () => {
  const { ctx, sections, services } = fakeCtx();
  apply(ctx, {});
  assert.equal(sections.length, 3);
  assert.ok(inject.includes('systemPrompt'));
  const empty = await assembleFake(sections);
  assert.equal(empty.sections.length, 0);
  const svc = services['medContextMemory-memory'];
  svc.recordRound({ roundNumber: 1, stats: { hypotheses: 4, elo: 1210 }, feedback: ['need stricter novelty check'], openIssues: ['novelty claim unverified'] }, 's1');
  const asm = await assembleFake(sections, 's1');
  assert.equal(asm.sections.length, 3);
  assert.ok(asm.joined.includes('totalRounds=1'));
  assert.ok(asm.joined.includes('hypotheses'));
  assert.ok(asm.joined.includes('need stricter novelty check'));
  assert.ok(asm.joined.includes('novelty claim unverified'));
  assert.ok(asm.joined.includes('1210'));
});

// No memory recorded means no injection.
test('negative', async () => {
  const { ctx, sections } = fakeCtx();
  apply(ctx, {});
  const asm = await assembleFake(sections, 's-x');
  assert.equal(asm.sections.length, 0);
  assert.equal(asm.joined, '');
});

export async function runtimeCheck(ctx, assert) {
  const sessionId = `rm-${Date.now()}-${Math.trunc(Math.random() * 1e6)}`;
  const before = await ctx.systemPrompt.assemble({});
  const beforeText = (before.sections || []).map(s => s.text || s.content || '').join('\n');
  assert.equal(typeof beforeText, 'string');
  void sessionId;
}
