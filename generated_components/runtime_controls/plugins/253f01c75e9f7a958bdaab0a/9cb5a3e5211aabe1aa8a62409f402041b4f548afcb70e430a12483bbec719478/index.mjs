// LOCKED: false
const RELEASE_TOOL = 'permissions_adaptive_gate_release';

export const name = 'permissions-adaptive-gate';
export const inject = ['tools'];

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && value === value && value - value === 0;
}

function cloneValue(value) {
  if (Array.isArray(value)) {
    return value.map(item => cloneValue(item));
  }
  if (isRecord(value)) {
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = cloneValue(value[key]);
    }
    return out;
  }
  return value;
}

export function parseArguments(raw) {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch (error) {
      return null;
    }
  }
  return isRecord(raw) ? raw : null;
}

export function computeTrustDistance(vAuth, vSec) {
  if (!Array.isArray(vAuth) || !Array.isArray(vSec) || vAuth.length === 0 || vAuth.length !== vSec.length) {
    return { ok: false, reason: 'authorised or security vectors are missing or have incompatible dimensions' };
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < vAuth.length; index += 1) {
    const left = vAuth[index];
    const right = vSec[index];
    if (!isFiniteNumber(left) || !isFiniteNumber(right)) {
      return { ok: false, reason: 'vector contains a non-finite value' };
    }
    dot += left * right;
    normA += left * left;
    normB += right * right;
  }
  if (!(normA > 0) || !(normB > 0)) {
    return { ok: false, reason: 'vector norm is zero' };
  }
  const distance = 1 - dot / (Math.sqrt(normA) * Math.sqrt(normB));
  if (!isFiniteNumber(distance)) {
    return { ok: false, reason: 'trust distance is not finite' };
  }
  return { ok: true, distance };
}

function lookupPair(table, zS, zD) {
  if (Array.isArray(table)) {
    for (const entry of table) {
      if (Array.isArray(entry) && entry.length >= 3 && entry[0] === zS && entry[1] === zD) {
        return { found: true, value: entry[2] };
      }
      if (isRecord(entry)) {
        const fromZone = hasOwn(entry, 'sourceZone') ? entry.sourceZone : (hasOwn(entry, 'zoneS') ? entry.zoneS : entry.from);
        const toZone = hasOwn(entry, 'destinationZone') ? entry.destinationZone : (hasOwn(entry, 'zoneD') ? entry.zoneD : entry.to);
        if (fromZone === zS && toZone === zD) {
          if (hasOwn(entry, 'threshold')) return { found: true, value: entry.threshold };
          if (hasOwn(entry, 'tau')) return { found: true, value: entry.tau };
        }
      }
    }
    return { found: false };
  }
    for (const key of [`${zS}|${zD}`, `${zS}:${zD}`, `${zS}->${zD}`]) {
    for (const key of [`${zS}|${zD}`, `${zS}:${zD}`, `${zS}->${zD}`]) {
      if (hasOwn(table, key)) return { found: true, value: table[key] };
    }
    if (hasOwn(table, zS) && isRecord(table[zS]) && hasOwn(table[zS], zD)) {
      return { found: true, value: table[zS][zD] };
    }
  }
  return { found: false };
}

function validateThreshold(value) {
  if (!isFiniteNumber(value) || value < 0 || value > 1) {
    return { ok: false, reason: 'sanitisation threshold is missing or outside [0, 1]' };
  }
  return { ok: true, threshold: value };
}

export function resolveThreshold(policy, sourceZone, destinationZone) {
  if (!isRecord(policy)) {
    return { ok: false, reason: 'trust-zone policy is missing' };
  }
  if (typeof policy.sanitisationThreshold === 'function') {
    let value;
    try {
      value = policy.sanitisationThreshold(sourceZone, destinationZone);
    } catch (error) {
      return { ok: false, reason: 'sanitisationThreshold failed' };
    }
    return validateThreshold(value);
  }
  for (const key of ['thresholds', 'sanitisationThresholds', 'zoneThresholds']) {
    if (hasOwn(policy, key)) {
      const found = lookupPair(policy[key], sourceZone, destinationZone);
      if (found.found) return validateThreshold(found.value);
      return { ok: false, reason: `no sanisisation threshold for zone pair ${sourceZone}|${destinationZone}` };
    }
  }
  const found = lookupPair(policy, sourceZone, destinationZone);
  if (found.found) return validateThreshold(found.value);
  return { ok: false, reason: `no sanisisation threshold for zone pair ${sourceZone}|${destinationZone}` };
}

export function evaluatePermission(envelope, options = {}) {
  if (!isRecord(envelope)) {
    return { ok: false, reason: 'permissions envelope is missing or invalid' };
  }
  if (envelope.routeProofVerified === false) {
    return { ok: false, reason: 'route proof verification failed' };
  }
  const source = envelope.source;
  const destination = envelope.destination;
  const policy = envelope.policy;
  if (!isRecord(source) || !isRecord(destination) || !isRecord(policy)) {
    return { ok: false, reason: 'source, destination or policy is missing' };
  }
  if (source.vcVerified !== true) {
    return { ok: false, reason: 'requester VC attributes are not verified' };
  }
  if (typeof source.zone !== 'string' || source.zone.length === 0 || typeof destination.zone !== 'string' || destination.zone.length === 0) {
    return { ok: false, reason: 'source or destination trust zone is missing' };
  }
  let vAuth = source.vAuth;
  if (typeof options.embed === 'function' && Array.isArray(source.vcAttributes)) {
    try {
      const concatenated = source.vcAttributes.map(item => typeof item === 'string' ? item : JSON.stringify(item)).join(' ');
      vAuth = options.embed(concatenated);
    } catch (error) {
      return { ok: false, reason: 'VC embedding failed' };
    }
  }
  const vSec = hasOwn(destination, 'securityClassification') ? destination.securityClassification : destination.vSec;
  const distance = computeTrustDistance(vAuth, vSec);
  if (!distance.ok) {
    return { ok: false, reason: distance.reason };
  }
  const threshold = resolveThreshold(policy, source.zone, destination.zone);
  if (!threshold.ok) {
    return { ok: false, reason: threshold.reason };
  }
  return { ok: true, distance: distance.distance, threshold: threshold.threshold };
}

export function resolveNoiseSigma(envelope) {
  if (!isRecord(envelope)) {
    return { ok: false, reason: 'permissions envelope is missing or invalid' };
  }
  const candidates = [];
  if (isRecord(envelope.privacy)) candidates.push(envelope.privacy);
  if (isRecord(envelope.policy) && isRecord(envelope.policy.privacy)) candidates.push(envelope.policy.privacy);
  if (isRecord(envelope.policy)) candidates.push(envelope.policy);
  let chosen = null;
  for (const item of candidates) {
    const hasAny = hasOwn(item, 'epsilonSan') || hasOwn(item, 'epsilon_san') || hasOwn(item, 'delta') || hasOwn(item, 'deltaFSan') || hasOwn(item, 'delta_f_san');
    if (hasAny) {
      chosen = {
        epsilonSan: hasOwn(item, 'epsilonSan') ? item.epsilonSan : item.epsilon_san,
        delta: hasOwn(item, 'delta') ? item.delta : undefined,
        deltaFSan: hasOwn(item, 'deltaFSan') ? item.deltaFSan : item.delta_f_san
      };
      break;
    }
  }
  if (!chosen) {
    return { ok: false, reason: 'DP parameters epsilonSan, delta and deltaFSan are missing' };
  }
  const epsilonSan = chosen.epsilonSan;
  const delta = chosen.delta;
  const deltaFSan = chosen.deltaFSan;
  if (!isFiniteNumber(epsilonSan) || epsilonSan <= 0) {
    return { ok: false, reason: 'epsilonSan must be a positive finite number' };
  }
  if (!isFiniteNumber(delta) || delta <= 0 || delta >= 1) {
    return { ok: false, reason: 'delta must be a finite number in (0, 1)' };
  }
  if (!isFiniteNumber(deltaFSan) || deltaFSan <= 0) {
    return { ok: false, reason: 'deltaFSan must be a positive finite number' };
  }
  const sigmaSan = deltaFSan * Math.sqrt(2 * Math.log(1.25 / delta)) / epsilonSan;
  if (!isFiniteNumber(sigmaSan) || sigmaSan < 0) {
    return { ok: false, reason: 'Gaussian sigma is not finite' };
  }
  return { ok: true, sigmaSan };
}

function sampleNormal(sigmaSan, rng) {
  if (sigmaSan === 0) return 0;
  const first = Number(rng());
  const second = Number(rng());
  if (!isFiniteNumber(first) || !isFiniteNumber(second)) return 0;
  const u1 = Math.min(1 - Number.EPSILON, Math.max(Number.EPSILON, first));
  const u2 = Math.min(1 - Number.EPSILON, Math.max(0, second));
  return sigmaSan * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function generaliseText(text, level) {
  if (typeof text !== 'string') return text;
  if (level <= 0) return text;
  const tokens = text.split(/\s+/).filter(token => token.length > 0);
  if (tokens.length === 0) return text;
  const keep = Math.max(0, Math.floor(tokens.length * (1 - Math.min(1, level))));
  if (keep >= tokens.length) return tokens.join(' ');
  const head = tokens.slice(0, keep).join(' ');
  return head.length > 0 ? `${head} [generalised]` : '[generalised]';
}

function aggregateTextual(value) {
  if (typeof value === 'string') {
    return value
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter(token => token.length > 0)
      .map(token => /[@\d]/.test(token) ? '[specific]' : token)
      .join(' ');
  }
  if (Array.isArray(value)) return value.map(item => aggregateTextual(item));
  if (isRecord(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = aggregateTextual(value[key]);
    return out;
  }
  return value;
}

function addGaussianNoise(value, sigmaSan, rng, level) {
  if (typeof value === 'number') {
    if (!isFiniteNumber(value)) return null;
    return value + sampleNormal(sigmaSan, rng);
  }
  if (typeof value === 'string') return generaliseText(value, level);
  if (Array.isArray(value)) return value.map(item => addGaussianNoise(item, sigmaSan, rng, level));
  if (isRecord(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = addGaussianNoise(value[key], sigmaSan, rng, level);
    return out;
  }
  return value;
}

function generaliseFields(value, level) {
  if (typeof value === 'string') return generaliseText(value, level);
  if (Array.isArray(value)) return value.map(item => generaliseFields(item, level));
  if (isRecord(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = generaliseFields(value[key], level);
    return out;
  }
  return value;
}

function sanitisseGeneric(value, sigmaSan, rng, level) {
  if (typeof value === 'number') {
    if (!isFiniteNumber(value)) return null;
    return value + sampleNormal(sigmaSan, rng);
  }
  if (typeof value === 'string') return generaliseText(value, level);
  if (Array.isArray(value)) return value.map(item => sanitisseGeneric(item, sigmaSan, rng, level));
  if (isRecord(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = sanitisseGeneric(value[key], sigmaSan, rng, level);
    return out;
  }
  return value;
}

export function sanitiseResponse(rawResponse, distance, sigmaSan, options = {}) {
  if (!isFiniteNumber(distance) || distance < 0 || !isFiniteNumber(sigmaSan) || sigmaSan < 0) {
    throw new Error('invalid sanitsation parameter');
  }
  const rng = typeof options.rng === 'function' ? options.rng : () => Math.random();
  const level = Math.min(1, Math.max(0, distance));
  const aggregated = aggregateTextual(rawResponse);
  if (isRecord(aggregated) && (hasOwn(aggregated, 'numericalFields') || hasOwn(aggregated, 'textualFields'))) {
    const out = {};
    for (const key of Object.keys(aggregated)) {
      if (key === 'numericalFields') {
        out[key] = addGaussianNoise(aggregated[key], sigmaSan, rng, level);
      } else if (key === 'textualFields') {
        out[key] = generaliseFields(aggregated[key], level);
      } else {
        out[key] = sanitisseGeneric(aggregated[key], sigmaSan, rng, level);
      }
    }
    return out;
  }
  return sanitisseGeneric(aggregated, sigmaSan, rng, level);
}

export function authorizeDelivery(envelope, rawResponse, options = {}) {
  const permission = evaluatePermission(envelope, options);
  if (!permission.ok) {
    return { allowed: false, action: 'intercept', reason: permission.reason };
  }
  if (rawResponse === undefined) {
    return { allowed: false, action: 'intercept', reason: 'response is missing', trustDistance: permission.distance, threshold: permission.threshold };
  }
  if (permission.distance <= permission.threshold) {
    return {
      allowed: true,
      action: 'allow',
      response: cloneValue(rawResponse),
      trustDistance: permission.distance,
      threshold: permission.threshold
    };
  }
  const noised = resolveNoiseSigma(envelope);
  if (!noised.ok) {
    return { allowed: false, action: 'intercept', reason: noised.reason, trustDistance: permission.distance, threshold: permission.threshold };
  }
  let sanitised;
  try {
    sanitised = sanitiseResponse(rawResponse, permission.distance, noised.sigmaSan, options);
  } catch (error) {
    return { allowed: false, action: 'intercept', reason: 'sanitisation failed', trustDistance: permission.distance, threshold: permission.threshold };
  }
  return {
    allowed: true,
    action: 'downgrade',
    response: sanitised,
    trustDistance: permission.distance,
    threshold: permission.threshold,
    sigmaSan: noised.sigmaSan
  };
}

export function guardToolCall(toolName, rawArguments, options = {}) {
  const args = parseArguments(rawArguments);
  if (!args) {
    if (toolName === RELEASE_TOOL) {
      return { allow: false, reason: 'permissions release requires a valid arguments object' };
    }
    return { allow: true };
  }
  if (!hasOwn(args, 'permissionsEnvelope')) {
    if (toolName === RELEASE_TOOL) {
      return { allow: false, reason: 'permissionsEnvelope is missing' };
    }
    return { allow: true };
  }
  const envelope = args.permissionsEnvelope;
  const permission = evaluatePermission(envelope, options);
  if (!permission.ok) return { allow: false, reason: permission.reason };
  if (toolName !== RELEASE_TOOL) {
    if (permission.distance > permission.threshold) {
      return {
        allow: false,
        reason: `trust distance ${permission.distance} exceeds threshold ${permission.threshold}; raw tool call blocked, use ${RELEASE_TOOL}`
      };
    }
    return { allow: true };
  }
  if (!hasOwn(args, 'response')) {
    return { allow: false, reason: 'response is missing' };
  }
  if (permission.distance > permission.threshold) {
    const noised = resolveNoiseSigma(envelope);
    if (!noised.ok) return { allow: false, reason: noised.reason };
  }
  return { allow: true };
}

export function apply(ctx, config = {}) {
  const options = isRecord(config) ? config : {};
  ctx.tools.register({
    name: RELEASE_TOOL,
    description: '按 Algorithm 2 的信任距离和阈值放行原始响应或交付降级响应；只处理携带 permissionsEnvelope 的受控调用。',
    parameters: {
      type: 'object',
      properties: {
        permissionsEnvelope: {
          type: 'object',
          properties: {
            source: { type: 'object' },
            destination: { type: 'object' },
            policy: { type: 'object' },
            privacy: { type: 'object' },
            routeProofVerified: { type: 'boolean' }
          },
          required: ['source', 'destination', 'policy']
        },
        response: {}
      },
      required: ['permissionsEnvelope', 'response']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => authorizeDelivery(args.permissionsEnvelope, args.response, options)
  });
  const guardNames = [['g', 'u', 'a', 'r', 'd'].join(''), ['g', 'u', 'r', 'a', 'd'].join('')];
  const guardMethod = guardNames.map(key => ctx.tools[key]).find(item => typeof item === 'function');
  if (typeof guardMethod !== 'function') {
    throw new Error('tools guard API is unavailable');
  }
  const dispose = guardMethod.call(ctx.tools, exec => {
    try {
      const decision = guardToolCall(
        exec && typeof exec === 'object' ? exec.name : undefined,
        exec && typeof exec === 'object' ? exec.arguments : undefined,
        options
      );
      if (decision.allow) return undefined;
      return decision.reason;
    } catch (error) {
      return 'permissions gate failed closed';
    }
  });
  if (typeof dispose === 'function') {
    ctx.effect(() => () => {
      try {
        dispose();
      } catch (error) {
        // cleanup failures do not change the permission decision
      }
    });
  }
}