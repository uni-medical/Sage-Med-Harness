// LOCKED: false
export const name = 'fastomop-permissions';
export const inject = ['tools'];

export const RULES_PARAM = '--fastomop-rules';
export const ALLOWED_OPS = ['query', 'metadata'];
export const DANGEROUS_KEYWORDS = /\b(insert|update|delete|drop|truncate|alter|create|grant|revoke|merge|exec|execut|copy|call|attach|load|shutdown|into\s+outfile|for\s+update)\b/i;

export function normaliseToolName(n) {
  const s = String(n ?? '').trim();
  const i = s.lastIndexOf('.');
  return (i >= 0 ? s.slice(i + 1) : s).toLowerCase();
}

function fail(msg) {
  return { allowed: false, blocked: true, violations: [{ code: 'invalid-policy', message: msg }] };
}

/** 从文件文本解析策略；抛错时返回 {error}。 */
export function parsePolicy(text, source) {
  let raw;
  try { raw = JSON.parse(String(text ?? '')); }
  catch { throw new Error('fastomop-permissions: rules config is not valid JSON (' + source + ')'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('fastomop-permissions: rules config must be a JSON object');
  const lower = (list, field) => {
    if (list === undefined) return undefined;
    if (!Array.isArray(list) || !list.every(x => typeof x === 'string')) throw new Error('fastomop-permissions: ' + field + ' must be a string array');
    return list.map(x => x.toLowerCase());
  };
  return {
    allowedOperations: lower(raw.allowedOperations, 'allowedOperations'),
    dangerBlacklist: lower(raw.dangerBlacklist, 'dangerBlacklist'),
    allowedTables: lower(raw.allowedTables, 'allowedTables'),
    phiColumns: lower(raw.phiColumns, 'phiColumns'),
    metadataOperation: typeof raw.metadataOperation === 'string' ? raw.metadataOperation : 'metadata',
    queryOperation: typeof raw.queryOperation === 'string' ? raw.queryOperation : 'query',
    writeEnabled: raw.writeEnabled === true,
    protectedTools: lower(raw.protectedTools, 'protectedTools'),
    source: source ?? 'runtime'
  };
}

export function loadPolicyFrom(loader, config) {
  void loader;
  const c = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  let raw = c.rules;
  if (raw === undefined || raw === null) {
    const direct = ['allowedOperations', 'allowedTables', 'phiColumns', 'dangerBlacklist', 'writeEnabled', 'metadataOperation', 'queryOperation'];
    raw = direct.some((k) => c[k] !== undefined) ? c : {
      allowedOperations: ['query', 'metadata'],
      allowedTables: ['omop.person', 'omop.condition'],
      phiColumns: ['person.name', 'person.address'],
      dangerBlacklist: [],
      writeEnabled: false,
      metadataOperation: 'metadata',
      queryOperation: 'query'
    };
  }
  try {
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
    const p = parsePolicy(text, c.rules !== undefined && c.rules !== null ? 'config.rules' : 'config');
    return {
      ...p,
      allowedOperations: p.allowedOperations ?? ['query', 'metadata'],
      dangerBlacklist: p.dangerBlacklist ?? [],
      allowedTables: p.allowedTables ?? ['omop.person', 'omop.condition'],
      phiColumns: p.phiColumns ?? ['person.name', 'person.address'],
      writeEnabled: p.writeEnabled === true,
      metadataOperation: p.metadataOperation ?? 'metadata',
      queryOperation: p.queryOperation ?? 'query',
      protectedTools: p.protectedTools ?? []
    };
  } catch (e) {
    return { error: e.message };
  }
}

/** 解析 SQL 的表与操作类别：返回 {operation, tables, write}. */
export function classifySql(sql, policy) {
  const s = String(sql ?? '').trim().replace(/;+\s*$/, '');
  const out = { operation: 'query', tables: [], write: false, violations: [] };
  if (!s) { out.violations.push({ code: 'empty-sql', message: 'empty query' }); return out; }
  if (/\b(insert|update|delete|drop|truncate|alter|create|grant|revoke|merge|exec|execut|copy|call|attach|load|shutdown|outfile)\b/i.test(s)) {
    out.operation = 'write'; out.write = true;
  }
  if (/\bfor\s+update\b/i.test(s)) { out.write = true; out.operation = 'write'; }
  if (!/^\s*(select|with)\b/i.test(s)) out.violations.push({ code: 'non-select', message: 'SQL must be a SELECT/WITH query' });
  const re = /\b(?:from|join)\s+(["`\[]?)([A-Za-z0-9_.$]+)\1/gi;
  let m;
  while ((m = re.exec(s)) !== null) out.tables.push(m[2].toLowerCase());
  return out;
}

export function evaluate(toolName, args, policy) {
  if (!policy || policy.error) return fail(policy?.error ?? 'policy missing');
  const tool = normaliseToolName(toolName);
  const a = args && typeof args === 'object' ? args : {};
  const v = [];
  const ops = policy.allowedOperations ?? [];
  const isMeta = tool === (policy.metadataOperation ?? 'metadata') || tool === 'metadata';
  const isQuery = tool === (policy.queryOperation ?? 'query') || tool === 'query';
  const exposed = new Set([(policy.metadataOperation ?? 'metadata'), (policy.queryOperation ?? 'query')]);
  if (!exposed.has(tool)) v.push({ code: 'operation-not-whitelisted', message: 'tool ' + tool + ' is not in this agent tool exposure' });
  if (ops.length === 0) v.push({ code: 'operation-not-whitelisted', message: 'no allowed operation configured' });
  if (isQuery && ops.length) {
    const sql = typeof a.sql === 'string' ? a.sql : typeof a.query === 'string' ? a.query : '';
    const c = classifySql(sql, policy);
    v.push(...c.violations);
    if (c.write && !policy.writeEnabled) v.push({ code: 'write-disallowed', message: 'write operation not enabled by institutional policy' });
    if (c.write && ops.includes('write') === false && ops.includes('*') === false)
      if (!policy.writeEnabled) v.push({ code: 'operation-not-whitelisted', message: 'operation write not whitelisted' });
    for (const t of c.tables) {
      if (policy.allowedTables && policy.allowedTables.length > 0 && !policy.allowedTables.includes(t))
        v.push({ code: 'table-not-in-scope', message: 'table ' + t + ' outside allowed data scope' });
    }
    const phi = policy.phiColumns ?? [];
    if (phi.length > 0) {
      const text = sql.toLowerCase();
      for (const col of phi) if (new RegExp('(^|[^a-z0-9_])' + col.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^a-z0-9_])').test(text))
        v.push({ code: 'phi-access', message: 'sensitive column ' + col + ' not allowed by policy' });
    }
  }
  if (isMeta && ops.length > 0 && !ops.includes('metadata') && !ops.includes('*'))
    v.push({ code: 'operation-not-whitelisted', message: 'operation metadata not whitelisted' });
  const opName = isQuery ? 'query' : isMeta ? 'metadata' : tool;
  if (policy.dangerBlacklist && policy.dangerBlacklist.includes(opName) && !(isQuery && policy.writeEnabled))
    v.push({ code: 'danger-blacklisted', message: 'operation ' + opName + ' is categorically blocked' });
  return { allowed: v.length === 0, blocked: v.length > 0, violations: v };
}

export function apply(ctx, config = {}) {
  let policy = null;
  let policyErr = null;
  const state = () => policy ?? { error: policyErr ?? 'rules not loaded' };
  const reloadPolicy = () => {
    const p = loadPolicyFrom(null, config);
    if (p.error) { policyErr = p.error; policy = null; } else { policy = p; policyErr = null; }
    return state();
  };
  reloadPolicy();
  const built = new Set((config?.protectedTools ?? []).map(normaliseToolName));
  const dispose = ctx.tools.guard((exec) => {
    const rawName = String(exec?.name ?? '');
    const n = normaliseToolName(rawName);
    const own = built.has(n) || rawName === 'sql-agent.query' || rawName === 'sql-agent.metadata' || exec?.provider === 'sql-agent';
    void own;
    const verdict = evaluate(rawName, exec?.arguments ?? {}, state());
    if (verdict.allowed) return undefined;
    return { reason: verdict.violations.map((v) => v.code + ': ' + v.message).join('; ') || 'blocked by fastomop permissions' };
  });
  if (typeof dispose === 'function' && ctx.effect) ctx.effect(() => dispose);
  ctx.provide('fastomopPermissions', {
    check: (nameArg, args) => evaluate(nameArg, args, state()),
    reload: async () => reloadPolicy()
  });
  return void 0;
}
