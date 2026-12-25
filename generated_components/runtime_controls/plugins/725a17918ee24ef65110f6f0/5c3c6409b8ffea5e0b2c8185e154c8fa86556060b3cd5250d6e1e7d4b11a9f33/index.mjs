// LOCKED: false
export const name = 'orchestration-fact-checker';
export const inject = ['agents', 'tools'];

const SUBMIT_TOOL = 'orchestrationFactCheckerSubmit';

export function resolveInitialEnabled(value) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error('factCheckerEnabled must be a boolean');
  return value;
}

export function buildCheckerPrompt(draft, handoffId) {
  if (typeof draft !== 'string' || draft.trim() === '') throw new Error('draft must be a non-empty string');
  if (typeof handoffId !== 'string' || handoffId.trim() === '') throw new Error('handoffId must be a non-empty string');
  return [
    'You are an independent fact checker.',
    'You receive only the initial version of the synthetic recommendation below.',
    'Check its factual claims using the available tools, identify inconsistencies, and only then generate the final version.',
    'No prior tool outputs or reasoning traces from an orchestrator are included in this session.',
    'Handoff ID: ' + handoffId,
    'When the final version is ready, call the tool ' + SUBMIT_TOOL + ' with a JSON object containing handoffId and finalRecommendation.',
    '',
    'Initial version:',
    draft
  ].join('\n');
}

export function decideHandoff(enabled, draft) {
  if (typeof enabled !== 'boolean') throw new Error('factCheckerEnabled must be a boolean');
  if (typeof draft !== 'string' || draft.trim() === '') throw new Error('draft must be a non-empty string');
  if (!enabled) return { action: 'disabled', finalRecommendation: draft };
  return { action: 'handoff' };
}

export function apply(ctx, config = {}) {
  let enabled = resolveInitialEnabled(config?.factCheckerEnabled);
  const handoffs = new Map();
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

  ctx.tools.register({
    name: 'orchestrationFactCheckerSwitch',
    description: 'Read or set the fact-checker handoff switch.',
    parameters: {
      type: 'object',
      properties: { enabled: { type: 'boolean' } },
      required: []
    },
    output: { schema: {}, render },
    execute: async (args) => {
      if (args.enabled !== undefined) {
        if (typeof args.enabled !== 'boolean') throw new Error('factCheckerEnabled must be a boolean');
        enabled = args.enabled;
      }
      return { enabled };
    }
  });

  ctx.tools.register({
    name: 'orchestrationFactCheckerHandoff',
    description: 'Hand an initial synthetic recommendation draft to an independent fact checker when the switch is on; otherwise return the draft without a checker.',
    parameters: {
      type: 'object',
      properties: { draft: { type: 'string' } },
      required: ['draft']
    },
    output: { schema: {}, render },
    execute: async (args) => {
      const decision = decideHandoff(enabled, args.draft);
      const handoffId = globalThis.crypto.randomUUID();
      if (decision.action === 'disabled') {
        return {
          handoffId,
          checkerUsed: false,
          status: 'disabled',
          finalRecommendation: decision.finalRecommendation
        };
      }
      const checkerSessionId = name + ':checker:' + globalThis.crypto.randomUUID();
      const prompt = buildCheckerPrompt(args.draft, handoffId);
      const created = await ctx.agents.create({ sessionId: checkerSessionId });
      const record = {
        handoffId,
        checkerSessionId,
        agent: created.agent,
        dispose: created.dispose,
        status: 'checking',
        finalRecommendation: null,
        reason: null
      };
      handoffs.set(handoffId, record);
      try {
        record.agent.followup({
          id: globalThis.crypto.randomUUID(),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: prompt }]
        });
      } catch (err) {
        record.status = 'failed';
        record.reason = String(err?.message ?? err);
        try { record.dispose?.(); } catch {}
        record.dispose = null;
        return { handoffId, checkerUsed: true, status: 'failed', checkerSessionId, reason: record.reason };
      }

      return {
        handoffId,
        checkerUsed: true,
        status: 'checking',
        checkerSessionId,
        isolationView: { checkerSessionId, injectedPrompt: prompt }
      };
    }
  });

  ctx.tools.register({
    name: SUBMIT_TOOL,
    description: 'Receive the final version from the assigned independent fact checker.',
    parameters: {
      type: 'object',
      properties: {
        handoffId: { type: 'string' },
        finalRecommendation: { type: 'string' }
      },
      required: ['handoffId', 'finalRecommendation']
    },
    output: { schema: {}, render },
    execute: async (args, exec) => {
      if (typeof args.handoffId !== 'string' || args.handoffId.trim() === '') throw new Error('handoffId must be a non-empty string');
      if (typeof args.finalRecommendation !== 'string' || args.finalRecommendation.trim() === '') throw new Error('finalRecommendation must be a non-empty string');
      const record = handoffs.get(args.handoffId);
      if (!record) return { accepted: false, reason: 'unknown handoff' };
      const callerSessionId = exec?.agent?.session?.id ?? exec?.agent?.id;
      if (callerSessionId && callerSessionId !== record.checkerSessionId) {
        return { accepted: false, reason: 'submitting agent is not the assigned fact-checker session' };
      }
      if (record.status === 'checked') return { accepted: false, reason: 'a final recommendation was already submitted' };
      if (record.status !== 'checking') return { accepted: false, reason: 'handoff is not in checking state' };
      record.finalRecommendation = args.finalRecommendation;
      record.status = 'checked';
      return { accepted: true, handoffId: args.handoffId, status: 'checked' };
    }
  });

  ctx.tools.register({
    name: 'orchestrationFactCheckerCollect',
    description: 'Read the state and final version of a fact-checker handoff.',
    parameters: {
      type: 'object',
      properties: { handoffId: { type: 'string' } },
      required: ['handoffId']
    },
    output: { schema: {}, render },
    execute: async (args) => {
      if (typeof args.handoffId !== 'string' || args.handoffId.trim() === '') throw new Error('handoffId must be a non-empty string');
      const record = handoffs.get(args.handoffId);
      if (!record) return { ok: false, status: 'unknown', reason: 'unknown handoff' };
      return {
        ok: record.status === 'checked',
        handoffId: record.handoffId,
        status: record.status,
        checkerSessionId: record.checkerSessionId,
        finalRecommendation: record.finalRecommendation,
        reason: record.reason
      };
    }
  });

  ctx.tools.register({
    name: 'orchestrationFactCheckerCancel',
    description: 'Stop and dispose a fact-checker handoff and its independent agent.',
    parameters: {
      type: 'object',
      properties: { handoffId: { type: 'string' } },
      required: ['handoffId']
    },
    output: { schema: {}, render },
    execute: async (args) => {
      if (typeof args.handoffId !== 'string' || args.handoffId.trim() === '') throw new Error('handoffId must be a non-empty string');
      const record = handoffs.get(args.handoffId);
      if (!record) return { ok: false, reason: 'unknown handoff' };
      handoffs.delete(args.handoffId);
      try { record.dispose?.(); } catch {}
      record.dispose = null;
      return { ok: true, handoffId: args.handoffId, stopped: true };
    }
  });

  ctx.effect(() => () => {
    for (const record of handoffs.values()) {
      try { record.dispose?.(); } catch {}
      record.dispose = null;
    }
    handoffs.clear();
  });
}
