export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs));
    const def = defs.find(d => d && d.name === 'medGate.fetchContext');
    assert.ok(def, 'expected medGate.fetchContext tool to be registered');

    // 1) normal path: caller level resolves role 'clinician' to >= 3 in default tenant
    //    (policy 'default' -> clinician: 3); object a (minClearance 1) passes,
    //    object b (minClearance 3) passes, link a-b kept.
    const okId = 'mg-ok-' + globalThis.crypto.randomUUID();
    const okArgs = {
      role: 'clinician',
      tenant: 'hospitala',
      requiredLevel: 3,
      objects: [
        { id: 'a', minClearance: 1, statement: 'dialysis plan for patient' },
        { id: 'b', minClearance: 3, statement: 'restricted note' },
      ],
      links: [{ sourceId: 'a', targetId: 'b', relation: 'relevant' }],
    };
    // derive expected independently from target rules: at requiredLevel 3,
    // a(min 1) and b(min 3) both clear; one link survives.
    const okBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: okId,
        name: 'medGate.fetchContext',
        arguments: JSON.stringify(okArgs),
      }],
      signal: new AbortController().signal,
    });
    const okHit = okBatch.results.find(r => r.callId === okId);
    assert.ok(okHit);
    const okItem = okHit.result;
    assert.equal(okItem.isError, false, okItem.error?.message);
    assert.equal(okItem.value.deny, undefined);
    assert.notEqual(okItem.value.deny, true);
    // read-only arrays: copy before any ordering-sensitive comparison
    const okOutput = [...okItem.value.output].sort();
    assert.deepEqual(okOutput, ['a', 'b']);
    assert.equal(okItem.value.links.length, 1);
    assert.equal(okItem.value.links[0].sourceId, 'a');
    assert.equal(okItem.value.links[0].targetId, 'b');

    // 2) boundary path: role 'clinician' resolves to 3 under hospitala, but a
    //    requiredLevel of 4 makes every object (max minClearance 3) restricted;
    //    hidden object ids must not be surfaced and link removed whole.
    //    (role-level resolution: clinician=3 < requiredLevel 4 -> link endpoint check fails.)
    const denyId = 'mg-deny-' + globalThis.crypto.randomUUID();
    const denyArgs = {
      role: 'clinician',
      tenant: 'hospitala',
      requiredLevel: 4,
      objects: [
        { id: 'a', minClearance: 1, statement: 'dialysis plan for patient' },
        { id: 'b', minClearance: 3, statement: 'restricted note' },
      ],
      links: [{ sourceId: 'a', targetId: 'b', relation: 'relevant' }],
    };
    // independent derivation: requiredLevel 4 > callerLevel 3 -> all filtered
    const denyBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: denyId,
        name: 'medGate.fetchContext',
        arguments: JSON.stringify(denyArgs),
      }],
      signal: new AbortController().signal,
    });
    const denyHit = denyBatch.results.find(r => r.callId === denyId);
    assert.ok(denyHit);
    const denyItem = denyHit.result;
    assert.equal(denyItem.isError, false, denyItem.error?.message);
    const denyOutput = [...denyItem.value.output].sort();
    // requiredLevel 4 exceeds caller level 3: no object passes endpointAllowed
    assert.deepEqual(denyOutput, []);
    assert.equal(denyItem.value.links.length, 0);

    // 3) schema violation path: missing requiredLevel -> protocol error
    const badId = 'mg-bad-' + globalThis.crypto.randomUUID();
    const badBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: badId,
        name: 'medGate.fetchContext',
        arguments: JSON.stringify({ role: 'clinician', tenant: 'hospitala', objects: [] }),
      }],
      signal: new AbortController().signal,
    });
    const badHit = badBatch.results.find(r => r.callId === badId);
    assert.ok(badHit);
    assert.equal(badHit.result.isError, true);
    assert.ok(badHit.result.error);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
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

    const result = await runTask({
      prompt: 'Fetch the clinical context for role clinician in tenant hospitala at requiredLevel 3.',
      responses: [
        {
          tool: 'medGate.fetchContext',
          arguments: {
            role: 'clinician',
            tenant: 'hospitala',
            requiredLevel: 3,
            objects: [
              { id: 'a', minClearance: 1, statement: 'dialysis plan for patient' },
              { id: 'b', minClearance: 3, statement: 'restricted note' },
            ],
            links: [{ sourceId: 'a', targetId: 'b', relation: 'relevant' }],
          },
        },
        'Fetched context for clinician.',
      ],
    });
    assert.ok(Array.isArray(result.requests));
    assert.ok(result.requests.length >= 2);

    const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'medGate.fetchContext');
    assert.ok(call?.data?.callId);
    const message = result.events.find(
      e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message);
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object');
    const out = [...(payload.output || [])].sort();
    // requiredLevel 3 with clinician-level 3 (policy default clinician:3 -> level 3):
    // a(min 1) passes, b(min 3) passes, link a-b kept.
    assert.deepEqual(out, ['a', 'b']);
    assert.equal((payload.links || []).length, 1);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
