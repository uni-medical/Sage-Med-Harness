// LOCKED: false
export const name = 'stage-transition-gate';
export const inject = ['tools'];
export const stageGateToolName = 'stageGateSwitch';

function parseStageState(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (err) {
      throw new Error('[stage-transition-gate] state must be a valid JSON object string');
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('[stage-transition-gate] state must be an object');
  }
  const stageNames = value.stageNames;
  if (!Array.isArray(stageNames) || stageNames.length === 0) {
    throw new Error('[stage-transition-gate] state.stageNames must be a non-empty array');
  }
  const seen = new Set();
  const stageNamesCopy = [];
  for (const [i, stageName] of stageNames.entries()) {
    if (typeof stageName !== 'string' || stageName.trim().length === 0) {
      throw new Error(`[stage-transition-gate] state.stageNames[${i}] must be a non-empty string`);
    }
    if (seen.has(stageName)) {
      throw new Error(`[stage-transition-gate] state.stageNames[${i}] must be unique`);
    }
    seen.add(stageName);
    stageNamesCopy.push(stageName);
  }
  const stageIndex = value.stageIndex;
  if (!Number.isInteger(stageIndex) || stageIndex < 0 || stageIndex >= stageNamesCopy.length) {
    throw new Error('[stage-transition-gate] state.stageIndex must be an integer within stageNames');
  }
  return { stageNames: stageNamesCopy, stageIndex };
}

function validateJudgment(judgment) {
  if (!Number.isInteger(judgment) || (judgment !== 0 && judgment !== 1)) {
    throw new Error('[stage-transition-gate] judgment must be the integer 0 or 1');
  }
  return judgment;
}

export function evaluateStageGate(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('[stage-transition-gate] input must be an object');
  }
  const state = parseStageState(input.state);
  const judgment = validateJudgment(input.judgment);
  const gateEnabled = input.gateEnabled ?? true;
  if (typeof gateEnabled !== 'boolean') {
    throw new Error('[stage-transition-gate] gateEnabled must be a boolean');
  }
  const previousStageIndex = state.stageIndex;
  const hasNextStage = previousStageIndex + 1 < state.stageNames.length;
  let advanced = false;
  let outcome = 'held';
  if (!gateEnabled) {
    if (hasNextStage) {
      advanced = true;
      outcome = 'gate-disabled';
    } else {
      outcome = 'terminal-stage-unspecified';
    }
  } else if (judgment === 1) {
    if (hasNextStage) {
      advanced = true;
      outcome = 'advanced';
    } else {
      outcome = 'terminal-stage-unspecified';
    }
  }
  const stageIndex = advanced ? previousStageIndex + 1 : previousStageIndex;
  return {
    outcome,
    gateEnabled,
    judgment,
    advanced,
    previousStageIndex,
    stageIndex,
    stageName: state.stageNames[stageIndex],
    nextStageOpen: advanced,
    state: { stageNames: state.stageNames, stageIndex }
  };
}

export function apply(ctx, config = {}) {
  const gateEnabled = config?.gateEnabled ?? true;
  if (typeof gateEnabled !== 'boolean') {
    throw new Error('[stage-transition-gate] config.gateEnabled must be a boolean');
  }
  ctx.tools.register({
    name: stageGateToolName,
    description: '阶段推进门控：读取调用方提供的外部判定 J 为 0 或 1 与合成阶段状态。启用且 J=1 时只前移一级到下一阶段并开放该阶段；J=0 保持当前阶段且下一阶段关闭。停用（config.gateEnabled=false）时推进不受 J 约束。末阶段不自行推算终止规则。',
    parameters: {
      type: 'object',
      properties: {
        state: {
          type: ['object', 'string'],
          description: '合成会话阶段状态对象或 JSON 字符串，字段 stageNames 为非空唯一字符串数组，stageIndex 为 0 基当前阶段索引。'
        },
        judgment: {
          type: 'integer',
          enum: [0, 1],
          description: '调用方在外部生成的阶段判定 J(D_i,T_i)，只能为 0 或 1；本插件不计算也不解释其含义。'
        }
      },
      required: ['state', 'judgment']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, _exec) => {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('[stage-transition-gate] tool args must be an object');
      }
      return evaluateStageGate({
        state: args.state,
        judgment: args.judgment,
        gateEnabled
      });
    }
  });
}
