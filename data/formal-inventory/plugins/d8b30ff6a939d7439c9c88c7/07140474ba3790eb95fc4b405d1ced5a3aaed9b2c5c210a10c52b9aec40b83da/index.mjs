// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'artifact-context-ledger';
export const inject = ['systemPrompt'];

const PREFIX = 'artifactContextLedger';
const SERVICE_NAME = `${PREFIX}Ledger`;
const SECTION_NAME = `${PREFIX}.ledger`;

// 已装配的实例按 ctx 记忆：同一 scope 只注册一次 section，重复 apply 复用同一份状态，
// 否则第二次注册会抛 duplicate-name，且 prompt 与 service 会各自读到不同的 state。
const installed = new WeakMap();

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function normalizeCell(v) {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

// 解析 CSV 文本为行数组（支持双引号包裹与转义双引号），不依赖第三方库。
export function parseCsv(text) {
  if (typeof text !== 'string') throw new TypeError('parseCsv expects a string');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else { inQuotes = false; }
      } else { field += ch; }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); field = ''; rows.push(row); row = [];
    } else if (ch === '\r') {
      // 忽略 CR，等待 LF
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new Error('parseCsv: unterminated quoted field');
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

// 计算表格的逐列值哈希：对每列按行序拼接规范化单元格后取 SHA-256。
export function columnValueHashes(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length === 0) return { columns: [], hashes: {} };
  const header = rows[0].map((h) => h.trim());
  const hashes = {};
  for (let c = 0; c < header.length; c += 1) {
    const parts = [];
    for (let r = 1; r < rows.length; r += 1) {
      parts.push(normalizeCell(rows[r][c]));
    }
    hashes[header[c]] = sha256Hex(parts.join('\u0001'));
  }
  return { columns: header, hashes };
}

// 构建清单：files 为 [{path, content}]，content 为字符串或 Buffer。
export function buildManifest(files) {
  if (!Array.isArray(files)) throw new TypeError('buildManifest expects an array');
  const entries = [];
  for (const f of files) {
    if (!f || typeof f.path !== 'string' || f.path.length === 0) {
      throw new TypeError('buildManifest: each file needs a non-empty path');
    }
    const buf = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content ?? ''), 'utf8');
    const entry = { path: f.path, sha256: sha256Hex(buf), bytes: buf.length };
    if (typeof f.content === 'string' && f.path.toLowerCase().endsWith('.csv')) {
      const { columns, hashes } = columnValueHashes(f.content);
      entry.columns = columns;
      entry.columnHashes = hashes;
    }
    entries.push(entry);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { version: 1, algorithm: 'sha256', entries };
}

// 校验清单：current 为 [{path, content}]，返回漂移报告。
export function verifyManifest(manifest, current) {
  if (!manifest || !Array.isArray(manifest.entries)) {
    throw new TypeError('verifyManifest: manifest.entries must be an array');
  }
  if (!Array.isArray(current)) throw new TypeError('verifyManifest: current must be an array');
  const byPath = new Map();
  for (const f of current) {
    if (!f || typeof f.path !== 'string') throw new TypeError('verifyManifest: current entry needs path');
    byPath.set(f.path, f);
  }
  const drifts = [];
  const seen = new Set();
  for (const entry of manifest.entries) {
    seen.add(entry.path);
    const cur = byPath.get(entry.path);
    if (!cur) {
      drifts.push({ path: entry.path, kind: 'missing' });
      continue;
    }
    const buf = Buffer.isBuffer(cur.content) ? cur.content : Buffer.from(String(cur.content ?? ''), 'utf8');
    const digest = sha256Hex(buf);
    if (digest !== entry.sha256) {
      drifts.push({ path: entry.path, kind: 'file-hash', expected: entry.sha256, actual: digest });
      continue;
    }
    if (entry.columnHashes && typeof cur.content === 'string') {
      const { hashes } = columnValueHashes(cur.content);
      for (const col of Object.keys(entry.columnHashes)) {
        if (hashes[col] !== entry.columnHashes[col]) {
          drifts.push({ path: entry.path, kind: 'column-hash', column: col, expected: entry.columnHashes[col], actual: hashes[col] ?? null });
        }
      }
    }
  }
  for (const p of byPath.keys()) {
    if (!seen.has(p)) drifts.push({ path: p, kind: 'unexpected' });
  }
  return { ok: drifts.length === 0, drifts };
}

// 从正文抽取数值声明（整数/小数，可带千分位与百分号，可带负号）。
// 负号只在前面不是数字/小数点时成立：区间 "2.29-4.02" 的连字符是分隔符，不能读成 -4.02。
export function extractNumericClaims(text) {
  if (typeof text !== 'string') throw new TypeError('extractNumericClaims expects a string');
  const out = [];
  const re = /(?<![\d.])-?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[0];
    const value = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(value)) continue;
    out.push({ raw, value, index: m.index });
  }
  return out;
}

// 收集清单锁定表中的全部数值（含列名）。
export function collectLockedValues(manifest, tables) {
  if (!manifest || !Array.isArray(manifest.entries)) throw new TypeError('collectLockedValues: bad manifest');
  if (!Array.isArray(tables)) throw new TypeError('collectLockedValues: tables must be an array');
  const locked = [];
  const tableByPath = new Map();
  for (const t of tables) {
    if (!t || typeof t.path !== 'string' || typeof t.content !== 'string') {
      throw new TypeError('collectLockedValues: table needs path and string content');
    }
    tableByPath.set(t.path, t.content);
  }
  for (const entry of manifest.entries) {
    if (!entry.columnHashes) continue;
    const content = tableByPath.get(entry.path);
    if (typeof content !== 'string') continue;
    const rows = parseCsv(content);
    if (rows.length < 2) continue;
    const header = rows[0].map((h) => h.trim());
    for (let r = 1; r < rows.length; r += 1) {
      for (let c = 0; c < header.length; c += 1) {
        const cell = normalizeCell(rows[r][c]);
        if (cell === '') continue;
        const num = Number(cell.replace(/,/g, ''));
        if (!Number.isFinite(num)) continue;
        locked.push({ path: entry.path, column: header[c], row: r, value: num });
      }
    }
  }
  return locked;
}

// 声明值的小数位数（千分位与符号不计入）。
function declaredDecimals(raw) {
  const s = String(raw ?? '').replace(/,/g, '').replace(/^[+-]/, '');
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

// 部分匹配：把锁定值按声明的小数位四舍五入后应等于声明值。
// 但进位跨过整数位（锁定 0.998 报成 1.00）改变的是量级而不是末位精度，
// 属于过度取整，不能算作四舍五入的复述。
function roundsToClaim(lockedValue, claim) {
  const decimals = declaredDecimals(claim.raw);
  if (Math.sign(lockedValue) !== Math.sign(claim.value)) return false;
  if (Number(lockedValue.toFixed(decimals)) !== claim.value) return false;
  return Math.trunc(Math.abs(lockedValue)) === Math.trunc(Math.abs(claim.value));
}

// 声明追溯：精确匹配 / 部分匹配（按声明小数位四舍五入）/ 未追溯。
export function traceClaims(claims, lockedValues) {
  if (!Array.isArray(claims)) throw new TypeError('traceClaims: claims must be an array');
  if (!Array.isArray(lockedValues)) throw new TypeError('traceClaims: lockedValues must be an array');
  const results = [];
  for (const claim of claims) {
    if (!claim || typeof claim.value !== 'number' || !Number.isFinite(claim.value)) {
      throw new TypeError('traceClaims: claim needs finite numeric value');
    }
    let exact = null;
    let partial = null;
    for (const lv of lockedValues) {
      if (!lv || typeof lv.value !== 'number') continue;
      if (lv.value === claim.value) { exact = lv; break; }
      if (partial === null && roundsToClaim(lv.value, claim)) partial = lv;
    }
    if (exact) results.push({ claim, status: 'exact', match: exact });
    else if (partial) results.push({ claim, status: 'partial', match: partial });
    else results.push({ claim, status: 'untraced', match: null });
  }
  const counts = { exact: 0, partial: 0, untraced: 0 };
  for (const r of results) counts[r.status] += 1;
  return { results, counts, total: results.length };
}

// 生成可读摘要文本（用于 prompt 注入）。
export function summarizeLedger(state) {
  if (!state || typeof state !== 'object') throw new TypeError('summarizeLedger expects an object');
  const lines = [];
  const manifest = state.manifest;
  if (manifest && Array.isArray(manifest.entries)) {
    lines.push(`manifest entries: ${manifest.entries.length}`);
  } else {
    lines.push('manifest entries: none');
  }
  const verification = state.verification;
  if (verification && typeof verification.ok === 'boolean') {
    lines.push(`verification: ${verification.ok ? 'clean' : 'drift'}`);
    if (!verification.ok && Array.isArray(verification.drifts)) {
      for (const d of verification.drifts.slice(0, 10)) {
        lines.push(`  drift ${d.kind}: ${d.path}${d.column ? ` [${d.column}]` : ''}`);
      }
      if (verification.drifts.length > 10) lines.push(`  ... ${verification.drifts.length - 10} more`);
    }
  } else {
    lines.push('verification: not run');
  }
  const trace = state.trace;
  if (trace && trace.counts) {
    lines.push(`claims: total=${trace.total} exact=${trace.counts.exact} partial=${trace.counts.partial} untraced=${trace.counts.untraced}`);
  } else {
    lines.push('claims: not traced');
  }
  return lines.join('\n');
}

// 在宿主上下文链上查找已经装配的 ledger 实例：宿主安装的实例优先于重新注册。
export function resolveInstalledService(ctx) {
  const remembered = installed.get(ctx);
  if (remembered) return remembered;
  const reflect = ctx && ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') return null;
  for (const key of [SERVICE_NAME, PREFIX, 'artifactContext', 'contextLedger', 'artifactLedger']) {
    let value;
    try {
      value = reflect.get(key);
    } catch {
      continue;
    }
    if (value && typeof value.setManifest === 'function' && typeof value.verify === 'function'
      && typeof value.trace === 'function') {
      installed.set(ctx, value);
      return value;
    }
  }
  return null;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply: ctx required');
  // 一个 scope 只装配一次：重复 apply（宿主再次加载、自检复用同一 ctx）直接复用现有 state。
  const existing = resolveInstalledService(ctx);
  if (existing) return existing;
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('apply: ctx.systemPrompt.section is required');
  }
  const order = Number.isInteger(config.order) ? config.order : 40;
  const state = { manifest: null, verification: null, trace: null };

  const service = {
    setManifest(manifest) {
      if (!manifest || !Array.isArray(manifest.entries)) throw new TypeError('setManifest: bad manifest');
      state.manifest = manifest;
      state.verification = null;
      return state.manifest;
    },
    verify(current) {
      if (!state.manifest) throw new Error('verify: no manifest set');
      state.verification = verifyManifest(state.manifest, current);
      return state.verification;
    },
    trace(manuscriptText, tables) {
      if (typeof manuscriptText !== 'string') throw new TypeError('trace: manuscriptText must be a string');
      if (!state.manifest) throw new Error('trace: no manifest set');
      const locked = collectLockedValues(state.manifest, tables || []);
      const claims = extractNumericClaims(manuscriptText);
      state.trace = traceClaims(claims, locked);
      return state.trace;
    },
    snapshot() {
      return { manifest: state.manifest, verification: state.verification, trace: state.trace };
    },
  };

  try {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order,
      text: () => {
        const body = summarizeLedger(state);
        return `Artifact context ledger (deterministic, re-executable):\n${body}`;
      },
    });
  } catch (error) {
    // 同一 scope 上已有同名 section（例如宿主已装配过本插件）：复用已装配的实例，不再重复注册。
    const raced = resolveInstalledService(ctx);
    if (raced) return raced;
    throw error;
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }
  installed.set(ctx, service);
  return service;
}

export default { name, inject, apply };