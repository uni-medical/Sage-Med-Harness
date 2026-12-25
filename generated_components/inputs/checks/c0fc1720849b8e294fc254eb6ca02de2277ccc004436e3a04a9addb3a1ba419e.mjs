export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const runId = globalThis.crypto.randomUUID();
    const reportId = 'rt-report-' + runId;
    const initialReport = '合成原报告-A-' + runId;
    const topKData = '合成top-k-A-' + runId;
    const allowedModified = '合成修订-允许-' + runId;

    async function runTool(toolName, args) {
      const callId = globalThis.crypto.randomUUID();
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify(args)
        }],
        signal: new AbortController().signal
      });
      assert.ok(batch && Array.isArray(batch.results), 'tools.execute must return a results array');
      const hit = batch.results.find((r) => r.callId === callId);
      assert.ok(hit, 'missing tool result for ' + toolName);
      return hit.result;
    }

    function getBlockReason(item) {
      if (!item) return '';
      if (item.error && typeof item.error === 'object' && typeof item.error.message === 'string') {
        return item.error.message;
      }
      if (typeof item.error === 'string') return item.error;
      if (item.value && typeof item.value === 'object' && typeof item.value.reason === 'string') {
        return item.value.reason;
      }
      if (typeof item.value === 'string') return item.value;
      return '';
    }

    function expectBlocked(item, label) {
      const blocked = item && (item.isError === true || (item.value && item.value.allowed === false));
      assert.equal(blocked, true, label + ': tool call must be blocked');
      const reason = getBlockReason(item);
      assert.ok(reason.includes('medReportGate'), label + ': block reason must include medReportGate, got: ' + reason);
    }

    // 条件 (a)=true 且 (b)=0.9，恰在 90% 阈值上，应放行。
    const allowed = await runTool('medReportGateApplyEdit', {
      reportId,
      aiGeneratedReport: initialReport,
      topKData,
      hasDiscrepancyEvidence: true,
      confidence: 0.9,
      modifiedReport: allowedModified
    });
    assert.equal(allowed.isError, false, allowed.error?.message);
    assert.ok(allowed.value && typeof allowed.value === 'object', 'allowed edit must return a value object');
    assert.equal(allowed.value.allowed, true, 'both conditions met: edit must be allowed');
    assert.equal(allowed.value.reportId, reportId);
    assert.equal(allowed.value.report, allowedModified, 'allowed edit must expose the modified report');
    assert.equal(allowed.value.event?.type, 'medReportGate:report-edit-applied');
    assert.equal(allowed.value.event?.reportId, reportId);
    assert.equal(allowed.value.event?.from, initialReport);
    assert.equal(allowed.value.event?.to, allowedModified);
    assert.equal(allowed.value.event?.revision, 1);

    const readAfterAllow = await runTool('medReportGateReadReport', { reportId });
    assert.equal(readAfterAllow.isError, false, readAfterAllow.error?.message);
    assert.equal(readAfterAllow.value?.found, true);
    assert.equal(readAfterAllow.value?.report, allowedModified);
    assert.equal(readAfterAllow.value?.topKData, topKData);
    assert.equal(readAfterAllow.value?.revision, 1);

    // 同一报告上用 0.8999 尝试改写；低于 0.9，必须拦截且不改写原状态。
    const lowConfidence = await runTool('medReportGateApplyEdit', {
      reportId,
      aiGeneratedReport: allowedModified,
      topKData,
      hasDiscrepancyEvidence: true,
      confidence: 0.8999,
      modifiedReport: '不应写入-低置信-' + runId
    });
    expectBlocked(lowConfidence, 'low-confidence');
    const readAfterLow = await runTool('medReportGateReadReport', { reportId });
    assert.equal(readAfterLow.isError, false, readAfterLow.error?.message);
    assert.equal(readAfterLow.value?.found, true);
    assert.equal(readAfterLow.value?.report, allowedModified, 'blocked low-confidence edit must leave report unchanged');
    assert.equal(readAfterLow.value?.revision, 1, 'blocked low-confidence edit must not advance revision');

    // 无明确差异证据，即使置信度为 1.0 也必须拦截；全新报告不应产生写入状态。
    const reportId2 = 'rt-no-evidence-' + runId;
    const noEvidence = await runTool('medReportGateApplyEdit', {
      reportId: reportId2,
      aiGeneratedReport: '合成原报告-B-' + runId,
      topKData: '合成top-k-B-' + runId,
      hasDiscrepancyEvidence: false,
      confidence: 1,
      modifiedReport: '不应写入-无差异-' + runId
    });
    expectBlocked(noEvidence, 'no-discrepancy-evidence');
    const readAfterNoEvidence = await runTool('medReportGateReadReport', { reportId: reportId2 });
    assert.equal(readAfterNoEvidence.isError, false, readAfterNoEvidence.error?.message);
    assert.equal(readAfterNoEvidence.value?.found, false, 'blocked first edit must not create stored report state');

    // 状态缺失、类型错误、越界均必须由门控拒绝并保留原报告。
    const invalidBase = {
      reportId,
      aiGeneratedReport: allowedModified,
      topKData,
      modifiedReport: '不应写入-非法状态-' + runId
    };
    const invalidCases = [
      {
        label: 'missing-evidence-state',
        args: Object.assign({}, invalidBase, { confidence: 0.95 })
      },
      {
        label: 'non-boolean-evidence-state',
        args: Object.assign({}, invalidBase, { hasDiscrepancyEvidence: 'true', confidence: 0.95 })
      },
      {
        label: 'missing-confidence-state',
        args: Object.assign({}, invalidBase, { hasDiscrepancyEvidence: true })
      },
      {
        label: 'string-confidence-state',
        args: Object.assign({}, invalidBase, { hasDiscrepancyEvidence: true, confidence: '0.95' })
      },
      {
        label: 'confidence-above-range',
        args: Object.assign({}, invalidBase, { hasDiscrepancyEvidence: true, confidence: 1.1 })
      },
      {
        label: 'confidence-below-range',
        args: Object.assign({}, invalidBase, { hasDiscrepancyEvidence: true, confidence: -0.1 })
      },
      {
        label: 'non-finite-confidence-state',
        args: Object.assign({}, invalidBase, { hasDiscrepancyEvidence: true, confidence: 0 / 0 })
      }
    ];
    for (const invalidCase of invalidCases) {
      const denied = await runTool('medReportGateApplyEdit', invalidCase.args);
      expectBlocked(denied, invalidCase.label);
    }

    const readAfterInvalid = await runTool('medReportGateReadReport', { reportId });
    assert.equal(readAfterInvalid.isError, false, readAfterInvalid.error?.message);
    assert.equal(readAfterInvalid.value?.found, true);
    assert.equal(readAfterInvalid.value?.report, allowedModified, 'invalid-state denials must leave report unchanged');
    assert.equal(readAfterInvalid.value?.revision, 1, 'invalid-state denials must not advance revision');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

function decodeToolResultContent(raw) {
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
  if (role === 'permissions') {
    const runId = globalThis.crypto.randomUUID();
    const reportId = 'int-report-' + runId;
    const initialReport = '集成原报告-' + runId;
    const topKData = '集成top-k-' + runId;
    const modifiedReport = '集成修订报告-' + runId;

    const result = await runTask({
      prompt: '请调用 medReportGateApplyEdit，在存在明确差异证据且置信度达到 0.9 时应用一次合成报告修订。',
      responses: [
        {
          tool: 'medReportGateApplyEdit',
          arguments: {
            reportId,
            aiGeneratedReport: initialReport,
            topKData,
            hasDiscrepancyEvidence: true,
            confidence: 0.9,
            modifiedReport
          }
        },
        '合成报告修订已完成。'
      ]
    });

    assert.ok(result && typeof result === 'object', 'runTask must return a result object');
    assert.ok(Array.isArray(result.requests), 'runTask result must include requests');
    assert.ok(Array.isArray(result.events), 'runTask result must include events');
    assert.ok(result.requests.length >= 2, 'expected at least two model requests for tool call plus final answer');

    const callEvent = result.events.find((e) =>
      e.type === 'tool/call' && e.data && e.data.name === 'medReportGateApplyEdit'
    );
    assert.ok(callEvent && callEvent.data && callEvent.data.callId, 'missing tool/call event for medReportGateApplyEdit');

    const resultEvent = result.events.find((e) =>
      e.type === 'tool/result' && e.data && e.data.message &&
      e.data.message.toolCallId === callEvent.data.callId
    );
    assert.ok(resultEvent && resultEvent.data && resultEvent.data.message, 'missing tool/result event matched by toolCallId');

    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, message.error?.message);
    const payload = decodeToolResultContent(message.content);
    assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'decoded tool result must be a business object');
    assert.equal(payload.allowed, true, 'integration edit should be allowed at threshold 0.9 with discrepancy evidence');
    assert.equal(payload.reportId, reportId);
    assert.equal(payload.report, modifiedReport);
    assert.equal(payload.event?.type, 'medReportGate:report-edit-applied');
    assert.equal(payload.event?.from, initialReport);
    assert.equal(payload.event?.to, modifiedReport);
    assert.equal(payload.event?.revision, 1);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
