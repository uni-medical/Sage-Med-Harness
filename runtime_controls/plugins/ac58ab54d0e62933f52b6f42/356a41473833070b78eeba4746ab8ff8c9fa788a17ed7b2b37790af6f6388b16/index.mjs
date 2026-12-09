// LOCKED: false
// LOCKED: false
//
// ColaCare 三阶段多智能体会诊编排（orchestration 扩展服务，不替换 AgentFactory）。
//
// 论文依据（WWW'25, Fig.1 + §4.2）：
//   阶段一 N 个 DoctorAgent 各给出一次初始评审（并行）；
//   阶段二 MetaAgent 先判定 high/low 风险，再纳入证据合成初步报告；
//   阶段三 每轮各 DoctorAgent 表态（agree/disagree + 理由 + 证据引用），确定性一致规则判定，
//          MetaAgent 据此 continue/stop，continue 时结合反对意见修订报告，
//          直到一致或达到 maxRounds（默认 3），输出最终报告与完整轮次轨迹。
//
// 控制算法必须真实执行于 DSH：
//   三个模型可见工具 colacare_start / colacare_vote / colacare_finalize 把阶段闸门暴露给真实
//   Agent 回合。一致判定、continue/stop、maxRounds 由插件规则计算并返回给模型；continue 之后
//   模型才允许（也才有意义）发起下一轮表态，stop 之后再来一轮表态会被工具以真实错误拒绝，
//   未 stop 不得 finalize。状态按 Agent/会话隔离。
//
// 同时保留 colacareConsultService（consult + config），供非 Agent 调用方与检查入口使用；
// consult 的阶段一/二/三判定与工具闸门共用同一组纯函数。
import { randomUUID } from 'node:crypto';

export const name = 'colacare-consult-orchestrator';
export const inject = ['tools'];

const PREFIX = 'colacareConsult';
const SERVICE_NAME = `${PREFIX}Service`;
const TOOL_START = 'colacare_start';
const TOOL_VOTE = 'colacare_vote';
const TOOL_FINALIZE = 'colacare_finalize';

const DEFAULT_MAX_ROUNDS = 3;
const MAX_ROUNDS_LIMIT = 10;
const DEFAULT_MIN_DOCTORS = 1;
const MAX_DOCTORS_LIMIT = 32;
const MAX_SESSIONS = 128;

const STANCES = new Set(['agree', 'disagree']);
const RISKS = new Set(['high', 'low', 'unknown']);

const STATUS_AWAITING = 'awaiting-votes';
const STATUS_STOPPED = 'stopped';
const STATUS_FINALIZED = 'finalized';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function normalizeDoctorId(raw, index) {
  if (raw === undefined || raw === null) return `doctor-${index}`;
  assertNonEmptyString(raw, 'doctor id');
  return raw.trim();
}

/**
 * 校验并规范化会诊配置。纯函数。
 */
export function normalizeConfig(config = {}) {
  if (!isPlainObject(config)) {
    throw new TypeError('config must be a plain object');
  }
  const maxRounds = config.maxRounds === undefined ? DEFAULT_MAX_ROUNDS : config.maxRounds;
  if (!Number.isInteger(maxRounds) || maxRounds < 0 || maxRounds > MAX_ROUNDS_LIMIT) {
    throw new RangeError(`maxRounds must be an integer in [0, ${MAX_ROUNDS_LIMIT}]`);
  }
  const rawDoctors = config.doctors === undefined ? [{ id: 'doctor-0' }] : config.doctors;
  if (!Array.isArray(rawDoctors) || rawDoctors.length < DEFAULT_MIN_DOCTORS) {
    throw new RangeError(`doctors must be a non-empty array (>= ${DEFAULT_MIN_DOCTORS})`);
  }
  if (rawDoctors.length > MAX_DOCTORS_LIMIT) {
    throw new RangeError(`doctors length must be <= ${MAX_DOCTORS_LIMIT}`);
  }
  const seen = new Set();
  const doctors = rawDoctors.map((d, i) => {
    const src = isPlainObject(d) ? d : { id: d };
    const id = normalizeDoctorId(src.id, i);
    if (seen.has(id)) throw new Error(`duplicate doctor id: ${id}`);
    seen.add(id);
    const role = src.role === undefined ? 'specialist' : src.role;
    assertNonEmptyString(role, 'doctor role');
    return Object.freeze({ id, role: role.trim() });
  });
  const requireUnanimous = config.requireUnanimous === undefined ? true : config.requireUnanimous;
  if (typeof requireUnanimous !== 'boolean') {
    throw new TypeError('requireUnanimous must be a boolean');
  }
  return Object.freeze({ maxRounds, doctors: Object.freeze(doctors), requireUnanimous });
}

/**
 * 校验单条 DoctorAgent 表态。纯函数。
 */
export function normalizeVote(vote, doctorId) {
  if (!isPlainObject(vote)) {
    throw new TypeError(`vote for ${doctorId} must be a plain object`);
  }
  const stance = vote.stance;
  if (!STANCES.has(stance)) {
    throw new TypeError(`vote.stance for ${doctorId} must be 'agree' or 'disagree'`);
  }
  const rationale = vote.rationale === undefined ? '' : vote.rationale;
  if (typeof rationale !== 'string') {
    throw new TypeError(`vote.rationale for ${doctorId} must be a string`);
  }
  const evidence = vote.evidence === undefined ? [] : vote.evidence;
  if (!Array.isArray(evidence) || evidence.some((e) => typeof e !== 'string')) {
    throw new TypeError(`vote.evidence for ${doctorId} must be an array of strings`);
  }
  if (stance === 'disagree' && rationale.trim() === '') {
    throw new Error(`disagreeing vote for ${doctorId} must include a rationale`);
  }
  return Object.freeze({
    doctorId,
    stance,
    rationale: rationale.trim(),
    evidence: Object.freeze(evidence.map((e) => e.trim()).filter((e) => e !== '')),
  });
}

/**
 * 确定性一致判定：所有医生 agree，且（若 requireUnanimous）无反对票。
 * 返回 { consensus: boolean, agreeCount, disagreeCount, dissenters }。纯函数。
 */
export function evaluateConsensus(votes, options = {}) {
  if (!Array.isArray(votes) || votes.length === 0) {
    throw new TypeError('votes must be a non-empty array');
  }
  const requireUnanimous = options.requireUnanimous === undefined ? true : options.requireUnanimous;
  if (typeof requireUnanimous !== 'boolean') {
    throw new TypeError('requireUnanimous must be a boolean');
  }
  let agreeCount = 0;
  const dissenters = [];
  for (const v of votes) {
    if (!isPlainObject(v) || !STANCES.has(v.stance)) {
      throw new TypeError('each vote must have a valid stance');
    }
    if (v.stance === 'agree') agreeCount += 1;
    else dissenters.push(v.doctorId);
  }
  const disagreeCount = dissenters.length;
  const consensus = requireUnanimous
    ? disagreeCount === 0
    : agreeCount > disagreeCount;
  return Object.freeze({
    consensus,
    agreeCount,
    disagreeCount,
    dissenters: Object.freeze(dissenters.slice()),
  });
}

/**
 * 轮数上限决策：consensus 或达到轮数上限则 stop，否则 continue。纯函数。
 * 轮次记录中的 MetaAgent 动作使用同一判定，轮数上限由外循环执行。
 */
export function decideNextAction({ round, maxRounds, consensus }) {
  if (!Number.isInteger(round) || round < 0) {
    throw new RangeError('round must be a non-negative integer');
  }
  if (!Number.isInteger(maxRounds) || maxRounds < 0) {
    throw new RangeError('maxRounds must be a non-negative integer');
  }
  if (typeof consensus !== 'boolean') {
    throw new TypeError('consensus must be a boolean');
  }
  if (consensus) return Object.freeze({ action: 'stop', reason: 'consensus' });
  if (round >= maxRounds) return Object.freeze({ action: 'stop', reason: 'max-rounds' });
  return Object.freeze({ action: 'continue', reason: 'dissent' });
}

/**
 * 汇总反对意见与证据，供 MetaAgent 修订报告使用。纯函数。
 */
export function collectDissent(votes) {
  if (!Array.isArray(votes)) throw new TypeError('votes must be an array');
  const items = [];
  for (const v of votes) {
    if (!isPlainObject(v) || !STANCES.has(v.stance)) {
      throw new TypeError('each vote must have a valid stance');
    }
    if (v.stance === 'disagree') {
      items.push(Object.freeze({
        doctorId: v.doctorId,
        rationale: typeof v.rationale === 'string' ? v.rationale : '',
        evidence: Array.isArray(v.evidence) ? v.evidence.slice() : [],
      }));
    }
  }
  return Object.freeze(items);
}

/**
 * 阶段二的风险判定：先统计 high/low，再纳入证据。纯函数。
 * 平票时保守升级为 high；没有任何风险信号时才返回 undetermined。
 */
export function tallyRisk(reviews) {
  if (!Array.isArray(reviews)) throw new TypeError('reviews must be an array');
  let high = 0;
  let low = 0;
  for (const review of reviews) {
    if (!isPlainObject(review)) throw new TypeError('each review must be a plain object');
    if (review.risk === 'high') high += 1;
    else if (review.risk === 'low') low += 1;
  }
  let risk = 'undetermined';
  if (high > low) risk = 'high';
  else if (low > high) risk = 'low';
  else if (high > 0) risk = 'high';
  return Object.freeze({ risk, high, low });
}

/**
 * 校验阶段一评审集合：每位医生恰好一条，风险取值受限，摘要为字符串。
 */
export function normalizeReviews(reviews, doctors) {
  if (!Array.isArray(reviews)) throw new TypeError('reviews must be an array');
  if (!Array.isArray(doctors) || doctors.length === 0) {
    throw new RangeError('doctors must be a non-empty array');
  }
  const expected = new Map(doctors.map((doctor) => [doctor.id, doctor]));
  const seen = new Set();
  const out = [];
  for (const review of reviews) {
    if (!isPlainObject(review)) throw new TypeError('each review must be a plain object');
    const rawId = review.doctorId;
    assertNonEmptyString(rawId, 'review.doctorId');
    const doctorId = rawId.trim();
    if (!expected.has(doctorId)) {
      throw new Error(`review for unknown doctor ${doctorId}; expected ${[...expected.keys()].join(', ')}`);
    }
    if (seen.has(doctorId)) throw new Error(`duplicate review for doctor ${doctorId}`);
    seen.add(doctorId);
    if (!RISKS.has(review.risk)) {
      throw new TypeError(`review.risk for ${doctorId} must be 'high', 'low' or 'unknown'`);
    }
    if (typeof review.summary !== 'string' || review.summary.trim() === '') {
      throw new TypeError(`review.summary for ${doctorId} must be a non-empty string`);
    }
    const evidence = review.evidence === undefined ? [] : review.evidence;
    if (!Array.isArray(evidence) || evidence.some((item) => typeof item !== 'string')) {
      throw new TypeError(`review.evidence for ${doctorId} must be an array of strings`);
    }
    out.push(Object.freeze({
      doctorId,
      risk: review.risk,
      summary: review.summary.trim(),
      evidence: Object.freeze(evidence.map((item) => item.trim()).filter((item) => item !== '')),
    }));
  }
  const missing = [...expected.keys()].filter((id) => !seen.has(id));
  if (missing.length > 0) {
    throw new Error(`阶段一必须为每位 DoctorAgent 各生成一次初始评审；缺少 ${missing.join(', ')}`);
  }
  return Object.freeze(out);
}

function defaultDoctorReview({ doctor, patientRecord, documents }) {
  const docCount = Array.isArray(documents) ? documents.length : 0;
  return {
    doctorId: doctor.id,
    risk: 'unknown',
    summary: `deterministic review by ${doctor.id} (${doctor.role}); documents=${docCount}; record=${String(patientRecord).slice(0, 80)}`,
  };
}

function defaultMetaSynthesize({ reviews = [], patientInfo = '' } = {}) {
  // 风险判定先于证据合成：先得到 high/low，再把证据纳入报告。
  const tally = tallyRisk(reviews);
  return {
    risk: tally.risk,
    report: `synthesized report for ${String(patientInfo).slice(0, 80) || 'patient'}; reviews=${reviews.length}; high=${tally.high}; low=${tally.low}; risk=${tally.risk}`,
  };
}

function defaultDoctorVote({ doctor, report }) {
  return {
    stance: 'agree',
    rationale: `${doctor.id} accepts report: ${String(report).slice(0, 60)}`,
    evidence: [],
  };
}

function defaultMetaRevise({ report, dissent }) {
  const notes = dissent.map((d) => `${d.doctorId}: ${d.rationale}`).join(' | ');
  return { report: `${report} [revised: ${notes}]` };
}

async function callHook(hook, fallback, payload) {
  if (typeof hook === 'function') {
    const out = await hook(payload);
    if (out === undefined || out === null) {
      throw new Error('hook returned empty result');
    }
    return out;
  }
  return fallback(payload);
}

/**
 * 执行一次完整会诊（非 Agent 调用方入口）。模型调用通过 hooks 注入。
 * 返回 { consultationId, risk, finalReport, rounds, trace, stoppedBy }。
 *
 * rounds[].action 记录 MetaAgent 对“是否还需要下一轮”的判定：存在未决反对时为
 * continue/dissent，达成一致时为 stop/consensus；轮数上限由外循环以 stoppedBy
 * = 'max-rounds' 执行，因此未达成一致时会跑满 maxRounds 并留下每轮修订。
 */
export async function runConsultation(input, hooks = {}) {
  if (!isPlainObject(input)) throw new TypeError('input must be a plain object');
  const cfg = normalizeConfig(input.config || {});
  const patientInfo = input.patientInfo === undefined ? '' : input.patientInfo;
  if (typeof patientInfo !== 'string') throw new TypeError('patientInfo must be a string');
  const patientRecord = input.patientRecord === undefined ? '' : input.patientRecord;
  if (typeof patientRecord !== 'string') throw new TypeError('patientRecord must be a string');
  const documents = input.documents === undefined ? [] : input.documents;
  if (!Array.isArray(documents)) throw new TypeError('documents must be an array');
  if (!isPlainObject(hooks)) throw new TypeError('hooks must be a plain object');

  const consultationId = typeof input.consultationId === 'string' && input.consultationId.trim()
    ? input.consultationId.trim()
    : randomUUID();
  const trace = [];

  // 阶段一：并行初始评审
  const initialReviews = await Promise.all(cfg.doctors.map(async (doctor) => {
    const review = await callHook(hooks.doctorReview, defaultDoctorReview, {
      doctor, patientRecord, documents, patientInfo,
    });
    if (!isPlainObject(review)) throw new TypeError(`doctorReview for ${doctor.id} must return an object`);
    return Object.freeze({ doctorId: doctor.id, ...review });
  }));
  trace.push(Object.freeze({ stage: 'initial-reviews', reviews: initialReviews }));

  // 阶段二：MetaAgent 汇总初步报告
  const synthesized = await callHook(hooks.metaSynthesize, defaultMetaSynthesize, {
    reviews: initialReviews, patientInfo,
  });
  if (!isPlainObject(synthesized) || typeof synthesized.report !== 'string') {
    throw new TypeError('metaSynthesize must return { report: string, risk?: string }');
  }
  let currentReport = synthesized.report;
  let currentRisk = typeof synthesized.risk === 'string' ? synthesized.risk : 'undetermined';
  trace.push(Object.freeze({ stage: 'synthesized-report', risk: currentRisk, report: currentReport }));

  // 阶段三：协商循环
  const rounds = [];
  let stoppedBy = null;
  for (let round = 1; round <= cfg.maxRounds; round += 1) {
    const rawVotes = await Promise.all(cfg.doctors.map(async (doctor) => {
      const vote = await callHook(hooks.doctorVote, defaultDoctorVote, {
        doctor, report: currentReport, risk: currentRisk, round, documents,
      });
      return normalizeVote(vote, doctor.id);
    }));
    const consensusInfo = evaluateConsensus(rawVotes, { requireUnanimous: cfg.requireUnanimous });
    const roundDecision = decideNextAction({ round, maxRounds: cfg.maxRounds, consensus: consensusInfo.consensus });
    const metaAction = consensusInfo.consensus ? 'stop' : 'continue';
    const metaReason = consensusInfo.consensus ? 'consensus' : 'dissent';
    const dissent = collectDissent(rawVotes);
    const roundRecord = {
      round,
      votes: rawVotes,
      consensus: consensusInfo,
      action: metaAction,
      reason: metaReason,
      capReached: roundDecision.reason === 'max-rounds',
      reportBefore: currentReport,
      reportAfter: currentReport,
    };
    if (metaAction === 'continue') {
      const revised = await callHook(hooks.metaRevise, defaultMetaRevise, {
        report: currentReport, dissent, round,
      });
      if (!isPlainObject(revised) || typeof revised.report !== 'string') {
        throw new TypeError('metaRevise must return { report: string, risk?: string }');
      }
      currentReport = revised.report;
      if (typeof revised.risk === 'string') currentRisk = revised.risk;
      roundRecord.reportAfter = currentReport;
    }
    rounds.push(Object.freeze(roundRecord));
    trace.push(Object.freeze({ stage: 'consultation-round', ...roundRecord }));
    if (roundDecision.action === 'stop') {
      stoppedBy = roundDecision.reason;
      break;
    }
  }
  if (stoppedBy === null) stoppedBy = 'max-rounds';

  return Object.freeze({
    consultationId,
    risk: currentRisk,
    finalReport: currentReport,
    rounds: Object.freeze(rounds),
    trace: Object.freeze(trace),
    stoppedBy,
  });
}

/**
 * 创建编排服务对象，供宿主通过 ctx.provide 暴露给非 Agent 调用方。
 * 服务级 config 作为默认值，单次 consult 的 input.config 可覆盖它。
 */
export function createConsultationService(config = {}) {
  const cfg = normalizeConfig(config);
  return Object.freeze({
    name: SERVICE_NAME,
    config: cfg,
    async consult(input, hooks) {
      if (!isPlainObject(input)) throw new TypeError('input must be a plain object');
      const merged = input.config === undefined ? cfg : { ...cfg, ...input.config };
      return runConsultation({ ...input, config: merged }, hooks);
    },
  });
}

/* ------------------------------------------------------------------ */
/* 阶段闸门：按 Agent/会话隔离的三阶段会话状态                          */
/* ------------------------------------------------------------------ */

export function createSessionStore() {
  const sessions = new Map();
  return {
    get(key) {
      return sessions.get(key);
    },
    set(key, value) {
      sessions.delete(key);
      sessions.set(key, value);
      while (sessions.size > MAX_SESSIONS) {
        const oldest = sessions.keys().next().value;
        sessions.delete(oldest);
      }
      return value;
    },
    delete(key) {
      return sessions.delete(key);
    },
    clear() {
      sessions.clear();
    },
    get size() {
      return sessions.size;
    },
  };
}

/** 会话键：优先使用调用 Agent 的稳定 id，缺失时回退到单一匿名会话。 */
export function sessionKeyFor(exec) {
  const agent = exec && typeof exec === 'object' ? exec.agent : undefined;
  if (agent) {
    if (typeof agent.id === 'string' && agent.id !== '') return `agent:${agent.id}`;
    return agent;
  }
  return 'session:anonymous';
}

function reviewEvidenceLines(reviews) {
  return reviews.map((review) => `${review.risk} evidence: ${review.doctorId} — ${review.summary}`);
}

/**
 * 单次会诊的阶段闸门。start 完成阶段一/二，vote 推进一轮阶段三，finalize 收尾。
 * 所有判定复用上面的纯函数；状态只属于这个实例。
 */
export function createConsultationSession(defaultConfig = {}) {
  const config = normalizeConfig(defaultConfig);
  let state = null;

  function requireState(toolName) {
    if (!state) {
      throw new Error(`${toolName} requires ${TOOL_START} to start a consultation first`);
    }
    return state;
  }

  function start(input) {
    if (!isPlainObject(input)) throw new TypeError(`${TOOL_START} arguments must be a plain object`);
    const doctorsInput = input.doctors;
    if (!Array.isArray(doctorsInput)) {
      throw new TypeError(`${TOOL_START} requires a doctors array`);
    }
    const cfg = normalizeConfig({
      maxRounds: input.maxRounds === undefined ? config.maxRounds : input.maxRounds,
      doctors: doctorsInput,
      requireUnanimous: input.requireUnanimous === undefined ? config.requireUnanimous : input.requireUnanimous,
    });
    assertNonEmptyString(input.patientRecord, 'patientRecord');
    const patientRecord = input.patientRecord.trim();
    const patientInfo = input.patientInfo === undefined ? '' : input.patientInfo;
    if (typeof patientInfo !== 'string') throw new TypeError('patientInfo must be a string');
    const documents = input.documents === undefined ? [] : input.documents;
    if (!Array.isArray(documents) || documents.some((item) => typeof item !== 'string')) {
      throw new TypeError('documents must be an array of strings');
    }
    const reviews = normalizeReviews(input.reviews, cfg.doctors);
    if (state && state.status === STATUS_AWAITING) {
      throw new Error(`a consultation is already in progress (${state.consultationId}); finish it before starting another`);
    }

    // 阶段二：风险判定先于证据纳入。
    const synthesized = defaultMetaSynthesize({ reviews, patientInfo });
    const report = `${synthesized.report}\n${reviewEvidenceLines(reviews).join('\n')}`;
    const consultationId = randomUUID();
    state = {
      status: STATUS_AWAITING,
      consultationId,
      config: cfg,
      patientInfo,
      patientRecord,
      documents,
      reviews,
      risk: synthesized.risk,
      report,
      round: 1,
      rounds: [],
      stoppedBy: null,
      finalReport: null,
      trace: [
        { stage: 'initial-reviews', reviews },
        { stage: 'synthesized-report', risk: synthesized.risk, report },
      ],
    };

    return {
      stage: 'synthesized-report',
      consultationId,
      risk: synthesized.risk,
      report,
      doctors: cfg.doctors.map((doctor) => ({ id: doctor.id, role: doctor.role })),
      maxRounds: cfg.maxRounds,
      requireUnanimous: cfg.requireUnanimous,
      status: state.status,
      reviews: reviews.map((review) => ({
        doctorId: review.doctorId,
        risk: review.risk,
        summary: review.summary,
        evidence: review.evidence.slice(),
      })),
    };
  }

  function vote(input) {
    const current = requireState(TOOL_VOTE);
    if (current.status === STATUS_FINALIZED) {
      throw new Error(`consultation ${current.consultationId} is already finalized; ${TOOL_VOTE} is not allowed`);
    }
    if (current.status === STATUS_STOPPED) {
      throw new Error(`consultation ${current.consultationId} already stopped by ${current.stoppedBy}; ${TOOL_VOTE} is not allowed`);
    }
    if (!isPlainObject(input)) throw new TypeError(`${TOOL_VOTE} arguments must be a plain object`);
    const votes = input.votes;
    if (!Array.isArray(votes) || votes.length === 0) {
      throw new TypeError(`${TOOL_VOTE} requires a non-empty votes array`);
    }
    const expected = current.config.doctors.map((doctor) => doctor.id);
    const expectedSet = new Set(expected);
    const seen = new Set();
    const normalized = [];
    for (const raw of votes) {
      if (!isPlainObject(raw)) throw new TypeError('each vote must be a plain object');
      assertNonEmptyString(raw.doctorId, 'vote.doctorId');
      const doctorId = raw.doctorId.trim();
      if (!expectedSet.has(doctorId)) {
        throw new Error(`vote from unknown doctor ${doctorId}; expected one of ${expected.join(', ')}`);
      }
      if (seen.has(doctorId)) throw new Error(`duplicate vote for doctor ${doctorId}`);
      seen.add(doctorId);
      normalized.push(normalizeVote(raw, doctorId));
    }
    const missing = expected.filter((id) => !seen.has(id));
    if (missing.length > 0) {
      throw new Error(`every DoctorAgent must vote each round; missing ${missing.join(', ')}`);
    }

    const round = current.round;
    const consensusInfo = evaluateConsensus(normalized, { requireUnanimous: current.config.requireUnanimous });
    const dissent = collectDissent(normalized);
    const capDecision = decideNextAction({
      round,
      maxRounds: current.config.maxRounds,
      consensus: consensusInfo.consensus,
    });
    const action = capDecision.action;
    const reason = capDecision.reason;
    let revisionInstruction = null;
    let reportAfter = current.report;
    if (action === 'continue') {
      const cited = dissent.map((item) => `${item.doctorId} (evidence: ${item.evidence.join(', ') || 'none'}): ${item.rationale}`);
      revisionInstruction = `Revise the preliminary report under MetaAgent control; incorporate: ${cited.join(' | ')}`;
      reportAfter = defaultMetaRevise({ report: current.report, dissent }).report;
    }
    const record = {
      round,
      votes: normalized,
      consensus: consensusInfo,
      action,
      reason,
      dissent,
      revisionInstruction,
      reportBefore: current.report,
      reportAfter,
    };
    current.rounds.push(record);
    current.trace.push({ stage: 'consultation-round', ...record });
    current.report = reportAfter;
    if (action === 'stop') {
      current.status = STATUS_STOPPED;
      current.stoppedBy = reason;
    } else {
      current.round = round + 1;
    }

    const payload = {
      round,
      action,
      reason,
      agreeCount: consensusInfo.agreeCount,
      disagreeCount: consensusInfo.disagreeCount,
      dissenters: consensusInfo.dissenters.slice(),
      dissent: dissent.map((item) => ({
        doctorId: item.doctorId,
        rationale: item.rationale,
        evidence: item.evidence.slice(),
      })),
      report: reportAfter,
      status: current.status,
      roundLimit: current.config.maxRounds,
    };
    if (revisionInstruction !== null) payload.revisionInstruction = revisionInstruction;
    return payload;
  }

  function finalize(input) {
    const current = requireState(TOOL_FINALIZE);
    if (current.status === STATUS_FINALIZED) {
      throw new Error(`consultation ${current.consultationId} is already finalized`);
    }
    if (current.status !== STATUS_STOPPED) {
      throw new Error(
        `cannot finalize before the consultation stops (status=${current.status}); `
        + `${TOOL_VOTE} must return stop or the round limit must be reached`,
      );
    }
    if (!isPlainObject(input)) throw new TypeError(`${TOOL_FINALIZE} arguments must be a plain object`);
    assertNonEmptyString(input.report, 'report');
    current.status = STATUS_FINALIZED;
    current.finalReport = input.report.trim();
    current.trace.push({ stage: 'final-report', report: current.finalReport, stoppedBy: current.stoppedBy });
    return {
      finalReport: current.finalReport,
      risk: current.risk,
      stoppedBy: current.stoppedBy,
      status: current.status,
      consultationId: current.consultationId,
      rounds: current.rounds.map((record) => ({
        round: record.round,
        action: record.action,
        reason: record.reason,
        agreeCount: record.consensus.agreeCount,
        disagreeCount: record.consensus.disagreeCount,
        dissenters: record.consensus.dissenters.slice(),
        dissent: record.dissent.map((item) => ({
          doctorId: item.doctorId,
          rationale: item.rationale,
          evidence: item.evidence.slice(),
        })),
        reportAfter: record.reportAfter,
      })),
      trace: current.trace.map((entry) => ({ ...entry })),
    };
  }

  function snapshot() {
    if (!state) return { status: 'idle' };
    return {
      status: state.status,
      consultationId: state.consultationId,
      risk: state.risk,
      report: state.report,
      round: state.round,
      maxRounds: state.config.maxRounds,
      stoppedBy: state.stoppedBy,
      finalReport: state.finalReport,
      rounds: state.rounds.length,
    };
  }

  return Object.freeze({ config, start, vote, finalize, snapshot, status: () => (state ? state.status : 'idle') });
}

/* ------------------------------------------------------------------ */
/* 模型可见工具：真实执行面                                            */
/* ------------------------------------------------------------------ */

function doctorParameters() {
  return {
    type: 'array',
    minItems: DEFAULT_MIN_DOCTORS,
    description: 'DoctorAgent 列表；每位医生在阶段一给出一次初始评审，在阶段三每轮表态一次。',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '医生身份，用于评审与表态对齐。' },
        role: { type: 'string', description: '专科角色，可选，默认 specialist。' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  };
}

function reviewParameters() {
  return {
    type: 'array',
    description: '阶段一并行评审结果：每位医生一条，含 high/low 风险与摘要（可附证据）。',
    items: {
      type: 'object',
      properties: {
        doctorId: { type: 'string' },
        risk: { type: 'string', enum: ['high', 'low', 'unknown'] },
        summary: { type: 'string' },
        evidence: { type: 'array', items: { type: 'string' } },
      },
      required: ['doctorId', 'risk', 'summary'],
      additionalProperties: false,
    },
  };
}

function voteParameters() {
  return {
    type: 'array',
    minItems: DEFAULT_MIN_DOCTORS,
    description: '本轮每位 DoctorAgent 的表态；disagree 必须带 rationale，证据写入 evidence。',
    items: {
      type: 'object',
      properties: {
        doctorId: { type: 'string' },
        stance: { type: 'string', enum: ['agree', 'disagree'] },
        rationale: { type: 'string' },
        evidence: { type: 'array', items: { type: 'string' } },
      },
      required: ['doctorId', 'stance'],
      additionalProperties: false,
    },
  };
}

const START_PARAMETERS = {
  type: 'object',
  properties: {
    patientInfo: { type: 'string', description: '患者基本信息（年龄、原发病等）。' },
    patientRecord: { type: 'string', description: '初始病历/结构化 EHR 摘要，阶段一评审的输入。' },
    documents: {
      type: 'array',
      items: { type: 'string' },
      description: '检索到的证据文档（如 Document[1] ...），用于证据引用。',
    },
    doctors: doctorParameters(),
    maxRounds: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_ROUNDS_LIMIT,
      description: '阶段三协商轮数上限，默认 3。',
    },
    requireUnanimous: {
      type: 'boolean',
      description: '一致判定是否要求全体同意，默认 true；false 时多数同意即 consensus。',
    },
    reviews: reviewParameters(),
  },
  required: ['patientRecord', 'doctors', 'reviews'],
  additionalProperties: false,
};

const VOTE_PARAMETERS = {
  type: 'object',
  properties: { votes: voteParameters() },
  required: ['votes'],
  additionalProperties: false,
};

const FINALIZE_PARAMETERS = {
  type: 'object',
  properties: {
    report: { type: 'string', description: 'MetaAgent 的最终报告全文。' },
  },
  required: ['report'],
  additionalProperties: false,
};

const START_OUTPUT = {
  type: 'object',
  properties: {
    stage: { type: 'string' },
    consultationId: { type: 'string' },
    risk: { type: 'string' },
    report: { type: 'string' },
    doctors: { type: 'array' },
    maxRounds: { type: 'integer' },
    requireUnanimous: { type: 'boolean' },
    status: { type: 'string' },
    reviews: { type: 'array' },
  },
  required: ['stage', 'risk', 'report', 'doctors', 'maxRounds', 'status'],
};

const VOTE_OUTPUT = {
  type: 'object',
  properties: {
    round: { type: 'integer' },
    action: { type: 'string', enum: ['continue', 'stop'] },
    reason: { type: 'string' },
    agreeCount: { type: 'integer' },
    disagreeCount: { type: 'integer' },
    dissenters: { type: 'array', items: { type: 'string' } },
    dissent: { type: 'array' },
    revisionInstruction: { type: 'string' },
    report: { type: 'string' },
    status: { type: 'string' },
    roundLimit: { type: 'integer' },
  },
  required: ['round', 'action', 'reason', 'agreeCount', 'disagreeCount', 'dissenters', 'status'],
};

const FINALIZE_OUTPUT = {
  type: 'object',
  properties: {
    finalReport: { type: 'string' },
    risk: { type: 'string' },
    stoppedBy: { type: 'string' },
    status: { type: 'string' },
    consultationId: { type: 'string' },
    rounds: { type: 'array' },
    trace: { type: 'array' },
  },
  required: ['finalReport', 'stoppedBy', 'status'],
};

function renderValue(head, value) {
  return [{ type: 'text', text: `${head}\n${JSON.stringify(value)}` }];
}

/**
 * 构建三个模型可见工具。状态按调用 Agent 隔离，闸门由插件规则计算，
 * 因此下一次是否允许发起新一轮模型调用由本插件决定，而不是提示词建议。
 */
export function createConsultationTools(options = {}) {
  const config = options.config === undefined ? {} : options.config;
  const store = options.store === undefined ? createSessionStore() : options.store;

  function sessionFor(exec) {
    const key = sessionKeyFor(exec);
    const existing = store.get(key);
    if (existing) return existing;
    return store.set(key, createConsultationSession(config));
  }

  const start = {
    name: TOOL_START,
    description:
      '开始一次 ColaCare 三阶段会诊并完成阶段一/阶段二：提交每位 DoctorAgent 的初始评审（并行），'
      + '插件先按评审给出 high/low 死亡率风险判定，再把证据合成初步报告，返回 awaiting-votes 状态。'
      + '此后必须用 colacare_vote 推进协商。',
    parameters: START_PARAMETERS,
    output: {
      schema: START_OUTPUT,
      render: (args, value) => renderValue(
        `stage=${value.stage} risk=${value.risk} status=${value.status} maxRounds=${value.maxRounds} `
        + `doctors=${value.doctors.map((doctor) => doctor.id).join(',')}`,
        value,
      ),
    },
    async execute(args, exec) {
      return sessionFor(exec).start(args);
    },
  };

  const vote = {
    name: TOOL_VOTE,
    description:
      '提交本轮每位 DoctorAgent 对当前初步报告的表态（agree/disagree + 理由 + 证据引用）。'
      + '插件用确定性一致规则判定：全体同意为 consensus 并 stop；存在未决反对时结合反对证据给出修订指令并 '
      + 'continue（仅当未达 maxRounds）；达到轮数上限则以 max-rounds 停止。stop 之后不得再表态。',
    parameters: VOTE_PARAMETERS,
    output: {
      schema: VOTE_OUTPUT,
      render: (args, value) => renderValue(
        `round=${value.round} action=${value.action} reason=${value.reason} agree=${value.agreeCount} `
        + `disagree=${value.disagreeCount} dissenters=${value.dissenters.length > 0 ? value.dissenters.join(',') : 'none'} `
        + `status=${value.status} roundLimit=${value.roundLimit}`,
        value,
      ),
    },
    async execute(args, exec) {
      return sessionFor(exec).vote(args);
    },
  };

  const finalize = {
    name: TOOL_FINALIZE,
    description:
      '会诊停止后输出最终报告。仅当 colacare_vote 返回 stop（consensus 或 max-rounds）后允许调用；'
      + '返回最终报告、停止原因与完整轮次轨迹。',
    parameters: FINALIZE_PARAMETERS,
    output: {
      schema: FINALIZE_OUTPUT,
      render: (args, value) => renderValue(
        `stoppedBy=${value.stoppedBy} status=${value.status} rounds=${value.rounds.length}`,
        value,
      ),
    },
    async execute(args, exec) {
      return sessionFor(exec).finalize(args);
    },
  };

  return Object.freeze({ store, start, vote, finalize });
}

/**
 * 插件入口。注册带前缀的会诊服务与三个模型可见工具；不替换 AgentFactory，
 * 也不注册新的 Provider，因此原生 Agent 循环保持原样。
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide is required');
  }
  const service = createConsultationService(config);
  ctx.provide(SERVICE_NAME, service);
  const disposers = [];
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    const tools = createConsultationTools({ config: service.config });
    for (const definition of [tools.start, tools.vote, tools.finalize]) {
      disposers.push(ctx.tools.register(definition));
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // 卸载时的清理失败不影响插件退出
        }
      }
    });
  }
  return service;
}

export default { name, inject, apply };