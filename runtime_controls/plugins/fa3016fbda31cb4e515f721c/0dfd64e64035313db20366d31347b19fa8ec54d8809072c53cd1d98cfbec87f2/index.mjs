// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const NAME = 'y-knot-draft-orchestrator';
const VERSION = '0.2.0';

// ---------- 纯逻辑：FHIR 资源抽取 ----------

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function getPath(obj, path) {
  if (!path) return obj;
  let cur = obj;
  for (const seg of path.split('.')) {
    if (cur === undefined || cur === null) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (Number.isInteger(idx)) {
        cur = cur[idx];
      } else {
        cur = cur.map((x) => (x == null ? undefined : x[seg]));
      }
    } else {
      cur = cur[seg];
    }
  }
  return cur;
}

function flattenStrings(value, out) {
  if (value === undefined || value === null) return out;
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
    return out;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
    return out;
  }
  if (Array.isArray(value)) {
    for (const v of value) flattenStrings(v, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const k of Object.keys(value)) flattenStrings(value[k], out);
  }
  return out;
}

/**
 * 从 FHIR Bundle 中按片段声明抽取输入文本。
 * fragment: { id, label, resourceTypes?: string[], fields?: string[], maxChars?: number }
 * 返回 { fragmentId, label, matched: number, text, truncated }
 */
export function extractFragmentInput(bundle, fragment) {
  if (!fragment || typeof fragment !== 'object') {
    throw new TypeError('fragment must be an object');
  }
  if (typeof fragment.id !== 'string' || fragment.id.length === 0) {
    throw new TypeError('fragment.id must be a non-empty string');
  }
  const entries = asArray(bundle && bundle.entry);
  const types = asArray(fragment.resourceTypes).filter((t) => typeof t === 'string');
  const fields = asArray(fragment.fields).filter((f) => typeof f === 'string');
  const maxChars = Number.isInteger(fragment.maxChars) && fragment.maxChars > 0 ? fragment.maxChars : 4000;

  const lines = [];
  let matched = 0;
  for (const entry of entries) {
    const resource = entry && entry.resource;
    if (!resource || typeof resource !== 'object') continue;
    if (types.length > 0 && !types.includes(resource.resourceType)) continue;
    matched += 1;
    const parts = [];
    if (fields.length === 0) {
      flattenStrings(resource, parts);
    } else {
      for (const f of fields) flattenStrings(getPath(resource, f), parts);
    }
    if (parts.length > 0) {
      lines.push(`[${resource.resourceType}] ${parts.join(' | ')}`);
    }
  }

  let text = lines.join('\n');
  let truncated = false;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }
  return {
    fragmentId: fragment.id,
    label: typeof fragment.label === 'string' ? fragment.label : fragment.id,
    matched,
    text,
    truncated,
  };
}

/** 片段时限的公开配置名（文档/计划/触发入口均接受，取首个有效正数）。 */
const TIMEOUT_KEYS = ['timeoutMs', 'timeout', 'fragmentTimeoutMs'];

/**
 * 读取片段时限配置。返回正整数毫秒，未配置时返回 null（表示不设时限）。
 * 时限只约束单次执行器尝试，不改变成功/失败的其它语义。
 */
export function readTimeout(source) {
  if (!source || typeof source !== 'object') return null;
  for (const key of TIMEOUT_KEYS) {
    const raw = source[key];
    const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

/**
 * 校验并规范化文档类型计划。
 * plan: { documentType, fragments: [{id,label,resourceTypes,fields,maxChars}],
 *         concurrency?, maxAttempts?, timeoutMs?|timeout?|fragmentTimeoutMs? }
 */
export function normalizePlan(plan) {
  if (!plan || typeof plan !== 'object') throw new TypeError('plan must be an object');
  if (typeof plan.documentType !== 'string' || plan.documentType.length === 0) {
    throw new TypeError('plan.documentType must be a non-empty string');
  }
  const fragments = asArray(plan.fragments);
  if (fragments.length === 0) throw new TypeError('plan.fragments must be non-empty');
  const seen = new Set();
  const norm = fragments.map((f, i) => {
    if (!f || typeof f !== 'object') throw new TypeError(`fragments[${i}] must be an object`);
    if (typeof f.id !== 'string' || f.id.length === 0) {
      throw new TypeError(`fragments[${i}].id must be a non-empty string`);
    }
    if (seen.has(f.id)) throw new TypeError(`duplicate fragment id: ${f.id}`);
    seen.add(f.id);
    return {
      id: f.id,
      label: typeof f.label === 'string' ? f.label : f.id,
      resourceTypes: asArray(f.resourceTypes).filter((t) => typeof t === 'string'),
      fields: asArray(f.fields).filter((x) => typeof x === 'string'),
      maxChars: Number.isInteger(f.maxChars) && f.maxChars > 0 ? f.maxChars : 4000,
    };
  });
  const concurrency = Number.isInteger(plan.concurrency) && plan.concurrency > 0 ? plan.concurrency : 1;
  const maxAttempts = Number.isInteger(plan.maxAttempts) && plan.maxAttempts > 0 ? plan.maxAttempts : 1;
  return { documentType: plan.documentType, fragments: norm, concurrency, maxAttempts, timeoutMs: readTimeout(plan) };
}

/**
 * 合成片段输出为完整草稿。按计划顺序，跳过失败/超时片段并记录。
 */
export function synthesizeDraft(plan, fragmentResults) {
  const byId = new Map();
  for (const r of asArray(fragmentResults)) {
    if (r && typeof r.fragmentId === 'string') byId.set(r.fragmentId, r);
  }
  const sections = [];
  const missing = [];
  for (const f of plan.fragments) {
    const r = byId.get(f.id);
    if (!r || r.status !== 'ok' || typeof r.output !== 'string' || r.output.trim().length === 0) {
      missing.push(f.id);
      continue;
    }
    sections.push({ fragmentId: f.id, label: f.label, text: r.output.trim() });
  }
  const text = sections.map((s) => `${s.label}: ${s.text}`).join('\n');
  return {
    documentType: plan.documentType,
    text,
    sections,
    missingFragments: missing,
    complete: missing.length === 0,
  };
}

function isTimeoutError(err) {
  return Boolean(
    err &&
      (err.code === 'FRAGMENT_TIMEOUT' ||
        err.name === 'FragmentTimeoutError' ||
        err.timeout === true),
  );
}

function timeoutError(task, timeoutMs) {
  const err = new Error(`fragment ${task.fragmentId} exceeded fragment timeout of ${timeoutMs}ms`);
  err.name = 'FragmentTimeoutError';
  err.code = 'FRAGMENT_TIMEOUT';
  err.timeout = true;
  err.timeoutMs = timeoutMs;
  return err;
}

/**
 * 执行一次片段尝试。配置了时限时用 Promise.race 收敛，并给执行器一个可取消信号；
 * 未配置时限时保持原有 await 语义（不额外注入任何行为）。
 */
async function runExecutorAttempt(executor, task, timeoutMs) {
  if (!timeoutMs) return executor(task);
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = timeoutError(task, timeoutMs);
      try {
        controller.abort(err);
      } catch {
        /* 取消失败不影响超时收敛 */
      }
      reject(err);
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => executor(task, { signal: controller.signal, timeoutMs })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 确定性调度：按并发度推进片段任务，执行器为 async (task) => string。
 * 失败按 maxAttempts 重试；单次尝试超过 timeoutMs 以 status='timeout' 终止该片段
 * （超时是终态，不再重试，避免重复堆积已挂起的调用），并计入缺失片段。
 * 返回有序结果数组。
 */
export async function runFragmentTasks(plan, tasks, executor, options = {}) {
  if (typeof executor !== 'function') throw new TypeError('executor must be a function');
  const concurrency = Number.isInteger(options.concurrency) && options.concurrency > 0
    ? options.concurrency
    : plan.concurrency;
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts > 0
    ? options.maxAttempts
    : plan.maxAttempts;
  const timeoutMs = readTimeout(options) ?? plan.timeoutMs ?? null;
  const results = new Array(tasks.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const i = cursor;
      cursor += 1;
      if (i >= tasks.length) return;
      const task = tasks[i];
      let attempts = 0;
      let lastError = null;
      let output = null;
      let timedOut = false;
      while (attempts < maxAttempts) {
        attempts += 1;
        let out;
        try {
          out = await runExecutorAttempt(executor, task, timeoutMs);
        } catch (err) {
          lastError = err && err.message ? err.message : String(err);
          if (isTimeoutError(err)) {
            timedOut = true;
            break;
          }
          continue;
        }
        if (typeof out !== 'string') {
          lastError = 'executor must return a string';
          continue;
        }
        output = out;
        lastError = null;
        break;
      }
      if (timedOut) {
        results[i] = { fragmentId: task.fragmentId, status: 'timeout', attempts, error: lastError, output: '' };
      } else {
        results[i] = output === null
          ? { fragmentId: task.fragmentId, status: 'failed', attempts, error: lastError, output: '' }
          : { fragmentId: task.fragmentId, status: 'ok', attempts, error: null, output };
      }
    }
  }

  const workers = [];
  const n = Math.min(concurrency, Math.max(tasks.length, 1));
  for (let k = 0; k < n; k += 1) workers.push(worker());
  await Promise.all(workers);
  return results;
}

// ---------- 插件本体 ----------

export const name = NAME;
export const inject = [];
export const SERVICE_KEY = `${NAME}.orchestrator`;

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const plans = new Map();
  const jobs = new Map();
  const batchQueue = [];
  const listeners = new Set();

  function emit(event) {
    for (const fn of listeners) {
      try { fn(event); } catch { /* 观察者异常不影响编排 */ }
    }
  }

  function registerPlan(plan) {
    const norm = normalizePlan(plan);
    plans.set(norm.documentType, norm);
    return norm;
  }

  function buildTasks(plan, bundle) {
    return plan.fragments.map((f) => {
      const input = extractFragmentInput(bundle, f);
      return {
        fragmentId: f.id,
        label: f.label,
        documentType: plan.documentType,
        inputText: input.text,
        matched: input.matched,
        truncated: input.truncated,
      };
    });
  }

  async function executeJob(job, executor) {
    const plan = plans.get(job.documentType);
    if (!plan) throw new Error(`unknown documentType: ${job.documentType}`);
    job.status = 'running';
    job.startedAt = Date.now();
    emit({ type: 'job/start', jobId: job.id, documentType: job.documentType, trigger: job.trigger });
    const tasks = buildTasks(plan, job.bundle);
    const results = await runFragmentTasks(plan, tasks, executor, {
      concurrency: job.concurrency,
      maxAttempts: job.maxAttempts,
      timeoutMs: job.timeoutMs ?? plan.timeoutMs ?? null,
    });
    const draft = synthesizeDraft(plan, results);
    job.status = draft.complete ? 'completed' : 'partial';
    job.finishedAt = Date.now();
    job.fragmentResults = results;
    job.draft = draft;
    emit({
      type: 'job/end',
      jobId: job.id,
      documentType: job.documentType,
      status: job.status,
      missingFragments: draft.missingFragments,
    });
    return job;
  }

  const service = {
    registerPlan,
    listPlans() {
      return [...plans.values()].map((p) => ({ documentType: p.documentType, fragments: p.fragments.map((f) => f.id) }));
    },
    /** 实时触发：模拟 OCS 医嘱式 draft creation 请求 */
    async triggerRealtime({ documentType, bundle, executor, concurrency, maxAttempts, requestId, ...rest } = {}) {
      if (typeof executor !== 'function') throw new TypeError('executor is required');
      const plan = plans.get(documentType);
      if (!plan) throw new Error(`unknown documentType: ${documentType}`);
      const job = {
        id: requestId || randomUUID(),
        documentType,
        trigger: 'realtime',
        bundle,
        concurrency: Number.isInteger(concurrency) && concurrency > 0 ? concurrency : plan.concurrency,
        maxAttempts: Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : plan.maxAttempts,
        timeoutMs: readTimeout(rest) ?? plan.timeoutMs ?? null,
        status: 'queued',
        createdAt: Date.now(),
      };
      jobs.set(job.id, job);
      return executeJob(job, executor);
    },
    /** 定时批处理：入队，随后由 drainBatch 统一执行 */
    enqueueBatch({ documentType, bundle, requestId, ...rest } = {}) {
      const plan = plans.get(documentType);
      if (!plan) throw new Error(`unknown documentType: ${documentType}`);
      const job = {
        id: requestId || randomUUID(),
        documentType,
        trigger: 'batch',
        bundle,
        concurrency: plan.concurrency,
        maxAttempts: plan.maxAttempts,
        timeoutMs: readTimeout(rest) ?? plan.timeoutMs ?? null,
        status: 'queued',
        createdAt: Date.now(),
      };
      jobs.set(job.id, job);
      batchQueue.push(job.id);
      emit({ type: 'batch/enqueued', jobId: job.id, documentType });
      return job.id;
    },
    pendingBatch() {
      return batchQueue.slice();
    },
    async drainBatch(executor, options = {}) {
      if (typeof executor !== 'function') throw new TypeError('executor is required');
      const ids = batchQueue.splice(0, batchQueue.length);
      const out = [];
      const timeoutOverride = readTimeout(options);
      for (const id of ids) {
        const job = jobs.get(id);
        if (!job) continue;
        if (Number.isInteger(options.concurrency) && options.concurrency > 0) job.concurrency = options.concurrency;
        if (Number.isInteger(options.maxAttempts) && options.maxAttempts > 0) job.maxAttempts = options.maxAttempts;
        if (timeoutOverride !== null) job.timeoutMs = timeoutOverride;
        out.push(await executeJob(job, executor));
      }
      return out;
    },
    getJob(id) {
      return jobs.get(id) || null;
    },
    /** 返回可回传 EHR 的草稿信封 */
    toEhrEnvelope(jobId) {
      const job = jobs.get(jobId);
      if (!job) throw new Error(`unknown job: ${jobId}`);
      if (!job.draft) throw new Error(`job not finished: ${jobId}`);
      return {
        requestId: job.id,
        documentType: job.documentType,
        trigger: job.trigger,
        status: job.status,
        draftText: job.draft.text,
        sections: job.draft.sections.map((s) => ({ fragmentId: s.fragmentId, label: s.label })),
        missingFragments: job.draft.missingFragments,
        fragmentAttempts: job.fragmentResults.map((r) => ({ fragmentId: r.fragmentId, status: r.status, attempts: r.attempts })),
      };
    },
    onEvent(fn) {
      if (typeof fn !== 'function') throw new TypeError('listener must be a function');
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      listeners.clear();
      batchQueue.length = 0;
    });
  }

  if (config && Array.isArray(config.plans)) {
    for (const p of config.plans) registerPlan(p);
  }

  return service;
}

export default { name, inject, apply };