export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const token = String(globalThis.crypto.randomUUID());
    const configToolName = 'medAlertGateConfigure';
    const triggerToolName = 'medAlertGateTrigger';
    const quietPeriodMs = 5000;
    const base = 5000000;
    const episode = 'episode-' + token;
    const episode2 = 'episode2-' + token;
    let sequence = 0;

    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
    assert.ok(definitions.some((definition) => definition.name === configToolName), 'missing config tool definition');
    assert.ok(definitions.some((definition) => definition.name === triggerToolName), 'missing trigger tool definition');

    const itemErrorText = (item) => {
      if (typeof item?.error === 'string') return item.error;
      if (item?.error && typeof item.error.message === 'string') return item.error.message;
      if (typeof item?.value === 'string') return item.value;
      const fallback = JSON.stringify({ error: item?.error, value: item?.value });
      return typeof fallback === 'string' ? fallback : '';
    };

    const callTool = async (name, args, agent) => {
      const callId = 'med-gate-call-' + token + '-' + (++sequence);
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
        ...(agent ? { agent } : {}),
      });
      const hit = batch.results.find((entry) => entry.callId === callId);
      assert.ok(hit, 'missing batch result for ' + name + ' / ' + callId);
      return hit.result;
    };

    const triggerArgs = (timestamp, episodeId, episodeOnGoing, topicInvolved) => ({
      timestamp,
      episodeId,
      episodeOnGoing,
      topicInvolved,
    });

    const withoutConfig = await callTool(
      triggerToolName,
      triggerArgs(base, episode, true, false),
    );
    assert.equal(withoutConfig.isError, true, 'trigger must be rejected without explicit configuration');
    const withoutConfigText = itemErrorText(withoutConfig);
    assert.ok(withoutConfigText.includes('enabled'), withoutConfigText);
    assert.ok(withoutConfigText.includes('quietPeriodMs'), withoutConfigText);

    const invalidConfig = await callTool(configToolName, { enabled: true, quietPeriodMs: 0 });
    assert.equal(invalidConfig.isError, false, invalidConfig.error?.message);
    assert.equal(invalidConfig.value.ok, false);
    assert.ok(String(invalidConfig.value.reason).includes('quietPeriodMs'), String(invalidConfig.value.reason));

    const stillWithoutConfig = await callTool(
      triggerToolName,
      triggerArgs(base, episode, true, false),
    );
    assert.equal(stillWithoutConfig.isError, true, 'invalid configuration must not establish a usable gate');
    const stillWithoutConfigText = itemErrorText(stillWithoutConfig);
    assert.ok(stillWithoutConfigText.includes('enabled'), stillWithoutConfigText);
    assert.ok(stillWithoutConfigText.includes('quietPeriodMs'), stillWithoutConfigText);

    const configured = await callTool(configToolName, { enabled: true, quietPeriodMs });
    assert.equal(configured.isError, false, configured.error?.message);
    assert.equal(configured.value.ok, true);
    assert.equal(configured.value.enabled, true);
    assert.equal(configured.value.quietPeriodMs, quietPeriodMs);

    const invalidTrigger = await callTool(
      triggerToolName,
      triggerArgs(-1, episode, true, false),
    );
    assert.equal(invalidTrigger.isError, true, 'negative timestamp must be rejected');
    const invalidTriggerText = itemErrorText(invalidTrigger);
    assert.ok(invalidTriggerText.includes('invalid-input'), invalidTriggerText);
    assert.ok(invalidTriggerText.includes('timestamp'), invalidTriggerText);

    const firstRelease = await callTool(
      triggerToolName,
      triggerArgs(base, episode, true, false),
    );
    assert.equal(firstRelease.isError, false, firstRelease.error?.message);
    assert.equal(firstRelease.value.accepted, true);
    assert.equal(firstRelease.value.disposition, 'release');

    const invalidConfigAgain = await callTool(configToolName, { enabled: true, quietPeriodMs: 0 });
    assert.equal(invalidConfigAgain.isError, false, invalidConfigAgain.error?.message);
    assert.equal(invalidConfigAgain.value.ok, false);
    assert.ok(String(invalidConfigAgain.value.reason).includes('quietPeriodMs'), String(invalidConfigAgain.value.reason));

    const withinQuiet = await callTool(
      triggerToolName,
      triggerArgs(base + 1000, episode, true, false),
    );
    assert.equal(withinQuiet.isError, true, 'same ongoing episode inside quiet period must be suppressed');
    // elapsed = (base + 1000) - base = 1000 < quietPeriodMs = 5000
    assert.ok(itemErrorText(withinQuiet).includes('suppressed:quiet-period'), itemErrorText(withinQuiet));

    const sessionId = 'med-gate-session-' + token;
    let created = null;
    try {
      created = await ctx.agents.create({ sessionId });
      assert.ok(created?.agent, 'failed to create isolated agent session');

      const isolatedFirst = await callTool(
        triggerToolName,
        triggerArgs(base + 200, episode, true, false),
        created.agent,
      );
      assert.equal(isolatedFirst.isError, false, isolatedFirst.error?.message);
      assert.equal(isolatedFirst.value.accepted, true, 'new session must have no preserved quiet-period state');

      const isolatedWithin = await callTool(
        triggerToolName,
        triggerArgs(base + 201, episode, true, false),
        created.agent,
      );
      assert.equal(isolatedWithin.isError, true, 'session-specific quiet period must suppress its own repeat');
      assert.ok(itemErrorText(isolatedWithin).includes('suppressed:quiet-period'), itemErrorText(isolatedWithin));

      const defaultStillInQuiet = await callTool(
        triggerToolName,
        triggerArgs(base + 300, episode, true, false),
      );
      assert.equal(defaultStillInQuiet.isError, true, 'other session releases must not alter default session state');
      assert.ok(itemErrorText(defaultStillInQuiet).includes('suppressed:quiet-period'), itemErrorText(defaultStillInQuiet));
    } finally {
      if (created?.agent) await created.dispose();
    }

    const topicSupressed = await callTool(
      triggerToolName,
      triggerArgs(base + quietPeriodMs, episode, true, true),
    );
    // elapsed = quietPeriodMs, so quiet-period branch is not active; topic branch must suppress.
    assert.equal(topicSupressed.isError, true, 'covered topic must suppress trigger');
    assert.ok(itemErrorText(topicSupressed).includes('suppressed:topic'), itemErrorText(topicSupressed));

    const atQuietBoundary = await callTool(
      triggerToolName,
      triggerArgs(base + quietPeriodMs + 1, episode, true, false),
    );
    // elapsed = quietPeriodMs + 1 >= quietPeriodMs and topic is false; suppression must not have extended the last release time.
    assert.equal(atQuietBoundary.isError, false, atQuietBoundary.error?.message);
    assert.equal(atQuietBoundary.value.accepted, true);

    const afterBoundaryWithin = await callTool(
      triggerToolName,
      triggerArgs(base + quietPeriodMs + 2, episode, true, false),
    );
    // elapsed = 1 < quietPeriodMs after the boundary release.
    assert.equal(afterBoundaryWithin.isError, true);
    assert.ok(itemErrorText(afterBoundaryWithin).includes('suppressed:quiet-period'), itemErrorText(afterBoundaryWithin));

    const differentEpisode = await callTool(
      triggerToolName,
      triggerArgs(base + quietPeriodMs + 3, episode2, true, false),
    );
    assert.equal(differentEpisode.isError, false, differentEpisode.error?.message);
    assert.equal(differentEpisode.value.accepted, true, 'different episode must not be suppressed by prior episode quiet period');

    const differentEpisodeWithin = await callTool(
      triggerToolName,
      triggerArgs(base + quietPeriodMs + 4, episode2, true, false),
    );
    assert.equal(differentEpisodeWithin.isError, true);
    assert.ok(itemErrorText(differentEpisodeWithin).includes('suppressed:quiet-period'), itemErrorText(differentEpisodeWithin));

    const endedEpisode = await callTool(
      triggerToolName,
      triggerArgs(base + quietPeriodMs + 5, episode2, false, false),
    );
    assert.equal(endedEpisode.isError, false, endedEpisode.error?.message);
    assert.equal(endedEpisode.value.accepted, true, 'ended episode must not be suppressed as an ongoing same episode');

    const disabledConfig = await callTool(configToolName, { enabled: false, quietPeriodMs });
    assert.equal(disabledConfig.isError, false, disabledConfig.error?.message);
    assert.equal(disabledConfig.value.ok, true);
    assert.equal(disabledConfig.value.enabled, false);

    const disabledRelease = await callTool(
      triggerToolName,
      triggerArgs(base + quietPeriodMs + 6, episode2, true, true),
    );
    assert.equal(disabledRelease.isError, false, disabledRelease.error?.message);
    assert.equal(disabledRelease.value.accepted, true, 'disabled gate must release despite quiet and topic conditions');

    const reEnabledConfig = await callTool(configToolName, { enabled: true, quietPeriodMs });
    assert.equal(reEnabledConfig.isError, false, reEnabledConfig.error?.message);
    assert.equal(reEnabledConfig.value.ok, true);
    assert.equal(reEnabledConfig.value.enabled, true);

    const afterDisabledRelease = await callTool(
      triggerToolName,
      triggerArgs(base + quietPeriodMs + 7, episode2, true, false),
    );
    // elapsed = 1 < quietPeriodMs from the release recorded while the gate was disabled.
    assert.equal(afterDisabledRelease.isError, true);
    assert.ok(itemErrorText(afterDisabledRelease).includes('suppressed:quiet-period'), itemErrorText(afterDisabledRelease));
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

function decodeToolPayload(raw) {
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

function toolResultErrorDetail(message) {
  const parts = [];
  if (typeof message?.error === 'string') parts.push(message.error);
  if (message?.error && typeof message.error.message === 'string') parts.push(message.error.message);
  const decoded = decodeToolPayload(message?.content);
  if (typeof decoded === 'string') parts.push(decoded);
  else if (decoded !== undefined) {
    try { parts.push(JSON.stringify(decoded)); } catch { parts.push(String(decoded)); }
  }
  return parts.join(' ');
}

function parseToolCallArguments(callEvent) {
  const raw = callEvent?.data?.arguments;
  if (typeof raw === 'string') return JSON.parse(raw);
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const token = String(globalThis.crypto.randomUUID());
    const configToolName = 'medAlertGateConfigure';
    const triggerToolName = 'medAlertGateTrigger';
    const quietPeriodMs = 7000;
    const base = 9000000000;
    const episode = 'int-episode-' + token;
    const topicEpisode = 'int-topic-' + token;
    const disabledEpisode = 'int-disabled-' + token;

    const result = await runTask({
      prompt: 'Execute the synthetic alert gate sequence through the registered tools and then report completion.',
      responses: [
        { tool: configToolName, arguments: { enabled: true, quietPeriodMs } },
        {
          tool: triggerToolName,
          arguments: { timestamp: base, episodeId: episode, episodeOnGoing: true, topicInvolved: false },
        },
        {
          tool: triggerToolName,
          arguments: { timestamp: base + 1000, episodeId: episode, episodeOnGoing: true, topicInvolved: false },
        },
        {
          tool: triggerToolName,
          arguments: { timestamp: base + quietPeriodMs, episodeId: episode, episodeOnGoing: true, topicInvolved: false },
        },
        {
          tool: triggerToolName,
          arguments: { timestamp: base + quietPeriodMs + 1, episodeId: topicEpisode, episodeOnGoing: false, topicInvolved: true },
        },
        { tool: configToolName, arguments: { enabled: false, quietPeriodMs } },
        {
          tool: triggerToolName,
          arguments: { timestamp: base + quietPeriodMs + 2, episodeId: disabledEpisode, episodeOnGoing: true, topicInvolved: true },
        },
        '验收序列已完成。',
      ],
    });

    assert.ok(result.requests.length >= 2, 'tool-driven turn must make multiple model requests');

    const allToolCalls = result.events.filter((event) => event.type === 'tool/call');
    const configCalls = allToolCalls.filter((event) => event.data?.name === configToolName);
    const triggerCalls = allToolCalls.filter((event) => event.data?.name === triggerToolName);
    assert.equal(configCalls.length, 2, 'expected two configuration calls in the turn');
    assert.equal(triggerCalls.length, 5, 'expected five trigger calls in the turn');

    const resultMessageFor = (callEvent) => {
      const callId = callEvent?.data?.callId;
      assert.ok(callId, 'tool/call event is missing callId');
      const resultEvent = result.events.find(
        (event) => event.type === 'tool/result' && event.data?.message?.toolCallId === callId,
      );
      assert.ok(resultEvent, 'missing tool/result event for callId ' + callId);
      const message = resultEvent.data.message;
      assert.ok(message, 'missing tool result message for callId ' + callId);
      return message;
    };

    const assertReleased = (callEvent) => {
      const message = resultMessageFor(callEvent);
      assert.notEqual(message.isError, true, toolResultErrorDetail(message));
      const payload = decodeToolPayload(message.content);
      assert.equal(payload?.accepted, true, 'released trigger must return accepted marker');
      assert.equal(payload?.disposition, 'release');
    };

    const assertSupressed = (callEvent, reason) => {
      const message = resultMessageFor(callEvent);
      assert.equal(message.isError, true, 'suppressed trigger must be refused before execution');
      const detail = toolResultErrorDetail(message);
      assert.ok(detail.includes(reason), detail);
    };

    const configEnabledCall = configCalls.find((callEvent) => parseToolCallArguments(callEvent)?.enabled === true);
    assert.ok(configEnabledCall, 'missing enabled configuration call');
    const enabledArgs = parseToolCallArguments(configEnabledCall);
    assert.equal(enabledArgs.quietPeriodMs, quietPeriodMs);
    const enabledMessage = resultMessageFor(configEnabledCall);
    assert.notEqual(enabledMessage.isError, true, toolResultErrorDetail(enabledMessage));
    const enabledPayload = decodeToolPayload(enabledMessage.content);
    assert.equal(enabledPayload?.ok, true);

    const configDisabledCall = configCalls.find((callEvent) => parseToolCallArguments(callEvent)?.enabled === false);
    assert.ok(configDisabledCall, 'missing disabled configuration call');
    const disabledMessage = resultMessageFor(configDisabledCall);
    assert.notEqual(disabledMessage.isError, true, toolResultErrorDetail(disabledMessage));
    const disabledPayload = decodeToolPayload(disabledMessage.content);
    assert.equal(disabledPayload?.ok, true);

    const callAt = (timestamp) => triggerCalls.find(
      (callEvent) => parseToolCallArguments(callEvent)?.timestamp === timestamp,
    );

    const firstCall = callAt(base);
    assert.ok(firstCall, 'missing first trigger call');
    assertReleased(firstCall);

    const withinCall = callAt(base + 1000);
    assert.ok(withinCall, 'missing within-quiet-period trigger call');
    // elapsed = 1000 < quietPeriodMs = 7000 for the same ongoing episode.
    assertSupressed(withinCall, 'suppressed:quiet-period');

    const boundaryCall = callAt(base + quietPeriodMs);
    assert.ok(boundaryCall, 'missing boundary trigger call');
    // elapsed = quietPeriodMs, so release is expected at the boundary.
    assertReleased(boundaryCall);

    const topicCall = callAt(base + quietPeriodMs + 1);
    assert.ok(topicCall, 'missing topic-suppression trigger call');
    assertSupressed(topicCall, 'suppressed:topic');

    const disabledTriggerCall = callAt(base + quietPeriodMs + 2);
    assert.ok(disabledTriggerCall, 'missing disabled-gate trigger call');
    // Gate is disabled, so neither same ongoing episode quiet period nor topic suppression applies.
    assertReleased(disabledTriggerCall);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
