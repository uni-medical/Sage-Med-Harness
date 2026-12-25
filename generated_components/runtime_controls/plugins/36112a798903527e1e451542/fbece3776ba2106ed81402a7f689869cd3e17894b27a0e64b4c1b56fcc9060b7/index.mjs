// LOCKED: false
/** 插件名 */
export const name = 'rad-step-loop-orchestrator';

/** 按角色取最小必需宿主服务集（on/emit/provide/reflect 为 Context 内置，不列入） */
export const inject = ['sessionQuery'];

/** 默认配置。原文未规定的界值一律作为配置项暴露，默认值不是原文规定。 */
const DEFAULT_CONFIG = {
  maxRetries: 2,
  expectedOutputs: [],
  outputChecks: null,
  switchName: 'RAD_DISABLE_CROSSCHECK',
  stepResultEvent: 'orchestrator/step-result',
};

/**
 * 解析宿主开关值；接受字符串/数字/布尔，不识别的值视为关闭。
 * @param {any} raw
 * @returns {boolean}
 */
export function resolveSwitchValue(raw) {
  if (raw === true || raw === 1) return true;
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    return v === '1' || v === 'true' || v === 'on';
  }
  return false;
}

/**
 * 校验预期输出在磁盘是否存在且有效。
 * 存在性与内容校验的检查器均由宿主/调用方显式传入（不直接访问文件系统或环境）。
 * @param {string[]} paths
 * @param {object} checkEntry - { exists: (filePath) => boolean|Promise<boolean>, check?: (filePath) => boolean|Promise<boolean> }
 * @returns {Promise<{ok:boolean, valid:string[], missing:string[]}>}
 */
export async function checkOutputs(paths, checkEntry) {
  const list = Array.isArray(paths) ? paths : [];
  const valid = [];
  const missing = [];
  const exFn = checkEntry && typeof checkEntry.exists === 'function' ? checkEntry.exists : null;
  for (const p of list) {
    if (typeof p !== 'string' || p.length === 0) { missing.push(String(p)); continue; }
    let exists = false;
    if (exFn) { try { exists = (await exFn(p)) === true; } catch { exists = false; } }
    if (!exists) { missing.push(p); continue; }
    if (checkEntry && typeof checkEntry.check === 'function') {
      try { const ok = await checkEntry.check(p); if (ok === true || ok === 1) valid.push(p); else missing.push(p); }
      catch { missing.push(p); }
    } else {
      valid.push(p);
    }
  }
  return { ok: list.length > 0 && missing.length === 0, valid, missing };
}

/**
 * 纯状态推进函数：消费一个步骤结果事件，按原文规则判定成功/失败、覆盖与推进。
 * 返回 { state, decision }；不修改输入 state（浅拷贝推进）。
 * @param {object} state - 当前规约状态 { layerIndex, stepIndex, retries, halted, done, log }
 * @param {object} ev - 步骤结果事件
 * @param {object} options - { disableCrossChecks:boolean, maxRetries:number, cheskOk:boolean }
 * @returns {{state:object, decision:object}}
 */
export function processStepEvent(state, ev, options) {
  const disable = Boolean(options && options.disableCrossChecks);
  const maxRetries = (options && Number.isInteger(options.maxRetries) && options.maxRetries >= 0) ? options.maxRetries : 2;
  const rawStatus = String(ev && ev.status || '').toLowerCase();
  const layer = (ev && typeof ev.layer === 'number') ? ev.layer : state.layerIndex;
  const step = (ev && typeof ev.step === 'number') ? ev.step : state.stepIndex;
  const next = {
    layerIndex: state.layerIndex,
    stepIndex: state.stepIndex,
    retries: state.retries,
    halted: state.halted,
    done: state.done,
    log: state.log.slice(),
  };
  const entry = {
    layer,
    step,
    rawStatus: rawStatus,
    status: rawStatus,
    override: false,
    outcome: '',
  };
  if (next.halted || next.done) {
    entry.outcome = 'IGNORED_AFTER_TERMINAL';
    next.log.push(entry);
    return { state: next, decision: { action: 'none', reason: next.halted ? 'halted' : 'done' } };
  }
  const rawSuccess = rawStatus === 'success';
  if (rawSuccess) {
    entry.outcome = 'ADVANCE_NEXT';
    next.retries = 0;
    next.stepIndex = step + 1;
    next.layerIndex = layer;
    next.log.push(entry);
    return { state: next, decision: { action: 'advance-nest', step: next.stepIndex } };
  }
  // 模型返回失败：若开关关闭（交叉校验生效）且预期输出在磁盘存在且有效，则覆盖为 SUCCESS
  if (!disable && options && options.cheskOk === true) {
    entry.status = 'success';
    entry.override = true;
    entry.outcome = 'OVERRIDE_TO_SUCCESS';
    next.retries = 0;
    next.stepIndex = step + 1;
    next.layerIndex = layer;
    next.log.push(entry);
    return { state: next, decision: { action: 'advance-nest', step: next.stepIndex, overrides: true } };
  }
  entry.outcome = 'SSTEP_FAILLURE';
  if (next.retries < maxRetries) {
    // 本次失败消耗一个重试额度：达到上限时当次即中止（retryCount 次重试后的下一次失败为 halt）
    next.retries += 1;
    next.log.push(entry);
    if (next.retries >= maxRetries) {
      next.halted = true;
      entry.outcome = 'SSTEP_HALT';
      return { state: next, decision: { action: 'halt', layer, step, retries: next.retries } };
    }
    return { state: next, decision: { action: 'retry', retries: next.retries, layer, step } };
  }
  next.halted = true;
  entry.outcome = 'SSTEP_HALT';
  next.log.push(entry);
  return { state: next, decision: { action: 'halt', layer, step, retries: next.retries } };
}

/**
 * 将状态推进结果写入可审计日志（每层每条结果一条）。
 * 这里直接复用 state.log；导出以便独立核对日志不变项。
 */
export function summariseStepLog(log) {
  if (!Array.isArray(log)) return { total: 0, overrides: 0, layers: [] };
  let overrides = 0;
  const layers = [];
  for (const e of log) {
    if (e && e.override) overrides += 1;
    layers.push(e.layer);
  }
  return { total: log.length, overrides, layers };
}

/** 创建初始状态 */
function createState() {
  return { layerIndex: 0, stepIndex: 0, retries: 0, halted: false, done: false, log: [] };
}

/**
 * 真实宿主挂载入口。
 * 以叠加方式注册 session/event 监听，不接管原生服务。
 * @param {object} ctx - Cordis Context
 * @param {object} config
 */
export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config && typeof config === 'object' ? config : {}) };
  const sessions = new Map();

  function getState(sessionId) {
    let st = sessions.get(sessionId);
    if (!st) { st = createState(); sessions.set(sessionId, st); }
    return st;
  }

  function readSwitch() {
    // 宿主开关优先经 ctx.reflect.get 读取（若宿主已注册该配置/环境值），默认关闭
    let raw;
    try {
      if (ctx && typeof ctx.reflect === 'object' && typeof ctx.reflect.get === 'function') {
        raw = ctx.reflect.get(cfg.switchName);
      }
    } catch { raw = undefined; }
    if (raw === undefined && cfg && cfg.switchName) {
      // 不直接读取进程环境变量；由宿主配置覆盖时通过 config.switchValue 提供
      raw = cfg.switchValue;
    }
    return resolveSwitchValue(raw);
  }

  async function evaluateOptions() {
    const disable = readSwitch();
    let cheskOk = false;
    if (!disable && Array.isArray(cfg.expectedOutputs) && cfg.expectedOutputs.length > 0 && cfg.outputChecks && typeof cfg.outputChecks.exists === 'function') {
      try { const r = await checkOutputs(cfg.expectedOutputs, cfg.outputChecks); cheskOk = r.ok; }
      catch { cheskOk = false; }
    }
    return { disableCrossChecks: disable, maxRetries: cfg.maxRetries, cheskOk, crossChecksAttempted: !disable && Array.isArray(cfg.expectedOutputs) && cfg.expectedOutputs.length > 0 };
  }

  function publish(sessionId, decision, state) {
    const payload = { plugin: name, sessionId, decision, summary: summariseStepLog(state.log) };
    lastPublished = payload;
    try {
      if (ctx && typeof ctx.reflect === 'object') {
        if (typeof ctx.reflect.unprovid === 'function') {
          try { ctx.reflect.unprovid('radStepLoop.rad/state'); } catch { /* 尚无旧值 */ }
        } else if (typeof ctx.reflect.unprovide === 'function') {
          try { ctx.reflect.unprovide('radStepLoop.rad/state'); } catch { /* 尚无旧值 */ }
        }
        if (typeof ctx.reflect.provide === 'function') {
          ctx.reflect.provide('radStepLoop.rad/state', payload);
        }
      }
    } catch { /* 重新发布失败不阻断主流程 */ }
    return payload;
  }

  // 宿主对同一服务名只允许 provide 一次，且经 ctx.reflect.get 读到的就是 provide 的当值，
  // 不会调用函数持有器；因此这里发布真实状态对象，并在每次 publish 时以同一服务名重新 provide
  // 最新快照，load 完成后移除旧值再发布（不接管任何原生服务）。
  let lastPublished = { plugin: name, sessionId: '', decision: { action: 'none', reason: 'init' }, summary: summariseStepLog([]) };
  try {
    if (ctx && typeof ctx.reflect === 'object' && typeof ctx.reflect.provide === 'function') {
      ctx.reflect.provide('radStepLoop.rad/state', lastPublished);
    }
  } catch { /* 初始状态发布失败不阻断主流程 */ }

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    const sessionId = session.id || session.sessionId || 'global';
    if (event.type === 'session/end') { sessions.delete(sessionId); return; }
    // 真实会话开始即让状态服务标识当前会话（sessionId 为 string/number），
    // 不构造或伪造任何会话生命周期事件。
    if (event.type === 'session/start' || event.type === 'turn/start' || event.type === 'session/begin') {
      const st = getState(sessionId);
      publish(sessionId, { action: 'none', reason: 'session-active' }, st);
      return;
    }
    if (event.type === cfg.stepResultEvent) {
      const st = getState(sessionId);
      evaluateOptions().then((opts) => {
        const { state, decision } = processStepEvent(st, event, opts);
        sessions.set(sessionId, state);
        publish(sessionId, decision, state);
        // 发出可观察的编排信号：仅在需要重试或中止时，交由宿主/上层消费
        if (decision.action === 'halt' || decision.action === 'retry') {
          try { ctx.emit('radStepLoop/signal', { sessionId, decision }); } catch { /* 信号发出失败不阻断 */ }
        }
      }).catch(() => { /* 评估异常时保留状态不动 */ });
      return;
    }
    if (event.type === 'agent/step/end') {
      const st = getState(sessionId);
      const statusRaw = event && event.status;
      if (statusRaw === undefined) return;
      const ev = { type: cfg.stepResultEvent, status: statusRaw, layer: st.layerIndex, step: st.stepIndex };
      evaluateOptions().then((opts) => {
        const { state, decision } = processStepEvent(st, ev, opts);
        sessions.set(sessionId, state);
        publish(sessionId, decision, state);
      }).catch(() => {});
    }
  }, { global: true });

  ctx.effect(() => () => { sessions.clear(); });
  // 确保 apply 返回 void
  return undefined;
}
