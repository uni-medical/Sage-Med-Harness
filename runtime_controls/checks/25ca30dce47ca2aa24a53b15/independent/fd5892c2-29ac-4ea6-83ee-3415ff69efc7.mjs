// LOCKED: false
/**
 * 独立验收：DART 改编的事件驱动编排扩展服务。
 *
 * 论文依据（DART, §III-B4 / §VIII）：web 侧发布高层行为命令（含 commandId、
 * type、timestamp、params），按 deployment/device/session 作用域主题路由；
 * 机器人回执 status / completion / error，orchestrator 只在 completion 时推进，
 * error 使该命令失败，status 仅观测；论文 Discussion 明确要求显式完成信号、
 * 超时与恢复协议。本 Entry 声明的可配置超时（timedOut + retry/abort）是该
 * 恢复协议的实现，prompt context 是改写后在 DSH 中的进度可见面。
 *
 * 不替换 AgentFactory；本检查只验证：真实服务的状态机语义、作用域隔离、
 * 超时/重试/终止恢复路径，以及进度是否真的进入真实模型上下文并随真实状态变化。
 */
const SERVICE = 'dartOrchestrator';
const PROGRESS_CONTEXT = 'dartOrchestrator.progress';
const PROGRESS_LINE = 'DART orchestration progress:';

function parseProgress(text, assert) {
  const line = String(text)
    .split('\n')
    .map((s) => s.trim())
    .find((s) => s.startsWith(PROGRESS_LINE));
  assert.ok(line, `模型上下文应包含编排进度行，实际为: ${String(text).slice(0, 200)}`);
  const num = (key) => {
    const m = line.match(new RegExp(`${key}=(\\d+)`));
    assert.ok(m, `进度行缺少 ${key}: ${line}`);
    return Number(m[1]);
  };
  const out = { line, pending: num('pending'), completed: num('completed'), failed: num('failed'), timedOut: num('timedOut') };
  for (const [k, v] of Object.entries(out)) {
    if (k !== 'line') assert.ok(Number.isInteger(v) && v >= 0, `进度 ${k} 必须是非负整数`);
  }
  return out;
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

function progressLinesOf(request, assert) {
  assert.ok(request && Array.isArray(request.messages), '真实模型请求必须包含 messages 数组');
  const lines = [];
  for (const msg of request.messages) {
    const text = messageText(msg);
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (line.startsWith(PROGRESS_LINE)) {
        lines.push({ line, sourceKind: msg?.source?.kind ?? null, role: msg?.role ?? null });
      }
    }
  }
  return lines;
}

function scopeTag() {
  return `rev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function serviceOf(ctx, assert) {
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc, `真实服务 ${SERVICE} 必须已通过 ctx.provide 注册，可在 ctx.reflect.get 读取`);
  for (const method of ['publish', 'consume', 'sweep', 'retry', 'abort', 'snapshot', 'createCommand', 'createReceipt']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE}.${method} 必须是真实方法`);
  }
  return svc;
}

/** 第一层：真实 Profile 中的服务语义与真实 prompt 组装。 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', '本验收仅适用于 orchestration 角色');
  const svc = await serviceOf(ctx, assert);
  const tag = scopeTag();
  const scope = { deployment: `${tag}-dep`, device: `${tag}-dev`, session: `${tag}-sess` };
  const otherScope = { deployment: scope.deployment, device: scope.device, session: `${tag}-other` };
  const topic = `${scope.deployment}/${scope.device}/${scope.session}`;

  // 1) 高层命令契约：commandId/type/timestamp/params + 三段作用域主题。
  const cmd = svc.createCommand({
    type: 'speak',
    scope,
    params: { text: 'hello', volume: 0.5 },
    now: 1000,
    commandId: `${tag}-c1`,
  });
  assert.equal(cmd.commandId, `${tag}-c1`);
  assert.equal(cmd.type, 'speak');
  assert.equal(cmd.timestamp, 1000);
  assert.equal(cmd.topic, topic, '命令主题必须由 deployment/device/session 三段组成');
  assert.equal(cmd.attempt, 1, '首次发布 attempt 必须为 1');
  assert.equal(cmd.params.volume, 0.5, 'params 必须原样随命令携带');
  let rejected = false;
  try {
    svc.createCommand({ type: '', scope });
  } catch {
    rejected = true;
  }
  assert.ok(rejected, '缺少 type 的命令必须被拒绝');
  rejected = false;
  try {
    svc.createCommand({ type: 'speak', scope: { deployment: 'd', device: 'x' } });
  } catch {
    rejected = true;
  }
  assert.ok(rejected, '缺少完整三段作用域的命令必须被拒绝');

  const base = svc.snapshot();
  svc.publish(cmd);
  let dup = false;
  try {
    svc.publish(cmd);
  } catch {
    dup = true;
  }
  assert.ok(dup, '同一 commandId 重复发布必须被拒绝');

  // 2) status 只更新观测、不推进。
  const st = svc.consume(svc.createReceipt({ commandId: cmd.commandId, kind: 'status', scope, now: 1001, detail: { progress: 0.5 } }));
  assert.equal(st.action, 'observe', 'status 回执必须只观测');
  const afterStatus = svc.snapshot();
  assert.equal(afterStatus.pending.length, base.pending.length + 1, 'status 不应移除待处理命令');
  assert.ok(afterStatus.observations.some((o) => o.receipt.commandId === cmd.commandId));

  // 3) 作用域隔离：其它 session 的回执不得推进，也不得被认领。
  const cross = svc.consume(svc.createReceipt({ commandId: cmd.commandId, kind: 'completion', scope: otherScope, now: 1002 }));
  assert.equal(cross.action, 'ignore', '跨作用域 completion 必须不可见');
  assert.equal(svc.snapshot().pending.length, base.pending.length + 1, '跨作用域回执不得移除命令');
  // 时间早于命令的回执同样无效。
  const stale = svc.consume(svc.createReceipt({ commandId: cmd.commandId, kind: 'completion', scope, now: 999 }));
  assert.equal(stale.action, 'ignore', '早于命令时间戳的回执必须被忽略');

  // 4) 进度进入真实系统提示组装，并随真实状态刷新。
  const assembled1 = await ctx.systemPrompt.assemble({});
  const ctxSpec1 = (assembled1.contexts || []).find((c) => c.name === PROGRESS_CONTEXT);
  assert.ok(ctxSpec1, `真实提示组装必须包含带前缀的 ${PROGRESS_CONTEXT} 上下文`);
  assert.equal(typeof ctxSpec1.text, 'string');
  const p1 = parseProgress(ctxSpec1.text, assert);
  const snap1 = svc.snapshot();
  assert.equal(p1.pending, snap1.pending.length, '上下文中的 pending 必须等于真实状态');
  assert.ok(p1.pending >= base.pending.length + 1);

  // 5) completion 推进步骤。
  const done = svc.consume(svc.createReceipt({ commandId: cmd.commandId, kind: 'completion', scope, now: 1003 }));
  assert.equal(done.action, 'advance', 'completion 必须推进步骤');
  const snap2 = svc.snapshot();
  assert.equal(snap2.pending.length, snap1.pending.length - 1, 'completion 后该命令必须离开 pending');
  assert.ok(snap2.completed.some((e) => e.command.commandId === cmd.commandId), '完成记录必须可核对');

  const assembled2 = await ctx.systemPrompt.assemble({});
  const ctxSpec2 = (assembled2.contexts || []).find((c) => c.name === PROGRESS_CONTEXT);
  assert.ok(ctxSpec2, '第二次组装仍必须包含编排进度上下文');
  const p2 = parseProgress(ctxSpec2.text, assert);
  assert.equal(p2.pending, snap2.pending.length);
  assert.equal(p2.completed, snap2.completed.length);
  assert.notEqual(ctxSpec2.text, ctxSpec1.text, '真实状态变化必须改变进入提示的进度文本');

  // 6) error 使命令失败，不推进。
  const cmd3 = svc.createCommand({ type: 'nod', scope, now: 2000, commandId: `${tag}-c3` });
  svc.publish(cmd3);
  const failed = svc.consume(svc.createReceipt({ commandId: cmd3.commandId, kind: 'error', scope, now: 2001, detail: { code: 'motor-stall' } }));
  assert.equal(failed.action, 'fail', 'error 必须使该命令失败');
  const snap3 = svc.snapshot();
  assert.equal(snap3.pending.length, snap2.pending.length, '失败命令必须离开 pending 并回到基线');
  assert.ok(snap3.failed.some((e) => e.command.commandId === cmd3.commandId && e.receipt.detail.code === 'motor-stall'));

  // 7) 未超时命令不可 retry；未知回执忽略。
  let retryRejected = false;
  try {
    svc.retry(cmd3.commandId, 3000);
  } catch {
    retryRejected = true;
  }
  assert.ok(retryRejected, '未进入 timedOut 的命令不允许 retry');
  const unknown = svc.consume(svc.createReceipt({ commandId: `${tag}-missing`, kind: 'completion', scope, now: 3001 }));
  assert.equal(unknown.action, 'ignore', '未知 commandId 的回执必须被忽略');
  assert.equal(unknown.reason, 'unknown-command');

  // 8) 超时 → timedOut 集合；retry 同一 commandId 的新尝试；abort 终止。
  const staleCmd = svc.createCommand({ type: 'speak', scope, params: { text: 'old' }, now: Date.now() - 86_400_000, commandId: `${tag}-c4` });
  svc.publish(staleCmd);
  const expired = svc.sweep(Date.now());
  assert.ok(expired.some((c) => c.commandId === staleCmd.commandId), '超过可配置超时的命令必须被清扫');
  const snap4 = svc.snapshot();
  assert.ok(snap4.timedOut.some((c) => c.commandId === staleCmd.commandId), '超时命令必须进入 timedOut 集合');
  assert.ok(!snap4.pending.some((c) => c.commandId === staleCmd.commandId), '超时命令必须离开 pending');
  const late = svc.consume(svc.createReceipt({ commandId: staleCmd.commandId, kind: 'completion', scope, now: Date.now() }));
  assert.equal(late.action, 'ignore', '超时后的迟到 completion 不得推进旧步骤');

  const retried = svc.retry(staleCmd.commandId, Date.now());
  assert.equal(retried.commandId, staleCmd.commandId, 'retry 必须重发同一 commandId');
  assert.equal(retried.attempt, 2, 'retry 必须是新尝试（attempt+1）');
  assert.ok(svc.snapshot().pending.some((c) => c.commandId === staleCmd.commandId && c.attempt === 2), '重试必须回到 pending');
  const advanced = svc.consume(svc.createReceipt({ commandId: staleCmd.commandId, kind: 'completion', scope, now: Date.now() }));
  assert.equal(advanced.action, 'advance', '重试后的 completion 必须推进');

  const abortCmd = svc.createCommand({ type: 'nod', scope, now: Date.now(), commandId: `${tag}-c5` });
  svc.publish(abortCmd);
  assert.equal(svc.abort(abortCmd.commandId), true, 'abort 必须能终止待处理命令');
  assert.equal(svc.abort(abortCmd.commandId), false, '重复 abort 必须返回未终止');
  assert.ok(!svc.snapshot().pending.some((c) => c.commandId === abortCmd.commandId), '被终止命令不得留在 pending');
}

/** 第二层：另一个全新真实 DSH Profile 中，用真实 Agent 回合核对状态驱动的上下文。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration');
  const svc = await serviceOf(ctx, assert);
  const tag = scopeTag();
  const scope = { deployment: `${tag}-dep`, device: `${tag}-dev`, session: `${tag}-sess` };
  const otherScope = { deployment: scope.deployment, device: scope.device, session: `${tag}-other` };
  const commandId = `${tag}-cmd1`;
  const record = {};

  const turn1 = await runTask({
    prompt: '只汇报编排进度，不要执行任何工具。',
    responses: ['已读取编排进度。'],
    before() {
      const cmd = svc.createCommand({ type: 'speak', scope, params: { text: '核查' }, now: 1_000_000, commandId });
      svc.publish(cmd);
      // 其它 session 的 completion 必须被隔离，不能推进本命令。
      const cross = svc.consume(
        svc.createReceipt({ commandId, kind: 'completion', scope: otherScope, now: 1_000_001 }),
      );
      const snap = svc.snapshot();
      record.crossAction = cross.action;
      record.turn1Pending = snap.pending.length;
      record.turn1Completed = snap.completed.length;
      record.turn1Failed = snap.failed.length;
      record.turn1StillPending = snap.pending.some((c) => c.commandId === commandId);
    },
    after(_agent, { requests }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合必须产生模型请求');
      const last = requests[requests.length - 1];
      const lines = progressLinesOf(last, assert);
      assert.ok(lines.length >= 1, '真实模型请求必须包含插件注册的编排进度上下文');
      const expected = `${PROGRESS_LINE} pending=${record.turn1Pending} completed=${record.turn1Completed} failed=${record.turn1Failed}`;
      const matches = lines.filter((l) => l.line.startsWith(expected));
      assert.equal(matches.length, 1, `真实请求中该进度快照必须恰好出现一次（去重），实际: ${JSON.stringify(lines.map((l) => l.line))}`);
      assert.equal(matches[0].sourceKind, 'runtime-context', '编排进度必须以 runtime-context 用户消息物化');
      record.turn1Line = matches[0].line;
    },
  });

  assert.ok(turn1 && Array.isArray(turn1.events), 'runTask 必须返回真实会话事件');
  assert.equal(record.crossAction, 'ignore', '真实回合内跨作用域回执必须被忽略');
  assert.equal(record.turn1StillPending, true, '跨作用域回执不得推进本作用域命令');

  const turn2 = await runTask({
    prompt: '再次汇报编排进度，不要执行任何工具。',
    responses: ['已更新编排进度。'],
    before() {
      // 真实 completion 在同一作用域推进该命令；error 使另一条命令失败。
      const advance = svc.consume(
        svc.createReceipt({ commandId, kind: 'completion', scope, now: 1_000_002 }),
      );
      const failing = svc.createCommand({ type: 'nod', scope, now: 1_000_002, commandId: `${tag}-cmd2` });
      svc.publish(failing);
      const failRes = svc.consume(
        svc.createReceipt({ commandId: failing.commandId, kind: 'error', scope, now: 1_000_003, detail: { code: 'stall' } }),
      );
      const snap = svc.snapshot();
      record.advanceAction = advance.action;
      record.failAction = failRes.action;
      record.turn2Pending = snap.pending.length;
      record.turn2Completed = snap.completed.length;
      record.turn2Failed = snap.failed.length;
      record.turn2HasCompleted = snap.completed.some((e) => e.command.commandId === commandId);
    },
    after(_agent, { requests }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, '第二个真实回合必须产生模型请求');
      const last = requests[requests.length - 1];
      const lines = progressLinesOf(last, assert);
      assert.ok(lines.length >= 1, '第二个真实回合仍必须物化编排进度上下文');
      const expected = `${PROGRESS_LINE} pending=${record.turn2Pending} completed=${record.turn2Completed} failed=${record.turn2Failed}`;
      const matches = lines.filter((l) => l.line.startsWith(expected));
      assert.equal(matches.length, 1, `新状态必须在真实请求中恰好出现一次，实际: ${JSON.stringify(lines.map((l) => l.line))}`);
      assert.equal(matches[0].sourceKind, 'runtime-context');
      record.turn2Line = matches[0].line;
      // 模型真实看到的是当前状态，而不是上一回合的旧快照。
      const live = svc.snapshot();
      assert.equal(live.completed.length, record.turn2Completed, '回合内写入的真实完成数必须与请求中上下文一致');
    },
  });

  assert.ok(turn2 && Array.isArray(turn2.events), 'runTask 必须返回真实会话事件');
  assert.equal(record.advanceAction, 'advance', '同一作用域 completion 必须在真实回合中推进编排');
  assert.equal(record.failAction, 'fail', 'error 必须在真实回合中使命令失败');
  assert.equal(record.turn2HasCompleted, true, '推进后的命令必须出现在真实完成记录中');
  assert.notEqual(record.turn2Line, record.turn1Line, '不同真实编排状态必须产生不同模型上下文');
  assert.match(record.turn2Line, new RegExp(`completed=${record.turn2Completed}`), '上下文中的完成数必须反映真实推进');
  assert.match(record.turn2Line, /failed=([1-9]\d*)/, 'error 回执必须反映为失败计数');
}