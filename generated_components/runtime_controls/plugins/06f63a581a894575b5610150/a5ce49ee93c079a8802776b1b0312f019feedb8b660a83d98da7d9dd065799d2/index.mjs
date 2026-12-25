// LOCKED: false
export const name = 'qc-iteration-termination-guards';
export const inject = ['tools'];
export const toolName = 'qc_iteration_termination_guard';

export function evaluateTermination(state, options = {}) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('invalid state: object required');
  }
  const { qcPassed, missingFields, currentRound, maxRounds } = state;
  if (typeof qcPassed !== 'boolean') {
    throw new TypeError('missing or invalid input: qcPassed (boolean required)');
  }
  if (!Array.isArray(missingFields)) {
    throw new TypeError('missing or invalid input: missingFields (array required)');
  }
  for (const field of missingFields) {
    if (field === null || typeof field !== 'object' || Array.isArray(field)) {
      throw new TypeError('invalid input: each item of missingFields must be an object');
    }
    if (field.category !== 'image_related' && field.category !== 'admin_required') {
      throw new TypeError('invalid input: missingFields[].category must be image_related or admin_required');
    }
  }
  if (typeof currentRound !== 'number' || !Number.isInteger(currentRound)) {
    throw new TypeError('missing or invalid input: currentRound (integer required)');
  }
  if (currentRound < 1) {
    throw new RangeError('invalid input: currentRound must be >= 1');
  }
  if (typeof maxRounds !== 'number' || !Number.isInteger(maxRounds)) {
    throw new TypeError('missing or invalid input: maxRounds (positive integer T required; no default)');
  }
  if (maxRounds < 1) {
    throw new RangeError('invalid input: maxRounds must be >= 1');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('invalid options: object required');
  }
  const enable = options.enable === undefined ? true : options.enable;
  if (typeof enable !== 'boolean') {
    throw new TypeError('invalid options.enable: boolean required');
  }
  if (!enable) {
    return { terminate: false, disabled: true, reasons: [] };
  }
  const reasons = [];
  if (qcPassed) {
    reasons.push('qc_passed');
  }
  if (!missingFields.some((field) => field.category === 'image_related')) {
    reasons.push('all_missing_non_image_evidenceable');
  }
  if (currentRound >= maxRounds) {
    reasons.push('round_budget_reached');
  }
  return { terminate: reasons.length > 0, disabled: false, reasons };
}

export function apply(ctx, config = {}) {
  const enable = config?.enable !== false;
  const terminatedSessions = new Set();
  const sessionIdOf = (exec) => {
    const id = exec?.agent?.id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  };
  ctx.tools.register({
    name: toolName,
    description: 'QC 循环出口守卫：在每轮 QC 结果产出后、Tool-2 检索前调用。输入 qcPassed、missingFields 分类、currentRound 和宿主显式预算 maxRounds(T)，返回 terminate 与满足的 reasons。调用方必须按 terminate 阻断后续检索、证据生成和报告修订。',
    parameters: {
      type: 'object',
      properties: {
        qcPassed: {
          type: 'boolean',
          description: 'QC 判定报告是否满足全部质量准则'
        },
        missingFields: {
          type: 'array',
          description: '剩余缺失字段及其分类',
          items: {
            type: 'object',
            properties: {
              category: {
                type: 'string',
                enum: ['image_related', 'admin_required']
              }
            },
            required: ['category']
          }
        },
        currentRound: {
          type: 'integer',
          minimum: 1,
          description: '当前 QC 轮次'
        },
        maxRounds: {
          type: 'integer',
          minimum: 1,
          description: '运行配置显式提供的最大轮数 T，无默认值'
        },
        currentReport: {
          description: '可选当前报告；提供时原样回传，不生成或修改'
        }
      },
      required: ['qcPassed', 'missingFields', 'currentRound', 'maxRounds']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const decision = evaluateTermination(args, { enable });
      const sid = sessionIdOf(exec);
      if (sid !== null) {
        if (decision.terminate) {
          terminatedSessions.add(sid);
        } else {
          terminatedSessions.delete(sid);
        }
      }
      if (args.currentReport !== undefined) {
        return { ...decision, report: args.currentReport };
      }
      return decision;
    }
  });

  ctx.effect(() => ctx.tools.guard((exec) => {
    if (!exec || typeof exec !== 'object') {
      return undefined;
    }
    if (exec.name === toolName) {
      return undefined;
    }
    const sid = sessionIdOf(exec);
    if (sid !== null && terminatedSessions.has(sid)) {
      return 'QC loop terminated: subsequent retrieval, evidence generation, and revision are blocked';
    }
    return undefined;
  }));

  ctx.on('session/event', (session, event) => {
    if (!session?.id || !event) {
      return;
    }
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      terminatedSessions.delete(session.id);
    }
  }, { global: true });

  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent;
    if (agent?.id) {
      terminatedSessions.delete(agent.id);
    }
  }, { global: true });
}
