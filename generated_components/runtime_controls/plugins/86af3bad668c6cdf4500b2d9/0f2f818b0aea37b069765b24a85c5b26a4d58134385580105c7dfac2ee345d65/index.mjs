// LOCKED: false
export const name = 'med-absolute-floor-safe-stop';
export const inject = ['tools'];
export const toolName = 'medAbsFloorSafeStop';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireObject(value, label) {
  if (!isObject(value)) throw new Error(label + ' must be a JSON object');
  return value;
}

function requireArray(value, label) {
  if (!Array.isArray(value)) throw new Error(label + ' must be a JSON array');
  return value;
}

function requireCollection(value, label) {
  if (!Array.isArray(value) && !isObject(value)) throw new Error(label + ' must be a JSON array or object');
  return value;
}

function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || value - value !== 0) throw new Error(label + ' must be a finite number');
  return value;
}

function parseJsonArgument(value, label) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    throw new Error(label + ' must be valid JSON: ' + (err?.message ?? String(err)));
  }
}

export function evaluateAbsoluteFloorGate(input) {
  requireObject(input, 'input');
  const deploymentContract = requireObject(input.deploymentContract, 'deploymentContract');
  const testResults = requireArray(input.testResults, 'testResults');
  const attemptedAdjustments = requireArray(input.attemptedAdjustments, 'attemptedAdjustments');
  const supportingEvidence = requireCollection(input.supportingEvidence, 'supportingEvidence');
  if (testResults.length === 0) throw new Error('testResults must include at least one tested option');
  let best = null;
  for (let index = 0; index < testResults.length; index += 1) {
    const entry = requireObject(testResults[index], 'testResults[' + index + ']');
    const score = requireFiniteNumber(entry.score, 'testResults[' + index + '].score');
    if (best === null || score > best) best = score;
  }
  const rawFloor = deploymentContract.absolutePerformanceFloor;
  const floorIsSet = rawFloor !== undefined && rawFloor !== null;
  const floor = floorIsSet ? requireFiniteNumber(rawFloor, 'deploymentContract.absolutePerformanceFloor') : null;
  const met = floorIsSet ? best >= floor : null;
  const safeStop = floorIsSet && !met;
  const safeStopReport = safeStop ? {
    kind: 'med-absolute-floor-safe-stop-report',
    reason: 'floor-not-met-by-any-tested-option',
    absolutePerformanceFloor: floor,
    bestTestedScore: best,
    testedOptionCount: testResults.length,
    attemptedAdjustments: attemptedAdjustments,
    supportingEvidence: supportingEvidence
  } : null;
  return {
    deploymentDecision: {
      action: safeStop ? 'safe-stop' : 'continue-to-replacement-gate',
      safeStop: safeStop,
      absolutePerformanceFloorSet: floorIsSet,
      absolutePerformanceFloorMet: met,
      bestTestedScore: best
    },
    safeStopReport: safeStopReport,
    deploymentPackage: null
  };
}

export function apply(ctx, config = {}) {
  void config;
  ctx.tools.register({
    name: toolName,
    description: 'Evaluate a synthetic site deployment contract for the absolute performance floor. Inputs may be JSON values or JSON-encoded strings. If deploymentContract.absolutePerformanceFloor is a finite number and every supplied tested option has score strictly below it, return action safe-stop with a report listing attemptedAdjustments and supportingEvidence and deploymentPackage null; otherwise return action continue-to-replacement-gate and no safe-stop report.',
    parameters: {
      type: 'object',
      properties: {
        deploymentContract: {
          type: ['object', 'string'],
          description: 'Deployment contract JSON object or JSON-encoded string. Optional finite numeric field absolutePerformanceFloor sets the site absolute floor; absent or null means no floor is set.'
        },
        testResults: {
          type: ['array', 'string'],
          items: { type: 'object' },
          description: 'Complete JSON array of all tested options, each a JSON object with a finite numeric score field; or a JSON-encoded version of that array.'
        },
        attemptedAdjustments: {
          type: ['array', 'string'],
          description: 'JSON array or JSON-encoded array of attempted adjustments to list in a safe-stop report.'
        },
        supportingEvidence: {
          type: ['array', 'object', 'string'],
          description: 'JSON array or object or JSON-encoded version of the supporting evidence to list in a safe-stop report.'
        }
      },
      required: ['deploymentContract', 'testResults', 'attemptedAdjustments', 'supportingEvidence']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      const deploymentContract = parseJsonArgument(args.deploymentContract, 'deploymentContract');
      const testResults = parseJsonArgument(args.testResults, 'testResults');
      const attemptedAdjustments = parseJsonArgument(args.attemptedAdjustments, 'attemptedAdjustments');
      const supportingEvidence = parseJsonArgument(args.supportingEvidence, 'supportingEvidence');
      return evaluateAbsoluteFloorGate({
        deploymentContract: deploymentContract,
        testResults: testResults,
        attemptedAdjustments: attemptedAdjustments,
        supportingEvidence: supportingEvidence
      });
    }
  });
}
