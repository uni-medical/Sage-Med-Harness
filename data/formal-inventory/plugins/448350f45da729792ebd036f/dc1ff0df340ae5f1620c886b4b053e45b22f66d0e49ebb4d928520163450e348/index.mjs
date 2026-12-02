// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'drugharness-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'drugharnessContextMemory';
const SECTION_NAME = `${PREFIX}:experience`;
const CONTEXT_NAME = `${PREFIX}:state`;
const SERVICE_KEY = `${PREFIX}Service`;

const EVIDENCE_KINDS = new Set(['observation', 'interpretation', 'evaluation']);
const CONDITION_OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'includes', 'exists']);

function fail(message) {
  throw new Error(`[${PREFIX}] ${message}`);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${field} must be a non-empty string`);
  }
  return value;
}

function requireArray(value, field) {
  if (!Array.isArray(value)) fail(`${field} must be an array`);
  return value;
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function normalizeTraceEntry(entry, index) {
  if (!isPlainObject(entry)) fail(`trace[${index}] must be an object`);
  const kind = entry.kind;
  if (!EVIDENCE_KINDS.has(kind)) {
    fail(`trace[${index}].kind must be one of ${[...EVIDENCE_KINDS].join(', ')}`);
  }
  const action = requireString(entry.action, `trace[${index}].action`);
  const content = entry.content === undefined ? null : entry.content;
  return { index, kind, action, content: cloneJson(content) };
}

export function createExperience(input) {
  if (!isPlainObject(input)) fail('experience input must be an object');
  const objective = requireString(input.objective, 'objective');
  const constraints = input.constraints === undefined ? [] : requireArray(input.constraints, 'constraints');
  for (const [i, c] of constraints.entries()) requireString(c, `constraints[${i}]`);
  const publicInputs = input.publicInputs === undefined ? {} : input.publicInputs;
  if (!isPlainObject(publicInputs)) fail('publicInputs must be an object');
  const trace = requireArray(input.trace === undefined ? [] : input.trace, 'trace').map(normalizeTraceEntry);
  const deliverable = input.deliverable === undefined ? null : cloneJson(input.deliverable);
  const feedback = input.feedback === undefined ? null : cloneJson(input.feedback);
  const skillVersionId = input.skillVersionId === undefined ? null : input.skillVersionId;
  if (skillVersionId !== null) requireString(skillVersionId, 'skillVersionId');
  return {
    id: typeof input.id === 'string' && input.id.trim() !== '' ? input.id : randomUUID(),
    objective,
    constraints: [...constraints],
    publicInputs: cloneJson(publicInputs),
    trace,
    deliverable,
    feedback,
    skillVersionId,
    recordedAt: typeof input.recordedAt === 'string' ? input.recordedAt : new Date().toISOString(),
  };
}

export function summarizeExperience(experience) {
  if (!isPlainObject(experience)) fail('experience must be an object');
  const trace = Array.isArray(experience.trace) ? experience.trace : [];
  const counts = { observation: 0, interpretation: 0, evaluation: 0 };
  for (const entry of trace) {
    if (entry && EVIDENCE_KINDS.has(entry.kind)) counts[entry.kind] += 1;
  }
  return {
    id: experience.id,
    objective: experience.objective,
    steps: trace.length,
    counts,
    hasDeliverable: experience.deliverable !== null && experience.deliverable !== undefined,
    hasFeedback: experience.feedback !== null && experience.feedback !== undefined,
    skillVersionId: experience.skillVersionId ?? null,
  };
}

export function createSkill(input) {
  if (!isPlainObject(input)) fail('skill input must be an object');
  const skillName = requireString(input.name, 'name');
  const description = requireString(input.description, 'description');
  const body = requireString(input.body, 'body');
  const conditions = input.conditions === undefined ? [] : requireArray(input.conditions, 'conditions');
  const normalizedConditions = conditions.map((c, i) => {
    if (!isPlainObject(c)) fail(`conditions[${i}] must be an object`);
    const key = requireString(c.key, `conditions[${i}].key`);
    const op = c.op === undefined ? 'exists' : c.op;
    if (!CONDITION_OPS.has(op)) fail(`conditions[${i}].op must be one of ${[...CONDITION_OPS].join(', ')}`);
    return { key, op, value: cloneJson(c.value), label: typeof c.label === 'string' ? c.label : key };
  });
  const resources = input.resources === undefined ? [] : requireArray(input.resources, 'resources');
  for (const [i, r] of resources.entries()) requireString(r, `resources[${i}]`);
  const recommendedAction = input.recommendedAction === undefined ? null : requireString(input.recommendedAction, 'recommendedAction');
  const limits = input.limits === undefined ? [] : requireArray(input.limits, 'limits');
  for (const [i, l] of limits.entries()) requireString(l, `limits[${i}]`);
  return {
    name: skillName,
    description,
    body,
    conditions: normalizedConditions,
    resources: [...resources],
    recommendedAction,
    limits: [...limits],
  };
}

export function createSkillLibrary() {
  const skills = new Map();
  const versions = new Map();
  let counter = 0;

  function publish(skillInput) {
    const skill = createSkill(skillInput);
    counter += 1;
    const versionId = `${skill.name}@${counter}`;
    const record = { versionId, skill, frozen: true, createdAt: new Date().toISOString() };
    versions.set(versionId, record);
    const list = skills.get(skill.name) ?? [];
    list.push(versionId);
    skills.set(skill.name, list);
    return versionId;
  }

  function get(versionId) {
    const record = versions.get(versionId);
    if (!record) fail(`unknown skill version: ${versionId}`);
    return record;
  }

  function listVersions(skillName) {
    if (skillName === undefined) return [...versions.keys()];
    return [...(skills.get(skillName) ?? [])];
  }

  function latest(skillName) {
    const list = skills.get(skillName);
    if (!list || list.length === 0) fail(`unknown skill: ${skillName}`);
    return list[list.length - 1];
  }

  return { publish, get, listVersions, latest };
}

function compareValues(actual, op, expected) {
  switch (op) {
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'eq':
      return actual === expected;
    case 'neq':
      return actual !== expected;
    case 'gt':
      return typeof actual === 'number' && typeof expected === 'number' && actual > expected;
    case 'gte':
      return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
    case 'lt':
      return typeof actual === 'number' && typeof expected === 'number' && actual < expected;
    case 'lte':
      return typeof actual === 'number' && typeof expected === 'number' && actual <= expected;
    case 'includes':
      if (Array.isArray(actual)) return actual.includes(expected);
      if (typeof actual === 'string' && typeof expected === 'string') return actual.includes(expected);
      return false;
    default:
      return false;
  }
}

export function assessCondition(condition, state) {
  if (!isPlainObject(condition)) fail('condition must be an object');
  const key = requireString(condition.key, 'condition.key');
  const op = condition.op === undefined ? 'exists' : condition.op;
  if (!CONDITION_OPS.has(op)) fail(`unsupported condition op: ${op}`);
  if (!isPlainObject(state)) fail('state must be an object');
  if (!Object.prototype.hasOwnProperty.call(state, key)) return 'unknown';
  const actual = state[key];
  if (actual === undefined || actual === null) return 'unknown';
  return compareValues(actual, op, condition.value) ? 'supported' : 'contradicted';
}

export function assessSkill(skill, state) {
  if (!isPlainObject(skill)) fail('skill must be an object');
  const conditions = Array.isArray(skill.conditions) ? skill.conditions : [];
  const results = conditions.map((c) => ({ key: c.key, label: c.label ?? c.key, assessment: assessCondition(c, state) }));
  let overall = 'supported';
  if (results.some((r) => r.assessment === 'contradicted')) overall = 'contradicted';
  else if (results.some((r) => r.assessment === 'unknown')) overall = 'unknown';
  if (results.length === 0) overall = 'supported';
  return {
    overall,
    conditions: results,
    recommendedAction: overall === 'supported' ? skill.recommendedAction ?? null : null,
    needsMoreInformation: overall === 'unknown',
  };
}

/**
 * Render the model-visible memory state.
 *
 * The skill listing deliberately exposes discovery metadata (name, revision
 * count, description) but not the frozen version id: the binding is task state,
 * so an unbound historical revision must not be mistaken for the frozen block.
 */
export function renderStateText(state) {
  if (!isPlainObject(state)) fail('state must be an object');
  const lines = [];
  lines.push('## Scientific experience and skill memory');
  lines.push(`Experiences recorded: ${state.experiences.length}`);
  for (const summary of state.experiences.slice(-5)) {
    lines.push(`- ${summary.id}: ${summary.objective} (steps=${summary.steps}, obs=${summary.counts.observation}, interp=${summary.counts.interpretation}, eval=${summary.counts.evaluation}, deliverable=${summary.hasDeliverable}, feedback=${summary.hasFeedback})`);
  }
  lines.push(`Skill versions available: ${state.skillVersions.length}`);
  const byName = new Map();
  for (const version of state.skillVersions) {
    const entry = byName.get(version.name) ?? { description: version.description, revisions: 0 };
    entry.description = version.description;
    entry.revisions += 1;
    byName.set(version.name, entry);
  }
  for (const [skillName, entry] of [...byName].slice(-5)) {
    lines.push(`- ${skillName} (${entry.revisions} revision${entry.revisions === 1 ? '' : 's'}) — ${entry.description}`);
  }
  if (state.boundSkillVersionId) {
    const bound = state.boundSkill;
    lines.push(`Bound skill version (frozen for this task): ${state.boundSkillVersionId}`);
    if (bound) {
      lines.push(`  name: ${bound.name}`);
      lines.push(`  body: ${bound.body}`);
      if (bound.recommendedAction) lines.push(`  recommended action: ${bound.recommendedAction}`);
      if (bound.limits.length > 0) lines.push(`  limits: ${bound.limits.join('; ')}`);
      if (bound.resources.length > 0) lines.push(`  resources: ${bound.resources.join(', ')}`);
    }
  } else {
    lines.push('Bound skill version: none');
  }
  if (state.assessment) {
    lines.push(`Condition assessment: ${state.assessment.overall}`);
    for (const c of state.assessment.conditions) {
      lines.push(`  - ${c.label}: ${c.assessment}`);
    }
    if (state.assessment.overall === 'supported' && state.assessment.recommendedAction) {
      lines.push(`  recommendation applies: ${state.assessment.recommendedAction}`);
    } else if (state.assessment.overall === 'contradicted') {
      lines.push('  recommendation does not apply; use other grounds for action');
    } else if (state.assessment.overall === 'unknown') {
      lines.push('  critical condition unknown; decide whether more information is needed');
    }
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') fail('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    fail('ctx.systemPrompt.section is required');
  }
  const maxExperiences = Number.isInteger(config.maxExperiences) && config.maxExperiences > 0 ? config.maxExperiences : 200;

  const experiences = [];
  const library = createSkillLibrary();
  let boundSkillVersionId = null;
  let visibleState = {};
  let assessment = null;

  function currentState() {
    const bound = boundSkillVersionId ? library.get(boundSkillVersionId) : null;
    return {
      experiences: experiences.map(summarizeExperience),
      skillVersions: library.listVersions().map((versionId) => {
        const record = library.get(versionId);
        return { versionId, name: record.skill.name, description: record.skill.description };
      }),
      boundSkillVersionId,
      boundSkill: bound ? cloneJson(bound.skill) : null,
      assessment: assessment ? cloneJson(assessment) : null,
    };
  }

  function findExperience(id) {
    const found = experiences.find((e) => e.id === id);
    if (!found) fail(`unknown experience: ${id}`);
    return found;
  }

  const service = {
    recordExperience(input) {
      const experience = createExperience(input);
      experiences.push(experience);
      while (experiences.length > maxExperiences) experiences.shift();
      return experience.id;
    },
    listExperiences() {
      return experiences.map(summarizeExperience);
    },
    getExperience(id) {
      return cloneJson(findExperience(id));
    },
    summarize(id) {
      return summarizeExperience(findExperience(id));
    },
    publishSkill(input) {
      return library.publish(input);
    },
    listSkillVersions(skillName) {
      return library.listVersions(skillName);
    },
    getSkillVersion(versionId) {
      return cloneJson(library.get(versionId));
    },
    bindSkillVersion(versionId) {
      library.get(versionId);
      boundSkillVersionId = versionId;
      assessment = null;
      return boundSkillVersionId;
    },
    boundSkillVersion() {
      return boundSkillVersionId;
    },
    updateVisibleState(patch) {
      if (!isPlainObject(patch)) fail('visible state patch must be an object');
      const next = { ...visibleState };
      for (const key of Object.keys(patch)) {
        const value = cloneJson(patch[key]);
        if (value === undefined) delete next[key];
        else next[key] = value;
      }
      visibleState = next;
      return cloneJson(visibleState);
    },
    visibleState() {
      return cloneJson(visibleState);
    },
    assessBoundSkill() {
      if (!boundSkillVersionId) fail('no skill version bound to this task');
      const record = library.get(boundSkillVersionId);
      assessment = assessSkill(record.skill, visibleState);
      return cloneJson(assessment);
    },
    currentAssessment() {
      return assessment ? cloneJson(assessment) : null;
    },
    snapshot() {
      return currentState();
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: 'Scientific memory is available. Record each task as an experience with an ordered trace whose entries are tagged observation, interpretation, or evaluation; bind exactly one skill version per task and keep it frozen; assess the bound skill conditions against the visible state before acting on its recommendation.',
  });

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    text: () => renderStateText(currentState()),
  });

  return service;
}

export default { name, inject, apply };