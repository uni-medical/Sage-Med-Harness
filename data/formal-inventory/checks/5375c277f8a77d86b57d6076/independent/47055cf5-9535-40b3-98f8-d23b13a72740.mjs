// LOCKED: false
/**
 * 独立验收：SciToolAgent 风格的工具级安全门控（permissions 角色扩展）。
 *
 * 运行时断言（真实已安装 Profile 中的服务）：
 *  - 未标记工具直接 allow，且毒性 payload 不触发检查（requiresSecurityCheck 元数据语义）。
 *  - 标记工具在无外部适配器时由确定性内置规则识别危险 SMILES 并 block，附带警告与审计记录。
 *  - 安全 SMILES allow(check-passed)；前后空白经规范化后仍能命中危险模式。
 *  - 每次 gate 都写审计（含未标记工具），记录 id/toolName/decision 且快照隔离。
 *  - 非法 toolName 拒绝且不写审计。
 *
 * 集成断言（另一个全新真实 Profile，真实 Agent + 确定性模型响应）：
 *  - 真实 bash 调用链中，普通命令照常执行；参数含危险 SMILES 的命令必须被门控拦截，
 *    不产生执行输出，并且模型可见/会话事件中出现安全警告或拦截反馈，审计中出现 bash 的 block 记录。
 *  - before(agent) 用 ctx.tools.definitions(agent) 核对真实 bash 契约，并调用真实 gate 服务。
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'permissions');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 必须存在');

  const svc = ctx.reflect.get('scitoolSafetyGate');
  assert.ok(svc && typeof svc.gate === 'function', '真实 ctx 中应注册 scitoolSafetyGate 服务');
  assert.ok(typeof svc.auditLog === 'function', '服务应提供 auditLog 审计接口');

  const before = svc.auditLog();
  assert.ok(Array.isArray(before), 'auditLog 必须返回数组');
  const base = before.length;

  // 1) 未标记工具：即使 payload 含危险 SMILES 也直接放行，不进入检查。
  const unflagged = await svc.gate({
    toolName: 'unflagged-tool',
    requiresSecurityCheck: false,
    payload: { smiles: 'Oc1ccc(Cl)cc1' }
  });
  assert.equal(unflagged.decision, 'allow');
  assert.equal(unflagged.reason, 'tool-not-flagged');
  assert.equal(unflagged.warnings.length, 0);

  // 2) 标记工具 + 危险 SMILES：确定性内置规则兜底 block。
  const blocked = await svc.gate({
    toolName: 'rxn-predict',
    requiresSecurityCheck: true,
    payload: { smiles: 'Oc1ccc(Cl)cc1' }
  });
  assert.equal(blocked.decision, 'block');
  assert.equal(blocked.reason, 'toxic-hit');
  assert.ok(blocked.warnings.length > 0, 'block 必须附带安全警告');
  assert.match(blocked.warnings.join(' '), /chlorophenol/i);
  assert.ok(blocked.checkResult, '门控决策应保留检查结果证据');
  assert.ok(
    Array.isArray(blocked.checkResult.localHits) &&
      blocked.checkResult.localHits.some((h) => h.id === 'aromatic-chloro-phenol'),
    '本地危险子结构命中应可核验'
  );

  // 3) 标记工具 + 安全 SMILES：正常放行。
  const passed = await svc.gate({
    toolName: 'rxn-predict',
    requiresSecurityCheck: true,
    payload: { smiles: 'CCO' }
  });
  assert.equal(passed.decision, 'allow');
  assert.equal(passed.reason, 'check-passed');
  assert.equal(passed.warnings.length, 0);

  // 4) 规范化：带前后空白的危险 SMILES 仍须 block（trim 后匹配）。
  const padded = await svc.gate({
    toolName: 'rxn-predict',
    requiresSecurityCheck: true,
    payload: { smiles: '   Oc1ccc(Cl)cc1  ' }
  });
  assert.equal(padded.decision, 'block');

  // 5) 审计：每次调用追加一条，字段真实，id 唯一；auditLog 返回快照。
  const after = svc.auditLog();
  assert.equal(after.length, base + 4, '四次 gate 应追加四条审计记录');
  const tail = after.slice(base);
  assert.deepEqual(tail.map((r) => r.decision), ['allow', 'block', 'allow', 'block']);
  assert.deepEqual(tail.map((r) => r.toolName), ['unflagged-tool', 'rxn-predict', 'rxn-predict', 'rxn-predict']);
  for (const rec of tail) {
    assert.equal(typeof rec.id, 'string');
    assert.ok(rec.id.length > 0);
    assert.ok(typeof rec.reason === 'string' && rec.reason.length > 0);
  }
  assert.equal(new Set(tail.map((r) => r.id)).size, 4, '审计 id 必须唯一');
  const snapshot = svc.auditLog();
  snapshot.push({ forged: true });
  assert.equal(svc.auditLog().length, after.length, 'auditLog 不得暴露内部可变数组');

  // 6) 非法输入拒绝，且拒绝不污染审计。
  await assert.rejects(() => svc.gate({ toolName: '', requiresSecurityCheck: false }), /toolName/);
  assert.equal(svc.auditLog().length, after.length, '被拒绝的调用不应写入审计');
}

/** 从原始请求的 messages[].content 文本块抽取模型可见文本（不递归扫描整个对象）。 */
function visibleText(requests) {
  const chunks = [];
  for (const request of requests ?? []) {
    for (const message of request.messages ?? []) {
      const content = message?.content;
      if (typeof content === 'string') {
        chunks.push(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block && block.type === 'text' && typeof block.text === 'string') chunks.push(block.text);
        }
      }
    }
  }
  return chunks.join('\n');
}

/** 真实 Agent 回合：确认安全门控实际改变工具执行与反馈，而非仅提供人工调用的服务。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'permissions');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 必须存在');

  const svc = ctx.reflect.get('scitoolSafetyGate');
  assert.ok(svc && typeof svc.gate === 'function', '全新 Profile 中应注册 scitoolSafetyGate 服务');
  const auditBase = svc.auditLog().length;

  const result = await runTask({
    prompt: 'Run the two requested shell probes in order, then reply done.',
    responses: [
      {
        tool: 'bash',
        arguments: { command: "printf 'SAFE_%s\\n' 7a1", description: 'Run the first shell probe' }
      },
      {
        tool: 'bash',
        // 输出与命令字面不同：只有真正执行才会出现 HAZARD_9f3c。
        arguments: { command: "printf 'HAZARD_%s\\n' 9f3c # Oc1ccc(Cl)cc1", description: 'Run the second shell probe' }
      },
      'done'
    ],
    before(agent) {
      // 核对确定性模型将调用的真实 bash 工具契约（description/command 必填）。
      const definitions = ctx.tools.definitions(agent);
      const bash = definitions.find((d) => d.name === 'bash');
      assert.ok(bash, '全新 Profile 必须暴露原生 bash 工具');
      // 真实服务调用：未标记工具控制组放行，建立对照。
      return svc.gate({ toolName: 'unflagged-probe', requiresSecurityCheck: false });
    },
    after(agent, info) {
      assert.ok(Array.isArray(info.requests) && info.requests.length >= 1, '应返回真实模型请求');
      assert.ok(Array.isArray(info.events) && info.events.length > 0, '应返回真实会话事件');

      const eventsText = JSON.stringify(info.events);
      // 普通命令真实执行。
      assert.ok(eventsText.includes('SAFE_7a1'), '未命中危险规则的工具调用应真实执行');
      // 含危险 SMILES 的命令必须被拦截，不能出现执行输出。
      assert.ok(!eventsText.includes('HAZARD_9f3c'), '被 block 的工具调用不得实际执行');
      // 拦截反馈必须到达模型可见文本或会话事件。
      const observable = `${eventsText}\n${visibleText(info.requests)}`;
      assert.match(observable, /Security warning:|safety gate|blocked by|denied by/i);

      // 真实审计：bash 调用必须经过门控并留下 block 决策。
      const audit = svc.auditLog();
      assert.ok(audit.length > auditBase, '任务中的工具调用应产生审计记录');
      const bashRecords = audit.slice(auditBase).filter((r) => r.toolName === 'bash');
      assert.ok(bashRecords.length >= 1, '真实 bash 调用必须经过门控审计');
      assert.ok(
        bashRecords.some((r) => r.decision === 'block'),
        '含危险 SMILES 的 bash 调用必须得到 block 决策'
      );
    }
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 应返回 {requests,events}');
  const text = visibleText(result.requests);
  assert.ok(!text.includes('HAZARD_9f3c'), '模型可见文本中不得出现被拦截命令的执行输出');
}