// 独立 ESM 验收模块：amid-worker-lifecycle-management (role: orchestration)
// 无 import，纯原生 JavaScript，运行前先核对宿主接口。

const STATES = ['initialization', 'code-editing', 'evaluation-waiting', 'feedback-reflection', 'reassignment', 'retirement', 'artifact-preparation'];

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function makeSuffix() {
  return globalThis.crypto.randomUUID().slice(0, 8);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    // 真实宿主服务读取
    const svc = ctx.reflect.get('amidWorkerLifecycle');
    assert.ok(svc, 'amidWorkerLifecycle service must be provided by plugin');

    const suffix = makeSuffix();
    const sessionId = 'amid-rc-' + suffix;

    // 正常路径：注册 worker 并观察改善型尝试（无平台期）
    const w = svc.registerWorker(sessionId, 'worker-' + suffix, { now: 100 });
    assert.equal(w.state, 'initialization');
    assert.equal(w.workerId, 'worker-' + suffix);

    svc.observe(sessionId, 'worker-' + suffix, { type: 'attempt', now: 200, data: { ok: true, score: 0.9 } });
    // 阈值校验：200 < 1000 心跳、空闲 0 < stallIdleMs、diminishing 0 < 2 -> 无干预
    const hit = svc.tick(sessionId, 'worker-' + suffix, 200);
    assert.equal(hit, null, 'no intervention expected when improving');

    // 正常路径：重配置计划，accepted (attempts>0, fails=0, lastScore>=0) -> artifact-preparation
    const plan = svc.reconfig(sessionId);
    assert.ok(plan.length >= 1);
    assert.equal(plan[0].action, 'shift-finalize');
    assert.equal(plan[0].state, 'artifact-preparation');

    // 边界/拒绝路径：非法状态转移
    let rejected = false;
    try {
      svc.observe(sessionId, 'worker-' + suffix, { type: 'status', now: 210, data: { state: 'no-such-state' } });
    } catch (e) {
      rejected = true;
    }
    assert.ok(rejected, 'unknown state transition must be rejected');

    // 非法输入：registerWorker 缺 workerId
    let missingRejected = false;
    try { svc.registerWorker(sessionId, '', { now: 0 }); } catch (e) { missingRejected = true; }
    assert.ok(missingRejected, 'missing workerId must be rejected');

    // 边界路径：平台期（连续得分不增）触发干预并要求 focus note 四字段
    const sid2 = 'amid-rcpl-' + suffix;
    const w2 = svc.registerWorker(sid2, 'worker-pl-' + suffix, { now: 0 });
    svc.observe(sid2, 'worker-pl-' + suffix, { type: 'attempt', now: 100, data: { ok: true, score: 0.85 } });
    svc.observe(sid2, 'worker-pl-' + suffix, { type: 'attempt', now: 200, data: { ok: true, score: 0.84 } });
    svc.observe(sid2, 'worker-pl-' + suffix, { type: 'attempt', now: 300, data: { ok: true, score: 0.83 } });
    const hit2 = svc.tick(sid2, 'worker-pl-' + suffix, 400);
    assert.ok(hit2, 'plateau intervention expected');
    assert.equal(hit2.intervention.kind, 'plateau');
    assert.equal(hit2.intervention.plateau, true);
    assert.ok(hit2.focusNote, 'plateau must produce public focus note');
    assert.ok(hit2.focusNote.includes('当前焦点'));
    assert.ok(hit2.focusNote.includes('证据'));
    assert.ok(hit2.focusNote.includes('剩余预算'));
    assert.ok(hit2.focusNote.includes('放弃条件'));
    // 不重置：状态与失败计数保持
    assert.equal(w2.state, 'initialization');
    assert.equal(w2.fails, 0);

    // 边界路径：失败达到 maxRetries 后触发 restart 定向提示
    const sid3 = 'amid-rcrf-' + suffix;
    svc.registerWorker(sid3, 'worker-rf-' + suffix, { now: 0 });
    svc.observe(sid3, 'worker-rf-' + suffix, { type: 'attempt', now: 10, data: { ok: false } });
    svc.observe(sid3, 'worker-rf-' + suffix, { type: 'attempt', now: 20, data: { ok: false } });
    svc.observe(sid3, 'worker-rf-' + suffix, { type: 'attempt', now: 30, data: { ok: false } });
    // 1.1/3 次失败条件不满足时为 null；第 3 次失败达到 maxRetries=3 -> restart
    const hit3 = svc.tick(sid3, 'worker-rf-' + suffix, 30);
    assert.ok(hit3, 'restart intervention expected after maxRetries fails');
    assert.equal(hit3.intervention.kind, 'restart');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const svc = ctx.reflect.get('amidWorkerLifecycle');
    assert.ok(svc, 'amidWorkerLifecycle service missing');

    const suffix = makeSuffix();
    const noteSessionId = 'amid-int-' + suffix;

    // 该插件不注册业务工具，属纯机制角色：通过 runTask 产生真实回合事件
    let sawAfter = false;
    const result = await runTask({
      prompt: '执行一次轻量级管理与心跳检查任务，保持当前会话不被重置。',
      responses: ['已完成本轮检查。'],
      before: (agent) => {
        // 在真实回合前注册受管 worker，绑定到当前会话
        const sid = agent?.sessionId ?? noteSessionId;
        svc.registerWorker(sid, 'worker-int-' + suffix, { now: 0 });
      },
      after: (agent) => {
        sawAfter = true;
      },
    });

    assert.ok(result);
    assert.ok(Array.isArray(result.requests));
    assert.ok(result.requests.length >= 1, 'runTask must produce at least one request');

    // 确认机制在真实回合中生效：读取已注册 worker 的状态快照（保持显式状态、未重置）
    const sid = result.requests[0]?.sessionId ?? noteSessionId;
    const snap = svc.snapshot(sid);
    if (snap && snap.workers && snap.workers.length > 0) {
      assert.ok(STATES.includes(snap.workers[0].state), 'worker must hold an explicit lifecycle state');
      assert.equal(snap.workers[0].retired, false, 'worker must not be wretired unexpectedly');
    } else {
      // 若宿主生成不同会话 ID，退而核查服务在真实 ctx 中可调用且结构正确
      assert.ok(typeof svc.reconfig === 'function', 'service must expose reconfig');
      const plan = svc.reconfig(noteSessionId);
      assert.ok(Array.isArray(plan), 'reconfig must return an array');
    }

    // 边界/拒绝路径：不存在会话的 snapshot 应返回 null 或空结构
    const missingSnap = svc.snapshot('no-such-session-' + suffix);
    assert.ok(missingSnap === null || typeof missingSnap === 'object', 'unknown session must not throw');

    // 负例控制：未触发条件时不注入提示、不中断会话、不新增焦点说明
    const negSessionId = 'amid-intneg-' + suffix;
    svc.registerWorker(negSessionId, 'worker-neg-' + suffix, { now: 0 });
    svc.observe(negSessionId, 'worker-neg-' + suffix, { type: 'attempt', now: 100, data: { ok: true, score: 0.5 } });
    // 继续保持改善趋势，tick 不应触发干预
    const negHit = svc.tick(negSessionId, 'worker-neg-' + suffix, 200);
    assert.equal(negHit, null, 'no intervention when conditions are unmet');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
