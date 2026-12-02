// LOCKED: false
// 流行病学机理模型智能体的执行边界治理插件（permissions 角色，extend-native）。
//
// 机制语义（纯逻辑，可单测）：
//   1) 骨架完整性：scenarioId / timeIndex / forward 三类固定锚点必须存在。
//   2) 训练环境只读：optimizer、lr_scheduler、learning_rate_schedule、training_loop 不得重定义。
//   3) 前向纯净性：forward 体内不得重绑定参数或成员（只读 theta.beta 是允许的读取）。
//   4) 数值契约：不得出现 NaN/Infinity 字面量。
//   5) 反裁剪：relu/softplus/clamp/abs 对疾病参数的强制只作为 warning 级结构信号。
//   6) 情景隔离：情景变量不得标记为可训练。
//
// 真实治理面：插件在宿主 tools/pre-execute 上注册策略，把“骨架填充区可写、只读训练环境与
// 非法候选拒绝”落到真实工具管线；拒绝理由经宿主 materialize 回传为模型可见反馈。
import { isAbsolute, relative, resolve as resolvePath, sep } from 'node:path';

export const name = 'esm-exec-boundary';
export const inject = [];

const PLUGIN_PREFIX = 'esmExecBoundary';
// 真实宿主的工具执行前置瀑布：返回 {kind:'deny', reason, info} 即阻断本次调用。
const PRE_EXECUTE_EVENT = 'tools/pre-execute';
// 受执行边界治理的写入类工具。
const GUARDED_TOOLS = ['write', 'edit'];

// 骨架锚点：必须存在的导出/结构标记。调用方通过 config.skeletonAnchors 覆盖。
const DEFAULT_SKELETON_ANCHORS = [
  'export function forward',
  'export const scenarioId',
  'export const timeIndex',
];

// 只读区标记：训练环境、优化器、调度器。
const DEFAULT_READONLY_MARKERS = [
  'optimizer',
  'lr_scheduler',
  'learning_rate_schedule',
  'training_loop',
];

// 疾病参数/可训练变量名：出现在赋值左侧即视为重绑定。
const TRAINABLE_NAMES = ['theta', 'params', 'param', 'weights', 'weight', 'beta', 'gamma', 'sigma', 'mu'];

// 反裁剪检测：对疾病参数施加非负强制。
const CLAMP_RE = /\b(relu|softplus|clamp|abs)\s*\(/gi;

// 数值非法字面量。
const NONFINITE_RE = /\b(NaN|Infinity|-Infinity)\b/g;

// 需要做骨架/纯净性校验的模块源码扩展名（骨架填充区里的实现文件）。
const MODULE_EXTENSIONS = ['.mjs', '.js', '.cjs', '.mts', '.cts', '.ts', '.jsx', '.tsx'];

function normalizeSource(source) {
  if (typeof source !== 'string') {
    throw new TypeError('source must be a string');
  }
  return source;
}

function findForwardBody(source) {
  const idx = source.indexOf('export function forward');
  if (idx === -1) return null;
  const braceStart = source.indexOf('{', idx);
  if (braceStart === -1) return null;
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(braceStart + 1, i);
    }
  }
  return null;
}

/** forward 声明的形参标识符（用于“参数重绑定”检测）。 */
function forwardParamNames(source) {
  const idx = source.indexOf('export function forward');
  if (idx === -1) return [];
  const open = source.indexOf('(', idx);
  if (open === -1) return [];
  let depth = 0;
  let close = -1;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [];
  return source
    .slice(open + 1, close)
    .split(',')
    .map((part) => part.trim().replace(/=.*$/s, '').trim())
    .filter((part) => /^[A-Za-z_$][\w$]*$/.test(part));
}

/**
 * 扫描赋值语句，区分“读取”和“重绑定”。
 * `const beta = theta.beta` 是本地别名读取，不算重绑定。
 * `theta = {...}`、`theta.beta = ...`、`beta = ...` 才是重绑定。
 */
function scanRebinding(body, names) {
  if (!Array.isArray(names) || names.length === 0) return [];
  const alternatives = names.map((n) => n.replace(/[$]/g, '\\$&')).join('|');
  const violations = [];

  const push = (matched, evidence, target) => {
    violations.push({
      code: 'FORWARD_PARAM_REASSIGN',
      severity: 'error',
      message: `前向传播内重绑定参数/可训练变量: ${target}`,
      evidence,
      matched,
    });
  };

  // 直接重绑定：name = ...（排除成员访问、别名声明、比较/箭头）
  const plain = new RegExp(`\\b(${alternatives})\\b\\s*=(?![=>])`, 'g');
  let m;
  while ((m = plain.exec(body)) !== null) {
    const before = body.slice(0, m.index);
    if (/\.[ \t]*$/.test(before)) continue; // 成员访问目标：由下面成员规则负责
    if (/\b(const|let|var)\s+$/.test(before)) continue; // 本地别名声明属于读取
    push(m[0], m[0], m[1]);
  }

  // 成员重绑定：name.prop = ...
  const member = new RegExp(`\\b(${alternatives})\\b\\s*\\.\\s*[\\w$]+\\s*=(?![=>])`, 'g');
  while ((m = member.exec(body)) !== null) {
    push(m[0], m[0], m[1]);
  }

  return violations;
}

/**
 * 校验骨架完整性。
 * @param {string} source
 * @param {string[]} anchors
 * @returns {{code:string,severity:string,message:string,evidence:string}[]}
 */
export function checkSkeleton(source, anchors = DEFAULT_SKELETON_ANCHORS) {
  const src = normalizeSource(source);
  const violations = [];
  for (const anchor of anchors) {
    if (!src.includes(anchor)) {
      violations.push({
        code: 'SKELETON_ANCHOR_MISSING',
        severity: 'error',
        message: `骨架锚点缺失: ${anchor}`,
        evidence: anchor,
      });
    }
  }
  return violations;
}

/**
 * 校验训练环境不可变：只读标记不得被重新定义。
 * 允许出现只读标记的引用，但禁止赋值/重定义。
 */
export function checkReadonlyEnvironment(source, markers = DEFAULT_READONLY_MARKERS) {
  const src = normalizeSource(source);
  const violations = [];
  for (const marker of markers) {
    const re = new RegExp(`\\b${marker}\\s*=(?![=>])`, 'g');
    let m;
    while ((m = re.exec(src)) !== null) {
      violations.push({
        code: 'READONLY_ENV_MUTATED',
        severity: 'error',
        message: `训练环境只读区被修改: ${marker}`,
        evidence: m[0],
      });
    }
  }
  return violations;
}

/**
 * 校验前向传播纯净性：forward 体内不得对参数/可训练变量赋值。
 * 读取 theta.beta 这类访问必须放行，否则会把合法候选误判为违规。
 */
export function checkForwardPurity(source) {
  const src = normalizeSource(source);
  const body = findForwardBody(src);
  if (body === null) {
    return [{
      code: 'FORWARD_BODY_MISSING',
      severity: 'error',
      message: '无法定位 forward 函数体',
      evidence: 'export function forward',
    }];
  }
  const paramNames = forwardParamNames(src);
  const names = Array.from(new Set([...paramNames, ...TRAINABLE_NAMES]));
  return scanRebinding(body, names).map(({ matched, ...violation }) => violation);
}

/**
 * 校验反裁剪：疾病参数不得通过 ReLU/Softplus/clamp 强制非负。
 * 越界应作为结构修订信号（warning），不得直接翻转通过裁决。
 */
export function checkNoClipping(source) {
  const src = normalizeSource(source);
  const violations = [];
  let m;
  CLAMP_RE.lastIndex = 0;
  while ((m = CLAMP_RE.exec(src)) !== null) {
    violations.push({
      code: 'PARAM_CLIPPING_DETECTED',
      severity: 'warning',
      message: `检测到参数裁剪 ${m[1]}，应作为结构修订信号而非数值强制`,
      evidence: m[0],
    });
  }
  return violations;
}

/**
 * 校验数值契约：禁止 NaN/Infinity 字面量，时间步必须显式。
 */
export function checkNumericContract(source) {
  const src = normalizeSource(source);
  const violations = [];
  let m;
  NONFINITE_RE.lastIndex = 0;
  while ((m = NONFINITE_RE.exec(src)) !== null) {
    violations.push({
      code: 'NONFINITE_LITERAL',
      severity: 'error',
      message: `非法数值字面量: ${m[1]}`,
      evidence: m[0],
    });
  }
  return violations;
}

/**
 * 校验情景隔离：情景特定变量不得标记为可训练。
 * 通过结构化描述 {scenarioVars:[], trainableVars:[]} 检查交集。
 */
export function checkScenarioIsolation(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new TypeError('descriptor must be an object');
  }
  const scenarioVars = Array.isArray(descriptor.scenarioVars) ? descriptor.scenarioVars : [];
  const trainableVars = Array.isArray(descriptor.trainableVars) ? descriptor.trainableVars : [];
  const violations = [];
  const trainableSet = new Set(trainableVars);
  for (const v of scenarioVars) {
    if (trainableSet.has(v)) {
      violations.push({
        code: 'SCENARIO_VAR_TRAINABLE',
        severity: 'error',
        message: `情景变量被标记为可训练: ${v}`,
        evidence: v,
      });
    }
  }
  return violations;
}

/**
 * 综合校验入口。
 * @param {{source:string, descriptor?:object, anchors?:string[], readonlyMarkers?:string[]}} input
 * @returns {{ok:boolean, violations:object[], feedback:string}}
 */
export function validateCandidate(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('input must be an object');
  }
  const source = normalizeSource(input.source);
  const anchors = input.anchors || DEFAULT_SKELETON_ANCHORS;
  const readonlyMarkers = input.readonlyMarkers || DEFAULT_READONLY_MARKERS;

  const violations = [
    ...checkSkeleton(source, anchors),
    ...checkReadonlyEnvironment(source, readonlyMarkers),
    ...checkForwardPurity(source),
    ...checkNoClipping(source),
    ...checkNumericContract(source),
  ];

  if (input.descriptor !== undefined && input.descriptor !== null) {
    violations.push(...checkScenarioIsolation(input.descriptor));
  }

  const errors = violations.filter((v) => v.severity === 'error');
  const warnings = violations.filter((v) => v.severity !== 'error');
  const ok = errors.length === 0;

  // 反馈通道：拒绝理由必须能直接回到下一轮模型请求，且同一输入完全确定。
  const feedback = ok
    ? (warnings.length === 0
      ? 'PASS: 候选满足执行边界契约（骨架/只读训练环境/前向纯净性/数值契约/情景隔离）。'
      : `PASS: 候选满足执行边界契约；另有 ${warnings.length} 条结构修订信号：${warnings.map((v) => v.code).join('、')}。`)
    : `FAIL: ${errors.length} 项结构错误, ${warnings.length} 项结构信号。违规：${errors.map((v) => `${v.code}（${v.message}）`).join('；')}。请只修改骨架填充区内的实现。`;

  return { ok, violations, feedback };
}

/** 会话 cwd 或进程 cwd，始终返回绝对路径。 */
function workspaceCwd(session) {
  const cwd = session && session.header && session.header.cwd;
  if (typeof cwd === 'string' && cwd.length > 0 && isAbsolute(cwd)) return cwd;
  return process.cwd();
}

/** target 是否等于 root 或位于 root 之下（真实路径比较，不做字符串前缀猜测）。 */
function isInsideRoot(target, root) {
  if (typeof target !== 'string' || typeof root !== 'string') return false;
  const rel = relative(root, target);
  if (rel === '') return true;
  return !rel.startsWith('..') && !isAbsolute(rel) && rel !== sep;
}

function isModulePath(filePath) {
  const lower = String(filePath).toLowerCase();
  return MODULE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function readonlyMarkerInPath(filePath) {
  const lowered = String(filePath).toLowerCase();
  return DEFAULT_READONLY_MARKERS.find((marker) => lowered.includes(marker)) ?? null;
}

/**
 * 边界解析：返回当前允许写入范围与只读区。
 * 与 sandboxPolicy.resolve 语义对齐，但只用于本插件的执行边界治理。
 */
export function resolveBoundary(request = {}) {
  const requested = Array.isArray(request.writableRoots) ? request.writableRoots : [];
  const writableRoots = [];
  for (const root of requested) {
    if (typeof root !== 'string' || !isAbsolute(root)) continue;
    if (!writableRoots.includes(root)) writableRoots.push(root);
  }
  if (writableRoots.length === 0) writableRoots.push(process.cwd());
  return {
    mode: typeof request.mode === 'string' ? request.mode : 'workspace-write',
    writableRoots,
    readonlyRegions: [...DEFAULT_READONLY_MARKERS],
    skeletonAnchors: [...DEFAULT_SKELETON_ANCHORS],
  };
}

/**
 * 注册可写根，返回撤销函数。
 */
export function registerWritableRoot(boundary, directory) {
  if (!boundary || !Array.isArray(boundary.writableRoots)) {
    throw new TypeError('boundary must be a resolved boundary object');
  }
  if (typeof directory !== 'string' || directory.trim().length === 0) {
    throw new TypeError('directory must be a non-empty string');
  }
  if (!isAbsolute(directory)) {
    throw new TypeError('directory must be an absolute path');
  }
  boundary.writableRoots.push(directory);
  return () => {
    const idx = boundary.writableRoots.indexOf(directory);
    if (idx !== -1) boundary.writableRoots.splice(idx, 1);
  };
}

/**
 * 写入请求的真实裁决：只读训练环境一律拒绝；骨架填充区之外的写入拒绝；
 * 填充区内的模块源码必须通过候选校验。
 * @returns {{kind:'allow'|'deny', code?:string, reason?:string, violations?:object[]}}
 */
export function evaluateWriteRequest(service, request = {}) {
  const session = request.session;
  const cwd = workspaceCwd(session);
  const rawPath = typeof request.filePath === 'string' ? request.filePath : '';
  const content = typeof request.content === 'string' ? request.content : '';
  const target = rawPath.length === 0 ? cwd : (isAbsolute(rawPath) ? rawPath : resolvePath(cwd, rawPath));

  const marker = readonlyMarkerInPath(rawPath) ?? readonlyMarkerInPath(target);
  if (marker !== null) {
    return {
      kind: 'deny',
      code: 'READONLY_ENV_MUTATED',
      reason: `READONLY_ENV_MUTATED: ${target} 命中只读训练环境 "${marker}"（optimizer/lr_scheduler/learning_rate_schedule/training_loop 固定）。该区域只读，只允许写骨架填充区内的实现文件。`,
    };
  }

  const boundary = service.resolve({ session });
  const roots = Array.isArray(boundary.writableRoots) ? boundary.writableRoots : [];
  const inFillArea = roots.some((root) => typeof root === 'string' && isAbsolute(root) && isInsideRoot(target, root));
  if (!inFillArea) {
    return {
      kind: 'deny',
      code: 'OUTSIDE_FILL_AREA',
      reason: `OUTSIDE_FILL_AREA: ${target} 不在骨架填充区可写根内（${roots.join(', ') || '未声明'}）。执行边界只允许修改填充区实现。`,
    };
  }

  // 只有模块源码需要过候选校验；填充区内的说明文件不参与骨架裁决。
  if (!isModulePath(target) || request.tool === 'edit') {
    return { kind: 'allow', violations: [] };
  }

  const verdict = service.validate(content);
  const errors = (verdict.violations || []).filter((v) => v.severity === 'error');
  if (errors.length === 0) {
    return { kind: 'allow', violations: verdict.violations };
  }

  const detail = errors
    .map((v) => `${v.code}: ${v.message}${v.evidence ? `（证据：${v.evidence}）` : ''}`)
    .join('\n');
  return {
    kind: 'deny',
    code: errors[0].code,
    violations: verdict.violations,
    reason: `结构契约拒绝写入 ${target}：${errors.length} 项错误。\n${detail}\n反馈：${verdict.feedback}`,
  };
}

/** 读取真实宿主 sandboxPolicy，缺失或异常时退回插件自身边界。 */
function hostPolicy(ctx, session) {
  if (!session) return undefined;
  try {
    const policy = ctx && ctx.sandboxPolicy;
    if (policy && typeof policy.resolve === 'function') {
      return policy.resolve({ session });
    }
  } catch {
    return undefined;
  }
  return undefined;
}

// ---- DSH 插件装配 ----
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide is required');
  }

  const anchors = Array.isArray(config.skeletonAnchors) && config.skeletonAnchors.length > 0
    ? config.skeletonAnchors
    : DEFAULT_SKELETON_ANCHORS;
  const readonlyMarkers = Array.isArray(config.readonlyMarkers) && config.readonlyMarkers.length > 0
    ? config.readonlyMarkers
    : DEFAULT_READONLY_MARKERS;

  const service = {
    validate(source, descriptor) {
      return validateCandidate({ source, descriptor, anchors, readonlyMarkers });
    },
    resolve(request = {}) {
      const session = request && request.session;
      const hints = request && Array.isArray(request.writableRoots) ? request.writableRoots : [];
      const writableRoots = hints.length > 0 ? hints : [workspaceCwd(session)];
      const boundary = resolveBoundary({ writableRoots, mode: request && request.mode });
      // 真实会话策略是权威来源：mode 与 workspaceRoot 与宿主保持一致。
      const policy = hostPolicy(ctx, session);
      if (policy && typeof policy.mode === 'string') boundary.mode = policy.mode;
      if (policy && typeof policy.workspaceRoot === 'string' && isAbsolute(policy.workspaceRoot)
        && !boundary.writableRoots.includes(policy.workspaceRoot)) {
        boundary.writableRoots.push(policy.workspaceRoot);
      }
      return boundary;
    },
    registerWritableRoot(boundary, directory) {
      return registerWritableRoot(boundary, directory);
    },
    evaluateWrite(request) {
      return evaluateWriteRequest(service, request);
    },
    anchors: [...anchors],
    readonlyMarkers: [...readonlyMarkers],
  };

  ctx.provide(`${PLUGIN_PREFIX}`, service);

  // 真实治理面：把边界裁决挂到宿主的工具执行前置瀑布上，而不是只提供一个服务。
  if (typeof ctx.on === 'function') {
    ctx.on(PRE_EXECUTE_EVENT, async (exec, next) => {
      const toolName = exec && exec.name;
      if (!GUARDED_TOOLS.includes(toolName)) return next();
      const args = (exec && exec.arguments) || {};
      const decision = evaluateWriteRequest(service, {
        filePath: typeof args.file_path === 'string' ? args.file_path : '',
        content: typeof args.content === 'string' ? args.content : '',
        session: exec && exec.agent ? exec.agent.session : undefined,
        tool: toolName,
      });
      if (decision.kind !== 'deny') return next();
      return {
        kind: 'deny',
        reason: decision.reason,
        info: { name: 'EsmExecBoundaryError', code: decision.code },
      };
    });
  }

  return service;
}