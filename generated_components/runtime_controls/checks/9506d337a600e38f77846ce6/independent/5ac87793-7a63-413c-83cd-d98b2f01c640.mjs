export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const uid = 'cm-' + String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8);
    const sub = 'unit_' + uid.replace(/[^a-z0-9]/g, '');
    const signal = new AbortController().signal;

    const created = await ctx.agents.create({ sessionId: 'csess-' + uid });
    const agent = created.agent;

    const call = async (id, name, args) => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
        signal,
        agent,
      });
      const hit = batch.results.find(r => r.callId === id);
      assert.ok(hit, 'missing result for ' + id);
      return hit.result;
    };

    try {
      const defs = ctx.tools.definitions();
      const names = (Array.isFunction(defs) ? defs() : defs).map(d => d.name);
      assert.equal(names.includes('farmacoProgressive.record'), true);
      assert.equal(names.includes('farmacoProgressive.query'), true);
      assert.equal(names.includes('farmacoProgressive.discloseTool'), true);

      // positive: persist detailed records, only index/summary enters systemPrompt
      const saved = await call(uid + '/rec', 'farmacoProgressive.record', {
        subset: sub,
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
      assert.equal(recVal.storedRows, 3);
      assert.deepEqual([...recVal.fields].sort(), ['id', 'note', 'score']);

      const assembled = await ctx.systemPrompt.assemble({});
      assert.equal(Array.isArray(assembled.sections), true);
      const sect = (assembled.sections ?? []).find(s => s.name === 'farmacoProgressive-index');
      assert.ok(sect, 'farmacoProgressive index section missing');
      assert.equal(String(sect.text).includes(subsetId), true);
      assert.equal(String(sect.text).includes('stored_rows=3'), true);
      assert.equal(String(sect.text).includes('A'.repeat(200)), false);

      // positive query: bounded, projected
      const good = await call(uid + '/q1', 'farmacoProgressive.query', {
        subsetId,
        sql: 'SELECT id, score FROM ' + sub + ' WHERE score >= 4',
      });
      assert.equal(good.isError, false, good.error?.message);
      const gv = good.value;
      assert.equal(gv.ok, true);
      assert.deepEqual([...gv.project].sort(), ['id', 'score']);
      assert.equal(gv.rows.length, 3);
      assert.equal(gv.trunced, false);
      assert.equal(JSON.stringify(gv.rows).includes('A'), false);

      // boundary: truncation and LIMIT cap
      const lim = await call(uid + '/q2', 'farmacoProgressive.query', {
        subsetId,
        sql: 'SELECT id, score FROM ' + sub + ' WHERE score >= 4 LIMIT 2',
      });
      assert.equal(lim.isError, false, lim.error?.message);
      const lv = lim.value;
      assert.equal(lv.ok, true);
      assert.ok(lv.rows.length >= 1 && lv.rows.length <= 2);
      assert.equal(lv.trunced, true);

      const small = await call(uid + '/q2b', 'farmacoProgressive.query', {
        subsetId,
        sql: 'SELECT id, score FROM ' + sub + ' WHERE score >= 4 LIMIT 2',
        maxRows: 1,
      });
      assert.equal(small.isError, false, small.error?.message);
      assert.equal(small.value.ok, true);
      assert.equal(small.value.rows.length, 1);
      assert.equal(small.value.trunced, true);

      // invalid: SELECT * rejected
      const star = await call(uid + '/q3', 'farmacoProgressive.query', {
        subsetId,
        sql: 'SELECT * FROM ' + sub,
      });
      assert.equal(star.isError, false, star.error?.message);
      assert.equal(star.value.ok, false);
      assert.equal(star.value.rejected, true);
      assert.equal(star.value.reason.includes('SELECT *'), true);

      // invalid: write SQL rejected
      const wr = await call(uid + '/q4', 'farmacoProgressive.query', {
        subsetId, sql: 'DELETE FROM ' + sub,
      });
      assert.equal(wr.isError, false, wr.error?.message);
      assert.equal(wr.value.ok, false);
      assert.equal(wr.value.rejected, true);

      // invalid: unknown subset
      const unk = await call(uid + '/q5', 'farmacoProgressive.query', {
        subsetId: 'sub_does_not_exist',
        sql: 'SELECT id FROM ' + sub,
      });
      assert.equal(unk.isError, false, unk.error?.message);
      assert.equal(unk.value.ok, false);
      assert.equal(unk.value.rejected, true);

      // schema violation: missing required sql
      const bad = await call(uid + '/q6', 'farmacoProgressive.query', { subsetId });
      assert.equal(bad.isError, true);

      // tool disclosure: unselected / unknown tool rejected
      const unsel = await call(uid + '/d0', 'farmacoProgressive.discloseTool', { toolName: 'not_in_catalog' });
      assert.equal(unsel.isError, false, unsel.error?.message);
      assert.equal(unsel.value.ok, false);
      assert.equal(unsel.value.rejected, true);

      // plugin service available
      const svc = await ctx.reflect.get('farmacoProgressive.catalog');
      assert.ok(svc);
    } finally {
      try { await ctx.agents.dispose?.(agent); } catch {}
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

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
  if (role === 'contextMemory') {
    const uid = 'cic-' + String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8);
    const sub = 'it_' + uid.replace(/[^a-z0-9]/g, '');
    const expectedTool = 'farmacoProgressive.record';

    const result = await runTask({
      prompt: 'Persist a small ligand subset and summarize it.',
      responses: [
        {
          tool: expectedTool,
          arguments: {
            subset: sub,
            summary: 'it subset',
            fields: ['id', 'score'],
            records: [
              { id: 'I1', score: 7 },
              { id: 'I2', score: 3 },
            ],
          },
        },
        'Done.',
      ],
    });
    assert.ok(result.requests.length >= 2, 'expected at least 2 model requests');

    const call = result.events.find(e => e.type === 'tool/call' && e.data.name === expectedTool);
    assert.ok(call?.data?.callId, 'missing tool/call event');
    const message = result.events.find(
      e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
    )?.data?.message;
    assert.ok(message, 'missing tool/result message');
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    assert.equal(payload.ok, true);
    assert.equal(typeof payload.subsetId, 'string');
    assert.equal(payload.subsetId.startsWith('sub_'), true);
    assert.equal(payload.storedRows, 2);

    // index section reflects persisted subset without dumping record details
    const assembled = await ctx.systemPrompt.assemble({});
    const sect = (assembled.sections ?? []).find(s => s.name === 'farmacoProgressive-index');
    assert.ok(sect, 'index section missing after integration turn');
    assert.equal(String(sect.text).includes(payload.subsetId), true);
    assert.equal(String(sect.text).includes('stored_rows=2'), true);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
