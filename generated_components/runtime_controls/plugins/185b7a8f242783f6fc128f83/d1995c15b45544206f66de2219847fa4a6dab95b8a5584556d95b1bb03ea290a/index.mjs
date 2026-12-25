// LOCKED: false
export const name = 'high-watermark-batch-skip';
export const inject = ['tools'];

const BATCH_START_EVENT_TYPE = 'high-watermark-batch-skip/batch-start';
const DECISION_EVENT_TYPE = 'high-watermark-batch-skip/decision';

function copyInitialState() {
  return { watermark: null, previousResult: null };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeState(state) {
  if (state === undefined || state === null) return copyInitialState();
  if (!isPlainObject(state)) throw new Error('state must be an object');
  const watermark = state.watermark === undefined ? null : state.watermark;
  if (watermark !== null && (!Number.isInteger(watermark) || watermark < 0)) {
    throw new Error('state.watermark must be null or a non-negative integer');
  }
  let previousResult = state.previousResult;
  if (previousResult === undefined) previousResult = null;
  if (previousResult !== null && !isPlainObject(previousResult)) {
    throw new Error('state.previousResult must be null or an object');
  }
  return { watermark, previousResult };
}

function normalizeRecords(records) {
  if (records === undefined) return [];
  if (!Array.isArray(records)) throw new Error('records must be an array');
  const seen = new Set();
  const normalized = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!isPlainObject(record)) throw new Error('each record must be an object');
    if (typeof record.recordId !== 'string' || record.recordId.trim().length === 0) {
      throw new Error('record.recordId must be a non-empty string');
    }
    if (!Number.isInteger(record.position) || record.position < 0) {
      throw new Error('record.position must be a non-negative integer');
    }
    if (seen.has(record.recordId)) throw new Error('record.recordId must be unique in a submission');
    seen.add(record.recordId);
    normalized.push({ recordId: record.recordId, position: record.position });
  }
  return normalized;
}

function normalizePreviousResult(value, fallback) {
  if (value === undefined) return fallback;
  if (value === null || isPlainObject(value)) return value;
  throw new Error('previousResult must be null or an object');
}

export function evaluateBatchStart(state, batchStart, enabed = true) {
  if (typeof enabed !== 'boolean') throw new Error('enabed must be a boolean');
  const current = normalizeState(state);
  if (!isPlainObject(batchStart)) throw new Error('batchStart must be an object');
  const records = normalizeRecords(batchStart.records);
  const nextPreviousResult = normalizePreviousResult(batchStart.previousResult, current.previousResult);

  if (!enabed) {
    return {
      state: current,
      result: {
        decision: 'run-all',
        runBatch: true,
        skipped: false,
        reusedPreviousResult: false,
        includedRecordIds: null,
        includedCount: null,
        watermark: current.watermark,
        reusedResult: null,
        message: 'Batch screening run started for all eligible patients; high-watermark skipping is disabled.'
      }
    };
  }

  const newRecords = current.watermark === null
    ? records.slice()
    : records.filter((record) => record.position > current.watermark);

  if (newRecords.length === 0) {
    return {
      state: { watermark: current.watermark, previousResult: nextPreviousResult },
      result: {
        decision: 'skipped',
        runBatch: false,
        skipped: true,
        reusedPreviousResult: true,
        includedRecordIds: [],
        includedCount: 0,
        watermark: current.watermark,
        reusedResult: nextPreviousResult,
        message: 'No new laboratory data were detected; previous screening results were reused.'
      }
    };
  }

  const ordered = newRecords.slice().sort((left, right) => left.position - right.position);
  const includedRecordIds = ordered.map((record) => record.recordId);
  const watermark = ordered[ordered.length - 1].position;
  return {
    state: { watermark, previousResult: nextPreviousResult },
    result: {
      decision: 'scheduled',
      runBatch: true,
      skipped: false,
      reusedPreviousResult: false,
      includedRecordIds,
      includedCount: includedRecordIds.length,
      watermark,
      reusedResult: null,
      message: `${includedRecordIds.length} new patients were included in this screening run.`
    }
  };
}

export function apply(ctx, config = {}) {
  const enabed = config?.enabed !== false;
  const states = new Map();

  const stateKey = (sessionId, cohartId) => JSON.stringify([
    typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'detached',
    cohartId
  ]);

  ctx.tools.register({
    name,
    description: 'Synthetic batch-screening start control with high-watermark idempotent skipping. Evaluates host-supplied synthetic records and returns whether a batch run should start, which new records to include, the included count, and the updated watermark. It does not perform clinical screening.',
    parameters: {
      type: 'object',
      properties: {
        cohartId: {
          type: 'string',
          description: 'Synthetic screening cohart identifier used to isolate watermark state.'
        },
        records: {
          type: 'array',
          description: 'Synthetic laboratory-data record markers with unique recordId and arrival position.',
          items: {
            type: 'object',
            properties: {
              recordId: { type: 'string' },
              position: { type: 'integer', minimum: 0 }
            },
            required: ['recordId', 'position']
          }
        },
        previousResult: {
          type: 'object',
          description: 'Opaque synthetic previous screening result supplied by the host.'
        }
      },
      required: ['cohartId', 'records']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isPlainObject(args)) throw new Error('arguments must be an object');
      if (typeof args.cohartId !== 'string' || args.cohartId.trim().length === 0) {
        throw new Error('cohartId must be a non-empty string');
      }
      if (!Array.isArray(args.records)) throw new Error('records must be an array');
      const sessionId = exec?.agent?.session?.id;
      const key = stateKey(sessionId, args.cohartId);
      const previousState = states.get(key) ?? copyInitialState();
      const decision = evaluateBatchStart(previousState, {
        records: args.records,
        previousResult: args.previousResult
      }, enabed);
      states.set(key, decision.state);
      return { cohartId: args.cohartId, ...decision.result };
    }
  });

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== BATCH_START_EVENT_TYPE) return;
    const data = event.data;
    if (!isPlainObject(data)) return;
    const cohartId = typeof data.cohartId === 'string' && data.cohartId.trim().length > 0
      ? data.cohartId
      : 'default';
    const key = stateKey(session?.id, cohartId);
    const previousState = states.get(key) ?? copyInitialState();
    try {
      const decision = evaluateBatchStart(previousState, {
        records: data.records,
        previousResult: data.previousResult
      }, enabed);
      states.set(key, decision.state);
      ctx.emit(DECISION_EVENT_TYPE, {
        sessionId: session?.id ?? null,
        cohartId,
        ...decision.result
      });
    } catch {
      // A malformed synthetic host event must not stop the host event loop.
    }
  }, { global: true });
}
