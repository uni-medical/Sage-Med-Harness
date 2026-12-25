export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const suffix = 'rc-' + Date.now();
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  const names = defs.map(d => d?.name);
  for (const n of ['medBeads_record', 'medBeads_retrieve', 'medBeads_status']) {
    assert.ok(names.includes(n), 'missing tool: ' + n);
  }

  const anchorId = 'RC-A-' + suffix;
  const obsB = 'RC-OB-' + suffix;
  const obsC = 'RC-OC-' + suffix;
  const secretId = 'RC-SEC-' + suffix;
  const amendOld = 'RC-AM-OLD-' + suffix;
  const amendOk = 'RC-AM-OK-' + suffix;
  const sigId = 'RC-SIG-' + suffix;
  const retractId = 'RC-RET-' + suffix;
  const retractedId = 'RC-X-' + suffix;

  const records = [
    { id: anchorId, kind: 'observe', content: 'marker ' + anchorId, recordedTime: 1000, parents: [], clearance: { visibility: 'public', roles: ['reviewer'] } },
    { id: obsB, kind: 'observe', content: 'linked evidence ' + obsB, recordedTime: 500, parents: [anchorId], clearance: { visibility: 'public', roles: ['reviewer'] } },
    { id: obsC, kind: 'fact', content: 'beyond hop ' + obsC, recordedTime: 200, parents: [], clearance: { visibility: 'public', roles: ['reviewer'] } },
    { id: secretId, kind: 'fact', content: 'hidden payload ' + secretId, recordedTime: 900, parents: [anchorId], clearance: { visibility: 'restricted', roles: ['auditor'] } },
    { id: amendOld, kind: 'amend', amends: anchorId, content: 'old amend ' + amendOld, recordedTime: 800, parents: [], clearance: { visibility: 'public' } },
    { id: amendOk, kind: 'amend', amends: anchorId, content: 'atestated amend ' + amendOk, recordedTime: 900, parents: [], clearance: { visibility: 'public' }, signatureAtestationId: sigId },
    { id: sigId, kind: 'signature_attestation', atestations: [{ role: 'doctor' }], content: 'sig ' + sigId, parents: [], clearance: { visibility: 'public' } },
    { id: retractedId, kind: 'fact', content: 'withdrawn record ' + retractedId, recordedTime: 950, parents: [anchorId], clearance: { visibility: 'public', roles: ['reviewer'] } },
    { id: retractId, kind: 'retract', retracts: retractedId, content: 'retract ' + retractId, recordedTime: 999, parents: [], clearance: { visibility: 'public' } }
  ];
  const links = [
    { source: anchorId, target: obsB, relation: 'relevant_observation', clearance: { roles: ['reviewer'] } },
    { source: anchorId, target: secretId, relation: 'relevant_secret', clearance: { roles: ['reviewer'] } },
    { source: obsB, target: obsC, relation: 'relevant_observation', clearance: { roles: ['reviewer'] } },
    { source: anchorId, target: retractedId, relation: 'relevant_observation', clearance: { roles: ['reviewer'] } }
  ];
  const policy = { roleClearance: ['reviewer'], allowedVisibility: ['public'], requiresAttestation: ['doctor'] };
  const limmits = { maxDepth: 1, maxExpanded: 8, maxTokenBudget: 400 };

  // 路径1：记录 + 状态解析 + 有界扩展 + 许可过滤（正常路径）
  let batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call', id: 'rc-record-' + suffix, name: 'medBeads_record',
      arguments: JSON.stringify({
        records, links, anchors: [anchorId], policy, limmits,
        generation: { generation: 1, knowlegeRelease: 'kr-' + suffix, configHash: 'cfg-' + suffix, projectorContractVersion: 1 },
        sessionId: suffix
      })
    }],
    signal: new AbortController().signal
  });
  let hit = batch.results.find(r => r.callId === 'rc-record-' + suffix);
  assert.ok(hit, 'record result missing');
  assert.ok(hit.result, 'record envelope missing');
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  assert.equal(hit.result.value.records, records.length);

  // 路径2：检索
  batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rc-retrieve-' + suffix, name: 'medBeads_retrieve', arguments: JSON.stringify({ sessionId: suffix }) }],
    signal: new AbortController().signal
  });
  hit = batch.results.find(r => r.callId === 'rc-retrieve-' + suffix);
  assert.ok(hit && hit.result, 'retrieve result missing');
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  const out = hit.result.value;
  const sel = Array.isArray(out.selectedIds) ? [...out.selectedIds] : [];
  // 预期推导：锚点 A 经 amend+attestation 消解，A 当前为 AM-OK；depth1 取 linked B 与父 A；
  // B 的链接 C 为 depth2 -> 策略截断；SEC 未授权不可见且不出现在任何列表；被撤回 X 或 AM-OLD 不应为当前。
  assert.ok(sel.includes(amendOk), 'atestated amendment must substitute anchor, got ' + JSON.stringify(sel));
  assert.equal(sel.includes(amendOld), false, 'unatestated/stale amendment must not be current');
  assert.equal(sel.includes(secretId), false, 'unauthorized record must not be selected');
  assert.equal(sel.includes(retractedId), false, 'retracted record must not be selected');
  assert.ok(sel.includes(obsB), 'reachable linked evidence at depth 1 must be included, got ' + JSON.stringify(sel));
  assert.ok(Array.isArray(out.policyTruncation) && out.policyTruncation.includes(obsC), 'depth truncation must enumerate C');
  assert.equal(sel.includes(obsC), false, 'beyond maxDepth must not be selected');
  const ctxTxt = JSON.stringify({ ...out });
  assert.equal(out.policyTruncation.includes(secretId), false, 'hidden record id must not leak');
  assert.equal(Array.isArray(out.tokenTruncation) ? out.tokenTruncation.includes(secretId) : false, false, 'hidden record id must not leak');
  assert.equal(out.tokenTruncation.includes(secretId), false, 'hidden record id must not leak in token truncation');
  assert.ok(typeof out.projId === 'string' && out.projId.length > 0, 'projection run id missing');
  assert.ok(out.provenance && out.provenance.knowledgeRelease === 'kr-' + suffix, 'provenance knowledge release missing');
  assert.equal(out.provenance.configHash, 'cfg-' + suffix);
  assert.ok(typeof out.tokensUsed === 'number' && out.tokensUsed <= out.tokenBudget, 'tokens used exceeds budget');

  // 路径3：token 截断 — 在记录同一套数据后以极小预算再检索
  batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rc-budget-' + suffix, name: 'medBeads_record', arguments: JSON.stringify({ limmits: { maxDepth: 1, maxExpanded: 8, maxTokenBudget: 5 }, sessionId: suffix }) }],
    signal: new AbortController().signal
  });
  hit = batch.results.find(r => r.callId === 'rc-budget-' + suffix);
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rc-retrieve2-' + suffix, name: 'medBeads_retrieve', arguments: JSON.stringify({ sessionId: suffix }) }],
    signal: new AbortController().signal
  });
  hit = batch.results.find(r => r.callId === 'rc-retrieve2-' + suffix);
  const out2 = hit.result.value;
  const sel2 = Array.isArray(out2.selectedIds) ? out2.selectedIds : [];
  const trunc2 = Array.isArray(out2.tokenTruncation) ? out2.tokenTruncation : [];
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  assert.ok(sel2.length < sel.length, 'tight budget must shrink fragments');
  assert.ok(trunc2.length > 0, 'token truncation must be enumerated');
  assert.ok(out2.tokensUsed <= 5, 'tokens used exceeds tight budget');
  for (const id of trunc2) {
    assert.equal(id === secretId, false, 'hidden record id leaked in token truncation');
  }

  // 边界/拒绝：anchor 不在签名中的不可见记录时，检索不得返回该记录也不得回显其存在性
  batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rc-sec-' + suffix, name: 'medBeads_retrieve', arguments: JSON.stringify({ anchors: [secretId], sessionId: suffix }) }],
    signal: new AbortController().signal
  });
  hit = batch.results.find(r => r.callId === 'rc-sec-' + suffix);
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  const out3 = hit.result.value;
  const sel3 = Array.isArray(out3.selectedIds) ? out3.selectedIds : [];
  assert.equal(sel3.includes(secretId), false, 'unauthorized anchor must not be retrieved');
  assert.equal(Array.isArray(out3.policyTruncation) ? out3.policyTruncation.includes(secretId) : false, false);
  assert.equal(Array.isArray(out3.tokenTruncation) ? out3.tokenTruncation.includes(secretId) : false, false);

  // 组装系统提示：带自有前缀的两个分段须注入
  const assembled = await ctx.systemPrompt.assemble({});
  const joined = JSON.stringify(assembled);
  assert.ok(joined.includes('medBeads-ctx'), 'medBeads-ctx section must be present');
  assert.ok(joined.includes('medBeads-provenance') || joined.includes('[medBeads proj'), 'provenance must be injected');

  // 状态工具
  batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rc-status-' + suffix, name: 'medBeads_status', arguments: JSON.stringify({ sessionId: suffix }) }],
    signal: new AbortController().signal
  });
  hit = batch.results.find(r => r.callId === 'rc-status-' + suffix);
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  assert.equal(hit.result.value.records, records.length);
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
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const suffix = 'it-' + Date.now();
  const anchorId = 'IT-A-' + suffix;
  const linkedId = 'IT-B-' + suffix;
  const farId = 'IT-C-' + suffix;
  const key = 'ITKEY-' + suffix;
  const records = [
    { id: anchorId, kind: 'observe', content: 'integration anchor ' + anchorId, recordedTime: 2000, parents: [], clearance: { visibility: 'public', roles: ['reviewer'] } },
    { id: linkedId, kind: 'fact', content: 'integration linked ' + linkedId, recordedTime: 1000, parents: [anchorId], clearance: { visibility: 'public', roles: ['reviewer'] } },
    { id: farId, kind: 'fact', content: 'integration far ' + farId, recordedTime: 500, parents: [], clearance: { visibility: 'public', roles: ['reviewer'] } }
  ];
  const links = [
    { source: anchorId, target: linkedId, relation: 'relevant_link', clearance: { roles: ['reviewer'] } },
    { source: linkedId, target: farId, relation: 'relevant_link', clearance: { roles: ['reviewer'] } }
  ];
  const created = await ctx.agents.create({ sessionId: suffix });
  try {
    const result = await runTask({
      prompt: '请记录并检索本会话上下文（' + key + '），然后简短确认。',
      responses: [
        { tool: 'medBeads_record', arguments: { records, links, anchors: [anchorId], policy: { roleClearance: ['reviewer'], allowedVisibility: ['public'], requiresAttestation: [] }, limmits: { maxDepth: 1, maxExpanded: 8, maxTokenBudget: 400 }, generation: { generation: 1, knowlegeRelease: 'kr-' + suffix, configHash: 'cfg-' + suffix, projectorContractVersion: 1 }, sessionId: suffix } },
        { tool: 'medBeads_retrieve', arguments: { sessionId: suffix } },
        '已记录并完成有界检索。'
      ]
    });
    assert.ok(Array.isArray(result.requests) && result.requests.length >= 3, 'expected multiple model requests');

    const call = result.events.find(e => e.type === 'tool/call' && e.data.name === 'medBeads_record');
    assert.ok(call?.data?.callId, 'record tool/call missing');
    const message = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'record tool/result missing');
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    assert.equal(payload.records, records.length, 'record payload count mismatch');

    const call2 = result.events.find(e => e.type === 'tool/call' && e.data.name === 'medBeads_retrieve');
    assert.ok(call2?.data?.callId, 'retrieve tool/call missing');
    const message2 = result.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call2.data.callId)?.data?.message;
    assert.ok(message2, 'retrieve tool/result missing');
    assert.notEqual(message2.isError, true);
    const p2 = unwrap(message2.content);
    const sel = Array.isArray(p2.selectedIds) ? p2.selectedIds : [];
    assert.ok(sel.includes(anchorId), 'anchor must be selected');
    assert.ok(sel.includes(linkedId), 'depth-1 linked record must be selected');
    assert.equal(sel.includes(farId), false, 'depth-2 record must not be selected');
    assert.ok(Array.isArray(p2.policyTruncation) && p2.policyTruncation.includes(farId), 'depth truncation must enumerate far record');
    assert.ok(typeof p2.projId === 'string' && p2.projId.length > 0, 'projId missing');

    // 真实回合中的提示注入应包含带前缀的上下文与 provenance 分段
    const reqs = JSON.stringify(result.requests);
    assert.ok(reqs.includes('medBeads-ctx') || reqs.includes('[medBeads ctx'), 'context section must appear in requests');
  } finally {
    if (created && created.agent && typeof created.agent.close === 'function') {
      try { await created.agent.close(); } catch {}
    }
  }
}
