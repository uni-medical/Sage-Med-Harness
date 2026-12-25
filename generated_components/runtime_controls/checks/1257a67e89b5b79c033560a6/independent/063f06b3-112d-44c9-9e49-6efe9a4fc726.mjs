export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    const uid = 'evfb-' + Date.now().value + '-' + Math.random();

    // ---- 正常路径：显式调用工具执行只读合规审计 ----
    const defs = ctx.tools.definitions();
    const defList = Array.isArray(defs) ? defs : (defs?.tools ?? defs?.definitions ?? []);
    const toolDef = defList.find?.(t => t?.name === 'qachev_audit_qache');
    assert.ok(toolDef, 'qachev_audit_qache tool not registered');

    const projectId = uid + '-proj';
    const root = uid + '-root';
    const entries = [
      { path: `${root}/scripts/run_analysis.mjs`, text: 'analysis pipeline script threshold parameter 0.5 statistic result workflow' },
      { path: `${root}/README.md`, text: 'dataset data only here' },
      { path: `${root}/figures/plot.png`, text: '' },
    ];

    const callId = uid + '-call';
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'qachev_audit_qache',
        arguments: JSON.stringify({ projectId, root, entries }),
      }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'no result for callId');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    const value = item.value;
    assert.equal(value.ok, true);
    assert.equal(value.reportPath, `${root}/QA Checklist Report.md`);
    assert.ok(String(value.report ?? '').includes('# QA Checklist Report'));
    assert.ok(String(value.report ?? '').includes('## 优先待办清单'));
    assert.ok(String(value.report ?? '').includes('### 关键失败'));

    // 只读数组保护：先浅拷贝再排序
    const sortedCritical = [...(value.todo?.critical ?? [])].sort();
    const sortedRecommended = [...(value.todo?.recommended ?? [])].sort();
    const sortedIdeal = [...(value.todo?.ideal ?? [])].sort();
    assert.ok(sortedCritical.length + sortedRecommended.length + sortedIdeal.length >= 1, 'todo list empty for deficient project');
    assert.equal(value.auditOnly, true);

    // ---- 边界/拒绝路径：entriesJson 非法 JSON 应返回协议级报错 ----
    const badId = uid + '-bad';
    const badBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: badId,
        name: 'qachev_audit_qache',
        arguments: JSON.stringify({ projectId, root, entriesJson: '{not json' }),
      }],
      signal: new AbortController().signal,
    });
    const badHit = badBatch.results.find(r => r.callId === badId);
    assert.ok(badHit, 'no result for bad callId');
    assert.equal(badHit.result.isError, true);
    assert.ok(String(badHit.result.error?.message ?? '').includes('entriesJson'));

    // ---- 边界路径：空清单 → 无待办 ----
    const emptyId = uid + '-empty';
    const emptyBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: emptyId,
        name: 'qachev_audit_qache',
        arguments: JSON.stringify({ projectId: projectId + '-e', root, entries: [] }),
      }],
      signal: new AbortController().signal,
    });
    const emptyHit = emptyBatch.results.find(r => r.callId === emptyId);
    assert.ok(emptyHit, 'no result for empty callId');
    assert.equal(emptyHit.result.isError, false, emptyHit.result.error?.message);
    assert.equal(emptyHit.result.value.ok, true);
    assert.deepEqual(emptyHit.result.value.items, []);
    assert.deepEqual(emptyHit.result.value.todo.critical, []);

    // ---- 服务只读验证：ctx.reflect.get('qachev') 存在 ----
    const svc = ctx.reflect.get('qachev');
    assert.ok(svc, 'qachev service not exposed via ctx.provide');

    // ---- systemPrompt 组装契约：不报错，返回 sections ----
    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(assembled && typeof assembled === 'object', 'systemPrompt.assemble did not return object');
    assert.ok(Array.isArray(assembled.sections), 'assembled.sections missing');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'evaluationFeedback') {
    const uid = 'evfb-int-' + Date.now().value + '-' + Math.random();
    const root = uid + '-root';
    const projectId = uid + '-proj';

    const result = await runTask({
      prompt: '对本项目已生成的脚本、文档、表格和图件执行一次只读合规审计，并输出 QA 检查报告与待办清单。',
      responses: [
        {
          tool: 'qachev_audit_qache',
          arguments: {
            projectId,
            root,
            entries: [
              { path: `${root}/scripts/run_analysis.mjs`, text: 'analysis pipeline script threshold parameter 0.5 statistic result workflow' },
              { path: `${root}/README.md`, text: 'dataset data only here' },
            ],
          },
        },
        '审计完成，已在项目根生成 QA Checklist Report.md。',
      ],
    });

    assert.ok(result && Array.isArray(result.events), 'runTask did not return events');
    assert.ok(result.requests.length >= 2, 'expected at least 2 requests for tool round-trip');

    const call = result.events.find(e => e.type === 'tool/call' && e.data?.name === 'qachev_audit_qache');
    assert.ok(call?.data?.callId, 'no tool/call for qachev_audit_qache');
    const message = result.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'no tool/result matched by toolCallId');
    assert.notEqual(message.isError, true);

    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'decoded payload is not object');
    assert.equal(payload.reportPath, `${root}/QA Checklist Report.md`);
    assert.ok(String(payload.report ?? '').includes('# QA Checklist Report'));
    assert.ok(String(payload.report ?? '').includes('## 优先待办清单'));
    const critical = payload.todo?.critical ?? [];
    assert.ok(Array.isArray(critical), 'todo.critical must be array');
    // 同一对只读数组做浅拷贝安全读取
    const sortedCritical = [...critical].sort();
    assert.ok(sortedCritical.length >= 1, 'expected at least 1 critical todo for incomplete project');

    // 通过服务读取同项目最新审计摘要，确认反馈写回状态
    const svc = ctx.reflect.get('qachev');
    assert.ok(svc, 'qachev service not exposed');
    const latest = svc?.getLatest?.(projectId);
    assert.ok(latest, 'getLatest returned nothing after audited turn');
    assert.equal(latest.reportPath, `${root}/QA Checklist Report.md`);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
