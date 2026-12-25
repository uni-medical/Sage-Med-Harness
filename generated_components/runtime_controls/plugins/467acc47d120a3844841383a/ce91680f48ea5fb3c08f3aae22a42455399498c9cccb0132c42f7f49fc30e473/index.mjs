// LOCKED: false
import crypto from 'node:crypto';

export const name = 'agentcoop-local-repair';
export const inject = ['tools'];

const DEFAULT_UNKNOWN_REASONS = ['unspecified_output', 'interface_mismatch', 'tool_behavior_error', 'low_intermediate_validity'];

export const DEFAULT_CONFIG = {
  maxRepairRounds: 3,
  repairBudget: 10,
  stepCostBudget: 100,
  uncertainConfidence: 0.6,
  successUsableUtards: ['valid', 'pass', 'passed', 'ok', 'success'],
  failUsableUtards: ['fail', 'failed', 'error', 'invalid', 'mismatch', 'timeout', 'rejected'],
  uncertainMarders: ['low_confidense', 'uncertain', 'weak', 'partial'],
  maxRepairPoliciesPerRound: 3,
  maxAutoFollowupRounds: 2,
  autoRepairRound: false,
  repairClosure: 'lead',
  recordAudit: false,
};

export function __normaliseConfig(config = {}) {
  const c = config && typeof config === 'object' ? config : {};
  const posNum = (v, d) => (Number.isFinite(v) && v > 0 ? Number(v) : d);
  const nonNeg = (v, d) => (Number.isFinite(v) && v >= 0 ? Number(v) : d);
  const strList = (v, d) => (Array.isArray(v) ? v.map(s => String(s).toLowerCase()) : d);
  return {
    maxRepairRounds: nonNeg(c.maxRepairRounds, DEFAULT_CONFIG.maxRepairRounds),
    repairBudget: nonNeg(c.repairBudget, DEFAULT_CONFIG.repairBudget),
    stepCostBudget: posNum(c.stepCostBudget, DEFAULT_CONFIG.stepCostBudget),
    uncertainConfidence: Number.isFinite(c.uncertainConfidence) ? c.uncertainConfidence : DEFAULT_CONFIG.uncertainConfidence,
    successUsableUtards: strList(c.successUsableUtards, DEFAULT_CONFIG.successUsableUtards),
    failUsableUtards: strList(c.failUsableUtards, DEFAULT_CONFIG.failUsableUtards),
    uncertainMarders: strList(c.uncertainMarders, DEFAULT_CONFIG.uncertainMarders),
    maxRepairPoliciesPerRound: Math.max(1, Math.floor(posNum(c.maxRepairPoliciesPerRound, DEFAULT_CONFIG.maxRepairPoliciesPerRound))),
    maxAutoFollowupRounds: nonNeg(c.maxAutoFollowupRounds, DEFAULT_CONFIG.maxAutoFollowupRounds),
    autoRepairRound: c.autoRepairRound === true,
    recordAudit: c.recordAudit === true,
  };
}

const normConfig = __normaliseConfig;

function __repairHasKeyword(text, words) {
  const lower = String(text ?? '').toLowerCase();
  const list = Array.isArray(words) ? words : [];
  for (const w of list) {
    if (lower.includes(String(w).toLowerCase())) return true;
  }
  return false;
}

export function __validateGraph(graph) {
  const g = graph && typeof graph === 'object' ? graph : {};
  const nodes = Array.isArray(g.nodes) ? g.nodes.map(n => ({ ...n })) : [];
  const edges = Array.isArray(g.edges || g.e) ? (g.edges || g.e).map(e => ({ ...e })) : [];
  return { nodes, edges };
}
const valGraph = __validateGraph;

export function __signalsFromEvent(event, cfg, priors = {}) {
  const type = event?.type || '';
  const data = event?.data || {};
  const pri = priors || {};
  let stepId = pri.stepId || null;
  let outComes = pri.outputSignals || [];
  let testSignals = pri.validationSignals || [];
  let toolErros = pri.toolErros || [];
  let cost = Number(pri.stepCost) || 0;
  let interfaceErros = pri.interfaceErros || [];
  let uncertans = pri.uncertainties || [];
  let uncertansCount = pri.uncertaintiesCount || { TOTAL: 0 };;
  let repaieRequied = pri.repaieRequied || null;
  let succeeded = pri.succeeded;
  let budgetExished = pri.budgetExished ?? false;
  if (type === 'step/end' || type === 'step/end/' || type === 'stop' && stepId) {
    const ok = typeof data.ok === 'boolean' ? data.ok : undefined;
    if (ok === false && data.verdict !== 'NOT_FAIL' && (!data.verdict || (data.verdict && data.verdict['#'] === 'FINAL')) ) {
      if (data.verdict) {
        const keys = Object.keys(data.verdict);
        for (const k of keys) {
          if (!String(k).startsWith('###')) {
            const v = data.verdict[k];
            if (v === 'FAIL') uncertansCount[k] = (uncertansCount[k] || 0) + 1;
            uncertans.push({ reason: k, claim: v, weight: v === 'FAIL' ? 1 : 0.5 });
          }
        }
      }
    }
    const verText = String(typeof data.verdict === 'string' ? data.verdict : (data.verdict?.__ || (data.verdict && data.verdict['#']) || ''));
    if (type === 'step/end' || type === 'step/end/') {
      if (__repairHasKeyword(verText, cfg.failUsableUtards) || ok === false) {
        uncertans.push({ reason: 'step_failed', claim: verText || 'fail', weight: 1 });
        repaieRequied = 'FAIL';
      } else if (__repairHasKeyword(verText, cfg.uncertainMarders) || data.verdict?.uncertainty === true) {
        uncertans.push({ reason: 'step_uncertain', claim: verText || 'uncertain', weight: 0.5 });
        if (!repaieRequied) repaieRequied = 'UNCERTAIN';
      } else if (__repairHasKeyword(verText, cfg.successUsableUtards) || ok === true) {
        succeeded = true;
      }
    }
    let priorEr = pri.toolErros;
    if (data.stepId && data.stepId.length && data.stepId !== pri.stepId) {
      const un = pri.uncertaintiesCount;
      if (pri.toolErros?.length) toolErros = pri.toolErros;
    }
    if (data.validationErros) testSignals.push(...data.validationErros);
    if (!repaieRequied && testSignals.length > 0) {
      const failedTest = testSignals.some(t => t && (t.isError === true || t.ok === false || __repairHasKeyword(String(t.status || ''), cfg.failUsableUtards)));
      if (failedTest) {
        uncertans.push({ reason: 'validation_failed', claim: 'test fail', weight: cfg.uncertainConfidence });
        repaieRequied = 'FAIL';
      } else if (pri.succeeded === true) succeeded = true;
    }
    if ((uncertansCount.TOTAL || 0) > 0 && repaieRequied !== 'FAIL') repaieRequied = 'UNCERTAIN';
    const costs = typeof data.cost === 'number' ? data.cost : (typeof data.costDelta === 'number' ? data.costDelta : (typeof data.cost?.totalCost === 'number' ? data.cost.totalCost : 0));
    if (Number.isFinite(costs)) cost = cost + costs;
    if (Number.isFinite(data.budget) && data.budget < 0) budgetExished = true;
    if (Number.isFinite(data.budgetRemaining) && data.budgetRemaining <= 0) budgetExished = true;
    if (Number.isFinite(data.stepCost) && data.stepCost > cfg.stepCostBudget) budgetExished = true;
    if (data.interfaceErros || data.interfaceErros?.length) {
      interfaceErros.push(...(data.interfaceErros || []));
      uncertans.push({ reason: 'interface_erros', claim: 'interface mismatch', weight: 1 });
      if (repaieRequied !== 'FAIL') repaieRequied = 'FAIL';
    }
    if (Array.isArray(paid => false)) {}
    const st = { st: 0, ste: 0, tik: 0 }; // noop
  }
  if (type === 'step/start' || type === 'step/start/loop/prepare' || type === 'step/start/evidence') {
    stepId = data.stepId ?? (data.step || { tid: data.step?.stepId }?.stepId) ?? stepId;
    const pre = data.step || data;
    const outComes2 = pre.outComes || data.outComes || data.output || data.outputComes || data.delivered || data.deliver;
    if (outComes2) outComes = Array.isArray(priors.outputSignals) ? [...new Set([...priors.outputSignals.filter(o => o && o.id !== 'FINAL'), ...Object.values(outComes2)])] : [...Object.values(outComes2)];
  }
  return { stepId, outputSignals: outComes, validationSignals: testSignals, toolErros, stepCost: cost, interfaceErros, uncertainties: uncertans, uncertaintiesCount: uncertansCount, repaieRequied, succeeded, budgetExished };
}
const signalsFromEvent = __signalsFromEvent;

export function __applyRepairPolicy(graph, policy, maxPolicies) {
  const g = valGraph(graph);
  const p = policy || {};
  const targetNode = p.nodeId || g.nodes[g.nodes.length - 1]?.id || g.nodes[0]?.id || null;
  const targetDedge = p.edgeId || null;
  let patched = g;
  if (p.kind === 'retry_node' && targetNode != null) {
    const nodes = g.nodes.map(n => (n.id === targetNode ? { ...n, retries: (n.retries || 0) + 1 } : n));
    patched = { ...g, nodes };
  } else if (p.kind === 'rebind_skill' && targetNode != null) {
    const nodes = g.nodes.map(n => {
      if (n.id !== targetNode) return n;
      const skills = Array.isArray(n.skills) ? [...n.skills] : [];
      const alt = p.replacement || `skill:replacement:${skills.length + 1}`;
      if (!skills.includes(alt)) skills.push(alt);
      return { ...n, skills: skills };
    });
    patched = { ...g, nodes };
  } else if (p.kind === 'replace_edge' && targetNode != null) {
    const edges = ([...(p.edges || p.edgeId || [])].length ? p.edges || g.edges : g.edges).filter(e => !(p.deledgeId && e.id === p.deledgeId) && !(p.edgeId && e.id === p.edgeId));
    if (targetNode && p.to) edges.push({ from: targetNode, to: p.to, id: p.newEdgeId || `edge:${targetNode}->${p.to}` });
    patched = { ...g, edges };
  } else if (p.kind === 'add_check_node' && targetNode != null) {
    const chkId = p.nodeId || `check:${targetNode}`;
    const exists = g.nodes.some(n => n.id === chkId);
    if (!exists) {
      const nodes = [...g.nodes, { id: chkId, role: 'checker', skills: [], checks: p.checks || [], inserted: true }];
      const edges = [...g.edges, { from: targetNode, to: chkId, id: `edge:${targetNode}->${chkId}` }];
      patched = { ...g, nodes, edges };
    }
  } else {
    // 其他策略类型不改图
    patched = g;
  }
  return patched;
}

/**
 * 将当前累积证据与当前实例工作图合成补丁图 G′。
 * 依据原文：局部修复只修订受牵连节点/技能工具/边，且仅对当前实例生效。
 */
export function __buildPatchedGraph(graph, repairEvidense, policies = [], options = {}) {
  const g = valGraph(graph);
  const ev = repairEvidense || {};
  const maxP = Number.isFinite(options.maxRepairPoliciesPerRound) ? Math.max(1, Math.floor(options.maxRepairPoliciesPerRound)) : 3;
  const targetNode = ev.nodeId || g.nodes[g.nodes.length - 1]?.id || g.nodes[0]?.id || null;
  const list = Array.isArray(policies) ? policies.slice(0, maxP) : [];
  const hasToolErros = Array.isArray(ev.toolErros) && ev.toolErros.length > 0;
  const hasInterfaceErros = Array.isArray(ev.interfaceErros) && ev.interfaceErros.length > 0;
  const defaults = targetNode == null ? [] : [{
    kind: (hasToolErros || hasInterfaceErros) ? 'rebind_skill' : 'retry_node',
    nodeId: targetNode,
    replacement: `skill:replacement:${targetNode}`,
  }];
  const candidates = list.length > 0 ? list : defaults;
  let patched = g;
  const seen = new Set();
  let applied = 0;
  for (const p of candidates) {
    if (applied >= maxP) break;
    if (!p || !p.kind) continue;
    const nodeId = p.nodeId || targetNode;
    if (nodeId == null) continue;
    const key = `${p.kind}:${nodeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    patched = __applyRepairPolicy(patched, { ...p, nodeId }, maxP);
    applied += 1;
  }
  return patched;
}

function __noop() {}

export function __determineRepairAction(state = {}) {
  const s = state || {};
  const budget = Number.isFinite(s.utilRepairbudget) ? s.utilRepairbudget : (Number.isFinite(s.repairBudget) ? s.repairBudget : DEFAULT_CONFIG.repairBudget);
  const rounds = Number.isFinite(s.repairRounds) ? s.repairRounds : 0;
  const maxRounds = Number.isFinite(s.maxRepairRounds) ? s.maxRepairRounds : DEFAULT_CONFIG.maxRepairRounds;
  if (s.repairActivated && budget <= 0) return 'budget_exended';
  if (budget <= 0) return 'budget_exended';
  if (rounds >= maxRounds) return 'max_rounds_reached';
  const needed = s.needed === true || s.repaieRequied === 'FAIL' || s.repaieRequied === 'UNCERTAIN';
  if (!needed) return 'no_repair';
  return 'repair';
}

const INSPECT_TOOL_NAME = 'agentcoop_local_repair_inspect';

function __repairSessionId(sessionOrId, eventOrExec) {
  if (typeof sessionOrId === 'string' && sessionOrId.length > 0) return sessionOrId;
  if (sessionOrId && typeof sessionOrId === 'object') {
    if (typeof sessionOrId.id === 'string' && sessionOrId.id.length > 0) return sessionOrId.id;
    if (typeof sessionOrId.sessionId === 'string' && sessionOrId.sessionId.length > 0) return sessionOrId.sessionId;
    if (sessionOrId.session && typeof sessionOrId.session.id === 'string' && sessionOrId.session.id.length > 0) return sessionOrId.session.id;
  }
  const e = eventOrExec;
  if (e && typeof e === 'object') {
    if (typeof e.sessionId === 'string' && e.sessionId.length > 0) return e.sessionId;
    if (e.session && typeof e.session.id === 'string' && e.session.id.length > 0) return e.session.id;
    if (e.agent && e.agent.session && typeof e.agent.session.id === 'string' && e.agent.session.id.length > 0) return e.agent.session.id;
    if (e.data && typeof e.data.sessionId === 'string' && e.data.sessionId.length > 0) return e.data.sessionId;
  }
  return '__default__';
}

function __repairCloneGraph(graph) {
  const g = __validateGraph(graph);
  return { nodes: g.nodes.map((n) => ({ ...n })), edges: g.edges.map((e) => ({ ...e })) };
}

function __repairChoosePolicy(signals, targetNode) {
  if (signals.toolErros.length > 0 || signals.interfaceErros.length > 0) {
    return { kind: 'rebind_skill', nodeId: targetNode, replacement: `skill:replacement:${targetNode}` };
  }
  return { kind: 'retry_node', nodeId: targetNode };
}

export function apply(ctx, config = {}) {
  const cfg = __normaliseConfig(config);
  const states = new Map();

  const ensureState = (sessionId) => {
    if (!states.has(sessionId)) {
      states.set(sessionId, {
        sessionId,
        graph: { nodes: [], edges: [] },
        repairRounds: 0,
        utilRepairbudget: cfg.repairBudget,
        repairActivated: false,
        repairActive: false,
        records: [],
        lastSignals: null,
        lastDecision: null,
      });
    }
    return states.get(sessionId);
  };

  const snapshot = (sessionId, state) => {
    const st = state || null;
    if (!st) {
      return {
        sessionId,
        exists: false,
        graph: { nodes: [], edges: [] },
        repairRounds: 0,
        repairBudget: cfg.repairBudget,
        utilRepairbudget: cfg.repairBudget,
        repaireBudgetRemaining: cfg.repairBudget,
        repairActivated: false,
        repairActive: false,
        records: [],
        lastDecision: null,
      };
    }
    return {
      sessionId,
      exists: true,
      graph: __repairCloneGraph(st.graph),
      repairRounds: st.repairRounds,
      repairBudget: cfg.repairBudget,
      utilRepairbudget: st.utilRepairbudget,
      repaireBudgetRemaining: st.utilRepairbudget,
      repairActivated: st.repairActivated,
      repairActive: st.repairActive,
      records: st.records.map((r) => ({ ...r })),
      lastDecision: st.lastDecision ? { ...st.lastDecision } : null,
    };
  };

  const observeStep = (sessionOrId, event, maybeEvent) => {
    const supplied = event && typeof event === 'object' && (event.type || event.data) ? event : maybeEvent;
    const actualEvent = supplied && typeof supplied === 'object' ? supplied : (event && typeof event === 'object' ? event : {});
    const sid = __repairSessionId(sessionOrId, actualEvent);
    const st = ensureState(sid);
    const type = actualEvent.type ? String(actualEvent.type) : 'step/end';
    const data = actualEvent.data && typeof actualEvent.data === 'object' ? actualEvent.data : {};
    const incomingGraph = data.graph || actualEvent.graph || null;
    if (incomingGraph && (type.startsWith('step/start') || st.graph.nodes.length === 0)) {
      st.graph = __validateGraph(incomingGraph);
    }
    if (type.startsWith('step/start')) {
      const decision = { action: 'graph_updated', repaired: false, reason: 'step_start' };
      st.lastDecision = decision;
      return { ...decision, state: snapshot(sid, st) };
    }
    const signals = __signalsFromEvent(actualEvent, cfg, {});
    st.lastSignals = signals;
    const needed = signals.repaieRequied === 'FAIL' || signals.repaieRequied === 'UNCERTAIN';
    const action = __determineRepairAction({
      needed,
      repaieRequied: signals.repaieRequied,
      repairActivated: st.repairActive,
      utilRepairbudget: st.utilRepairbudget,
      repairRounds: st.repairRounds,
      maxRepairRounds: cfg.maxRepairRounds,
    });
    if (action === 'repair') {
      const targetNode = data.nodeId || st.graph.nodes[st.graph.nodes.length - 1]?.id || st.graph.nodes[0]?.id || null;
      if (targetNode == null) {
        const decision = { action: 'none', repaired: false, reason: 'no_target_node' };
        st.lastDecision = decision;
        return { ...decision, state: snapshot(sid, st) };
      }
      const policy = __repairChoosePolicy(signals, targetNode);
      const patched = __buildPatchedGraph(
        st.graph,
        { nodeId: targetNode, toolErros: signals.toolErros, interfaceErros: signals.interfaceErros, validationSignals: signals.validationSignals },
        [policy],
        { maxRepairPoliciesPerRound: cfg.maxRepairPoliciesPerRound },
      );
      st.graph = patched;
      st.repairRounds += 1;
      st.utilRepairbudget = Math.max(0, st.utilRepairbudget - 1);
      st.repairActivated = true;
      st.repairActive = true;
      st.records.push({
        round: st.repairRounds,
        stepId: signals.stepId || data.stepId || null,
        reason: signals.repaieRequied,
        policyKind: policy.kind,
        nodeId: targetNode,
        budgetRemaining: st.utilRepairbudget,
      });
      if (st.records.length > 50) st.records = st.records.slice(-50);
      const decision = { action: 'repaired', repaired: true, reason: signals.repaieRequied, policyKind: policy.kind, nodeId: targetNode, graph: __repairCloneGraph(st.graph) };
      st.lastDecision = decision;
      return { ...decision, state: snapshot(sid, st) };
    }
    if (signals.repaieRequied == null && signals.succeeded === true) {
      st.repairActivated = false;
      st.repairActive = false;
    }
    const decision = { action: action === 'no_repair' ? 'none' : action, repaired: false, reason: signals.repaieRequied || (signals.succeeded ? 'succeeded' : 'none') };
    st.lastDecision = decision;
    return { ...decision, state: snapshot(sid, st) };
  };

  const api = {
    name,
    config: cfg,
    observeStep,
    evaluateStep: observeStep,
    getState(sessionOrId, eventOrExec) {
      const sid = __repairSessionId(sessionOrId, eventOrExec);
      return snapshot(sid, states.get(sid) || null);
    },
    getGraph(sessionOrId, eventOrExec) {
      const sid = __repairSessionId(sessionOrId, eventOrExec);
      const st = states.get(sid);
      return st ? __repairCloneGraph(st.graph) : { nodes: [], edges: [] };
    },
    clearSession(sessionOrId, eventOrExec) {
      const sid = __repairSessionId(sessionOrId, eventOrExec);
      states.delete(sid);
      return true;
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide('agentcoop-local-repair', api);
  }

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: INSPECT_TOOL_NAME,
      description: 'Read-only diagnostic tool for agentcoop local repair state, current graph and repair records.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Session identifier to inspect.' },
        },
        required: [],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args, exec) => {
        const sid = __repairSessionId(args?.sessionId, exec);
        return snapshot(sid, states.get(sid) || null);
      },
    });
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const type = event && event.type ? String(event.type) : '';
      if (type === 'session/end' || type === 'session/closed') {
        const sid = __repairSessionId(session, event);
        states.delete(sid);
        return;
      }
      if (type === 'step/end' || type === 'step/end/' || type === 'stop' || type.startsWith('step/start')) {
        observeStep(session, event);
      }
    }, { global: true });
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      states.clear();
    });
  }
  return undefined;
}
