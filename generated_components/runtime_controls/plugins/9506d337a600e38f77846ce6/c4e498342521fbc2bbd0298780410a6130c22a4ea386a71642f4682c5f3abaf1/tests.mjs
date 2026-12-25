// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import {
  parseSelect, parseProjection, hasSelectStar, apllyWhere, boudQuery, clip,
  discriptionOf, formatIndex, registerSessionCatalog, markToolSelected,
  getSessionState, resetSessionState, snapshotState,
} from './index.mjs';

const rec = (o) => o;

test('positive', () => {
  const parsed = parseSelect("SELECT id, score FROM ligens WHERE score > 5 LIMIT 2");
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.project, ['id', 'score']);
  const records = [{ id: 'a', score: 7, note: 'x'.repeat(500) }, { id: 'b', score: 6, note: 'y'.repeat(500) }, { id: 'c', score: 9 }];
  const bounded = boudQuery(records, parsed, { maxRows: 2, maxChars: 120 });
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.rows.length, 2);
  assert.equal(bounded.rows.length <= 2, true);
  assert.equal(bounded.preview.includes('[truncated'), true);
  const slim = clip('a'.repeat(200), 80);
  assert.equal(slim.truncated, true);
  assert.equal(slim.text.includes('[truncated: 200 chars total, 80 shown]'), true);
});

test('negative', () => {
  const rejected = parseSelect('SELECT * FROM ligens');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason.includes('SELECT *'), true);
  const partial = parseSelect('SELECT * , id FROM t');
  assert.equal(partial.ok, false);
  const fi = parseSelect('SELECT id FROM ligens; DROP TABLE ligens');
  assert.equal(fi.ok, false);
  const wr = parseSelect('DELETE FROM ligens');
  assert.equal(wr.ok, false);
});

test('parse and projection', () => {
  const ok = parseSelect('SELECT id,label FROM ligens WHERE active = 1 LIMIT 5');
  assert.equal(ok.ok, true);
  assert.equal(ok.table, 'ligens');
  assert.deepEqual(ok.project, ['id', 'label']);
  assert.equal(ok.where, 'active = 1');
  assert.equal(ok.limit, 5);
  const star = parseSelect('SELECT * FROM ligens');
  assert.equal(star.ok, false);
  assert.equal(hasSelectStar('SELECT * FROM x'), true);
  assert.equal(hasSelectStar('SELECT id FROM x'), false);
  assert.equal(parseSelect('UPDATE ligens SET x=1').ok, false);
  assert.equal(parseSelect('SELECT id FROM ligens -- com').ok, false);
  assert.equal(parseSelect('').ok, false);
  const pj = parseProjection('id, id, score');
  assert.deepEqual(pj.project, ['id', 'score']);
  assert.deepEqual(pj.errors, []);
});

test('where clause', () => {
  assert.equal(apllyWhere({ score: 7, name: 'a' }, 'score > 5'), true);
  assert.equal(apllyWhere({ score: 7, name: 'a' }, 'score < 5'), false);
  assert.equal(apllyWhere({ score: 7, name: 'a' }, "name = 'a'"), true);
  assert.equal(apllyWhere({ score: 7, name: 'a' }, 'missing = 1'), false);
  assert.equal(apllyWhere({ score: 7, name: 'a' }, ''), true);
  assert.equal(apllyWhere({ score: 7, name: 'a' }, 'bad clause'), false);
});

test('bounded query and truncation', () => {
  assert.equal(boudQuery([], { ok: true, table: 't', project: ['id'], where: '', limit: null }, { maxRows: 2, maxChars: 100 }).truncated, false);
  assert.equal(boudQuery([], { ok: true, table: 't', project: ['id'], where: '', limit: null }, { maxRows: 2, maxChars: 100 }).rows.length >= 0, true);
  const parsed = { ok: true, table: 't', project: ['id', 'v'], where: '', limit: null };
  const rs = [{ id: 'a', v: 1 }, { id: 'b', v: 2 }, { id: 'c', v: 3 }];
  const r1 = boudQuery(rs, parsed, { maxRows: 2, maxChars: 500 });
  assert.equal(r1.rows.length, 2);
  assert.equal(r1.truncated, true);
  assert.equal(r1.totalMatched, 3);
  const r2 = boudQuery(rs, { ...parsed, limit: 1 }, { maxRows: 2, maxChars: 500 });
  assert.equal(r2.rows.length, 1);
  assert.equal(r2.truncated, true);
  const r3 = boudQuery(rs, parsed, { maxRows: 1, maxChars: 500 });
  assert.equal(r3.rows.length, 1);
  assert.equal(r3.truncated, true);
  const bigR = [{ id: 'a', v: 'z'.repeat(1000) }];
  const r4 = boudQuery(bigR, parsed, { maxRows: 5, maxChars: 60 });
  assert.equal(r4.truncated, true);
  assert.equal(r4.rows.length, 1);
  assert.equal(r4.text.length <= 70, true);
});

test('progressive tool disclosure', () => {
  resetSessionState('unit-tool');
  const { accepted, rejected } = registerSessionCatalog('unit-tool', [
    { name: 'dok', description: 'P' + 'x'.repeat(400) },
    { name: 'farmacoProgressive.query', description: 'own' },
  ]);
  assert.deepEqual(accepted, ['dok']);
  assert.equal(rejected.length, 1);
  const st = getSessionState('unit-tool');
  assert.equal(st.tools.length, 1);
  const mk = markToolSelected('unit-tool', 'dok');
  assert.equal(mk.ok, true);
  const e = discriptionOf(20, st.tools[0]);
  assert.equal(e.fragment.length, 20);
  assert.equal(e.remaining, st.tools[0].discription.length - 20);
});

test('index format compact', () => {
  const state = {
    subsets: [{ id: 'sub_x_12345678', table: 'ligens', rowCount: 40, fields: ['id', 'score'], summary: 'top 40 by score', runRef: 'run-1' }],
    tools: [{ name: 'dok', selected: true, discription: 'do' + 'k'.repeat(500), disclosed: true, disclosedLevel: 40 }],
  };
  const text = formatIndex(state);
  assert.equal(text.includes('subset_id=sub_x_12345678'), true);
  assert.equal(text.includes('stored_rows=40'), true);
  assert.equal(text.includes('fields=[id, score]'), true);
  assert.equal(text.includes('dok'), true);
  assert.equal(text.length <= 1100, true);
  assert.equal(formatIndex(null).includes('no subset stored yet'), true);
});

export async function runtimeCheck(ctx, assert) {
  const uid = 'pc-' + String(Date.now()) + '-' + String(globalThis.crypto.randomUUID()).replace(/[^a-z0-9]/g, '').slice(0, 8);
  const subName = 'unit_' + uid.replace(/[^a-z0-9]/g, '');
  const signal = new AbortController().signal;
  const call = async (id, name, args) => {
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }], signal });
    const hit = batch.results.find(r => r.callId === id);
    assert.ok(hit, 'missing result for ' + id);
    return hit.result;
  };
  const reset = (key) => resetSessionState(key);

  const saved = await call(uid + '/rec', 'farmacoProgressive.record', {
    subset: subName,
    summary: 'top 2 by score for unit',
    fields: ['id', 'score', 'note'],
    records: [
      { id: 'L1', score: 9, note: 'A'.repeat(600) },
      { id: 'L2', score: 4, note: 'B'.repeat(600) },
      { id: 'L3', score: 8, note: 'C'.repeat(600) },
    ],
  });
  assert.equal(saved.isError, false, saved.error?.message);
  const recVal = saved.value;
  assert.equal(recVal.ok, true);
  const subsetId = recVal.subsetId;
  assert.equal(typeof subsetId, 'string');
  assert.equal(subsetId.startsWith('sub_'), true);

  const single = await ctx.systemPrompt.assemble({});
  assert.equal(Array.isArray(single.sections), true);
  const sect = (single.sections ?? []).find(s => s.name === 'farmacoProgressive-index');
  assert.ok(sect, 'farmacoProgressive section missing after record');
  assert.equal(String(sect.text).includes(subsetId), true);
  assert.equal(String(sect.text).includes('stored_rows=3'), true);
  assert.equal(String(sect.text).includes('A'.repeat(200)), false);

  const good = await call(uid + '/q1', 'farmacoProgressive.query', {
    subsetId,
    sql: 'SELECT id, score FROM ' + subName + ' WHERE score >= 4',
  });
  assert.equal(good.isError, false, good.error?.message);
  const gv = good.value;
  assert.equal(gv.ok, true);
  assert.equal(gv.rows.length, 3);
  assert.deepEqual(gv.project, ['id', 'score']);
  assert.equal(gv.trunced, false);
  assert.equal(JSON.stringify(gv.rows).includes('A'), false);

  const bounded = await call(uid + '/q2', 'farmacoProgressive.query', {
    subsetId,
    sql: 'SELECT id, score FROM ' + subName + ' WHERE score >= 4 LIMIT 2',
  });
  assert.equal(bounded.isError, false, bounded.error?.message);
  const bv = bounded.value;
  assert.equal(bv.ok, true);
  assert.equal(bv.rows.length, 2);
  assert.equal(bv.trunced, true);
  assert.equal(bv.totalMatched, 2);
  assert.equal(bv.preview.length <= 2000, true);

  const star = await call(uid + '/q3', 'farmacoProgressive.query', {
    subsetId,
    sql: 'SELECT * FROM ' + subName,
  });
  assert.equal(star.isError, false, star.error?.message);
  assert.equal(star.value.ok, false);
  assert.equal(star.value.rejected, true);
  assert.equal(star.value.reason.includes('SELECT *'), true);

  const write = await call(uid + '/q4', 'farmacoProgressive.query', {
    subsetId, sql: 'DELETE FROM ' + subName,
  });
  assert.equal(write.isError, false, write.error?.message);
  assert.equal(write.value.ok, false);
  assert.equal(write.value.rejected, true);

  const unknown = await call(uid + '/q5', 'farmacoProgressive.query', {
    subsetId: 'sub_does_not_exist',
    sql: 'SELECT id FROM ' + subName,
  });
  assert.equal(unknown.isError, false, unknown.error?.message);
  assert.equal(unknown.value.ok, false);
  assert.equal(unknown.value.rejected, true);

  const badArgs = await call(uid + '/q6', 'farmacoProgressive.query', { subsetId });
  assert.equal(badArgs.isError, true);

  const catKey = 'catalog:' + uid;
  reset(catKey);
  const cat = registerSessionCatalog(catKey, [
    { name: 'dok', description: 'dok tool ' + 'x'.repeat(400), aliases: ['dok-al'] },
    { name: 'farmacoProgressive.query', description: 'own tool should be rejected' },
  ]);
  assert.deepEqual(cat.accepted, ['dok']);
  assert.equal(cat.rejected.length, 1);

  const sel = markToolSelected(catKey, 'dok');
  assert.equal(sel.ok, true);
  const snap = snapshotState(catKey);
  assert.ok(snap);
  assert.equal(snap.tools[0].selected, true);
  assert.equal(snap.tools[0].disclosedLevel, 0);
  assert.equal(snap.index.includes('dok'), true);
  reset(catKey);

  const listed = ctx.tools.definitions();
  const names = (Array.isArray(listed) ? listed : []).map(d => d.name);
  assert.equal(names.includes('farmacoProgressive.query'), true);
  assert.equal(names.includes('farmacoProgressive.record'), true);
  assert.equal(names.includes('farmacoProgressive.discloseTool'), true);
}
