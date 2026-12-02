// LOCKED: false
// LOCKED: false
import { createHash, createCipheriv, createDecipheriv, generateKeyPairSync, publicEncrypt, privateDecrypt, randomBytes } from 'node:crypto';

export const name = 'biochatter-benchmark-eval';
export const inject = [];

const PREFIX = 'biochatterBenchmarkEval';

// ---------- 纯逻辑：参数矩阵哈希 ----------
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export function matrixHash(params) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new TypeError('matrixHash: params must be a plain object');
  }
  return createHash('sha256').update(stableStringify(params)).digest('hex');
}

export function combinationKey(params, modelName) {
  if (typeof modelName !== 'string' || modelName.length === 0) {
    throw new TypeError('combinationKey: modelName must be a non-empty string');
  }
  return matrixHash(params) + '::' + modelName;
}

// ---------- 纯逻辑：部分匹配评分 ----------
export function scoreParts(output, patterns) {
  if (typeof output !== 'string') throw new TypeError('scoreParts: output must be a string');
  if (!Array.isArray(patterns) || patterns.length === 0) {
    throw new TypeError('scoreParts: patterns must be a non-empty array');
  }
  let hits = 0;
  const details = [];
  for (const p of patterns) {
    if (typeof p !== 'string' || p.length === 0) {
      throw new TypeError('scoreParts: each pattern must be a non-empty string');
    }
    let re;
    try {
      re = new RegExp(p);
    } catch (err) {
      throw new TypeError('scoreParts: invalid regex pattern: ' + p);
    }
    const ok = re.test(output);
    if (ok) hits += 1;
    details.push({ pattern: p, matched: ok });
  }
  return { score: hits / patterns.length, hits, total: patterns.length, details };
}

// ---------- 纯逻辑：重复统计 ----------
export function summarizeRepeats(scores) {
  if (!Array.isArray(scores) || scores.length === 0) {
    throw new TypeError('summarizeRepeats: scores must be a non-empty array');
  }
  for (const s of scores) {
    if (typeof s !== 'number' || !Number.isFinite(s)) {
      throw new TypeError('summarizeRepeats: all scores must be finite numbers');
    }
  }
  const sorted = [...scores].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((a, b) => a + b, 0) / n;
  const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const variance = sorted.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  return { n, mean, median, min: sorted[0], max: sorted[n - 1], stddev: Math.sqrt(variance) };
}

// ---------- 纯逻辑：混合加密数据集 ----------
export function createHybridKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { publicKey, privateKey };
}

export function encryptDataset(plaintext, publicKey) {
  if (typeof plaintext !== 'string') throw new TypeError('encryptDataset: plaintext must be a string');
  const symmetricKey = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', symmetricKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const wrappedKey = publicEncrypt(publicKey, symmetricKey);
  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    wrappedKey: wrappedKey.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function decryptDataset(envelope, privateKey) {
  if (!envelope || typeof envelope !== 'object') {
    throw new TypeError('decryptDataset: envelope must be an object');
  }
  const symmetricKey = privateDecrypt(privateKey, Buffer.from(envelope.wrappedKey, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', symmetricKey, Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// ---------- 运行机制：评价服务 ----------
export function apply(ctx, config = {}) {
  const seen = new Map(); // combinationKey -> record
  const events = [];
  const maxEvents = Number.isInteger(config.maxEvents) && config.maxEvents > 0 ? config.maxEvents : 5000;
  // 混合加密数据集的密钥对只在插件闭包内生成和持有；私钥不经由服务对象暴露。
  const datasetKeys = createHybridKeyPair();

  const service = {
    // 记录一次基准运行；返回 {skipped, key, record}
    record({ params, modelName, output, patterns, repeatIndex = 0 }) {
      const key = combinationKey(params, modelName);
      const existing = seen.get(key);
      if (existing && existing.repeats > 0 && repeatIndex < existing.repeats) {
        return { skipped: true, key, record: existing };
      }
      const scored = scoreParts(output, patterns);
      const rec = existing || { key, params, modelName, scores: [], repeats: 0 };
      rec.scores.push(scored.score);
      rec.repeats = rec.scores.length;
      rec.summary = summarizeRepeats(rec.scores);
      seen.set(key, rec);
      return { skipped: false, key, record: rec, scored };
    },
    has(params, modelName) {
      return seen.has(combinationKey(params, modelName));
    },
    get(params, modelName) {
      return seen.get(combinationKey(params, modelName)) || null;
    },
    summary() {
      const out = [];
      for (const rec of seen.values()) {
        out.push({ key: rec.key, modelName: rec.modelName, repeats: rec.repeats, summary: rec.summary });
      }
      return out;
    },
    events() {
      return events.slice();
    },
    // 评测工作流的运行时加密入口：返回可 JSON 序列化的混合加密信封。
    // 信封只含 iv/authTag/wrappedKey/ciphertext，不含明文；私钥留在闭包内。
    encrypt(plaintext) {
      return encryptDataset(plaintext, datasetKeys.publicKey);
    },
    // 评测工作流的运行时解密入口：仅持有插件私钥的评测进程可读。
    decrypt(envelope) {
      return decryptDataset(envelope, datasetKeys.privateKey);
    },
    reset() {
      seen.clear();
      events.length = 0;
    },
  };

  ctx.provide(PREFIX + 'Service', service);

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event !== 'object') return;
    if (events.length >= maxEvents) events.shift();
    events.push({
      sessionId: session && session.id ? session.id : null,
      type: event.type,
      turn: event.turn,
      step: event.step,
      at: Date.now(),
    });
  });

  return service;
}
