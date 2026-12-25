// LOCKED: false
export const name = 'preactivation-disclosure-gate';
export const inject = ['tools'];
export const prepareToolName = 'preactivation_gate_prepare';
export const confirmToolName = 'preactivation_gate_confirm';
export const activateToolName = 'preactivation_gate_activate';
function nextId(prefix) {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}
function makeOutput() {
  return {
    schema: {},
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
  };
}
function readArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {}
  }
  return null;
}
function validateStringList(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const list = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) throw new Error(`${label} must contain non-empty strings`);
    list.push(item);
  }
  return list;
}
function validateRiskPatterns(riskPatterns) {
  if (!Array.isArray(riskPatterns) || riskPatterns.length === 0) throw new Error('riskPatterns must be a non-empty array');
  const ids = new Set();
  const patterns = [];
  for (const pattern of riskPatterns) {
    if (!pattern || typeof pattern !== 'object' || Array.isArray(pattern)) throw new Error('invalid risk pattern');
    if (typeof pattern.id !== 'string' || pattern.id.length === 0) throw new Error('risk pattern id is required');
    if (typeof pattern.token !== 'string' || pattern.token.length === 0) throw new Error('risk pattern token is required');
    if (typeof pattern.risk !== 'string' || pattern.risk.length === 0) throw new Error('risk pattern risk is required');
    if (ids.has(pattern.id)) throw new Error('duplicate risk pattern id');
    ids.add(pattern.id);
    patterns.push({ id: pattern.id, token: pattern.token, risk: pattern.risk });
  }
  return patterns;
}
export function analyzeStaticRisks(moduleSource, riskPatterns) {
  if (typeof moduleSource !== 'string' || moduleSource.length === 0) throw new Error('moduleSource must be a non-empty string');
  const patterns = validateRiskPatterns(riskPatterns);
  const scannedPatternIds = [];
  const potentialRisks = [];
  for (const pattern of patterns) {
    scannedPatternIds.push(pattern.id);
    if (moduleSource.includes(pattern.token)) potentialRisks.push({ patternId: pattern.id, risk: pattern.risk, matchedToken: pattern.token });
  }
  return { scannedPatternIds, potentialRisks };
}
export function buildDisclosureReport(input) {
  const value = input ?? {};
  const { featureId, reportId, moduleSource, dataAccessScope, affectedWorkflows, communicationInterfaces, riskPatterns } = value;
  if (typeof featureId !== 'string' || featureId.length === 0) throw new Error('featureId is required');
  if (typeof reportId !== 'string' || reportId.length === 0) throw new Error('reportId is required');
  const dataScope = validateStringList(dataAccessScope, 'dataAccessScope');
  const workflows = validateStringList(affectedWorkflows, 'affectedWorkflows');
  const interfaces = validateStringList(communicationInterfaces, 'communicationInterfaces');
  const analysis = analyzeStaticRisks(moduleSource, riskPatterns);
  return {
    reportId,
    featureId,
    dataAccessScope: dataScope,
    affectedWorkflows: workflows,
    communicationInterfaces: interfaces,
    potentialRisks: analysis.potentialRisks,
    staticAnalysis: {
      patternCount: analysis.scannedPatternIds.length,
      scannedPatternIds: analysis.scannedPatternIds,
      matchedPatternCount: analysis.potentialRisks.length
    }
  };
}
export function evaluateConfirmation(record, reportId, confirmed) {
  if (!record || !record.report) return { confirmed: false, confirmation: null, reason: 'no_disclosure_report' };
  if (confirmed !== true) return { confirmed: false, confirmation: null, reason: 'explicit_confirmation_required' };
  if (typeof reportId !== 'string' || reportId !== record.report.reportId) return { confirmed: false, confirmation: null, reason: 'confirmation_report_mismatch' };
  return { confirmed: true, confirmation: { reportId, confirmed: true }, reason: null };
}
export function evaluateActivationGate(input) {
  const { gateEnabled = true, feature } = input ?? {};
  if (gateEnabled === false) return { allowed: true, state: 'allowed', reason: null };
  if (!feature || !feature.report) return { allowed: false, state: 'blocked', reason: 'no_disclosure_report' };
  if (!feature.confirmation || feature.confirmation.confirmed !== true) return { allowed: false, state: 'blocked', reason: 'no_explicit_confirmation' };
  if (feature.confirmation.reportId !== feature.report.reportId) return { allowed: false, state: 'blocked', reason: 'confirmation_report_mismatch' };
  return { allowed: true, state: 'allowed', reason: null };
}
export function apply(ctx, config = {}) {
  if (!ctx || !ctx.tools) return;
  const gateEnabled = config?.gateEnabled !== false;
  const records = new Map();
  ctx.tools.register({
    name: prepareToolName,
    description: 'Generate a structured preactivation disclosure report for a synthetic new function from supplied scopes, workflows, interfaces and risk patterns.',
    parameters: {
      type: 'object',
      properties: {
        featureId: { type: 'string', minLength: 1 },
        moduleSource: { type: 'string', minLength: 1 },
        dataAccessScope: { type: 'array', items: { type: 'string' } },
        affectedWorkflows: { type: 'array', items: { type: 'string' } },
        communicationInterfaces: { type: 'array', items: { type: 'string' } },
        riskPatterns: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1 },
              token: { type: 'string', minLength: 1 },
              risk: { type: 'string', minLength: 1 }
            },
            required: ['id', 'token', 'risk']
          }
        }
      },
      required: ['featureId', 'moduleSource', 'dataAccessScope', 'affectedWorkflows', 'communicationInterfaces', 'riskPatterns']
    },
    output: makeOutput(),
    execute: async (args) => {
      const report = buildDisclosureReport({
        featureId: args.featureId,
        reportId: nextId('report'),
        moduleSource: args.moduleSource,
        dataAccessScope: args.dataAccessScope,
        affectedWorkflows: args.affectedWorkflows,
        communicationInterfaces: args.communicationInterfaces,
        riskPatterns: args.riskPatterns
      });
      records.set(args.featureId, { featureId: args.featureId, report, confirmation: null, activated: false });
      return { report, activationGateState: 'blocked' };
    }
  });
  ctx.tools.register({
    name: confirmToolName,
    description: 'Record an explicit acknowledgment for one preactivation disclosure report.',
    parameters: {
      type: 'object',
      properties: {
        featureId: { type: 'string', minLength: 1 },
        reportId: { type: 'string', minLength: 1 },
        confirmed: { type: 'boolean' }
      },
      required: ['featureId', 'reportId', 'confirmed']
    },
    output: makeOutput(),
    execute: async (args) => {
      const record = records.get(args.featureId);
      const checked = evaluateConfirmation(record, args.reportId, args.confirmed);
      if (!checked.confirmed) {
        const decision = evaluateActivationGate({ gateEnabled, feature: record });
        return { featureId: args.featureId, confirmed: false, activationGateState: decision.state, reason: checked.reason };
      }
      record.confirmation = checked.confirmation;
      const decision = evaluateActivationGate({ gateEnabled, feature: record });
      return { featureId: args.featureId, reportId: args.reportId, confirmed: true, activationGateState: decision.state };
    }
  });
  ctx.tools.register({
    name: activateToolName,
    description: 'Allow activation of a prepared synthetic new function after the preactivation disclosure gate allows it.',
    parameters: {
      type: 'object',
      properties: {
        featureId: { type: 'string', minLength: 1 }
      },
      required: ['featureId']
    },
    output: makeOutput(),
    execute: async (args) => {
      const record = records.get(args.featureId);
      if (!record) return { featureId: args.featureId, activated: false, activationGateState: 'blocked', reason: 'no_disclosure_report' };
      const decision = evaluateActivationGate({ gateEnabled, feature: record });
      if (!decision.allowed) return { featureId: args.featureId, activated: false, activationGateState: decision.state, reason: decision.reason };
      record.activated = true;
      return { featureId: args.featureId, reportId: record.report.reportId, activated: true, activationGateState: decision.state };
    }
  });
  const dispose = ctx.tools.guard((exec) => {
    if (!gateEnabled) return undefined;
    if (!exec || exec.name !== activateToolName) return undefined;
    const raw = readArguments(exec.arguments);
    const featureId = raw && raw.featureId;
    if (typeof featureId !== 'string' || featureId.length === 0) return 'preactivation disclosure gate: missing featureId';
    const record = records.get(featureId);
    const decision = evaluateActivationGate({ gateEnabled, feature: record });
    if (decision.allowed) return undefined;
    return `preactivation disclosure gate: ${decision.reason}`;
  });
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof dispose === 'function') dispose();
    });
  }
}
