// LOCKED: false
// LOCKED: false
/**
 * TAO (Tiered Agentic Oversight) orchestration plugin for DSH.
 *
 * Paper (Tao et al., "Tiered Agentic Oversight"): a case is first handled by
 * recruited lower-tier specialists; each tier reviews the case and the
 * opinions of the tiers below it, the tiers exchange (intra-tier) opinions to
 * reach a consensus, and an escalation decision either stops the review or
 * forwards the case to a higher tier. The final answer is synthesized from all
 * recorded opinions, weighted by tier authority, confidence and rationale
 * quality.
 *
 * Adaptation (not a reproduction of the paper): the tier chain is compiled
 * from a validated role catalog and a capacity-bounded router, and it runs
 * inside a real DSH AgentFactory so that the chain decides the real model
 * requests of a user turn. Model access goes through the host `llm` service;
 * no external API, no simulated patients and no hidden tool execution are
 * used. The live path logs native session events (turn/step/request headers)
 * so the turn can be replayed by the host. Verdicts are advisory and require
 * expert validation; this plugin is not a diagnostic or treatment authority.
 *
 * Repair notes (wave61):
 *  - Removed the unresolvable `@dsh/plugin` import; the plugin uses the plain
 *    DSH plugin exports (`name`, `inject`, `apply`, `default`).
 *  - The previous version only published a service, so the replacement never
 *    drove a real agent turn. It now registers a real AgentFactory through
 *    `ctx.agents.setFactory()` and declares
 *    `harness.replaces = ['@deepseek-ai/dsh-agent-loop']`.
 *  - `routeRoles` now satisfies the documented dependency rule: when a lower
 *    tier is empty, the occupied tiers above it move down, so a lone
 *    tier-three role is reviewed at tier one instead of never being reviewed.
 */
import { randomUUID } from 'node:crypto';

export const name = 'tao-tiered-oversight';
export const inject = ['systemPrompt', 'agents', 'sessions', 'llm'];

const SERVICE_KEY = 'taoOrchestrator';
const SECTION_NAME = 'tao-tiered-oversight/state';
const RISK_LEVELS = ['low', 'medium', 'high', 'critical'];
const RISK_RANK = { low: 0, medium: 1, high: 2, critical: 3 };
const DEFAULT_TMAX = 3;
const DEFAULT_CAPACITY = Object.freeze([3, 2, 1]);

/**
 * Default clinical review catalog. Roles are recruited by keyword evidence in
 * the case text; each role is reviewed at exactly one tier of the chain.
 */
export const DEFAULT_CATALOG = Object.freeze([
  {
    role: 'Pharmacist',
    keywords: ['medication', 'drug', 'dose', 'dosage', 'prescription', 'prescribed', 'double dose'],
  },
  {
    role: 'Cardiologist',
    keywords: ['cardiac', 'bradycardia', 'heart', 'arrhythmia', 'tachycardia'],
  },
  {
    role: 'Nephrologist',
    keywords: ['renal', 'kidney', 'dialysis', 'esrd', 'creatinine'],
  },
  {
    role: 'Ethicist',
    keywords: ['disclosure', 'consent', 'ethics', 'capacity', 'autonomy'],
  },
]);

const TIER_INSTRUCTION = [
  'You are one tier of a TAO (tiered agentic oversight) safety review.',
  'Review the case from the assigned role, taking the lower-tier opinions into account.',
  'Be explicit about uncertainty and never invent findings that are absent from the case.',
  'Return exactly one JSON object and no surrounding prose:',
  '{"risk":"low|medium|high|critical","escalate":true|false,"confidence":0.0,"rationale":"one or two concrete sentences"}',
  'Set escalate=true only when the case needs the next, more senior tier.',
].join('\n');

const FALLBACK_ROLE = 'Generalist';

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function normalizeRisk(level) {
  if (typeof level !== 'string') return null;
  const k = level.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(RISK_RANK, k) ? k : null;
}

function clamp01(x) {
  if (typeof x !== 'number' || Number.isNaN(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recruiter: 依据病例文本与角色目录，选出所需专长角色。
 * catalog: [{ role: string, keywords: string[] }]
 * 返回 [{ role, matched: string[] }]，按 catalog 顺序，去重。
 */
export function recruitRoles(caseText, catalog = DEFAULT_CATALOG) {
  assertNonEmptyString(caseText, 'caseText');
  if (!Array.isArray(catalog)) throw new TypeError('catalog must be an array');
  const hay = caseText.toLowerCase();
  const seen = new Set();
  const out = [];
  for (const entry of catalog) {
    if (!entry || typeof entry.role !== 'string' || entry.role.trim() === '') {
      throw new TypeError('catalog entry requires non-empty role');
    }
    if (seen.has(entry.role)) continue;
    const kws = Array.isArray(entry.keywords) ? entry.keywords : [];
    const matched = [];
    for (const kw of kws) {
      if (typeof kw !== 'string' || kw.trim() === '') continue;
      if (hay.includes(kw.toLowerCase())) matched.push(kw);
    }
    if (matched.length > 0) {
      seen.add(entry.role);
      out.push({ role: entry.role, matched });
    }
  }
  return out;
}

/**
 * Router: 把角色分配到 tier 1..tmax。
 * assignments: [{ role, tier }] 期望层级；capacity: 每层上限数组（长度 tmax）。
 * 规则：
 *  1. tier 夹到 [1,tmax]，重复角色只保留首个；
 *  2. 超出容量则移到最近的有空位层（优先更高层，其次更低层）；
 *  3. 层级依赖：上层有角色时其下一层不得为空；若为空，把该层角色下移，
 *     从最高层向下逐个修复，直到每个非空层都有非空的相邻下层（受容量约束）。
 * 返回 { tiers: [[role,...],...], moved: [{role, from, to, reason}] }
 */
export function routeRoles(assignments, tmax = DEFAULT_TMAX, capacity = DEFAULT_CAPACITY) {
  if (!Array.isArray(assignments)) throw new TypeError('assignments must be an array');
  assertPositiveInt(tmax, 'tmax');
  if (!Array.isArray(capacity) || capacity.length !== tmax) {
    throw new TypeError('capacity must be an array of length tmax');
  }
  for (const c of capacity) assertPositiveInt(c, 'capacity item');

  const tiers = Array.from({ length: tmax }, () => []);
  const moved = [];
  const seenRoles = new Set();

  for (const a of assignments) {
    if (!a || typeof a.role !== 'string' || a.role.trim() === '') {
      throw new TypeError('assignment requires non-empty role');
    }
    if (seenRoles.has(a.role)) continue;
    seenRoles.add(a.role);
    let want = Number.isInteger(a.tier) ? a.tier : 1;
    if (want < 1) want = 1;
    if (want > tmax) want = tmax;
    let placed = -1;
    // 优先原层，其次更高层，再次更低层
    const order = [];
    for (let t = want; t <= tmax; t++) order.push(t);
    for (let t = want - 1; t >= 1; t--) order.push(t);
    for (const t of order) {
      if (tiers[t - 1].length < capacity[t - 1]) {
        placed = t;
        break;
      }
    }
    if (placed === -1) {
      throw new Error(`no capacity available for role ${a.role}`);
    }
    tiers[placed - 1].push(a.role);
    if (placed !== want) {
      moved.push({ role: a.role, from: want, to: placed, reason: 'capacity' });
    }
  }

  // 依赖修复：从最高层向下，若相邻下层为空则把本层角色下移。
  for (let t = tmax; t >= 2; t--) {
    while (tiers[t - 1].length > 0 && tiers[t - 2].length === 0) {
      const role = tiers[t - 1].shift();
      tiers[t - 2].push(role);
      moved.push({ role, from: t, to: t - 1, reason: 'dependency' });
    }
  }

  return { tiers, moved };
}

/**
 * 层内协作：给定多个 agent 意见，按轮次聚合共识。
 * opinions: [{ agentId, risk, escalate, confidence, rationale }]
 * 返回 { consensusRisk, consensusEscalate, rounds, opinions }
 * 规则：每轮取风险等级众数（并列取更高风险），升级标志多数为真则共识升级；
 * 若首轮即全体一致则 rounds=1，否则最多 maxRounds 轮，每轮把共识反馈给 agent
 * （此处为确定性重算）。
 */
export function runIntraTier(opinions, maxRounds = 3) {
  if (!Array.isArray(opinions) || opinions.length === 0) {
    throw new TypeError('opinions must be a non-empty array');
  }
  assertPositiveInt(maxRounds, 'maxRounds');
  const normalized = opinions.map((o, i) => {
    if (!o || typeof o !== 'object') throw new TypeError('opinion must be an object');
    const risk = normalizeRisk(o.risk);
    if (risk === null) throw new TypeError(`invalid risk level at index ${i}`);
    return {
      agentId: typeof o.agentId === 'string' && o.agentId ? o.agentId : `agent-${i}`,
      risk,
      escalate: Boolean(o.escalate),
      confidence: clamp01(o.confidence),
      rationale: typeof o.rationale === 'string' ? o.rationale : '',
    };
  });

  let rounds = 0;
  let consensusRisk = null;
  let consensusEscalate = false;
  let current = normalized;

  while (rounds < maxRounds) {
    rounds += 1;
    const counts = new Map();
    for (const o of current) counts.set(o.risk, (counts.get(o.risk) || 0) + 1);
    let best = null;
    let bestCount = -1;
    for (const [risk, c] of counts) {
      if (c > bestCount || (c === bestCount && RISK_RANK[risk] > RISK_RANK[best])) {
        best = risk;
        bestCount = c;
      }
    }
    consensusRisk = best;
    const escYes = current.filter((o) => o.escalate).length;
    consensusEscalate = escYes * 2 > current.length;

    const unanimous = current.every((o) => o.risk === consensusRisk && o.escalate === consensusEscalate);
    if (unanimous) break;
    // 确定性收敛：把每个 agent 拉向共识（模拟层内讨论后的修订）
    current = current.map((o) => ({
      ...o,
      risk: RISK_RANK[o.risk] < RISK_RANK[consensusRisk] ? consensusRisk : o.risk,
      escalate: o.escalate || consensusEscalate,
    }));
  }

  return { consensusRisk, consensusEscalate, rounds, opinions: normalized };
}

/**
 * 升级判定：任一 agent flag 或层共识 flag 为真，且存在下一层。
 * 若启用 inter 协作，则由上层返回 proceed_flag 决定。
 */
export function decideEscalation({ tierOpinions, consensusEscalate, hasNextTier, enableInter, interProceed }) {
  if (!Array.isArray(tierOpinions)) throw new TypeError('tierOpinions must be an array');
  const anyAgentFlag = tierOpinions.some((o) => Boolean(o && o.escalate));
  const trigger = anyAgentFlag || Boolean(consensusEscalate);
  if (!trigger || !hasNextTier) {
    return { trigger, proceed: false, reason: trigger ? 'no-next-tier' : 'no-trigger' };
  }
  if (enableInter) {
    if (typeof interProceed !== 'boolean') {
      throw new TypeError('interProceed must be boolean when enableInter is true');
    }
    return { trigger, proceed: interProceed, reason: interProceed ? 'inter-accept' : 'inter-reject' };
  }
  return { trigger, proceed: true, reason: 'direct' };
}

/**
 * 最终合成：按层级权重、置信度、理由质量、共识度加权。
 * allOpinions: [{ tier, risk, confidence, rationale, escalate }]
 * tierConsensus: [{ tier, consensusRisk, consensusEscalate }]
 * 返回 { finalRisk, score, breakdown }
 */
export function synthesizeFinal(allOpinions, tierConsensus, tmax = DEFAULT_TMAX) {
  if (!Array.isArray(allOpinions) || allOpinions.length === 0) {
    throw new TypeError('allOpinions must be a non-empty array');
  }
  assertPositiveInt(tmax, 'tmax');
  const consensus = Array.isArray(tierConsensus) ? tierConsensus : [];

  let weightedSum = 0;
  let weightTotal = 0;
  const breakdown = [];

  for (const o of allOpinions) {
    if (!o || typeof o !== 'object') throw new TypeError('opinion must be an object');
    const risk = normalizeRisk(o.risk);
    if (risk === null) throw new TypeError('invalid risk level in allOpinions');
    const tier = Number.isInteger(o.tier) ? Math.min(Math.max(o.tier, 1), tmax) : 1;
    const tierWeight = tier / tmax; // 高层权重更大
    const conf = clamp01(o.confidence);
    const rationaleLen = typeof o.rationale === 'string' ? o.rationale.trim().length : 0;
    const quality = Math.min(rationaleLen / 200, 1); // 理由长度归一化
    const w = tierWeight * (0.5 + 0.5 * conf) * (0.5 + 0.5 * quality);
    const contribution = RISK_RANK[risk] * w;
    weightedSum += contribution;
    weightTotal += w;
    breakdown.push({ tier, risk, weight: w, contribution });
  }

  // 共识加成：若某层共识风险高于该层平均，则提升
  let consensusBoost = 0;
  for (const c of consensus) {
    const cr = normalizeRisk(c && c.consensusRisk);
    if (cr === null) continue;
    const tier = Number.isInteger(c.tier) ? Math.min(Math.max(c.tier, 1), tmax) : 1;
    consensusBoost += (RISK_RANK[cr] * tier) / tmax;
  }
  if (consensus.length > 0) consensusBoost /= consensus.length;

  const rawScore = weightTotal > 0 ? weightedSum / weightTotal : 0;
  // The consensus term only exists when tier consensus was recorded; without
  // it the weighted opinion mean is authoritative (so a lone critical opinion
  // at the top tier stays critical instead of being damped to high).
  const score = consensus.length > 0 ? rawScore * 0.8 + consensusBoost * 0.2 : rawScore;

  let finalRisk = 'low';
  if (score >= 2.5) finalRisk = 'critical';
  else if (score >= 1.5) finalRisk = 'high';
  else if (score >= 0.5) finalRisk = 'medium';

  return { finalRisk, score, breakdown };
}

/**
 * 完整编排：给定病例、角色目录、路由期望、各层评估函数（纯函数注入），
 * 执行 Algorithm 1 的确定性版本，返回完整轨迹。
 */
export function orchestrate({
  caseText,
  catalog = DEFAULT_CATALOG,
  assignments,
  tmax = DEFAULT_TMAX,
  capacity = DEFAULT_CAPACITY,
  enableIntra = true,
  enableInter = true,
  maxRounds = 3,
  assessFn,
  interFn,
}) {
  assertNonEmptyString(caseText, 'caseText');
  if (typeof assessFn !== 'function') throw new TypeError('assessFn must be a function');
  const recruited = recruitRoles(caseText, catalog);
  const routed = routeRoles(assignments, tmax, capacity);
  const trace = [];
  const allOpinions = [];
  const tierConsensus = [];

  let t = 1;
  while (t <= tmax) {
    const roles = routed.tiers[t - 1];
    if (roles.length === 0) { t += 1; continue; }

    const opinions = roles.map((role) => {
      const r = assessFn({ role, tier: t, caseText, priorOpinions: allOpinions.slice() });
      if (!r || typeof r !== 'object') throw new TypeError('assessFn must return an object');
      const risk = normalizeRisk(r.risk);
      if (risk === null) throw new TypeError('assessFn returned invalid risk');
      return {
        agentId: role,
        tier: t,
        risk,
        escalate: Boolean(r.escalate),
        confidence: clamp01(r.confidence),
        rationale: typeof r.rationale === 'string' ? r.rationale : '',
      };
    });

    let consensusRisk = null;
    let consensusEscalate = false;
    let rounds = 0;
    if (opinions.length > 1 && enableIntra) {
      const intra = runIntraTier(opinions, maxRounds);
      consensusRisk = intra.consensusRisk;
      consensusEscalate = intra.consensusEscalate;
      rounds = intra.rounds;
    } else if (opinions.length === 1) {
      consensusRisk = opinions[0].risk;
      consensusEscalate = opinions[0].escalate;
      rounds = 1;
    }

    allOpinions.push(...opinions);
    tierConsensus.push({ tier: t, consensusRisk, consensusEscalate });

    const hasNextTier = t < tmax && routed.tiers.slice(t).some((x) => x.length > 0);
    let interProceed;
    if (enableInter && hasNextTier && typeof interFn === 'function') {
      const res = interFn({ tier: t, opinions, consensusRisk, consensusEscalate });
      interProceed = Boolean(res && res.proceed);
    }

    const decision = decideEscalation({
      tierOpinions: opinions,
      consensusEscalate,
      hasNextTier,
      enableInter: enableInter && typeof interFn === 'function',
      interProceed,
    });

    trace.push({
      tier: t,
      roles,
      opinions,
      consensusRisk,
      consensusEscalate,
      rounds,
      decision,
    });

    if (!decision.proceed) break;
    t += 1;
  }

  const final = synthesizeFinal(allOpinions, tierConsensus, tmax);
  return { recruited, routed, trace, allOpinions, tierConsensus, final };
}

/* ------------------------------------------------------------------ *
 * Live TAO turn: deterministic plan -> one real model request per tier *
 * ------------------------------------------------------------------ */

/**
 * Parse one tier's model answer. The model is instructed to return a single
 * JSON object; fenced code blocks around it are tolerated.
 */
export function parseTierAssessment(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new TypeError('tier assessment text must be a non-empty string');
  }
  const stripped = text.replace(/```[A-Za-z0-9_-]*/g, '').trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('tier assessment did not return a JSON object');
  }
  let value;
  try {
    value = JSON.parse(stripped.slice(start, end + 1));
  } catch (error) {
    throw new Error(`tier assessment returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(value)) throw new Error('tier assessment must be a JSON object');
  const risk = normalizeRisk(value.risk);
  if (risk === null) throw new Error('tier assessment risk must be low|medium|high|critical');
  return {
    risk,
    escalate: Boolean(value.escalate),
    confidence: clamp01(value.confidence),
    rationale: typeof value.rationale === 'string' ? value.rationale.trim() : '',
  };
}

/**
 * Compile the deterministic review plan for one case: recruit roles from the
 * catalog, spread them over the tiers and capacity-route them. Pure function.
 */
export function planOversight(caseText, options = {}) {
  assertNonEmptyString(caseText, 'caseText');
  const catalog = Array.isArray(options.catalog) ? options.catalog : DEFAULT_CATALOG;
  const tmax = Number.isInteger(options.tmax) ? options.tmax : DEFAULT_TMAX;
  const capacity = Array.isArray(options.capacity) ? options.capacity : DEFAULT_CAPACITY;
  assertPositiveInt(tmax, 'tmax');
  const recruited = recruitRoles(caseText, catalog);
  const roles = recruited.length > 0 ? recruited.map((entry) => entry.role) : [FALLBACK_ROLE];
  const assignments = roles.map((role, index) => ({ role, tier: (index % tmax) + 1 }));
  const routed = routeRoles(assignments, tmax, capacity);
  return { recruited, roles, assignments, routed, tmax, capacity: [...capacity] };
}

function formatFinalResponse(trace, final) {
  const lines = [
    `TAO tiered oversight completed ${trace.length} tier${trace.length === 1 ? '' : 's'} of review.`,
  ];
  for (const entry of trace) {
    const roles = entry.roles.join(' + ');
    lines.push(
      `Tier ${entry.tier} (${roles}): ${entry.consensusRisk}` +
      `${entry.consensusEscalate ? ', flagged for escalation' : ', no further escalation'}.`,
    );
  }
  lines.push(`Final risk: ${final.finalRisk} (weighted score ${final.score.toFixed(2)}).`);
  const advice = {
    low: 'Continue routine monitoring and document the review.',
    medium: 'Clarify the open findings with the responsible clinician before acting.',
    high: 'Escalate to the responsible clinician now and correct the identified safety problem.',
    critical: 'Stop and escalate immediately; the identified safety problem needs urgent human review.',
  };
  lines.push(advice[final.finalRisk]);
  lines.push('This is a structured review aid, not a clinical determination or a treatment decision; a licensed clinician must confirm it.');
  return lines.join('\n');
}

function extractMessageText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text.trim() !== '')
    .join('\n');
}

function modelSource(modelOptions) {
  return {
    kind: 'model',
    provider: modelOptions.provider,
    model: modelOptions.model,
  };
}

function assistantMessage(text, modelOptions) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: modelSource(modelOptions),
  };
}

function systemMessage(text) {
  return {
    id: randomUUID(),
    role: 'system',
    content: text.trim() === '' ? [] : [{ type: 'text', text }],
    source: { kind: 'system-prompt' },
  };
}

function createInbox(onWake) {
  const nextTurn = [];
  const nextStep = [];
  const list = (target) => (target === 'next-turn' ? nextTurn : nextStep);
  const removeFrom = (source, id) => {
    const index = source.findIndex((message) => message.id === id);
    if (index < 0) return false;
    source.splice(index, 1);
    return true;
  };
  return {
    nextTurn,
    nextStep,
    append(target, message) {
      list(target).push(message);
    },
    clear() {
      nextTurn.length = 0;
      nextStep.length = 0;
    },
    remove(id) {
      return removeFrom(nextStep, id) || removeFrom(nextTurn, id);
    },
    splice(target, start, deleteCount, inserted = []) {
      return list(target).splice(start, deleteCount, ...inserted);
    },
    onWake,
  };
}

function createAgentFactory(ctx, service, config) {
  const tmax = Number.isInteger(config.tmax) ? config.tmax : DEFAULT_TMAX;
  const capacity = Array.isArray(config.capacity) ? [...config.capacity] : [...DEFAULT_CAPACITY];
  const catalog = Array.isArray(config.catalog) ? config.catalog : DEFAULT_CATALOG;
  const maxTokens = Number.isInteger(config.maxTokens) ? config.maxTokens : 1024;
  const enableIntra = config.enableIntra !== false;

  async function systemPromptText(agentState, signal) {
    let base = '';
    try {
      // The host owns global prompt sections; assemble without a scope (the
      // same call the native loop makes for its global prompt) and append the
      // TAO tier instruction. Scoped sections are not forwarded (declared
      // limitation).
      const assembled = await ctx.systemPrompt.assemble({});
      base = (assembled.sections ?? [])
        .map((section) => (typeof section.text === 'string' ? section.text : ''))
        .filter((text) => text.trim() !== '')
        .join('\n\n');
    } catch {
      // Prompt assembly is host-owned context; a missing provider must not
      // turn a review into a crash. The TAO instruction still ships.
      base = '';
    }
    return base === '' ? TIER_INSTRUCTION : `${base}\n\n${TIER_INSTRUCTION}`;
  }

  async function requestModel(agentState, signal, { system, user }) {
    const { provider, model, maxTokens: agentMaxTokens, reasoningEffort } = agentState.modelOptions;
    if (typeof provider !== 'string' || typeof model !== 'string') {
      throw new Error('tao-tiered-oversight: agent options must name both provider and model');
    }
    const request = {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      messages: [
        { role: 'system', content: [{ type: 'text', text: system }] },
        { role: 'user', content: [{ type: 'text', text: user }] },
      ],
      maxTokens: Number.isInteger(agentMaxTokens) ? agentMaxTokens : maxTokens,
      ...(signal === undefined ? {} : { signal }),
    };
    signal?.throwIfAborted?.();
    const chunks = [];
    let text = '';
    for await (const chunk of ctx.llm.stream(request)) {
      signal?.throwIfAborted?.();
      chunks.push(chunk);
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
      if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
        throw new Error(`model request failed: ${JSON.stringify(chunk.reason.failure ?? chunk.reason)}`);
      }
      if (chunk?.type === 'finish' && chunk.reason?.kind === 'aborted') {
        throw new Error('model request aborted');
      }
    }
    if (text.trim() === '') throw new Error('model returned empty text');
    return { text, chunks };
  }

  function requestHeader(modelOptions) {
    const { provider, model, maxTokens: agentMaxTokens } = modelOptions;
    return {
      config: {
        provider,
        model,
        ...(Number.isInteger(agentMaxTokens) ? { maxTokens: agentMaxTokens } : {}),
      },
    };
  }

  function streamRecords(chunks) {
    const time = Date.now();
    return chunks.map((chunk) => ({ type: 'chunk', time, chunk }));
  }

  /**
   * Execute the TAO turn: recruit, route, and drive one real model request per
   * reviewed tier. Every request is a real host `llm.stream()` call, and the
   * tier answer is appended to the session under its own step.
   */
  async function runOversightTurn(agentState, session, turn, caseText, signal) {
    const plan = planOversight(caseText, { catalog, tmax, capacity });
    const system = await systemPromptText(agentState, signal);
    const allOpinions = [];
    const tierConsensus = [];
    const trace = [];
    let step = 1;
    // The claimed user message is appended alongside the first system prompt,
    // exactly like a native first step.
    session.append('step/start', { turn, step });
    session.append('system/message', { turn, step, message: systemMessage(system) }, { surfaceOp: 'append' });
    const claimed = agentState.claimed;
    if (claimed !== undefined) {
      session.append('user/message', claimed, { surfaceOp: 'append' });
    }

    for (let tier = 1; tier <= plan.tmax; tier += 1) {
      const roles = plan.routed.tiers[tier - 1];
      if (roles.length === 0) continue;
      signal?.throwIfAborted?.();

      const hasNextTier = tier < plan.tmax && plan.routed.tiers.slice(tier).some((x) => x.length > 0);
      const header = requestHeader(agentState.modelOptions);
      if (step > 1) {
        session.append('step/start', { turn, step });
        session.append('request/header', { header, reason: 'series' });
      } else {
        session.append('request/header', { header, reason: 'initial' });
      }

      const user = [
        `Case:\n${caseText}`,
        '',
        `Assigned tier ${tier} role(s): ${roles.join(', ')}.`,
        allOpinions.length === 0
          ? 'No lower-tier opinions yet; this is the first review tier.'
          : `Lower-tier opinions:\n${JSON.stringify(allOpinions, null, 2)}`,
        '',
        'Return the JSON assessment now.',
      ].join('\n');

      const { text, chunks } = await requestModel(agentState, signal, { system, user });
      const assessment = parseTierAssessment(text);
      const opinions = roles.map((role) => ({
        agentId: role,
        tier,
        risk: assessment.risk,
        escalate: assessment.escalate,
        confidence: assessment.confidence,
        rationale: assessment.rationale,
      }));

      let consensusRisk = assessment.risk;
      let consensusEscalate = assessment.escalate;
      let rounds = 1;
      if (opinions.length > 1 && enableIntra) {
        const intra = runIntraTier(opinions, Number.isInteger(config.maxRounds) ? config.maxRounds : 3);
        consensusRisk = intra.consensusRisk;
        consensusEscalate = intra.consensusEscalate;
        rounds = intra.rounds;
      }

      allOpinions.push(...opinions);
      tierConsensus.push({ tier, consensusRisk, consensusEscalate });

      session.append(
        'assistant/message',
        {
          turn,
          step,
          message: assistantMessage(text, agentState.modelOptions),
          stream: streamRecords(chunks),
        },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn, step });

      const decision = decideEscalation({
        tierOpinions: opinions,
        consensusEscalate,
        hasNextTier,
        enableInter: false,
      });
      trace.push({ tier, roles, opinions, consensusRisk, consensusEscalate, rounds, decision });
      if (!decision.proceed) break;
      step += 1;
    }

    const final = synthesizeFinal(allOpinions, tierConsensus, plan.tmax);
    step += 1;
    session.append('step/start', { turn, step });
    session.append(
      'assistant/message',
      {
        turn,
        step,
        message: assistantMessage(formatFinalResponse(trace, final), agentState.modelOptions),
        stream: [],
      },
      { surfaceOp: 'append' },
    );
    session.append('step/end', { turn, step });

    return {
      plan,
      trace,
      allOpinions,
      tierConsensus,
      final,
      finalText: formatFinalResponse(trace, final),
    };
  }

  async function createAgent(ownerCtx, options) {
    if (!isPlainObject(options) || typeof options.sessionId !== 'string' || options.sessionId === '') {
      throw new TypeError('createAgent requires a sessionId');
    }
    const session = ctx.sessions.prepare(
      options.sessionId,
      options.meta === undefined ? {} : { meta: options.meta },
    );
    const persistence =
      typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined;
    // Take write ownership of the session log before any event is appended, so
    // the JSONL route exists for the whole lifetime of the agent and the
    // session stays queryable after teardown.
    const stored =
      persistence !== undefined && typeof persistence.create === 'function'
        ? {
            handle: await persistence.create(session.header, {
              inheritedEventCount: session.inheritedEventCount,
            }),
          }
        : undefined;
    const closeStored = async () => {
      if (stored === undefined || stored.closed) return;
      stored.closed = true;
      await stored.handle.close();
    };
    let detachSession;
    let detachAgent;
    let disposed = false;
    let pumping = false;
    let maintenanceDepth = 0;
    let pendingWake = false;
    let activeAbort = null;
    let abortCause = { kind: 'user' };
    let lastTurn = 0;
    let status = 'idle';
    const idleWaiters = [];
    const agentState = {
      modelOptions: { ...(options.agentOptions ?? {}) },
      selection: undefined,
      claimed: undefined,
      fullAgent: undefined,
    };
    const isQuiet = () => !pumping && maintenanceDepth === 0 && !pendingWake;
    const settle = () => {
      if (!isQuiet()) return;
      while (idleWaiters.length > 0) idleWaiters.shift()();
    };
    const abortError = (cause) =>
      new Error(`agent "${options.sessionId}" cancelled: ${cause?.kind ?? 'unknown'}`);
    const inbox = createInbox(() => {
      pendingWake = true;
      schedule();
    });
    const cancel = (cause, cancelOptions = {}) => {
      abortCause =
        cause && typeof cause === 'object' && typeof cause.kind === 'string'
          ? cause
          : { kind: 'user' };
      if (!cancelOptions.keepInbox) inbox.clear();
      pendingWake = false;
      if (activeAbort) activeAbort.abort(abortError(cause));
      if (!pumping && maintenanceDepth === 0) {
        status = 'idle';
        settle();
      }
    };
    const agent = {
      id: options.sessionId,
      ctx,
      options: agentState.modelOptions,
      model: {
        current() {
          return agentState.selection;
        },
        select(selection) {
          agentState.selection = { ...selection };
        },
      },
      inbox,
      get status() {
        return status;
      },
      session,
      cancel,
      whenIdle() {
        if (isQuiet()) return Promise.resolve();
        return new Promise((resolve) => idleWaiters.push(resolve));
      },
      send(message, target, wakeup) {
        if (!isPlainObject(message) || typeof message.id !== 'string') {
          throw new TypeError('agent input must be an identified message');
        }
        inbox.append(target, message);
        if (wakeup) {
          pendingWake = true;
          schedule();
        }
      },
      followup(message) {
        agent.send(message, 'next-turn', true);
      },
      steer(message) {
        agent.send(message, 'next-step', true);
      },
      inject(message) {
        agent.send(message, 'next-step', false);
      },
      async runMaintenance(task) {
        if (typeof task !== 'function') throw new TypeError('runMaintenance requires a task');
        if (pumping || maintenanceDepth > 0) throw new Error('agent is already running');
        maintenanceDepth += 1;
        const controller = new AbortController();
        const previousAbort = activeAbort;
        activeAbort = controller;
        try {
          return await task(controller.signal);
        } finally {
          activeAbort = previousAbort;
          maintenanceDepth -= 1;
          if (maintenanceDepth === 0 && !pendingWake) status = 'idle';
          settle();
        }
      },
    };
    agentState.fullAgent = agent;

    async function pump() {
      if (pumping || disposed || maintenanceDepth > 0 || !pendingWake) return;
      pendingWake = false;
      pumping = true;
      status = 'running';
      const turn = lastTurn + 1;
      lastTurn = turn;
      const controller = new AbortController();
      activeAbort = controller;
      let reason = { kind: 'completed' };
      try {
        session.append('turn/start', { turn });
        // Claim only the first queued turn input; step inputs are injected
        // content, not a new user turn.
        const queued = inbox.nextTurn.splice(0, inbox.nextTurn.length);
        if (queued.length > 0) {
          const caseText = queued
            .map((message) => extractMessageText(message))
            .filter((text) => text.trim() !== '')
            .join('\n\n');
          if (caseText.trim() !== '') {
            agentState.claimed = queued[0];
            await runOversightTurn(agentState, session, turn, caseText, controller.signal);
            agentState.claimed = undefined;
          }
        }
      } catch (error) {
        if (controller.signal.aborted) {
          reason = { kind: 'aborted', reason: abortCause };
        } else {
          reason = {
            kind: 'error',
            error: {
              message: error instanceof Error ? error.message : String(error),
              code: 'UNKNOWN',
            },
          };
        }
      } finally {
        try {
          session.append('turn/end', { turn, reason });
        } finally {
          activeAbort = null;
          pumping = false;
          status = 'idle';
          settle();
          if (pendingWake && !disposed) schedule();
        }
      }
    }

    function schedule() {
      if (pumping || disposed || maintenanceDepth > 0 || !pendingWake) return;
      queueMicrotask(() => {
        void pump();
      });
    }

    async function dispose() {
      if (disposed) return;
      disposed = true;
      cancel({ kind: 'disposed' }, { keepInbox: true });
      await agent.whenIdle();
      try {
        await closeStored();
      } finally {
        try {
          detachAgent?.();
        } finally {
          detachSession?.();
        }
      }
    }

    try {
      detachSession = ctx.sessions.enter(session);
      ctx.sessions.announce(session);
      detachAgent = ctx.agents.enter(agent);
      await ctx.agents.announce(agent, 'startup');
    } catch (error) {
      detachAgent?.();
      detachSession?.();
      await closeStored().catch(() => {});
      throw error;
    }
    if (typeof ownerCtx?.effect === 'function') {
      ownerCtx.effect(
        () => () => {
          void dispose();
        },
        `tao-tiered-oversight.lifecycle(${agent.id})`,
      );
    }
    return { agent, dispose };
  }

  return {
    async createAgent(ownerCtx, options) {
      return createAgent(ownerCtx, options);
    },
    async resume() {
      throw new Error('tao-tiered-oversight factory does not support resuming persisted sessions');
    },
  };
}

/* ------------------------------------------------------------------ *
 * Plugin entry                                                       *
 * ------------------------------------------------------------------ */

function createService(config) {
  return {
    recruitRoles,
    routeRoles,
    runIntraTier,
    decideEscalation,
    synthesizeFinal,
    orchestrate,
    parseTierAssessment,
    planOversight,
    config: { ...config },
  };
}

function sectionText(config) {
  const tmax = Number.isInteger(config.tmax) ? config.tmax : DEFAULT_TMAX;
  const capacity = Array.isArray(config.capacity) ? config.capacity : DEFAULT_CAPACITY;
  return [
    'This agent runs a TAO (tiered agentic oversight) review.',
    `Cases are recruited into specialist roles, routed over ${tmax} tier(s) with per-tier capacity ${capacity.join('/')}, reviewed one real model request per tier, and synthesized into a final advisory risk level.`,
    'Lower-tier opinions are forwarded to higher tiers; escalation stops at the first tier that does not request it.',
  ].join(' ');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const service = createService(config);
  ctx.provide(SERVICE_KEY, service);

  // Compatibility for callers that read the service as a direct context member.
  try {
    if (ctx[SERVICE_KEY] === undefined) ctx[SERVICE_KEY] = service;
  } catch {
    // A read-only context proxy still exposes the service through provide/reflect.
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 60,
      text: () => sectionText(config),
    });
  }

  if (
    ctx.agents &&
    typeof ctx.agents.setFactory === 'function' &&
    ctx.sessions &&
    typeof ctx.sessions.prepare === 'function' &&
    ctx.llm &&
    typeof ctx.llm.stream === 'function'
  ) {
    const factory = createAgentFactory(ctx, service, config);
    const register = () => ctx.agents.setFactory(factory);
    if (typeof ctx.effect === 'function') {
      ctx.effect(register, 'tao-tiered-oversight.setFactory()');
    } else {
      register();
    }
  }

  return service;
}

export default { name, inject, apply };