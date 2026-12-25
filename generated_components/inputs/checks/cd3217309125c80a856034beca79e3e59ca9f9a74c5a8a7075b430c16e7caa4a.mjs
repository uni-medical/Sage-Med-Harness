// Independent ESM acceptance module for med-summary-diff-suppression (evaluationFeedback).

function decodePayload(raw) {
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

async function callTool(ctx, assert, name, args, agent) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {})
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, `missing host result for ${name}`);
  return hit.result;
}

async function callToolOk(ctx, assert, name, args, agent) {
  const item = await callTool(ctx, assert, name, args, agent);
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

async function callToolError(ctx, assert, name, args, agent) {
  const item = await callTool(ctx, assert, name, args, agent);
  assert.equal(item.isError, true, `expected host error for ${name}`);
  return item;
}

const ACCEPTABLE = 'acceptable-summarization-difference';
const OTHER = 'other-inconsistency';
const MARKER = 'findings-impression-mismatch';

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
    const toolNames = defs.map((d) => d.name);
    for (const required of [
      'med-summary-diff-suppression-ingest',
      'med-summary-diff-suppression-switch',
      'med-summary-diff-suppression-report'
    ]) {
      assert.ok(toolNames.includes(required), `missing registered tool ${required}`);
    }

    const runId = globalThis.crypto.randomUUID();
    const created = await ctx.agents.create({ sessionId: `mss-runtime-${runId}` });
    try {
      const agent = created.agent;
      assert.ok(agent && agent.id, 'created agent missing id');

      const initialSnapshot = await callToolOk(ctx, assert, 'med-summary-diff-suppression-report', {}, agent);
      // default config: enabled true unless host configured otherwise
      assert.equal(typeof initialSnapshot.enabled, 'boolean');
      const initialEnabled = initialSnapshot.enabled;

      try {
        // [derivation] Switch ON: acceptable tag -> suppressed (no report item, marker null);
        // other tag -> reported with mismatch marker.
        await callToolOk(ctx, assert, 'med-summary-diff-suppression-switch', { enabled: true }, agent);

        const beforeOn = (await callToolOk(ctx, assert, 'med-summary-diff-suppression-report', {}, agent)).reports.length;

        const accOn = await callToolOk(ctx, assert, 'med-summary-diff-suppression-ingest', {
          eventId: `rt-on-acc-${runId}`, category: ACCEPTABLE
        }, agent);
        assert.equal(accOn.disposition, 'suppressed');
        assert.equal(accOn.reported, false);
        assert.equal(accOn.marker, null);

        const othOn = await callToolOk(ctx, assert, 'med-summary-diff-suppression-ingest', {
          eventId: `rt-on-oth-${runId}`, category: OTHER
        }, agent);
        assert.equal(othOn.disposition, 'reported');
        assert.equal(othOn.reported, true);
        assert.equal(othOn.marker, MARKER);

        const afterOn = await callToolOk(ctx, assert, 'med-summary-diff-suppression-report', {}, agent);
        assert.equal(afterOn.enabled, true);
        assert.equal(afterOn.reports.length, beforeOn + 1);
        assert.equal(afterOn.reports.some((e) => e.eventId === `rt-on-acc-${runId}`), false);
        assert.equal(afterOn.reports.some((e) => e.eventId === `rt-on-oth-${runId}`), true);
        const onEntry = afterOn.reports.find((e) => e.eventId === `rt-on-oth-${runId}`);
        assert.equal(onEntry.marker, MARKER);
        assert.equal(onEntry.category, OTHER);

        // [derivation] Switch OFF: acceptable tag now reported with marker; other still reported.
        await callToolOk(ctx, assert, 'med-summary-diff-suppression-switch', { enabled: false }, agent);
        const beforeOff = (await callToolOk(ctx, assert, 'med-summary-diff-suppression-report', {}, agent)).reports.length;

        const accOff = await callToolOk(ctx, assert, 'med-summary-diff-suppression-ingest', {
          eventId: `rt-off-acc-${runId}`, category: ACCEPTABLE
        }, agent);
        assert.equal(accOff.disposition, 'reported');
        assert.equal(accOff.reported, true);
        assert.equal(accOff.marker, MARKER);

        const othOff = await callToolOk(ctx, assert, 'med-summary-diff-suppression-ingest', {
          eventId: `rt-off-oth-${runId}`, category: OTHER
        }, agent);
        assert.equal(othOff.disposition, 'reported');
        assert.equal(othOff.reported, true);
        assert.equal(othOff.marker, MARKER);

        const afterOff = await callToolOk(ctx, assert, 'med-summary-diff-suppression-report', {}, agent);
        assert.equal(afterOff.enabled, false);
        assert.equal(afterOff.reports.length, beforeOff + 2);
        assert.equal(afterOff.reports.some((e) => e.eventId === `rt-off-acc-${runId}`), true);
        assert.equal(afterOff.reports.some((e) => e.eventId === `rt-off-oth-${runId}`), true);
        assert.equal(afterOff.reports.find((e) => e.eventId === `rt-off-acc-${runId}`).marker, MARKER);
      } finally {
        await callToolOk(ctx, assert, 'med-summary-diff-suppression-switch', { enabled: initialEnabled }, agent);
      }
    } finally {
      await created.dispose();
    }

    // Invalid abstract tag must be rejected (no clinical guessing / no invented categories),
    // and the rejection must not add a report entry.
    const bareBefore = await callToolOk(ctx, assert, 'med-summary-diff-suppression-report', {});
    const bareBeforeCount = bareBefore.reports.length;
    await callToolError(ctx, assert, 'med-summary-diff-suppression-ingest', {
      eventId: `rt-bad-${globalThis.crypto.randomUUID()}`,
      category: 'critical-finding'
    });
    const bareAfter = await callToolOk(ctx, assert, 'med-summary-diff-suppression-report', {});
    assert.equal(bareAfter.reports.length, bareBeforeCount, 'invalid tag must not produce a report entry');

    // Empty eventId must be rejected at the schema/business boundary as well.
    await callToolError(ctx, assert, 'med-summary-diff-suppression-ingest', { eventId: '', category: OTHER });
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'evaluationFeedback') {
    const runId = globalThis.crypto.randomUUID();
    const acceptableIdOn = `int-on-acc-${runId}`;
    const otherIdOn = `int-on-oth-${runId}`;
    const acceptableIdOff = `int-off-acc-${runId}`;
    const otherIdOff = `int-off-oth-${runId}`;

    const result = await runTask({
      prompt: 'Use the summary difference suppression tools to record synthetic annotated candidate differences, then confirm completion.',
      responses: [
        { tool: 'med-summary-diff-suppression-switch', arguments: { enabled: true } },
        { tool: 'med-summary-diff-suppression-ingest', arguments: { eventId: acceptableIdOn, category: ACCEPTABLE } },
        { tool: 'med-summary-diff-suppression-ingest', arguments: { eventId: otherIdOn, category: OTHER } },
        { tool: 'med-summary-diff-suppression-switch', arguments: { enabled: false } },
        { tool: 'med-summary-diff-suppression-ingest', arguments: { eventId: acceptableIdOff, category: ACCEPTABLE } },
        { tool: 'med-summary-diff-suppression-ingest', arguments: { eventId: otherIdOff, category: OTHER } },
        { tool: 'med-summary-diff-suppression-report', arguments: {} },
        'Done.'
      ]
    });

    assert.ok(result.requests.length >= 2, 'expected multiple model requests for tool turns');

    const calls = result.events.filter((e) => e.type === 'tool/call');
    const toolCallIds = calls.map((c) => c.data.name);
    assert.ok(toolCallIds.includes('med-summary-diff-suppression-ingest'));
    assert.ok(toolCallIds.includes('med-summary-diff-suppression-switch'));
    assert.ok(toolCallIds.includes('med-summary-diff-suppression-report'));

    function findResultFor(name, predicate) {
      const call = calls.find((c) => c.data.name === name && predicate(JSON.parse(c.data.arguments)));
      assert.ok(call?.data?.callId, `missing call for ${name}`);
      const message = result.events.find(
        (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
      )?.data?.message;
      assert.ok(message, `missing tool/result for ${name}`);
      assert.notEqual(message.isError, true, `tool ${name} returned error`);
      return decodePayload(message.content);
    }

    const accOn = findResultFor('med-summary-diff-suppression-ingest', (a) => a.eventId === acceptableIdOn);
    assert.equal(accOn.disposition, 'suppressed');
    assert.equal(accOn.reported, false);
    assert.equal(accOn.marker, null);

    const othOn = findResultFor('med-summary-diff-suppression-ingest', (a) => a.eventId === otherIdOn);
    assert.equal(othOn.disposition, 'reported');
    assert.equal(othOn.reported, true);
    assert.equal(othOn.marker, MARKER);

    const accOff = findResultFor('med-summary-diff-suppression-ingest', (a) => a.eventId === acceptableIdOff);
    assert.equal(accOff.disposition, 'reported');
    assert.equal(accOff.reported, true);
    assert.equal(accOff.marker, MARKER);

    const othOff = findResultFor('med-summary-diff-suppression-ingest', (a) => a.eventId === otherIdOff);
    assert.equal(othOff.disposition, 'reported');
    assert.equal(othOff.reported, true);

    const finalReport = findResultFor('med-summary-diff-suppression-report', () => true);
    assert.equal(typeof finalReport.enabled, 'boolean');
    assert.equal(finalReport.reports.some((e) => e.eventId === acceptableIdOn), false);
    assert.equal(finalReport.reports.some((e) => e.eventId === otherIdOn), true);
    assert.equal(finalReport.reports.some((e) => e.eventId === acceptableIdOff), true);
    assert.equal(finalReport.reports.some((e) => e.eventId === otherIdOff), true);
    assert.equal(finalReport.reports.find((e) => e.eventId === otherIdOn).marker, MARKER);
    assert.equal(finalReport.reports.find((e) => e.eventId === acceptableIdOff).marker, MARKER);

    // Restore default switch state (true) so later runs are not polluted.
    await runTask({
      prompt: 'Restore the suppression control to its default enabled state.',
      responses: [
        { tool: 'med-summary-diff-suppression-switch', arguments: { enabled: true } },
        'Done.'
      ]
    });
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
