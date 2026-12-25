// LOCKED: false
export const name = 'tutor-intervention-gate';
export const inject = ['tools', 'loader'];
export const TOOL_NAME = 'medTutorGateSubmitIntervention';
export const PLUGIN_RECORD_PATH = 'plugin:tutor-intervention-gate/audit';

const REASON_KEYS = new Map([
  ['missingkeyinformation', 'missing_key_information'],
  ['conversationalimpasse', 'conversational_impasse'],
  ['conversationalimpass', 'conversational_impasse'],
  ['prematureclosure', 'premature_closure'],
  ['communicationbreakdown', 'communication_breakdown'],
  ['professionalismconcerns', 'professionalism_concerns'],
  ['profesionalismconcerns', 'professionalism_concerns'],
  ['profesionalismconcern', 'professionalism_concerns'],
  ['professionalconcerns', 'professionalism_concerns']
]);

function compactKey(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim().toLowerCase();
  let key = '';
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) key += ch;
  }
  return key;
}

export function normalizeTriggerReason(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '遗漏关键信息') return 'missing_key_information';
  if (raw === '对话僵局') return 'conversational_impasse';
  if (raw === '过早收尾') return 'premature_closure';
  if (raw === '沟通破裂') return 'communication_breakdown';
  if (raw === '专业性顾虑') return 'professionalism_concerns';
  return REASON_KEYS.get(compactKey(raw)) ?? null;
}

function normalizePromtKind(value) {
  const key = compactKey(value);
  if (key === 'reflectivequestion') return 'reflective_question';
  if (key === 'briefhint') return 'brief_hint';
  return null;
}

function normalizeDomains(value) {
  if (!Array.isArray(value)) return null;
  const domains = [];
  for (const item of value) {
    const key = compactKey(item);
    let domain = null;
    if (key.includes('focusedhistory')) domain = 'focused_history_taking';
    else if (key.includes('diagnosticreason')) domain = 'diagnostic_reasoning';
    else if (key.includes('sum') && key.includes('confirm')) domain = 'summarizing_and_confirming';
    else if (key.includes('empathic') || key.includes('empatic') || key.includes('rapport')) domain = 'empathic_or_rapport_communication';
    if (domain && domains.indexOf(domain) < 0) domains.push(domain);
  }
  return domains.length > 0 ? domains : null;
}

function validatePromt(promt) {
  if (!promt || typeof promt !== 'object' || Array.isArray(promt)) return { ok: false, blockedReason: 'prompt_missing' };
  const text = typeof promt.text === 'string' ? promt.text : '';
  if (text.trim() === '') return { ok: false, blockedReason: 'prompt_text_missing' };
  const kind = normalizePromtKind(promt.kind);
  if (!kind) return { ok: false, blockedReason: 'prompt_kind_invalid' };
  const domains = normalizeDomains(promt.domains);
  if (!domains) return { ok: false, blockedReason: 'prompt_domains_missing' };
  if (promt.disclosesDiagnosticAnswer !== false) return { ok: false, blockedReason: 'prompt_discloses_diagnostic_answer' };
  return { ok: true, text, kind, domains };
}

function blocked(blockedReason, reasonClass = null) {
  return { triggered: false, tutorTriggered: false, displayed: false, blockedReason, reasonClass, triggerReason: null, tutorPromptEvent: null, triggerRecord: null };
}

export function evaluateIntervention(request, options = {}) {
  const input = request && typeof request === 'object' ? request : {};
  const opts = options && typeof options === 'object' ? options : {};
  if (input.meaningfulNeed !== true) return blocked('no_meaningful_need');
  const reason = typeof input.reason === 'string' ? input.reason : '';
  if (reason.trim() === '') return blocked('empty_reason');
  const reasonClass = normalizeTriggerReason(reason);
  if (!reasonClass) return blocked('reason_not_in_paper_set');
  const promtCheck = validatePromt(input.prompt);
  if (!promtCheck.ok) return blocked(promtCheck.blockedReason, reasonClass);
  const eventId = typeof opts.eventId === 'string' && opts.eventId !== '' ? opts.eventId : (typeof input.eventId === 'string' && input.eventId !== '' ? input.eventId : null);
  const sessionId = typeof opts.sessionId === 'string' && opts.sessionId !== '' ? opts.sessionId : null;
  const tutorPromptEvent = {
    type: 'tutor-prompt-event',
    id: eventId,
    sessionId,
    triggerReason: reason,
    reasonClass,
    displayed: true,
    prompt: { text: promtCheck.text, kind: promtCheck.kind, domains: promtCheck.domains, disclosesDiagnosticAnswer: false }
  };
  const triggerRecord = {
    recordType: 'trigger-record',
    eventId,
    sessionId,
    triggerReason: reason,
    reasonClass,
    promptText: promtCheck.text,
    promptKind: promtCheck.kind,
    promptDomains: promtCheck.domains,
    displayed: true
  };
  return { triggered: true, tutorTriggered: true, displayed: true, blockedReason: null, reasonClass, triggerReason: reason, tutorPromptEvent, triggerRecord };
}

export function apply(ctx, config = {}) {
  const turnStates = new Map();
  let sdkPromise = null;

  async function appendTriggerRecord(session, record) {
    if (!sdkPromise) sdkPromise = ctx.loader.import('@deepseek-ai/dsh-session');
    const sdk = await sdkPromise;
    if (!sdk || typeof sdk.appendPluginRecord !== 'function') throw new Error('appendPluginRecord unavailable');
    await sdk.appendPluginRecord(session, PLUGIN_RECORD_PATH, record);
  }

  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string') return;
    if (event && (event.type === 'turn/start' || event.type === 'turn/end')) turnStates.delete(session.id);
  }, { global: true });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Gate synthetic tutor intervention events: trigger only for a meaningful need and one of five paper reasons, require an existing tutor reflective question or brief hint, then route and persist a trigger record.',
    parameters: {
      type: 'object',
      properties: {
        meaningulNeed: { type: 'boolean', description: 'Whether the turn evaluator identified a meaningful need for intervention.' },
        reason: { type: 'string', description: 'One of the five paper reason classes; empty means no trigger.' },
        eventId: { type: 'string', description: 'Synthetic event identifier.' },
        prompt: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            kind: { type: 'string' },
            domains: { type: 'array', items: { type: 'string' } },
            disclosesDiagnosticAnswer: { type: 'boolean' }
          },
          required: ['text', 'kind', 'domains', 'disclosesDiagnosticAnswer']
        }
      },
      required: ['meaningulNeed']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const session = exec && exec.agent && exec.agent.session ? exec.agent.session : null;
      const sessionId = session && typeof session.id === 'string' && session.id !== '' ? session.id : null;
      const eventId = typeof args.eventId === 'string' && args.eventId !== '' ? args.eventId : globalThis.crypto.randomUUID();
      const decision = evaluateIntervention(args, { eventId, sessionId });
      if (sessionId) turnStates.set(sessionId, { eventId, meaningfulNeed: args.meaningulNeed === true, triggered: decision.triggered, triggerReason: decision.triggerReason, reasonClass: decision.reasonClass });
      if (!decision.triggered) return decision;
      if (!session) return { triggered: false, tutorTriggered: false, displayed: false, blockedReason: 'session_missing', reasonClass: decision.reasonClass, triggerReason: null, tutorPromptEvent: null, triggerRecord: null };
      try {
        await appendTriggerRecord(session, decision.triggerRecord);
      } catch {
        return { triggered: false, tutorTriggered: false, displayed: false, blockedReason: 'trigger_record_persist_failed', reasonClass: decision.reasonClass, triggerReason: null, tutorPromptEvent: null, triggerRecord: null };
      }
      return decision;
    }
  });

  ctx.effect(() => () => {
    turnStates.clear();
    sdkPromise = null;
  });
}