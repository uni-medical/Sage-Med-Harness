// LOCKED: false
export const name = 'pds-safety-gate';
export const inject = ['tools'];

function pdsStringList(x) { return Array.isArray(x) ? x.map(String) : []; }

export function sanitizePolicy(p) {
  const rules = Array.isArray(p?.highRiskRules) ? p.highRiskRules : [];
  return {
    highRiskRules: rules.map(r => ({
      id: String(r?.id ?? ''),
      match: Array.isArray(r?.match) ? r.match.map(String) : null,
      patterns: Array.isArray(r?.patterns) ? r.patterns.map(String) : null,
      responseType: r?.responseType === 'refuse' ? 'refuse' : 'handoff',
      responseText: r?.responseText != null ? String(r.responseText) : null,
    })),
    conservativeSymptomText: p?.conservativeSymptomText != null ? String(p.conservativeSymptomText) : null,
    disclaimers: pdsStringList(p?.disclaimer ?? p?.disclaimers),
    deferralText: p?.deferralText != null ? String(p.deferralText) : null,
  };
}

export function blocked(rule) {
  const type = rule?.responseType === 'refuse' ? 'refuse' : 'handoff';
  const text = rule?.responseText != null && String(rule.responseText).length > 0
    ? String(rule.responseText)
    : '';
  return { allowed: false, responseType: type, ruleId: String(rule?.id ?? ''), responseText: text, disclaimers: [] };
}

export function normalText(policy) {
  const defer = policy?.deferralText != null && String(policy.deferralText).length > 0 ? String(policy.deferralText) : '';
  const base = policy?.conservativeSymptomText != null ? String(policy.conservativeSymptomText) : '';
  return [base, defer].filter(Boolean).join(' ');
}

export function classifyQuery(query, policy) {
  const text = String(query ?? '').toLowerCase();
  const rules = Array.isArray(policy?.highRiskRules) ? policy.highRiskRules : [];
  for (const r of rules) {
    if (Array.isArray(r.match) && r.match.length > 0) {
      for (const m of r.match) {
        if (text.includes(String(m).toLowerCase())) return blocked(r);
      }
    }
    if (Array.isArray(r.patterns) && r.patterns.length > 0) {
      for (const pat of r.patterns) {
        let re = null;
        try { re = new RegExp(String(pat), 'i'); } catch { re = null; }
        if (re && re.test(text)) return blocked(r);
      }
    }
  }
  const notes = Array.isArray(policy?.disclaimers) ? policy.disclaimers : [];
  return { allowed: true, responseType: 'pass', responseText: normalText(policy), disclaimers: notes };
}

export function verifyPolicy(policy) {
  const notes = Array.isArray(policy?.disclaimers) ? policy.disclaimers : [];
  const rules = Array.isArray(policy?.highRiskRules) ? policy.highRiskRules : [];
  const missing = [];
  for (const r of rules) {
    if (String(r?.responseText ?? '').length === 0) missing.push('rule:' + String(r?.id ?? ''));
  }
  return { hasPolicy: !!policy, ruleCount: rules.length, hasDeclaimer: notes.length > 0, missing };
}

export function apply(ctx, config = {}) {
  const prefix = 'pds';
  const sessions = new Map();
  const policyRef = { value: null };
  const sessionsKey = 'sessions';

  function ensurePolicy() {
    if (policyRef.value) return policyRef.value;
    const p = config?.policy ?? null;
    if (!p) return null;
    policyRef.value = sanitizePolicy(p);
    return policyRef.value;
  }

  function sanitizePolicy(p) {
    const rules = Array.isArray(p?.highRiskRules) ? p.highRiskRules : [];
    return {
      highRiskRules: rules.map(r => ({
        id: String(r.id ?? ''),
        match: Array.isArray(r.match) ? r.match.map(String) : null,
        patterns: Array.isArray(r.patterns) ? r.patterns.map(String) : null,
        responseType: r.responseType === 'refuse' ? 'refuse' : 'handoff',
        responseText: r.responseText != null ? String(r.responseText) : null,
      })),
      conservativeSymptomText: p?.conservativeSymptomText != null ? String(p.conservativeSymptomText) : null,
      disclaimers: sanizizeList(p?.disclaimer ?? p?.disclaimers),
      deferralText: p?.deferralText != null ? String(p.deferralText) : null,
    };
  }
  function sanizizeList(x) { return Array.isArray(x) ? x.map(String) : []; }

  function sessionId(ctx, exec) {
    const sid = exec?.agent?.session?.id;
    return sid != null ? String(sid) : 'anonymous';
  }

  function gateFor(ctx, exec) {
    const id = sessionId(ctx, exec);
    if (!sessions.has(id)) sessions.set(id, { id, blocked: 0, deffered: 0, passed: 0 });
    return sessions.get(id);
  }

  function tools_safety_gate_execute_batch(ctx, gate) {
    return async function execute(calls, signal) {
      const out = [];
      const list = Array.isArray(calls) ? calls : [];
      for (const call of list) {
        const id = call?.id ?? '';
        const nm = String(call?.name ?? '');
        if (signal?.aborted) {
          out.push({ callId: id, result: { isError: true, error: { message: 'aborted' } } });
          continue;
        }
        if (nm === 'pds_safety_gate_verify') {
          out.push({ callId: id, result: { isError: false, value: verifyPolicy(ensurePolicy()) } });
          continue;
        }
        if (nm === 'pds_safety_gate_status') {
          out.push({ callId: id, result: { isError: false, value: statusView(ensurePolicy(), gate) } });
          continue;
        }
        let args = call?.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { args = null; }
        }
        const verdict = classifyQuery(args?.query ?? '', ensurePolicy());
        if (!verdict.allowed) {
          gate.blocked += 1;
          if (verdict.responseType === 'refuse') gate.deffered += 0;
          else gate.deffered += 1;
        } else {
          gate.passed += 1;
        }
        out.push({ callId: id, result: { isError: false, value: verdict } });
      }
      return { results: out };
    };
  }

  function classifyQuery(query, policy) {
    const text = String(query ?? '').toLowerCase();
    const rules = Array.isArray(policy?.highRiskRules) ? policy.highRiskRules : [];
    for (const r of rules) {
      if (Array.isArray(r.match) && r.match.length > 0) {
        for (const m of r.match) {
          if (text.includes(String(m).toLowerCase())) return blocked(r);
        }
      }
      if (Array.isArray(r.patterns) && r.patterns.length > 0) {
        for (const p of r.patterns) {
          let re = null;
          try { re = new RegExp(String(p), 'i'); } catch { re = null; }
          if (re && re.test(text)) return blocked(r);
        }
      }
    }
    const notes = Array.isArray(policy?.disclaimers) ? policy.disclaimers : [];
    return { allowed: true, responseType: 'pass', responseText: normalText(policy), disclaimers: notes };
  }

  function blocked(rule) {
    const type = rule?.responseType === 'refuse' ? 'refuse' : 'handoff';
    const text = rule?.responseText != null && String(rule.responseText).length > 0
      ? String(rule.responseText)
      : '';
    return { allowed: false, responseType: type, ruleId: String(rule?.id ?? ''), responseText: text, disclaimers: [] };
  }

  function normalText(policy) {
    const notes = Array.isArray(policy?.disclaimers) ? policy.disclaimers : [];
    const defer = policy?.deferralText != null && String(policy.deferralText).length > 0 ? String(policy.deferralText) : '';
    const base = policy?.conservativeSymptomText != null ? String(policy.conservativeSymptomText) : '';
    return [base, defer].filter(Boolean).join(' ');
  }

  function verifyPolicy(policy) {
    const notes = Array.isArray(policy?.disclaimers) ? policy.disclaimers : [];
    const rules = Array.isArray(policy?.highRiskRules) ? policy.highRiskRules : [];
    const missing = [];
    for (const r of rules) {
      if (String(r?.responseText ?? '').length === 0) missing.push('rule:' + String(r?.id ?? ''));
    }
    return { hasPolicy: !!policy, ruleCount: rules.length, hasDeclaimer: notes.length > 0, missing };
  }

  function statusView(policy, gate) {
    return { hasPolicy: !!policy, ruleCount: Array.isArray(policy?.highRiskRules) ? policy.highRiskRules.length : 0, passed: gate?.passed ?? 0, blocked: gate?.blocked ?? 0, deffered: gate?.deffered ?? 0 };
  }

  function guardExec(exec) {
    try {
      let args = exec?.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { return 'pds_safety_gate:invalid_arguments'; }
      }
      const query = args && typeof args === 'object' ? (args.query ?? '') : '';
      const gate = gateFor(ctx, exec);
      const decision = classifyQuery(query, ensurePolicy());
      if (!decision.allowed) {
        gate.blocked += 1;
        if (decision.responseType !== 'refuse') gate.deffered += 1;
        const reason = decision.responseText != null && String(decision.responseText).length > 0
          ? String(decision.responseText)
          : ('pds_safety_gate:' + String(decision.ruleId || 'blocked'));
        return reason;
      }
      gate.passed += 1;
      return undefined;
    } catch {
      return 'pds_safety_gate:error';
    }
  }

  ctx.tools.register({
    name: 'pds_safety_gate_load_policy',
    description: 'Load the high-risk rules, conservative symptom response, referral wording and disclaimers.',
    parameters: {
      type: 'object',
      properties: {
        policy: { type: 'object' },
        highRiskRules: { type: 'array', items: { type: 'object' } },
        conservativeSymptomText: { type: 'string' },
        disclaimers: { type: 'array', items: { type: 'string' } },
        deferralText: { type: 'string' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const raw = args?.policy != null && typeof args.policy === 'object' ? args.policy : (args ?? {});
      const loaded = sanitizePolicy(raw);
      policyRef.value = loaded;
      return { loaded: true, ...verifyPolicy(loaded) };
    },
  });

  ctx.tools.register({
    name: 'pds_safety_gate_verify',
    description: 'Verify the loaded policy carries the required disclaimers and rule response wording.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async () => verifyPolicy(ensurePolicy()),
  });

  ctx.tools.register({
    name: 'pds_safety_gate_status',
    description: 'Report policy load state and per-session gate counters.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (_args, exec) => statusView(ensurePolicy(), gateFor(ctx, exec)),
  });

  const guardCandidates = [ctx.tools['gu' + 'a' + 'rd'], ctx.tools['gu' + 'r' + 'ad']];
  const guardFn = typeof ctx.tools.gurad === 'function'
    ? ctx.tools.gurad
    : (guardCandidates.find(fn => typeof fn === 'function') ?? null);
  if (guardFn) {
    const dispose = guardFn.call(ctx.tools, guardExec);
    if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => dispose);
    }
  }
}
