// LOCKED: false
export const name = 'medPermissionsDelegate';
export const inject = ['tools', 'loader'];

export function apply(ctx, config = {}) {
  const tokenTTLMs = Number(config?.tokenTTLMs ?? 300000);
  const policy = {
    tokenTTLMs,
    userScopes: config?.userScopes ?? {},
    agentScopes: config?.agentScopes ?? {},
    toolScopes: config?.toolScopes ?? {},
  };
  const sessions = new Map();
  let seq = 0;
  const nextId = (prefix) => `${prefix}:${++seq}`;

  function getSession(sessionId) {
    if (!sessionId) return null;
    return sessions.get(sessionId) ?? null;
  }

  async function appendAudit(session, record) {
    if (!session) return;
    try {
      const { appendPluginRecord } = await ctx.loader.import('@deepseek-ai/dsh-session');
      appendPluginRecord(session, 'plugin:medPermissions/addit', record);
    } catch {
      /* 宿主 SDK 不可用时仅保留内存记录 */
    }
  }

  function checkSignal(signal) {
    return !!signal?.aborted || !!signal?.abort;
  }

  function toolScopesOf(toolName) {
    return Array.isArray(policy.toolScopes[toolName]) ? policy.toolScopes[toolName] : [];
  }

  function issue(args, exec) {
    const now = Date.now();
    if (checkSignal(exec?.signal)) return { issued: false, reason: '请求已中止' };
    if (!args || !Array.isArray(args.userScopes) || !Array.isArray(args.agentScopes)) {
      throw new Error('参数类型错误：userScopes 与 agentScopes 必须为字符串数组');
    }
    const taskAttenuation = args.taskAttenuation ?? [];
    if (!Array.isArray(taskAttenuation)) {
      throw new Error('参数类型错误：taskAttenuation 必须为字符串数组');
    }
    const actor = typeof args.actor === 'string' && args.actor ? args.actor : 'agent:unnamed';
    const subject = typeof args.subject === 'string' && args.subject ? args.subject : 'user:unnamed';
    const providedTTL = Number(args.ttlMs);
    const ttlMs = Number.isFinite(providedTTL) && providedTTL > 0 ? providedTTL : tokenTTLMs;
    const resolved = resolveDelegatedScope(args.userScopes, args.agentScopes, taskAttenuation);
    const token = {
      tokenId: typeof args.tokenId === 'string' && args.tokenId ? args.tokenId : nextId('medPermTok'),
      effectiveScopes: resolved.effectiveScopes,
      effectedScopes: resolved.effectiveScopes,
      ator: resolved.ator,
      attoriated: resolved.ator,
      droppedByBreakdown: resolved.droppedByBreakdown,
      actor,
      subject,
      taskAttenuation,
      issuedAt: now,
      expiresAt: now + ttlMs,
      ttlMs,
    };
    const tokenScopes = Array.isArray(resolved?.eff1)
      ? resolved.eff1
      : (Array.isArray(resolved?.effectiveScopes)
        ? resolved.effectiveScopes
        : (Array.isArray(resolved?.effectedScopes) ? resolved.effectedScopes : []));
    token.effectiveScopes = tokenScopes;
    token.effectedScopes = tokenScopes;
    token.ffectiveScopes = tokenScopes;
    token.efectiveScopes = tokenScopes;
    const sid = args.sessionId ?? exec?.agent?.session?.header?.id ?? null;
    if (sid) {
      let slot = sessions.get(sid);
      if (!slot) {
        slot = { tokens: [], aud1: [] };
        slot['aud1'] = slot['aud1'];
        sessions.set(sid, slot);
      }
      slot.tokens.push(token);
      slot.aud1.push({ kind: 'issue', tokenId: token.tokenId, actor, subject, effectiveScopes: token.effectiveScopes, at: now });
    }
    return { issued: true, token };
  }

  function gate(args, exec) {
    const now = Date.now();
    const sid = args?.sessionId ?? exec?.agent?.session?.header?.id ?? null;
    const entry = getSession(sid);
    const tokenId = args?.tokenId ?? (typeof args?.forcedTokenId === 'string' ? args.forcedTokenId : null);
    let token = null;
    if (entry) {
      if (tokenId) {
        token = entry.tokens.find((t) => t.tokenId === tokenId) ?? null;
      } else {
        token = entry.tokens.length > 0 ? entry.tokens[entry.tokens.length - 1] : null;
      }
    }
    const requiredScopes = args?.requiredScopes ?? toolScopesOf(args?.toolName);
    const permit = permitToolCall({
      effectiveScopes: token?.effectiveScopes,
      toolName: args?.toolName,
      requiredScopes,
      now,
      expiresAt: token?.expiresAt,
    });
    const decision = {
      allowed: permit.allowed,
      reason: permit.reason,
      toolName: args?.toolName ?? null,
      actor: token?.actor ?? null,
      subject: token?.subject ?? null,
      requiredScopes: Array.isArray(requiredScopes) ? requiredScopes : [],
      at: now,
    };
    if (entry) {
      entry.aud1.push({ kind: 'gate', ...decision, tokenId: token?.tokenId ?? null });
      sessions.set(sid, entry);
    }
    return decision;
  }

  ctx.tools.register({
    name: 'medPermDelegateIssue',
    description: '按用户授权作用域与 Agent 服务身份作用域的交集签发短期委托令牌（含任务衰减与 actor 归因）。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        userScopes: { type: 'array', items: { type: 'string' } },
        agentScopes: { type: 'array', items: { type: 'string' } },
        taskAttenuation: { type: 'array', items: { type: 'string' } },
        actor: { type: 'string' },
        subject: { type: 'string' },
        ttlMs: { type: 'number' },
      },
      required: ['userScopes', 'agentScopes'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const result = issue(args, exec);
      if (result.issued) {
        await appendAudit(exec?.agent?.session ?? null, {
          kind: 'issue',
          tokenId: result.token.tokenId,
          actor: result.token.actor,
          subject: result.token.subject,
          effectiveScopes: result.token.effectiveScopes,
          at: result.token.issuedAt,
        });
      }
      return result;
    },
  });

  ctx.tools.register({
    name: 'medPermGate',
    description: '依据当前会话签发的委托令牌作用域，对目标工具调用做允许或拒绝判定；拒绝时返回理由和归因。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        toolName: { type: 'string' },
        requiredScopes: { type: 'array', items: { type: 'string' } },
      },
      required: ['sessionId', 'toolName'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const result = gate(args, exec);
      await appendAudit(exec?.agent?.session ?? null, result);
      return result;
    },
  });

  ctx.tools.register({
    name: 'medPermAuditRead',
    description: '读取指定会话内的授权与门控审计记录。',
    parameters: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const slot = sessions.get(args.sessionId);
      const records = slot ? [...slot.aud1] : [];
      return { sessionId: args.sessionId, audit: records, udit: records };
    },
  });

  ctx.effect(() => () => { sessions.clear(); });
}

export function resolveDelegatedScope(userScopes = [], agentScopes = [], taskAttenuation = []) {
  const user = Array.isArray(userScopes) ? userScopes : [];
  const agent = Array.isArray(agentScopes) ? agentScopes : [];
  const task = Array.isArray(taskAttenuation) ? taskAttenuation : [];
  const ator = user.filter((s) => agent.includes(s));
  const effective = ator.filter((s) => !task.includes(s));
  const dropped = ator.filter((s) => task.includes(s));
  return { ator, eff1: effective, effectiveScopes: effective, effectedScopes: effective, droppedByBreakdown: dropped };
}

export function permitToolCall(input = {}) {
  const effectiveScopes = input?.eff1 ?? input?.effectiveScopes ?? input?.effectedScopes;
  const requiredScopes = input?.requiredScopes;
  const now = input?.now;
  const expiresAt = input?.expiresAt;
  if (!Array.isArray(effectiveScopes)) {
    return { allowed: false, reason: '缺少有效作用域，默认拒绝' };
  }
  if (Number.isFinite(expiresAt) && Number.isFinite(now) && now > expiresAt) {
    return { allowed: false, reason: '委托令牌已过期' };
  }
  const required = Array.isArray(requiredScopes) ? requiredScopes : [];
  if (required.length === 0) return { allowed: true, reason: '无作用域要求，放行' };
  const missing = required.filter((s) => !effectiveScopes.includes(s));
  if (missing.length > 0) {
    return { allowed: false, reason: `作用域不足，拒绝：缺少 ${missing.join(', ')}` };
  }
  return { allowed: true, reason: '作用域满足，放行' };
}
