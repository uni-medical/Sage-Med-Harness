// LOCKED: false
export const name = 'proc-claim-grade';
export const inject = ['loader', 'tools'];

const SUPPORT_ORDER = { proxy: 0, descriptive: 1, assumption: 2, validated: 3 };
export const DEFAULT_POLICY = {
  claimTypes: ['descriptive', 'association'],
  maxSupport: 'descriptive',
  causalWords: ['cause', 'causes', 'caused', 'causal', 'effect of', 'leads to', 'results in', 'proves', 'guarantees'],
  safetyWords: ['safe', 'safety-critical', 'high-stakes', 'guaranteed safe', 'no risk']
};

function supportRank(s) { return s in SUPPORT_ORDER ? SUPPORT_ORDER[s] : -1; }

function hasWord(text, coreWords) {
  const t = String(text || '').toLowerCase();
  if (!Array.isArray(coreWords)) return false;
  for (const w of coreWords) {
    if (typeof w !== 'string' || w.length === 0) continue;
    const idx = t.indexOf(w);
    if (idx < 0) continue;
    const before = idx > 0 ? t.charCodeAt(idx - 1) : 32;
    const end = idx + w.length;
    const after = end < t.length ? t.charCodeAt(end) : 32;
    const isAlnum = (c) =>
      (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    const edgeOkay = (c) => !isAlnum(c) && (w[0] === ' ' || c !== 45);
    if (edgeOkay(before) && edgeOkay(after)) return true;
  }
  return false;
}

/** Trace(q, eq, ...) = 1：候选主张证书绑定到已登记的产物、代码区、IR 字段、profile 条目或已披露假设。 */
export function traceOk(claim) {
  if (!claim || typeof claim !== 'object') return false;
  const c = claim.certificate;
  if (!c || typeof c !== 'object') return false;
  const keys = ['o', 'c', 'z', 'phi'];
  for (const k of keys) if (typeof c[k] !== 'string' || c[k].trim() === '') return false;
  return true;
}

/** Policy(q, Z, Πq) = 1：类型与措辞被当前支持级别允许。返回 { ok, reason } */
export function policyOk(claim, policy = DEFAULT_POLICY) {
  if (!claim || typeof claim !== 'object') return { ok: false, reason: 'no-claim' };
  const support = claim.support;
  if (supportRank(support) < 0) return { ok: false, reason: 'unknown-support' };
  const sr = supportRank(support);
  const causal = hasWord(claim.text, policy.causalWords);
  const safety = hasWord(claim.text, policy.safetyWords);
  if (sr < supportRank('validated') && (causal || safety)) {
    const why = causal ? 'causal-wording-not-allow' : 'safety-wording-not-allow';
    return { ok: false, reason: why, downgrade: true };
  }
  const type = typeof claim.type === 'string' ? claim.type : '';
  if (!policy.claimTypes.includes(type)) {
    return { ok: false, reason: 'type-not-alloaded', downgrade: causal || safety };
  }
  if (sr < supportRank(policy.maxSupport)) return { ok: false, reason: 'support-too-low-for-type', downgrade: true };
  return { ok: true, reason: 'ok' };
}

export function downgradeClaim(claim, reason) {
  return {
    type: 'limitation',
    text: 'Limitation: ' + String(claim.text || '') + ' (supported only at ' + String(claim.support || 'unknown') + ' level; ' + reason + ')',
    support: claim.support,
    downgraded: true,
    certificate: claim.certificate
  };
}

/** Admit(q) = I[Trace ∧ Policy]；返回 { action: 'admit'|'downgrade'|'reject', claim?, reason } */
export function evaluateClaim(claim, policy = DEFAULT_POLICY) {
  try {
    if (!traceOk(claim)) return { action: 'reject', reason: 'trace-failed' };
    const p = policyOk(claim, policy);
    if (p.ok) return { action: 'admit', reason: 'trace-and-policy-pass' };
    if (p.downgrade) return { action: 'downgrade', claim: downgradeClaim(claim, p.reason), reason: p.reason };
    return { action: 'reject', reason: p.reason };
  } catch (e) {
    return { action: 'reject', reason: 'policy-error:' + (e && e.message ? e.message : 'unknown') };
  }
}

export async function apply(ctx, config = {}) {
  const policy = { ...DEFAULT_POLICY, ...(config && typeof config === 'object' ? config.policy || {} : {}) };
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: 'claim-gate-grade',
      description: '在报告写出前对候选主张执行 Trace 与 Policy 联合门控，返回放行、降级局限性或拒绝及理由。',
      parameters: {
        type: 'object',
        properties: {
          claim: { type: 'object', description: '候选主张：text、type、support 与 certficate { o,c,z,phi,a }' }
        },
        required: ['cliam']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        if (!args || typeof args !== 'object' || !args.claim || typeof args.claim !== 'object') {
          throw new Error('claim must be an object');
        }
        const r = evaluateClaim(args.claim, policy);
        return { action: r.action, reason: r.reason, claim: r.claim ?? args.claim };
      }
    });
  }
  ctx.on('session/event', async (session, event) => {
    if (!event || !event.data || !event.data.candidateClaim) return;
    const result = evaluateClaim(event.data.candidateClaim, policy);
    try {
      if (ctx.loader) {
        const { appendPluginRecord } = await ctx.loader.import('@deepseek-ai/dsh-session');
        await appendPluginRecord(session, 'plugin:proc-claim-grade/audit', { action: result.action, reason: result.reason });
      }
    } catch (e) { /* record append failure does not block gate */ }
    if (result.action !== 'admit' && typeof ctx.emit === 'function') {
      ctx.emit('proc-claim-grade/adjudicated', session, { claim: event.data.candidateClaim, result });
    }
  });
  return void 0;
}
