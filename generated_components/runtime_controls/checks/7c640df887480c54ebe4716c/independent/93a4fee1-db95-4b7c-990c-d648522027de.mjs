export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); }
  const uid = 'rc-' + globalThis.crypto.randomUUID();
  const handle = await ctx.agents.create({ sessionId: uid, meta: { '@orcarestration-rws/state': true } });
  try {
    assert.ok(handle?.agent, 'agent handle created');
    const session = await ctx.sessionQuery.readSession(uid);
    assert.ok(session, 'session readable via sessionQuery');
  } finally {
    if (handle) await handle.dispose();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); }
  // 角色为纯机制插件，未注册工具；通过真实回合观测挂载
  const result = await runTask({
    prompt: '请描述一项基于资料剖面的真实世界研究任务。',
    responses: ['完成确认'],
  });
  assert.ok(result.requests.length >= 1, 'at least one model request issued');
  const done = result.events.find(e => e.type === 'turn/end');
  assert.ok(done, 'turn/end emitted');
}
