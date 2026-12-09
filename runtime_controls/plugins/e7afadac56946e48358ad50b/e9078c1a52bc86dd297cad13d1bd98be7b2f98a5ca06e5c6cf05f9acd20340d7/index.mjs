// LOCKED: false
// LOCKED: false
// 本插件是真实 DSH Profile 中的扩展服务：只注册 evalFeedbackBenchmarkService，
// 不改写 AgentFactory、不替换 ReAct 循环；反馈摘要由真实会话事件驱动，写入
// `plugin:` 命名空间的 ignorable 扩展记录（appendPluginRecord 契约）。
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'eval-feedback-benchmark';
export const inject = [];

const PREFIX = 'evalFeedbackBenchmark';
const SERVICE_NAME = `${PREFIX}Service`;
// appendPluginRecord 的类型语法：`plugin:` 加小写斜杠分段。
const RECORD_TYPE = 'plugin:eval-feedback-benchmark/feedback';
const HOST_SESSION_PACKAGE = '@deepseek-ai/dsh-session';

// ---------- 纯逻辑函数（可独立测试） ----------

function assertArray(v, label) {
  if (!Array.isArray(v)) throw new TypeError(`${label} must be an array`);
}

/** 基准比对：predicted/truth 为 {key: label} 映射，返回一致率与分歧清单 */
export function compareToBenchmark(predicted, truth) {
  if (!predicted || typeof predicted !== 'object') throw new TypeError('predicted must be an object');
  if (!truth || typeof truth !== 'object') throw new TypeError('truth must be an object');
  const keys = Object.keys(truth);
  if (keys.length === 0) throw new RangeError('truth must be non-empty');
  let agree = 0;
  const disagreements = [];
  const confusion = {};
  for (const k of keys) {
    const t = truth[k];
    const p = Object.prototype.hasOwnProperty.call(predicted, k) ? predicted[k] : null;
    const bucket = `${String(t)}=>${String(p)}`;
    confusion[bucket] = (confusion[bucket] || 0) + 1;
    if (p === t) agree += 1;
    else disagreements.push({ key: k, truth: t, predicted: p });
  }
  return {
    total: keys.length,
    agree,
    accuracy: agree / keys.length,
    disagreements,
    confusion,
  };
}

/** 标记基因回收率：topGenes 为按显著性排序的基因名数组，markers 为独立标记集 */
export function markerRecovery(topGenes, markers, topN = 200) {
  assertArray(topGenes, 'topGenes');
  assertArray(markers, 'markers');
  if (!Number.isInteger(topN) || topN <= 0) throw new RangeError('topN must be a positive integer');
  if (markers.length === 0) throw new RangeError('markers must be non-empty');
  const markerSet = new Set(markers);
  const top = topGenes.slice(0, topN);
  const recovered = top.filter((g) => markerSet.has(g));
  const recoveredSet = new Set(recovered);
  const union = new Set([...top, ...markerSet]);
  const inter = [...recoveredSet].filter((g) => markerSet.has(g)).length;
  return {
    topN: top.length,
    markerCount: markerSet.size,
    recovered: recoveredSet.size,
    coverage: recoveredSet.size / markerSet.size,
    jaccard: union.size === 0 ? 0 : inter / union.size,
  };
}

/** silhouette 分数：points 为数值向量数组，labels 为对应分组标签 */
export function silhouetteScore(points, labels) {
  assertArray(points, 'points');
  assertArray(labels, 'labels');
  if (points.length !== labels.length) throw new RangeError('points and labels length mismatch');
  if (points.length < 2) throw new RangeError('need at least 2 points');
  const dim = points[0].length;
  for (const p of points) {
    if (!Array.isArray(p) || p.length !== dim) throw new TypeError('points must be equal-length arrays');
    for (const x of p) if (typeof x !== 'number' || Number.isNaN(x)) throw new TypeError('point coords must be finite numbers');
  }
  const groups = new Map();
  labels.forEach((l, i) => {
    if (!groups.has(l)) groups.set(l, []);
    groups.get(l).push(i);
  });
  if (groups.size < 2) throw new RangeError('need at least 2 distinct labels');
  const dist = (a, b) => {
    let s = 0;
    for (let d = 0; d < dim; d += 1) {
      const diff = a[d] - b[d];
      s += diff * diff;
    }
    return Math.sqrt(s);
  };
  const scores = [];
  for (let i = 0; i < points.length; i += 1) {
    const own = groups.get(labels[i]);
    if (own.length <= 1) {
      scores.push(0);
      continue;
    }
    let aSum = 0;
    for (const j of own) if (j !== i) aSum += dist(points[i], points[j]);
    const a = aSum / (own.length - 1);
    let b = Infinity;
    for (const [label, idxs] of groups) {
      if (label === labels[i]) continue;
      let s = 0;
      for (const j of idxs) s += dist(points[i], points[j]);
      const mean = s / idxs.length;
      if (mean < b) b = mean;
    }
    const denom = Math.max(a, b);
    scores.push(denom === 0 ? 0 : (b - a) / denom);
  }
  const mean = scores.reduce((x, y) => x + y, 0) / scores.length;
  return { mean, perPoint: scores };
}

/** AUROC：scores 与 truth(0/1) 等长 */
export function auroc(scores, truth) {
  assertArray(scores, 'scores');
  assertArray(truth, 'truth');
  if (scores.length !== truth.length) throw new RangeError('scores and truth length mismatch');
  if (scores.length === 0) throw new RangeError('empty input');
  const pos = [];
  const neg = [];
  for (let i = 0; i < truth.length; i += 1) {
    if (truth[i] === 1) pos.push(scores[i]);
    else if (truth[i] === 0) neg.push(scores[i]);
    else throw new RangeError('truth must be 0 or 1');
  }
  if (pos.length === 0 || neg.length === 0) throw new RangeError('need both positive and negative labels');
  let wins = 0;
  for (const p of pos) for (const n of neg) {
    if (p > n) wins += 1;
    else if (p === n) wins += 0.5;
  }
  return wins / (pos.length * neg.length);
}

/** AUPRC：按分数降序计算 precision-recall 曲线下面积（平均精度） */
export function auprc(scores, truth) {
  assertArray(scores, 'scores');
  assertArray(truth, 'truth');
  if (scores.length !== truth.length) throw new RangeError('scores and truth length mismatch');
  if (scores.length === 0) throw new RangeError('empty input');
  const order = scores.map((s, i) => [s, truth[i], i]).sort((a, b) => b[0] - a[0]);
  const totalPos = truth.filter((t) => t === 1).length;
  if (totalPos === 0) throw new RangeError('need at least one positive label');
  let tp = 0;
  let fp = 0;
  let prevRecall = 0;
  let ap = 0;
  for (const [, t] of order) {
    if (t === 1) tp += 1;
    else fp += 1;
    const recall = tp / totalPos;
    const precision = tp / (tp + fp);
    ap += (recall - prevRecall) * precision;
    prevRecall = recall;
  }
  return ap;
}

/** 反馈规则：根据指标与阈值生成结构化反馈 */
export function buildFeedback(metrics, thresholds = {}) {
  if (!metrics || typeof metrics !== 'object') throw new TypeError('metrics must be an object');
  const rules = [];
  const t = {
    minAccuracy: thresholds.minAccuracy ?? 0.9,
    minMarkerCoverage: thresholds.minMarkerCoverage ?? 0.5,
    maxTechnicalSilhouette: thresholds.maxTechnicalSilhouette ?? 0.2,
    minAuroc: thresholds.minAuroc ?? 0.7,
  };
  if (typeof metrics.accuracy === 'number' && metrics.accuracy < t.minAccuracy) {
    rules.push({ rule: 'accuracy-below-threshold', value: metrics.accuracy, threshold: t.minAccuracy, action: 'review-disagreements-and-revise-extraction-rules' });
  }
  if (typeof metrics.markerCoverage === 'number' && metrics.markerCoverage < t.minMarkerCoverage) {
    rules.push({ rule: 'marker-coverage-below-threshold', value: metrics.markerCoverage, threshold: t.minMarkerCoverage, action: 'inspect-annotation-quality' });
  }
  if (typeof metrics.technicalSilhouette === 'number' && metrics.technicalSilhouette > t.maxTechnicalSilhouette) {
    rules.push({ rule: 'technical-silhouette-above-threshold', value: metrics.technicalSilhouette, threshold: t.maxTechnicalSilhouette, action: 'revisit-processing-parameters' });
  }
  if (typeof metrics.auroc === 'number' && metrics.auroc < t.minAuroc) {
    rules.push({ rule: 'auroc-below-threshold', value: metrics.auroc, threshold: t.minAuroc, action: 'revisit-representation-or-probe' });
  }
  return { passed: rules.length === 0, rules, thresholds: t };
}

// ---------- 宿主会话模块定位 ----------
// 生成型插件安装在不含外部依赖的隔离 Profile 中，裸导入无法解析宿主包；
// 这里按宿主约定（runtime/node_modules）用绝对 file: URL 载入同一份
// @deepseek-ai/dsh-session 实例，从而拿到 appendPluginRecord。

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function ancestorDirectories(start) {
  const out = [];
  if (typeof start !== 'string' || start.length === 0) return out;
  let dir;
  try {
    dir = resolve(start);
  } catch {
    return out;
  }
  for (;;) {
    out.push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

/** 收集可能指向宿主安装目录的根目录候选（插件目录、Node 可执行文件、cwd、环境变量、HOME、PATH）。 */
function hostRoots() {
  const roots = new Set();
  const add = (dir) => {
    for (const ancestor of ancestorDirectories(dir)) roots.add(ancestor);
  };
  add(dirname(fileURLToPath(import.meta.url)));
  add(dirname(process.execPath));
  add(process.cwd());
  for (const key of ['DSH_MED_RUNTIME', 'DSH_RUNTIME', 'DSH_INSTALL_DIR', 'DSH_HOME', 'DSH_MED_HOME']) {
    const value = process.env[key];
    if (typeof value === 'string' && value.length > 0) add(value);
  }
  try {
    const home = homedir();
    add(home);
    roots.add(join(home, '.local', 'share', 'dsh-med', 'runtime'));
    roots.add(join(home, '.dshmed', 'runtime'));
  } catch {
    // 无 HOME 时只用其余锚点
  }
  for (const entry of String(process.env.PATH ?? '').split(delimiter)) if (entry.length > 0) add(entry);
  return [...roots];
}

/** 载入宿主 session 模块，返回带 appendPluginRecord 的命名空间；找不到时返回 undefined。 */
async function loadHostSessionModule(ctx) {
  try {
    const direct = await import(HOST_SESSION_PACKAGE);
    if (typeof direct.appendPluginRecord === 'function') return direct;
  } catch {
    // 隔离 Profile 未声明依赖，继续按宿主安装目录定位
  }
  try {
    const loader = ctx && ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('loader') : undefined;
    if (loader && typeof loader.import === 'function') {
      const loaded = await loader.import(HOST_SESSION_PACKAGE);
      if (loaded && typeof loaded.appendPluginRecord === 'function') return loaded;
    }
  } catch {
    // 加载器不可用时继续
  }
  const segments = HOST_SESSION_PACKAGE.split('/');
  for (const root of hostRoots()) {
    const entry = join(root, 'node_modules', ...segments, 'lib', 'index.js');
    if (!isFile(entry)) continue;
    try {
      const loaded = await import(pathToFileURL(entry).href);
      if (loaded && typeof loaded.appendPluginRecord === 'function') return loaded;
    } catch {
      // 该候选不可用时尝试下一个锚点
    }
  }
  return undefined;
}

// ---------- 插件应用 ----------

export function apply(ctx, config = {}) {
  const thresholds = config.thresholds || {};
  const records = [];
  const maxRecords = Number.isInteger(config.maxRecords) && config.maxRecords > 0 ? config.maxRecords : 200;

  // 宿主模块异步载入；搜索失败时仍保留纯逻辑服务，只是不写会话扩展记录。
  let hostSession;
  const hostReady = loadHostSessionModule(ctx)
    .then((loaded) => {
      hostSession = loaded;
      return loaded;
    })
    .catch(() => undefined);

  /** 已登记但尚未写入真实会话日志的记录。 */
  const pending = [];
  let flushTimer;
  let flushAttempts = 0;
  let scheduled = false;

  function recordPayload(record, sessionId) {
    return {
      task: typeof record.task === 'string' ? record.task : null,
      metrics: record.metrics && typeof record.metrics === 'object' ? record.metrics : null,
      feedback: record.feedback,
      at: record.at,
      sessionId,
    };
  }

  function flush(session) {
    if (!session || typeof session.id !== 'string' || session.id.length === 0) return;
    if (!hostSession || typeof hostSession.appendPluginRecord !== 'function') return;
    while (pending.length > 0) {
      const record = pending[0];
      try {
        hostSession.appendPluginRecord(session, RECORD_TYPE, recordPayload(record, session.id));
        pending.shift();
      } catch {
        // 会话正在发布其他事件时拒绝重入；留待下一次事件或定时重试。
        break;
      }
    }
    if (pending.length === 0) {
      flushAttempts = 0;
      return;
    }
    if (flushAttempts >= 40) return;
    flushAttempts += 1;
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => flush(session), 10 + flushAttempts * 10);
  }

  function scheduleFlush(session) {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      flush(session);
    });
  }

  const service = {
    compareToBenchmark,
    markerRecovery,
    silhouetteScore,
    auroc,
    auprc,
    buildFeedback,
    record(entry) {
      if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
      const feedback = buildFeedback(entry.metrics || {}, thresholds);
      const rec = { ...entry, feedback, at: Date.now() };
      records.push(rec);
      pending.push(rec);
      if (records.length > maxRecords) {
        const dropped = records.shift();
        const index = pending.indexOf(dropped);
        if (index >= 0) pending.splice(index, 1);
      }
      return rec;
    },
    list() {
      return records.slice();
    },
    summary() {
      const total = records.length;
      const failed = records.filter((r) => !r.feedback.passed).length;
      return { total, failed, passed: total - failed };
    },
  };

  ctx.provide(SERVICE_NAME, service);

  // 真实回合事件驱动：回合开始/结束时把待写入的反馈摘要落到该会话的扩展记录。
  ctx.on(
    'session/event',
    (session, event) => {
      if (!event || typeof event !== 'object') return;
      if (pending.length === 0) return;
      const type = event.type;
      if (type !== 'turn/start' && type !== 'turn/end') return;
      scheduleFlush(session);
    },
    { global: true },
  );

  // 供测试/诊断等待宿主模块定位与写入链路就绪，不参与反馈决策。
  Object.defineProperty(service, 'ready', {
    enumerable: false,
    value: hostReady.then(() => typeof hostSession?.appendPluginRecord === 'function'),
  });

  return service;
}

export default { name, inject, apply };