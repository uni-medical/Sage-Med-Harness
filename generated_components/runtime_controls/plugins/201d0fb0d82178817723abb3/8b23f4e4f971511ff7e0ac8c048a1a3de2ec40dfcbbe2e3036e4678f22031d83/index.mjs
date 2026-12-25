// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medOrch';
export const inject = ['agents', 'tools', 'sessionQuery'];

// ---------- pure logic ----------
const clamp01 = (x) => Math.min(1, Math.max(0, x));

export function normalizeModalities(modalities) {
  if (!modalities || typeof modalities !== 'object' || Array.isArray(modalities)) return {};
  const out = {};
  for (const [k, v] of Object.entries(modalities)) {
    const key = String(k).trim();
    if (key) out[key] = Boolean(v);
  }
  return out;
}

export function hasModality(lc) {
  const l = normalizeModalities(lc);
  return Object.keys(l).some((k) => l[k]);
}

export function computeActive(modalities, tasks, mapping = {}, defaultEnabled = true) {
  const l = normalizeModalities(modalities);
  const ts = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t === 'object') : [];
  const map = mapping && typeof mapping === 'object' ? mapping : {};
  const active = [];
  const seen = new Set();
  for (const t of ts) {
    // 任务可能用 modalities 数组或单一 modality 字段
    const tm = Array.isArray(t.modalities) ? t.modalities : (t.modality ? [t.modality] : []);
    let declared = 0;
    let on = 0;
    const cands = new Set();
    const perMod = [];
    for (const m of tm) {
      if (Object.hasOwn(l, m)) {
        declared++;
        if (l[m]) {
          on++;
          perMod.push(m);
          const s = map[m];
          if (Array.isArray(s)) for (const x of s) if (typeof x === 'string' && x) cands.add(x);
        }
      }
    }
    // 无模态登记时拒绝盲目派发：任务涉及的模态一个都未登记则跳过
    if (declared === 0) continue;
    // 模态已登记但全为 false（无输入）同样不激活
    if (on === 0) continue;
    if (cands.size > 0) {
      for (const a of Array.from(cands).sort()) {
        const key = a + '|' + t.id;
        if (!seen.has(key)) { seen.add(key); active.push({ agent: a, taskId: t.id }); }
      }
    } else if (defaultEnabled) {
      for (const m of perMod) {
        const a = 'specialist:' + m;
        const key = a + '|' + t.id;
        if (!seen.has(key)) { seen.add(key); active.push({ agent: a, taskId: t.id }); }
      }
    }
  }
  return active;
}

export function computeWeights(findings) {
  const valid = findings.filter((f) => f && typeof f.confidence === 'number' && Number.isFinite(f.confidence) && f.confidence > 0 && f.confidence <= 1);
  if (valid.length === 0) return [];
  const logs = valid.map((f) => {
    const c = clamp01(f.confidence);
    const d = typeof f.conflict === 'number' && Number.isFinite(f.conflict) ? clamp01(f.conflict) : 0;
    return { logc: Math.log(c), logd: Math.log(1 - d) };
  });
  const max = Math.max.apply(Math, logs.map((v) => v.logc + v.logd));
  const w = logs.map((v) => Math.exp(v.logc + v.logd - max));
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / sum);
}

export function aggregateEvidence(findings) {
  const valid = findings.filter((f) => f && typeof f === 'object');
  const weights = computeWeights(valid);
  const evidence = valid.map((f, i) => ({ agent: f.agent ?? 'unknown', taskId: f.taskId ?? '', diagnosis: f.diagnosis ?? '', confidence: f.confidence ?? null, conflict: f.conflict ?? 0, weight: weights[i] ?? 0 }));
  const annotated = evidence.map((e) => '<' + JSON.stringify({ diagnosis: e.diagnosis, confidence: e.confidence, weight: Math.round(e.weight * 1e4) / 1e4 }) + '>').join(' ');
  const meanC = evidence.length ? evidence.reduce((a, e) => a + (Number.isFinite(e.confidence) ? e.confidence : 0), 0) / evidence.length : 0;
  const meanD = evidence.length ? evidence.reduce((a, e) => a + (Number.isFinite(e.conflict) ? e.conflict : 0), 0) / evidence.length : 0;
  return { evidence, annotated, fallbackUncertainty: Math.round(clamp01(1 - (0.5 * meanC + 0.5 * (1 - meanD))) * 1e4) / 1e4 };
}

export function decideRoute(uncertainty, thet) {
  if (typeof uncertainty !== 'number' || !Number.isFinite(uncertainty)) return { route: 'manual', escalated: true, replayFor: 'reject-evidence' };
  return uncertainty > thet ? { route: 'manual', escalated: true } : { route: 'auto', escalated: false };
}

// ---------- apply ----------
export function apply(ctx, config = {}) {
  const cfg = {
    thetHave: config?.thetaP ?? 0.4,
    maxAutoTurns: config?.maxAutoTurns ?? 3,
    defaultEnabled: config?.defaultEnabled ?? true,
    mapping: config?.mapping ?? {},
    evaluateUncertainty: typeof config?.evaluateUncertainty === 'function' ? config.evaluateUncertainty : null
  };

  // 会话级状态，按 sessionId 隔离
  const sessions = new Map();
  const getState = (sessionId) => {
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, {
        modalities: {},
        tasks: [],
        findings: [],
        active: [],
        history: [],
        autoTurns: 0
      });
    }
    return sessions.get(sessionId);
  };
  const resolveSessionId = (exec) => exec?.agent?.session?.id ?? exec?.agent?.id ?? null;

  const beginTool = {
    name: 'medOrchBegin',
    description: '登记本会话的模态注册表 L(C) 与任务列表 D(C)，计算激活子代理集 Aactive=φ(L(C),D(C))。',
    parameters: {
      type: 'object',
      properties: {
        modalities: { type: 'object', description: '模态注册表，如 { echo: true, ecg: true }' },
        tasks: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, modalities: { type: 'array', items: { type: 'string' } } }, required: ['id'] } }
      },
      required: ['modalities', 'tasks']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sessionId = resolveSessionId(exec);
      if (!sessionId) return { accepted: false, reason: 'no-session', active: [] };
      const st = getState(sessionId);
      st.modalities = normalizeModalities(args.modalities);
      st.tasks = Array.isArray(args.tasks) ? args.tasks : [];
      st.findings = [];
      st.history.push({ t: Date.now(), role: 'user', message: 'begin' });
      if (!hasModality(st.modalities)) {
        return { accepted: true, active: [], skipped: 'no-modality-registered' };
      }
      st.active = computeActive(st.modalities, st.tasks, cfg.mapping, cfg.defaultEnabled);
      return { accepted: true, active: st.active };
    }
  };

  const resultTool = {
    name: 'medOrchRegisterResult',
    description: '登记一个专科子代理的标准输出（发现 + 置信度 c∈[0,1]）。',
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string' },
        taskId: { type: 'string' },
        diagnosis: { type: 'string' },
        confidence: { type: 'number', minimum: 0, maximum: 1 }
      },
      required: ['agent', 'diagnosis', 'confidence']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sessionId = resolveSessionId(exec);
      if (!sessionId) return { accepted: false, reason: 'no-session' };
      const st = getState(sessionId);
      if (!hasModality(st.modalities)) return { accepted: false, reason: 'no-modality-registered' };
      st.findings.push({ agent: args.agent, taskId: args.taskId ?? '', diagnose: args.diagnosis, confidence: args.confidence, conflict: 0 });
      st.history.push({ t: Date.now(), role: args.agent, message: args.diagnosis });
      return { accepted: true, count: st.findings.length };
    }
  };

  const finalizeTool = {
    name: 'medOrchFinalize',
    description: '全部子代理返回后聚合证据并做不确定性门控，返回自动或升级结论。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (_args, exec) => {
      const sessionId = resolveSessionId(exec);
      if (!sessionId) return { accepted: false, reason: 'no-session' };
      const st = getState(sessionId);
      if (!hasModality(st.modalities)) return { accepted: false, reason: 'no-modality-registered' };
      const agg = aggregateEvidence(st.findings);
      let u = agg.fallbackUncertainty;
      if (cfg.evaluateUncertainty) {
        try { const v = cfg.evaluateUncertainty(agg, st); if (typeof v === 'number' && Number.isFinite(v)) u = v; } catch { /* keep fallback */ }
      }
      const route = decideRoute(u, cfg.thetHave);
      st.history.push({ t: Date.now(), role: 'orchestrator', message: route.route });
      return { accepted: true, evidence: agg.evidence, annotated: agg.annotated, uncertanti: u, route: route.route, escalated: route.escalated };
    }
  };

  ctx.tools.register(beginTool);
  ctx.tools.register(resultTool);
  ctx.tools.register(finalizeTool);

  // 宿主 turn/end 门控：达到上限后停止自动继续，避免无限循环
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return;
    const st = sessions.get(session.id);
    if (!st) return;
    if (st.autoTurns >= cfg.maxAutoTurns) { sessions.delete(session.id); return; }
    st.autoTurns++;
  }, { global: true });

  ctx.effect(() => () => { sessions.clear(); });
}