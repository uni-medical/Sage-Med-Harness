// LOCKED: false
export const name = 'record-review-relevance-filter';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_SESSION_KEY = '__default__';
const PROMPT_PREFIX = 'recordReviewRelevanceFilter:diagnosisInput';
const defaultCorrelationThreshold = 0.1;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function normalizeRecordReviewCase(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('caseState must be an object');
  }
  if (raw.caseId !== undefined && (typeof raw.caseId !== 'string' || raw.caseId.length === 0)) {
    throw new Error('caseState.caseId must be a non-empty string when provided');
  }
  const report = raw.radiologyReport;
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error('caseState.radiologyReport must be an object');
  }
  if (typeof report.text !== 'string') {
    throw new Error('caseState.radiologyReport.text must be a string');
  }
  if (!Array.isArray(report.features) || report.features.length === 0) {
    throw new Error('caseState.radiologyReport.features must be a non-empty array');
  }
  const features = report.features.map((feature, index) => {
    if (!feature || typeof feature !== 'object' || Array.isArray(feature)) {
      throw new Error(`caseState.radiologyReport.features[${index}] must be an object`);
    }
    if (typeof feature.id !== 'string' || feature.id.length === 0) {
      throw new Error(`caseState.radiologyReport.features[${index}].id must be a non-empty string`);
    }
    if (typeof feature.text !== 'string') {
      throw new Error(`caseState.radiologyReport.features[${index}].text must be a string`);
    }
    return { id: feature.id, text: feature.text };
  });
  if (!Array.isArray(raw.medicalHistory)) {
    throw new Error('caseState.medicalHistory must be an array');
  }
  const medicalHistory = raw.medicalHistory.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`caseState.medicalHistory[${index}] must be an object`);
    }
    if (typeof item.id !== 'string' || item.id.length === 0) {
      throw new Error(`caseState.medicalHistory[${index}].id must be a non-empty string`);
    }
    if (typeof item.text !== 'string') {
      throw new Error(`caseState.medicalHistory[${index}].text must be a string`);
    }
    return { id: item.id, text: item.text };
  });
  const matrix = raw.corrMatrix;
  if (!Array.isArray(matrix)) {
    throw new Error('caseState.corrMatrix must be an array');
  }
  if (matrix.length !== medicalHistory.length) {
    throw new Error('caseState.corrMatrix row count must equal medicalHistory length');
  }
  const corrRows = matrix.map((row, rowIndex) => {
    if (!Array.isArray(row) || row.length !== features.length) {
      throw new Error(`caseState.corrMatrix[${rowIndex}] must have one coefficient per radiology feature`);
    }
    return row.map((value, colIndex) => {
      if (!isFiniteNumber(value)) {
        throw new Error(`caseState.corrMatrix[${rowIndex}][${colIndex}] must be a finite number`);
      }
      return value;
    });
  });
  const threshold = raw.threshold === undefined ? defaultCorrelationThreshold : raw.threshold;
  if (!isFiniteNumber(threshold)) {
    throw new Error('caseState.threshold must be a finite number when provided');
  }
  const normalized = {
    radiologyReport: { text: report.text, features },
    medicalHistory,
    corrMatrix: corrRows,
    threshold
  };
  if (raw.caseId !== undefined) {
    normalized.caseId = raw.caseId;
  }
  return normalized;
}

export function deriveHistoryCorrelation(row) {
  if (!Array.isArray(row) || row.length === 0) {
    throw new Error('correlation row must be a non-empty array');
  }
  let maximum = row[0];
  if (!isFiniteNumber(maximum)) {
    throw new Error('correlation row values must be finite numbers');
  }
  for (let index = 1; index < row.length; index += 1) {
    const value = row[index];
    if (!isFiniteNumber(value)) {
      throw new Error('correlation row values must be finite numbers');
    }
    if (value > maximum) {
      maximum = value;
    }
  }
  return maximum;
}

export function filterRecordReviewCase(caseState, options = {}) {
  const filterEnabled = options?.filterEnabled === undefined ? true : options.filterEnabled;
  if (typeof filterEnabled !== 'boolean') {
    throw new Error('filterEnabled must be a boolean');
  }
  const normalized = normalizeRecordReviewCase(caseState);
  const kept = [];
  const removed = [];
  const correlations = [];
  normalized.medicalHistory.forEach((item, index) => {
    const coefficient = deriveHistoryCorrelation(normalized.corrMatrix[index]);
    correlations.push({ id: item.id, coefficient });
    if (filterEnabled && coefficient < normalized.threshold) {
      removed.push(item.id);
    } else {
      kept.push(item);
    }
  });
  const filteredCaseState = {
    radiologyReport: {
      text: normalized.radiologyReport.text,
      features: normalized.radiologyReport.features.map((feature) => ({ id: feature.id, text: feature.text }))
    },
    medicalHistory: kept.map((item) => ({ id: item.id, text: item.text }))
  };
  if (normalized.caseId !== undefined) {
    filteredCaseState.caseId = normalized.caseId;
  }
  return {
    caseId: normalized.caseId ?? null,
    filterEnabled,
    threshold: normalized.threshold,
    filteredCaseState,
    removedHistoryIds: removed,
    historyCorrelations: correlations
  };
}

export function formatDiagnosisInput(filteredCaseState) {
  if (!filteredCaseState || typeof filteredCaseState !== 'object' || Array.isArray(filteredCaseState)) {
    throw new Error('filteredCaseState must be an object');
  }
  const input = {
    radiologyReport: filteredCaseState.radiologyReport,
    medicalHistory: filteredCaseState.medicalHistory
  };
  if (filteredCaseState.caseId !== undefined) {
    input.caseId = filteredCaseState.caseId;
  }
  return `${PROMPT_PREFIX}\n${JSON.stringify(input)}`;
}

function resolveSessionKey(holder) {
  const session = holder?.agent?.session ?? holder?.session;
  const id = typeof session === 'string' ? session : session?.id ?? session?.sessionId;
  if (typeof id === 'string' && id.length > 0) {
    return id;
  }
  const direct = holder?.sessionId ?? holder?.agent?.sessionId;
  if (typeof direct === 'string' && direct.length > 0) {
    return direct;
  }
  return DEFAULT_SESSION_KEY;
}

export function apply(ctx, config = {}) {
  const configEnabled = config?.filterEnabled === undefined ? true : config.filterEnabled;
  if (typeof configEnabled !== 'boolean') {
    throw new Error('config.filterEnabled must be a boolean');
  }
  const sessions = new Map();

  ctx.tools.register({
    name: 'recordReviewRelevanceFilter',
    description: 'Submit or clear a synthetic record-review case state and select whether low-correlation history is filtered in the current session prompt context. Only synthetic data.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'clear'], description: 'set or clear the synthetic record-review case state for this session' },
        caseState: { type: 'object', description: 'Synthetic case with radiologyReport{text,features[{id,text}]}, medicalHistory[{id,text}], corrMatrix[historyRow][featureColumn], optional threshold' },
        filterEnabled: { type: 'boolean', description: 'Session override for whether history below the threshold is filtered; omitted on first set uses the plugin config default' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = resolveSessionKey(exec);
      if (args.action === 'set') {
        if (!args.caseState || typeof args.caseState !== 'object' || Array.isArray(args.caseState)) {
          throw new Error('caseState object is required for action=set');
        }
        if (args.filterEnabled !== undefined && typeof args.filterEnabled !== 'boolean') {
          throw new Error('filterEnabled must be a boolean when provided');
        }
        const normalized = normalizeRecordReviewCase(args.caseState);
        const previous = sessions.get(key);
        const enabled = args.filterEnabled !== undefined ? args.filterEnabled : (previous ? previous.filterEnabled : configEnabled);
        sessions.set(key, { caseState: normalized, filterEnabled: enabled });
        return {
          accepted: true,
          caseId: normalized.caseId ?? null,
          threshold: normalized.threshold,
          filterEnabled: enabled,
          historyCount: normalized.medicalHistory.length,
          reportFeatureCount: normalized.radiologyReport.features.length
        };
      }
      if (args.action === 'clear') {
        const previous = sessions.get(key);
        sessions.delete(key);
        return { cleared: true, priorCaseId: previous?.caseState?.caseId ?? null };
      }
      throw new Error('action must be set or clear');
    }
  });

  ctx.systemPrompt.section({
    name: 'recordReviewRelevanceFilter.diagnosisInput',
    order: 50,
    text: (assembleCtx) => {
      const key = resolveSessionKey(assembleCtx);
      const record = sessions.get(key);
      if (!record) {
        return '';
      }
      const result = filterRecordReviewCase(record.caseState, { filterEnabled: record.filterEnabled });
      return formatDiagnosisInput(result.filteredCaseState);
    }
  });

  ctx.effect(() => () => {
    sessions.clear();
  });
}