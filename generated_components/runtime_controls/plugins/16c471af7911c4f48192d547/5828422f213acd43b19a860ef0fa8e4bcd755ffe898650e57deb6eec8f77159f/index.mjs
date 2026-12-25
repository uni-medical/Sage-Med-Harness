// LOCKED: false
export const name = 'report-edit-dual-condition-gate';
export const inject = ['tools'];
export const EDIT_TOOL = 'medReportGateApplyEdit';
export const READ_TOOL = 'medReportGateReadReport';

export function parseToolArguments(raw) {
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      return null;
    } catch {
      return null;
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return null;
}

export function evaluateEditGate(input) {
  const args = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  if (!args) return { allowed: false, reason: 'medReportGate: missing edit request arguments' };
  const evidence = args.hasDiscrepancyEvidence;
  if (typeof evidence !== 'boolean') {
    return { allowed: false, reason: 'medReportGate: missing boolean hasDiscrepancyEvidence state' };
  }
  if (evidence !== true) {
    return { allowed: false, reason: 'medReportGate: no clear discrepancy evidence' };
  }
  const confidence = args.confidence;
  if (typeof confidence !== 'number' || confidence !== confidence || confidence === 1 / 0 || confidence === -1 / 0 || confidence < 0 || confidence > 1) {
    return { allowed: false, reason: 'medReportGate: confidence must be a finite number in [0,1]' };
  }
  if (confidence < 0.9) {
    return { allowed: false, reason: 'medReportGate: confidence below 0.9' };
  }
  return { allowed: true, reason: 'medReportGate: both conditions satisfied' };
}

export function applyReportEdit(state, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('medReportGate: invalid edit input');
  }
  if (typeof input.reportId !== 'string' || input.reportId.length === 0) {
    throw new Error('medReportGate: invalid reportId');
  }
  if (typeof input.aiGeneratedReport !== 'string') {
    throw new Error('medReportGate: invalid aiGeneratedReport');
  }
  if (typeof input.topKData !== 'string') {
    throw new Error('medReportGate: invalid topKData');
  }
  if (typeof input.modifiedReport !== 'string') {
    throw new Error('medReportGate: invalid modifiedReport');
  }
  const previousReport = state && typeof state.report === 'string' ? state.report : input.aiGeneratedReport;
  const revision = state && typeof state.revision === 'number' ? state.revision + 1 : 1;
  const nextState = {
    report: input.modifiedReport,
    topKData: input.topKData,
    revision
  };
  const event = {
    type: 'medReportGate:report-edit-applied',
    reportId: input.reportId,
    from: previousReport,
    to: nextState.report,
    revision
  };
  return { state: nextState, event };
}

export function apply(ctx, config = {}) {
  const stateByReport = new Map();

  ctx.tools.register({
    name: EDIT_TOOL,
    description: '提交 AI 生成报告的修改操作。宿主权限守卫仅在明确差异证据状态为 true 且置信度状态不低于 0.9 时放行；否则拦截并保持原报告。',
    parameters: {
      type: 'object',
      properties: {
        reportId: { type: 'string', description: '报告实例的唯一标识' },
        aiGeneratedReport: { type: 'string', description: '待修改的 AI 生成报告文本' },
        topKData: { type: 'string', description: '相关 top-k 检索数据文本' },
        hasDiscrepancyEvidence: { type: 'boolean', description: '运行时已确定的明确差异证据状态' },
        confidence: { type: 'number', description: '运行时已确定的置信度数值，范围 0 到 1，阈值 0.9' },
        modifiedReport: { type: 'string', description: '拟应用的新报告文本；仅在门控放行时写入报告状态' }
      },
      required: ['reportId', 'aiGeneratedReport', 'topKData', 'hasDiscrepancyEvidence', 'confidence', 'modifiedReport']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      const result = applyReportEdit(stateByReport.get(args.reportId) ?? null, args);
      stateByReport.set(args.reportId, result.state);
      return {
        allowed: true,
        reportId: args.reportId,
        report: result.state.report,
        event: result.event
      };
    }
  });

  ctx.tools.register({
    name: READ_TOOL,
    description: '读取报告修改门控内存中的当前报告状态，用于核验拦截或放行后的真实副作用。',
    parameters: {
      type: 'object',
      properties: {
        reportId: { type: 'string', description: '报告实例的唯一标识' }
      },
      required: ['reportId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      const existing = stateByReport.get(args.reportId);
      if (!existing) {
        return { found: false, reportId: args.reportId, report: null };
      }
      return {
        found: true,
        reportId: args.reportId,
        report: existing.report,
        topKData: existing.topKData,
        revision: existing.revision
      };
    }
  });

  const dispose = ctx.tools.guard((exec) => {
    try {
      if (!exec || exec.name !== EDIT_TOOL) return undefined;
      const args = parseToolArguments(exec.arguments);
      const decision = evaluateEditGate(args);
      return decision.allowed ? undefined : decision.reason;
    } catch (error) {
      return 'medReportGate: evaluation failed: ' + String(error?.message ?? error);
    }
  });

  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
    stateByReport.clear();
  });
}
