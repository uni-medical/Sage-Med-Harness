// LOCKED: false
export const name = 'external-campaign-control';
export const inject = ['tools', 'agents'];
export const EXTERNAL_EVENT_TYPE = 'external/education-campaign';

export function validateExternalEducationTrigger(input, defaultSessionId = undefined) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'invalid-external-education-event' };
  }
  const rawTopic = input.topic;
  if (typeof rawTopic !== 'string') {
    return { ok: false, reason: 'missing-education-topic' };
  }
  const topic = rawTopic.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (topic.length === 0) {
    return { ok: false, reason: 'empty-education-topic' };
  }
  if (topic.length > 200) {
    return { ok: false, reason: 'education-topic-length' };
  }
  const rawTarget = input.targetSessionId ?? input.targetId ?? defaultSessionId;
  if (typeof rawTarget !== 'string') {
    return { ok: false, reason: 'missing-target-session-id' };
  }
  const targetSessionId = rawTarget.trim();
  if (targetSessionId.length === 0) {
    return { ok: false, reason: 'empty-target-session-id' };
  }
  if (targetSessionId.length > 160) {
    return { ok: false, reason: 'target-session-id-length' };
  }
  return { ok: true, topic, targetSessionId };
}

export function evaluateExternalTrigger(isOn, input, defaultSessionId = undefined) {
  if (isOn !== true) {
    return { accepted: false, reason: 'external-campaign-control-disabled' };
  }
  const trigger = validateExternalEducationTrigger(input, defaultSessionId);
  if (!trigger.ok) {
    return { accepted: false, reason: trigger.reason };
  }
  return {
    accepted: true,
    proactiveEducationEvent: {
      type: 'proactive-education-event',
      initType: 'maria-education-dialogue-init',
      source: 'external-campaign',
      topic: trigger.topic,
      targetSessionId: trigger.targetSessionId,
      reviewRequired: true
    }
  };
}

export function buildExternalEducationPrompt(proactiveEvent) {
  const topic = proactiveEvent?.topic;
  if (typeof topic !== 'string' || topic.length === 0) {
    throw new Error('external-campaign-control: proactive event has no topic');
  }
  return 'External educational campaign trigger. Start a proactive educational conversation with the user about this abstract topic: ' + topic + '. Use the existing dialogue and pre-reply review flow; do not diagnose or prescribe medication.';
}

function safeDispose(entry) {
  if (!entry || entry.disposed) return;
  entry.disposed = true;
  try {
    const result = entry.dispose?.();
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {}
}

async function deliverProactiveEvent(ctx, activeAgents, proactiveEvent) {
  const target = proactiveEvent.targetSessionId;
  let entry = activeAgents.get(target);
  let reused = false;
  if (entry && !entry.disposed && entry.agent && typeof entry.agent.followup === 'function') {
    reused = true;
  } else {
    const created = await ctx.agents.create({ sessionId: target });
    const agent = created?.agent;
    const dispose = created?.dispose;
    if (!agent || typeof agent.followup !== 'function') {
      safeDispose({ dispose, disposed: false });
      throw new Error('external-campaign-control: agents.create did not return a usable agent');
    }
    entry = { agent, dispose, disposed: false, waiting: false };
    activeAgents.set(target, entry);
  }
  try {
    entry.agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: buildExternalEducationPrompt(proactiveEvent) }]
    });
  } catch (err) {
    if (!reused) {
      if (activeAgents.get(target) === entry) activeAgents.delete(target);
      safeDispose(entry);
    }
    throw err;
  }
  if (!entry.waiting) {
    entry.waiting = true;
    const finish = () => {
      if (activeAgents.get(target) === entry) activeAgents.delete(target);
      safeDispose(entry);
    };
    try {
      Promise.resolve(entry.agent.whenIdle()).then(finish, finish);
    } catch {
      finish();
    }
  }
  return { reused };
}

export function apply(ctx, config = {}) {
  let isOn = config?.on === true || config?.enabled === true;
  const activeAgents = new Map();
  ctx.effect(() => () => {
    for (const entry of activeAgents.values()) {
      safeDispose(entry);
    }
    activeAgents.clear();
  });
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== EXTERNAL_EVENT_TYPE) return;
    if (isOn !== true) return;
    let payload = event.payload ?? event.data ?? event;
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload); } catch { return; }
    }
    const decision = evaluateExternalTrigger(isOn, payload, session?.id);
    if (!decision.accepted) return;
    deliverProactiveEvent(ctx, activeAgents, decision.proactiveEducationEvent).catch(() => {});
  }, { global: true });
  ctx.tools.register({
    name: 'external-campaign-switch',
    description: 'Enable or disable acceptance of synthetic external educational campaign triggers for this plugin instance.',
    parameters: {
      type: 'object',
      properties: {
        on: { type: 'boolean', description: 'true turns the external campaign control on; false turns it off' }
      },
      required: ['on']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => {
      const previous = isOn;
      isOn = args.on === true;
      return { switched: true, on: isOn, previous };
    }
  });
  ctx.tools.register({
    name: 'external-campaign-dispatch',
    description: 'Submit an abstract external educational topic trigger; when the control is on, enqueue a proactive MarIA education turn for the synthetic target session.',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'abstract educational topic, without personal or clinical orders' },
        targetSessionId: { type: 'string', description: 'synthetic target session identifier' }
      },
      required: ['topic', 'targetSessionId']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => {
      const decision = evaluateExternalTrigger(isOn, { topic: args.topic, targetSessionId: args.targetSessionId });
      if (!decision.accepted) return decision;
      try {
        const forwarded = await deliverProactiveEvent(ctx, activeAgents, decision.proactiveEducationEvent);
        return {
          accepted: true,
          proactiveEducationEvent: decision.proactiveEducationEvent,
          reusedAgent: forwarded.reused
        };
      } catch (err) {
        return {
          accepted: false,
          reason: 'external-campaign-dispatch-failed',
          detail: String(err?.message ?? err)
        };
      }
    }
  });
}
