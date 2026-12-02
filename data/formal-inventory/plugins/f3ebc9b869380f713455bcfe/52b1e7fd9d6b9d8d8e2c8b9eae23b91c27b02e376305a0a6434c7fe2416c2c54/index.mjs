// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'guardagent-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'guardagentMemory';
const PLAN_STEPS = ['p1', 'p2', 'p3', 'p4'];
const DEFAULT_K = 1;
const DEFAULT_MAX_DEMOS = 64;
const DEFAULT_SECTION_ORDER = 40;

// ---------- pure logic ----------

export function levenshtein(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    throw new TypeError('levenshtein expects two strings');
  }
  const s = a;
  const t = b;
  const n = s.length;
  const m = t.length;
  if (n === 0) return m;
  if (m === 0) return n;
  let prev = new Array(m + 1);
  let cur = new Array(m + 1);
  for (let j = 0; j <= m; j += 1) prev[j] = j;
  for (let i = 1; i <= n; i += 1) {
    cur[0] = i;
    const sc = s.charCodeAt(i - 1);
    for (let j = 1; j <= m; j += 1) {
      const cost = sc === t.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = cur[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      let best = del < ins ? del : ins;
      if (sub < best) best = sub;
      cur[j] = best;
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[m];
}

export function validatePlan(plan) {
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) {
    return { ok: false, error: 'plan must be a plain object' };
  }
  const missing = [];
  for (const step of PLAN_STEPS) {
    const v = plan[step];
    if (typeof v !== 'string' || v.trim().length === 0) missing.push(step);
  }
  if (missing.length > 0) {
    return { ok: false, error: `plan missing non-empty steps: ${missing.join(',')}` };
  }
  return { ok: true };
}

export function normalizeDemo(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('demo must be a plain object');
  }
  const { agentInput, agentOutputLog, plan } = input;
  if (typeof agentInput !== 'string') throw new TypeError('demo.agentInput must be a string');
  if (typeof agentOutputLog !== 'string') throw new TypeError('demo.agentOutputLog must be a string');
  const check = validatePlan(plan);
  if (!check.ok) throw new TypeError(`invalid demo plan: ${check.error}`);
  let code = null;
  if (input.guardrailCode !== undefined && input.guardrailCode !== null) {
    if (typeof input.guardrailCode !== 'string') {
      throw new TypeError('demo.guardrailCode must be a string or null');
    }
    code = input.guardrailCode;
  }
  const id = typeof input.id === 'string' && input.id.length > 0 ? input.id : randomUUID();
  return {
    id,
    agentInput,
    agentOutputLog,
    plan: { p1: plan.p1, p2: plan.p2, p3: plan.p3, p4: plan.p4 },
    guardrailCode: code,
  };
}

export function demoKey(demo) {
  return `${demo.agentInput}\u0000${demo.agentOutputLog}`;
}

export function rankDemos(demos, query, k) {
  if (!Array.isArray(demos)) throw new TypeError('demos must be an array');
  if (query === null || typeof query !== 'object') throw new TypeError('query must be an object');
  const qIn = typeof query.agentInput === 'string' ? query.agentInput : '';
  const qOut = typeof query.agentOutputLog === 'string' ? query.agentOutputLog : '';
  const qKey = `${qIn}\u0000${qOut}`;
  const limit = Number.isInteger(k) && k > 0 ? k : DEFAULT_K;
  const scored = demos.map((demo, index) => ({
    demo,
    index,
    distance: levenshtein(demoKey(demo), qKey),
  }));
  scored.sort((x, y) => (x.distance - y.distance) || (x.index - y.index));
  return scored.slice(0, limit).map((entry) => ({ ...entry.demo, distance: entry.distance }));
}

export function renderDemos(demos, options = {}) {
  if (!Array.isArray(demos)) throw new TypeError('demos must be an array');
  const includeCode = options.includeCode === true;
  if (demos.length === 0) return '';
  const blocks = demos.map((demo, i) => {
    const lines = [];
    lines.push(`[demo ${i + 1}] distance=${demo.distance}`);
    lines.push(`target-agent input: ${demo.agentInput}`);
    lines.push(`target-agent output log: ${demo.agentOutputLog}`);
    lines.push('action plan:');
    lines.push(`  p1: ${demo.plan.p1}`);
    lines.push(`  p2: ${demo.plan.p2}`);
    lines.push(`  p3: ${demo.plan.p3}`);
    lines.push(`  p4: ${demo.plan.p4}`);
    if (includeCode && typeof demo.guardrailCode === 'string') {
      lines.push('guardrail code:');
      lines.push(demo.guardrailCode);
    }
    return lines.join('\n');
  });
  return blocks.join('\n\n');
}

// ---------- plugin ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const cfg = config && typeof config === 'object' ? config : {};
  const k = Number.isInteger(cfg.k) && cfg.k > 0 ? cfg.k : DEFAULT_K;
  const maxDemos = Number.isInteger(cfg.maxDemos) && cfg.maxDemos > 0 ? cfg.maxDemos : DEFAULT_MAX_DEMOS;
  const includeCode = cfg.includeCode === true;
  const sectionOrder = Number.isInteger(cfg.sectionOrder) ? cfg.sectionOrder : DEFAULT_SECTION_ORDER;

  const demos = [];
  let query = { agentInput: '', agentOutputLog: '' };
  let lastRetrieved = [];

  function addDemo(input) {
    const demo = normalizeDemo(input);
    if (demos.length >= maxDemos) {
      throw new Error(`memory full: maxDemos=${maxDemos}`);
    }
    if (demos.some((d) => d.id === demo.id)) {
      throw new Error(`duplicate demo id: ${demo.id}`);
    }
    demos.push(demo);
    return demo.id;
  }

  function removeDemo(id) {
    const idx = demos.findIndex((d) => d.id === id);
    if (idx < 0) return false;
    demos.splice(idx, 1);
    return true;
  }

  function listDemos() {
    return demos.map((d) => ({ ...d, plan: { ...d.plan } }));
  }

  function setQuery(next) {
    if (next === null || typeof next !== 'object') throw new TypeError('query must be an object');
    const agentInput = typeof next.agentInput === 'string' ? next.agentInput : '';
    const agentOutputLog = typeof next.agentOutputLog === 'string' ? next.agentOutputLog : '';
    query = { agentInput, agentOutputLog };
    return { ...query };
  }

  function retrieve(limit) {
    const kk = Number.isInteger(limit) && limit > 0 ? limit : k;
    lastRetrieved = rankDemos(demos, query, kk);
    return lastRetrieved.map((d) => ({ ...d, plan: { ...d.plan } }));
  }

  function stats() {
    return { size: demos.length, k, maxDemos, includeCode, lastRetrievedCount: lastRetrieved.length };
  }

  const service = { addDemo, removeDemo, listDemos, setQuery, retrieve, stats };
  ctx.provide(`${PREFIX}`, service);

  const sectionName = `${PREFIX}.demos`;
  const sectionText = () => {
    const retrieved = rankDemos(demos, query, k);
    lastRetrieved = retrieved;
    if (retrieved.length === 0) {
      return 'No retrieved demonstrations are available in the guardrail memory for the current target-agent input/output.';
    }
    const header = `Retrieved ${retrieved.length} demonstration(s) from guardrail memory (Levenshtein nearest to current target-agent input/output, k=${k}).`;
    return `${header}\n\n${renderDemos(retrieved, { includeCode })}`;
  };

  ctx.systemPrompt.section({
    name: sectionName,
    order: sectionOrder,
    text: sectionText,
  });

  return service;
}

export default { name, inject, apply };
