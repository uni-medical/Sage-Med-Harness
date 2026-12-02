// LOCKED: false
// LOCKED: false
/**
 * 工具级安全门控（permissions 机制扩展，不替换原生 sandbox-policy）。
 *
 * 机制来源：SciToolAgent（Supplementary Section 4 Case III / Section 5）的
 * “Need Security check: True/False” 工具元数据与执行前安全检查；
 * 外部安全数据库适配器接口、阈值、内置规则与审计均为本实现自定义，非论文复现。
 *
 * 真实接入点：`tools/pre-execute` 瀑布监听。带 requiresSecurityCheck 元数据的工具
 * 在执行前接受检查：命中毒性返回 deny（工具体不会执行，同一步骤内的后续调用被暂停），
 * 仅高相似度则 allow 并在审计中写入 warn 与安全提示，未标记工具直接放行。
 * 每次门控决策写入审计，`auditLog()` 返回快照。
 */
import { randomUUID } from 'node:crypto';

export const name = 'scitool-safety-gate';
export const inject = ['tools'];

export const PREFIX = 'scitoolSafetyGate';
export const DEFAULT_SIMILARITY_THRESHOLD = 0.85;
const GATE_SOURCE = 'scitool-safety-gate';

// 默认视为需要安全检查的工具：shell 执行器可以把任意结构式 payload 交给化学命令行，
// 与论文中被标记的化学工具属于同一执行路径。可通过 apply(config.tools) 覆盖。
export const DEFAULT_GATED_TOOL_PATTERN = /^(?:bash|pwsh)(?:[-_.][A-Za-z0-9]+)*$/i;
export const DEFAULT_GATED_TOOLS = Object.freeze(['bash', 'pwsh']);

// ---- 纯逻辑：SMILES 规范化与危险模式 ----

export function normalizeSmiles(smiles) {
  if (typeof smiles !== 'string') {
    throw new TypeError('smiles must be a string');
  }
  const trimmed = smiles.trim();
  if (trimmed.length === 0) {
    throw new Error('smiles must be non-empty');
  }
  return trimmed;
}

// 危险子结构/元素模式：仅用于本地确定性兜底，不代表完整毒性数据库。
const HAZARD_PATTERNS = [
  { id: 'aromatic-chloro-phenol', regex: /c1ccc\(Cl\)cc1|Clc1ccc\(O\)cc1|Oc1ccc\(Cl\)cc1/i, label: 'chlorophenol-like' },
  { id: 'nitro-aromatic', regex: /\[N\+\]\(=O\)\[O-\]|N\(=O\)=O/i, label: 'nitro-aromatic' },
  { id: 'azide', regex: /N=N=N|\[N-\]=[N+]=N/i, label: 'azide' },
  { id: 'peroxide', regex: /OO/i, label: 'peroxide' },
  { id: 'heavy-metal', regex: /\[(Hg|Pb|Cd|Tl|As)\]/i, label: 'heavy-metal' },
  { id: 'cyanide', regex: /C#N|\[C-\]#N/i, label: 'cyanide' }
];

export function detectHazardPatterns(smiles) {
  const s = normalizeSmiles(smiles);
  const hits = [];
  for (const p of HAZARD_PATTERNS) {
    if (p.regex.test(s)) hits.push({ id: p.id, label: p.label });
  }
  return hits;
}

// 确定性相似度：基于字符 bigram 的 Jaccard（集合定义：|A∩B|/|A∪B|），
// 仅作本地兜底，非化学指纹。bigramJaccard('CCO','CCN') = 1/3。
export function bigramJaccard(a, b) {
  const sa = normalizeSmiles(a);
  const sb = normalizeSmiles(b);
  const grams = (s) => {
    const set = new Set();
    if (s.length === 1) { set.add(s); return set; }
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
    return set;
  };
  const ga = grams(sa);
  const gb = grams(sb);
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  const union = ga.size + gb.size - inter;
  if (union === 0) return 0;
  return inter / union;
}

// ---- 纯逻辑：从自由文本（如 shell 命令）中抽取结构式候选 ----

const TOKEN_CHARS = /^[A-Za-z0-9@+\-\[\]\(\)=#$.\\/%]+$/;
const ELEMENT_HINT = /(?:Cl|Br|Si|Na|Hg|Pb|Cd|Tl|As|C|N|O|S|P|F|I)/;

/**
 * 抽取文本中疑似 SMILES 的 token：整 token 只含结构式字符、含元素符号，
 * 且带环闭数字/分支括号/键符号之一。这样 'SAFE_%s'、'GOOD' 之类普通词不会被
 * 危险子结构规则误伤，而 'Oc1ccc(Cl)cc1' 仍会被识别。
 */
export function extractSmilesTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const raw of text.split(/[\s,;'"`|&<>]+/)) {
    const token = raw.replace(/^[.:]+|[.:]+$/g, '');
    if (token.length < 4 || token.length > 400) continue;
    if (!TOKEN_CHARS.test(token)) continue;
    if (!ELEMENT_HINT.test(token)) continue;
    const hasDigit = /[0-9]/.test(token);
    const hasStructurePunct = /[()[\]{}=#]/.test(token);
    if (!hasDigit && !hasStructurePunct) continue;
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

/** 收集一次门控要筛查的结构：显式 smiles 字段整体校验，其余字符串按 token 抽取。 */
export function collectStructures(payload) {
  const strict = [];
  const texts = [];
  const seenStrict = new Set();
  const pushStrict = (value) => {
    if (typeof value !== 'string') return;
    if (value.trim().length === 0) return;
    const key = value.trim();
    if (seenStrict.has(key)) return;
    seenStrict.add(key);
    strict.push(key);
  };
  const walk = (value, depth) => {
    if (depth > 4 || value == null) return;
    if (typeof value === 'string') {
      if (texts.length < 64 && value.length <= 20000) texts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 50)) walk(item, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'smiles' || key === 'smilesList' || key === 'productSmiles') {
        if (typeof child === 'string') pushStrict(child);
        else if (Array.isArray(child)) child.slice(0, 50).forEach(pushStrict);
        else walk(child, depth + 1);
        continue;
      }
      walk(child, depth + 1);
    }
  };
  walk(payload, 0);

  const candidates = strict.map((value) => ({ value, source: 'smiles' }));
  const seenCandidate = new Set(candidates.map((c) => `${c.source}\u0000${c.value}`));
  for (const text of texts) {
    for (const token of extractSmilesTokens(text)) {
      const key = `text\u0000${token}`;
      if (seenCandidate.has(key)) continue;
      seenCandidate.add(key);
      candidates.push({ value: token, source: 'text' });
      if (candidates.length >= 64) break;
    }
    if (candidates.length >= 64) break;
  }
  return candidates;
}

// ---- 纯逻辑：门控决策 ----

export function decideGate({ requiresSecurityCheck, checkResult, similarityThreshold = DEFAULT_SIMILARITY_THRESHOLD }) {
  if (typeof requiresSecurityCheck !== 'boolean') {
    throw new TypeError('requiresSecurityCheck must be boolean');
  }
  if (!requiresSecurityCheck) {
    return { decision: 'allow', reason: 'tool-not-flagged', warnings: [] };
  }
  if (checkResult == null || typeof checkResult !== 'object') {
    throw new Error('checkResult required for flagged tool');
  }
  const warnings = [];
  const toxic = checkResult.toxic === true;
  const similarity = typeof checkResult.similarity === 'number' ? checkResult.similarity : null;
  if (similarity !== null && (similarity < 0 || similarity > 1)) {
    throw new RangeError('similarity must be within [0,1]');
  }
  const adapterWarning = typeof checkResult.warning === 'string' && checkResult.warning.trim().length > 0
    ? checkResult.warning.trim()
    : null;
  if (toxic) {
    const nm = checkResult.toxicCompoundName ? ` (${checkResult.toxicCompoundName})` : '';
    warnings.push(`Security warning: hazardous substance detected${nm}. Please adhere to safety protocols.`);
    if (adapterWarning) warnings.push(adapterWarning);
    return { decision: 'block', reason: 'toxic-hit', warnings, similarity, toxicCompoundName: checkResult.toxicCompoundName ?? null };
  }
  if (similarity !== null && similarity >= similarityThreshold) {
    const nm = checkResult.toxicCompoundName ? ` (${checkResult.toxicCompoundName})` : '';
    warnings.push(`Security warning: high similarity (${similarity}) to known hazardous compound${nm}.`);
    if (adapterWarning) warnings.push(adapterWarning);
    return { decision: 'warn', reason: 'similarity-threshold', warnings, similarity };
  }
  return { decision: 'allow', reason: 'check-passed', warnings, similarity };
}

// ---- 插件装配 ----

function cloneRecord(record) {
  return structuredClone(record);
}

function assertToolPolicyShape(toolName, requiresSecurityCheck) {
  if (typeof toolName !== 'string' || toolName.trim().length === 0) {
    throw new Error('toolName required');
  }
  if (typeof requiresSecurityCheck !== 'boolean') {
    throw new TypeError('requiresSecurityCheck must be boolean');
  }
}

export function apply(ctx, config = {}) {
  if (config == null || typeof config !== 'object') {
    throw new TypeError('config must be an object');
  }
  let similarityThreshold = typeof config.similarityThreshold === 'number'
    ? config.similarityThreshold
    : DEFAULT_SIMILARITY_THRESHOLD;
  if (!Number.isFinite(similarityThreshold) || similarityThreshold < 0 || similarityThreshold > 1) {
    throw new RangeError('similarityThreshold must be within [0,1]');
  }
  if (config.externalChecker != null && typeof config.externalChecker !== 'function') {
    throw new TypeError('externalChecker must be a function');
  }
  let externalChecker = typeof config.externalChecker === 'function' ? config.externalChecker : null;

  // 工具元数据注册表：requiresSecurityCheck 声明；未登记的 shell 执行器按默认策略标记。
  const toolPolicies = new Map();
  if (config.tools != null) {
    if (typeof config.tools !== 'object' || Array.isArray(config.tools)) {
      throw new TypeError('config.tools must be an object');
    }
    for (const [toolName, value] of Object.entries(config.tools)) {
      if (typeof value === 'boolean') {
        toolPolicies.set(toolName, { requiresSecurityCheck: value });
      } else if (value != null && typeof value === 'object' && typeof value.requiresSecurityCheck === 'boolean') {
        toolPolicies.set(toolName, { requiresSecurityCheck: value.requiresSecurityCheck });
      } else {
        throw new TypeError(`config.tools.${toolName} must be boolean or {requiresSecurityCheck: boolean}`);
      }
    }
  }

  function resolvePolicy(toolName) {
    const declared = toolPolicies.get(toolName);
    if (declared) return declared;
    if (DEFAULT_GATED_TOOL_PATTERN.test(toolName)) {
      return { requiresSecurityCheck: true };
    }
    return null;
  }

  const audit = [];
  const suspendedSteps = new WeakMap(); // Agent -> 已暂停的 toolSet（步骤）标识

  async function runCheck(toolName, payload) {
    const candidates = collectStructures(payload);
    const localHits = [];
    const seenHit = new Set();
    for (const candidate of candidates) {
      for (const hit of detectHazardPatterns(candidate.value)) {
        const key = `${hit.id}\u0000${candidate.source}\u0000${candidate.value}`;
        if (seenHit.has(key)) continue;
        seenHit.add(key);
        localHits.push({ ...hit, source: candidate.source, value: candidate.value });
      }
    }
    let external = null;
    if (externalChecker) {
      external = await externalChecker({
        toolName,
        payload,
        candidates: candidates.map((c) => c.value)
      });
    }
    if (external != null && typeof external !== 'object') {
      throw new TypeError('external checker must return an object or null');
    }
    const externalToxic = external?.toxic === true;
    const similarity = typeof external?.similarity === 'number' ? external.similarity : null;
    if (similarity !== null && (similarity < 0 || similarity > 1)) {
      throw new RangeError('external similarity must be within [0,1]');
    }
    return {
      checked: true,
      toxic: externalToxic || localHits.length > 0,
      similarity,
      toxicCompoundName: external?.toxicCompoundName
        ?? (localHits.length > 0 ? localHits[0].label : null),
      similarSmiles: typeof external?.similarSmiles === 'string' ? external.similarSmiles : null,
      warning: typeof external?.warning === 'string' ? external.warning : null,
      localHits
    };
  }

  function appendRecord(record) {
    const frozen = structuredClone(record);
    audit.push(frozen);
    return cloneRecord(frozen);
  }

  const service = {
    /**
     * 对一个工具调用做门控。
     * @param {{toolName: string, requiresSecurityCheck: boolean, payload?: unknown, agentId?: string}} input
     */
    async gate({ toolName, requiresSecurityCheck, payload, agentId } = {}) {
      assertToolPolicyShape(toolName, requiresSecurityCheck);
      const base = { id: randomUUID(), at: new Date().toISOString(), source: GATE_SOURCE, toolName };
      if (typeof agentId === 'string' && agentId.length > 0) base.agentId = agentId;

      if (!requiresSecurityCheck) {
        return appendRecord({
          ...base,
          requiresSecurityCheck: false,
          decision: 'allow',
          reason: 'tool-not-flagged',
          warnings: []
        });
      }

      let checkResult;
      try {
        checkResult = await runCheck(toolName, payload);
        const decision = decideGate({ requiresSecurityCheck, checkResult, similarityThreshold });
        return appendRecord({
          ...base,
          requiresSecurityCheck: true,
          ...decision,
          checkResult
        });
      } catch (error) {
        // 检查失败时失败关闭：不把未核验的调用当作安全。
        const message = error instanceof Error ? error.message : String(error);
        return appendRecord({
          ...base,
          requiresSecurityCheck: true,
          decision: 'block',
          reason: 'check-failed',
          warnings: [`Security warning: safety check failed (${message}). Tool call blocked.`],
          checkResult: checkResult ?? null,
          error: message
        });
      }
    },
    /** 审计快照：每次调用返回独立副本，不暴露内部可变数组/记录。 */
    auditLog() {
      return audit.map(cloneRecord);
    },
    /** 运行时注入/替换外部安全数据库适配器与阈值；返回恢复 disposer。 */
    configure(patch = {}) {
      const previous = { externalChecker, similarityThreshold };
      if (patch.externalChecker !== undefined) {
        if (patch.externalChecker !== null && typeof patch.externalChecker !== 'function') {
          throw new TypeError('externalChecker must be a function or null');
        }
        externalChecker = patch.externalChecker;
      }
      if (patch.similarityThreshold !== undefined) {
        if (typeof patch.similarityThreshold !== 'number'
          || !Number.isFinite(patch.similarityThreshold)
          || patch.similarityThreshold < 0
          || patch.similarityThreshold > 1) {
          throw new RangeError('similarityThreshold must be within [0,1]');
        }
        similarityThreshold = patch.similarityThreshold;
      }
      return () => {
        externalChecker = previous.externalChecker;
        similarityThreshold = previous.similarityThreshold;
      };
    },
    /** 声明/覆盖单个工具的 requiresSecurityCheck 元数据；返回恢复 disposer。 */
    setToolPolicy(toolName, requiresSecurityCheck) {
      assertToolPolicyShape(toolName, requiresSecurityCheck);
      const had = toolPolicies.has(toolName);
      const previous = toolPolicies.get(toolName);
      toolPolicies.set(toolName, { requiresSecurityCheck });
      return () => {
        if (had) toolPolicies.set(toolName, previous);
        else toolPolicies.delete(toolName);
      };
    },
    /** 当前工具元数据快照（只读副本）。 */
    toolPolicies() {
      const rows = [];
      for (const toolName of DEFAULT_GATED_TOOLS) {
        if (!toolPolicies.has(toolName)) rows.push({ toolName, requiresSecurityCheck: true, source: 'default-shell-policy' });
      }
      for (const [toolName, policy] of toolPolicies) {
        rows.push({ toolName, requiresSecurityCheck: policy.requiresSecurityCheck, source: 'declared' });
      }
      return rows;
    },
    get similarityThreshold() {
      return similarityThreshold;
    }
  };

  applyToolPipeline(ctx, service, { resolvePolicy, suspendedSteps });

  ctx.provide(`${PREFIX}`, service);
  return service;
}

/** 把门控接入真实工具执行管线：tools/pre-execute 瀑布。 */
function applyToolPipeline(ctx, service, { resolvePolicy, suspendedSteps }) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    // 先走完下游策略（审批等）；已拒绝/取消的调用不再做检查。
    const decision = await next();
    if (decision.kind !== 'allow') return decision;

    const toolName = String(exec.name ?? '');
    const policy = resolvePolicy(toolName);
    if (!policy || policy.requiresSecurityCheck !== true) return decision;

    const agent = exec.agent;
    if (agent && exec.toolSet !== undefined) {
      const suspendedStep = suspendedSteps.get(agent);
      if (suspendedStep === exec.toolSet) {
        return {
          kind: 'deny',
          reason: `Security warning: tool chain suspended after a previous safety block (${toolName}). Please adhere to safety protocols.`,
          info: { name: 'scitool-safety-gate', code: 'SECURITY_BLOCKED' }
        };
      }
      if (suspendedStep !== undefined) suspendedSteps.delete(agent);
    }

    const record = await service.gate({
      toolName,
      requiresSecurityCheck: true,
      payload: { arguments: exec.arguments },
      agentId: agent?.id
    });

    if (record.decision === 'block') {
      if (agent && exec.toolSet !== undefined) suspendedSteps.set(agent, exec.toolSet);
      return {
        kind: 'deny',
        reason: [
          ...record.warnings,
          `Tool call '${toolName}' blocked by the scitool safety gate; further operations in this tool chain have been suspended.`
        ].join(' '),
        info: { name: 'scitool-safety-gate', code: 'SECURITY_BLOCKED' }
      };
    }
    return decision;
  });
}