// 独立 ESM 验收模块：proc-claim-grade（permissions 角色）
// 不 import 外部模块；仅使用传入的 ctx / assert / runTask。
// 业务预期由 target_and_materials 的规则独立推导：
//   Admit(q) = I[Trace(q,eq,O,C*,Z,Φ,St)=1 ∧ Policy(q,Z,Πq)=1]
//   Policy：类型与措辞须被 Z.Πq 在可用支持级别允许；不支持的主张被移除或改写为局限性；
//   代理/描述性分析仅支持描述或关联声明，禁止因果、安全关键与高风险声明（无对应设计假设与验证时）。
// 公开接口名取自 plugin_artifacts.indexMjs：name='proc-claim-grade'，工具名 'claim-gate-grade'，
// 入参 { claim: { text, type, support, certificate: { o, c, z, phi, a } } }，返回 { action, reason, claim }。
// 注意：certificate 字段对象键名以 indexMjs 中入参/输出描述为准（实际索引键为 c.o/c.c/c.z/c.phi），
// 返回对象键为 action ∈ {'admit','downgrade','reject'}。

const UID = 'chk-' + Date.now().toString(36);

function unWrap(raw) {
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

// 合成候选主张夹具（无敏感信息）。证书含 o/c/z/phi 非空字段，a 为可空假设。
function mkClaim(over = {}) {
  const base = {
    text: 'Cohort size is 120 patients with complete follow-up (' + UID + ').',
    type: 'descriptive',
    support: 'descriptive',
    certificate: { o: 'cohort_table_' + UID, c: 'artifact/summary_' + UID + '.json', z: 'outcome_' + UID, phi: 'phi-' + UID, a: null }
  };
  return { ...base, ...over, ...(over.certificate !== undefined ? { certificate: over.certificate } : {}) };
}

function publicCall(id, claim) {
  return {
    type: 'tool-call',
    id: id,
    name: 'claim-gate-grade',
    arguments: JSON.stringify({ claim: claim })
  };
}

async function findTool(ctx, assert, toolName) {
  const defs = await ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() must return an array');
  const d = defs.find(x => x && x.name === toolName);
  assert.ok(d, toolName + ' tool must be registered');
  return d;
}

const TOOL = 'claim-gate-grade';
const PLUGIN_NAME = 'proc-claim-grade';

export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role === 'permissions') {
    // 1) 工具已注册
    await findTool(ctx, assert, TOOL);

    // 2) 正常路径：描述性主张，支持级别达标、措辞不含因果/安全词 → 放行
    const uidOk = 'ok-' + UID;
    const okClaim = mkClaim({
      text: 'Descriptive finding (' + uidOk + '): proportion is 0.42 in the cohort.',
      type: 'descriptive',
      support: 'descriptive',
      certificate: { o: 'col_' + uidOk, c: 'artifact/summary_' + uidOk + '.json', z: 'proportion_' + uidOk, phi: 'phi-' + uidOk, a: null }
    });
    const batchOk = await ctx.tools.execute({
      calls: [publicCall('call-' + uidOk, okClaim)],
      signal: new AbortController().signal
    });
    const hitOk = batchOk.results.find(r => r.callId === 'call-' + uidOk);
    assert.ok(hitOk, 'ok call must return result');
    const itemOk = hitOk.result;
    assert.equal(itemOk.isError, false, itemOk.error?.message);
    assert.equal(itemOk.value.action, 'admit');
    assert.equal(itemOk.value.reason, 'trace-and-policy-pass');

    // 3) 边界/拒绝路径 A：代理支持下的因果措辞 → 降级为局限性
    const uidDg = 'dg-' + UID;
    const causalClaim = mkClaim({
      text: 'Treatment X causes outcome Y (' + uidDg + ').',
      type: 'causal',
      support: 'proxy',
      certificate: { o: 'col_' + uidDg, c: 'artifact/summary_' + uidDg + '.json', z: 'outcome_' + uidDg, phi: 'phi-' + uidDg, a: null }
    });
    const batchDg = await ctx.tools.execute({
      calls: [publicCall('call-' + uidDg, causalClaim)],
      signal: new AbortController().signal
    });
    const hitDg = batchDg.results.find(r => r.callId === 'call-' + uidDg);
    assert.ok(hitDg, 'downgrade call must return result');
    const itemDg = hitDg.result;
    assert.equal(itemDg.isError, false, itemDg.error?.message);
    assert.equal(itemDg.value.action, 'downgrade');
    assert.ok(typeof itemDg.value.reason === 'string' && itemDg.value.reason.length > 0, 'reason must be non-empty');
    assert.ok(itemDg.value.claim && typeof itemDg.value.claim === 'object', 'downgraded claim must be returned');
    assert.equal(itemDg.value.claim.type, 'limitation');
    assert.equal(itemDg.value.claim.downgraded, true);
    assert.ok(typeof itemDg.value.claim.text === 'string' && itemDg.value.claim.text.startsWith('Limitation: '));

    // 4) 边界/拒绝路径 B：证书缺核心字段（Trace 失败）→ 拒绝（fail-closed）
    const uidRej = 'rj-' + UID;
    const noCert = mkClaim({
      text: 'Untraced factual claim (' + uidRej + ').',
      type: 'descriptive',
      support: 'descriptive',
      certificate: { o: '', c: 'artifact/summary_' + uidRej + '.json', z: 'col_' + uidRej, phi: 'phi-' + uidRej, a: null }
    });
    const batchRej = await ctx.tools.execute({
      calls: [publicCall('call-' + uidRej, noCert)],
      signal: new AbortController().signal
    });
    const hitRej = batchRej.results.find(r => r.callId === 'call-' + uidRej);
    assert.ok(hitRej, 'reject call must return result');
    const itemRej = hitRej.result;
    assert.equal(itemRej.isError, false, itemRej.error?.message);
    assert.equal(itemRej.value.action, 'reject');
    assert.equal(itemRej.value.reason, 'trace-failed');

    // 5) 边界/拒绝路径 C：未知支持级别 → 拒绝（fail-closed）
    const uidUnk = 'uk-' + UID;
    const unkSupport = mkClaim({
      text: 'Sparse endpoint claim (' + uidUnk + ').',
      type: 'descriptive',
      support: 'sparse-endpoint',
      certificate: { o: 'col_' + uidUnk, c: 'artifact/summary_' + uidUnk + '.json', z: 'end_' + uidUnk, phi: 'phi-' + uidUnk, a: null }
    });
    const batchUnk = await ctx.tools.execute({
      calls: [publicCall('call-' + uidUnk, unkSupport)],
      signal: new AbortController().signal
    });
    const hitUnk = batchUnk.results.find(r => r.callId === 'call-' + uidUnk);
    assert.ok(hitUnk, 'unknown support call must return result');
    const itemUnk = hitUnk.result;
    assert.equal(itemUnk.isError, false, itemUnk.error?.message);
    assert.equal(itemUnk.value.action, 'reject');
    assert.equal(itemUnk.value.reason, 'unknown-support');

    // 6) 协议级报错：缺失必填 claim 字段 → isError true
    const uidErr = 'er-' + UID;
    const batchErr = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'call-' + uidErr, name: TOOL, arguments: JSON.stringify({}) }],
      signal: new AbortController().signal
    });
    const hitErr = batchErr.results.find(r => r.callId === 'call-' + uidErr);
    assert.ok(hitErr, 'error call must return result');
    assert.equal(hitErr.result.isError, true);

    // 7) 负向对照：同一输入与宿主状态，关闭策略（改用允许全部类型且不检查措辞的自定义策略不可由工具注入），
    //   这里通过“未触发降级条件的同证书描述性主张仍放行”证明门控差异由策略判定引入而非固定行为。
    const uidCtrl = 'ct-' + UID;
    const ctrlClaim = mkClaim({
      text: 'Descriptive no-causal baseline (' + uidCtrl + ').',
      type: 'descriptive',
      support: 'descriptive',
      certificate: { o: 'col_' + uidCtrl, c: 'artifact/summary_' + uidCtrl + '.json', z: 'col_' + uidCtrl, phi: 'phi-' + uidCtrl, a: null }
    });
    const batchCtrl = await ctx.tools.execute({
      calls: [publicCall('call-' + uidCtrl, ctrlClaim)],
      signal: new AbortController().signal
    });
    const hitCtrl = batchCtrl.results.find(r => r.callId === 'call-' + uidCtrl);
    assert.ok(hitCtrl, 'control call must return result');
    assert.equal(hitCtrl.result.isError, false, hitCtrl.result.error?.message);
    assert.equal(hitCtrl.result.value.action, 'admit');
    return;
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role === 'permissions') {
    // 真实回合：报告写出前候选主张经工具门控
    const uidInt = 'int-' + UID;
    const candidateClaim = {
      text: 'Proxy analysis claims treatment causes outcome (' + uidInt + ').',
      type: 'causal',
      support: 'proxy',
      certificate: { o: 'col_' + uidInt, c: 'artifact/summary_' + uidInt + '.json', z: 'outcome_' + uidInt, phi: 'phi-' + uidInt, a: null }
    };
    const result = await runTask({
      prompt: 'Run claim gate on the candidate claim before writing the report.',
      responses: [
        { tool: TOOL, arguments: { claim: candidateClaim } },
        'Claim gate complete.'
      ]
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(result.requests.length >= 2, 'expected at least tool call and completion request');

    const call = result.events.find(e => e.type === 'tool/call' && e.data && (e.data.name === TOOL || e.data.arguments));
    assert.ok(call && call.data && call.data.callId, 'tool/call event with callId must exist');
    const message = result.events.find(
      e => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'correlated tool/result message must exist for callId');
    assert.notEqual(message.isError, true);

    const payload = unWrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'decoded payload must be object');
    assert.equal(payload.action, 'downgrade');
    assert.ok(payload.claim && payload.claim.type === 'limitation');
    assert.equal(payload.claim.downgraded, true);
    return;
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
