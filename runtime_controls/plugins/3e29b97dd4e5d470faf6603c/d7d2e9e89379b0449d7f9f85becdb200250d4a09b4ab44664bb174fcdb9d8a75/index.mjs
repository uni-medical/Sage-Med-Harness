// LOCKED: false
// LOCKED: false
// LOCKED: false
// MedClaw external skill library (contextMemory mechanism).
//
// Bounded, in-memory library of external skills. Each skill is a matching
// trigger (keywords / regex / question types) plus a tool-call plan. On every
// prompt assembly the library is matched against the latest real user question
// of the assembling Agent's session, and the winning skills are injected as a
// dynamic system-prompt context. Everything is pure in-memory logic: no files,
// environment variables, network or model calls.
export const name = 'medclaw-skill-library';
export const inject = ['systemPrompt'];

const PREFIX = 'medclawSkillLibrary';
const DEFAULT_CAPACITY = 5;
const MAX_TEXT = 4000;
const RUNTIME_CONTEXT_SOURCE = 'runtime-context';
const INBOX_SPLICE_EVENT = 'agent/inbox/spliced';
const CANCELED_OUTCOME = 'canceled';

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function clampText(s, max = MAX_TEXT) {
  if (typeof s !== 'string') return '';
  return s.length > max ? s.slice(0, max) : s;
}

// Normalize a trigger spec into { keywords: string[], regex: string|null, questionTypes: string[] }
export function normalizeTrigger(trigger) {
  if (trigger == null) return { keywords: [], regex: null, questionTypes: [] };
  if (typeof trigger === 'string') {
    const kw = trigger.trim();
    return { keywords: kw ? [kw.toLowerCase()] : [], regex: null, questionTypes: [] };
  }
  if (typeof trigger !== 'object') {
    throw new TypeError('trigger must be a string or object');
  }
  const keywords = Array.isArray(trigger.keywords)
    ? trigger.keywords.filter(isNonEmptyString).map((k) => k.trim().toLowerCase())
    : [];
  let regex = null;
  if (isNonEmptyString(trigger.regex)) {
    // validate compiles before accepting it
    // eslint-disable-next-line no-new
    new RegExp(trigger.regex);
    regex = trigger.regex;
  }
  const questionTypes = Array.isArray(trigger.questionTypes)
    ? trigger.questionTypes.filter(isNonEmptyString).map((t) => t.trim().toLowerCase())
    : [];
  return { keywords, regex, questionTypes };
}

// Normalize a tool plan entry: { tool: string, args?: object }
export function normalizePlan(plan) {
  if (!Array.isArray(plan)) throw new TypeError('plan must be an array');
  return plan.map((step, i) => {
    if (!step || typeof step !== 'object') throw new TypeError(`plan[${i}] must be an object`);
    if (!isNonEmptyString(step.tool)) throw new TypeError(`plan[${i}].tool must be a non-empty string`);
    const args = step.args && typeof step.args === 'object' && !Array.isArray(step.args) ? { ...step.args } : {};
    return { tool: step.tool.trim(), args };
  });
}

// Canonical signature for dedupe: matching trigger + the tool sequence of the plan.
// The rule text is deliberately excluded: sharpening a rule for the same trigger
// and plan must update the existing skill instead of creating a near-duplicate.
function signatureOf(skill) {
  const t = skill.trigger;
  const keywords = [...t.keywords].sort().join('|');
  const questionTypes = [...t.questionTypes].sort().join('|');
  const tools = skill.plan.map((p) => p.tool).join('>');
  return `${keywords}::${questionTypes}::${t.regex || ''}::${tools}`;
}

// Create a normalized skill record.
export function makeSkill(input) {
  if (!input || typeof input !== 'object') throw new TypeError('skill must be an object');
  if (!isNonEmptyString(input.id)) throw new TypeError('skill.id must be a non-empty string');
  if (!isNonEmptyString(input.rule)) throw new TypeError('skill.rule must be a non-empty string');
  const trigger = normalizeTrigger(input.trigger);
  const plan = normalizePlan(input.plan || []);
  return {
    id: input.id.trim(),
    rule: clampText(input.rule.trim()),
    trigger,
    plan,
    priority: Number.isFinite(input.priority) ? input.priority : 0,
    hits: Number.isFinite(input.hits) ? input.hits : 0,
    createdAt: Number.isFinite(input.createdAt) ? input.createdAt : Date.now(),
    updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : Date.now(),
  };
}

function cloneSkill(skill) {
  return {
    ...skill,
    trigger: { ...skill.trigger, keywords: [...skill.trigger.keywords], questionTypes: [...skill.trigger.questionTypes] },
    plan: skill.plan.map((step) => ({ tool: step.tool, args: { ...step.args } })),
  };
}

// In-memory library with capacity + dedupe-update semantics.
export class SkillLibrary {
  constructor({ capacity = DEFAULT_CAPACITY } = {}) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new TypeError('capacity must be a positive integer');
    this.capacity = capacity;
    this.skills = new Map();
  }

  size() {
    return this.skills.size;
  }

  list() {
    return [...this.skills.values()].map(cloneSkill);
  }

  get(id) {
    const s = this.skills.get(id);
    return s ? cloneSkill(s) : null;
  }

  // Upsert: same matching trigger + tool plan updates the existing skill
  // (sharper rule, merged plan, highest priority) instead of duplicating it.
  // Returns { action: 'added'|'updated'|'evicted', id, evictedId? }.
  upsert(input) {
    const skill = makeSkill(input);
    const sig = signatureOf(skill);

    for (const existing of this.skills.values()) {
      if (signatureOf(existing) === sig) {
        existing.rule = clampText(skill.rule);
        if (skill.plan.length > 0) existing.plan = skill.plan;
        existing.priority = Math.max(existing.priority, skill.priority);
        existing.updatedAt = Date.now();
        return { action: 'updated', id: existing.id };
      }
    }

    // Same id with a different trigger/plan is a replacement of that entry.
    const sameId = this.skills.get(skill.id);
    if (sameId) {
      sameId.rule = clampText(skill.rule);
      sameId.trigger = skill.trigger;
      sameId.plan = skill.plan;
      sameId.priority = skill.priority;
      sameId.updatedAt = Date.now();
      return { action: 'updated', id: sameId.id };
    }

    let evictedId;
    if (this.skills.size >= this.capacity) {
      // Evict the lowest priority entry; ties go to the least recently updated.
      const victim = [...this.skills.values()].sort(
        (a, b) => (a.priority - b.priority) || (a.updatedAt - b.updatedAt) || (a.createdAt - b.createdAt),
      )[0];
      if (victim) {
        evictedId = victim.id;
        this.skills.delete(victim.id);
      }
    }
    this.skills.set(skill.id, skill);
    return evictedId
      ? { action: 'evicted', id: skill.id, evictedId }
      : { action: 'added', id: skill.id };
  }

  remove(id) {
    return this.skills.delete(id);
  }

  // Match skills against a question text and optional question type.
  // Returns matched skills sorted by priority desc, then hits desc.
  match(question, questionType) {
    const q = typeof question === 'string' ? question.toLowerCase() : '';
    const qt = typeof questionType === 'string' ? questionType.trim().toLowerCase() : '';
    const out = [];
    for (const s of this.skills.values()) {
      const t = s.trigger;
      let hit = false;
      if (t.questionTypes.length > 0 && qt && t.questionTypes.includes(qt)) hit = true;
      if (!hit && t.keywords.length > 0) {
        for (const k of t.keywords) {
          if (q.includes(k)) { hit = true; break; }
        }
      }
      if (!hit && t.regex) {
        try {
          if (new RegExp(t.regex, 'i').test(typeof question === 'string' ? question : '')) hit = true;
        } catch { /* ignore a regex that stopped compiling */ }
      }
      if (hit) out.push(s);
    }
    out.sort((a, b) => (b.priority - a.priority) || (b.hits - a.hits) || (b.updatedAt - a.updatedAt));
    return out.map(cloneSkill);
  }

  recordHit(id) {
    const s = this.skills.get(id);
    if (s) { s.hits += 1; s.updatedAt = Date.now(); }
  }
}

// Render a matched skill into a compact instruction block for the prompt.
export function renderSkill(skill) {
  if (!skill) return '';
  const lines = [];
  lines.push(`SKILL ${skill.id}: ${skill.rule}`);
  if (skill.plan.length > 0) {
    lines.push('TOOL PLAN:');
    for (const step of skill.plan) {
      const argStr = Object.keys(step.args).length > 0 ? ` ${JSON.stringify(step.args)}` : '';
      lines.push(`  - ${step.tool}${argStr}`);
    }
  }
  return lines.join('\n');
}

// Render the whole matched set (bounded).
export function renderMatches(matches, maxSkills = 3) {
  if (!Array.isArray(matches) || matches.length === 0) return '';
  return matches.slice(0, maxSkills).map(renderSkill).join('\n\n');
}

// Parse a question type hint from text (before/after) — deterministic, no model.
export function inferQuestionType(question) {
  if (typeof question !== 'string') return '';
  const q = question.toLowerCase();
  if (/\b(before|prior|prepar\w*|preced\w*|preceding)\b/.test(q)) return 'temporal-before';
  if (/\b(after|follow\w*|subsequent\w*|next|then)\b/.test(q)) return 'temporal-after';
  return '';
}

// Build the adjacent-window re-look plan given a localized window [start,end] in seconds.
export function buildRelookPlan({ start, end, direction }) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new TypeError('start/end must be finite and end > start');
  }
  const width = end - start;
  if (direction === 'before') {
    return [{ tool: 'crop_video', args: { from: Math.max(0, start - width), to: start } }];
  }
  if (direction === 'after') {
    return [{ tool: 'crop_video', args: { from: end, to: end + width } }];
  }
  throw new TypeError('direction must be "before" or "after"');
}

function textFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim()) parts.push(block.trim());
      continue;
    }
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join('\n').trim();
}

// Text of one real user question, or '' when the message is not a user question.
// System-injected runtime-context snapshots are also `user/message` events, so
// they must be skipped, otherwise the injected context would be matched instead
// of the user's question.
function realUserText(message) {
  if (!message || message.role !== 'user') return '';
  if (message.source && message.source.kind === RUNTIME_CONTEXT_SOURCE) return '';
  return textFromContent(message.content);
}

// Ids of inputs the driver explicitly discarded from its durable inbox. Inbox
// splices record only counts, so fold the paired insertion events to map the
// removed ids; a later re-insertion revives that id.
function canceledInboxIds(events) {
  const lists = new Map([['next-turn', []], ['next-step', []]]);
  const canceled = new Set();
  for (const event of events) {
    if (!event || event.type !== INBOX_SPLICE_EVENT) continue;
    const data = event.data || {};
    const target = data.target === 'next-turn' ? 'next-turn' : 'next-step';
    const list = lists.get(target);
    const start = Number.isInteger(data.start) ? Math.max(0, Math.min(data.start, list.length)) : list.length;
    const removedCount = Number.isInteger(data.removedCount)
      ? Math.max(0, Math.min(data.removedCount, list.length - start))
      : 0;
    const inserted = Array.isArray(data.inserted) ? data.inserted : [];
    const removed = list.splice(start, removedCount, ...inserted);
    if (data.outcome === CANCELED_OUTCOME) {
      for (const message of removed) {
        if (message && message.id != null) canceled.add(String(message.id));
      }
    }
    for (const message of inserted) {
      if (message && message.id != null) canceled.delete(String(message.id));
    }
  }
  return canceled;
}

// Derive the latest real user question from a DSH session.
// The driver claims the current turn's input from its inbox before
// systemPrompt.assemble runs, and only appends the claimed message as a
// `user/message` event later in step(). The first turn therefore has no
// user/message event yet; its durable footprint is the agent/inbox/spliced
// insertion that queued the input. Read both, newest first, and skip inputs the
// driver discarded as canceled.
export function latestUserQuestion(session) {
  if (!session) return '';
  let events;
  try {
    if (typeof session.snapshotEvents === 'function') {
      const snapshot = session.snapshotEvents();
      if (Array.isArray(snapshot)) events = snapshot;
    }
  } catch { /* session view unavailable; fall back to derived messages */ }
  if (events) {
    const canceled = canceledInboxIds(events);
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (!event) continue;
      if (event.type === 'user/message') {
        const data = event.data || {};
        const text = realUserText({ role: 'user', content: data.content, source: data.source });
        if (text) return text;
        continue;
      }
      if (event.type === INBOX_SPLICE_EVENT) {
        const inserted = Array.isArray(event.data && event.data.inserted) ? event.data.inserted : [];
        for (let j = inserted.length - 1; j >= 0; j -= 1) {
          const message = inserted[j];
          if (message && message.id != null && canceled.has(String(message.id))) continue;
          const text = realUserText(message);
          if (text) return text;
        }
      }
    }
  }
  try {
    if (typeof session.deriveMessages === 'function') {
      const messages = session.deriveMessages();
      if (Array.isArray(messages)) {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const message = messages[i];
          if (!message || message.role !== 'user') continue;
          const text = textFromContent(message.content);
          if (text) return text;
        }
      }
    }
  } catch { /* ignore an unavailable derived view */ }
  return '';
}

// Resolve the question for one assembly: an explicit question (tests / other
// callers) wins; otherwise read the real Agent session of the assembling scope.
export function resolveQuestion(assembleContext) {
  if (!assembleContext || typeof assembleContext !== 'object') return '';
  if (typeof assembleContext.question === 'string' && assembleContext.question.trim()) {
    return assembleContext.question.trim();
  }
  const agent = assembleContext.agent && assembleContext.agent.session
    ? assembleContext.agent
    : (assembleContext.scope && assembleContext.scope.session ? assembleContext.scope : undefined);
  return latestUserQuestion(agent ? agent.session : undefined);
}

export function apply(ctx, config = {}) {
  const capacity = Number.isInteger(config.capacity) && config.capacity > 0 ? config.capacity : DEFAULT_CAPACITY;
  const maxSkillsInPrompt = Number.isInteger(config.maxSkillsInPrompt) && config.maxSkillsInPrompt > 0 ? config.maxSkillsInPrompt : 3;
  const library = new SkillLibrary({ capacity });

  // Seed with the paper's directed re-look skill if requested (default on).
  if (config.seedDirectedRelook !== false) {
    library.upsert({
      id: `${PREFIX}:directed-relook`,
      rule: 'For before/after questions, after localizing the event window, crop and re-read the ADJACENT window (preceding for before, following for after) rather than the event window itself.',
      trigger: {
        keywords: ['before', 'after', 'prior', 'following', 'preparation'],
        questionTypes: ['temporal-before', 'temporal-after'],
      },
      plan: [{ tool: 'crop_video', args: { from: '<adjacent-start>', to: '<adjacent-end>' } }],
      priority: 10,
    });
  }

  // Expose a service for other components / tests to manage the library.
  const service = {
    library,
    upsert: (skill) => library.upsert(skill),
    remove: (id) => library.remove(id),
    list: () => library.list(),
    match: (question, questionType) => library.match(question, questionType),
    render: (matches) => renderMatches(matches, maxSkillsInPrompt),
  };
  ctx.provide(PREFIX, service);

  // Dynamic context: recomputed on every assemble, reflecting current library state.
  ctx.systemPrompt.context({
    name: `${PREFIX}:skills`,
    order: 40,
    text: (assembleContext) => {
      const question = resolveQuestion(assembleContext);
      const questionType = inferQuestionType(question);
      const matches = library.match(question, questionType);
      if (matches.length === 0) {
        return 'No external skill matched this question; continue with the default coarse-to-fine tool discipline and do not invent an external tool plan.';
      }
      for (const match of matches) library.recordHit(match.id);
      return `Matched external skills (apply their tool plans):\n${renderMatches(matches, maxSkillsInPrompt)}`;
    },
  });
}