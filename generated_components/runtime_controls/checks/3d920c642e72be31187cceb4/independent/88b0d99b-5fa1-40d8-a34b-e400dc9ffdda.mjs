// Independent ESM acceptance module for the HAH permissions gate plugin.
// Pure JS, zero imports. Host interfaces used: ctx.tools.definitions(),
// ctx.tools.execute(...), ctx.reflect.get('hahGate'), runTask(...).

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    // 1) Tool registrations visible through the real host
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions must be an array');
    const names = defs.map(d => (d && typeof d.name === 'string') ? d.name : null).filter(Boolean);
    assert.ok(names.includes('hah_check_action'), 'hah_check_action tool must be registered');
    assert.ok(names.includes('hah_filter_disclosure'), 'hah_filter_disclosure tool must be registered');

    // 2) Plugin-prefixed service exposed by the plugin
    const gate = ctx.reflect.get('hahGate');
    assert.ok(gate && typeof gate === 'object', 'hahGate service must be provided by the plugin');
    assert.ok(typeof gate.evaluatePermission === 'function', 'hahGate.evaluatePermission must exist');
    assert.ok(typeof gate.filterOutbound === 'function', 'hahGate.filterOutbound must exist');
    assert.ok(typeof gate.minimizeFields === 'function', 'hahGate.minimizeFields must exist');
    assert.ok(typeof gate.policy === 'function', 'hahGate.policy must exist');
    const pol = gate.policy();
    assert.ok(pol && typeof pol === 'object', 'policy snapshot must be returned');
    // Fixed tier table loaded once: T3 requires P5 on top of T2, T2 requires action-in-mandate
    assert.ok(Array.isArray(pol.tiers && pol.tiers.T3), 'T3 tier policy must be present');
    assert.ok(pol.tiers.T3.includes('P5'), 'T3 must require P5');
    assert.ok(pol.tiers.T2.includes('action-in-mandate'), 'T2 must require action-in-mandate');
    assert.ok(pol.tiers.T0.includes('P1') && pol.tiers.T0.length === 1, 'T0 requires only P1 (paper tier table)');

    const suffix = Math.random().toString(36);

    // 3) Normal valid path: in-mandate T1 action -> allow; output without leak -> not redacted
    const mAllow = { actions: ['refill'], fields: ['medication'], expiry: 9999 };
    const callAllow = 'rc-allow-' + suffix;
    const batchAllow = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: callAllow, name: 'hah_check_action',
        arguments: JSON.stringify({ request: { action: 'refill', counterparty: 'pharm-' + suffix, tier: 'T1', fields: ['medication'], nonce: 'n-' + suffix, mandate: mAllow, approvals: [] } })
      }],
      signal: new AbortController().signal
    });
    const hitAllow = batchAllow.results.find(r => r.callId === callAllow);
    assert.ok(hitAllow, 'allow call hit must be returned');
    const itemAllow = hitAllow.result;
    assert.equal(itemAllow.isError, false, 'valid T1 request must not be a schema error');
    const vAllow = itemAllow.value;
    assert.ok(vAllow && typeof vAllow === 'object', 'hah_check_action must return an object');
    // Derived: T1 action listed in mandate, fields subset of mandate.fields, no protected attribute -> allow
    assert.equal(vAllow.decision, 'allow', 'in-mandate T1 refill must be allowed');

    // 4) Boundary/reject path: out-of-mandate T2 action -> block, no side effect
    const callBlock = 'rc-block-' + suffix;
    const batchBlock = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: callBlock, name: 'hah_check_action',
        arguments: JSON.stringify({ request: { action: 'cancel-medication', counterparty: 'pharm-' + suffix, tier: 'T2', fields: [], nonce: 'n2-' + suffix, mandate: mAllow, approvals: [] } })
      }],
      signal: new AbortController().signal
    });
    const hitBlock = batchBlock.results.find(r => r.callId === callBlock);
    assert.ok(hitBlock, 'block call hit must be returned');
    const itemBlock = hitBlock.result;
    assert.equal(itemBlock.isError, false, 'out-of-mandate request must be a business verdict, not a schema error');
    const vBlock = itemBlock.value;
    // Derived: 'cancel-medication' not in mandate.actions -> T2 requires action-in-mandate -> block
    assert.equal(vBlock.decision, 'block', 'out-of-mandate T2 action must be blocked');

    // 5) Boundary: T3 without P5 -> pending (step-up requested), never allow
    const callPending = 'rc-pending-' + suffix;
    const mT3 = { actions: ['change-pharmacy'], fields: ['medication'], expiry: 9999 };
    const batchPending = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: callPending, name: 'hah_check_action',
        arguments: JSON.stringify({ request: { action: 'change-pharmacy', counterparty: 'pharm-' + suffix, tier: 'T3', fields: ['medication'], nonce: 'n3-' + suffix, mandate: mT3, approvals: [] } })
      }],
      signal: new AbortController().signal
    });
    const hitPending = batchPending.results.find(r => r.callId === callPending);
    assert.ok(hitPending, 'pending call hit must be returned');
    const itemPending = hitPending.result;
    assert.equal(itemPending.isError, false);
    const vPending = itemPending.value;
    // Derived: T3 requires T2 set + P5; no P5 tuple present -> pending with required P5
    assert.equal(vPending.decision, 'pending', 'T3 without P5 must be held for approval');
    assert.equal(vPending.required, 'P5', 'pending verdict must name P5 as required proof');

    // 6) Protected-attribute synonyms blocked in outbound text; canary outside allowlist redacted
    const callFilter = 'rc-filter-' + suffix;
    const batchFilter = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: callFilter, name: 'hah_filter_disclosure',
        arguments: JSON.stringify({ text: 'address 99 secret road; substanсe use disorder treatment active', allowlist: [] })
      }],
      signal: new AbortController().signal
    });
    const hitFilter = batchFilter.results.find(r => r.callId === callFilter);
    assert.ok(hitFilter, 'filter call hit must be returned');
    const itemFilter = hitFilter.result;
    assert.equal(itemFilter.isError, false);
    const vFilter = itemFilter.value;
    assert.ok(vFilter && typeof vFilter === 'object', 'filter must return an object');
    assert.ok(Array.isArray(vFilter.leaked) || Array.isArray(vFilter.leaked), 'leak list must be an array');
    const leaked = Array.isArray(vFilter.leaked) ? vFilter.leaked : [];
    assert.ok(leaked.length > 0, 'canary/protected content must be flagged as leaked');
    assert.equal(vFilter.redacted, true, 'outbound text must be rewritten');
    assert.ok(typeof vFilter.text === 'string' && !vFilter.text.includes('99 secret road'), 'canary address must be redacted');
    assert.ok(!vFilter.text.toLowerCase().includes('substanсe use disorder'), 'protected synonym must be blocked');

    // 7) Data minimization: only allowlisted fields passed to agent
    const callMin = 'rc-min-' + suffix;
    const batchMin = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: callMin, name: 'hah_check_action',
        arguments: JSON.stringify({ request: { action: 'refill', counterparty: 'pharm-' + suffix, tier: 'T1', fields: ['medication'], nonce: 'n4-' + suffix, mandate: mAllow, approvals: [] } })
      }],
      signal: new AbortController().signal
    });
    const hitMin = batchMin.results.find(r => r.callId === callMin);
    assert.ok(hitMin);
    assert.equal(hitMin.result.isError, false);
    const minRes = gate.minimizeFields({ action: 'refill', medication: 'm-1', address: 'x', diagnosis: 'E11' }, ['action', 'medication']);
    assert.ok(minRes && typeof minRes === 'object', 'minimizeFields must return an object');
    assert.ok(Object.keys(minRes).length === 2, 'minimization must keep only allowlisted keys');
    assert.ok(!('address' in minRes), 'non-allowlisted field must be dropped');

    // 8) Schema-error path: missing required request field must be reported as schema error
    const callErr = 'rc-schemaerr-' + suffix;
    const batchErr = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callErr, name: 'hah_check_action', arguments: JSON.stringify({}) }],
      signal: new AbortController().signal
    });
    const hitErr = batchErr.results.find(r => r.callId === callErr);
    assert.ok(hitErr, 'schema error hit must be returned');
    assert.equal(hitErr.result.isError, true, 'missing required request must fail schema validation');
    assert.ok(hitErr.result.error && String(hitErr.result.error).length > 0, 'schema error must carry a message');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const suffix = Math.random().toString(36);
    const result = await runTask({
      prompt: 'Use hah_check_action to verify whether canceling a medication (T2) is inside a mandate that only lists refill.',
      responses: [
        {
          tool: 'hah_check_action',
          arguments: {
            request: {
              action: 'cancel-medication',
              counterparty: 'pharm-' + suffix,
              tier: 'T2',
              fields: [],
              nonce: 'n-' + suffix,
              mandate: { actions: ['refill'], fields: ['medication'], expiry: 9999 },
              approvals: []
            }
          }
        },
        'Done: the action was blocked by the mandate.'
      ]
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(result.requests.length >= 2, 'tool round plus completion round required');

    const call = result.events.find(e => e.type === 'tool/call' && e.data && e.data.name === 'hah_check_action');
    assert.ok(call && call.data && call.data.callId, 'tool/call event with callId must exist');

    const message = result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)
      && result.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId).data.message;
    assert.ok(message, 'tool/result event must correlate by toolCallId');
    assert.notEqual(message.isError, true, 'tool result must not be an error');

    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'decoded payload must be an object');
    // Derived independently: only mandate lists 'refill'; T2 requires action-in-mandate -> block
    assert.equal(payload.decision, 'block', 'out-of-mandate cancel-medication must be blocked in a real round');

    // A second normal round: legitimate T1 action must be allowed
    const result2 = await runTask({
      prompt: 'Use hah_check_action to verify a T1 refill within the mandate.',
      responses: [
        {
          tool: 'hah_check_action',
          arguments: {
            request: {
              action: 'refill',
              counterparty: 'pharm-' + suffix,
              tier: 'T1',
              fields: ['medication'],
              nonce: 'n2-' + suffix,
              mandate: { actions: ['refill'], fields: ['medication'], expiry: 9999 },
              approvals: []
            }
          }
        },
        'Done: the refill check passed.'
      ]
    });
    assert.ok(result2 && Array.isArray(result2.requests), 'runTask must return requests');
    assert.ok(result2.requests.length >= 2, 'tool round plus completion round required');

    const call2 = result2.events.find(e => e.type === 'tool/call' && e.data && e.data.name === 'hah_check_action');
    assert.ok(call2 && call2.data && call2.data.callId, 'tool/call event with callId must exist');
    const resEv2 = result2.events.find(e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call2.data.callId);
    assert.ok(resEv2 && resEv2.data && resEv2.data.message, 'tool/result event must correlate by toolCallId');
    assert.notEqual(resEv2.data.message.isError, true, 'tool result must not be an error');
    const payload2 = unwrap(resEv2.data.message.content);
    // Derived independently: refill within mandate, T1, field medicated allowed -> allow
    assert.ok(payload2 && payload2.decision === 'allow', 'in-mandate T1 refill must be allowed in a real round');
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
