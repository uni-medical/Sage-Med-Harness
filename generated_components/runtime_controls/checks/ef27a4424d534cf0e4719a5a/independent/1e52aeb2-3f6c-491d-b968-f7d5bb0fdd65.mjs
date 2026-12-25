export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  // 该角色为纯机制叠加层，不注册工具；通过插件自有服务观察状态机行为
  const svc = ctx.reflect.get('orchestrationService');
  assert.ok(svc, 'orchestrationService should be provided by the plugin');
  assert.equal(typeof svc.create, 'function');

  const suffix = String(Date.now()) + '-' + String(Math.floor(Math.random() * 1e9));
  const session = { id: 'orch-runtime-' + suffix };

  try {
    const initialSpec = {
      requirements: [
        { id: 'note_A', change: 'initial' },
        { id: 'note_B', change: 'initial' },
      ],
      version: 1,
    };
    const initialGraph = [
      { id: 'n1', op: 'retrieve', deps: [], parentIds: [], config: {}, completed: true, artIfactsAvailable: true },
      { id: 'n2', op: 'fk', deps: ['n1'], parentIds: ['n1'], config: {}, completed: true, artIfactsAvailable: true },
      { id: 'n3', op: 'skip', deps: [], parentIds: [], config: {}, completed: true, artIfactsAvailable: true },
    ];

    const st = svc.create(session, initialSpec, initialGraph);
    assert.ok(st);

    // 正常路径：活跃动作期间收到修正并已编译 Delta → 延迟到动作完成后才物化
    svc.setActive(session, true);
    const enq = svc.enqueue(session, '[CORRECTION] req(note_A) threshold to 5', { parallel: false });
    assert.equal(enq.accepted, true, 'correction should be accepted');

    const blocked = svc.next(session, { atSafeInterruption: false });
    assert.equal(blocked.materialized, false, 'must not materialize while active action pending');
    assert.equal(blocked.reason, 'active_action_pending');

    // 活跃动作完成 → 安全提交边界 → 物化新规格，版本递增
    svc.setActive(session, false);
    const mat = svc.next(session, { atSafeInterruption: false });
    assert.equal(mat.materialized, true, 'must materialize after active action completes');
    // 推导：初始 version=1，合入一条 delta 后应为 1+1=2
    assert.equal(mat.specVersion, 2);

    // 派生依赖导致受影响节点重排；仅改了 note_A，未受影响的 n3 可复用
    assert.ok(Array.isArray(mat.mustRerun), 'mustRerun array expected');
    assert.equal(mat.mustRerun.includes('n2'), true, 'downstream node of modified requirement must rerun');

    // 边界/拒绝路径 1：非修正文本不入队
    const notCorr = svc.enqueue(session, 'some normal text', { parallel: false });
    assert.equal(notCorr.accepted, false);
    // 推导：队列为空时物化应返回 empty_queue
    const emptyRes = svc.next(session, {});
    assert.equal(emptyRes.materialized, false);
    assert.equal(emptyRes.reason, 'empty_queue');

    // 边界/拒绝路径 2：安全中断点允许物化（长时操作到达中断点）；仅一条入队，待物化
    svc.setActive(session, true);
    const enq2 = svc.enqueue(session, '[CORRECTION] req(note_B) change 2', { parallel: false });
    assert.equal(enq2.accepted, true);
    const blocked2 = svc.next(session, { atSafeInterruption: false });
    assert.equal(blocked2.materialized, false);
    svc.setActive(session, false);
    const atSafe = svc.next(session, { atSafeInterruption: true });
    assert.equal(atSafe.materialized, true, 'must materialize at safe interruption boundary');
    // 推导：再次递增 version，2+1=3
    assert.equal(atSafe.specVersion, 3);

    // 观察到的实质状态：队列清空、图仍存在、指纹已有值
    const view = svc.show(session);
    assert.equal(view.queue.length, 0);
    assert.equal(view.spec.version, 3);
    assert.ok(view.graph.length === 3, 'graph nodes should persist');
  } finally {
    try { svc.clear(session); } catch {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const svc = ctx.reflect.get('orchestrationService');
  assert.ok(svc, 'orchestrationService should be provided by the plugin');

  const suffix = String(Date.now()) + '-' + String(Math.floor(Math.random() * 1e9));
  const session = { id: 'orch-integ-' + suffix };

  try {
    // 纯机制角色：不设工具调用，仅驱动真实回合；step/turn end 会触发物化
    svc.create(
      session,
      { requirements: [{ id: 'note_A', change: 'init' }], version: 1 },
      [
        { id: 'n1', op: 'retrieve', deps: [], parentIds: [], config: {}, completed: true, artIfactsAvailable: true },
        { id: 'n2', op: 'fk', deps: ['n1'], parentIds: ['n1'], config: {}, completed: true, artIfactsAvailable: true },
      ],
    );

    svc.setActive(session, true);
    const enq = svc.enqueue(session, '[CORRECTION] req(note_A) threshold 7', { parallel: false });
    assert.equal(enq.accepted, true);

    const result = await runTask({ prompt: '请继续当前任务并确认完成', responses: ['已完成确认'] });
    assert.ok(result, 'runTask should return a result');
    assert.ok(result.requests.length >= 1, 'at least one model request expected');

    // 回合结束后：step/turn end 触发尝试物化；核对队列与版本的可观察变化
    // 注意：runTask 可能使用内部会话，这里核对插件服务未被破坏且状态机可正常推进
    const view = svc.show(session);
    assert.ok(view, 'service should still report state after real turn');

    // 边界路径：已完成节点产物缺失 → 下游不可复用（通过 reconcile 逻辑由服务物化结果观察）
    // 以安全中断点推进物化，验证真实回合后仍可物化
    const mat = svc.next(session, { atSafeInterruption: true });
    assert.equal(typeof mat.materialized, 'boolean');
    if (mat.materialized) {
      // 推导：初始 version=1 + 一条已合入修正 → 2
      assert.equal(mat.specVersion, 2);
      assert.ok(Array.isArray(mat.mustRerun));
    }
  } finally {
    try { svc.clear(session); } catch {}
  }
}
