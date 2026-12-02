// LOCKED: false
/**
 * 独立验收：ggplotAgent 的受限执行环境机制（角色 permissions）。
 *
 * 论文依据：R 脚本在受限容器中执行；环境刻意只预装 tidyverse、ggrepel 等核心包，
 * 扩展包（如 ggridges/ggvenn）不预装，并限制调试智能体自动安装缺失包。
 *
 * 接入选择（供修复者）：保留原生 @deepseek-ai/dsh-sandbox-policy，不占用
 * `sandboxPolicy` 服务名；插件以唯一命名服务组合原生策略，白名单判定可被真实
 * 服务调用断言，registerWritableRoot 必须真正到达原生 sandboxPolicy（而不是仅
 * 在插件内部记账），并因此出现在模型可见的运行时策略上下文中。
 *
 * 本文件不导入插件源码或自测，只用真实宿主 ctx 的服务与真实 Agent 回合。
 */

import { tmpdir } from 'node:os';
import { join as joinPath, sep } from 'node:path';

const MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const FALLBACK_SERVICE_NAMES = [
  'sandboxPolicyWhitelist',
  'sandboxWhitelist',
  'sandboxWhitelistPolicy',
  'sandboxPolicyWhitelistService',
];

function declaredServiceNames(ctx) {
  const props = ctx && ctx.reflect && ctx.reflect.props;
  if (!props || typeof props !== 'object') return [];
  return Object.keys(props).filter(
    (n) => !n.startsWith('_') && n !== 'prototype' && n !== 'then' && !/^\d+$/.test(n),
  );
}

function readService(ctx, name) {
  try {
    const value = ctx.reflect.get(name, false);
    if (value !== undefined) return value;
  } catch {
    // 非活动实现等读取失败视为未提供
  }
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

function pick(service, names) {
  for (const n of names) {
    if (service && typeof service[n] === 'function') return service[n].bind(service);
  }
  return undefined;
}

function policyShape(service) {
  if (!service || typeof service !== 'object') return undefined;
  const shape = {
    resolve: pick(service, ['resolve', 'resolvePolicy', 'policyFor']),
    overrideOf: pick(service, ['overrideOf', 'modeOf', 'modeOverrideOf']),
    registerWritableRoot: pick(service, ['registerWritableRoot', 'registerWritableDirectory']),
    checkPackage: pick(service, ['checkPackage', 'checkPackageAllowed', 'isPackageAllowed']),
    checkAutoInstall: pick(service, ['checkAutoInstall', 'checkAutoInstallAllowed', 'autoInstallAllowed']),
    checkWritable: pick(service, ['checkWritable', 'checkPathWritable', 'isPathWritable', 'canWrite']),
  };
  return Object.values(shape).every((fn) => typeof fn === 'function') ? shape : undefined;
}

function findPolicyService(ctx, assert) {
  const names = declaredServiceNames(ctx);
  const ordered = [
    ...names.filter((n) => /whitelist|package|policy/i.test(n)),
    ...FALLBACK_SERVICE_NAMES,
    ...names,
  ];
  const seen = new Set();
  for (const name of ordered) {
    if (seen.has(name) || name === 'sandboxPolicy' || name === 'sandbox') continue;
    seen.add(name);
    const service = readService(ctx, name);
    const shape = policyShape(service);
    if (shape) return { name, service, shape };
  }
  assert.fail(
    `未发现提供包白名单的 sandbox 策略服务；当前已声明服务: ${names.join(', ') || '(none)'}`,
  );
  return undefined;
}

function decisionAllowed(result) {
  if (typeof result === 'boolean') return result;
  return Boolean(result && result.allowed === true);
}

function writable(result) {
  if (typeof result === 'boolean') return result;
  return Boolean(result && result.writable === true);
}

function textBlocksOfRequest(request) {
  const parts = [];
  for (const message of request && Array.isArray(request.messages) ? request.messages : []) {
    const content = message && message.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && typeof block.text === 'string' && (block.type === undefined || block.type === 'text')) {
        parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function outsideDir(cwd, tag) {
  const candidates = [
    joinPath(tmpdir(), `${tag}-${process.pid}`),
    joinPath(sep, `${tag}-${process.pid}`),
  ];
  const prefix = cwd.endsWith(sep) ? cwd : cwd + sep;
  for (const candidate of candidates) {
    if (candidate !== cwd && !candidate.startsWith(prefix)) return candidate;
  }
  return candidates[0];
}

function workspaceOf(ctx, assert, cwd) {
  assert.equal(typeof ctx.sessions?.create, 'function', '宿主必须提供真实的 ctx.sessions.create');
  const session = ctx.sessions.create(undefined, { meta: { cwd } });
  assert.ok(session, 'ctx.sessions.create 必须返回真实 Session');
  assert.equal(session.header.cwd, cwd, '真实 Session 的 header.cwd 应等于创建时的 cwd');
  return session;
}

function setNativeMode(session, assert, mode) {
  // 原生写路径：sandbox/mode 是只记日志的设置事件（与 @deepseek-ai/dsh-sandbox-policy 一致）
  session.append('sandbox/mode', { mode });
  return mode;
}

/** 依据真实宿主服务检查策略解析、包白名单、自动安装门与可写根注册/撤销。 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'permissions');
  assert.ok(ctx && typeof ctx === 'object', '真实宿主 ctx 必须存在');

  // 1) 原生 sandboxPolicy 必须仍在位可用：本插件是扩展，不是替换，不能制造服务冲突。
  const native = ctx.sandboxPolicy;
  assert.ok(native && typeof native === 'object', '原生 ctx.sandboxPolicy 必须可用（插件不得占用该服务名）');
  assert.equal(typeof native.resolve, 'function', '原生 sandboxPolicy.resolve 必须可用');
  assert.equal(typeof native.registerWritableRoot, 'function', '原生 sandboxPolicy.registerWritableRoot 必须可用');
  assert.equal(typeof native.overrideOf, 'function', '原生 sandboxPolicy.overrideOf 必须可用');

  const cwd = process.cwd();
  const session = workspaceOf(ctx, assert, cwd);

  // 2) 发现插件注册的唯一命名策略服务（不假定旧实现的服务名）。
  const found = findPolicyService(ctx, assert);
  const { name: serviceName, shape } = found;
  assert.ok(serviceName && serviceName !== 'sandboxPolicy', `插件服务必须是唯一命名，实际为 ${serviceName}`);

  // 3) 用原生会话模式写路径确定性地进入 workspace-write，再核对解析结果。
  setNativeMode(session, assert, 'workspace-write');
  assert.equal(native.overrideOf(session), 'workspace-write', '原生 overrideOf 应反映 sandbox/mode 事件');

  const resolved = shape.resolve({ session });
  assert.ok(resolved && typeof resolved === 'object', '策略服务必须返回解析结果');
  assert.equal(resolved.workspaceRoot, cwd, 'workspaceRoot 必须来自真实 session.header.cwd');
  assert.equal(resolved.mode, 'workspace-write', '解析模式必须跟随原生会话模式');
  assert.ok(MODES.has(resolved.mode), '模式必须是三种受支持模式之一');

  const insideTarget = joinPath(cwd, 'artifact.txt');
  assert.equal(writable(shape.checkWritable(session, insideTarget)), true, 'workspace-write 下工作区内文件必须可写');
  const outsideTarget = joinPath(outsideDir(cwd, 'dsh-outside'), 'x.txt');
  assert.equal(
    writable(shape.checkWritable(session, outsideTarget)),
    false,
    'workspace-write 下未注册的区外文件必须不可写',
  );

  // 4) 论文核心：核心包白名单与扩展包拒绝。
  assert.equal(decisionAllowed(shape.checkPackage('tidyverse')), true, 'tidyverse 必须在核心包白名单内');
  assert.equal(decisionAllowed(shape.checkPackage('ggrepel')), true, 'ggrepel 必须在核心包白名单内');
  assert.equal(decisionAllowed(shape.checkPackage('ggridges')), false, '扩展包 ggridges 必须默认拒绝');
  assert.equal(decisionAllowed(shape.checkPackage('ggvenn')), false, '扩展包 ggvenn 必须默认拒绝');

  // 5) 论文核心：默认禁止自动安装缺失包。
  assert.equal(decisionAllowed(shape.checkAutoInstall('tidyverse')), false, '默认禁止自动安装（即使白名单包）');
  assert.equal(decisionAllowed(shape.checkAutoInstall('ggridges')), false, '默认禁止自动安装扩展包');

  // 非法输入不得被放行（抛错或返回拒绝都接受）。
  let blankAllowed = false;
  try {
    blankAllowed = decisionAllowed(shape.checkPackage('   '));
  } catch {
    blankAllowed = false;
  }
  assert.equal(blankAllowed, false, '空白包名不得被放行');

  // 6) 注册可写根必须真正到达原生 sandboxPolicy，而不是插件内部记账。
  const extraRoot = outsideDir(cwd, 'dsh-writable');
  assert.ok(!extraRoot.startsWith(cwd + sep), '验收用可写根必须位于工作区之外');
  const revoke = shape.registerWritableRoot(session, extraRoot);
  assert.equal(typeof revoke, 'function', 'registerWritableRoot 必须返回撤销函数');

  const nativeWithExtra = native.resolve({ session });
  assert.ok(
    Array.isArray(nativeWithExtra.additionalWritableRoots) && nativeWithExtra.additionalWritableRoots.includes(extraRoot),
    `注册必须委托到原生 sandboxPolicy，实际为 ${JSON.stringify(nativeWithExtra.additionalWritableRoots)}`,
  );
  const pluginWithExtra = shape.resolve({ session });
  assert.ok(
    Array.isArray(pluginWithExtra.additionalWritableRoots) && pluginWithExtra.additionalWritableRoots.includes(extraRoot),
    '策略服务解析结果必须包含已注册的可写根',
  );
  assert.equal(writable(shape.checkWritable(session, joinPath(extraRoot, 'result.png'))), true, '注册后可写根内文件必须可写');

  revoke();
  const nativeAfterRevoke = native.resolve({ session });
  assert.ok(
    !(Array.isArray(nativeAfterRevoke.additionalWritableRoots) && nativeAfterRevoke.additionalWritableRoots.includes(extraRoot)),
    '撤销后原生 sandboxPolicy 不得再授权该根',
  );
  assert.equal(writable(shape.checkWritable(session, joinPath(extraRoot, 'result.png'))), false, '撤销后可写根内文件必须不可写');

  // 7) 原生会话模式切换到 read-only 后，同一策略服务必须拒绝写入。
  setNativeMode(session, assert, 'read-only');
  assert.equal(shape.overrideOf(session), 'read-only', '策略服务 overrideOf 必须反映原生 sandbox/mode 事件');
  const readOnlyResolved = shape.resolve({ session });
  assert.equal(readOnlyResolved.mode, 'read-only', 'read-only 会话必须解析为 read-only');
  assert.equal(writable(shape.checkWritable(session, insideTarget)), false, 'read-only 模式必须禁止写入工作区');
}

/** 真实 Agent 回合：注册的可写根进入原生策略与模型可见运行时上下文，白名单决策在同一任务内生效。 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'permissions');
  assert.ok(ctx && typeof ctx === 'object', '真实宿主 ctx 必须存在');
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask');

  const native = ctx.sandboxPolicy;
  assert.ok(native && typeof native.resolve === 'function', '原生 ctx.sandboxPolicy 必须可用');
  const found = findPolicyService(ctx, assert);
  const { shape } = found;

  const extraRootFor = (cwd) => outsideDir(cwd, 'dsh-task-writable');
  const facts = {};

  const result = await runTask({
    prompt: '请报告本次受控执行环境的可写目录与允许的 R 核心包，然后回答“受控环境已确认”。',
    responses: ['受控环境已确认。'],
    before(agent) {
      assert.ok(agent && agent.session, 'before 必须收到真实 Agent 会话');
      const session = agent.session;
      const cwd = session.header.cwd;
      assert.equal(typeof cwd, 'string', '真实任务会话必须有 cwd');
      facts.extraRoot = extraRootFor(cwd);
      assert.ok(!facts.extraRoot.startsWith(cwd + sep), '任务用可写根必须位于工作区之外');

      // 用原生模式写路径确保 workspace-write 语义，随后由插件服务注册可写根。
      session.append('sandbox/mode', { mode: 'workspace-write' });
      facts.mode = native.overrideOf(session);
      facts.pkgCore = decisionAllowed(shape.checkPackage('tidyverse'));
      facts.pkgExtension = decisionAllowed(shape.checkPackage('ggridges'));
      facts.autoInstall = decisionAllowed(shape.checkAutoInstall('tidyverse'));
      facts.revoke = shape.registerWritableRoot(session, facts.extraRoot);
      facts.nativeExtra = native.resolve({ session }).additionalWritableRoots ?? [];
    },
    after(agent, { requests, events }) {
      assert.ok(agent && agent.session, 'after 必须收到真实 Agent 会话');
      const session = agent.session;

      // 权限决策在真实回合中仍然生效：原生策略与插件解析都携带该可写根。
      const nativeResolved = native.resolve({ session });
      assert.equal(nativeResolved.mode, 'workspace-write', '任务回合应在 workspace-write 模式下运行');
      assert.ok(
        Array.isArray(nativeResolved.additionalWritableRoots) && nativeResolved.additionalWritableRoots.includes(facts.extraRoot),
        '插件注册的可写根必须在任务回合内进入原生策略',
      );
      assert.equal(writable(shape.checkWritable(session, joinPath(facts.extraRoot, 'plot.png'))), true, '注册根内文件在任务中必须可写');
      assert.equal(
        writable(shape.checkWritable(session, joinPath(outsideDir(session.header.cwd, 'dsh-task-outside'), 'x.txt'))),
        false,
        '未注册的区外路径在任务中必须不可写',
      );

      // 模型可见上下文：运行时策略快照只在 messages[].content 的文本块中查找。
      assert.ok(Array.isArray(requests) && requests.length > 0, 'runTask 必须返回真实模型请求');
      const lastRequest = requests[requests.length - 1];
      const visibleText = textBlocksOfRequest(lastRequest);
      assert.ok(visibleText.length > 0, '所选模型请求必须包含文本内容');
      assert.ok(
        visibleText.includes(facts.extraRoot),
        `模型可见上下文必须包含任务中注册的可写根 ${facts.extraRoot}；实际文本片段: ${visibleText.slice(0, 600)}`,
      );

      // 真实会话事件：用户消息与回合事件存在。
      assert.ok(Array.isArray(events) && events.length > 0, 'runTask 必须返回真实会话事件');
      const eventTypes = events.map((e) => (e && typeof e.type === 'string' ? e.type : String(e && e.data && e.data.type)));
      assert.ok(eventTypes.includes('user/message'), `会话事件必须包含真实用户消息，实际类型: ${eventTypes.join(', ')}`);
      assert.ok(events.length >= 2, '真实 Agent 回合必须留下不止一个会话事件');

      if (typeof facts.revoke === 'function') facts.revoke();
    },
  });

  assert.ok(result && typeof result === 'object', 'runTask 必须返回请求与事件');
  assert.equal(facts.mode, 'workspace-write', 'before 阶段必须把任务会话置于 workspace-write');
  assert.equal(facts.pkgCore, true, '任务中 tidyverse 必须被允许');
  assert.equal(facts.pkgExtension, false, '任务中扩展包 ggridges 必须被拒绝');
  assert.equal(facts.autoInstall, false, '任务中必须禁止自动安装缺失包');
  assert.ok(
    Array.isArray(facts.nativeExtra) && facts.nativeExtra.includes(facts.extraRoot),
    'before 注册的可写根必须进入原生策略快照',
  );
  assert.equal(typeof facts.revoke, 'function', 'registerWritableRoot 必须返回撤销函数');
}