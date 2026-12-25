// LOCKED: false
export const name = 'precheck-constrained-routing';
export const inject = ['tools'];
export const toolName = 'pcr_route_skill';

const DATA_REGIMES = ['paired', 'unpaired', 'few-shot'];
const PRECHECK_FIELDS = ['passed', 'subjectMatchedSourceTargetScansAvailable', 'subjectLevelCorrespondenceRequired', 'fewShotOrLimitedData', 'trainingDataAvailable'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBoolean(value) {
  return typeof value === 'boolean';
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateSkill(skill) {
  if (!isObject(skill)) return { ok: false, message: 'registry.skills 的每一项必须是对象' };
  if (!isNonEmptyString(skill.name)) return { ok: false, message: 'registry.skills[].name 必须是非空字符串' };
  if (!isNonEmptyString(skill.toolName)) return { ok: false, message: 'registry.skills[].toolName 必须是非空字符串' };
  if (!Array.isArray(skill.supportedDataRegimes) || skill.supportedDataRegimes.length === 0) return { ok: false, message: 'registry.skills[].supportedDataRegimes 必须是非空数组' };
  for (const regim of skill.supportedDataRegimes) {
    if (!DATA_REGIMES.includes(regim)) return { ok: false, message: `registry.skills[].supportedDataRegimes 含未知范式：${String(regim)}` };
  }
  if (!isBoolean(skill.requiresSubjectMatchedSourceTarget)) return { ok: false, message: 'registry.skills[].requiresSubjectMatchedSourceTarget 必须为布尔值' };
  if (!isBoolean(skill.requiresSubjectLevelCorrespondence)) return { ok: false, message: 'registry.skills[].requiresSubjectLevelCorrespondence 必须为布尔值' };
  if (!isBoolean(skill.requiresTrainingData)) return { ok: false, message: 'registry.skills[].requiresTrainingData 必须为布尔值' };
  return { ok: true, message: null };
}

function routeFailure(reason, diagnostic, unmetRequirements = []) {
  return { ok: false, route: null, reason, diagnostic, unmetRequirements };
}

export function selectSkillRoute(input) {
  if (!isObject(input)) return routeFailure('invalid_input', '路由输入必须是对象');
  const task = input.task;
  const precheck = input.precheck;
  const registry = input.registry;
  if (!isObject(task)) return routeFailure('invalid_input', 'task 必须是对象');
  if (!DATA_REGIMES.includes(task.dataRegime)) return routeFailure('invalid_input', 'task.dataRegime 必须是 paired、unpaired 或 few-shot');
  if (task.id !== undefined && typeof task.id !== 'string') return routeFailure('invalid_input', 'task.id 如果提供则必须是字符串');
  if (!isObject(precheck)) return routeFailure('invalid_input', 'precheck 必须是对象');
  for (const field of PRECHECK_FIELDS) {
    if (!isBoolean(precheck[field])) return routeFailure('invalid_input', `precheck.${field} 必须为布尔值`);
  }
  if (!isObject(registry) || !Array.isArray(registry.skills) || registry.skills.length === 0) return routeFailure('invalid_input', 'registry.skills 必须是非空数组');
  for (const skill of registry.skills) {
    const checked = validateSkill(skill);
    if (!checked.ok) return routeFailure('invalid_input', checked.message);
  }
  if (precheck.passed !== true) return routeFailure('precheck_not_passed', '预检未通过，不得进入技能选择与调用');
  const fewShotScenario = task.dataRegime === 'few-shot' || precheck.fewShotOrLimitedData === true;
  const candidates = [];
  const unmet = [];
  for (const skill of registry.skills) {
    const reasons = [];
    if (!skill.supportedDataRegimes.includes(task.dataRegime)) reasons.push('data_regime_not_supported');
    if (fewShotScenario && skill.requiresTrainingData) reasons.push('training_dependent_in_few_shot');
    if (!precheck.trainingDataAvailable && skill.requiresTrainingData) reasons.push('training_data_unavailable');
    if (skill.requiresSubjectMatchedSourceTarget && !precheck.subjectMatchedSourceTargetScansAvailable) reasons.push('subject_matched_source_target_scans_unavailable');
    if (skill.requiresSubjectLevelCorrespondence && !precheck.subjectMatchedSourceTargetScansAvailable) reasons.push('subject_level_correspondence_unavailable');
    if (precheck.subjectLevelCorrespondenceRequired && !skill.requiresSubjectLevelCorrespondence) reasons.push('subject_level_correspondence_not_supported');
    if (reasons.length === 0) candidates.push(skill);
    else unmet.push({ skill: skill.name, reasons });
  }
  if (candidates.length === 0) return routeFailure('no_eligible_skill', '没有满足预检状态与注册要求的技能', unmet);
  if (candidates.length > 1) return routeFailure('ambiguous_skill_candidates', `多个技能同时满足约束：${candidates.map((skill) => skill.name).join(', ')}`, candidates.map((skill) => ({ skill: skill.name, reasons: [] })));
  const chosen = candidates[0];
  const route = {
    type: 'skill-route',
    taskId: isNonEmptyString(task.id) ? task.id : null,
    skillName: chosen.name,
    toolName: chosen.toolName,
    dataRegime: task.dataRegime,
    requirements: {
      requiresSubjectMatchedSourceTarget: chosen.requiresSubjectMatchedSourceTarget,
      requiresSubjectLevelCorrespondence: chosen.requiresSubjectLevelCorrespondence,
      requiresTrainingData: chosen.requiresTrainingData
    }
  };
  return { ok: true, route, reason: null, diagnostic: null, unmetRequirements: [] };
}

export async function runSkillRoute(input, invokSkill) {
  const selection = selectSkillRoute(input);
  if (!selection.ok) {
    return { constrained: true, routed: false, invoked: false, route: null, observation: null, reason: selection.reason, diagnostic: selection.diagnostic, unmetRequirements: selection.unmetRequirements };
  }
  const route = selection.route;
  let invResult;
  try {
    invResult = await invokSkill({ toolName: route.toolName, arguments: { task: input.task, precheck: input.precheck } });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    return { constrained: true, routed: true, invoked: false, route, observation: null, reason: 'skill_invocation_failed', diagnostic: `技能调用异常：${message}`, unmetRequirements: [] };
  }
  if (!invResult || invResult.isError === true) {
    const message = invResult && invResult.error && invResult.error.message ? invResult.error.message : '技能执行接口返回错误';
    return { constrained: true, routed: true, invoked: false, route, observation: null, reason: 'skill_invocation_failed', diagnostic: `技能调用失败：${message}`, unmetRequirements: [] };
  }
  const observation = {
    type: 'structured-observation',
    observationOf: 'skill-invocation',
    skillName: route.skillName,
    toolName: route.toolName,
    taskId: route.taskId,
    result: invResult.value === undefined ? null : invResult.value
  };
  return { constrained: true, routed: true, invoked: true, route, observation, reason: null, diagnostic: null, unmetRequirements: [] };
}

export function apply(ctx, config = {}) {
  if (config?.enabled === false) return;
  ctx.tools.register({
    name: toolName,
    description: '在合成预检放行后，按预检状态与注册技能要求选择并调用已注册技能，返回技能路由与结构化观察。',
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            dataRegime: { type: 'string', enum: DATA_REGIMES },
            targetDomain: { type: 'string' },
            inputLevel: { type: 'string' },
            requestedOutputs: { type: 'array', items: { type: 'string' } },
            constraints: { type: 'object' }
          },
          required: ['dataRegime']
        },
        precheck: {
          type: 'object',
          properties: {
            passed: { type: 'boolean' },
            subjectMatchedSourceTargetScansAvailable: { type: 'boolean' },
            subjectLevelCorrespondenceRequired: { type: 'boolean' },
            fewShotOrLimitedData: { type: 'boolean' },
            trainingDataAvailable: { type: 'boolean' }
          },
          required: ['passed', 'subjectMatchedSourceTargetScansAvailable', 'subjectLevelCorrespondenceRequired', 'fewShotOrLimitedData', 'trainingDataAvailable']
        },
        registry: {
          type: 'object',
          properties: {
            skills: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  toolName: { type: 'string' },
                  supportedDataRegimes: { type: 'array', items: { type: 'string', enum: DATA_REGIMES } },
                  requiresSubjectMatchedSourceTarget: { type: 'boolean' },
                  requiresSubjectLevelCorrespondence: { type: 'boolean' },
                  requiresTrainingData: { type: 'boolean' },
                  parametersSchema: { type: 'object' },
                  expectedOutputs: { type: 'array', items: { type: 'string' } }
                },
                required: ['name', 'toolName', 'supportedDataRegimes', 'requiresSubjectMatchedSourceTarget', 'requiresSubjectLevelCorrespondence', 'requiresTrainingData']
              }
            }
          },
          required: ['skills']
        }
      },
      required: ['task', 'precheck', 'registry']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      return await runSkillRoute(args, async (call) => {
        const callId = globalThis.crypto.randomUUID();
        try {
          const batch = await ctx.tools.execute({
            calls: [{ type: 'tool-call', id: callId, name: call.toolName, arguments: JSON.stringify(call.arguments) }],
            ...(exec?.agent ? { agent: exec.agent } : {}),
            signal: exec.signal
          });
          const hit = Array.isArray(batch?.results) ? batch.results.find((item) => item.callId === callId) : undefined;
          if (!hit) return { isError: true, error: { message: '技能执行接口未返回对应结果' } };
          return hit.result;
        } catch (error) {
          const message = error && error.message ? error.message : String(error);
          return { isError: true, error: { message } };
        }
      });
    }
  });
}
