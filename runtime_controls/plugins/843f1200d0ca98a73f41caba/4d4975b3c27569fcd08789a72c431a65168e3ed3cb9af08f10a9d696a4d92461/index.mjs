// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * RareAgents Algorithm 1 multidisciplinary-team (MDT) consensus orchestrator.
 *
 * Owned control flow (harness role `orchestration`, replaces
 * `@deepseek-ai/dsh-agent-loop`):
 *
 *   This plugin replaces the native single-agent ReAct loop and owns the *per-turn
 *   control flow* of every Agent it creates. It does not merely expose an
 *   orchestrator object: each turn is driven here, and every model request of the
 *   turn is issued by this module through `ctx.llm.stream`. As the loop, it also
 *   records the native request envelope: a `request/header` epoch snapshot and
 *   `request/context` metadata before the requests that use them, so a stored session
 *   reconstructs exactly which header every model request was built under. It also
 *   takes the session persistence backend's write handle before publication and
 *   closes it on disposal, so the stored log replays under the host lifecycle format.
 *
 *     1. MDT formation (Algorithm 1, line 3-6) - the coordinator scores the
 *        predefined specialist pool against the patient task R and assembles the
 *        team (deterministic token/bigram overlap with each role description).
 *     2. Consensus rounds (line 10-16) - for every still-unfinished specialist the
 *        loop retrieves memory MR and tool feedback TR and asks the model for the
 *        opinion O from (DeltaO, MR, TR). MEETING (line 17-21) merges the round: an
 *        empty DeltaO resolves the specialist and joins the collected opinion set, a
 *        non-empty DeltaO keeps it in the loop with the merged DeltaO.
 *     3. Termination - the loop stops when every specialist resolved (consensus) or
 *        after maxRounds rounds.
 *     4. Report and decision (line 24, line 28) - the coordinator requests the report
 *        DR over the collected opinions and then the final decision A from (R, DR, MR, TR).
 *     5. Memory (line 30-32) - every participating specialist appends (R, A) to its
 *        bounded memory, which the next turn retrieves as MR.
 *
 *   The identical mechanism is exposed as the deterministic service
 *   `rareagentsMdtOrchestrator` (selection, round scheduling, MEETING merge, memory
 *   update), so the paper's scheduling rules can be audited without a model.
 *
 * Documented limitations (also recorded in the entry declaration):
 *   - The specialists are the profile's model route; there is no domain-specific
 *     fine-tuning of the underlying LLM.
 *   - Memory retrieval is this plugin's in-process (R, A) store, not Emb(R) top-k over
 *     a rare-disease case bank.
 *   - TR (tool feedback) is present in the loop contract but stays empty: the MDT
 *     specialists are opinion-only agents and this loop executes no tool calls, so a
 *     model tool-call request is surfaced as a turn failure instead of being dropped.
 *   - A turn whose text shares no term with the specialist pool does not convene an
 *     MDT; the coordinating model answers it directly in one request. The pool is
 *     never padded with irrelevant specialists for such a turn.
 *   - No RareBench / MIMIC-IV-Ext-Rare experiment or metric is reproduced; this is not
 *     a scientific or clinical validity claim.
 */
import { randomUUID } from 'node:crypto';

export const name = 'rareagents-mdt-orchestrator';
export const inject = ['systemPrompt', 'agents', 'sessions', 'llm'];

const SERVICE_KEY = 'rareagentsMdtOrchestrator';
const PREFIX = 'rareagents-mdt';
const SECTION_NAME = `${PREFIX}:protocol`;
const CANCEL_CAUSES = new Set(['user', 'parent', 'hook', 'disposed', 'legacy']);
const INBOX_TARGETS = ['next-turn', 'next-step'];
const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_MAX_SPECIALISTS = 8;
const DEFAULT_MAX_MEMORY_ENTRIES = 20;
const DEFAULT_MAX_DELTA_ITEMS = 8;
const MEMORY_RETRIEVAL_LIMIT = 3;
const OPINION_SUMMARY_LIMIT = 240;

/**
 * Predefined specialist pool SP (paper, Table 7). The paper defines 41 departments
 * with a natural-language description and a system message per department; the pool
 * below is a compact, task-domain-agnostic subset that can be replaced entirely
 * through `config.rolePool`. Descriptions are what the coordinator scores, so they
 * carry the vocabulary of their specialty instead of a specialty name alone.
 */
export const DEFAULT_ROLE_POOL = Object.freeze([
  Object.freeze({
    id: 'cardiology',
    description: '心内科：心悸、晕厥、胸痛、心电图ST段改变、心律失常、心力衰竭、高血压',
    systemMessage: '你是心内科专科医师，负责从心血管角度评估病例并给出诊断与处置意见。',
  }),
  Object.freeze({
    id: 'neurology',
    description: '神经内科：头痛、眩晕、意识障碍、癫痫、肢体无力、感觉异常、脑卒中',
    systemMessage: '你是神经内科专科医师，负责从神经系统角度评估病例并给出诊断与处置意见。',
  }),
  Object.freeze({
    id: 'nephrology',
    description: '肾内科：水肿、肾功能异常、尿检异常、透析、电解质紊乱、肾小球疾病',
    systemMessage: '你是肾内科专科医师，负责从肾脏与电解质角度评估病例并给出诊断与处置意见。',
  }),
  Object.freeze({
    id: 'hematology',
    description: '血液科：贫血、血小板减少、白细胞异常、凝血功能异常、骨髓检查',
    systemMessage: '你是血液科专科医师，负责从血液系统角度评估病例并给出诊断与处置意见。',
  }),
  Object.freeze({
    id: 'pharmacy',
    description: '药学部：用药方案、剂量调整、药物相互作用、不良反应、抗菌药物',
    systemMessage: '你是临床药学专科医师，负责评估用药方案、剂量与相互作用风险。',
  }),
  Object.freeze({
    id: 'radiology',
    description: '影像科：CT、MRI、X线、超声、影像学表现、放射性检查',
    systemMessage: '你是影像科专科医师，负责解读影像学检查结果并给出影像学意见。',
  }),
]);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// ---------------------------------------------------------------------------
// Pure logic: coordinator selection (Algorithm 1, line 3-6)
// ---------------------------------------------------------------------------

/**
 * Tokenize text for deterministic relevance scoring. Latin words stay whole
 * tokens; CJK runs contribute overlapping bigrams so that a Chinese task sentence
 * and a Chinese role description can share vocabulary without a segmenter.
 */
function tokenize(text) {
  if (!isNonEmptyString(text)) return [];
  const lower = text.toLowerCase();
  const tokens = [];
  for (const word of lower.split(/[^a-z0-9]+/u)) {
    if (word.length > 0) tokens.push(word);
  }
  for (const run of lower.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let index = 0; index + 1 < run.length; index += 1) tokens.push(run.slice(index, index + 2));
  }
  return tokens;
}

/**
 * Deterministic relevance scoring between task text and a role description.
 * Score = shared distinct tokens / sqrt(role tokens) plus a small exact-substring
 * bonus. Pure function, no model calls.
 */
export function scoreRoleRelevance(taskText, roleDescription) {
  const taskTokens = new Set(tokenize(taskText));
  const roleTokens = tokenize(roleDescription);
  if (taskTokens.size === 0 || roleTokens.length === 0) return 0;
  const roleSet = new Set(roleTokens);
  let shared = 0;
  for (const token of roleSet) {
    if (taskTokens.has(token)) shared += 1;
  }
  if (shared === 0) return 0;
  const base = shared / Math.sqrt(roleSet.size);
  const bonus = isNonEmptyString(taskText) && isNonEmptyString(roleDescription)
    && taskText.toLowerCase().includes(roleDescription.toLowerCase().slice(0, 24))
    ? 0.25
    : 0;
  return Number((base + bonus).toFixed(6));
}

function normalizeRole(role, index) {
  if (!role || typeof role !== 'object') {
    throw new TypeError(`role at index ${index} must be an object`);
  }
  if (!isNonEmptyString(role.id)) {
    throw new TypeError(`role at index ${index} requires a non-empty string id`);
  }
  if (!isNonEmptyString(role.description)) {
    throw new TypeError(`role ${role.id} requires a non-empty string description`);
  }
  const systemMessage = isNonEmptyString(role.systemMessage) ? role.systemMessage : role.description;
  return { id: role.id, description: role.description, systemMessage };
}

function normalizeRolePool(rolePool) {
  if (!Array.isArray(rolePool) || rolePool.length === 0) {
    throw new TypeError('rolePool must be a non-empty array of roles');
  }
  const seen = new Set();
  const out = [];
  for (let index = 0; index < rolePool.length; index += 1) {
    const role = normalizeRole(rolePool[index], index);
    if (seen.has(role.id)) {
      throw new TypeError(`duplicate role id: ${role.id}`);
    }
    seen.add(role.id);
    out.push(role);
  }
  return out;
}

function normalizePositiveInt(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return value;
}

/**
 * Coordinator selection: rank roles by relevance, keep only positively scored
 * roles, cap at maxSpecialists, tie-break by pool order for determinism.
 * Returns [] when nothing matches; the caller decides the fallback.
 */
export function selectSpecialists(taskText, rolePool, options = {}) {
  const roles = normalizeRolePool(rolePool);
  const maxSpecialists = normalizePositiveInt(options.maxSpecialists, roles.length, 'maxSpecialists');
  const scored = roles.map((role, index) => ({
    role,
    index,
    score: scoreRoleRelevance(taskText, role.description),
  }));
  const positive = scored.filter((entry) => entry.score > 0);
  positive.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return positive.slice(0, maxSpecialists).map((entry) => ({ ...entry.role, score: entry.score }));
}

// ---------------------------------------------------------------------------
// Pure logic: MEETING aggregation (Algorithm 1, line 17-21)
// ---------------------------------------------------------------------------

/**
 * MEETING step: merge one round of specialist opinions into the next-round delta set.
 * An opinion is resolved when its delta is empty; unresolved opinions are carried
 * forward as the next DeltaO, deduplicated by role id.
 */
export function mergeMeetingRound(opinions) {
  if (!Array.isArray(opinions)) {
    throw new TypeError('opinions must be an array');
  }
  const nextDelta = [];
  const resolved = [];
  const seen = new Set();
  for (const opinion of opinions) {
    if (!opinion || typeof opinion !== 'object') {
      throw new TypeError('each opinion must be an object');
    }
    if (!isNonEmptyString(opinion.roleId)) {
      throw new TypeError('opinion requires a non-empty roleId');
    }
    if (seen.has(opinion.roleId)) {
      throw new TypeError(`duplicate opinion for role: ${opinion.roleId}`);
    }
    seen.add(opinion.roleId);
    const delta = Array.isArray(opinion.delta) ? opinion.delta.filter(isNonEmptyString) : [];
    if (delta.length === 0) {
      resolved.push({ roleId: opinion.roleId, opinion: opinion.opinion ?? null });
    } else {
      nextDelta.push({ roleId: opinion.roleId, delta });
    }
  }
  return { nextDelta, resolved, converged: nextDelta.length === 0 };
}

/**
 * Read one model-authored opinion O into the next DeltaO. The protocol prompt asks
 * the specialist to open with 无待处理意见 / 待处理意见： so that consensus is explicit;
 * an opinion without a marker keeps its own first conclusion open, which never
 * reports a false consensus.
 */
export function parseSpecialistDelta(text) {
  if (typeof text !== 'string') return [];
  const normalized = text.trim();
  if (normalized === '') return [];
  if (/无待处理意见|无新增意见|无待澄清|无遗留问题|no (?:pending|open) (?:question|issue)/iu.test(normalized)) {
    return [];
  }
  const pending = /待处理意见[：:]([\s\S]*)/u.exec(normalized);
  if (pending !== null) {
    const items = pending[1]
      .split(/[；;、\n]+/u)
      .map((item) => item.trim().replace(/^[-*\d.、)）\s]+/u, '').trim())
      .filter((item) => item.length >= 2);
    return items.slice(0, DEFAULT_MAX_DELTA_ITEMS);
  }
  const firstClause = normalized.split(/[。\n]/u)[0].trim();
  const summary = (firstClause.length > 0 ? firstClause : normalized).slice(0, OPINION_SUMMARY_LIMIT);
  return summary.length === 0 ? [] : [summary];
}

// ---------------------------------------------------------------------------
// Pure logic: round scheduling (Algorithm 1, main loop)
// ---------------------------------------------------------------------------

/**
 * Coroutine form of one Algorithm 1 consultation. Every pending (specialist, round)
 * slot is yielded as `{role, round, delta, memory, tools}`; the driving generator
 * result `{opinion, delta, memory?, tools?}` is fed back. A synchronous and an
 * awaiting driver share this single state machine.
 */
function* orchestrationCoroutine({ taskText, rolePool, maxRounds, maxSpecialists, generator }) {
  const roles = normalizeRolePool(rolePool);
  const selected = selectSpecialists(taskText, roles, { maxSpecialists });
  const team = selected.length > 0
    ? selected
    : roles.slice(0, maxSpecialists).map((role) => ({ ...role, score: 0 }));

  const state = new Map();
  for (const role of team) {
    // Algorithm 1 initialises every specialist with DeltaO = R.
    state.set(role.id, { delta: [taskText], done: false, memory: [], tools: [] });
  }

  const trace = [];
  const collected = [];
  let round = 0;
  let converged = false;

  while (!converged && round < maxRounds) {
    const opinions = [];
    for (const member of team) {
      const entry = state.get(member.id);
      if (entry.done) continue;
      const result = yield {
        role: { id: member.id, description: member.description, systemMessage: member.systemMessage },
        round,
        delta: entry.delta.slice(),
        memory: entry.memory.slice(),
        tools: entry.tools.slice(),
      };
      if (!result || typeof result !== 'object') {
        throw new TypeError(`generator returned invalid result for role ${member.id}`);
      }
      const delta = Array.isArray(result.delta) ? result.delta.filter(isNonEmptyString) : [];
      opinions.push({ roleId: member.id, opinion: result.opinion ?? null, delta });
      if (Array.isArray(result.memory)) entry.memory = result.memory.filter(isNonEmptyString);
      if (Array.isArray(result.tools)) entry.tools = result.tools.filter(isNonEmptyString);
    }
    const meeting = mergeMeetingRound(opinions);
    trace.push({
      round,
      opinions: opinions.map((opinion) => ({ roleId: opinion.roleId, delta: opinion.delta })),
      converged: meeting.converged,
    });
    for (const resolved of meeting.resolved) {
      const entry = state.get(resolved.roleId);
      if (entry !== undefined) {
        entry.done = true;
        collected.push({ roleId: resolved.roleId, opinion: resolved.opinion });
      }
    }
    for (const next of meeting.nextDelta) {
      const entry = state.get(next.roleId);
      if (entry !== undefined) entry.delta = next.delta;
    }
    converged = meeting.converged;
    round += 1;
  }

  return {
    team: team.map((member) => ({ id: member.id, score: member.score })),
    rounds: round,
    converged,
    opinions: collected,
    trace,
  };
}

function normalizeOrchestrationInput(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('input must be an object');
  }
  const { taskText, generator } = input;
  if (!isNonEmptyString(taskText)) {
    throw new TypeError('taskText must be a non-empty string');
  }
  if (typeof generator !== 'function') {
    throw new TypeError('generator must be a function');
  }
  const maxRounds = normalizePositiveInt(input.maxRounds, DEFAULT_MAX_ROUNDS, 'maxRounds');
  const maxSpecialists = normalizePositiveInt(input.maxSpecialists, DEFAULT_MAX_SPECIALISTS, 'maxSpecialists');
  const rolePool = normalizeRolePool(input.rolePool);
  return { taskText: taskText.trim(), rolePool, maxRounds, maxSpecialists, generator };
}

/**
 * Deterministic (synchronous) Algorithm 1 driver. The generator must return the
 * opinion result directly; a promise is rejected so a caller cannot silently skip
 * rounds by returning thenables.
 */
export function runOrchestration(input) {
  const normalized = normalizeOrchestrationInput(input);
  const coroutine = orchestrationCoroutine(normalized);
  let step = coroutine.next();
  while (step.done !== true) {
    const value = normalized.generator(step.value);
    if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
      throw new TypeError('runOrchestration generator must be synchronous; use runOrchestrationAsync to await opinions');
    }
    step = coroutine.next(value);
  }
  return step.value;
}

/** Awaiting Algorithm 1 driver used by the turn driver: one model call per opinion. */
export async function runOrchestrationAsync(input) {
  const normalized = normalizeOrchestrationInput(input);
  const coroutine = orchestrationCoroutine(normalized);
  let step = coroutine.next();
  while (step.done !== true) {
    const value = await normalized.generator(step.value);
    step = coroutine.next(value);
  }
  return step.value;
}

/**
 * Memory update (Algorithm 1, line 30-32): append (R, A) to every agent's memory,
 * bounded by maxEntries (oldest dropped first). Pure function.
 */
export function updateMemories(memories, taskText, decision, maxEntries = DEFAULT_MAX_MEMORY_ENTRIES) {
  if (!memories || typeof memories !== 'object' || Array.isArray(memories)) {
    throw new TypeError('memories must be an object keyed by role id');
  }
  if (!isNonEmptyString(taskText)) {
    throw new TypeError('taskText must be a non-empty string');
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError('maxEntries must be a positive integer');
  }
  const out = {};
  for (const [roleId, list] of Object.entries(memories)) {
    const previous = Array.isArray(list) ? list.slice() : [];
    previous.push({ taskText, decision: decision ?? null, at: previous.length });
    out[roleId] = previous.slice(Math.max(0, previous.length - maxEntries));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Prompt text (coordinator protocol of the paper)
// ---------------------------------------------------------------------------

function specialistPrompt({ taskText, role, round, delta, memory, tools }) {
  const lines = [];
  lines.push(`【MDT 多学科会诊 · 第 ${round + 1} 轮 · ${role.id}】`);
  lines.push(`你的专科：${role.description}`);
  lines.push(`角色设定：${role.systemMessage}`);
  lines.push('');
  lines.push(`会诊任务 R：${taskText}`);
  lines.push('');
  lines.push(`本轮待处理意见 DeltaO：${delta.length === 0 ? '（无）' : ''}`);
  for (const item of delta) lines.push(`- ${item}`);
  lines.push(`记忆检索 MR：${memory.length === 0 ? '（无）' : ''}`);
  for (const item of memory) lines.push(`- ${item}`);
  lines.push(`工具反馈 TR：${tools.length === 0 ? '（无）' : ''}`);
  for (const item of tools) lines.push(`- ${item}`);
  lines.push('');
  lines.push('请基于 (DeltaO, MR, TR) 给出你本轮的专科意见 O，并遵守输出协议：');
  lines.push('- 若本轮已无需要继续讨论的问题，请以「无待处理意见」开头，随后给出你的结论；');
  lines.push('- 若仍有需要其他专家继续澄清的问题，请先写「待处理意见：」，再用「；」分隔逐条列出。');
  return lines.join('\n');
}

function reportPrompt({ taskText, result }) {
  const lines = [];
  lines.push('【MDT 报告汇总】');
  lines.push(`会诊任务 R：${taskText}`);
  lines.push(`共识状态：${result.converged ? '已达成共识' : `未达成共识（已达最大轮数 ${result.rounds}）`}`);
  lines.push(`执行轮数：${result.rounds}`);
  lines.push('已收敛专家意见 O：');
  if (result.opinions.length === 0) {
    lines.push('- （无专家在本轮达成收敛）');
  } else {
    for (const opinion of result.opinions) {
      const text = typeof opinion.opinion === 'string' ? opinion.opinion : '';
      lines.push(`- [${opinion.roleId}] ${text}`);
    }
  }
  lines.push('');
  lines.push('请汇总上述多学科意见，输出报告 DR：要点式列出共识、分歧与仍需澄清之处。');
  return lines.join('\n');
}

function decisionPrompt({ taskText, dr, result, memory }) {
  const lines = [];
  lines.push('【最终决策】');
  lines.push(`会诊任务 R：${taskText}`);
  lines.push(`报告 DR：${dr}`);
  lines.push(`记忆检索 MR：${memory.length === 0 ? '（无）' : ''}`);
  for (const item of memory) lines.push(`- ${item}`);
  lines.push('工具反馈 TR：（无）');
  lines.push(`MDT 专家意见数：${result.opinions.length}，执行轮数：${result.rounds}，共识：${result.converged ? '是' : '否'}`);
  lines.push('');
  lines.push('请以主治医师身份，结合 (R, DR, MR, TR) 输出最终决策 A（诊断意见与后续处置），并注明不确定性与需要人工复核之处。');
  return lines.join('\n');
}

function sectionText(settings) {
  return [
    `You are the attending-physician coordinator of the ${PREFIX} orchestrator (RareAgents Algorithm 1).`,
    'You own each turn: you convene a multidisciplinary team from the predefined specialist pool,',
    'collect one opinion per unfinished specialist per round from (DeltaO, memory, tool feedback),',
    'merge the round in a MEETING, stop on consensus or at maxRounds, then produce the report DR and',
    `the final decision A. Defaults: maxRounds=${settings.maxRounds}, maxSpecialists=${settings.maxSpecialists},`,
    `maxMemoryEntries=${settings.maxMemoryEntries}.`,
    'Specialist opinions are hypotheses for a qualified clinician to review, not a diagnosis or a treatment order.',
  ].join(' ');
}

// ---------------------------------------------------------------------------
// Message helpers
// ---------------------------------------------------------------------------

function messageText(message) {
  if (typeof message === 'string') return message;
  if (message === null || typeof message !== 'object') return '';
  if (typeof message.text === 'string') return message.text;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function createUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function assertUserMessage(message, label) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    throw new TypeError(`${label} must be a user message object`);
  }
  if (typeof message.id !== 'string' || message.id === '') {
    throw new TypeError(`${label}.id must be a non-empty string`);
  }
  if (message.role !== 'user') throw new TypeError(`${label}.role must be "user"`);
  if (!Array.isArray(message.content)) throw new TypeError(`${label}.content must be an array`);
  return message;
}

function createSystemMessage(text) {
  return {
    id: randomUUID(),
    role: 'system',
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    source: { kind: 'system-prompt' },
  };
}

function createAssistantMessage(text, route) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    source: { kind: 'model', provider: route.provider, model: route.model },
  };
}

function createInjectedMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function structuredFailure(error) {
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') {
    const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'UNKNOWN';
    return { code, message: error.message };
  }
  return { code: 'UNKNOWN', message: String(error) };
}

function cancelCauseOf(value, label) {
  if (value === undefined || value === null) return { kind: 'user' };
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  if (!CANCEL_CAUSES.has(value.kind)) throw new TypeError(`${label}.kind is not a DSH cancel cause`);
  if (value.kind === 'hook' && typeof value.reason !== 'string') {
    throw new TypeError(`${label}.reason must be a string for a hook cancellation`);
  }
  return { ...value };
}

// ---------------------------------------------------------------------------
// Durable inbox
// ---------------------------------------------------------------------------

/**
 * DSH Inbox over a real Session. Pending input is folded from
 * `agent/inbox/spliced` events, so a restored session replays the same queue.
 */
function createInbox(session, onChange) {
  const state = { 'next-turn': [], 'next-step': [] };
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'agent/inbox/spliced') continue;
    const splice = event.data;
    if (!splice || !INBOX_TARGETS.includes(splice.target)) continue;
    const list = state[splice.target];
    const removed = splice.removedCount ?? 0;
    if (!Number.isSafeInteger(splice.start) || splice.start < 0 || splice.start > list.length) continue;
    if (!Number.isSafeInteger(removed) || removed < 0 || splice.start + removed > list.length) continue;
    const inserted = Array.isArray(splice.inserted) ? splice.inserted : [];
    if (inserted.some((message) => message === null || typeof message !== 'object' || typeof message.id !== 'string')) continue;
    list.splice(splice.start, removed, ...inserted);
  }

  const listFor = (target) => {
    if (!INBOX_TARGETS.includes(target)) throw new TypeError('inbox target must be "next-turn" or "next-step"');
    return state[target];
  };

  const mutate = (target, start, deleteCount, inserted, notify) => {
    const list = listFor(target);
    const offset = start === Infinity ? list.length : Math.trunc(start);
    const actualStart = offset < 0 ? Math.max(list.length + offset, 0) : Math.min(offset, list.length);
    const removed = list.splice(actualStart, Math.max(Math.trunc(deleteCount), 0), ...inserted);
    session.append('agent/inbox/spliced', {
      target,
      start: actualStart,
      ...(removed.length === 0 ? {} : { removedCount: removed.length }),
      inserted: [...inserted],
    });
    if (notify && inserted.length > 0) onChange();
    return removed;
  };

  const locate = (messageId) => {
    for (const target of INBOX_TARGETS) {
      const index = state[target].findIndex((message) => message.id === messageId);
      if (index >= 0) return { target, index };
    }
    return undefined;
  };

  return {
    get nextTurn() {
      return state['next-turn'];
    },
    get nextStep() {
      return state['next-step'];
    },
    get hasPending() {
      return state['next-turn'].length > 0 || state['next-step'].length > 0;
    },
    append(target, message) {
      assertUserMessage(message, 'inbox message');
      mutate(target, Infinity, 0, [message], true);
    },
    prepend(target, message) {
      assertUserMessage(message, 'inbox message');
      mutate(target, 0, 0, [message], true);
    },
    splice(target, start, deleteCount, inserted = []) {
      for (const message of inserted) assertUserMessage(message, 'inbox message');
      return mutate(target, start, deleteCount, [...inserted], false);
    },
    clear() {
      mutate('next-step', 0, state['next-step'].length, [], false);
      mutate('next-turn', 0, state['next-turn'].length, [], false);
    },
    replace(messageId, message) {
      assertUserMessage(message, 'replacement message');
      const location = locate(messageId);
      if (location === undefined) return false;
      mutate(location.target, location.index, 1, [message], false);
      return true;
    },
    remove(messageId) {
      const location = locate(messageId);
      if (location === undefined) return false;
      mutate(location.target, location.index, 1, [], false);
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// Native agent over one real Session; the turn runs Algorithm 1
// ---------------------------------------------------------------------------

function normalizeRoute(source, label) {
  if (source === undefined || source === null) return null;
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError(`${label} must be an object`);
  }
  const { provider, model, maxTokens } = source;
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError(`${label}.provider must be a non-empty string`);
  }
  if (typeof model !== 'string' || model.trim() === '') {
    throw new TypeError(`${label}.model must be a non-empty string`);
  }
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens <= 0)) {
    throw new TypeError(`${label}.maxTokens must be a positive integer`);
  }
  return { provider: provider.trim(), model: model.trim(), ...(maxTokens === undefined ? {} : { maxTokens }) };
}

/**
 * Build one native DSH Agent for `session`. The driver owns turn boundaries, claims
 * input from the durable Inbox, and runs Algorithm 1 through `host.llm`.
 */
function buildSessionAgent(host, session, options, settings, runtime = {}) {
  const route = normalizeRoute(options.agentOptions, 'options.agentOptions');
  const inbox = createInbox(session, () => wake());
  const idleWaiters = [];
  const rolePool = settings.rolePool;
  let memoryStore = {};
  let activeTurn = null;
  let maintenance = null;
  let pendingStart = null;
  let turnCounter = 0;
  let disposed = false;
  let selection = null;
  let systemMessageRecorded = false;
  // Native request provenance: this replacement loop owns the turn, so it also logs
  // the same request/header epoch snapshot (and request/context route metadata) the
  // built-in loop records before each model request. Replay then reconstructs the
  // exact header a request was built under, instead of a lifecycle assembled only
  // from surface events.
  let requestHeader = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
  let requestHeaderLogged = false;
  let requestContext = typeof session.requestContext === 'function' ? session.requestContext() : undefined;

  for (const event of session.snapshotEvents()) {
    if (event.type === 'model/selection' && event.data && typeof event.data.provider === 'string') {
      selection = { provider: event.data.provider, model: event.data.model };
    }
    if (event.type === 'system/message') systemMessageRecorded = true;
  }
  if (selection === null && route !== null) selection = { provider: route.provider, model: route.model };

  const idle = () => activeTurn === null && maintenance === null && pendingStart === null;
  const notifyIdle = () => {
    if (!idle()) return;
    while (idleWaiters.length > 0) idleWaiters.shift()();
  };
  const whenIdle = () => (idle() ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve)));

  const model = {
    current() {
      return selection;
    },
    select(next) {
      const normalized = normalizeRoute(next, 'model selection');
      if (normalized === null) throw new TypeError('model selection is required');
      if (
        selection !== null
        && selection.provider === normalized.provider
        && selection.model === normalized.model
      ) {
        return;
      }
      session.append('model/selection', { provider: normalized.provider, model: normalized.model });
      selection = { provider: normalized.provider, model: normalized.model };
    },
  };

  const assembleSystemText = async () => {
    try {
      const assembly = await host.systemPrompt.assemble({});
      const sections = Array.isArray(assembly?.sections) ? assembly.sections : [];
      const text = sections
        .map((section) => (section && typeof section.text === 'string' ? section.text : ''))
        .filter((part) => part.length > 0)
        .join('\n\n');
      if (text.trim() !== '') return text;
    } catch {
      // The fallback keeps the replacement loop usable when no prompt section is
      // registered; the assembled host prompt is still preferred above.
    }
    return [
      `You are an agent of the ${PREFIX} (RareAgents Algorithm 1).`,
      'You convene a multidisciplinary team, collect one opinion per unfinished specialist per round,',
      'merge the round, and answer with the final decision once the team converges or maxRounds is reached.',
    ].join(' ');
  };

  const sameCallConfig = (left, right) => {
    const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]);
    for (const key of keys) {
      if (left?.[key] !== right?.[key]) return false;
    }
    return true;
  };

  /**
   * Log the request envelope this loop is about to use, exactly like the native loop:
   * a `request/header` snapshot when the header epoch starts or changes, and a
   * `request/context` event when the resolved route metadata changes. Unchanged
   * headers are not re-logged, so replay folds the same header the request used.
   */
  const logRequestEpoch = (config) => {
    const header = { config: { ...config } };
    let headerSeq;
    if (!requestHeaderLogged) {
      headerSeq = session.append('request/header', {
        header,
        reason: requestHeader === undefined ? 'initial' : 'resume',
      }).seq;
      requestHeaderLogged = true;
    } else if (requestHeader === undefined || !sameCallConfig(requestHeader.config, header.config)) {
      headerSeq = session.append('request/header', { header, reason: 'change' }).seq;
    }
    requestHeader = header;
    const context = { provider: config.provider, model: config.model };
    if (requestContext?.provider !== context.provider || requestContext?.model !== context.model) {
      session.append('request/context', context);
      requestContext = context;
    }
    return headerSeq;
  };

  /** One model request of this turn. Every request of the turn is issued here. */
  const streamText = async (messages, signal) => {
    const config = {
      provider: selection.provider,
      model: selection.model,
      ...(route?.maxTokens === undefined ? {} : { maxTokens: route.maxTokens }),
    };
    logRequestEpoch(config);
    let request = {
      ...config,
      messages,
      tools: [],
      sessionId: session.id,
      signal,
    };
    if (typeof runtime.markAgentLoopRequest === 'function') {
      // The SDK's process-local marker identifies a loop-assembled request. This
      // module is the loop, so the request it just built is exactly that.
      request = runtime.markAgentLoopRequest(Object.freeze(request));
    }
    let text = '';
    let finish = null;
    for await (const chunk of host.llm.stream(request)) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
      else if (chunk?.type === 'finish') finish = chunk.reason ?? null;
    }
    if (finish?.kind === 'error') {
      const failure = new Error(finish.failure?.message ?? 'the model request failed');
      failure.code = typeof finish.failure?.code === 'string' ? finish.failure.code : 'MODEL_ERROR';
      throw failure;
    }
    if (finish?.kind === 'aborted') {
      const aborted = new Error('the model request was aborted');
      aborted.code = 'TURN_ABORTED';
      throw aborted;
    }
    if (finish?.kind === 'tool-calls') {
      const failure = new Error('the MDT orchestrator does not execute tool calls');
      failure.code = 'TOOL_ACTIVATION_FAILED';
      throw failure;
    }
    return text;
  };

  const memoryText = (roleId) => {
    const entries = Array.isArray(memoryStore[roleId]) ? memoryStore[roleId] : [];
    return entries
      .slice(-MEMORY_RETRIEVAL_LIMIT)
      .map((entry) => `${entry.taskText} => ${typeof entry.decision === 'string' ? entry.decision : ''}`)
      .filter(isNonEmptyString);
  };

  const appendAssistant = (turn, step, text) => {
    session.append(
      'assistant/message',
      { turn, step, message: createAssistantMessage(text, selection), stream: [] },
      { surfaceOp: 'append' },
    );
  };

  /**
   * The orchestrated turn: MDT formation, consensus rounds, report DR, decision A and
   * the (R, A) memory update. Returns the text that becomes the assistant answer.
   */
  const driveOrchestratedTurn = async (taskText, derived, signal) => {
    const team = selectSpecialists(taskText, rolePool, { maxSpecialists: settings.maxSpecialists });
    if (team.length === 0) {
      // No specialist in the predefined pool matches this request: the coordinator
      // answers directly instead of inventing a specialist for an out-of-domain turn.
      return { text: await streamText(derived, signal), team: [], result: null };
    }
    for (const member of team) {
      if (!Array.isArray(memoryStore[member.id])) memoryStore = { ...memoryStore, [member.id]: [] };
    }

    const result = await runOrchestrationAsync({
      taskText,
      rolePool,
      maxRounds: settings.maxRounds,
      maxSpecialists: settings.maxSpecialists,
      generator: async ({ role, round, delta, memory, tools }) => {
        const promptText = specialistPrompt({
          taskText,
          role,
          round,
          delta,
          memory: [...memoryText(role.id), ...memory],
          tools,
        });
        const opinion = await streamText([...derived, createInjectedMessage(promptText)], signal);
        const summary = opinion.trim().replace(/\s+/gu, ' ').slice(0, OPINION_SUMMARY_LIMIT);
        return {
          opinion,
          delta: parseSpecialistDelta(opinion),
          memory: [...memory, summary].filter(isNonEmptyString).slice(-MEMORY_RETRIEVAL_LIMIT),
          tools: [],
        };
      },
    });

    const participants = result.team.map((member) => member.id);
    const retrieved = participants.flatMap((roleId) => memoryText(roleId));
    const dr = await streamText(
      [...derived, createInjectedMessage(reportPrompt({ taskText, result }))],
      signal,
    );
    const decision = await streamText(
      [...derived, createInjectedMessage(decisionPrompt({ taskText, dr, result, memory: retrieved }))],
      signal,
    );
    const answer = decision.trim() !== '' ? decision : dr;
    memoryStore = updateMemories(memoryStore, taskText, answer, settings.maxMemoryEntries);
    return { text: answer, team: participants, result };
  };

  const claimMessages = () => {
    const stepMessages = inbox.nextStep.slice();
    if (stepMessages.length > 0) inbox.splice('next-step', 0, stepMessages.length, []);
    const claimed = [...stepMessages];
    if (inbox.nextTurn.length > 0) {
      const [turnMessage] = inbox.splice('next-turn', 0, 1, []);
      if (turnMessage !== undefined) claimed.push(turnMessage);
    }
    return claimed;
  };

  const waitForInput = (activity) => new Promise((resolve) => {
    if (activity.controller.signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      activity.resolveInput = null;
      resolve();
    };
    activity.controller.signal.addEventListener('abort', onAbort, { once: true });
    activity.resolveInput = () => {
      activity.controller.signal.removeEventListener('abort', onAbort);
      activity.resolveInput = null;
      resolve();
    };
    // A message can arrive between the empty claim and the waiter registration.
    if (inbox.hasPending) activity.resolveInput();
  });

  const endTurn = (turn, reason) => {
    if (disposed) return;
    try {
      session.append('turn/end', { turn, reason });
    } catch {
      // The session may already be detached during disposal; the recorded events
      // remain the durable truth of the turn.
    }
  };

  const runTurn = async (activity, turn) => {
    const { controller } = activity;
    try {
      let claimed = claimMessages();
      if (claimed.length === 0 && activity.eager) {
        await waitForInput(activity);
        if (controller.signal.aborted) {
          endTurn(turn, { kind: 'aborted', reason: activity.cancelCause ?? { kind: 'disposed' } });
          return;
        }
        claimed = claimMessages();
      }
      if (claimed.length === 0) {
        endTurn(turn, { kind: 'completed' });
        return;
      }
      if (selection === null) {
        endTurn(turn, {
          kind: 'error',
          error: {
            code: 'MODEL_ROUTE_MISSING',
            message: 'this agent has no provider/model route; pass agentOptions.provider and agentOptions.model (or config.provider/config.model)',
          },
        });
        return;
      }
      const step = 1;
      session.append('step/start', { turn, step });
      if (!systemMessageRecorded) {
        const promptText = await assembleSystemText();
        if (controller.signal.aborted) {
          endTurn(turn, { kind: 'aborted', reason: activity.cancelCause ?? { kind: 'disposed' } });
          return;
        }
        session.append('system/message', { turn, step, message: createSystemMessage(promptText) }, { surfaceOp: 'append' });
        systemMessageRecorded = true;
      }
      for (const message of claimed) {
        session.append('user/message', message, { surfaceOp: 'append' });
      }
      const taskText = claimed.map(messageText).filter(isNonEmptyString).join('\n\n').trim();
      if (taskText === '') {
        session.append('step/end', { turn, step });
        endTurn(turn, { kind: 'completed' });
        return;
      }
      const derived = session.deriveMessages();
      const outcome = await driveOrchestratedTurn(taskText, derived, controller.signal);
      if (controller.signal.aborted) {
        endTurn(turn, { kind: 'aborted', reason: activity.cancelCause ?? { kind: 'user' } });
        return;
      }
      appendAssistant(turn, step, typeof outcome.text === 'string' ? outcome.text : '');
      session.append('step/end', { turn, step });
      endTurn(turn, { kind: 'completed' });
    } catch (error) {
      if (controller.signal.aborted) {
        endTurn(turn, { kind: 'aborted', reason: activity.cancelCause ?? { kind: 'disposed' } });
        return;
      }
      endTurn(turn, { kind: 'error', error: structuredFailure(error) });
    }
  };

  const startTurn = (eager) => {
    if (disposed || activeTurn !== null || maintenance !== null) return;
    const controller = new AbortController();
    const activity = { controller, eager, cancelCause: null, resolveInput: null };
    activeTurn = activity;
    turnCounter += 1;
    const turn = turnCounter;
    session.append('turn/start', { turn });
    const work = runTurn(activity, turn);
    work.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (activeTurn === activity) activeTurn = null;
      schedule();
      notifyIdle();
    });
  };

  const schedule = () => {
    if (disposed) return;
    if (maintenance !== null) return;
    if (pendingStart !== null) return;
    if (activeTurn !== null) {
      const resolveInput = activeTurn.resolveInput;
      if (resolveInput !== undefined) resolveInput();
      return;
    }
    if (!inbox.hasPending) return;
    startTurn(false);
  };

  function wake() {
    if (disposed) return;
    if (maintenance !== null) return;
    if (pendingStart !== null) return;
    if (activeTurn !== null) {
      const resolveInput = activeTurn.resolveInput;
      if (resolveInput !== undefined) resolveInput();
      return;
    }
    startTurn(false);
  }

  const agent = {
    id: session.id,
    session,
    ctx: host,
    options,
    model,
    inbox,
    get status() {
      return idle() ? 'idle' : 'running';
    },
    cancel(cause, cancelOptions = {}) {
      const resolved = cancelCauseOf(cause, 'cancel cause');
      if (cancelOptions === null || typeof cancelOptions !== 'object' || Array.isArray(cancelOptions)) {
        throw new TypeError('cancel options must be an object');
      }
      if (cancelOptions.keepInbox !== true) inbox.clear();
      if (pendingStart !== null) {
        clearTimeout(pendingStart);
        pendingStart = null;
        notifyIdle();
      }
      if (activeTurn !== null) {
        activeTurn.cancelCause = resolved;
        activeTurn.controller.abort(resolved);
      }
      if (maintenance !== null) maintenance.controller.abort(resolved);
    },
    whenIdle,
    runMaintenance(task) {
      if (typeof task !== 'function') throw new TypeError('maintenance task must be a function');
      if (disposed) throw new Error('this agent has been disposed');
      if (!idle()) throw new Error('agent already has active work');
      const controller = new AbortController();
      const entry = { controller };
      maintenance = entry;
      return (async () => {
        try {
          return await task(controller.signal);
        } finally {
          if (maintenance === entry) maintenance = null;
          if (!disposed && inbox.hasPending) schedule();
          notifyIdle();
        }
      })();
    },
    send(message, target = 'next-turn', wakeup = true) {
      assertUserMessage(message, 'agent.send message');
      if (!INBOX_TARGETS.includes(target)) throw new TypeError('send target must be "next-turn" or "next-step"');
      if (wakeup) inbox.append(target, message);
      else inbox.splice(target, Infinity, 0, [message]);
    },
    followup(message) {
      assertUserMessage(message, 'agent.followup message');
      inbox.append('next-turn', message);
    },
    steer(message) {
      assertUserMessage(message, 'agent.steer message');
      inbox.append('next-step', message);
    },
    inject(message) {
      assertUserMessage(message, 'agent.inject message');
      inbox.splice('next-step', Infinity, 0, [message]);
    },
  };

  const close = async () => {
    if (disposed) {
      await whenIdle();
      return;
    }
    disposed = true;
    if (pendingStart !== null) {
      clearTimeout(pendingStart);
      pendingStart = null;
    }
    if (activeTurn !== null) {
      activeTurn.cancelCause = { kind: 'disposed' };
      activeTurn.controller.abort({ kind: 'disposed' });
    }
    if (maintenance !== null) maintenance.controller.abort({ kind: 'disposed' });
    await whenIdle();
  };

  if (route !== null) {
    // The loop owns orchestration turn boundaries. When a route is configured the
    // first turn opens right after creation, so host input attached to the new agent
    // is consumed by a real running turn. The append is deferred to the next macrotask
    // so lifecycle observers registered after `agents.create` resolves still see it.
    pendingStart = setTimeout(() => {
      pendingStart = null;
      if (disposed) {
        notifyIdle();
        return;
      }
      startTurn(true);
    }, 0);
  }

  return { agent, close };
}

// ---------------------------------------------------------------------------
// AgentFactory (replaces @deepseek-ai/dsh-agent-loop at the orchestration role)
// ---------------------------------------------------------------------------

function createAgentFactory(host, settings) {
  const defaultRoute = settings.provider === undefined
    ? null
    : {
        provider: settings.provider,
        model: settings.model,
        ...(settings.maxTokens === undefined ? {} : { maxTokens: settings.maxTokens }),
      };

  return {
    async createAgent(ownerCtx, options = {}) {
      if (ownerCtx === null || typeof ownerCtx !== 'object') throw new TypeError('owner context is required');
      if (options === null || typeof options !== 'object') throw new TypeError('agent options must be an object');
      const sessions = host.sessions;
      const agents = host.agents;
      if (!sessions || typeof sessions.prepare !== 'function' || typeof sessions.enter !== 'function' || typeof sessions.announce !== 'function') {
        throw new Error(`${PREFIX} requires the DSH sessions service (prepare/enter/announce)`);
      }
      if (!agents || typeof agents.enter !== 'function' || typeof agents.announce !== 'function') {
        throw new Error(`${PREFIX} requires the DSH agent registry (enter/announce)`);
      }
      const sessionId = options.sessionId ?? `${PREFIX}-${randomUUID()}`;
      const meta = options.meta === undefined ? { cwd: process.cwd() } : options.meta;
      const session = sessions.prepare(sessionId, { meta });
      // Take durable write ownership before publication, exactly like the replaced
      // loop: the stored session log is what makes a completed turn replayable, and
      // the live event feed routes every later append to this handle.
      const persistence = typeof host.get === 'function' ? host.get('sessionPersistence') : undefined;
      let stored;
      if (persistence !== undefined) {
        if (typeof persistence.create !== 'function') {
          throw new Error(`${PREFIX} requires a session persistence backend exposing create()`);
        }
        stored = await persistence.create(session.header, { inheritedEventCount: session.inheritedEventCount });
      }
      let detachSession;
      try {
        detachSession = sessions.enter(session);
        sessions.announce(session);
      } catch (error) {
        if (typeof detachSession === 'function') detachSession();
        await stored?.close().catch(() => {});
        throw error;
      }
      const effectiveOptions = {
        ...options,
        agentOptions: options.agentOptions ?? defaultRoute ?? undefined,
      };
      let built;
      try {
        let markAgentLoopRequest;
        try {
          const llmModule = await host.loader.import('@deepseek-ai/dsh-llm');
          if (typeof llmModule?.markAgentLoopRequest === 'function') {
            markAgentLoopRequest = llmModule.markAgentLoopRequest;
          }
        } catch {
          // The durable request/header log is the host-visible provenance; the
          // process-local marker is best-effort when the SDK does not expose it here.
        }
        built = buildSessionAgent(host, session, effectiveOptions, settings, { markAgentLoopRequest });
      } catch (error) {
        detachSession();
        await stored?.close().catch(() => {});
        throw error;
      }
      let detachAgent;
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        const failures = [];
        try {
          await built.close();
        } catch (error) {
          failures.push(error);
        }
        if (typeof detachAgent === 'function') detachAgent();
        if (stored !== undefined) {
          try {
            await stored.close();
          } catch (error) {
            failures.push(error);
          }
        }
        detachSession();
        if (failures.length > 0) {
          throw new AggregateError(failures, `${PREFIX} agent disposal failed`);
        }
      };
      try {
        detachAgent = agents.enter(built.agent);
        await agents.announce(built.agent, 'startup', options.signal);
      } catch (error) {
        await close();
        throw error;
      }
      return {
        agent: built.agent,
        async dispose() {
          await close();
        },
      };
    },
    async resume() {
      throw new Error(
        `${PREFIX} cannot resume: the MDT orchestrator persists no agent driver state; create a fresh agent with ctx.agents.create`,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Configuration and service
// ---------------------------------------------------------------------------

export function normalizeConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('plugin config must be an object');
  }
  const settings = {
    provider: config.provider,
    model: config.model,
    maxTokens: config.maxTokens,
    maxRounds: normalizePositiveInt(config.maxRounds, DEFAULT_MAX_ROUNDS, 'config.maxRounds'),
    maxSpecialists: normalizePositiveInt(config.maxSpecialists, DEFAULT_MAX_SPECIALISTS, 'config.maxSpecialists'),
    maxMemoryEntries: normalizePositiveInt(config.maxMemoryEntries, DEFAULT_MAX_MEMORY_ENTRIES, 'config.maxMemoryEntries'),
    rolePool: config.rolePool === undefined ? DEFAULT_ROLE_POOL : normalizeRolePool(config.rolePool),
  };
  const hasProvider = settings.provider !== undefined;
  const hasModel = settings.model !== undefined;
  if (hasProvider !== hasModel) {
    throw new TypeError('config.provider and config.model must be provided together');
  }
  if (hasProvider) {
    if (typeof settings.provider !== 'string' || settings.provider.trim() === '') {
      throw new TypeError('config.provider must be a non-empty string');
    }
    if (typeof settings.model !== 'string' || settings.model.trim() === '') {
      throw new TypeError('config.model must be a non-empty string');
    }
  }
  if (settings.maxTokens !== undefined && (!Number.isInteger(settings.maxTokens) || settings.maxTokens <= 0)) {
    throw new TypeError('config.maxTokens must be a positive integer');
  }
  return settings;
}

/** Build the deterministic service exposed as `rareagentsMdtOrchestrator`. */
export function createService(settings) {
  return {
    name: PREFIX,
    scoreRoleRelevance,
    selectSpecialists: (taskText, rolePool, opts = {}) =>
      selectSpecialists(taskText, rolePool, { maxSpecialists: settings.maxSpecialists, ...opts }),
    mergeMeetingRound,
    parseSpecialistDelta,
    runOrchestration: (input) =>
      runOrchestration({ maxRounds: settings.maxRounds, maxSpecialists: settings.maxSpecialists, rolePool: settings.rolePool, ...input }),
    runOrchestrationAsync: (input) =>
      runOrchestrationAsync({ maxRounds: settings.maxRounds, maxSpecialists: settings.maxSpecialists, rolePool: settings.rolePool, ...input }),
    updateMemories: (memories, taskText, decision) =>
      updateMemories(memories, taskText, decision, settings.maxMemoryEntries),
    rolePool: settings.rolePool,
    defaults: {
      maxRounds: settings.maxRounds,
      maxSpecialists: settings.maxSpecialists,
      maxMemoryEntries: settings.maxMemoryEntries,
    },
  };
}

function readInstalledService(ctx) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const service = ctx.reflect.get(SERVICE_KEY);
      if (service !== undefined && service !== null) return service;
    }
  } catch {
    // Not registered on this context.
  }
  try {
    if (ctx && typeof ctx.get === 'function') {
      const service = ctx.get(SERVICE_KEY);
      if (service !== undefined && service !== null) return service;
    }
  } catch {
    // Not registered on this context.
  }
  return undefined;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  // Re-application (e.g. a second load of the same plugin or a checker calling apply
  // on a live profile) reuses the installed instance instead of registering a second
  // service or a second AgentFactory.
  const installed = readInstalledService(ctx);
  if (installed !== undefined) return installed;
  if (!ctx.agents || typeof ctx.agents.setFactory !== 'function') {
    throw new Error(`${PREFIX} requires ctx.agents (AgentRegistry.setFactory)`);
  }
  if (!ctx.sessions || typeof ctx.sessions.prepare !== 'function') {
    throw new Error(`${PREFIX} requires ctx.sessions (SessionStore.prepare)`);
  }
  if (!ctx.llm || typeof ctx.llm.stream !== 'function') {
    throw new Error(`${PREFIX} requires ctx.llm (LlmRuntime.stream)`);
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.assemble !== 'function') {
    throw new Error(`${PREFIX} requires ctx.systemPrompt (SystemPrompt.assemble)`);
  }

  const settings = normalizeConfig(config);
  const service = createService(settings);
  ctx.provide(SERVICE_KEY, service);

  if (typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 60,
      text: () => sectionText(settings),
    });
  }

  const factory = createAgentFactory(ctx, settings);
  const register = () => ctx.agents.setFactory(factory);
  if (typeof ctx.effect === 'function') {
    ctx.effect(register, `${PREFIX}.setFactory()`);
  } else {
    register();
  }
  return service;
}