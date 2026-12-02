// LOCKED: false
// LOCKED: false
/**
 * PathAgent 自反思证据充分性评价器（DSH 机制插件，harness role: evaluationFeedback）。
 *
 * 论文机制（PathAgent, Algorithm 1 / §3.2–3.5）：每轮由 Executor 给出预测与反思，
 * 反思输出结构化 Yes/No；No 时给出缺失信息 It、是否放大 Z 以及放大倍数 Mt 与位置；
 * Yes 时以“证据充分”结束循环；连续不足达到上限 T（论文取 5）则以轮次上限结束。
 *
 * 本插件只承担“评价/反馈”这一能力接缝，不创建 Agent、不替换 agent-loop、不接管工具执行：
 *  - 反思的真实载体是模型输出，即原生会话中的 assistant/message（source.kind=model）。
 *    插件通过全局 session/event 观察者读取该消息的文本 JSON，解析 sufficient /
 *    prediction / currentMagnification / missing_info，并交给评价器决策 conclude|zoom|explore。
 *  - 证据不足且未终止时，插件在回合边界（step/end 或 turn/end）通过原生 agent.followup
 *    把缺失信息与放大倍数/位置作为一条 source.kind=user 的反馈消息交回同一 Agent，
 *    由原生 agent-loop 自己开启下一回合、发出下一次真实模型请求。
 *  - 插件不写任何自定义会话事件：审计/持久化沿用宿主已有事件，避免破坏原生会话重放。
 *  - 检索、放大与形态学描述仍由真实 Agent 在原生循环内调用外部能力完成；
 *    本插件只决定“继续（携带什么证据）/结束”。
 */

const PLUGIN_NAME = 'pathagent-self-reflect-evaluator';
const SERVICE_KEY = 'pathagentSelfReflect';
const DEFAULT_MAX_ROUNDS = 5;

const SUFFICIENCY = Object.freeze({ YES: 'Yes', NO: 'No' });

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeText(v) {
  return typeof v === 'string' ? v.trim() : '';
}

/** 去掉可选的 ```json 围栏。 */
function unfence(text) {
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fence ? fence[1].trim() : text;
}

/** 读取消息文本（content 中 type=text 的块按行拼接）。 */
export function textOfMessage(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * 解析 Executor 自反思输出。仅接受 JSON 对象（可带 ```json 围栏）。
 * 返回 {ok:true, sufficient:'Yes'|'No'} 或 {ok:false, reason}。
 */
export function parseReflection(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'reflection-not-string' };
  }
  let text = raw.trim();
  if (text === '') return { ok: false, reason: 'reflection-empty' };
  text = unfence(text);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'reflection-not-json' };
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: 'reflection-not-object' };
  const verdict = parsed.sufficient;
  if (typeof verdict !== 'string') return { ok: false, reason: 'sufficient-missing' };
  const norm = verdict.trim().toLowerCase();
  if (norm === 'yes' || norm === 'true') return { ok: true, sufficient: SUFFICIENCY.YES };
  if (norm === 'no' || norm === 'false') return { ok: true, sufficient: SUFFICIENCY.NO };
  return { ok: false, reason: 'sufficient-invalid' };
}

/**
 * 从真实模型输出文本中定位反思 JSON 对象：先试整段/围栏内容，再按花括号平衡扫描，
 * 只接受含字符串 sufficient 字段的 JSON 对象。非 JSON 或缺少 sufficient 时返回 null，
 * 从而绝不会把自由文本误判为“证据充分”。
 */
export function parseReflectionOutput(text) {
  if (typeof text !== 'string') return null;
  const whole = text.trim();
  if (whole === '') return null;
  const candidates = [whole];
  const fenced = whole.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());

  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < whole.length; index += 1) {
    const ch = whole[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = index;
      depth += 1;
      continue;
    }
    if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        candidates.push(whole.slice(start, index + 1));
        start = -1;
      }
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (isPlainObject(parsed) && typeof parsed.sufficient === 'string') return parsed;
    } catch {
      /* 尝试下一个候选 */
    }
  }
  return null;
}

/**
 * 规范化放大倍数：接受 '20x' / '20X' / '20×' / 20。
 * 返回标准字符串或 null。
 */
export function normalizeMagnification(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return `${value}x`;
  }
  if (typeof value !== 'string') return null;
  const m = value.trim().toLowerCase().replace(/×/g, 'x').match(/^(\d+(?:\.\d+)?)\s*x?$/);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  return `${num}x`;
}

/**
 * 校验放大建议：倍数必须可规范化、严格大于当前倍数，位置必须是二元有限数坐标。
 */
export function validateZoomRecommendation(rec, currentMagnification) {
  if (!isPlainObject(rec)) return { ok: false, reason: 'zoom-not-object' };
  const target = normalizeMagnification(rec.zoomTo ?? rec['zoom to']);
  if (!target) return { ok: false, reason: 'zoom-target-invalid' };
  const current = normalizeMagnification(currentMagnification);
  if (!current) return { ok: false, reason: 'current-magnification-invalid' };
  const toNum = (s) => Number(s.replace('x', ''));
  if (toNum(target) <= toNum(current)) {
    return { ok: false, reason: 'zoom-not-higher' };
  }
  const loc = rec.location;
  if (!Array.isArray(loc) || loc.length !== 2 || !loc.every((n) => Number.isFinite(n))) {
    return { ok: false, reason: 'zoom-location-invalid' };
  }
  return { ok: true, zoomTo: target, location: [loc[0], loc[1]] };
}

/**
 * 解析缺失信息输出：接受 JSON 文本（可带围栏）、数组或单个对象。
 * 每项需含 missing_info 字符串；zoom_recommendation 为 Yes/No。
 * 任一放大建议非法时整体不可用于放大（返回 ok:false），调用方据此走 explore。
 */
export function parseMissingInfo(raw, currentMagnification) {
  let items;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    let text = raw.trim();
    if (text === '') return { ok: false, reason: 'missing-info-empty' };
    text = unfence(text);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'missing-info-not-json' };
    }
    items = Array.isArray(parsed) ? parsed : [parsed];
  } else if (isPlainObject(raw)) {
    items = [raw];
  } else {
    return { ok: false, reason: 'missing-info-not-string' };
  }
  if (items.length === 0) return { ok: false, reason: 'missing-info-empty-list' };
  const out = [];
  for (const item of items) {
    if (!isPlainObject(item)) return { ok: false, reason: 'missing-info-item-not-object' };
    const info = normalizeText(item.missing_info ?? item.missingInfo);
    if (info === '') return { ok: false, reason: 'missing-info-text-empty' };
    const zoomRaw = item.zoom_recommendation ?? item.zoomRecommendation;
    const zoomNorm = typeof zoomRaw === 'string' ? zoomRaw.trim().toLowerCase() : '';
    const wantsZoom = zoomNorm === 'yes' || zoomNorm === 'true';
    const entry = { missingInfo: info, wantsZoom };
    if (wantsZoom) {
      const zoom = validateZoomRecommendation(
        { zoomTo: item['zoom to'] ?? item.zoomTo, location: item.location },
        currentMagnification
      );
      if (!zoom.ok) return { ok: false, reason: `zoom-invalid:${zoom.reason}` };
      entry.zoomTo = zoom.zoomTo;
      entry.location = zoom.location;
    }
    out.push(entry);
  }
  return { ok: true, items: out };
}

/**
 * 依据反思结果决定下一动作：conclude | zoom | explore。
 * 非 JSON/非法反思绝不产生 conclude；放大建议无效时退化为 explore。
 */
export function decideNextAction(reflection, missingInfo) {
  if (!reflection || reflection.ok !== true) return 'explore';
  if (reflection.sufficient === SUFFICIENCY.YES) return 'conclude';
  if (missingInfo && missingInfo.ok === true && missingInfo.items.some((i) => i.wantsZoom)) {
    return 'zoom';
  }
  return 'explore';
}

/**
 * 把一轮不足反馈组织成下一轮提示。缺失信息与放大建议直接进入提示文本，
 * 由真实 Agent 在原生循环里继续检索/放大；插件不替它执行工具。
 */
export function buildContinuationPrompt(record) {
  const round = isPlainObject(record) && Number.isInteger(record.round) ? record.round : 1;
  const items = Array.isArray(record?.missingInfo) ? record.missingInfo : [];
  const zoomItems = items.filter((item) => item && item.wantsZoom === true && item.zoomTo);
  const missingText = items.length
    ? items
        .map((item) => {
          const zoom = item && item.wantsZoom === true && item.zoomTo ? `（建议放大到 ${item.zoomTo}）` : '';
          return `- ${String(item?.missingInfo ?? '未命名缺失信息')}${zoom}`;
        })
        .join('\n')
    : '- （上一轮未给出具体缺失信息）';
  const advice = zoomItems.length
    ? `可优先在 ${zoomItems.map((item) => `${item.zoomTo} ${JSON.stringify(item.location)}`).join('；')} 处放大复查。`
    : '未给出有效放大建议，请补充检索缺失信息。';
  return [
    `PathAgent 自反思反馈（第 ${round} 轮，由评价器自动生成）：证据不足。`,
    record?.prediction ? `当前预测：${String(record.prediction)}。` : '',
    '缺失信息：',
    missingText,
    advice,
    '请基于已获得的证据继续分析；若证据已充分，仅输出 {"sufficient":"Yes"} 结束；否则输出 {"sufficient":"No"} 并说明缺失信息。',
  ]
    .filter(Boolean)
    .join('\n');
}

function newMessageId() {
  try {
    return globalThis.crypto.randomUUID();
  } catch {
    return `pathagent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

/** 通过真实 Agent 注册表解析会话所属 Agent；无 Agent 的裸会话返回 undefined。 */
function findSessionAgent(ctx, session) {
  try {
    const registry = ctx?.agents;
    if (!registry || typeof registry.get !== 'function') return undefined;
    const id = session?.id;
    if (typeof id !== 'string' || id === '') return undefined;
    const agent = registry.get(id);
    return agent && typeof agent.followup === 'function' ? agent : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 评价器核心：维护每轮 {round, prediction, sufficient, action, missingInfo} 记录，
 * 并依据反思结果判定是否结束循环。终止后事件不再累计。
 */
export function createEvaluator(options = {}) {
  const maxRounds =
    Number.isInteger(options.maxRounds) && options.maxRounds > 0 ? options.maxRounds : DEFAULT_MAX_ROUNDS;
  const rounds = [];
  let terminated = false;
  let stopReason = null;

  function record(entry) {
    if (terminated) return { accepted: false, reason: 'already-terminated' };
    if (!isPlainObject(entry)) return { accepted: false, reason: 'entry-not-object' };
    const round = rounds.length + 1;
    const reflection = parseReflection(entry.reflection);
    const missingInfo =
      reflection.ok && reflection.sufficient === SUFFICIENCY.NO
        ? parseMissingInfo(entry.missingInfo, entry.currentMagnification)
        : { ok: false, reason: 'not-required' };
    const action = decideNextAction(reflection, missingInfo);
    const prediction = typeof entry.prediction === 'string' && entry.prediction.trim() !== ''
      ? entry.prediction.trim()
      : null;
    const rec = {
      round,
      prediction,
      reflectionOk: reflection.ok,
      reflectionReason: reflection.ok ? null : reflection.reason,
      sufficient: reflection.ok ? reflection.sufficient : null,
      missingInfo: missingInfo.ok ? missingInfo.items : [],
      missingInfoReason: missingInfo.ok ? null : missingInfo.reason,
      action,
    };
    rounds.push(rec);
    if (action === 'conclude') {
      terminated = true;
      stopReason = 'sufficient';
    } else if (rounds.length >= maxRounds) {
      terminated = true;
      stopReason = 'max-rounds';
    }
    return { accepted: true, record: rec, terminated, stopReason };
  }

  function snapshot() {
    return {
      rounds: rounds.map((r) => ({
        round: r.round,
        prediction: r.prediction,
        sufficient: r.sufficient,
        action: r.action,
        missingInfo: r.missingInfo.map((m) => ({ ...m })),
        reflectionOk: r.reflectionOk,
        reflectionReason: r.reflectionReason,
        missingInfoReason: r.missingInfoReason,
      })),
      terminated,
      stopReason,
      maxRounds,
    };
  }

  function reset() {
    rounds.length = 0;
    terminated = false;
    stopReason = null;
  }

  return { record, snapshot, reset };
}

/** 把模型输出的 missing_info 形状统一成 parseMissingInfo 可接受的输入。 */
function normalizeMissingInfoValue(value) {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    return value.map((item) =>
      typeof item === 'string' ? { missing_info: item, zoom_recommendation: 'No' } : item
    );
  }
  if (isPlainObject(value)) return [value];
  return value;
}

/**
 * 从真实会话事件中提取反思载荷；只接受原生 assistant/message（source.kind=model）。
 * 非模型消息、非 assistant 消息、以及不含反思 JSON 的输出一律返回 null，
 * 从而不把检索结果、工具结果、用户输入或普通自由文本误计为评价轮次。
 */
export function extractReflectionPayload(event) {
  if (!isPlainObject(event) || event.type !== 'assistant/message') return null;
  const data = isPlainObject(event.data) ? event.data : {};
  const message = isPlainObject(data.message) ? data.message : null;
  if (!message || message.role !== 'assistant') return null;
  const source = isPlainObject(message.source) ? message.source : {};
  if (source.kind !== 'model') return null;
  const parsed = parseReflectionOutput(textOfMessage(message));
  if (!parsed) return null;

  const missingRaw =
    parsed.missing_info !== undefined
      ? parsed.missing_info
      : parsed.missingInfo !== undefined
        ? parsed.missingInfo
        : parsed['zoom to'] !== undefined || parsed.zoom_recommendation !== undefined
          ? { missing_info: parsed.missing_information ?? parsed.missing ?? parsed.reason, ...parsed }
          : undefined;

  const prediction = parsed.prediction ?? parsed.final_answer ?? parsed.answer;
  const currentMagnification =
    parsed.currentMagnification ?? parsed.current_magnification ?? parsed.magnification ?? parsed.current_mag;

  return {
    prediction,
    reflection: JSON.stringify(parsed),
    currentMagnification,
    missingInfo: normalizeMissingInfoValue(missingRaw),
  };
}

export const name = PLUGIN_NAME;
export const inject = ['agents'];

export function apply(ctx, config = {}) {
  const evaluator = createEvaluator({ maxRounds: config.maxRounds });
  // 默认把不足反馈交回同一真实 Agent；可用 autoContinue:false 关闭（服务读取不受影响）。
  const autoContinue = config.autoContinue !== false;
  /** 每个会话待回灌的一轮不足反馈；在真实回合边界作为下一轮提示交付。 */
  const pending = new Map();

  const service = {
    record: (entry) => evaluator.record(entry),
    snapshot: () => evaluator.snapshot(),
    reset: () => {
      evaluator.reset();
      pending.clear();
    },
    parseReflection,
    parseMissingInfo,
    decideNextAction,
  };

  if (typeof ctx?.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  /** 证据不足且未终止时登记下一轮反馈；真正交付发生在真实回合边界之后。 */
  function scheduleContinuation(session, record) {
    if (!autoContinue || !record || record.action === 'conclude') return;
    const key = session?.id;
    if (typeof key !== 'string' || key === '') return;
    pending.set(key, record);
  }

  /**
   * 在真实回合边界把待回灌反馈追加为该会话 Agent 的下一轮输入。
   * followup 只入队并唤醒原生 loop，由 loop 在回合边界另起一轮（发出下一次真实模型请求），
   * 不会在事件发布栈内写入会话。
   */
  function deliverContinuation(session) {
    const key = session?.id;
    if (typeof key !== 'string' || !pending.has(key)) return;
    const record = pending.get(key);
    const agent = findSessionAgent(ctx, session);
    // 会话尚无 Agent 时保留待交付反馈，让后续回合边界再试。
    if (!agent) return;
    pending.delete(key);
    /* 观察者仍在宿主的事件发布内部；延后到发布结束后的微任务再交给原生 Agent。 */
    queueMicrotask(() => {
      if (typeof agent.followup !== 'function') return;
      try {
        agent.followup({
          id: newMessageId(),
          role: 'user',
          content: [{ type: 'text', text: buildContinuationPrompt(record) }],
          source: { kind: 'user' },
        });
      } catch {
        /* 反馈失败不得让宿主的事件发布失败 */
      }
    });
  }

  if (typeof ctx?.on === 'function') {
    // 观察所有真实会话事件：从真实模型输出读取反思，在回合边界交付下一轮。
    ctx.on(
      'session/event',
      (session, event) => {
        try {
          const type = event?.type;
          if (type === 'step/end' || type === 'turn/end') {
            deliverContinuation(session);
            return;
          }
          const payload = extractReflectionPayload(event);
          if (!payload) return;
          const result = evaluator.record(payload);
          if (result && result.accepted === true && result.terminated === false) {
            scheduleContinuation(session, result.record);
          }
        } catch {
          /* 观察者不得让宿主的事件发布失败 */
        }
      },
      { global: true }
    );
  }

  return service;
}