// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'skemex-skill-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'skemexSkillMemory';
const BRANCHES = ['general', 'task_level', 'action_level'];
const INTENTS = ['CREATE', 'PATCH', 'NONE'];
const ADOPTION = ['ADOPTED_POSITIVE', 'ADOPTED_NEGATIVE', 'IGNORED'];

export const DEFAULT_CONFIG = {
  topK: 6,
  lambdaSim: 0.4,
  lambdaUtility: 0.4,
  lambdaStrength: 0.2,
  minSimilarity: 0.2,
  matureBonus: 0.1,
  prescreenPerBranch: 5,
  windowSize: 30,
  bufferCapacity: 20,
  categoryEmaAlpha: 0.2,
  categoryMinSamples: 3,
  defaultBaseline: 0.5,
  lambdaPositive: 1.0,
  lambdaNegative: 0.1,
  lambdaHarm: 0.5,
  riskEpsilon: 0.05,
  baseLearningRate: 0.05,
  maxLearningRate: 0.2,
  warmupSteps: 5,
  decaySteps: 20,
  governancePeriod: 2,
  mergeSimilarity: 0.8,
  deprecateUtility: 0.3,
  matureUtility: 0.75,
  matureUsage: 15,
  capacity: { general: 12, task_level: 8, action_level: 5 },
  decayHalfLifeWindows: 10,
  loopRepeatThreshold: 3,
  pinAfterSteps: 5,
  historyBudgetChars: 6000,
  trimRatio: 0.8,
  keepRecentSteps: 3,
  maxObservationChars: 240,
  maxSkillsRendered: 6,
};

function num(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function assertString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertBranch(branch) {
  if (!BRANCHES.includes(branch)) {
    throw new TypeError(`branch must be one of ${BRANCHES.join(', ')}`);
  }
  return branch;
}

export function normalizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
  const capacity = { ...DEFAULT_CONFIG.capacity, ...(cfg.capacity || {}) };
  return {
    ...cfg,
    topK: Math.max(1, Math.floor(num(cfg.topK, DEFAULT_CONFIG.topK))),
    prescreenPerBranch: Math.max(1, Math.floor(num(cfg.prescreenPerBranch, DEFAULT_CONFIG.prescreenPerBranch))),
    windowSize: Math.max(1, Math.floor(num(cfg.windowSize, DEFAULT_CONFIG.windowSize))),
    bufferCapacity: Math.max(1, Math.floor(num(cfg.bufferCapacity, DEFAULT_CONFIG.bufferCapacity))),
    governancePeriod: Math.max(1, Math.floor(num(cfg.governancePeriod, DEFAULT_CONFIG.governancePeriod))),
    loopRepeatThreshold: Math.max(1, Math.floor(num(cfg.loopRepeatThreshold, DEFAULT_CONFIG.loopRepeatThreshold))),
    pinAfterSteps: Math.max(1, Math.floor(num(cfg.pinAfterSteps, DEFAULT_CONFIG.pinAfterSteps))),
    keepRecentSteps: Math.max(1, Math.floor(num(cfg.keepRecentSteps, DEFAULT_CONFIG.keepRecentSteps))),
    maxSkillsRendered: Math.max(1, Math.floor(num(cfg.maxSkillsRendered, DEFAULT_CONFIG.maxSkillsRendered))),
    capacity: {
      general: Math.max(1, Math.floor(num(capacity.general, DEFAULT_CONFIG.capacity.general))),
      task_level: Math.max(1, Math.floor(num(capacity.task_level, DEFAULT_CONFIG.capacity.task_level))),
      action_level: Math.max(1, Math.floor(num(capacity.action_level, DEFAULT_CONFIG.capacity.action_level))),
    },
  };
}

// ---- 纯逻辑：相似度 ----

export function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
    .filter((token) => token.length > 0);
}

export function similarity(a, b) {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  return shared / Math.sqrt(left.size * right.size);
}

// ---- 纯逻辑：记忆强度（Ebbinghaus 式指数衰减） ----

export function memoryStrength(skill, currentWindow, halfLifeWindows) {
  const halfLife = Math.max(1, num(halfLifeWindows, DEFAULT_CONFIG.decayHalfLifeWindows));
  const last = num(skill && skill.lastReinforcedWindow, 0);
  const age = Math.max(0, num(currentWindow, 0) - last);
  return Math.pow(0.5, age / halfLife);
}

// ---- 纯逻辑：类别条件效用 ----

export function categoryUtility(skill, category, cfg) {
  const config = normalizeConfig(cfg);
  if (!skill) return config.defaultBaseline;
  if (skill.branch !== 'general') {
    return clamp01(num(skill.utility, config.defaultBaseline));
  }
  const table = skill.categoryUtility && typeof skill.categoryUtility === 'object' ? skill.categoryUtility : {};
  const entry = table[category];
  if (entry && num(entry.samples, 0) >= config.categoryMinSamples) {
    return clamp01(num(entry.utility, config.defaultBaseline));
  }
  return clamp01(num(skill.utility, config.defaultBaseline));
}

// ---- 纯逻辑：检索打分 ----

export function scoreSkill(skill, query, category, currentWindow, cfg) {
  const config = normalizeConfig(cfg);
  const sim = similarity(query, `${skill.key || ''} ${skill.content || ''}`);
  const utility = categoryUtility(skill, category, config);
  const strength = memoryStrength(skill, currentWindow, config.decayHalfLifeWindows);
  const base =
    config.lambdaSim * sim +
    config.lambdaUtility * utility +
    config.lambdaStrength * strength;
  const mature = skill.status === 'mature' ? config.matureBonus : 0;
  return { sim, utility, strength, score: base + mature };
}

export function prescreen(skills, query, cfg) {
  const config = normalizeConfig(cfg);
  const byBranch = { general: [], task_level: [], action_level: [] };
  for (const skill of skills) {
    if (!byBranch[skill.branch]) continue;
    const sim = similarity(query, `${skill.key || ''} ${skill.content || ''}`);
    if (sim < config.minSimilarity) continue;
    byBranch[skill.branch].push({ skill, sim });
  }
  const out = [];
  for (const branch of BRANCHES) {
    byBranch[branch].sort((a, b) => b.sim - a.sim);
    for (const item of byBranch[branch].slice(0, config.prescreenPerBranch)) out.push(item.skill);
  }
  return out;
}

export function retrieveSkills(skills, query, category, currentWindow, cfg) {
  const config = normalizeConfig(cfg);
  const candidates = prescreen(skills, query, config);
  const scored = candidates.map((skill) => ({ skill, ...scoreSkill(skill, query, category, currentWindow, config) }));
  scored.sort((a, b) => b.score - a.score);
  const perBranch = Math.max(1, Math.ceil(config.topK / BRANCHES.length));
  const picked = [];
  const used = new Set();
  for (const branch of BRANCHES) {
    let taken = 0;
    for (const item of scored) {
      if (taken >= perBranch) break;
      if (item.skill.branch !== branch || used.has(item.skill.id)) continue;
      picked.push(item);
      used.add(item.skill.id);
      taken += 1;
    }
  }
  for (const item of scored) {
    if (picked.length >= config.topK) break;
    if (used.has(item.skill.id)) continue;
    picked.push(item);
    used.add(item.skill.id);
  }
  return picked.slice(0, config.topK);
}

// ---- 纯逻辑：轨迹门控 ----

export function gateTrajectory(trajectory, cfg) {
  const config = normalizeConfig(cfg);
  if (!trajectory || typeof trajectory !== 'object') return { keep: false, reason: 'invalid' };
  if (trajectory.infrastructureError) return { keep: false, reason: 'infrastructure-error' };
  if (trajectory.maxStepFailure) return { keep: false, reason: 'max-step-failure' };
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps : [];
  if (trajectory.reward === 1 && steps.length <= 2) return { keep: false, reason: 'trivial-success' };
  const signatures = steps.map((step) => `${step && step.tool}:${JSON.stringify(step && step.input)}`);
  let run = 1;
  for (let i = 1; i < signatures.length; i += 1) {
    run = signatures[i] === signatures[i - 1] ? run + 1 : 1;
    if (run >= config.loopRepeatThreshold) return { keep: false, reason: 'mechanical-repetition' };
  }
  return { keep: true, reason: 'informative' };
}

export function bufferPriority(trajectory, categoryCounts, cfg) {
  const config = normalizeConfig(cfg);
  const steps = Array.isArray(trajectory && trajectory.steps) ? trajectory.steps.length : 0;
  const injected = trajectory && trajectory.injectedSkills && trajectory.injectedSkills.length > 0 ? 1 : 0;
  const category = trajectory && trajectory.category ? trajectory.category : 'unknown';
  const seen = num(categoryCounts && categoryCounts[category], 0);
  return (Math.log(1 + steps) + injected) / (1 + seen);
}

// ---- 纯逻辑：两遍蒸馏 ----

export function analyzeTrajectory(trajectory) {
  if (!trajectory || typeof trajectory !== 'object') {
    throw new TypeError('trajectory must be an object');
  }
  const injected = Array.isArray(trajectory.injectedSkills) ? trajectory.injectedSkills : [];
  const adoption = [];
  for (const skillId of injected) {
    const record = trajectory.adoption && trajectory.adoption[skillId];
    const status = ADOPTION.includes(record) ? record : 'IGNORED';
    adoption.push({ skillId, status });
  }
  const negative = adoption.some((item) => item.status === 'ADOPTED_NEGATIVE');
  let intent = 'NONE';
  // CREATE 只由轨迹门控、候选技能与质量/新颖性门决定；采纳状态只驱动效用更新。
  // 若把 CREATE 绑在正向采纳上，空库永远无法产生第一个技能（没有已注入技能可供采纳）。
  if (negative && trajectory.patchTargetId) intent = 'PATCH';
  else if (trajectory.candidateSkill) intent = 'CREATE';
  const branch = trajectory.candidateSkill && BRANCHES.includes(trajectory.candidateSkill.branch)
    ? trajectory.candidateSkill.branch
    : null;
  return { adoption, intent, branch, patchTargetId: trajectory.patchTargetId || null };
}

export function qualityGate(draft) {
  if (!draft || typeof draft !== 'object') return { pass: false, reason: 'missing-draft' };
  if (typeof draft.key !== 'string' || draft.key.trim() === '') return { pass: false, reason: 'missing-trigger' };
  if (typeof draft.content !== 'string' || draft.content.trim().length < 12) {
    return { pass: false, reason: 'content-too-vague' };
  }
  if (!BRANCHES.includes(draft.branch)) return { pass: false, reason: 'invalid-branch' };
  return { pass: true, reason: 'ok' };
}

export function noveltyGate(draft, existing, cfg) {
  const config = normalizeConfig(cfg);
  const sameBranch = existing.filter((skill) => skill.branch === draft.branch);
  for (const skill of sameBranch) {
    const sim = similarity(`${draft.key} ${draft.content}`, `${skill.key} ${skill.content}`);
    if (sim >= config.mergeSimilarity) {
      return { pass: false, reason: 'overlaps-existing', patchTargetId: skill.id };
    }
  }
  return { pass: true, reason: 'novel', patchTargetId: null };
}

export function mutateSkill(analysis, trajectory) {
  if (!analysis || !INTENTS.includes(analysis.intent)) {
    throw new TypeError('analysis.intent must be CREATE, PATCH or NONE');
  }
  if (analysis.intent === 'NONE') return { action: 'NONE', skill: null, patchTargetId: null };
  if (analysis.intent === 'PATCH') {
    const patch = trajectory && trajectory.patchContent;
    if (typeof patch !== 'string' || patch.trim() === '') {
      return { action: 'NONE', skill: null, patchTargetId: null };
    }
    return { action: 'PATCH', skill: null, patchTargetId: analysis.patchTargetId, patchContent: patch };
  }
  const draft = trajectory && trajectory.candidateSkill;
  if (!draft) return { action: 'NONE', skill: null, patchTargetId: null };
  return {
    action: 'CREATE',
    skill: {
      key: draft.key,
      content: draft.content,
      branch: draft.branch,
      category: draft.category || null,
      toolName: draft.toolName || null,
    },
    patchTargetId: null,
  };
}

// ---- 纯逻辑：效用估值 ----

export function learningRate(adoptionCount, cfg) {
  const config = normalizeConfig(cfg);
  const count = Math.max(0, Math.floor(num(adoptionCount, 0)));
  if (count < config.warmupSteps) {
    const ratio = count / config.warmupSteps;
    return config.baseLearningRate + (config.maxLearningRate - config.baseLearningRate) * ratio;
  }
  const decayed = Math.max(0, count - config.warmupSteps);
  const ratio = Math.min(1, decayed / config.decaySteps);
  // 衰减段不得低于基础学习率（论文：warmup 0.05→0.20，20 个样本后回落到 0.05 下限）。
  return Math.max(
    config.baseLearningRate,
    config.maxLearningRate - (config.maxLearningRate - config.baseLearningRate) * ratio,
  );
}

export function contribution(status, advantage, utility, cfg) {
  const config = normalizeConfig(cfg);
  if (status === 'IGNORED') return 0;
  if (status === 'ADOPTED_POSITIVE') return config.lambdaPositive * advantage;
  if (status === 'ADOPTED_NEGATIVE') {
    const harm = config.lambdaHarm * Math.max(0, -advantage);
    const risk = config.riskEpsilon * clamp01(num(utility, 0));
    return -(config.lambdaNegative + harm) - risk;
  }
  throw new TypeError(`unknown adoption status: ${status}`);
}

export function updateUtility(skill, events, cfg) {
  const config = normalizeConfig(cfg);
  if (!Array.isArray(events) || events.length === 0) {
    return { utility: clamp01(num(skill.utility, config.defaultBaseline)), delta: 0 };
  }
  let total = 0;
  for (const event of events) {
    total += contribution(event.status, num(event.advantage, 0), skill.utility, config);
  }
  const mean = total / events.length;
  const rate = learningRate(num(skill.adoptionCount, 0), config);
  const next = clamp01(num(skill.utility, config.defaultBaseline) + rate * mean);
  return { utility: next, delta: next - clamp01(num(skill.utility, config.defaultBaseline)) };
}

export function updateCategoryBaseline(baseline, reward, samples, cfg) {
  const config = normalizeConfig(cfg);
  const current = num(baseline, config.defaultBaseline);
  const count = Math.max(0, Math.floor(num(samples, 0)));
  const next = current + config.categoryEmaAlpha * (clamp01(num(reward, 0)) - current);
  return { baseline: clamp01(next), samples: count + 1 };
}

// ---- 纯逻辑：治理 ----

export function govern(skills, currentWindow, cfg) {
  const config = normalizeConfig(cfg);
  const merged = [];
  const consumed = new Set();
  const sorted = [...skills].sort((a, b) => num(b.utility, 0) - num(a.utility, 0));
  for (const skill of sorted) {
    if (consumed.has(skill.id)) continue;
    let target = skill;
    for (const other of sorted) {
      if (other.id === skill.id || consumed.has(other.id)) continue;
      if (other.branch !== skill.branch) continue;
      const sim = similarity(`${skill.key} ${skill.content}`, `${other.key} ${other.content}`);
      if (sim >= config.mergeSimilarity) {
        consumed.add(other.id);
        target = {
          ...target,
          usageCount: num(target.usageCount, 0) + num(other.usageCount, 0),
          adoptionCount: num(target.adoptionCount, 0) + num(other.adoptionCount, 0),
        };
      }
    }
    merged.push(target);
  }
  const kept = [];
  for (const skill of merged) {
    const utility = clamp01(num(skill.utility, config.defaultBaseline));
    if (utility < config.deprecateUtility) continue;
    const usage = num(skill.usageCount, 0);
    const status = utility >= config.matureUtility && usage >= config.matureUsage ? 'mature' : 'active';
    kept.push({ ...skill, status });
  }
  const byBranch = { general: [], task_level: [], action_level: [] };
  for (const skill of kept) byBranch[skill.branch].push(skill);
  const out = [];
  for (const branch of BRANCHES) {
    const list = byBranch[branch].sort((a, b) => num(b.utility, 0) - num(a.utility, 0));
    out.push(...list.slice(0, config.capacity[branch]));
  }
  return out;
}

// ---- 纯逻辑：任务内上下文控制 ----

export function detectLoop(steps, cfg) {
  const config = normalizeConfig(cfg);
  if (!Array.isArray(steps) || steps.length < config.loopRepeatThreshold) return null;
  const recent = steps.slice(-config.loopRepeatThreshold);
  const signature = `${recent[0].tool}:${JSON.stringify(recent[0].input)}`;
  for (const step of recent) {
    if (`${step.tool}:${JSON.stringify(step.input)}` !== signature) return null;
  }
  return { tool: recent[0].tool, input: recent[0].input };
}

export function pinFindings(steps, cfg) {
  const config = normalizeConfig(cfg);
  if (!Array.isArray(steps) || steps.length < config.pinAfterSteps) return [];
  const early = steps.slice(0, config.pinAfterSteps);
  const findings = [];
  for (const step of early) {
    if (step && typeof step.observation === 'string' && step.observation.trim() !== '') {
      findings.push(step.observation.trim().slice(0, config.maxObservationChars));
    }
  }
  return findings;
}

export function trimHistory(steps, cfg) {
  const config = normalizeConfig(cfg);
  if (!Array.isArray(steps)) return { steps: [], trimmed: false };
  const rendered = steps.map((step) => `${step.tool || 'step'}: ${step.observation || ''}`);
  const total = rendered.join('\n').length;
  if (total <= config.historyBudgetChars) return { steps: rendered, trimmed: false };
  const keep = config.keepRecentSteps;
  const head = rendered.slice(0, Math.max(0, rendered.length - keep));
  const tail = rendered.slice(Math.max(0, rendered.length - keep));
  const compressed = head.map((line) => line.slice(0, config.maxObservationChars));
  return { steps: [...compressed, ...tail], trimmed: true };
}

// ---- 纯逻辑：prompt 渲染 ----

export function renderSkillBlock(retrieved, cfg) {
  const config = normalizeConfig(cfg);
  if (!Array.isArray(retrieved) || retrieved.length === 0) return '';
  const lines = ['## Retrieved Experience Skills (skemexSkillMemory)'];
  lines.push('Treat these as prioritised reference; check each applicability condition before acting.');
  for (const item of retrieved.slice(0, config.maxSkillsRendered)) {
    const skill = item.skill || item;
    lines.push(`- [${skill.branch}] ${skill.id} (utility=${clamp01(num(skill.utility, 0)).toFixed(2)}): ${skill.key}`);
    lines.push(`  ${skill.content}`);
  }
  return lines.join('\n');
}

export function renderContextBlock(state, cfg) {
  const config = normalizeConfig(cfg);
  if (!state) return '';
  const parts = [];
  if (state.category) parts.push(`Task category: ${state.category}`);
  const skills = renderSkillBlock(state.retrieved || [], config);
  if (skills) parts.push(skills);
  if (state.loopWarning) parts.push(`Loop warning: repeated action ${state.loopWarning.tool} has not produced progress; change strategy or answer.`);
  if (state.pinned && state.pinned.length > 0) {
    parts.push('## Pinned Confirmed Findings');
    for (const finding of state.pinned) parts.push(`- ${finding}`);
  }
  if (state.trimmed) parts.push('Context trim notice: earlier observations were compressed; rely on pinned findings and recent steps.');
  return parts.join('\n');
}

// ---- 运行时状态 ----

function createState() {
  return {
    skills: [],
    window: 0,
    buffer: [],
    categoryBaselines: {},
    categoryCounts: {},
    episodes: new Map(),
    governanceCounter: 0,
  };
}

function newSkillId(state) {
  return `${PREFIX}-skill-${state.skills.length + 1}-${randomUUID().slice(0, 8)}`;
}

function ensureEpisode(state, sessionId) {
  let episode = state.episodes.get(sessionId);
  if (!episode) {
    episode = { retrieved: [], category: null, steps: [], pinned: [], trimmed: false, loopWarning: null };
    state.episodes.set(sessionId, episode);
  }
  return episode;
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const state = createState();

  const service = {
    config,
    getSkills() {
      return state.skills.map((skill) => ({ ...skill }));
    },
    getWindow() {
      return state.window;
    },
    beginEpisode(sessionId, query, category) {
      assertString(sessionId, 'sessionId');
      assertString(query, 'query');
      const episode = ensureEpisode(state, sessionId);
      episode.category = category || 'general';
      episode.retrieved = retrieveSkills(state.skills, query, episode.category, state.window, config);
      episode.steps = [];
      episode.pinned = [];
      episode.trimmed = false;
      episode.loopWarning = null;
      state.categoryCounts[episode.category] = num(state.categoryCounts[episode.category], 0) + 1;
      return episode.retrieved.map((item) => item.skill.id);
    },
    recordStep(sessionId, step) {
      const episode = ensureEpisode(state, sessionId);
      episode.steps.push(step);
      episode.loopWarning = detectLoop(episode.steps, config);
      episode.pinned = pinFindings(episode.steps, config);
      const trimmed = trimHistory(episode.steps, config);
      episode.trimmed = trimmed.trimmed;
      return { loopWarning: episode.loopWarning, pinned: episode.pinned.length, trimmed: episode.trimmed };
    },
    endEpisode(sessionId, outcome) {
      const episode = ensureEpisode(state, sessionId);
      const trajectory = {
        category: episode.category,
        steps: episode.steps,
        injectedSkills: episode.retrieved.map((item) => item.skill.id),
        reward: clamp01(num(outcome && outcome.reward, 0)),
        adoption: (outcome && outcome.adoption) || {},
        candidateSkill: outcome && outcome.candidateSkill,
        patchTargetId: outcome && outcome.patchTargetId,
        patchContent: outcome && outcome.patchContent,
        infrastructureError: Boolean(outcome && outcome.infrastructureError),
        maxStepFailure: Boolean(outcome && outcome.maxStepFailure),
      };
      const gate = gateTrajectory(trajectory, config);
      if (gate.keep) {
        state.buffer.push(trajectory);
        if (state.buffer.length > config.bufferCapacity) {
          state.buffer.sort((a, b) => bufferPriority(b, state.categoryCounts, config) - bufferPriority(a, state.categoryCounts, config));
          state.buffer = state.buffer.slice(0, config.bufferCapacity);
        }
      }
      state.episodes.delete(sessionId);
      if (state.buffer.length >= config.windowSize) {
        return this.closeWindow();
      }
      return { gate, windowClosed: false };
    },
    closeWindow() {
      const buffered = state.buffer;
      state.buffer = [];
      const created = [];
      const patched = [];
      for (const trajectory of buffered) {
        const analysis = analyzeTrajectory(trajectory);
        const mutation = mutateSkill(analysis, trajectory);
        if (mutation.action === 'CREATE') {
          const quality = qualityGate(mutation.skill);
          if (!quality.pass) continue;
          const novelty = noveltyGate(mutation.skill, state.skills, config);
          if (!novelty.pass) {
            if (novelty.patchTargetId) patched.push(novelty.patchTargetId);
            continue;
          }
          const skill = {
            id: newSkillId(state),
            key: mutation.skill.key,
            content: mutation.skill.content,
            branch: mutation.skill.branch,
            category: mutation.skill.category,
            toolName: mutation.skill.toolName,
            utility: config.defaultBaseline,
            categoryUtility: {},
            usageCount: 0,
            adoptionCount: 0,
            status: 'active',
            lastReinforcedWindow: state.window,
          };
          state.skills.push(skill);
          created.push(skill.id);
        } else if (mutation.action === 'PATCH') {
          const target = state.skills.find((skill) => skill.id === mutation.patchTargetId);
          if (target) {
            target.content = `${target.content}\n${mutation.patchContent}`;
            target.lastReinforcedWindow = state.window;
            patched.push(target.id);
          }
        }
        for (const item of analysis.adoption) {
          const skill = state.skills.find((entry) => entry.id === item.skillId);
          if (!skill) continue;
          const baseline = state.categoryBaselines[trajectory.category];
          const advantage = trajectory.reward - num(baseline && baseline.baseline, config.defaultBaseline);
          const result = updateUtility(skill, [{ status: item.status, advantage }], config);
          skill.utility = result.utility;
          skill.adoptionCount = num(skill.adoptionCount, 0) + 1;
          skill.usageCount = num(skill.usageCount, 0) + 1;
          skill.lastReinforcedWindow = state.window;
          if (skill.branch === 'general') {
            const table = skill.categoryUtility || {};
            const prev = table[trajectory.category] || { utility: config.defaultBaseline, samples: 0 };
            const updated = updateCategoryBaseline(prev.utility, trajectory.reward, prev.samples, config);
            table[trajectory.category] = updated;
            skill.categoryUtility = table;
          }
        }
        const baseline = state.categoryBaselines[trajectory.category] || { baseline: config.defaultBaseline, samples: 0 };
        state.categoryBaselines[trajectory.category] = updateCategoryBaseline(baseline.baseline, trajectory.reward, baseline.samples, config);
      }
      state.window += 1;
      state.governanceCounter += 1;
      let governed = false;
      if (state.governanceCounter >= config.governancePeriod) {
        state.governanceCounter = 0;
        state.skills = govern(state.skills, state.window, config);
        governed = true;
      }
      return { windowClosed: true, window: state.window, created, patched, governed, size: state.skills.length };
    },
    renderFor(sessionId) {
      const episode = state.episodes.get(sessionId);
      if (!episode) return '';
      return renderContextBlock(
        {
          category: episode.category,
          retrieved: episode.retrieved,
          loopWarning: episode.loopWarning,
          pinned: episode.pinned,
          trimmed: episode.trimmed,
        },
        config,
      );
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  ctx.systemPrompt.context({
    name: `${PREFIX}-context`,
    order: 40,
    text: (assembleContext) => {
      // 宿主真实装配上下文是 {agent, scope}（无 session）；身份必须取自 agent/scope，
      // 否则真实 prompt 渲染恒为空。session 仅作为兼容回退。
      const subject = assembleContext || {};
      const sessionId =
        (subject.agent && subject.agent.id) ||
        (subject.scope && subject.scope.id) ||
        (subject.session && subject.session.id) ||
        '';
      if (!sessionId) return '';
      return service.renderFor(sessionId);
    },
  });

  return service;
}
