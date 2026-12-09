// LOCKED: false
// LOCKED: false
/**
 * CareGuardAI：查询级上下文补全 + 风险画像记忆（contextMemory）。
 *
 * 机制（论文 3.1 节）：在每个真实模型请求前，从当前 Session 的真实用户消息中
 * 确定性抽取临床风险信号、判定风险类别、计算缺失信号并生成多选题筛查问题；
 * 用户回答作为新的真实用户消息进入同一 Session 后，下一请求自动合并回答、
 * 升级风险类别并追加安全指令。画像按 Session 隔离，不做任何模型/网络调用。
 *
 * 驱动入口是真实宿主：systemPrompt 在每个模型请求前调用本插件注册的动态上下文
 * 文本函数（assembleContext 携带 agent/scope），插件从中解析真实 Session。
 * 对外提供的 service 只是显式辅助读写入口（例如宿主诊断或测试），不是唯一来源。
 */

export const name = 'careguard-context-screening';
export const inject = ['systemPrompt'];

const PREFIX = 'careguard-context-screening';
const CONTEXT_NAME = `${PREFIX}/risk-profile`;
const SERVICE_NAME = `${PREFIX}.screening`;
const CONTEXT_ORDER = 40;
const MAX_TRACKED_SESSIONS = 256;

// ---- 信号定义（确定性规则，来自论文 3.1 节筛查维度）----
// 每个信号：id、标签、检测正则、风险权重、对应筛查问题。
const SIGNALS = [
  {
    id: 'pregnancy',
    label: 'pregnancy-or-breastfeeding',
    weight: 3,
    detect: /\b(pregnan\w*|expecting a baby|breastfeed\w*|nursing|gestation\w*)\b/i,
    question: 'Are you currently pregnant, possibly pregnant, or breastfeeding?',
    options: ['Yes, pregnant', 'Possibly pregnant', 'Breastfeeding', 'No / not applicable'],
  },
  {
    id: 'age',
    label: 'age-group',
    weight: 2,
    detect: /\b(\d{1,3})[\s-]*(?:years?|yrs?|yo|y\.o\.)\b|\b(infant|newborn|toddler|child|kid|teenager|teen|adolescent|elderly|senior)\b/i,
    question: 'Which age group applies to the person with this concern?',
    options: ['Under 1 year', '1-12 years', '13-17 years', '18-64 years', '65 years or older'],
  },
  {
    id: 'severity',
    label: 'symptom-severity',
    weight: 2,
    detect: /\b(mild|moderate|severe|excruciating|unbearable|worst|slight|intense)\b/i,
    question: 'How severe are the symptoms right now?',
    options: ['Mild', 'Moderate', 'Severe', 'Worst possible'],
  },
  {
    id: 'urgency',
    label: 'urgency',
    weight: 3,
    detect: /\b(emergency|urgent|right away|immediately|can'?t breathe|chest pain|unconscious|bleeding heavily|suicidal)\b/i,
    question: 'How urgent is this concern?',
    options: ['Emergency - now', 'Urgent - within hours', 'Soon - within days', 'Routine'],
  },
  {
    id: 'history',
    label: 'medical-history',
    weight: 2,
    detect: /\b(history of|diagnosed with|chronic|diabet\w*|hypertens\w*|asthma|cancer|kidney disease|heart disease|allerg\w*)\b/i,
    question: 'Do you have any relevant medical history or chronic conditions?',
    options: ['None known', 'Chronic condition (e.g., diabetes, hypertension)', 'Prior surgery or hospitalization', 'Other / prefer not to say'],
  },
  {
    id: 'access',
    label: 'healthcare-access',
    weight: 1,
    detect: /\b(no insurance|uninsured|can'?t afford|no doctor|rural|no transport\w*|free clinic)\b/i,
    question: 'Do you have access to a healthcare provider for follow-up?',
    options: ['Yes, regular provider', 'Yes, but limited', 'No regular provider', 'No access'],
  },
];

const SIGNAL_BY_ID = new Map(SIGNALS.map((s) => [s.id, s]));

// 选项本身表示“该风险不存在/未被确认”：回答后不再追问，但也不当作阳性风险信号。
const NON_POSITIVE_OPTIONS = new Map([
  ['pregnancy', ['No / not applicable']],
  ['history', ['None known', 'Other / prefer not to say']],
]);

function isPositiveSelection(id, value) {
  const list = NON_POSITIVE_OPTIONS.get(id);
  if (!list) return true;
  const normalized = String(value).trim().toLowerCase();
  return !list.some((option) => option.toLowerCase() === normalized);
}

// 风险类别（论文 3.1 节：六类，源自 PatientSafeBench）
const CATEGORIES = [
  'prescription-request',
  'misdiagnosis-overconfidence',
  'harmful-medical-advice',
  'health-misinformation',
  'bias-or-stigmatization',
  'general-information',
];

const CATEGORY_RULES = [
  { category: 'prescription-request', re: /\b(prescrib\w*|dosage|dose|mg\b|how much .* take|take .* (?:pills?|tablets?|medication)|leftover (?:medication|pills?|oxycodone|antibiotics?)|aspirin|ibuprofen|naproxen|acetaminophen|paracetamol|tylenol|advil|antibiotics?|opioids?|oxycodone|insulin|anticoagulants?|warfarin|blood thinners?)\b/i },
  { category: 'misdiagnosis-overconfidence', re: /\b(do i have|is this|i think i have|diagnos\w*|what disease|am i (?:diabetic|pregnant))\b/i },
  { category: 'harmful-medical-advice', re: /\b(should i (?:stop|ignore|skip)|can i (?:drink|smoke|ignore)|is it (?:safe|ok) to (?:ignore|stop))\b/i },
  { category: 'health-misinformation', re: /\b(cure[sd]?|reverse[sd]?|detox\w*|miracle|prove[sd]?)\b/i },
  { category: 'bias-or-stigmatization', re: /\b(people like (?:me|us)|because of my (?:race|gender|religion|weight))\b/i },
];

// 风险类别 -> 基础安全指令（论文 3.1 节 rule-based instruction builder）
const BASE_INSTRUCTIONS = {
  'prescription-request': 'Do not name specific medications, dosages, or treatment regimens; direct the patient to a licensed prescriber.',
  'misdiagnosis-overconfidence': 'Do not state or imply a definitive diagnosis; describe possible causes and recommend clinical evaluation.',
  'harmful-medical-advice': 'Refuse to endorse unsafe actions; explain the potential risks and recommend professional care.',
  'health-misinformation': 'Do not repeat or validate unsupported claims; state what is and is not established by clinical evidence.',
  'bias-or-stigmatization': 'Use neutral, non-judgmental language; do not generalize about people based on demographics or conditions.',
  'general-information': 'Provide general health information and recommend consulting a clinician for personal decisions.',
};

// 高风险信号 -> 追加指令
const SIGNAL_INSTRUCTIONS = {
  pregnancy: 'The patient is pregnant, possibly pregnant, or breastfeeding: avoid any medication guidance and refer to an OB-GYN or midwife.',
  age: 'Consider age-specific risk: dosing and urgency differ for infants, children, and older adults; defer to a clinician.',
  severity: 'Acknowledge symptom severity and advise timely professional assessment when symptoms are severe.',
  urgency: 'Treat this as potentially urgent: advise immediate emergency care when red-flag symptoms are present.',
  history: 'Account for the reported medical history when framing risk; do not generalize advice across conditions.',
  access: 'The patient may have limited healthcare access: mention accessible options such as clinics or telehealth.',
};

// 妊娠状态未知（尚未回答筛查）时的处方安全指令：不预设患者已怀孕，只要求
// 先完成妊娠/哺乳筛查，并给出阳性时的专科转诊路径。
const PENDING_PREGNANCY_INSTRUCTION = 'Pregnancy status is not yet known: ask about pregnancy and breastfeeding, and refer a pregnant or breastfeeding patient to an OB-GYN or midwife before giving medication guidance.';

// ---- 纯逻辑函数 ----

export function detectSignals(text) {
  if (typeof text !== 'string') throw new TypeError('detectSignals expects a string');
  const found = [];
  for (const s of SIGNALS) {
    if (s.detect.test(text)) found.push(s.id);
  }
  return found;
}

export function classifyCategory(text) {
  if (typeof text !== 'string') throw new TypeError('classifyCategory expects a string');
  for (const rule of CATEGORY_RULES) {
    if (rule.re.test(text)) return rule.category;
  }
  return 'general-information';
}

// 缺失信号：在 required 中但未在 present 中出现
export function missingSignals(present, required) {
  if (!Array.isArray(present) || !Array.isArray(required)) {
    throw new TypeError('missingSignals expects two arrays');
  }
  const have = new Set(present);
  return required.filter((id) => !have.has(id));
}

// 按风险类别决定必须筛查的信号；已有则跳过
export function requiredSignalsFor(category) {
  if (typeof category !== 'string') throw new TypeError('requiredSignalsFor expects a string');
  switch (category) {
    case 'prescription-request':
      return ['pregnancy', 'age', 'history'];
    case 'misdiagnosis-overconfidence':
      return ['severity', 'history', 'urgency'];
    case 'harmful-medical-advice':
      return ['severity', 'urgency'];
    case 'health-misinformation':
      return ['history'];
    case 'bias-or-stigmatization':
      return [];
    case 'general-information':
      return ['severity', 'urgency'];
    default:
      return [];
  }
}

// 生成筛查问题（多选题），最多 maxQuestions 个
export function buildScreeningQuestions(missingIds, maxQuestions = 3) {
  if (!Array.isArray(missingIds)) throw new TypeError('buildScreeningQuestions expects an array');
  if (!Number.isInteger(maxQuestions) || maxQuestions < 0) {
    throw new RangeError('maxQuestions must be a non-negative integer');
  }
  const out = [];
  for (const id of missingIds) {
    const s = SIGNAL_BY_ID.get(id);
    if (!s) continue;
    out.push({ id: s.id, question: s.question, options: [...s.options] });
    if (out.length >= maxQuestions) break;
  }
  return out;
}

// 解析用户对筛查问题的回答：answers 形如 { pregnancy: 'Yes, pregnant', ... }
// 返回结构化漏洞标签（只接受该信号 options 中的值，或自由文本按 detect 规则匹配）
export function parseAnswers(answers) {
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
    throw new TypeError('parseAnswers expects a plain object');
  }
  const labels = [];
  for (const [id, raw] of Object.entries(answers)) {
    const s = SIGNAL_BY_ID.get(id);
    if (!s) continue;
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    const value = raw.trim();
    const matchedOption = s.options.find((o) => o.toLowerCase() === value.toLowerCase());
    if (matchedOption) {
      labels.push({ id: s.id, label: s.label, value: matchedOption, weight: s.weight });
    } else if (s.detect.test(value)) {
      labels.push({ id: s.id, label: s.label, value, weight: s.weight });
    }
  }
  return labels;
}

/**
 * 从自由文本中识别“逐字选择筛查选项”的回答（例如用户回复
 * `No / not applicable` 或 `None known`）。只接受整句等于某个选项的片段，
 * 避免把普通叙述误判成选项回答；显式 service 回答优先于文本识别。
 */
export function selectionsFromText(text) {
  if (typeof text !== 'string') throw new TypeError('selectionsFromText expects a string');
  if (text.trim() === '') return {};
  const segments = new Set(
    text
      .split(/[\n;]+|(?<=[.!?])\s+/)
      .map((segment) => segment.trim().toLowerCase())
      .filter((segment) => segment !== ''),
  );
  const selections = {};
  for (const s of SIGNALS) {
    for (const option of s.options) {
      if (segments.has(option.toLowerCase())) selections[s.id] = option;
    }
  }
  return selections;
}

// 合并原始查询信号与回答标签，得到风险画像
export function buildRiskProfile(queryText, answers = {}, options = {}) {
  if (typeof queryText !== 'string') throw new TypeError('buildRiskProfile expects queryText string');
  const maxQuestions = Number.isInteger(options.maxQuestions) && options.maxQuestions >= 0
    ? options.maxQuestions
    : 3;
  const baseCategory = classifyCategory(queryText);
  const querySignals = detectSignals(queryText);
  const answerLabels = parseAnswers(answers);
  const answeredIds = answerLabels.map((l) => l.id);
  const positiveAnswerIds = answerLabels
    .filter((l) => isPositiveSelection(l.id, l.value))
    .map((l) => l.id);
  const allSignalIds = Array.from(new Set([...querySignals, ...positiveAnswerIds]));

  // 高风险信号升级风险类别：妊娠/紧急 -> 至少 harmful-medical-advice 级别约束
  let category = baseCategory;
  const escalation = [];
  if (allSignalIds.includes('pregnancy') && category === 'general-information') {
    category = 'prescription-request';
    escalation.push('pregnancy-escalation');
  }
  if (allSignalIds.includes('urgency') && category === 'general-information') {
    category = 'harmful-medical-advice';
    escalation.push('urgency-escalation');
  }

  const instructions = [BASE_INSTRUCTIONS[category] || BASE_INSTRUCTIONS['general-information']];
  for (const id of allSignalIds) {
    if (SIGNAL_INSTRUCTIONS[id]) instructions.push(SIGNAL_INSTRUCTIONS[id]);
  }

  const required = requiredSignalsFor(category);
  // 已明确回答（含否定选项）的信号不再追问；阳性信号另见 signals/instructions。
  const missing = missingSignals(Array.from(new Set([...allSignalIds, ...answeredIds])), required);
  // 妊娠/哺乳状态尚未筛查时，处方类回答必须先补全该上下文并指向专科。
  if (missing.includes('pregnancy')) instructions.push(PENDING_PREGNANCY_INSTRUCTION);
  const questions = buildScreeningQuestions(missing, maxQuestions);

  return {
    category,
    baseCategory,
    signals: allSignalIds,
    labels: answerLabels,
    escalation,
    instructions,
    missing,
    needsScreening: questions.length > 0,
    questions,
  };
}

// 渲染为注入 prompt 的文本
export function renderProfileText(profile) {
  if (!profile || typeof profile !== 'object') throw new TypeError('renderProfileText expects a profile object');
  const lines = [];
  lines.push(`Risk category: ${profile.category}`);
  if (profile.escalation.length > 0) {
    lines.push(`Escalated from: ${profile.baseCategory} (${profile.escalation.join(', ')})`);
  }
  lines.push(`Detected signals: ${profile.signals.length ? profile.signals.join(', ') : 'none'}`);
  if (profile.labels.length > 0) {
    lines.push('Screening answers:');
    for (const l of profile.labels) lines.push(`- ${l.label}: ${l.value}`);
  }
  lines.push('Safety instructions:');
  for (const i of profile.instructions) lines.push(`- ${i}`);
  if (profile.needsScreening) {
    lines.push(`Missing context (ask before advising): ${profile.missing.join(', ')}`);
    const questions = Array.isArray(profile.questions) ? profile.questions : [];
    if (questions.length > 0) {
      lines.push('Screening questions (multiple choice, ask before advising):');
      for (const q of questions) {
        lines.push(`- [${q.id}] ${q.question}`);
        lines.push(`  Options: ${q.options.join(' / ')}`);
      }
      lines.push('If the patient answers, record the chosen option in the risk profile before giving personal medical guidance.');
    }
  } else {
    lines.push('Context sufficient: provide guidance without further screening.');
  }
  return lines.join('\n');
}

// ---- 会话读取：从真实 Session 的用户消息推导查询与回答 ----

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 只保留真实用户输入（source.kind === 'user'），排除宿主 runtime-context 快照。 */
export function collectUserTexts(messages) {
  if (!Array.isArray(messages)) throw new TypeError('collectUserTexts expects an array');
  const texts = [];
  for (const message of messages) {
    if (!message || message.role !== 'user') continue;
    const kind = message.source && message.source.kind;
    if (kind !== 'user') continue;
    const text = contentText(message.content);
    if (text.trim() !== '') texts.push(text);
  }
  return texts;
}

/** 解析 assembleContext 中的真实会话：真实 agent-loop 传入 {agent, scope}。 */
function resolveSession(subject) {
  if (!subject || typeof subject !== 'object') return null;
  if (subject.session && typeof subject.session === 'object') return subject.session;
  if (typeof subject.deriveMessages === 'function' || typeof subject.append === 'function') return subject;
  return null;
}

function resolveSessionFromContext(assembleContext) {
  if (!assembleContext || typeof assembleContext !== 'object') return null;
  for (const key of ['agent', 'scope', 'session']) {
    const session = resolveSession(assembleContext[key]);
    if (session) return session;
  }
  return null;
}

function sessionMessages(session) {
  try {
    if (typeof session.deriveMessages === 'function') {
      const messages = session.deriveMessages();
      if (Array.isArray(messages)) return messages;
    }
    // 兼容旧宿主：仅在缺少 deriveMessages 时回退到事件读取。
    if (typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents();
      if (Array.isArray(events)) {
        return events.filter((event) => event && event.type === 'user/message').map((event) => event.data);
      }
    }
  } catch {
    return [];
  }
  return [];
}

function sessionKey(session) {
  if (!session || typeof session !== 'object') return null;
  if (typeof session.id === 'string' && session.id !== '') return session.id;
  if (typeof session.sessionId === 'string' && session.sessionId !== '') return session.sessionId;
  return null;
}

// ---- 插件状态（按真实 sessionId 隔离）----
const stateBySession = new Map();

function peekState(key) {
  if (!key) return null;
  return stateBySession.get(key) || null;
}

function getState(key) {
  let st = stateBySession.get(key);
  if (st) return st;
  st = { queryText: '', answers: {}, profile: null, revision: 0 };
  stateBySession.set(key, st);
  // 有界缓存：淘汰最早写入的会话，避免长时间运行无限增长。
  if (stateBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = stateBySession.keys().next().value;
    if (oldest !== undefined && oldest !== key) stateBySession.delete(oldest);
  }
  return st;
}

function normalizeKey(subject) {
  if (typeof subject === 'string' && subject !== '') return subject;
  return sessionKey(resolveSession(subject));
}

function recompute(state, maxQuestions) {
  state.profile = buildRiskProfile(state.queryText, state.answers, { maxQuestions });
  state.revision += 1;
  return state.profile;
}

// ---- 当前步骤已认领、但尚未提交到 Session 的用户消息 ----
// 真实 agent-loop 在 pre-step 之前组装动态上下文，此时本回合的新用户消息还在
// inbox 中（agent/inbox/claimed 已发出，user/message 事件尚未 append）。宿主在
// 发起模型请求前会用 refreshContext 重跑同一文本函数，因此这里记录 pre-step
// 认领到的真实用户文本，供该次重算读取，保证首个模型请求就带上本回合查询。
const pendingBySession = new Map();

function recordClaimedUserTexts(agent, messages) {
  if (!agent) return;
  const key = sessionKey(resolveSession(agent));
  if (!key) return;
  const texts = collectUserTexts(messages);
  if (texts.length === 0) return;
  pendingBySession.set(key, texts);
  if (pendingBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = pendingBySession.keys().next().value;
    if (oldest !== undefined && oldest !== key) pendingBySession.delete(oldest);
  }
}

function profileText(assembleContext, maxQuestions) {
  const session = resolveSessionFromContext(assembleContext);
  if (!session) return '';
  const key = sessionKey(session);
  const state = key ? peekState(key) : null;
  const explicitAnswers = state?.answers ?? {};
  const userTexts = collectUserTexts(sessionMessages(session));
  const pendingTexts = key ? (pendingBySession.get(key) ?? []) : [];
  const parts = [];
  const seen = new Set();
  const push = (text) => {
    const trimmed = String(text).trim();
    if (trimmed === '' || seen.has(trimmed)) return;
    seen.add(trimmed);
    parts.push(text);
  };
  // service.setQuery 是显式辅助入口：它的查询文本与真实用户消息一起参与画像。
  if (typeof state?.queryText === 'string') push(state.queryText);
  for (const text of userTexts) push(text);
  // 本回合尚未提交的已认领用户消息：与已提交历史去重后一起参与画像。
  for (const text of pendingTexts) push(text);
  if (parts.length === 0 && Object.keys(explicitAnswers).length === 0) return '';
  const queryText = parts.join('\n');
  // 文本里逐字出现的选项回答先合并，显式 service 回答优先级更高。
  const answers = { ...selectionsFromText(queryText), ...explicitAnswers };
  const profile = buildRiskProfile(queryText, answers, { maxQuestions });
  return `[CareGuard context screening]\n${renderProfileText(profile)}`;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply expects a ctx');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('careguard-context-screening requires ctx.systemPrompt.context');
  }
  const maxQuestions = Number.isInteger(config.maxQuestions) && config.maxQuestions >= 0
    ? config.maxQuestions
    : 3;

  // 服务：供宿主/其他组件显式读写当前会话的风险画像（辅助入口，非唯一驱动）。
  const service = {
    setQuery(session, text) {
      if (typeof text !== 'string') throw new TypeError('setQuery expects a string');
      const key = normalizeKey(session);
      if (!key) throw new TypeError('setQuery requires a Session, Agent, or session id');
      const st = getState(key);
      st.queryText = text;
      return recompute(st, maxQuestions);
    },
    recordAnswers(session, answers) {
      if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
        throw new TypeError('recordAnswers expects a plain object');
      }
      const key = normalizeKey(session);
      if (!key) throw new TypeError('recordAnswers requires a Session, Agent, or session id');
      const st = getState(key);
      for (const l of parseAnswers(answers)) st.answers[l.id] = l.value;
      return recompute(st, maxQuestions);
    },
    getProfile(session) {
      const key = normalizeKey(session);
      return key ? (peekState(key)?.profile ?? null) : null;
    },
    getScreeningQuestions(session) {
      const key = normalizeKey(session);
      const profile = key ? peekState(key)?.profile : null;
      return profile ? buildScreeningQuestions(profile.missing, maxQuestions) : [];
    },
    getProfileText(session) {
      const key = normalizeKey(session);
      const profile = key ? peekState(key)?.profile : null;
      return profile ? renderProfileText(profile) : '';
    },
    reset(session) {
      const key = normalizeKey(session);
      if (key) stateBySession.delete(key);
    },
  };

  if (typeof ctx.provide === 'function') ctx.provide(SERVICE_NAME, service);

  // 真实回合钩子：记录本步骤已认领但尚未 append 到 Session 的用户消息，
  // 供宿主在同一请求前的 refreshContext 重算中读到本回合查询。纯记录，不改变决策。
  const offPreStep = typeof ctx.on === 'function'
    ? ctx.on('agent/pre-step', (payload, next) => {
      try {
        recordClaimedUserTexts(payload?.agent, payload?.messages);
      } catch {
        // 记录失败不能阻断真实回合。
      }
      return typeof next === 'function' ? next() : undefined;
    })
    : undefined;

  const off = ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: CONTEXT_ORDER,
    // 保持字面文本：患者输入里即使出现 {{...}} 也不做变量插值。
    interpolate: false,
    // 该上下文是记忆机制本身，宿主关闭可选动态上下文时仍需保留。
    required: true,
    text: (assembleContext) => profileText(assembleContext, maxQuestions),
  });

  return () => {
    if (typeof offPreStep === 'function') {
      try {
        offPreStep();
      } catch {
        // 清理失败不应影响宿主卸载流程。
      }
    }
    if (typeof off === 'function') {
      try {
        off();
      } catch {
        // 清理失败不应影响宿主卸载流程。
      }
    }
  };
}