import { registerTool } from './tool-registry.js';
import { registerTaskRefinement } from './task-refinement.js';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { registerBaseTools } from './base-tools-runtime.js';
import { resolveCliImports } from './cli-imports.js';
import { registerBoundClis } from './cli-runtime.js';
import { connectConfiguredMcp } from './mcp-credentials-runtime.js';
import { publicMcpName, resolveMcpImports, verifyMcpSourceTree } from './mcp-imports.js';
import { connectSelectedMcp } from './mcp-selection-runtime.js';
import { resolveSkillImports } from './skill-imports.js';
import { buildCreatorToolDefinition, promptBenchmarkTool, registerMedCliTool, scopedExecution } from './tools.js';

const SKILL_FILE_LIMIT_CHARS = 65536;

function safeSkillRelativePath(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replaceAll('\\', '/');
  if (!normalized || normalized.length > 240 || normalized.startsWith('/')) return null;
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\x00-\x1f<>:"|?*]/.test(part))) return null;
  return normalized;
}

function skillNameFromContents(skill) {
  const raw = skill?.contents?.['SKILL.md'];
  const text = raw ? Buffer.from(raw).toString('utf8') : '';
  return /^---\r?\n[\s\S]*?^name:\s*['"]?([^\r\n'"]+)['"]?\s*$/m.exec(text)?.[1]?.trim() || skill.entryId;
}

export async function createTaskContext(ctx, exec) {
  const workingDirectory = typeof ctx?.get === 'function' ? (ctx.get('workingDirectory') ?? ctx.workingDirectory) : ctx?.workingDirectory;
  const fsSvc = typeof ctx?.get === 'function' ? (ctx.get('fs') ?? ctx.fs) : ctx?.fs;
  if (!exec?.agent || !workingDirectory?.ensure || !fsSvc?.resolve || !fsSvc?.processPath) {
    throw new Error('Native task filesystem context is unavailable');
  }
  const cwd = await workingDirectory.ensure(exec.agent, exec.signal);
  return {
    cwd,
    async target(input = '.', { output = false } = {}) {
      if (typeof input !== 'string' || input.includes('\0')) throw new Error('Invalid task path');
      const absolute = resolve(cwd, input);
      const r = relative(cwd, absolute);
      if (output && (r === '..' || r.startsWith('..' + sep) || isAbsolute(r))) {
        throw new Error('Output must stay inside this task directory');
      }
      const resolved = await fsSvc.resolve(absolute, { cwd, signal: exec.signal });
      if (output) {
        const actual = await fsSvc.processPath(resolved);
        if (typeof actual !== 'string' || !isAbsolute(actual)) throw new Error('Native task output path is unavailable');
        const canonicalRel = relative(cwd, actual);
        if (canonicalRel === '..' || canonicalRel.startsWith('..' + sep) || isAbsolute(canonicalRel)) {
          throw new Error('Resolved output must stay inside this task directory');
        }
      }
      return resolved;
    },
    async processPath(input = '.', options) {
      return fsSvc.processPath(await this.target(input, options));
    },
    async readArtifact(input, limit = 32 * 1024 * 1024) {
      if (
        typeof input !== 'string' || !input.trim() || input.length > 4096 || /:/.test(input) ||
        input.split(/[/\\]/).some(part => !part || part === '.' || part === '..')
      ) {
        throw new Error('Use a task-relative artifact file path');
      }
      exec.signal?.throwIfAborted();
      const target = await this.target(input.replaceAll('\\', '/'), { output: true });
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32 * 1024 * 1024) throw new Error('Invalid evidence limit');
      const bytes = await fsSvc.readBytes(target, exec.signal, limit + 1);
      if (bytes.byteLength > limit) throw new Error('Artifact exceeds the evidence limit');
      return { bytes, artifactSha256: createHash('sha256').update(bytes).digest('hex') };
    },
    writePolicy() {
      const sandboxPolicy = typeof ctx?.get === 'function' ? (ctx.get('sandboxPolicy') ?? ctx.sandboxPolicy) : ctx?.sandboxPolicy;
      if (!fsSvc.writeText || !ctx?.waterfall || !ctx?.emit) {
        throw new Error('Native task write services are unavailable');
      }
      const policy = sandboxPolicy?.resolve?.({ session: exec.agent.session });
      if (!policy || !['workspace-write', 'danger-full-access'].includes(policy.mode) || typeof policy.workspaceRoot !== 'string') {
        throw new Error('Native task write policy is unavailable or read-only');
      }
      return policy;
    },
    async writeText(input, content, beforeWrite) {
      if (typeof content !== 'string') throw new Error('Expected text content');
      exec.signal?.throwIfAborted();
      const target = await this.target(input, { output: true });
      this.writePolicy();
      const intent = await ctx.waterfall('fs/write-intent', target, exec, () => undefined);
      await beforeWrite?.();
      const outcome = await fsSvc.writeText(target, content, intent, exec.signal, this.writePolicy());
      ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec);
      return outcome;
    },
  };
}

export function registerStandardTools(ctx, service, ecosystem, { assertLive, signal, connectMcp, parentEnv } = {}) {
  const disposers = [];
  let disposed = false;
  const execution = exec => {
    assertLive?.();
    const signals = [signal, exec?.signal].filter(Boolean);
    const fused = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    fused?.throwIfAborted();
    return scopedExecution(ctx, { ...exec, signal: fused });
  };

  const promptOnly = ({ agent }) => service?.isPromptOnlyBenchmark?.(agent?.session) === true;
  const ordinary = { when: context => !promptOnly(context) };
  disposers.push(registerBaseTools(
    // The base runtime is also copied into standalone presets. Keep its
    // registration interface independent of workbench session policies.
    { tools: { register: definition => registerTool(ctx.tools, definition, ordinary) } },
    { enableCalc: true, enableCalcFiles: true, enableHttp: true },
    { taskContext: (_, exec) => createTaskContext(ctx, exec) },
  ));
  if (ecosystem) {
    disposers.push(registerMedCliTool(ctx, ecosystem, execution, ordinary));
    if (service) {
      const creator = buildCreatorToolDefinition(service, ecosystem, execution);
      disposers.push(registerTool(ctx.tools, creator, {
        when: context => !promptOnly(context) && service.isCreatorGatedIn?.(context.agent?.session) === true,
      }));
      disposers.push(registerTool(ctx.tools, promptBenchmarkTool(creator, service), { when: promptOnly }));
    }
  }

  if (service) disposers.push(registerTaskRefinement(ctx.tools,service,execution,createTaskContext));

  const activeSkills = new Map();
  const activeMcps = new Map();
  const activeClis = new Map();
  const activeSessionIds = new Set();

  const knownOperationId = (sessionId, entryId) =>
    activeSkills.get(entryId)?.operationId ??
    activeMcps.get(entryId)?.operationId ??
    activeClis.get(entryId)?.operationId ??
    service.standardSessionSummary?.(sessionId)?.components?.find(c => c.entryId === entryId)?.operationId ??
    null;

  const disposeFiber = async state => {
    if (!state?.fiber?.dispose) return;
    try { await state.fiber.dispose(); } catch {}
    state.fiber = null;
  };

  const buildMcpConfig = receipt => {
    const config = { ...receipt.config };
    if (config.transport === 'stdio' && config.command === process.execPath) {
      if (process.env.ELECTRON_RUN_AS_NODE === '1' || 'electron' in process.versions) {
        config.env = { ...config.env, ELECTRON_RUN_AS_NODE: '1' };
      }
    }
    return config;
  };

  disposers.push(registerTool(ctx.tools, {
    name: 'med_activate_component',
    description: 'Activate, inspect, reconnect, or deactivate an installed ecosystem Skill, MCP, or CLI directly inside this workbench session after preparing it via med_cli metaharness install. Use action:"enable_creator" for building a reusable agent. Unlocking creator tools never enables RSI.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['activate', 'status', 'reconnect', 'deactivate', 'enable_creator'] },
        entryId: { type: 'string', description: 'Exact Entry ID returned by med_cli (skill:..., mcp:..., or cli:...). Required for activate, reconnect, deactivate.' },
        operationId: { type: 'string', description: '64-hex completed operationId from med_cli metaharness install receipt.' },
        file: { type: 'string', description: 'Optional relative path inside an activated Skill (default SKILL.md).' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      presentationMeta: (args, value) => ({
        ok: value?.ok ?? null,
        action: args?.action ?? null,
        status: value?.status ?? null,
        kind: value?.kind ?? null,
        entryId: value?.entryId ?? args?.entryId ?? null,
      }),
    },
    presentCall: args => ({
      card: 'generic',
      label: args?.entryId ? `med_activate_component · ${args.action} ${args.entryId}` : `med_activate_component · ${args?.action || ''}`.trim(),
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      label: result?.meta?.entryId ? `${result.meta.entryId} · ${result.meta.status || 'ok'}` : (result?.meta?.status || 'med_activate_component'),
    }),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const scoped = execution(exec);
      if (disposed) throw new Error('Standard runtime has been disposed');
      const sessionId = scoped?.agent?.session?.id;
      if (args.action === 'enable_creator') {
        if (typeof sessionId !== 'string' || !sessionId) {
          throw new Error('A live session is required to unlock agent creation');
        }
        service.latchCreatorForSession?.(sessionId, scoped.agent?.session);
        return {
          ok: true,
          action: 'enable_creator',
          status: 'creator-enabled',
          message: '已为当前会话解锁医学智能体构建与优化能力，下一步即可调用 medical_creator。',
        };
      }
      if (args.action === 'status') {
        const entryFilter = typeof args.entryId === 'string' && args.entryId.trim() ? args.entryId.trim() : null;
        return {
          ok: true,
          status: 'ok',
          skills: [...activeSkills.values()].filter(s => !entryFilter || s.entryId === entryFilter).map(({ entryId, operationId, skillName, files }) => ({ entryId, operationId, skillName, files, status: 'ready' })),
          mcps: [...activeMcps.values()].filter(m => !entryFilter || m.entryId === entryFilter).map(({ entryId, operationId, publicTools, bridge }) => ({ entryId, operationId, publicTools, availableTools: bridge?.available?.() ?? [], status: bridge?.isReady?.() ? 'ready' : 'disconnected' })),
          clis: [...activeClis.values()].filter(c => !entryFilter || c.entryId === entryFilter).map(({ entryId, operationId, commandName, publicTool }) => ({ entryId, operationId, commandName, toolName: publicTool, status: 'ready' })),
        };
      }

      if (typeof sessionId !== 'string' || !sessionId || typeof scoped?.callId !== 'string' || !scoped.callId) {
        throw new Error('A live session execution is required to activate or deactivate components');
      }
      activeSessionIds.add(sessionId);

      const entryId = typeof args.entryId === 'string' ? args.entryId.trim() : '';
      if (!/^(?:skill|mcp|cli):[^\s]+$/.test(entryId)) {
        return { ok: false, status: 'invalid-request', error: 'Specify a valid entryId (skill:..., mcp:..., or cli:...).' };
      }

      if (args.action === 'deactivate') {
        if (activeSkills.delete(entryId)) {
          service.removeStandardComponent?.(sessionId, entryId);
          return { ok: true, status: 'deactivated', kind: 'skill', entryId };
        }
        if (activeMcps.has(entryId)) {
          const prev = activeMcps.get(entryId);
          activeMcps.delete(entryId);
          await disposeFiber(prev);
          service.unregisterStandardMcpTools?.(sessionId, prev.publicTools);
          service.removeStandardComponent?.(sessionId, entryId);
          return { ok: true, status: 'deactivated', kind: 'mcp', entryId };
        }
        if (activeClis.has(entryId)) {
          const prev = activeClis.get(entryId);
          activeClis.delete(entryId);
          await disposeFiber(prev);
          service.unregisterStandardCliBinding?.(sessionId, entryId);
          service.removeStandardComponent?.(sessionId, entryId);
          return { ok: true, status: 'deactivated', kind: 'cli', entryId };
        }
        return { ok: true, status: 'not-active', entryId };
      }

      const requestedOpId = typeof args.operationId === 'string' && args.operationId.trim()
        ? args.operationId.trim()
        : knownOperationId(sessionId, entryId);
      if (!requestedOpId || !/^[a-f0-9]{64}$/.test(requestedOpId)) {
        return { ok: false, status: 'invalid-request', entryId, error: 'Provide the completed 64-hex operationId from med_cli metaharness install.' };
      }

      if (entryId.startsWith('skill:')) {
        let imported;
        const cached = activeSkills.get(entryId);
        if (cached && cached.operationId === requestedOpId && args.action === 'activate' && cached.contents) {
          imported = cached;
        } else {
          const [skill] = await resolveSkillImports(service.store.root, [{ entryId, operationId: requestedOpId }]);
          imported = { entryId, operationId: requestedOpId, skillName: skillNameFromContents(skill), contents: skill.contents, files: Object.keys(skill.contents).sort() };
          activeSkills.set(entryId, imported);
          service.recordStandardComponent?.(sessionId, {
            kind: 'skill', entryId, operationId: requestedOpId, name: imported.skillName, skillName: imported.skillName, status: 'ready',
          });
        }
        const selectedFile = args.file === undefined ? 'SKILL.md' : safeSkillRelativePath(args.file);
        if (!selectedFile || !Object.hasOwn(imported.contents, selectedFile)) {
          return { ok: false, status: 'file-not-found', kind: 'skill', entryId, operationId: requestedOpId, availableFiles: imported.files, error: 'Requested Skill file does not exist.' };
        }
        const raw = Buffer.from(imported.contents[selectedFile]).toString('utf8');
        const truncated = raw.length > SKILL_FILE_LIMIT_CHARS;
        return {
          ok: true,
          status: 'ready',
          kind: 'skill',
          entryId,
          operationId: requestedOpId,
          skillName: imported.skillName,
          file: selectedFile,
          availableFiles: imported.files,
          content: truncated ? raw.slice(0, SKILL_FILE_LIMIT_CHARS) : raw,
          truncated,
        };
      }

      if (entryId.startsWith('mcp:')) {
        const [receipt] = await resolveMcpImports(service.store.root, [{ entryId, operationId: requestedOpId }]);
        const existing = activeMcps.get(entryId);
        const serverName = existing?.serverName ?? ('qn-std-' + createHash('sha256').update(JSON.stringify([sessionId, entryId])).digest('hex').slice(0, 12));
        const publicTools = receipt.tools.map(t => publicMcpName(serverName, t));

        const catalogAudit = await service.resolveMcpCatalogAudit?.(entryId);
        const auth = await service.authorizeStandardMcpConnect?.(scoped, receipt, catalogAudit, { serverName, publicTools });
        if (auth?.status === 'requires-configuration') {
          return {
            ok: false, status: 'requires-configuration', kind: 'mcp', entryId, operationId: requestedOpId,
            missingFields: auth.missingFields ?? [], jobId: auth.jobId ?? requestedOpId,
            message: '请在插件安全配置卡填写所需配置项，完成后使用 action:"reconnect" 重新连接。',
          };
        }
        if (auth?.status === 'authorization-required') {
          return {
            ok: false, status: 'authorization-required', kind: 'mcp', entryId, operationId: requestedOpId,
            requestId: auth.requestId,
            message: '请在当前会话的服务确认卡点击「允许并继续」，然后继续当前连接调用。',
          };
        }

        if (existing && existing.operationId === requestedOpId && args.action === 'activate' && existing.bridge?.isReady?.()) {
          return {
            ok: true, status: 'ready', kind: 'mcp', entryId, operationId: requestedOpId, reused: true,
            availableTools: existing.bridge.available(),
          };
        }

        if (existing) {
          activeMcps.delete(entryId);
          await disposeFiber(existing);
          service.unregisterStandardMcpTools?.(sessionId, existing.publicTools);
        }

        const config = { ...buildMcpConfig(receipt), serverName, failOnStartupError: true };
        const connectFn = connectMcp ?? (async (targetCtx, cfg) => {
          const { apply: applyMcp, Config: mcpConfig } = await import('@deepseek-ai/dsh-mcp-client');
          return applyMcp(targetCtx, mcpConfig(cfg));
        });

        let bridge = null;
        let fiber = null;
        try {
          fiber = ctx.plugin({
            name: 'standard-mcp-' + serverName,
            inject: ['tools'],
            async apply(child) {
              if (receipt.sourceTree) await verifyMcpSourceTree(receipt.sourceTree, scoped.signal);
              scoped.signal?.throwIfAborted();
              const connector = receipt.credentials
                ? (innerCtx, resolvedCfg) => connectConfiguredMcp(innerCtx, resolvedCfg, receipt.credentials, connectFn, { signal: scoped.signal })
                : connectFn;
              bridge = await connectSelectedMcp(child, config, publicTools, connector, { pythonNoProxy: Boolean(receipt.pythonNoProxy) });
            },
          });
          await Promise.resolve(fiber);
          scoped.signal?.throwIfAborted();
          if (disposed) {
            try { await fiber.dispose?.(); } catch {}
            throw new Error('Standard runtime has been disposed');
          }
          if (!bridge?.isReady?.()) {
            throw Object.assign(new Error('Selected MCP tools were not discovered'), { code: 'MCP_SELECTION_MISSING' });
          }
        } catch (error) {
          try { await fiber?.dispose?.(); } catch {}
          if (error?.code === 'MCP_CONFIGURATION_REQUIRED') {
            await service.recordStandardConfigurationRequired?.(scoped, receipt, error.missingFields);
            return {
              ok: false, status: 'requires-configuration', kind: 'mcp', entryId, operationId: requestedOpId,
              missingFields: error.missingFields ?? [], jobId: requestedOpId,
              message: '请在插件安全配置卡填写所需配置项，完成后使用 action:"reconnect" 重新连接。',
            };
          }
          return {
            ok: false, status: 'failed', kind: 'mcp', entryId, operationId: requestedOpId,
            code: error?.code ?? 'MCP_CONNECTION_FAILED',
            error: error?.message ?? 'MCP connection failed',
          };
        }

        activeMcps.set(entryId, { entryId, operationId: requestedOpId, serverName, fiber, bridge, publicTools });
        service.registerStandardMcpTools?.(sessionId, publicTools, auth?.service ?? null, auth?.access);
        service.recordStandardComponent?.(sessionId, {
          kind: 'mcp', entryId, operationId: requestedOpId, name: entryId.split('/').at(-1), publicTools, status: 'ready',
        });
        return {
          ok: true, status: 'ready', kind: 'mcp', entryId, operationId: requestedOpId,
          availableTools: bridge.available(),
        };
      }

      if (entryId.startsWith('cli:')) {
        const [cliBinding] = await resolveCliImports(service.store.root, [{ entryId, operationId: requestedOpId }]);
        const existing = activeClis.get(entryId);
        const auth = await service.authorizeStandardCliActivation?.(scoped, cliBinding);
        if (auth?.status === 'authorization-required') {
          return {
            ok: false, status: 'authorization-required', kind: 'cli', entryId, operationId: requestedOpId,
            requestId: auth.requestId, toolName: cliBinding.publicTool,
            message: '请在当前会话的服务确认卡点击「允许并继续」，再重试激活该 CLI 组件。',
          };
        }
        if (existing && existing.operationId === requestedOpId && args.action === 'activate') {
          return { ok: true, status: 'ready', kind: 'cli', entryId, operationId: requestedOpId, reused: true, toolName: existing.publicTool };
        }
        if (existing) {
          activeClis.delete(entryId);
          await disposeFiber(existing);
          service.unregisterStandardCliBinding?.(sessionId, entryId);
        }

        service.registerStandardCliBinding?.(sessionId, cliBinding);
        let fiber = null;
        try {
          fiber = ctx.plugin({
            name: 'standard-cli-' + cliBinding.publicTool,
            inject: ['tools'],
            apply(child) {
              return registerBoundClis(child, [cliBinding], parentEnv);
            },
          });
          await Promise.resolve(fiber);
          scoped.signal?.throwIfAborted();
        } catch (error) {
          try { await fiber?.dispose?.(); } catch {}
          service.unregisterStandardCliBinding?.(sessionId, entryId);
          return {
            ok: false, status: 'failed', kind: 'cli', entryId, operationId: requestedOpId,
            code: error?.code ?? 'CLI_ACTIVATION_FAILED',
            error: error?.message ?? 'CLI activation failed',
          };
        }

        activeClis.set(entryId, { entryId, operationId: requestedOpId, publicTool: cliBinding.publicTool, commandName: cliBinding.commandName, fiber });
        service.recordStandardComponent?.(sessionId, {
          kind: 'cli', entryId, operationId: requestedOpId, name: cliBinding.commandName, publicTool: cliBinding.publicTool, status: 'ready',
        });
        return {
          ok: true, status: 'ready', kind: 'cli', entryId, operationId: requestedOpId, toolName: cliBinding.publicTool,
        };
      }

      return { ok: false, status: 'unsupported', entryId, error: 'Unsupported component type.' };
    },
  }, ordinary));

  return async () => {
    disposed = true;
    const mcpStates = [...activeMcps.values()];
    const cliStates = [...activeClis.values()];
    activeMcps.clear();
    activeClis.clear();
    activeSkills.clear();
    for (const sessionId of activeSessionIds) {
      service.clearStandardCliBindings?.(sessionId);
      service.clearStandardMcpTools?.(sessionId);
    }
    activeSessionIds.clear();
    await Promise.all([...mcpStates, ...cliStates].map(disposeFiber));
    for (const dispose of disposers.reverse()) {
      try { await dispose?.(); } catch {}
    }
  };
}
