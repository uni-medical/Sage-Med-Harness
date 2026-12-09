// LOCKED: false
// LOCKED: false
// LabOS evaluationFeedback：XR 观测片段 → 参考协议确定性对齐 → 结构化评价报告 +
// 三项规则奖励。评价与奖励全部是纯函数，不调用模型、网络或子进程。
//
// 真实入口有两条，共用同一个服务实例：
//   1) ctx.provide('labosEvalFeedback', service)：宿主可经 ctx.reflect.get 读取
//      evaluate/latest/history/reward/windows。
//   2) ctx.tools.register(labos_eval_feedback)：模型可见工具。真实 Agent 回合中由模型
//      调用，工具把报告写入服务并作为 tool/result 进入下一次模型请求，形成实时纠错闭环。
//   3) ctx.on('session/event')：把真实原生会话事件（user/message 窗口、step/end）
//      记录到 windows()，与会话 id 关联。
import { randomUUID } from 'node:crypto';

export const name = 'labos-eval-feedback';
export const inject = ['tools'];

const PREFIX = 'labosEvalFeedback';
export const TOOL_NAME = 'labos_eval_feedback';

// ---------- 纯逻辑：协议对齐 ----------
// 参考协议步骤: [{id, name, expectedDurationSec, critical?}]
// 观测片段: [{stepId?, stepName?, startSec, endSec, deviation?: {type, detail}, sterileBreach?: boolean}]
// 偏差类型: 'sterile-breach' | 'step-mismatch' | 'timing-deviation' | 'missing-step' | 'extra-step'

export function normalizeProtocol(protocol) {
  if (!Array.isArray(protocol)) throw new TypeError('protocol must be an array');
  return protocol.map((s, i) => {
    if (!s || typeof s !== 'object') throw new TypeError(`protocol[${i}] must be an object`);
    const id = s.id != null ? String(s.id) : `step-${i}`;
    const name = typeof s.name === 'string' ? s.name : '';
    const expectedDurationSec = Number.isFinite(s.expectedDurationSec) ? s.expectedDurationSec : null;
    return { id, name, expectedDurationSec, critical: Boolean(s.critical) };
  });
}

export function normalizeSegment(seg, i) {
  if (!seg || typeof seg !== 'object') throw new TypeError(`segment[${i}] must be an object`);
  const startSec = Number(seg.startSec);
  const endSec = Number(seg.endSec);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) {
    throw new TypeError(`segment[${i}] startSec/endSec must be finite numbers`);
  }
  if (endSec < startSec) throw new RangeError(`segment[${i}] endSec < startSec`);
  return {
    stepId: seg.stepId != null ? String(seg.stepId) : null,
    stepName: typeof seg.stepName === 'string' ? seg.stepName : null,
    startSec,
    endSec,
    sterileBreach: Boolean(seg.sterileBreach),
    deviation: seg.deviation && typeof seg.deviation === 'object'
      ? { type: String(seg.deviation.type || 'unknown'), detail: String(seg.deviation.detail || '') }
      : null,
  };
}

const TIMING_TOLERANCE_RATIO = 0.25; // 允许 ±25% 时长偏差

export function alignSegments(protocol, segments) {
  const proto = normalizeProtocol(protocol);
  if (!Array.isArray(segments)) throw new TypeError('segments must be an array');
  const segs = segments.map(normalizeSegment);

  const byId = new Map(proto.map((s) => [s.id, s]));
  const byName = new Map(proto.filter((s) => s.name).map((s) => [s.name, s]));

  const matched = [];
  const deviations = [];
  const seen = new Set();

  for (const seg of segs) {
    let target = null;
    if (seg.stepId && byId.has(seg.stepId)) target = byId.get(seg.stepId);
    else if (seg.stepName && byName.has(seg.stepName)) target = byName.get(seg.stepName);

    if (!target) {
      deviations.push({
        type: 'step-mismatch',
        stepId: seg.stepId,
        stepName: seg.stepName,
        startSec: seg.startSec,
        endSec: seg.endSec,
        detail: 'observed step does not match any reference protocol step',
      });
      continue;
    }

    seen.add(target.id);
    const duration = seg.endSec - seg.startSec;
    matched.push({ stepId: target.id, stepName: target.name, durationSec: duration });

    if (seg.sterileBreach) {
      deviations.push({
        type: 'sterile-breach',
        stepId: target.id,
        stepName: target.name,
        startSec: seg.startSec,
        endSec: seg.endSec,
        detail: 'sterile technique breach detected',
      });
    }

    if (target.expectedDurationSec != null && target.expectedDurationSec > 0) {
      const diff = Math.abs(duration - target.expectedDurationSec);
      if (diff > target.expectedDurationSec * TIMING_TOLERANCE_RATIO) {
        deviations.push({
          type: 'timing-deviation',
          stepId: target.id,
          stepName: target.name,
          startSec: seg.startSec,
          endSec: seg.endSec,
          expectedSec: target.expectedDurationSec,
          observedSec: duration,
          detail: `duration ${duration}s deviates from expected ${target.expectedDurationSec}s`,
        });
      }
    }

    if (seg.deviation) {
      deviations.push({
        type: seg.deviation.type,
        stepId: target.id,
        stepName: target.name,
        startSec: seg.startSec,
        endSec: seg.endSec,
        detail: seg.deviation.detail,
      });
    }
  }

  for (const p of proto) {
    if (!seen.has(p.id)) {
      deviations.push({
        type: 'missing-step',
        stepId: p.id,
        stepName: p.name,
        detail: 'reference step not observed in stream',
      });
    }
  }

  return { protocol: proto, matched, deviations };
}

// ---------- 纯逻辑：规则奖励 ----------
// 三项：proceduralAccuracy, safetyCompliance, detailLevel，各 0..1，加权求和。
export const REWARD_WEIGHTS = Object.freeze({
  proceduralAccuracy: 0.5,
  safetyCompliance: 0.3,
  detailLevel: 0.2,
});

export function computeRuleReward({ proceduralAccuracy, safetyCompliance, detailLevel }) {
  for (const [k, v] of Object.entries({ proceduralAccuracy, safetyCompliance, detailLevel })) {
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      throw new RangeError(`${k} must be a finite number in [0,1]`);
    }
  }
  const score =
    proceduralAccuracy * REWARD_WEIGHTS.proceduralAccuracy +
    safetyCompliance * REWARD_WEIGHTS.safetyCompliance +
    detailLevel * REWARD_WEIGHTS.detailLevel;
  return Math.round(score * 1e6) / 1e6;
}

// 从对齐结果推导三项子分数（确定性规则，非模型）
export function deriveSubScores(alignment) {
  const { protocol, matched, deviations } = alignment;
  const totalSteps = protocol.length;
  const matchedIds = new Set(matched.map((m) => m.stepId));
  const proceduralAccuracy = totalSteps === 0 ? 1 : matchedIds.size / totalSteps;

  const safetyEvents = deviations.filter((d) => d.type === 'sterile-breach').length;
  const safetyCompliance = Math.max(0, 1 - safetyEvents * 0.5);

  const detailEvents = deviations.filter(
    (d) => d.type === 'timing-deviation' || d.type === 'step-mismatch' || d.type === 'missing-step'
  ).length;
  const detailLevel = Math.max(0, 1 - detailEvents / Math.max(1, totalSteps));

  return { proceduralAccuracy, safetyCompliance, detailLevel };
}

// ---------- 纯逻辑：结构化 JSON 报告 ----------
const CORRECTION_HINTS = {
  'sterile-breach': 'Re-glove and re-sterilize the working area before continuing.',
  'step-mismatch': 'Observed action does not match the reference protocol; confirm the current step.',
  'timing-deviation': 'Adjust incubation/handling time to match the reference protocol.',
  'missing-step': 'A required protocol step was not observed; perform it before proceeding.',
  'extra-step': 'An extra action was observed that is not in the reference protocol.',
};

export function buildFeedbackReport(alignment, { sessionId = null, windowStartSec = null, windowEndSec = null } = {}) {
  const subScores = deriveSubScores(alignment);
  const reward = computeRuleReward(subScores);
  const corrections = alignment.deviations.map((d) => ({
    type: d.type,
    stepId: d.stepId ?? null,
    stepName: d.stepName ?? null,
    hint: CORRECTION_HINTS[d.type] || 'Review this step against the reference protocol.',
    detail: d.detail || '',
  }));
  return {
    schema: `${PREFIX}/feedback/v1`,
    sessionId,
    window: { startSec: windowStartSec, endSec: windowEndSec },
    stepsMatched: alignment.matched.length,
    stepsTotal: alignment.protocol.length,
    deviations: alignment.deviations,
    corrections,
    scores: { ...subScores, reward },
    severity: alignment.deviations.some((d) => d.type === 'sterile-breach') ? 'high'
      : alignment.deviations.length > 0 ? 'medium' : 'none',
  };
}

// ---------- 宿主事件 → 观测窗口 ----------
function messageText(data) {
  const content = data && data.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') parts.push(block);
    else if (typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

// ---------- 模型可见评价工具 ----------
export const TOOL_PARAMETERS = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    protocol: {
      type: 'array',
      description: 'Reference protocol: ordered steps with id, name and expectedDurationSec.',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          expectedDurationSec: { type: 'number' },
        },
      },
    },
    segments: {
      type: 'array',
      description: 'Observed XR window segments: stepId or stepName plus startSec/endSec and optional sterileBreach.',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          stepId: { type: 'string' },
          stepName: { type: 'string' },
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          sterileBreach: { type: 'boolean' },
        },
      },
    },
    windowStartSec: { type: 'number', description: 'Observed window start in seconds.' },
    windowEndSec: { type: 'number', description: 'Observed window end in seconds.' },
    sessionId: { type: 'string', description: 'Optional session id override; defaults to the calling Agent session.' },
  },
  required: ['protocol', 'segments'],
});

export function createEvaluationTool(service) {
  if (!service || typeof service.evaluate !== 'function') {
    throw new TypeError('createEvaluationTool requires the evaluation service');
  }
  return {
    name: TOOL_NAME,
    description:
      'Evaluate one XR observation window against the reference lab protocol. Deterministically aligns observed '
      + 'steps to the protocol, reports matched steps, deviation types, correction hints, severity and the weighted '
      + 'rule reward. Call this after each 5-10s observation window and follow the returned correction hints.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }];
      },
    },
    async execute(args, exec) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new TypeError(`${TOOL_NAME} requires an object with protocol and segments`);
      }
      const agent = exec && exec.agent;
      const sessionId = typeof args.sessionId === 'string' && args.sessionId.length > 0
        ? args.sessionId
        : (agent && typeof agent.id === 'string' ? agent.id : null);
      // 服务内部同步完成纯函数对齐；工具把同一份报告返回给模型并写入宿主可读历史。
      return service.evaluate({
        protocol: args.protocol,
        segments: args.segments,
        sessionId,
        windowStartSec: args.windowStartSec ?? null,
        windowEndSec: args.windowEndSec ?? null,
      });
    },
  };
}

// ---------- 插件装配 ----------
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new TypeError('ctx.on is required');
  }
  if (typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide is required');
  }
  const maxWindows = Number.isFinite(config.maxWindows) ? config.maxWindows : 200;
  const windows = [];
  const reports = [];

  const recordWindow = (entry) => {
    windows.push(entry);
    if (windows.length > maxWindows) windows.shift();
  };

  const service = {
    evaluate({ protocol, segments, sessionId = null, windowStartSec = null, windowEndSec = null } = {}) {
      const alignment = alignSegments(protocol, segments);
      const report = buildFeedbackReport(alignment, { sessionId, windowStartSec, windowEndSec });
      reports.push(report);
      if (reports.length > maxWindows) reports.shift();
      return report;
    },
    latest() {
      return reports.length ? reports[reports.length - 1] : null;
    },
    history() {
      return reports.slice();
    },
    reward(input) {
      return computeRuleReward(input);
    },
    windows() {
      return windows.slice();
    },
  };

  ctx.provide(`${PREFIX}`, service);

  // 观察真实原生会话事件：user/message 是宿主提交的模型可见观测窗口，
  // step/end 保留原有步骤结束记录；两者都与会话 id 关联，供宿主读取。
  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    const sessionId = session && session.id ? session.id : null;
    const data = event.data;
    if (event.type === 'user/message') {
      recordWindow({
        id: randomUUID(),
        sessionId,
        kind: 'user/message',
        at: Date.now(),
        text: messageText(data),
        source: data && data.source && typeof data.source.kind === 'string' ? data.source.kind : null,
      });
      return;
    }
    if (event.type === 'step/end') {
      recordWindow({
        id: randomUUID(),
        sessionId,
        kind: 'step/end',
        turn: data && data.turn,
        step: data && data.step,
        at: Date.now(),
      });
    }
  });

  // 模型可见工具：独立检查会经 ctx.tools.definitions(agent) 发现并真实调用。
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createEvaluationTool(service));
  }

  return service;
}

export default { name, inject, apply };