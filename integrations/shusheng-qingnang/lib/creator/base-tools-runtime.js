// Built-in in-process base tools mounted into non-empty-tool generated Agent presets
// so every SageMed agent is a strict capability superset of the base host even inside
// non-interactive Windows sandboxes where external pwsh/node subprocesses fail DLL init (0xC0000142).
// - med_calc: zero-shell, zero-network deterministic scientific calculator executed inside
//   a disposable worker_threads.Worker (bounded V8 heap resourceLimits + isolated rejection
//   handling) running vm.compileFunction inside a codeGeneration:false VM realm with
//   pre-captured intrinsics and native ctx.fs workspace file preloading.
// - med_http_query: mounted ONLY when @deepseek-ai/dsh-tool-web is selected;
//   read-only public scientific API GET/POST (JSON/GraphQL/text) client with
//   defense-in-depth SSRF protection, pinned-IP direct connections (anti-DNS-rebinding),
//   cross-origin redirect header/body/downgrade guards, header filtering, exogenous
//   error-code normalization, and hard byte/timeout caps, wired into native-web guard.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import {Worker} from 'node:worker_threads';
import zlib from 'node:zlib';

export const MAX_CALC_FILES = 16;
export const MAX_CALC_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_CALC_OUTPUT_BYTES = 128 * 1024;
export const MAX_HTTP_REDIRECTS = 5;
export const DEFAULT_HTTP_TIMEOUT_MS = 25000;
export const MAX_HTTP_TIMEOUT_MS = 60000;
export const DEFAULT_HTTP_MAX_BYTES = 131072;
export const MAX_HTTP_MAX_BYTES = 262144;

const ALLOWED_CALC_FORMATS = new Set(['auto', 'json', 'csv', 'tsv', 'text']);

const BLOCKED_REQ_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie',
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'content-length',
  'upgrade', 'te', 'trailer', 'x-forwarded-for', 'x-forwarded-host',
  'x-forwarded-proto', 'x-real-ip', 'forwarded',
]);

const BLOCKED_HOSTNAMES = new Set([
  'localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback',
  'metadata.google.internal', 'metadata.goog', 'metadata', 'instance-data',
]);

export function isPrivateIpv4(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function expandIpv6(ip) {
  const lower = String(ip).toLowerCase().split('%')[0];
  const v4Mapped = lower.match(/^(.*):(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Mapped) {
    const nums = v4Mapped[2].split('.').map(Number);
    if (nums.length !== 4 || nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((nums[0] << 8) | nums[1]).toString(16);
    const lo = ((nums[2] << 8) | nums[3]).toString(16);
    return expandIpv6(v4Mapped[1] + ':' + hi + ':' + lo);
  }
  const halves = lower.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const parsed = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1));
  return parsed.some(v => v < 0) ? null : parsed;
}

// Strict IANA public-unicast allowlist for IPv6 (2000::/3 minus special-purpose sub-blocks),
// blocking loopback, ULA, link-local, NAT64, SIIT, 6to4, Teredo, Discard-Only, documentation, etc.
export function isPrivateIp(raw) {
  const ip = String(raw || '').trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) {
    const g = expandIpv6(ip);
    if (!g) return true;
    // Must lie in IANA Global Unicast 2000::/3 (0x2000..0x3fff)
    if ((g[0] & 0xe000) !== 0x2000) return true;
    // Exclude special-purpose blocks inside 2000::/3:
    if (g[0] === 0x2001 && g[1] === 0x0000) return true; // Teredo 2001::/32
    if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0x0000) return true; // Benchmarking 2001:2::/48
    if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true; // ORCHID 2001:10::/28
    if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0020) return true; // ORCHIDv2 2001:20::/28
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // Documentation 2001:db8::/32
    if (g[0] === 0x2002) return true; // 6to4 2002::/16 (can embed private IPv4)
    return false;
  }
  return true;
}

function hostMatchesNoProxy(host, port) {
  const raw = process.env.NO_PROXY || process.env.no_proxy || '';
  if (!raw.trim()) return false;
  for (const entry of raw.split(',')) {
    const token = entry.trim().toLowerCase();
    if (!token) continue;
    if (token === '*') return true;
    const [patHost, patPort] = token.includes(':') && !token.startsWith('[') ? token.split(':') : [token, ''];
    if (patPort && String(port) !== patPort) continue;
    const clean = patHost.replace(/^\./, '');
    if (host === clean || host.endsWith('.' + clean)) return true;
  }
  return false;
}

function isValidHttpProxyUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function hasProxyForUrl(url) {
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (hostMatchesNoProxy(host, port)) return false;
  if (url.protocol === 'https:') {
    return isValidHttpProxyUrl(process.env.HTTPS_PROXY) || isValidHttpProxyUrl(process.env.https_proxy);
  }
  if (url.protocol === 'http:') {
    return isValidHttpProxyUrl(process.env.HTTP_PROXY) || isValidHttpProxyUrl(process.env.http_proxy);
  }
  return false;
}

export async function assertPublicHttpUrl(rawUrl, lookupFn = dns.lookup, options = {}) {
  const allowProxyUnresolvedDns = options?.allowProxyUnresolvedDns === true;
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    throw Object.assign(new Error('Invalid URL supplied to med_http_query.'), {code: 'INVALID_URL'});
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw Object.assign(new Error('med_http_query only supports http:// and https:// URLs.'), {code: 'UNSUPPORTED_PROTOCOL'});
  }
  if (url.username || url.password) {
    throw Object.assign(new Error('Embedded credentials in URLs are not allowed.'), {code: 'FORBIDDEN_URL_CREDENTIALS'});
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const unbracketed = host.replace(/^\[|\]$/g, '');
  if (
    !unbracketed ||
    BLOCKED_HOSTNAMES.has(unbracketed) ||
    unbracketed.endsWith('.localhost') ||
    unbracketed.endsWith('.local') ||
    unbracketed.endsWith('.internal') ||
    unbracketed.endsWith('.home.arpa') ||
    unbracketed.endsWith('.lan') ||
    unbracketed.endsWith('.localdomain')
  ) {
    throw Object.assign(new Error(`Access to local/internal host "${host}" is blocked.`), {code: 'SSRF_BLOCKED'});
  }
  if (net.isIP(unbracketed)) {
    if (isPrivateIp(unbracketed)) {
      throw Object.assign(new Error(`Access to non-public IP address "${unbracketed}" is blocked.`), {code: 'SSRF_BLOCKED'});
    }
    return {url, resolvedRecords: [{address: unbracketed, family: net.isIP(unbracketed)}]};
  }
  // Reject single-label hostnames (e.g. "intranet", "redis") — never public Internet domains
  if (!unbracketed.includes('.')) {
    throw Object.assign(new Error(`Single-label/internal hostname "${host}" is blocked.`), {code: 'SSRF_BLOCKED'});
  }
  let records;
  try {
    records = await lookupFn(unbracketed, {all: true});
  } catch (err) {
    if (err?.code === 'SSRF_BLOCKED') throw err;
    if (allowProxyUnresolvedDns && hasProxyForUrl(url)) {
      return {url, resolvedRecords: null};
    }
    const code = typeof err?.code === 'string' ? err.code : 'ENOTFOUND';
    throw Object.assign(new Error(`DNS lookup failed for "${host}": ${err?.message || code}`), {code});
  }
  if (!Array.isArray(records) || !records.length) {
    throw Object.assign(new Error(`DNS lookup returned no addresses for "${host}".`), {code: 'ENOTFOUND'});
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw Object.assign(new Error(`Host "${host}" resolves to non-public IP "${rec.address}" and is blocked.`), {code: 'SSRF_BLOCKED'});
    }
  }
  return {url, resolvedRecords: records};
}

function formatUnknownError(err) {
  if (err instanceof Error) return err.message || err.name || 'Error';
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    if (typeof err.message === 'string' && err.message.trim()) return err.message;
    if (typeof err.reason === 'string' && err.reason.trim()) return err.reason;
    if (typeof err.kind === 'string' && err.kind.trim()) return `Request aborted (${err.kind}).`;
    try { return JSON.stringify(err); } catch {}
  }
  return String(err);
}

function normalizeTransportError(err, timeoutSignal, callerSignal) {
  if (err && typeof err === 'object' && typeof err.code === 'string' && /^[A-Z][A-Z0-9_]{1,64}$/.test(err.code)) {
    return err instanceof Error ? err : Object.assign(new Error(formatUnknownError(err)), {code: err.code});
  }
  if (timeoutSignal?.aborted && !callerSignal?.aborted) {
    return Object.assign(new Error('HTTP request timed out.'), {code: 'ETIMEDOUT'});
  }
  if (callerSignal?.aborted && !(err instanceof Error)) {
    return Object.assign(new Error(formatUnknownError(err)), {code: 'ABORT_ERR'});
  }
  const causeCode = typeof err?.cause?.code === 'string' ? err.cause.code : null;
  if (causeCode && /^[A-Z][A-Z0-9_]{1,64}$/.test(causeCode)) {
    return Object.assign(new Error(err?.message || causeCode), {code: causeCode});
  }
  return err instanceof Error ? err : new Error(formatUnknownError(err));
}

async function readBoundedFetchBody(response, maxBytes, signal) {
  if (!response.body) return {buffer: Buffer.alloc(0), truncated: false};
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new Error('Request aborted');
      const {done, value} = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      if (total + buf.length > maxBytes) {
        const keep = Math.max(0, maxBytes - total);
        if (keep > 0) chunks.push(buf.subarray(0, keep));
        total = maxBytes;
        truncated = true;
        try { await reader.cancel(); } catch {}
        break;
      }
      chunks.push(buf);
      total += buf.length;
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return {buffer: Buffer.concat(chunks, total), truncated};
}

// Direct pinned-IP HTTP/HTTPS request via Node core modules to prevent DNS-rebinding TOCTOU.
// Supports IPv6 bracketed hosts and safe bounded gzip/deflate/br decompression (anti-zip-bomb).
function requestPinnedDirect({url, resolvedRecords, method, headers, body, maxBytes, signal}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? Object.assign(new Error('Request aborted'), {code: 'ABORT_ERR'}));
      return;
    }
    const pinned = resolvedRecords[0];
    const mod = url.protocol === 'https:' ? https : http;
    const headerObj = {};
    for (const [k, v] of headers.entries()) headerObj[k] = v;
    headerObj.host = url.host;
    if (!Object.keys(headerObj).some(k => k.toLowerCase() === 'accept-encoding')) {
      headerObj['accept-encoding'] = 'gzip, deflate, br';
    }
    const bodyBuf = method === 'POST' && body !== undefined ? Buffer.from(body, 'utf8') : null;
    if (bodyBuf !== null) headerObj['content-length'] = String(bodyBuf.byteLength);
    const unbracketedHost = url.hostname.replace(/^\[|\]$/g, '');

    let settled = false;
    let activeStream = null;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      fn(val);
    };
    const req = mod.request({
      protocol: url.protocol,
      hostname: unbracketedHost,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      headers: headerObj,
      servername: url.protocol === 'https:' && !net.isIP(unbracketedHost) ? unbracketedHost : undefined,
      lookup: (_host, opts, cb) => {
        const callback = typeof opts === 'function' ? opts : cb;
        if (typeof opts === 'object' && opts?.all) {
          callback(null, resolvedRecords.map(r => ({address: r.address, family: r.family})));
        } else {
          callback(null, pinned.address, pinned.family);
        }
      },
    }, (res) => {
      const status = res.statusCode ?? 0;
      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        resHeaders.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      }
      if ([301, 302, 303, 307, 308].includes(status) && resHeaders.get('location')) {
        res.destroy();
        finish(resolvePromise, {status, headers: resHeaders, buffer: Buffer.alloc(0), truncated: false});
        return;
      }
      const encoding = (resHeaders.get('content-encoding') || '').toLowerCase().trim();
      let stream = res;
      let decompressor = null;
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        decompressor = zlib.createGunzip();
      } else if (encoding === 'deflate') {
        decompressor = zlib.createInflate();
      } else if (encoding === 'br') {
        decompressor = zlib.createBrotliDecompress();
      }
      if (decompressor) {
        activeStream = decompressor;
        res.on('error', (err) => {
          if (!truncated) {
            decompressor.destroy();
            finish(rejectPromise, err);
          }
        });
        res.pipe(decompressor);
        stream = decompressor;
      } else {
        activeStream = res;
      }
      const chunks = [];
      let total = 0;
      let truncated = false;
      stream.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (total + buf.length > maxBytes) {
          const keep = Math.max(0, maxBytes - total);
          if (keep > 0) chunks.push(buf.subarray(0, keep));
          total = maxBytes;
          truncated = true;
          try { if (decompressor) decompressor.destroy(); } catch {}
          try { res.destroy(); } catch {}
          finish(resolvePromise, {status, headers: resHeaders, buffer: Buffer.concat(chunks, total), truncated});
          return;
        }
        chunks.push(buf);
        total += buf.length;
      });
      stream.on('end', () => {
        finish(resolvePromise, {status, headers: resHeaders, buffer: Buffer.concat(chunks, total), truncated});
      });
      stream.on('error', (err) => {
        if (truncated) {
          finish(resolvePromise, {status, headers: resHeaders, buffer: Buffer.concat(chunks, total), truncated});
        } else {
          try { res.destroy(); } catch {}
          finish(rejectPromise, err);
        }
      });
    });

    const onAbort = () => {
      const reason = signal.reason ?? Object.assign(new Error('Request aborted'), {code: 'ABORT_ERR'});
      try { activeStream?.destroy(); } catch {}
      req.destroy(reason);
      finish(rejectPromise, reason);
    };
    signal?.addEventListener?.('abort', onAbort, {once: true});
    req.on('error', (err) => finish(rejectPromise, err));
    if (bodyBuf !== null) req.write(bodyBuf);
    req.end();
  });
}

// Disposable worker source: executes user JS inside an isolated V8 heap + isolated
// vm.createContext(codeGeneration:false) + vm.compileFunction (zero code interpolation),
// capturing JSON/Number/String intrinsics BEFORE user code runs and catching all throws
// and unhandled rejections inside the worker so nothing can hang, spoof, or crash Host.
const CALC_WORKER_SOURCE = `import vm from 'node:vm';
import {parentPort, workerData} from 'node:worker_threads';

let posted = false;
function reply(obj) {
  if (posted) return;
  posted = true;
  try {
    parentPort.postMessage(JSON.stringify(obj));
  } catch {
    parentPort.postMessage(JSON.stringify({ok: false, error: 'Failed to serialize med_calc result.', code: 'SERIALIZE_ERROR'}));
  }
}

process.on('unhandledRejection', (err) => {
  const code = err && typeof err === 'object' && typeof err.code === 'string' && err.code.includes('DYNAMIC_IMPORT')
    ? 'DYNAMIC_IMPORT_DISABLED'
    : 'UNHANDLED_REJECTION';
  const msg = err instanceof Error ? err.message : 'Unhandled Promise rejection inside med_calc (async/dynamic import is disabled).';
  reply({ok: false, error: msg, code});
  process.exit(0);
});
process.on('uncaughtException', (err) => {
  const msg = err instanceof Error ? err.message : 'Uncaught exception inside med_calc.';
  reply({ok: false, error: msg, code: 'CALC_ERROR'});
  process.exit(0);
});

const VM_BOOTSTRAP = \`
'use strict';
const _JSONStringify = JSON.stringify;
const _JSONParse = JSON.parse;
const _Number = Number;
const _isFinite = Number.isFinite;
const _isNaN = Number.isNaN;
const _isSafeInteger = Number.isSafeInteger;
const _isArray = Array.isArray;
const _String = String;
const _Error = Error;
const _ArrayFrom = Array.from;
const _hasOwn = Object.prototype.hasOwnProperty;
const _Math = Math;
const _toNum = x => (x === null || x === undefined || typeof x === 'boolean' || (typeof x === 'string' && x.trim() === '')) ? NaN : _Number(x);

function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const s = _String(text ?? '').replace(/^\\\\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell); cell = '';
    } else if (ch === '\\\\r') {
      if (s[i + 1] === '\\\\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else if (ch === '\\\\n') {
      row.push(cell); rows.push(row); row = []; cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  while (rows.length > 0 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') {
    rows.pop();
  }
  if (rows.length === 0) return [];
  const usedHeaders = Object.create(null);
  const header = rows[0].map((h, idx) => {
    const base = h.trim() || ('col_' + idx);
    if (!_hasOwn.call(usedHeaders, base)) {
      usedHeaders[base] = 1;
      return base;
    }
    let n = usedHeaders[base] + 1;
    while (_hasOwn.call(usedHeaders, base + '_' + n)) n++;
    usedHeaders[base] = n;
    const unique = base + '_' + n;
    usedHeaders[unique] = 1;
    return unique;
  });
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const line = rows[r];
    if (line.length === 1 && line[0].trim() === '') continue;
    const obj = Object.create(null);
    for (let c = 0; c < header.length; c++) {
      const raw = c < line.length ? line[c].trim() : '';
      if (raw === '') { obj[header[c]] = null; continue; }
      if (/^-?0\\\\d/.test(raw)) { obj[header[c]] = raw; continue; }
      if (/^-?\\\\d+$/.test(raw)) {
        const num = _Number(raw);
        obj[header[c]] = _isSafeInteger(num) ? num : raw;
        continue;
      }
      if (/^-?(?:\\\\d+\\\\.?\\\\d*|\\\\.\\\\d+)(?:[eE][+-]?\\\\d+)?$/.test(raw)) {
        const num = _Number(raw);
        obj[header[c]] = (!_isNaN(num) && _isFinite(num)) ? num : raw;
        continue;
      }
      obj[header[c]] = raw;
    }
    out.push(obj);
  }
  return out;
}

const stats = Object.freeze({
  parseCsv: (text) => parseDelimited(text, ','),
  parseTsv: (text) => parseDelimited(text, '\\\\t'),
  sum(arr) { let s = 0; for (const x of arr) s += _toNum(x); return s; },
  mean(arr) { if (!arr.length) return NaN; return stats.sum(arr) / arr.length; },
  variance(arr, ddof = 1) {
    if (arr.length <= ddof) return NaN;
    const m = stats.mean(arr);
    if (_isNaN(m)) return NaN;
    let ss = 0;
    for (const x of arr) { const d = _toNum(x) - m; ss += d * d; }
    return ss / (arr.length - ddof);
  },
  sd(arr, ddof = 1) { return _Math.sqrt(stats.variance(arr, ddof)); },
  median(arr) { return stats.quantile(arr, 0.5); },
  quantile(arr, q) {
    if (!arr.length || !(q >= 0 && q <= 1)) return NaN;
    const nums = _ArrayFrom(arr, _toNum);
    for (let i = 0; i < nums.length; i++) if (_isNaN(nums[i])) return NaN;
    const sorted = nums.sort((a, b) => a - b);
    const pos = (sorted.length - 1) * q;
    const lo = _Math.floor(pos), hi = _Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  },
  erfc(x) {
    const z = _Math.abs(x);
    const t = 1 / (1 + 0.5 * z);
    const ans = t * _Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 +
      t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 +
      t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
    return x >= 0 ? ans : 2 - ans;
  },
  normalCdf(x) { return 0.5 * stats.erfc(-x / _Math.SQRT2); },
  solveLinear(A, b) {
    if (!_isArray(A) || !_isArray(b) || A.length === 0 || b.length !== A.length) {
      throw new _Error('Invalid matrix dimensions in solveLinear');
    }
    const n = A.length;
    const M = A.map((row, i) => {
      if (!_isArray(row) || row.length !== n) throw new _Error('Non-square matrix in solveLinear');
      const r = row.map(_toNum);
      const bi = _toNum(b[i]);
      if (!_isFinite(bi) || r.some(v => !_isFinite(v))) throw new _Error('Non-finite value in solveLinear');
      return [...r, bi];
    });
    for (let col = 0; col < n; col++) {
      let pivot = col;
      for (let r = col + 1; r < n; r++) {
        if (_Math.abs(M[r][col]) > _Math.abs(M[pivot][col])) pivot = r;
      }
      if (!(_Math.abs(M[pivot][col]) >= 1e-15)) throw new _Error('Singular matrix in solveLinear');
      if (pivot !== col) { const tmp = M[col]; M[col] = M[pivot]; M[pivot] = tmp; }
      const diag = M[col][col];
      for (let c = col; c <= n; c++) M[col][c] /= diag;
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const factor = M[r][col];
        for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
      }
    }
    return M.map(row => row[n]);
  },
  invertMatrix(A) {
    if (!_isArray(A) || A.length === 0) throw new _Error('Invalid matrix dimensions in invertMatrix');
    const n = A.length;
    const M = A.map((row, i) => {
      if (!_isArray(row) || row.length !== n) throw new _Error('Non-square matrix in invertMatrix');
      const r = row.map(_toNum);
      if (r.some(v => !_isFinite(v))) throw new _Error('Non-finite value in invertMatrix');
      return [...r, ..._ArrayFrom({length: n}, (_, j) => (i === j ? 1 : 0))];
    });
    for (let col = 0; col < n; col++) {
      let pivot = col;
      for (let r = col + 1; r < n; r++) {
        if (_Math.abs(M[r][col]) > _Math.abs(M[pivot][col])) pivot = r;
      }
      if (!(_Math.abs(M[pivot][col]) >= 1e-15)) throw new _Error('Singular matrix in invertMatrix');
      if (pivot !== col) { const tmp = M[col]; M[col] = M[pivot]; M[pivot] = tmp; }
      const diag = M[col][col];
      for (let c = col; c < 2 * n; c++) M[col][c] /= diag;
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const factor = M[r][col];
        for (let c = col; c < 2 * n; c++) M[r][c] -= factor * M[col][c];
      }
    }
    return M.map(row => row.slice(n));
  },
});

(function __makeRunner(payloadJsonStr) {
  let payload;
  let data;
  const rawFiles = Object.create(null);
  const files = Object.create(null);
  let preloadError = null;
  try {
    payload = _JSONParse(payloadJsonStr);
    data = payload.data;
    for (const item of payload.files) {
      rawFiles[item.key] = item.text;
      let parsed = item.text;
      try {
        if (item.format === 'json') parsed = _JSONParse(item.text);
        else if (item.format === 'csv') parsed = parseDelimited(item.text, ',');
        else if (item.format === 'tsv') parsed = parseDelimited(item.text, '\\\\t');
      } catch (parseErr) {
        preloadError = 'Failed to parse preloaded file "' + item.key + '" as ' + item.format + ': ' + (typeof parseErr?.message === 'string' ? parseErr.message : _String(parseErr));
        break;
      }
      files[item.key] = parsed;
      for (const alias of (item.aliases || [])) {
        if (alias && !_hasOwn.call(files, alias)) {
          files[alias] = parsed;
          rawFiles[alias] = item.text;
        }
      }
    }
  } catch (e) {
    preloadError = 'Failed to decode calculation input payload: ' + (typeof e?.message === 'string' ? e.message : _String(e));
  }
  const logs = [];
  let logBytes = 0;
  const pushLog = (...args) => {
    if (logs.length >= 200 || logBytes >= 65536) return;
    const line = args.map(a => typeof a === 'string' ? a : (() => { try { return _JSONStringify(a); } catch { return _String(a); } })()).join(' ');
    logBytes += line.length;
    logs.push(line.slice(0, 4096));
  };
  const safeConsole = Object.freeze({log: pushLog, info: pushLog, warn: pushLog, error: pushLog});

  return function __execute(userFn) {
    if (preloadError !== null) {
      return _JSONStringify({ok: false, error: _String(preloadError).slice(0, 4096), code: 'FILE_PARSE_ERROR'});
    }
    try {
      const value = userFn(data, files, rawFiles, stats, safeConsole);
      if (value && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function') {
        if (typeof value.catch === 'function') value.catch(() => {});
        return _JSONStringify({
          ok: false,
          error: 'med_calc is synchronous; Promise/async values and dynamic import() are not supported.',
          code: 'ASYNC_NOT_SUPPORTED',
        });
      }
      if (value === undefined) {
        pushLog('Hint: script returned undefined (serialized as null); use an explicit return statement in multi-statement scripts.');
      }
      let nonFiniteCount = 0;
      const serialized = _JSONStringify({
        ok: true,
        result: value === undefined ? null : value,
        logs,
      }, (_k, v) => {
        if (typeof v === 'number' && !_isFinite(v)) { nonFiniteCount++; return null; }
        return v;
      });
      if (nonFiniteCount > 0) {
        const parsedOut = _JSONParse(serialized);
        parsedOut.logs.push('Warning: ' + nonFiniteCount + ' non-finite number(s) (NaN/Infinity) were serialized as null.');
        return _JSONStringify(parsedOut);
      }
      return serialized;
    } catch (err) {
      let msg = 'Calculation error';
      let code = 'CALC_ERROR';
      try {
        if (err instanceof _Error) {
          msg = typeof err.message === 'string' ? err.message : _String(err);
          code = typeof err.code === 'string' ? err.code : (typeof err.name === 'string' ? err.name : 'CALC_ERROR');
        } else if (typeof err === 'string') {
          msg = err;
        } else if (err && typeof err === 'object') {
          msg = typeof err.message === 'string' ? err.message : _String(err);
          if (typeof err.code === 'string') code = err.code;
          else if (typeof err.name === 'string') code = err.name;
        } else {
          msg = _String(err);
        }
      } catch {
        msg = 'Thrown value could not be converted to string.';
        code = 'CALC_ERROR';
      }
      return _JSONStringify({ok: false, error: _String(msg).slice(0, 4096), code: _String(code).slice(0, 128)});
    }
  };
})
\`;

(function main() {
  const {code, payloadJson, timeoutMs, maxOutputBytes} = workerData;
  const vmContext = vm.createContext(Object.create(null), {
    codeGeneration: {strings: false, wasm: false},
    microtaskMode: 'afterEvaluate',
  });
  try {
    const makeRunner = new vm.Script(VM_BOOTSTRAP, {filename: 'med_calc_bootstrap.js'}).runInContext(vmContext, {timeout: timeoutMs});
    const executeInVm = makeRunner(payloadJson);
    const trimmed = String(code ?? '').trim();
    const exprCandidate = trimmed.replace(/[;\\s]+$/, '');
    const params = ['data', 'files', 'rawFiles', 'stats', 'console'];
    let userFn;
    try {
      if (!exprCandidate) throw new SyntaxError('Empty expression');
      userFn = vm.compileFunction(\`'use strict';\\nreturn (\\n\${exprCandidate}\\n);\`, params, {parsingContext: vmContext, filename: 'med_calc.js'});
    } catch (exprErr) {
      if (exprErr?.name !== 'SyntaxError') throw exprErr;
      try {
        userFn = vm.compileFunction(\`'use strict';\\n\${trimmed}\`, params, {parsingContext: vmContext, filename: 'med_calc.js'});
      } catch (bodyErr) {
        const syntaxMsg = typeof bodyErr?.message === 'string' ? bodyErr.message : 'Syntax error in med_calc code.';
        reply({ok: false, error: syntaxMsg.slice(0, 4096), code: 'SYNTAX_ERROR'});
        return;
      }
    }
    const rawOut = vm.runInContext('(() => { const e = __exec, f = __fn; delete globalThis.__exec; delete globalThis.__fn; return e(f); })()', Object.assign(vmContext, {__exec: executeInVm, __fn: userFn}), {timeout: timeoutMs});
    if (typeof rawOut !== 'string') {
      reply({ok: false, error: 'med_calc produced a non-JSON-serializable result.', code: 'CALC_ERROR'});
      return;
    }
    if (Buffer.byteLength(rawOut, 'utf8') > maxOutputBytes) {
      reply({ok: false, error: \`med_calc output exceeded \${maxOutputBytes} bytes; summarize or slice the returned result.\`, code: 'OUTPUT_TOO_LARGE'});
      return;
    }
    const parsed = JSON.parse(rawOut);
    if (parsed && parsed.ok === true) {
      reply({
        ok: true,
        result: parsed.result === undefined ? null : parsed.result,
        logs: Array.isArray(parsed.logs) ? parsed.logs.map(x => String(x)).slice(0, 200) : [],
      });
    } else {
      reply({
        ok: false,
        error: typeof parsed?.error === 'string' ? parsed.error : 'Calculation failed.',
        code: typeof parsed?.code === 'string' ? parsed.code : 'CALC_ERROR',
      });
    }
  } catch (err) {
    const isHostErr = err instanceof Error;
    const msg = isHostErr ? err.message : 'Calculation error';
    const code = isHostErr
      ? (typeof err.code === 'string' ? err.code : (err.message?.includes('timed out') ? 'CALC_TIMEOUT' : (err.name || 'CALC_ERROR')))
      : 'CALC_ERROR';
    reply({ok: false, error: String(msg).slice(0, 4096), code: String(code).slice(0, 128)});
  }
})();
`;

export function runIsolatedCalc(code, payloadJson, timeoutMs = 10000, signal = undefined) {
  const clampedMs = Number.isInteger(timeoutMs) ? Math.min(15000, Math.max(100, timeoutMs)) : 10000;
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise({ok: false, error: 'Calculation aborted.', code: 'ABORT_ERR'});
      return;
    }
    const worker = new Worker(CALC_WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      env: {},
      workerData: {code: String(code ?? ''), payloadJson: String(payloadJson), timeoutMs: clampedMs, maxOutputBytes: MAX_CALC_OUTPUT_BYTES},
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 16,
        codeRangeSizeMb: 16,
      },
    });
    let settled = false;
    let hardTimer;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      signal?.removeEventListener?.('abort', onAbort);
      resolvePromise(val);
    };
    const onAbort = () => {
      void worker.terminate().catch(() => {});
      finish({ok: false, error: 'Calculation aborted.', code: 'ABORT_ERR'});
    };
    signal?.addEventListener?.('abort', onAbort, {once: true});
    hardTimer = setTimeout(() => {
      void worker.terminate().catch(() => {});
      finish({ok: false, error: `Script execution timed out after ${clampedMs}ms.`, code: 'CALC_TIMEOUT'});
    }, clampedMs + 350);
    hardTimer.unref?.();

    worker.on('message', (raw) => {
      void worker.terminate().catch(() => {});
      try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : null;
        if (parsed && parsed.ok === true) {
          finish({
            ok: true,
            result: parsed.result === undefined ? null : parsed.result,
            logs: Array.isArray(parsed.logs) ? parsed.logs.map(x => String(x)).slice(0, 200) : [],
          });
        } else {
          finish({
            ok: false,
            error: typeof parsed?.error === 'string' ? parsed.error : 'Calculation failed.',
            code: typeof parsed?.code === 'string' ? parsed.code : 'CALC_ERROR',
          });
        }
      } catch {
        finish({ok: false, error: 'Invalid calculation response.', code: 'CALC_ERROR'});
      }
    });
    worker.on('error', (err) => {
      const code = typeof err?.code === 'string' ? err.code : 'CALC_WORKER_ERROR';
      const isOom = /heap|memory|allocation|ERR_WORKER_OUT_OF_MEMORY/i.test(`${code} ${err?.message || ''}`);
      finish({
        ok: false,
        error: isOom ? 'Calculation exceeded isolated memory limit.' : (err?.message || 'Calculation worker error.'),
        code: isOom ? 'CALC_OOM' : code,
      });
    });
    worker.on('exit', (exitCode) => {
      if (!settled) {
        finish({
          ok: false,
          error: exitCode === 0 ? 'Calculation terminated without result.' : `Calculation worker exited abnormally (${exitCode}).`,
          code: 'CALC_WORKER_EXIT',
        });
      }
    });
  });
}

export async function executeMedHttpQuery(args, exec, deps = {}) {
  const customFetch = deps.fetch;
  const lookupFn = deps.lookup ?? dns.lookup;
  if (exec?.signal?.aborted) {
    throw normalizeTransportError(exec.signal.reason ?? Object.assign(new Error('HTTP request aborted.'), {code: 'ABORT_ERR'}), null, exec.signal);
  }
  let method = 'GET';
  if (args?.method !== undefined && args?.method !== null) {
    if (typeof args.method !== 'string') {
      throw Object.assign(new Error('HTTP method must be "GET" or "POST".'), {code: 'INVALID_METHOD'});
    }
    const upper = args.method.trim().toUpperCase();
    if (!['GET', 'POST'].includes(upper)) {
      throw Object.assign(new Error(`Unsupported HTTP method "${args.method}"; only GET and POST are permitted.`), {code: 'INVALID_METHOD'});
    }
    method = upper;
  }
  if (method === 'GET' && args?.body !== undefined && args?.body !== null) {
    throw Object.assign(new Error('GET requests cannot carry a body; set method to "POST".'), {code: 'INVALID_ARGS'});
  }
  const timeoutMs = Number.isInteger(args?.timeoutMs)
    ? Math.min(MAX_HTTP_TIMEOUT_MS, Math.max(1000, args.timeoutMs))
    : DEFAULT_HTTP_TIMEOUT_MS;
  const maxBytes = Number.isInteger(args?.maxBytes)
    ? Math.min(MAX_HTTP_MAX_BYTES, Math.max(1024, args.maxBytes))
    : DEFAULT_HTTP_MAX_BYTES;
  const reqHeaders = new Headers();
  const customHeaderKeys = [];
  if (args?.headers !== undefined && args?.headers !== null) {
    if (typeof args.headers !== 'object' || Array.isArray(args.headers)) {
      throw Object.assign(new Error('headers must be a plain key-value object.'), {code: 'INVALID_HEADER'});
    }
    for (const [k, v] of Object.entries(args.headers)) {
      const lower = k.toLowerCase().trim();
      if (!lower || BLOCKED_REQ_HEADERS.has(lower)) {
        throw Object.assign(new Error(`Header "${k}" is not permitted in med_http_query.`), {code: 'FORBIDDEN_HEADER'});
      }
      if (typeof v !== 'string' || /[\r\n\0]/.test(v)) {
        throw Object.assign(new Error(`Invalid header value for "${k}".`), {code: 'INVALID_HEADER'});
      }
      reqHeaders.set(k, v);
      customHeaderKeys.push(lower);
    }
  }
  if (!reqHeaders.has('accept')) reqHeaders.set('accept', 'application/json, text/plain;q=0.9, */*;q=0.5');
  let serializedBody;
  if (method === 'POST' && args?.body !== undefined && args?.body !== null) {
    if (typeof args.body === 'string') {
      serializedBody = args.body;
      if (!reqHeaders.has('content-type')) reqHeaders.set('content-type', 'text/plain; charset=utf-8');
    } else {
      serializedBody = JSON.stringify(args.body);
      if (!reqHeaders.has('content-type')) reqHeaders.set('content-type', 'application/json');
    }
    if (Buffer.byteLength(serializedBody, 'utf8') > 512 * 1024) {
      throw Object.assign(new Error('POST body exceeds 512 KiB limit.'), {code: 'BODY_TOO_LARGE'});
    }
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = exec?.signal ? AbortSignal.any([exec.signal, timeoutSignal]) : timeoutSignal;
  let current = await assertPublicHttpUrl(args?.url, lookupFn, {allowProxyUnresolvedDns: method === 'GET'});
  let currentMethod = method;
  let currentBody = serializedBody;
  let status = 0;
  let resHeaders = new Headers();
  let buffer = Buffer.alloc(0);
  let truncated = false;

  try {
    for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop++) {
      combinedSignal.throwIfAborted();
      const usePinnedDirect = !customFetch && !hasProxyForUrl(current.url) && Array.isArray(current.resolvedRecords) && current.resolvedRecords.length > 0;
      if (usePinnedDirect) {
        const res = await requestPinnedDirect({
          url: current.url,
          resolvedRecords: current.resolvedRecords,
          method: currentMethod,
          headers: reqHeaders,
          body: currentMethod === 'POST' ? currentBody : undefined,
          maxBytes,
          signal: combinedSignal,
        });
        status = res.status;
        resHeaders = res.headers;
        buffer = res.buffer;
        truncated = res.truncated;
      } else {
        const fetchFn = customFetch ?? globalThis.fetch;
        const response = await fetchFn(current.url.toString(), {
          method: currentMethod,
          headers: reqHeaders,
          body: currentMethod === 'POST' ? currentBody : undefined,
          redirect: 'manual',
          signal: combinedSignal,
        });
        status = response.status;
        resHeaders = response.headers;
        if (!([301, 302, 303, 307, 308].includes(status) && resHeaders.get('location'))) {
          const bounded = await readBoundedFetchBody(response, maxBytes, combinedSignal);
          buffer = bounded.buffer;
          truncated = bounded.truncated;
        } else {
          try { await response.body?.cancel(); } catch {}
        }
      }

      if ([301, 302, 303, 307, 308].includes(status)) {
        const loc = resHeaders.get('location');
        if (!loc) break;
        if (hop === MAX_HTTP_REDIRECTS) {
          throw Object.assign(new Error('Too many redirects.'), {code: 'TOO_MANY_REDIRECTS'});
        }
        let nextRawUrl;
        try {
          nextRawUrl = new URL(loc, current.url).toString();
        } catch {
          throw Object.assign(new Error('Invalid redirect Location URL.'), {code: 'INVALID_REDIRECT_URL'});
        }
        const nextMethod = ([301, 302, 303].includes(status) && currentMethod === 'POST') ? 'GET' : currentMethod;
        const nextChecked = await assertPublicHttpUrl(nextRawUrl, lookupFn, {allowProxyUnresolvedDns: nextMethod === 'GET'});
        // Never allow HTTPS -> HTTP protocol downgrade on redirect
        if (current.url.protocol === 'https:' && nextChecked.url.protocol === 'http:') {
          throw Object.assign(new Error('HTTPS to HTTP redirect downgrade is blocked.'), {code: 'INSECURE_REDIRECT_DOWNGRADE'});
        }
        const crossOrigin = nextChecked.url.origin !== current.url.origin;
        if (crossOrigin) {
          for (const key of customHeaderKeys) reqHeaders.delete(key);
          reqHeaders.set('accept', 'application/json, text/plain;q=0.9, */*;q=0.5');
          if ([307, 308].includes(status) && currentMethod === 'POST' && currentBody !== undefined) {
            throw Object.assign(new Error('Cross-origin 307/308 redirect preserving POST body is blocked.'), {code: 'CROSS_ORIGIN_POST_REDIRECT_BLOCKED'});
          }
        }
        if ([301, 302, 303].includes(status) && currentMethod === 'POST') {
          currentMethod = 'GET';
          currentBody = undefined;
          reqHeaders.delete('content-type');
        }
        current = nextChecked;
        continue;
      }
      break;
    }
  } catch (err) {
    throw normalizeTransportError(err, timeoutSignal, exec?.signal);
  }

function decodeUtf8Safe(buffer, truncated) {
  if (!truncated || buffer.length === 0) return buffer.toString('utf8');
  let end = buffer.length;
  let tail = 0;
  while (tail < 4 && end - tail > 0 && (buffer[end - 1 - tail] & 0xC0) === 0x80) tail++;
  if (end - 1 - tail >= 0) {
    const lead = buffer[end - 1 - tail];
    const seqLen = (lead & 0x80) === 0 ? 1
      : (lead & 0xE0) === 0xC0 ? 2
      : (lead & 0xF0) === 0xE0 ? 3
      : (lead & 0xF8) === 0xF0 ? 4 : 1;
    if (tail + 1 < seqLen) end -= (tail + 1);
  }
  return buffer.subarray(0, end).toString('utf8');
}

  const contentType = resHeaders.get('content-type') || '';
  const text = decodeUtf8Safe(buffer, truncated);
  let parsedJson;
  if (!truncated && (contentType.toLowerCase().includes('json') || text.trim().startsWith('{') || text.trim().startsWith('['))) {
    try { parsedJson = JSON.parse(text); } catch {}
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    finalUrl: current.url.toString(),
    contentType,
    bytes: buffer.byteLength,
    truncated,
    ...(parsedJson !== undefined ? {json: parsedJson} : {text}),
  };
}

export function registerBaseTools(ctx, config = {}, deps = {}) {
  const disposers = [];
  const enableCalc = config.enableCalc !== false;
  const enableCalcFiles = config.enableCalcFiles !== false;
  const enableHttp = config.enableHttp === true;
  const resolveTaskContext = deps.taskContext;
  const utf8Decoder = new TextDecoder('utf-8', {fatal: false});

  if (enableCalc) {
    disposers.push(ctx.tools.register({
      name: 'med_calc',
      isConcurrencySafe: () => true,
      description: 'Run deterministic in-process JavaScript calculations (math, statistics, linear algebra, meta-analysis, logistic regression, DNA/RNA/protein sequence scanning, CSV/JSON parsing) inside an isolated V8 worker sandbox with zero shell/subprocess overhead. Preload relative workspace files via `files` (parsed by extension into `files[name]` and raw UTF-8 text into `rawFiles[name]`), pass inline inputs via `data`, and use built-in `Math` plus `stats` (`sum`, `mean`, `variance`, `sd`, `median`, `quantile`, `erfc`, `normalCdf`, `solveLinear`, `invertMatrix`, `parseCsv`, `parseTsv`). Do not redeclare pre-injected parameter names (`data`, `files`, `rawFiles`, `stats`, `console`) with `const`/`let`. Return a JSON-serializable value (or single expression).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: {type: 'string', description: 'JavaScript expression or script body (use `return {...}` for multi-line scripts; do not redeclare pre-injected parameter names `data`, `files`, `rawFiles`, `stats`, or `console` with `const`/`let`).'},
          files: {
            type: 'array',
            description: 'Optional relative workspace file path strings to preload into `files` and `rawFiles` (use `fileSpecs` for explicit name/format overrides).',
            items: {type: 'string'},
          },
          fileSpecs: {
            type: 'array',
            description: 'Optional structured file preloads [{name?, path, format?: "auto"|"json"|"csv"|"tsv"|"text"}].',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: {type: 'string'},
                path: {type: 'string'},
                format: {type: 'string', enum: ['auto', 'json', 'csv', 'tsv', 'text']},
              },
              required: ['path'],
            },
          },
          data: {type: 'object', additionalProperties: true, description: 'Optional inline JSON object exposed as `data` inside the calculation.'},
          timeoutMs: {type: 'integer', description: 'Execution timeout in milliseconds (100-15000, default 10000).'},
        },
        required: ['code'],
      },
      output: {
        schema: {type: 'object'},
        render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}],
        presentationMeta: (args, value) => ({
          ok: Boolean(value?.ok),
          code: value?.code ?? null,
          filesCount: (Array.isArray(args?.files) ? args.files.length : 0) + (Array.isArray(args?.fileSpecs) ? args.fileSpecs.length : 0),
        }),
      },
      presentCall: () => ({card: 'generic', label: 'med_calc'}),
      presentResult: (_args, result) => ({card: 'generic', label: result?.meta?.ok ? 'med_calc · ok' : `med_calc · ${result?.meta?.code || 'error'}`}),
      async execute(args, exec) {
        if (exec?.signal?.aborted) {
          throw normalizeTransportError(exec.signal.reason ?? Object.assign(new Error('Calculation aborted.'), {code: 'ABORT_ERR'}), null, exec.signal);
        }
        const code = typeof args?.code === 'string' ? args.code : '';
        if (!code.trim()) return {ok: false, error: 'code must be a non-empty string.', code: 'INVALID_ARGS'};
        const timeoutMs = Number.isInteger(args?.timeoutMs) ? Math.min(15000, Math.max(100, args.timeoutMs)) : 10000;
        const rawFilesArg = args?.files;
        const rawFileSpecsArg = args?.fileSpecs;
        if (rawFilesArg !== undefined && rawFilesArg !== null && !Array.isArray(rawFilesArg)) {
          return {ok: false, error: 'files must be an array of relative paths.', code: 'INVALID_ARGS'};
        }
        if (rawFileSpecsArg !== undefined && rawFileSpecsArg !== null && !Array.isArray(rawFileSpecsArg)) {
          return {ok: false, error: 'fileSpecs must be an array of {path, name?, format?} objects.', code: 'INVALID_ARGS'};
        }
        const requestedFiles = [...(rawFilesArg ?? []), ...(rawFileSpecsArg ?? [])];
        if (requestedFiles.length > MAX_CALC_FILES) {
          return {ok: false, error: `At most ${MAX_CALC_FILES} files may be preloaded per med_calc call.`, code: 'TOO_MANY_FILES'};
        }
        if (requestedFiles.length > 0 && !enableCalcFiles) {
          return {ok: false, error: 'File preloading is disabled because this preset does not mount file tools.', code: 'CALC_FILES_DISABLED'};
        }
        const loadedFiles = [];
        let totalBytes = 0;
        if (requestedFiles.length > 0) {
          if (typeof resolveTaskContext !== 'function') {
            return {ok: false, error: 'Task filesystem context is unavailable.', code: 'TASK_FS_UNAVAILABLE'};
          }
          try {
            const task = await resolveTaskContext(ctx, exec);
            const pending = [];
            for (const item of requestedFiles) {
              if (exec?.signal?.aborted) {
                throw normalizeTransportError(exec.signal.reason ?? Object.assign(new Error('Calculation aborted.'), {code: 'ABORT_ERR'}), null, exec.signal);
              }
              const rawRelPath = typeof item === 'string' ? item : item?.path;
              if (typeof rawRelPath !== 'string' || !rawRelPath.trim()) {
                return {ok: false, error: 'Each file entry must specify a non-empty relative path.', code: 'INVALID_FILE_SPEC'};
              }
              const relPath = rawRelPath.trim().replace(/^(?:\.[\\/])+/, '');
              if (!relPath) {
                return {ok: false, error: 'Each file entry must specify a non-empty relative path.', code: 'INVALID_FILE_SPEC'};
              }
              const requestedFmt = typeof item === 'object' && item?.format !== undefined && item?.format !== null ? item.format : 'auto';
              if (typeof requestedFmt !== 'string' || !ALLOWED_CALC_FORMATS.has(requestedFmt)) {
                return {ok: false, error: `Unsupported file format "${requestedFmt}".`, code: 'INVALID_FILE_FORMAT'};
              }
              const {bytes} = await task.readArtifact(relPath);
              totalBytes += bytes.byteLength;
              if (totalBytes > MAX_CALC_TOTAL_BYTES) {
                return {ok: false, error: `Preloaded files exceed ${MAX_CALC_TOTAL_BYTES} bytes limit.`, code: 'FILES_TOO_LARGE'};
              }
              const normalizedRel = relPath.replaceAll('\\', '/');
              const base = path.basename(normalizedRel);
              const ext = path.extname(base).toLowerCase();
              const format = requestedFmt === 'auto'
                ? (ext === '.json' ? 'json' : ext === '.csv' ? 'csv' : ext === '.tsv' ? 'tsv' : 'text')
                : requestedFmt;
              const explicitName = (typeof item === 'object' && typeof item?.name === 'string' && item.name.trim()) ? item.name.trim() : null;
              const stem = ext ? base.slice(0, -ext.length) : null;
              const text = Buffer.isBuffer(bytes)
                ? bytes.toString('utf8')
                : utf8Decoder.decode(bytes);
              pending.push({normalizedRel, base, stem, explicitName, format, text});
            }
            const baseCounts = new Map();
            const stemCounts = new Map();
            for (const p of pending) {
              baseCounts.set(p.base, (baseCounts.get(p.base) ?? 0) + 1);
              if (p.stem) stemCounts.set(p.stem, (stemCounts.get(p.stem) ?? 0) + 1);
            }
            for (const p of pending) {
              const primaryKey = p.explicitName ?? (baseCounts.get(p.base) === 1 ? p.base : p.normalizedRel);
              const aliases = [];
              if (primaryKey !== p.normalizedRel) aliases.push(p.normalizedRel);
              if (!p.explicitName && p.stem && stemCounts.get(p.stem) === 1 && p.stem !== primaryKey) aliases.push(p.stem);
              loadedFiles.push({key: primaryKey, aliases, format: p.format, text: p.text});
            }
          } catch (err) {
            return {
              ok: false,
              error: formatUnknownError(err),
              code: typeof err?.code === 'string' ? err.code : 'FILE_LOAD_ERROR',
            };
          }
        }
        const payloadJson = JSON.stringify({
          data: args?.data === undefined ? null : args.data,
          files: loadedFiles,
        });
        return runIsolatedCalc(code, payloadJson, timeoutMs, exec?.signal);
      },
    }, deps.registration));
  }

  if (enableHttp) {
    disposers.push(ctx.tools.register({
      name: 'med_http_query',
      isConcurrencySafe: () => true,
      description: 'Execute a bounded read-only public scientific API HTTP GET or POST request (including JSON / GraphQL / text/plain queries such as OpenTargets GraphQL, ClinicalTrials.gov, EBI/UniProt, NCBI E-utilities, Europe PMC) directly in-process without Shell. Prefer `web_fetch` for reading full-text PMC/journal HTML articles rather than fetching large raw XML payloads. Enforces public-host SSRF protection, pinned-IP direct connections, redirect origin/downgrade guards, timeout, and response byte caps.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: {type: 'string', description: 'Public http:// or https:// endpoint URL.'},
          method: {type: 'string', enum: ['GET', 'POST'], description: 'HTTP method (default GET; use POST for GraphQL or JSON/sequence query APIs).'},
          headers: {type: 'object', additionalProperties: true, description: 'Optional non-sensitive request headers (e.g. Accept, Content-Type). Authorization and Cookie headers are blocked.'},
          body: {type: 'object', additionalProperties: true, description: 'Optional POST JSON object body (automatically serialized with Content-Type: application/json).'},
          bodyText: {type: 'string', description: 'Optional POST raw string body (e.g. text/plain sequence or form data).'},
          timeoutMs: {type: 'integer', description: 'Request timeout in milliseconds (1000-60000, default 25000).'},
          maxBytes: {type: 'integer', description: 'Maximum response body bytes to read (1024-262144, default 131072).'},
        },
        required: ['url'],
      },
      output: {
        schema: {type: 'object'},
        render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}],
        presentationMeta: (args, value) => {
          let finalHost = null;
          try { finalHost = new URL(value?.finalUrl || args?.url || '').hostname || null; } catch {}
          return {
            ok: Boolean(value?.ok),
            status: value?.status ?? null,
            finalHost,
            contentType: typeof value?.contentType === 'string' ? value.contentType.split(';', 1)[0].trim() : '',
            truncated: Boolean(value?.truncated),
          };
        },
      },
      presentCall: args => {
        let host = '';
        try { host = new URL(args?.url || '').hostname; } catch {}
        return {card: 'generic', label: `${args?.method || 'GET'} ${host}`.trim()};
      },
      presentResult: (_args, result) => ({
        card: 'generic',
        label: result?.meta?.finalHost ? `${result.meta.finalHost} · ${result.meta.status ?? 'ok'}` : 'med_http_query',
      }),
      async execute(args, exec) {
        const effectiveArgs = args && typeof args === 'object'
          ? {
              ...args,
              body: args.body !== undefined && args.body !== null ? args.body : args.bodyText,
            }
          : args;
        return executeMedHttpQuery(effectiveArgs, exec, deps);
      },
    }, deps.registration));
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch {}
    }
  };
}
