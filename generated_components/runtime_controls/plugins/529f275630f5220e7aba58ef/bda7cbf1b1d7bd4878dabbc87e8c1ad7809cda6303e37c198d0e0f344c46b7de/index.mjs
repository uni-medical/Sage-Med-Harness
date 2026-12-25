// LOCKED: false
export const name = 'med-eval-feedback';
export const inject = ['tools', 'systemPrompt'];
const PREFIX = 'medEvalFeedback.';
const TOOL_NAME = 'med_eval_feedback';
const DEFAULT_SESSION = '__medEvalFeedback_default__';
const EMB_DIM = 64;
const NL = String.fromCharCode(10);

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function asStringList(v) {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) {
    const out = [];
    for (const item of v) {
      if (typeof item === 'string') out.push(item);
      else if (typeof item === 'number' || typeof item === 'boolean') out.push(String(item));
    }
    return out;
  }
  if (typeof v === 'string') return [v];
  if (typeof v === 'number' || typeof v === 'boolean') return [String(v)];
  return [];
}
function normAnswers(v) {
  const seen = new Set();
  const out = [];
  for (const s of asStringList(v)) {
    const t = s.trim();
    if (t && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out;
}
function hashToken(token, salt) {
  let h = (2166136261 ^ salt) >>> 0;
  for (const ch of token) {
    h = (h * 33 + ch.charCodeAt(0)) % 4294967296;
  }
  h = (h ^ (h >>> 9)) >>> 0;
  return h;
}
function normalizeVector(nums) {
  if (!Array.isArray(nums) || !nums.length) return [];
  const out = [];
  let sum = 0;
  for (const x of nums) {
    const n = Number(x);
    if (!Number.isFinite(n)) return [];
    out.push(n);
    sum += n * n;
  }
  if (!(sum > 0)) { out[0] = 1; return out; }
  const den = Math.sqrt(sum);
  for (let i = 0; i < out.length; i += 1) out[i] = out[i] / den;
  return out;
}
export function computeEmbedding(input) {
  if (Array.isArray(input)) return normalizeVector(input);
  if (typeof input !== 'string') return [];
  const text = input.trim().toLowerCase();
  if (!text) return [];
  const tokens = [];
  let cur = '';
  for (const ch of text) {
    const c = ch.charCodeAt(0);
    const isWord = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c >= 0x4e00;
    if (isWord) cur += ch;
    else if (cur) { tokens.push(cur); cur = ''; }
  }
  if (cur) tokens.push(cur);
  if (!tokens.length) tokens.push(text);
  const vec = new Array(EMB_DIM).fill(0);
  for (const tok of tokens) {
    const h1 = hashToken(tok, 0);
    const h2 = hashToken(tok, 26544327);
    vec[h1 % EMB_DIM] += ((h1 >>> 11) & 1) ? 1 : -1;
    vec[h2 % EMB_DIM] += ((h2 >>> 13) & 1) ? 1 : -1;
  }
  return normalizeVector(vec);
}
export function vectorSim(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (!(na > 0) || !(nb > 0)) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
function sameSet(a, b) {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  for (const x of b) if (!s.has(x)) return false;
  return true;
}
function firstValue(...vals) {
  for (const v of vals) if (v !== undefined && v !== null) return v;
  return undefined;
}
function asBoolean(v) {
  if (v === true || v === false) return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false') return false;
  }
  return undefined;
}
function asNumber(v) {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
export function resolveEvaluation(payload) {
  const p = isObj(payload) ? payload : {};
  const evalRaw = firstValue(p.evaluationSignal, p.evaluation, p.evalSignal);
  const eo = isObj(evalRaw) ? evalRaw : {};
  const yy = normAnswers(firstValue(p.Y, p.predictedAnswers, p.predicted));
  const refRaw = firstValue(p.Ystar, p.yStar, p['Y*'], p.groundTruth, p.ground_truth, p.reference, eo.Ystar, eo.yStar, eo.groundTruth, eo.ground_truth, eo.reference);
  const ystar = normAnswers(refRaw);
  const score = firstValue(asNumber(p.score), asNumber(eo.score), typeof evalRaw === 'number' ? asNumber(evalRaw) : undefined);
  const isCorrect = firstValue(asBoolean(p.isCorrect), asBoolean(p.correct), asBoolean(eo.isCorrect), asBoolean(eo.correct), typeof evalRaw === 'boolean' ? evalRaw : undefined);
  const fbRaw = firstValue(p.feedback, eo.feedback);
  const feedbackPresent = (typeof fbRaw === 'string' && fbRaw.trim().length > 0) || typeof fbRaw === 'number' || typeof fbRaw === 'boolean';
  let matched;
  if (isCorrect !== undefined) matched = isCorrect;
  else if (yy.length > 0 && ystar.length > 0) matched = sameSet(yy, ystar);
  const primitiveEval = evalRaw !== undefined && evalRaw !== null && !isObj(evalRaw);
  const hasReference = ystar.length > 0 || score !== undefined || isCorrect !== undefined || feedbackPresent || primitiveEval;
  return { hasReference: hasReference, matched: matched, isCorrect: isCorrect, score: score, feedbackPresent: feedbackPresent, yCount: yy.length, ystarCount: ystar.length };
}
function traceList(hk) {
  if (Array.isArray(hk)) return hk;
  if (isObj(hk) && Array.isArray(hk.steps)) return hk.steps;
  if (isObj(hk) && Array.isArray(hk.trajectory)) return hk.trajectory;
  return [];
}
function safeToolName(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > 64) return '';
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46 || c === 95;
    if (!ok) return '';
  }
  return s;
}
function stepFailure(step) {
  if (!isObj(step)) return false;
  if (step.isError === true || step.ok === false) return true;
  const status = typeof step.status === 'string' ? step.status.toLowerCase() : '';
  return status === 'error' || status === 'failed' || status === 'failure';
}
function stepToolName(step) {
  if (typeof step === 'string') return safeToolName(step);
  if (!isObj(step)) return '';
  const act = isObj(step.action) ? step.action.name : (typeof step.action === 'string' ? step.action : undefined);
  return safeToolName(firstValue(step.tool, step.toolName, step.name, act));
}
function extractToolInfo(hk) {
  const names = [];
  const seen = new Set();
  let failures = 0;
  for (const step of traceList(hk)) {
    const n = stepToolName(step);
    if (n && !seen.has(n)) { seen.add(n); names.push(n); }
    if (stepFailure(step)) failures += 1;
  }
  return { toolNames: names, failures: failures };
}
function pickHK(p, tools) {
  const raw = firstValue(p.HK, p.Hk, p.trajectory, p.trace);
  if (Array.isArray(raw) || isObj(raw)) return raw;
  return Array.isArray(tools) ? tools : [];
}
export function reflectExperience(payload) {
  const p = isObj(payload) ? payload : {};
  const ev = resolveEvaluation(p);
  const info = extractToolInfo(firstValue(p.HK, p.Hk, p.trajectory, p.trace));
  let outcome = '待定';
  if (ev.matched === true) outcome = '成功';
  else if (ev.matched === false) outcome = '失败';
  const matchText = ev.matched === true ? '候选输出与参考评价一致' : (ev.matched === false ? '候选输出与参考评价不一致' : '存在外部评价信号但未给出可比较真值');
  const scoreText = ev.score !== undefined ? '；外部评分 ' + String(ev.score) : '';
  const toolText = info.toolNames.length ? '参考轨迹工具：' + info.toolNames.join('、') : '参考轨迹未记录可复用工具名';
  const failText = info.failures > 0 ? '轨迹出现 ' + String(info.failures) + ' 个错误/失败步骤，后续动作避免重复这些步骤' : '轨迹未记录错误步骤，后续动作可沿用已验证工具顺序';
  const act = 'Actor程序性经验：评价结果' + outcome + '；' + matchText + scoreText + '；' + toolText + '；' + failText + '。下一步动作优先选择与评价一致的工具与推理路径。';
  const sf = firstValue(p.Sfinal, p.summary);
  const hasSummary = typeof sf === 'string' && sf.trim().length > 0;
  const supportText = ev.matched === true ? '摘要保留支撑一致结论的关键证据，压缩无关噪声' : (ev.matched === false ? '摘要未覆盖参考评价，回查并保留能纠正候选输出的证据，压缩重复与无关噪声' : '按评价信号保留关键证据并压缩重复与无关噪声');
  const sum = 'Summarizer程序性经验：' + supportText + '；候选答案数 ' + String(ev.yCount) + '；' + (hasSummary ? '已有最终摘要' : '未提供最终摘要') + '。摘要压缩时优先保留与问题直接相关的证据。';
  return { Eact: act, Esum: sum };
}
function normalizeActive(a) {
  if (!isObj(a)) return null;
  const Eact = typeof a.Eact === 'string' ? a.Eact : '';
  const Esum = typeof a.Esum === 'string' ? a.Esum : '';
  if (!Eact && !Esum) return null;
  const out = { Eact: Eact, Esum: Esum };
  if (Number.isFinite(a.similarity)) out.similarity = a.similarity;
  return out;
}
function normalizeSessionState(s) {
  const tools = isObj(s) && Array.isArray(s.tools) ? s.tools.map(x => isObj(x) ? Object.assign({}, x) : x) : [];
  return { active: normalizeActive(s?.active), tools: tools };
}
function activeSummary(a) {
  const na = normalizeActive(a);
  if (!na) return null;
  const out = { Eact: na.Eact, Esum: na.Esum };
  if (na.similarity !== undefined) out.similarity = na.similarity;
  return out;
}
export function recordToolEvent(state, event) {
  const st = normalizeSessionState(state);
  const type = typeof event?.type === 'string' ? event.type : '';
  const d = isObj(event?.data) ? event.data : {};
  const msg = isObj(d.message) ? d.message : {};
  if (type === 'tool/call') {
    const id = firstValue(d.callId, d.id, d.toolCallId, msg.toolCallId);
    const name = safeToolName(firstValue(d.toolName, d.name, isObj(d.tool) ? d.tool.name : undefined));
    st.tools.push({ tool: name, callId: id === undefined ? '' : String(id), isError: false });
  } else if (type === 'tool/result') {
    const id = firstValue(d.callId, d.toolCallId, d.id, msg.toolCallId, msg.callId);
    const isError = d.isError === true || msg.isError === true;
    let found = null;
    for (let i = st.tools.length - 1; i >= 0; i -= 1) {
      if (id !== undefined && st.tools[i] && st.tools[i].callId === String(id)) { found = st.tools[i]; break; }
    }
    if (!found) {
      found = { tool: safeToolName(firstValue(d.toolName, d.name, msg.name)), callId: id === undefined ? '' : String(id), isError: false };
      st.tools.push(found);
    }
    if (isError) found.isError = true;
  }
  return st;
}
const RECOGNIZED = new Set(['patientEmbedding', 'embedding', 'e', 'contextEmbedding', 'patientContext', 'recentEvents', 'recentClinicalEvents', 'recentEHR', 'HK', 'Hk', 'trajectory', 'trace', 'Sfinal', 'summary', 'Y', 'predictedAnswers', 'predicted', 'Ystar', 'yStar', 'Y*', 'groundTruth', 'ground_truth', 'reference', 'evaluationSignal', 'evaluation', 'evalSignal', 'score', 'isCorrect', 'correct', 'feedback']);
function collectEvent(obj, out, depth) {
  if (!isObj(obj) || depth > 3) return;
  for (const key of Object.keys(obj)) {
    if (RECOGNIZED.has(key)) out[key] = obj[key];
  }
  for (const nest of ['payload', 'input', 'args', 'evaluation', 'evaluationSignal']) {
    const child = obj[nest];
    if (isObj(child)) collectEvent(child, out, depth + 1);
  }
}
export function extractEventPayload(event) {
  const out = {};
  const data = isObj(event?.data) ? event.data : event;
  collectEvent(data, out, 0);
  return out;
}
function payloadEmbedding(p) {
  const raw = firstValue(p.patientEmbedding, p.embedding, p.e, p.contextEmbedding);
  if (Array.isArray(raw)) return computeEmbedding(raw);
  if (typeof raw === 'string' && raw.trim()) return computeEmbedding(raw);
  const ctx = firstValue(p.patientContext, p.recentEvents, p.recentClinicalEvents, p.recentEHR);
  if (typeof ctx === 'string' && ctx.trim()) return computeEmbedding(ctx);
  return [];
}
export function writeExperience(memory, entry) {
  const mem = Array.isArray(memory) ? memory : [];
  if (!isObj(entry)) return mem.slice();
  const vec = computeEmbedding(entry.embedding);
  if (!vec.length) return mem.slice();
  const item = { e: vec, Eact: typeof entry.Eact === 'string' ? entry.Eact : '', Esum: typeof entry.Esum === 'string' ? entry.Esum : '' };
  let idx = -1;
  for (let i = 0; i < mem.length; i += 1) {
    const old = mem[i];
    const oe = isObj(old) && Array.isArray(old.e) ? old.e : [];
    if (oe.length === vec.length && oe.every((x, j) => x === vec[j])) { idx = i; break; }
  }
  if (idx >= 0) return mem.map((m, i) => i === idx ? item : m);
  return mem.concat([item]);
}
export function retrieveExperience(memory, embed, topK = 1) {
  const mem = Array.isArray(memory) ? memory : [];
  const q = computeEmbedding(embed);
  if (!q.length) return [];
  const k = Number.isInteger(topK) && topK > 0 ? topK : 1;
  const scored = [];
  for (const item of mem) {
    if (!isObj(item)) continue;
    const v = Array.isArray(item.e) ? item.e : (Array.isArray(item.embedding) ? item.embedding : []);
    if (!v.length) continue;
    scored.push({ e: v.slice(), Eact: typeof item.Eact === 'string' ? item.Eact : '', Esum: typeof item.Esum === 'string' ? item.Esum : '', similarity: vectorSim(q, v) });
  }
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, k);
}
export function buildInjection(active) {
  const a = normalizeActive(active);
  if (!a) return '';
  const lines = [];
  if (a.Eact) lines.push('Actor下一步条件（Eact）：' + a.Eact);
  if (a.Esum) lines.push('Summarizer调用条件（Esum）：' + a.Esum);
  if (!lines.length) return '';
  return '[' + PREFIX + '经验反馈]' + NL + lines.join(NL);
}
export function processPayload(memory, sessionState, payload, config = {}) {
  const mem = Array.isArray(memory) ? memory : [];
  const st = normalizeSessionState(sessionState);
  const ev = config?.evolving !== false;
  const topK = Number.isInteger(config?.topK) && config.topK > 0 ? config.topK : 1;
  if (!ev) {
    const cleared = { active: null, tools: st.tools };
    return { memory: mem, session: cleared, result: { ok: true, disabled: true, wrote: false, injected: false, readOnly: false, bankSize: mem.length, active: null, reason: 'evolving 已关闭' } };
  }
  const p = isObj(payload) ? payload : {};
  const HK = pickHK(p, st.tools);
  const canonical = Object.assign({}, p, { HK: HK });
  const e = resolveEvaluation(canonical);
  const emb = payloadEmbedding(p);
  const hasEmbed = emb.length > 0;
  if (e.hasReference) {
    if (!hasEmbed) {
      return { memory: mem, session: st, result: { ok: false, wrote: false, injected: false, bankSize: mem.length, active: activeSummary(st.active), reason: '存在评价信号但缺少患者近期事件上下文或嵌入，不能建立经验库键值' } };
    }
    const exp = reflectExperience(canonical);
    const next = writeExperience(mem, { embedding: emb, Eact: exp.Eact, Esum: exp.Esum });
    return { memory: next, session: st, result: { ok: true, wrote: true, injected: false, bankSize: next.length, active: activeSummary(st.active), reason: '已根据外部评价信号写入经验项' } };
  }
  if (hasEmbed) {
    const items = retrieveExperience(mem, emb, topK);
    const active = items.length ? { Eact: items[0].Eact, Esum: items[0].Esum, similarity: items[0].similarity } : null;
    const next = { active: active, tools: st.tools };
    return { memory: mem, session: next, result: { ok: true, wrote: false, injected: active !== null, readOnly: true, bankSize: mem.length, active: activeSummary(active), reason: active ? '无评价信号，仅检索并注入既有经验' : '无评价信号，仅检索；经验库无匹配项' } };
  }
  return { memory: mem, session: st, result: { ok: true, wrote: false, injected: false, readOnly: true, bankSize: mem.length, active: activeSummary(st.active), reason: '无参考评价信号且无患者上下文，仅只读，不写入' } };
}
function sessionIdOf(v) {
  if (typeof v === 'string' && v) return v;
  if (!isObj(v)) return '';
  const id = firstValue(v.id, v.sessionId, v.key);
  return typeof id === 'string' && id ? id : '';
}
function sessionKeyFromArg(arg) {
  if (typeof arg === 'string' && arg) return arg;
  if (!isObj(arg)) return DEFAULT_SESSION;
  if (isObj(arg.session)) { const id = sessionIdOf(arg.session); if (id) return id; }
  if (typeof arg.session === 'string' && arg.session) return arg.session;
  if (typeof arg.sessionId === 'string' && arg.sessionId) return arg.sessionId;
  if (isObj(arg.agent)) {
    if (isObj(arg.agent.session)) { const id = sessionIdOf(arg.agent.session); if (id) return id; }
    if (typeof arg.agent.session === 'string' && arg.agent.session) return arg.agent.session;
  }
  const own = sessionIdOf(arg);
  if (own && (Array.isArray(arg.messages) || isObj(arg.messages))) return own;
  return DEFAULT_SESSION;
}
function sessionKeyFromExec(exec) {
  if (isObj(exec) && isObj(exec.agent)) {
    const id = sessionIdOf(exec.agent.session);
    if (id) return id;
    if (typeof exec.agent.session === 'string' && exec.agent.session) return exec.agent.session;
  }
  return DEFAULT_SESSION;
}
export function apply(ctx, config = {}) {
  const runtimeConfig = {
    evolving: config?.evolving !== false,
    topK: Number.isInteger(config?.topK) && config.topK > 0 ? config.topK : 1
  };
  let memory = [];
  const sessions = new Map();
  const getState = (key) => sessions.get(key) ?? { active: null, tools: [] };
  const renderExperience = (input) => {
    if (!runtimeConfig.evolving) return '';
    const key = sessionKeyFromArg(input);
    const st = sessions.get(key);
    return st?.active ? buildInjection(st.active) : '';
  };
  ctx.systemPrompt.section({
    name: PREFIX + 'experience',
    order: 900,
    interpolate: false,
    text: renderExperience
  });
  ctx.tools.register({
    name: TOOL_NAME,
    description: '评价反馈闭环工具：evaluate 根据外部参考评价写入经验库，retrieve 按患者上下文检索并激活注入经验，inspect 只读查看经验库大小与当前激活项。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['evaluate', 'retrieve', 'inspect'], description: '操作类型' },
        patientContext: { type: 'string', description: '患者近期临床事件文本（合成或脱敏）' },
        patientEmbedding: { type: 'array', items: { type: 'number' }, description: '显式患者嵌入向量' },
        HK: { type: 'array', items: {}, description: '交互轨迹或工具步骤摘要' },
        Sfinal: { type: 'string', description: '最终回顾摘要' },
        Y: { type: 'array', items: { type: 'string' }, description: '候选预测答案集' },
        Ystar: { type: 'array', items: { type: 'string' }, description: '外部参考结果集或真值' },
        evaluationSignal: { type: 'object', description: '等价外部评价信号对象' },
        score: { type: 'number', description: '外部评分' },
        isCorrect: { type: 'boolean', description: '外部正确性信号' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args?.action;
      if (action !== 'evaluate' && action !== 'retrieve' && action !== 'inspect') throw new Error('invalid action');
      const key = sessionKeyFromExec(exec);
      let st = getState(key);
      if (action === 'inspect') {
        return { ok: true, bankSize: memory.length, active: activeSummary(st.active), sessionScope: key === DEFAULT_SESSION ? 'default' : 'session' };
      }
      if (action === 'retrieve') {
        const hasIn = (typeof args.patientContext === 'string' && args.patientContext.trim().length > 0) || (Array.isArray(args.patientEmbedding) && args.patientEmbedding.length > 0);
        if (!hasIn) return { ok: false, wrote: false, injected: false, bankSize: memory.length, active: activeSummary(st.active), reason: '缺少患者上下文或嵌入' };
        const out = processPayload(memory, st, { patientContext: args.patientContext, patientEmbedding: args.patientEmbedding }, runtimeConfig);
        memory = out.memory;
        sessions.set(key, out.session);
        return out.result;
      }
      const payload = {};
      for (const k of ['patientContext', 'patientEmbedding', 'HK', 'Sfinal', 'Y', 'Ystar', 'evaluationSignal', 'score', 'isCorrect']) {
        if (args[k] !== undefined) payload[k] = args[k];
      }
      const out = processPayload(memory, st, payload, runtimeConfig);
      memory = out.memory;
      sessions.set(key, out.session);
      return out.result;
    }
  });
  ctx.on('session/event', (session, event) => {
    const key = sessionIdOf(session) || DEFAULT_SESSION;
    let st = getState(key);
    const type = typeof event?.type === 'string' ? event.type : '';
    if (type === 'tool/call' || type === 'tool/result') st = recordToolEvent(st, event);
    const payload = extractEventPayload(event);
    if (Object.keys(payload).length > 0) {
      const out = processPayload(memory, st, payload, runtimeConfig);
      memory = out.memory;
      st = out.session;
    }
    sessions.set(key, st);
    if (type === 'session/deleted' || type === 'session/closed') sessions.delete(key);
  });
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      sessions.clear();
      memory = [];
    });
  }
  return;
}