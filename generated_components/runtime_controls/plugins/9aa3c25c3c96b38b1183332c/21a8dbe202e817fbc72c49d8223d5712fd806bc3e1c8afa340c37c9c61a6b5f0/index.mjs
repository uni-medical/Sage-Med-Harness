// LOCKED: false
export const name = 'med-user-profile-context';

/**
 * 本插件是 contextMemory 角色的用户画像 key–value 存储与上下文注入实现。
 * 数据以唯一 user id 为键，保存在 config.storageFile 指向的 JSON 文件中。
 * 注入只发生在 ctx.systemPrompt.section 装配阶段；不修改其他插件命名空间。
 */

export const inject = ['systemPrompt', 'tools'];

export function apply(ctx, config = {}) {
  const provider = config?.provider ?? null;
  const store = loadStore(provider);

  const medUserProfileService = {
    get(userId) { return readProfile(store, userId); },
    listUsers() { return Object.keys(store).sort(); },
  };
  const medUserProfileServiceProvider = () => medUserProfileService;
  medUserProfileServiceProvider.get = medUserProfileService.get;
  medUserProfileServiceProvider.listUsers = medUserProfileService.listUsers;
  ctx.provide('medUserProfileStore', medUserProfileServiceProvider);

  ctx.tools.register(toolSaveDef(store, provider));
  ctx.tools.register(toolReadDef(store));
  ctx.tools.register(toolClearDef(store, provider));

  ctx.systemPrompt.section({
    name: 'medUserProfile-context',
    order: 80,
    text: (assembleCtx) => {
      const userId = sessionUserId(assembleCtx);
      if (!userId) return '';
      const profile = readProfile(store, userId);
      return renderContext(userId, profile);
    },
  });

  ctx.effect(() => {
    return () => {
      // 仅释放对内存映射的引用，文件数据保持持久化
      store.__closed = true;
    };
  });
}

/* ------------------------------------------------------------------ */
/* 纯逻辑与持久化工具函数（均在单文件内，供测试直接导入） */
/* ------------------------------------------------------------------ */

export function loadStore(provider) {
  const mem = new Map();
  if (provider && typeof provider === 'object') {
    let raw = null;
    try {
      raw = typeof provider.snapshot === 'function'
        ? provider.snapshot()
        : typeof provider.load === 'function'
          ? provider.load()
          : provider.data;
    } catch {
      raw = null;
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const k of Object.keys(raw)) {
        const rec = raw[k];
        if (rec && typeof rec === 'object' && !Array.isArray(rec)) mem.set(k, deepClone(rec));
      }
    }
  }
  return mem;
}

function persistStore(store, provider) {
  if (!provider) return;
  const data = {};
  for (const [k, v] of store) data[k] = v;
  try {
    if (typeof provider.save === 'function') provider.save(data);
    else if (typeof provider.write === 'function') provider.write(data);
    else provider.data = data;
  } catch {
    // 持久化失败不抛，保持内存状态可用
  }
}

export function readProfile(store, userId) {
  const uid = normalizeUserId(userId);
  if (!uid) return null;
  const rec = store instanceof Map ? store.get(uid) : store[uid];
  if (!rec || typeof rec !== 'object') return null;
  const empty = !Object.keys(rec).some((k) => {
    const v = rec[k];
    if (v == null) return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v).length > 0;
    return true;
  });
  return empty ? null : deepClone(rec);
}

export function normalizeUserId(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  if (!s) return '';
  return s;
}

/**
 * 将一次保存请求合并进指定 userId 的画像记录。
 * 涉及字段：parameters(object), toolConfigs(object), projects(array),
 * sessionSummary(string|null), toolConfigRemovals(string[])。
 */
export function mergeProfile(existing, patch) {
  const out = existing && typeof existing === 'object' ? deepClone(existing) : {};
  if (patch.parameters && typeof patch.parameters === 'object' && !Array.isArray(patch.parameters)) {
    out.parameters = { ...(out.parameters || {}), ...deepClone(patch.parameters) };
  }
  if (patch.toolConfigs && typeof patch.toolConfigs === 'object' && !Array.isArray(patch.toolConfigs)) {
    out.toolConfigs = { ...(out.toolConfigs || {}), ...deepClone(patch.toolConfigs) };
  }
  if (Array.isArray(patch.toolConfigRemovals)) {
    if (out.toolConfigs && typeof out.toolConfigs === 'object') {
      for (const k of patch.toolConfigRemovals) {
        if (typeof k === 'string' && k in out.toolConfigs) delete out.toolConfigs[k];
      }
      if (Object.keys(out.toolConfigs).length === 0) delete out.toolConfigs;
    }
  }
  if (Array.isArray(patch.projects)) {
    const cur = Array.isArray(out.projects) ? out.projects.slice() : [];
    for (const p of patch.projects) {
      cur.push(deepClone(p));
    }
    out.projects = cur.slice(-20);
  }
  if (typeof patch.sessionSummary === 'string' && patch.sessionSummary.trim()) {
    out.sessionSummary = patch.sessionSummary.slice(0, 2000);
  }
  out.updatedAt = new Date().toISOString();
  return pruneEmpty(out);
}

export function pruneEmpty(rec) {
  const out = {};
  for (const k of Object.keys(rec)) {
    const v = rec[k];
    if (v != null && !(Array.isArray(v) && v.length === 0) && !(typeof v === 'object' && Object.keys(v).length === 0)) {
      out[k] = v;
    }
  }
  return out;
}

/** 生成要注入 system prompt 的上下文文本；无画像时返回空串。 */
export function renderContext(userId, profile) {
  if (!profile) return '';
  const lines = [`[user-profile:${userId}]`];
  if (profile.parameters && Object.keys(profile.parameters).length) {
    const parts = Object.keys(profile.parameters).sort().map((k) => `${k}=${fmt(profile.parameters[k])}`);
    lines.push('parameters: ' + parts.join('; '));
  }
  if (profile.toolConfigs && Object.keys(profile.toolConfigs).length) {
    const parts = Object.keys(profile.toolConfigs).sort().map((k) => `${k}=${fmt(profile.toolConfigs[k])}`);
    lines.push('toolConfigs: ' + parts.join('; '));
  }
  if (Array.isArray(profile.projects) && profile.projects.length) {
    const recent = profile.projects.slice(-5).map((p) => typeof p === 'string' ? p : JSON.stringify(p));
    lines.push('projects(recent): ' + recent.join(' | '));
  }
  if (profile.sessionSummary) {
    lines.push('summary: ' + profile.sessionSummary);
  }
  lines.push('[/user-profile]');
  return lines.join('\n');
}

function fmt(v) {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** 从 assembleCtx（systemPrompt.assemble 传入的参数）推断当前会话用户 id。 */
export function sessionUserId(ctxObj) {
  if (!ctxObj || typeof ctxObj !== 'object') return '';
  const candidates = [
    ctxObj.userId, ctxObj.user_id,
    ctxObj.session?.metadata?.userId,
    ctxObj.session?.metadata?.user_id,
    ctxObj.profile?.userId,
    ctxObj.session?.metadata?.profile?.userId,
    ctxObj.agent?.profile?.userId,
  ];
  for (const c of candidates) {
    const u = normalizeUserId(c);
    if (u) return u;
  }
  return '';
}

function deepClone(v) {
  if (v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(deepClone);
  const out = {};
  for (const k of Object.keys(v)) out[k] = deepClone(v[k]);
  return out;
}

/* ------------------------------------------------------------------ */
/* 工具定义 */
/* ------------------------------------------------------------------ */

function toolSaveDef(store, provider) {
  return {
    name: 'medUserProfileSave',
    description: '保存/合并指定用户 id 的画像：用户参数 parameters、工具配置 toolConfigs（可按名删除）、项目历史 projects 及本次会话摘要 sessionSummary。',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: '唯一用户 id（纯文本）' },
        parameters: { type: 'object', description: '用户参数键值对' },
        toolConfigs: { type: 'object', description: '工具配置（工具名→配置对象）' },
        toolConfigRemovals: { type: 'array', items: { type: 'string' }, description: '要删除的工具配置名列表' },
        projects: { type: 'array', items: {}, description: '项目历史条目（追加）' },
        sessionSummary: { type: 'string', description: '本次会话要点摘要' },
      },
      required: ['userId'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const userId = normalizeUserId(args?.userId);
      if (!userId) throw new Error('userId 必须是非空字符串');
      const patch = {
        parameters: args?.parameters,
        toolConfigs: args?.toolConfigs,
        toolConfigRemovals: args?.toolConfigRemovals,
        projects: args?.projects,
        sessionSummary: args?.sessionSummary,
      };
      const merged = mergeProfile(store instanceof Map ? (store.get(userId) || {}) : (store[userId] || {}), patch);
      if (Object.keys(merged).length === 0) {
        return { saved: false, userId, reason: 'empty-patch', profile: null };
      }
      if (store instanceof Map) store.set(userId, merged);
      else store[userId] = merged;
      persistStore(store, provider);
      return { saved: true, userId, profile: deepClone(merged) };
    },
  };
}

function toolReadDef(store) {
  return {
    name: 'medUserProfileRead',
    description: '按唯一用户 id 读回已保存的画像记录；无记录时返回 profile=null。',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: '唯一用户 id' },
      },
      required: ['userId'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const userId = normalizeUserId(args?.userId);
      if (!userId) throw new Error('userId 必须是非空字符串');
      const profile = readProfile(store, userId);
      return { userId, found: !!profile, profile };
    },
  };
}

function toolClearDef(store, provider) {
  return {
    name: 'medUserProfileClear',
    description: '清空指定用户 id 的画像记录。',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: '唯一用户 id' },
      },
      required: ['userId'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const userId = normalizeUserId(args?.userId);
      if (!userId) throw new Error('userId 必须是非空字符串');
      const existed = store instanceof Map ? store.has(userId) : !!store[userId];
      if (store instanceof Map) store.delete(userId);
      else delete store[userId];
      persistStore(store, provider);
      return { cleared: existed, userId };
    },
  };
}
