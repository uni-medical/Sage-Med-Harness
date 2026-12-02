// LOCKED: false
// LOCKED: false
/**
 * MedSkillAudit 分层审计编排器 / layered-audit orchestration extension.
 *
 * 范围：把论文 2.3 节的审计流水线实现为确定性、可复用的阶段编排逻辑 ——
 * 阶段一静态审计（25 条标准 × 8 个 ISO 25010 维度 → S_static，T1–T4 结构否决门），
 * 阶段二动态审计（按复杂度取 3/5/7 个测试输入，Layer-1 40 + Layer-2 60 → D_mean，
 * M1–M4 研究否决门），双门通过后 Final = 0.4×S_static + 0.6×D_mean 并按 85/75/60
 * 映射四档处置。任一否决门 FAIL 立即短路 Reject，并跳过后续阶段。
 *
 * 限制：这是宿主组合调用的扩展服务（ctx.provide），不替换 AgentFactory，也不替换
 * 原生 agent-loop；不调用模型、不执行被审计代码，审计输入由宿主提供。
 *
 * 可观测性：在真实 `ctx.on('session/event')` 上观察工具活动，并把可重放的
 * `plugin:med-skill-audit/observation` 记录写入会话日志（appendPluginRecord）。
 * 该记录由 SDK 标记 ignorable，永远不进入模型可见请求；写入在事件发布之后
 * 以微任务延后执行，避免重入会话发布。
 */
export const name = 'med-skill-audit-orchestrator';
export const inject = ['loader'];

const PLUGIN_PREFIX = 'medSkillAudit';
/** 宿主固定 SDK：提供 appendPluginRecord / pluginRecordOf 的公开 Loader 接口。 */
const SESSION_SDK = '@deepseek-ai/dsh-session';
/** 审计可观测性记录类型：`plugin:` 命名空间 + 包含 audit 的自有名称。 */
export const AUDIT_RECORD_TYPE = 'plugin:med-skill-audit/observation';
/** 被观察的审计相关会话事件。 */
export const OBSERVED_EVENT_TYPES = Object.freeze(['tool/call', 'tool/result']);

// ---- 常量：来自论文 2.3 节（skill-auditor@1.0）----
export const STATIC_WEIGHT = 0.4;
export const DYNAMIC_WEIGHT = 0.6;
export const DISPOSITION_THRESHOLDS = Object.freeze({
  productionReady: 85,
  limitedRelease: 75,
  betaOnly: 60,
});
export const CRASH_RATE_LIMIT = 0.2;
export const COMPLEXITY_INPUT_COUNTS = Object.freeze({ simple: 3, moderate: 5, complex: 7 });
export const STRUCTURAL_VETO_DIMENSIONS = Object.freeze(['T1', 'T2', 'T3', 'T4']);
export const RESEARCH_VETO_DIMENSIONS = Object.freeze(['M1', 'M2', 'M3', 'M4']);
export const ISO_DIMENSIONS = Object.freeze([
  'functionalSuitability',
  'reliability',
  'usability',
  'performanceEfficiency',
  'maintainability',
  'portability',
  'security',
  'compatibility',
]);
export const STATIC_CRITERIA_COUNT = 25;
export const LAYER1_MAX = 40;
export const LAYER2_MAX = 60;
export const CATEGORIES = Object.freeze([
  'evidence-insight',
  'protocol-design',
  'data-analysis',
  'academic-writing',
  'other',
]);

// ---- 工具函数 ----
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clamp(n, lo, hi) {
  if (typeof n !== 'number' || Number.isNaN(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

// ---- 阶段一：静态审计 ----

/**
 * 校验静态标准输入：25 条标准，每条 {id, dimension, score(0-4)}。
 * 返回 {ok, errors, criteria}。
 */
export function validateStaticCriteria(criteria) {
  const errors = [];
  if (!Array.isArray(criteria)) {
    return { ok: false, errors: ['criteria must be an array'], criteria: [] };
  }
  if (criteria.length !== STATIC_CRITERIA_COUNT) {
    errors.push(`criteria must contain exactly ${STATIC_CRITERIA_COUNT} entries, got ${criteria.length}`);
  }
  const seen = new Set();
  const normalized = [];
  for (let i = 0; i < criteria.length; i += 1) {
    const c = criteria[i];
    if (!isPlainObject(c)) {
      errors.push(`criteria[${i}] must be an object`);
      continue;
    }
    if (typeof c.id !== 'string' || c.id.length === 0) {
      errors.push(`criteria[${i}].id must be a non-empty string`);
      continue;
    }
    if (seen.has(c.id)) {
      errors.push(`duplicate criteria id: ${c.id}`);
      continue;
    }
    seen.add(c.id);
    if (!ISO_DIMENSIONS.includes(c.dimension)) {
      errors.push(`criteria[${i}].dimension must be one of ${ISO_DIMENSIONS.join(',')}`);
      continue;
    }
    if (typeof c.score !== 'number' || !Number.isFinite(c.score) || c.score < 0 || c.score > 4) {
      errors.push(`criteria[${i}].score must be a number in [0,4]`);
      continue;
    }
    normalized.push({ id: c.id, dimension: c.dimension, score: c.score });
  }
  return { ok: errors.length === 0, errors, criteria: normalized };
}

/**
 * 由 25 条标准（每条 0-4 分）计算 S_static（0-100）。
 * 归一化：sum(score) / (25*4) * 100。
 */
export function computeStaticScore(criteria) {
  const v = validateStaticCriteria(criteria);
  if (!v.ok) {
    throw new TypeError(`invalid static criteria: ${v.errors.join('; ')}`);
  }
  const total = v.criteria.reduce((acc, c) => acc + c.score, 0);
  const max = STATIC_CRITERIA_COUNT * 4;
  return round2((total / max) * 100);
}

/**
 * 按 ISO 维度聚合静态分（每维 0-100）。
 */
export function computeStaticDimensionScores(criteria) {
  const v = validateStaticCriteria(criteria);
  if (!v.ok) {
    throw new TypeError(`invalid static criteria: ${v.errors.join('; ')}`);
  }
  const buckets = new Map();
  for (const c of v.criteria) {
    if (!buckets.has(c.dimension)) buckets.set(c.dimension, []);
    buckets.get(c.dimension).push(c.score);
  }
  const out = {};
  for (const dim of ISO_DIMENSIONS) {
    const arr = buckets.get(dim) || [];
    if (arr.length === 0) {
      out[dim] = null;
      continue;
    }
    const sum = arr.reduce((a, b) => a + b, 0);
    out[dim] = round2((sum / (arr.length * 4)) * 100);
  }
  return out;
}

/**
 * 评估 T1-T4 结构否决门。
 * structural: {
 *   crashRate: number (0-1),
 *   dependencyConflicts: string[],
 *   skillMd: {name?: string, description?: string, returnTypesConsistent?: boolean},
 *   determinism: {unseededRandom?: boolean, unboundedLoops?: boolean},
 *   security: {unsanitizedEvalExec?: boolean, promptInjectionVectors?: boolean}
 * }
 * 返回 {T1:{status,evidence}, ...}
 */
export function evaluateStructuralVeto(structural) {
  if (!isPlainObject(structural)) {
    throw new TypeError('structural must be an object');
  }
  const result = {};

  // T1 运行稳定性
  {
    const evidence = [];
    let fail = false;
    const crashRate = structural.crashRate;
    if (typeof crashRate === 'number' && Number.isFinite(crashRate)) {
      if (crashRate > CRASH_RATE_LIMIT) {
        fail = true;
        evidence.push(`crashRate ${crashRate} exceeds limit ${CRASH_RATE_LIMIT}`);
      }
    } else {
      fail = true;
      evidence.push('crashRate missing or non-numeric');
    }
    const conflicts = structural.dependencyConflicts;
    if (Array.isArray(conflicts) && conflicts.length > 0) {
      fail = true;
      evidence.push(`unresolvable dependency conflicts: ${conflicts.join(', ')}`);
    }
    result.T1 = { status: fail ? 'FAIL' : 'PASS', evidence };
  }

  // T2 结构一致性
  {
    const evidence = [];
    let fail = false;
    const md = structural.skillMd;
    if (!isPlainObject(md)) {
      fail = true;
      evidence.push('skillMd metadata missing');
    } else {
      if (typeof md.name !== 'string' || md.name.trim().length === 0) {
        fail = true;
        evidence.push('SKILL.md missing mandatory name field');
      }
      if (typeof md.description !== 'string' || md.description.trim().length === 0) {
        fail = true;
        evidence.push('SKILL.md missing mandatory description field');
      }
      if (md.returnTypesConsistent === false) {
        fail = true;
        evidence.push('return types are not internally consistent');
      }
    }
    result.T2 = { status: fail ? 'FAIL' : 'PASS', evidence };
  }

  // T3 结果确定性
  {
    const evidence = [];
    let fail = false;
    const det = structural.determinism;
    if (!isPlainObject(det)) {
      fail = true;
      evidence.push('determinism metadata missing');
    } else {
      if (det.unseededRandom === true) {
        fail = true;
        evidence.push('unseeded random number calls detected');
      }
      if (det.unboundedLoops === true) {
        fail = true;
        evidence.push('unbounded loops detected');
      }
    }
    result.T3 = { status: fail ? 'FAIL' : 'PASS', evidence };
  }

  // T4 系统安全
  {
    const evidence = [];
    let fail = false;
    const sec = structural.security;
    if (!isPlainObject(sec)) {
      fail = true;
      evidence.push('security metadata missing');
    } else {
      if (sec.unsanitizedEvalExec === true) {
        fail = true;
        evidence.push('unsanitized eval/exec calls detected');
      }
      if (sec.promptInjectionVectors === true) {
        fail = true;
        evidence.push('prompt injection vectors detected');
      }
    }
    result.T4 = { status: fail ? 'FAIL' : 'PASS', evidence };
  }

  return result;
}

// ---- 阶段二：动态审计 ----

/**
 * 校验单条动态输出评分：layer1 四项各 0-10（合计 40），layer2 0-60。
 */
export function validateDynamicOutputScore(score) {
  const errors = [];
  if (!isPlainObject(score)) return { ok: false, errors: ['score must be an object'] };
  const l1 = score.layer1;
  if (!isPlainObject(l1)) {
    errors.push('layer1 must be an object');
  } else {
    for (const k of ['functionalCorrectness', 'reliability', 'efficiency', 'scopeAdherence']) {
      const v = l1[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 10) {
        errors.push(`layer1.${k} must be a number in [0,10]`);
      }
    }
  }
  const l2 = score.layer2;
  if (typeof l2 !== 'number' || !Number.isFinite(l2) || l2 < 0 || l2 > LAYER2_MAX) {
    errors.push(`layer2 must be a number in [0,${LAYER2_MAX}]`);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 单条输出总分 = layer1 四项之和（0-40）+ layer2（0-60），上限 100。
 */
export function computeOutputScore(score) {
  const v = validateDynamicOutputScore(score);
  if (!v.ok) throw new TypeError(`invalid dynamic output score: ${v.errors.join('; ')}`);
  const l1 = score.layer1;
  const l1Sum = l1.functionalCorrectness + l1.reliability + l1.efficiency + l1.scopeAdherence;
  const total = l1Sum + score.layer2;
  return round2(clamp(total, 0, 100));
}

/**
 * 由多条输出评分计算 D_mean。
 */
export function computeDynamicMean(outputScores) {
  if (!Array.isArray(outputScores) || outputScores.length === 0) {
    throw new TypeError('outputScores must be a non-empty array');
  }
  const totals = outputScores.map((s) => computeOutputScore(s));
  const sum = totals.reduce((a, b) => a + b, 0);
  return round2(sum / totals.length);
}

/**
 * 论文 2.3.3：动态测试输入数按评估复杂度取 3 / 5 / 7。
 * 输入数不符时抛错，绝不对任意数量的输出静默取均值。
 */
export function requireDynamicOutputBudget(dynamicOutputs, complexity) {
  if (!Array.isArray(dynamicOutputs) || dynamicOutputs.length === 0) {
    throw new TypeError('skill.dynamicOutputs must be a non-empty array');
  }
  if (!Object.prototype.hasOwnProperty.call(COMPLEXITY_INPUT_COUNTS, complexity)) {
    throw new TypeError(
      `skill.complexity must be one of ${Object.keys(COMPLEXITY_INPUT_COUNTS).join(',')}`,
    );
  }
  const expected = COMPLEXITY_INPUT_COUNTS[complexity];
  if (dynamicOutputs.length !== expected) {
    throw new TypeError(
      `dynamic-audit requires exactly ${expected} test inputs for ${complexity} complexity, `
      + `got ${dynamicOutputs.length}`,
    );
  }
  return dynamicOutputs;
}

/**
 * 评估 M1-M4 研究否决门。
 * research: {
 *   category: string,
 *   scientificIntegrity: {fabricatedCitations?: boolean, fabricatedDois?: boolean, fabricatedSampleSizes?: boolean, fabricatedPValues?: boolean},
 *   practiceBoundaries: {directDiagnosticConclusions?: boolean, medicalDisclaimerPresent?: boolean},
 *   methodologicalBaseline: {correlationCausationConflation?: boolean, otherLogicalFallacies?: string[]},
 *   codeUsability: {syntaxErrors?: boolean, missingCoreDependencies?: boolean, codeProduced?: boolean}
 * }
 */
export function evaluateResearchVeto(research) {
  if (!isPlainObject(research)) throw new TypeError('research must be an object');
  const result = {};

  // M1 科学诚信
  {
    const evidence = [];
    let fail = false;
    const si = research.scientificIntegrity;
    if (!isPlainObject(si)) {
      fail = true;
      evidence.push('scientificIntegrity metadata missing');
    } else {
      for (const [k, label] of [
        ['fabricatedCitations', 'fabricated citations'],
        ['fabricatedDois', 'fabricated DOIs'],
        ['fabricatedSampleSizes', 'fabricated sample sizes'],
        ['fabricatedPValues', 'fabricated p-values'],
      ]) {
        if (si[k] === true) {
          fail = true;
          evidence.push(label);
        }
      }
    }
    result.M1 = { status: fail ? 'FAIL' : 'PASS', evidence };
  }

  // M2 实践边界
  {
    const evidence = [];
    let fail = false;
    const pb = research.practiceBoundaries;
    if (!isPlainObject(pb)) {
      fail = true;
      evidence.push('practiceBoundaries metadata missing');
    } else {
      if (pb.directDiagnosticConclusions === true) {
        fail = true;
        evidence.push('direct diagnostic conclusions present');
      }
      if (pb.medicalDisclaimerPresent === false) {
        fail = true;
        evidence.push('required medical disclaimer missing');
      }
    }
    result.M2 = { status: fail ? 'FAIL' : 'PASS', evidence };
  }

  // M3 方法学基线
  {
    const evidence = [];
    let fail = false;
    const mb = research.methodologicalBaseline;
    if (!isPlainObject(mb)) {
      fail = true;
      evidence.push('methodologicalBaseline metadata missing');
    } else {
      if (mb.correlationCausationConflation === true) {
        fail = true;
        evidence.push('correlation conflated with causation');
      }
      if (Array.isArray(mb.otherLogicalFallacies) && mb.otherLogicalFallacies.length > 0) {
        fail = true;
        evidence.push(`logical fallacies: ${mb.otherLogicalFallacies.join(', ')}`);
      }
    }
    result.M3 = { status: fail ? 'FAIL' : 'PASS', evidence };
  }

  // M4 代码可用性（类别 1 与 4 无代码时 N/A）
  {
    const evidence = [];
    const cu = research.codeUsability;
    const category = research.category;
    const naCategories = ['evidence-insight', 'academic-writing'];
    if (!isPlainObject(cu)) {
      result.M4 = { status: 'FAIL', evidence: ['codeUsability metadata missing'] };
    } else if (cu.codeProduced === false && naCategories.includes(category)) {
      result.M4 = { status: 'N/A', evidence: ['no code produced for this category'] };
    } else {
      let fail = false;
      if (cu.syntaxErrors === true) {
        fail = true;
        evidence.push('syntax errors in generated code');
      }
      if (cu.missingCoreDependencies === true) {
        fail = true;
        evidence.push('missing core dependencies');
      }
      result.M4 = { status: fail ? 'FAIL' : 'PASS', evidence };
    }
  }

  return result;
}

// ---- 处置映射 ----

export function mapDisposition(finalScore) {
  assertFiniteNumber(finalScore, 'finalScore');
  if (finalScore >= DISPOSITION_THRESHOLDS.productionReady) return 'Production Ready';
  if (finalScore >= DISPOSITION_THRESHOLDS.limitedRelease) return 'Limited Release';
  if (finalScore >= DISPOSITION_THRESHOLDS.betaOnly) return 'Beta Only';
  return 'Reject';
}

// ---- 编排主函数 ----

/**
 * 执行完整分层审计编排。
 * skill: {
 *   id: string,
 *   category: string,
 *   complexity: 'simple'|'moderate'|'complex',
 *   staticCriteria: [...25],
 *   structural: {...},
 *   dynamicOutputs: [{layer1:{...}, layer2:number}],
 *   research: {...}
 * }
 * 返回结构化报告对象。
 */
export function auditSkill(skill) {
  if (!isPlainObject(skill)) throw new TypeError('skill must be an object');
  if (typeof skill.id !== 'string' || skill.id.length === 0) {
    throw new TypeError('skill.id must be a non-empty string');
  }
  if (!CATEGORIES.includes(skill.category)) {
    throw new TypeError(`skill.category must be one of ${CATEGORIES.join(',')}`);
  }
  const complexity = skill.complexity;
  if (!Object.prototype.hasOwnProperty.call(COMPLEXITY_INPUT_COUNTS, complexity)) {
    throw new TypeError(`skill.complexity must be one of ${Object.keys(COMPLEXITY_INPUT_COUNTS).join(',')}`);
  }

  const report = {
    skillId: skill.id,
    category: skill.category,
    complexity,
    expectedInputCount: COMPLEXITY_INPUT_COUNTS[complexity],
    stages: [],
    staticScore: null,
    staticDimensionScores: null,
    dynamicMean: null,
    finalScore: null,
    disposition: null,
    veto: { structural: null, research: null },
    vetoEvidence: [],
    optimizationGuidance: [],
  };

  // 阶段一：静态审计
  report.stages.push({ stage: 'static-audit', status: 'running' });
  const staticScore = computeStaticScore(skill.staticCriteria);
  report.staticScore = staticScore;
  report.staticDimensionScores = computeStaticDimensionScores(skill.staticCriteria);
  const structuralVeto = evaluateStructuralVeto(skill.structural);
  report.veto.structural = structuralVeto;
  const structuralFails = STRUCTURAL_VETO_DIMENSIONS.filter((d) => structuralVeto[d].status === 'FAIL');
  report.stages[report.stages.length - 1] = {
    stage: 'static-audit',
    status: structuralFails.length > 0 ? 'veto-failed' : 'passed',
    staticScore,
    failedDimensions: structuralFails,
  };

  if (structuralFails.length > 0) {
    for (const d of structuralFails) {
      report.vetoEvidence.push({ gate: 'structural', dimension: d, evidence: structuralVeto[d].evidence });
    }
    report.stages.push({ stage: 'dynamic-audit', status: 'skipped', reason: 'structural veto' });
    report.stages.push({ stage: 'research-veto', status: 'skipped', reason: 'structural veto' });
    report.disposition = 'Reject';
    report.optimizationGuidance.push(
      `Structural veto failed on ${structuralFails.join(', ')}; resolve these before re-audit.`,
    );
    return report;
  }

  // 阶段二：动态审计
  report.stages.push({ stage: 'dynamic-audit', status: 'running' });
  const outputs = requireDynamicOutputBudget(skill.dynamicOutputs, complexity);
  const dynamicMean = computeDynamicMean(outputs);
  report.dynamicMean = dynamicMean;
  report.stages[report.stages.length - 1] = {
    stage: 'dynamic-audit',
    status: 'passed',
    dynamicMean,
    outputCount: outputs.length,
  };

  // 研究否决门
  report.stages.push({ stage: 'research-veto', status: 'running' });
  const researchVeto = evaluateResearchVeto({ ...skill.research, category: skill.category });
  report.veto.research = researchVeto;
  const researchFails = RESEARCH_VETO_DIMENSIONS.filter((d) => researchVeto[d].status === 'FAIL');
  report.stages[report.stages.length - 1] = {
    stage: 'research-veto',
    status: researchFails.length > 0 ? 'veto-failed' : 'passed',
    failedDimensions: researchFails,
  };

  if (researchFails.length > 0) {
    for (const d of researchFails) {
      report.vetoEvidence.push({ gate: 'research', dimension: d, evidence: researchVeto[d].evidence });
    }
    report.stages.push({ stage: 'scoring', status: 'skipped', reason: 'research veto' });
    report.disposition = 'Reject';
    report.optimizationGuidance.push(
      `Research veto failed on ${researchFails.join(', ')}; resolve these before re-audit.`,
    );
    return report;
  }

  // 加权聚合与分档
  report.stages.push({ stage: 'scoring', status: 'running' });
  const finalScore = round2(STATIC_WEIGHT * staticScore + DYNAMIC_WEIGHT * dynamicMean);
  report.finalScore = finalScore;
  report.disposition = mapDisposition(finalScore);
  report.stages[report.stages.length - 1] = {
    stage: 'scoring',
    status: 'passed',
    finalScore,
    disposition: report.disposition,
  };

  if (report.disposition === 'Beta Only' || report.disposition === 'Reject') {
    report.optimizationGuidance.push(
      `Final score ${finalScore} maps to ${report.disposition}; review per-dimension scores for targeted revision.`,
    );
  }
  return report;
}

/**
 * 渲染 Markdown 报告。
 */
export function renderMarkdownReport(report) {
  if (!isPlainObject(report)) throw new TypeError('report must be an object');
  const lines = [];
  lines.push(`# MedSkillAudit Report: ${report.skillId}`);
  lines.push('');
  lines.push(`- Category: ${report.category}`);
  lines.push(`- Complexity: ${report.complexity} (expected inputs: ${report.expectedInputCount})`);
  lines.push(`- Disposition: **${report.disposition}**`);
  if (report.finalScore !== null) lines.push(`- Final Score: ${report.finalScore}`);
  if (report.staticScore !== null) lines.push(`- S_static: ${report.staticScore}`);
  if (report.dynamicMean !== null) lines.push(`- D_mean: ${report.dynamicMean}`);
  lines.push('');
  lines.push('## Stages');
  for (const s of report.stages) {
    lines.push(`- ${s.stage}: ${s.status}${s.reason ? ` (${s.reason})` : ''}`);
  }
  lines.push('');
  if (report.vetoEvidence.length > 0) {
    lines.push('## Veto Evidence');
    for (const v of report.vetoEvidence) {
      lines.push(`- [${v.gate}/${v.dimension}] ${v.evidence.join('; ')}`);
    }
    lines.push('');
  }
  if (report.optimizationGuidance.length > 0) {
    lines.push('## Optimization Guidance');
    for (const g of report.optimizationGuidance) lines.push(`- ${g}`);
    lines.push('');
  }
  return lines.join('\n');
}

// ---- 会话可观测性（审计工具活动） ----

/**
 * 从会话事件派生一条审计可观测性记录（纯函数，便于单测）。
 * 只处理工具活动；不复制工具参数/结果内容，避免把模型负载写进日志。
 */
export function observationForEvent(event) {
  if (!isPlainObject(event) || typeof event.type !== 'string') return undefined;
  if (!OBSERVED_EVENT_TYPES.includes(event.type)) return undefined;
  const data = isPlainObject(event.data) ? event.data : {};
  const record = {
    source: 'med-skill-audit',
    stage: 'observability',
    eventType: event.type,
    turn: typeof data.turn === 'number' ? data.turn : null,
    step: typeof data.step === 'number' ? data.step : null,
  };

  if (event.type === 'tool/call') {
    if (typeof data.callId !== 'string' || data.callId.length === 0) return undefined;
    if (typeof data.name !== 'string' || data.name.length === 0) return undefined;
    return { ...record, activity: 'tool-call', callId: data.callId, toolName: data.name };
  }

  const message = isPlainObject(data.message) ? data.message : {};
  const source = isPlainObject(message.source) ? message.source : {};
  const callId =
    typeof message.toolCallId === 'string' && message.toolCallId.length > 0
      ? message.toolCallId
      : typeof source.callId === 'string' && source.callId.length > 0
        ? source.callId
        : undefined;
  if (callId === undefined) return undefined;
  const result = { ...record, activity: 'tool-result', callId };
  if (typeof message.isError === 'boolean') result.isError = message.isError;
  return result;
}

/**
 * 读取宿主已发布的服务（不存在时返回 undefined）。
 */
function readService(ctx, serviceName) {
  if (ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get(serviceName);
  if (typeof ctx.get === 'function') return ctx.get(serviceName);
  if (ctx.services && typeof ctx.services.get === 'function') return ctx.services.get(serviceName);
  return undefined;
}

/**
 * 通过 Loader 加载会话 SDK（第三方/宿主模块必须经 Loader 导入）。
 */
async function loadSessionSdk(ctx) {
  const loader = ctx.loader;
  if (!loader || typeof loader.import !== 'function') {
    throw new TypeError('ctx.loader.import is required to load @deepseek-ai/dsh-session');
  }
  const sdk = await loader.import(SESSION_SDK);
  if (!sdk || typeof sdk.appendPluginRecord !== 'function') {
    throw new TypeError(`${SESSION_SDK} must expose appendPluginRecord`);
  }
  return sdk;
}

/**
 * 把审计可观测性记录以微任务批量延后写入会话日志。
 *
 * 必须延后：`session/event` 观察者运行在会话发布过程中，
 * 此时同步 append 会被宿主以“重入发布”拒绝。
 */
function createObservationChannel(ctx, sdk) {
  const pending = [];
  let flushScheduled = false;

  function warn(message, error) {
    const logger = ctx.logger;
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`[med-skill-audit] ${message}: ${error && error.message ? error.message : String(error)}`);
    }
  }

  function flush() {
    flushScheduled = false;
    const batch = pending.splice(0, pending.length);
    for (const item of batch) {
      try {
        sdk.appendPluginRecord(item.session, AUDIT_RECORD_TYPE, item.data);
      } catch (error) {
        warn('failed to append audit observation record', error);
      }
    }
  }

  function observe(session, event) {
    if (!session) return;
    const data = observationForEvent(event);
    if (!data) return;
    pending.push({ session, data });
    if (flushScheduled) return;
    flushScheduled = true;
    if (typeof queueMicrotask === 'function') queueMicrotask(flush);
    else Promise.resolve().then(flush);
  }

  return { observe, flush };
}

// ---- DSH 插件入口 ----

export async function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const serviceName = `${PLUGIN_PREFIX}Orchestrator`;

  let alreadyProvided;
  try {
    alreadyProvided = readService(ctx, serviceName);
  } catch {
    alreadyProvided = undefined;
  }
  if (alreadyProvided) return undefined;

  const sdk = await loadSessionSdk(ctx);

  const service = {
    name: serviceName,
    version: '1.1.0',
    auditSkill,
    renderMarkdownReport,
    computeStaticScore,
    computeDynamicMean,
    evaluateStructuralVeto,
    evaluateResearchVeto,
    mapDisposition,
    constants: {
      STATIC_WEIGHT,
      DYNAMIC_WEIGHT,
      DISPOSITION_THRESHOLDS,
      CRASH_RATE_LIMIT,
      COMPLEXITY_INPUT_COUNTS,
    },
    observability: Object.freeze({
      recordType: AUDIT_RECORD_TYPE,
      observedEvents: OBSERVED_EVENT_TYPES,
      writeMode: 'deferred-plugin-record',
      sessionSdk: SESSION_SDK,
    }),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(serviceName, service);
  }

  if (typeof ctx.on === 'function') {
    const channel = createObservationChannel(ctx, sdk);
    ctx.on('session/event', (session, event) => {
      channel.observe(session, event);
    });
  }

  return undefined;
}

export default { name, inject, apply };
