// LOCKED: false
/**
 * 独立验收：EVADE 选择性预测编排器（orchestration）。
 *
 * 论文依据：EVADE 的决定策略 Eq.(6) 决定是否提交 a0、是否放大 ROI 重答、是否用双视图调和、
 * 以及何时弃答 ⊥。因此本 Entry 不能只是"可被人工调用的纯函数库"：真实 Agent 回合中，
 * 该策略必须由宿主驱动下一次模型请求与终止。
 *
 * 冻结契约（修复者必须实现）：
 * 1. 通过 ctx.provide 注册服务 `evadeSelectiveOrchestrator`，提供 Eq.(1)-(6) 的纯函数与
 *    默认参数 lambda=0.5, tauHigh=0.8, tauCommit=0.7, padFraction=0.1, centreFraction=0.5,
 *    f1Threshold=0.5。
 * 2. 真实回合的模型面协议：答案阶段只回复一个 JSON 文本
 *    {"answer":"<string>","confidence":<0..1>}；ROI 阶段只回复 {"region":[x1,y1,x2,y2]}。
 *    该 confidence 即该视图的置信度 c（确定性宿主没有 logprob，因此 cp 通道由安装自测覆盖）。
 * 3. 控制器必须在一次真实用户任务内按 Eq.(6) 驱动：c0>=tauHigh 只发 1 次模型请求即提交 a0；
 *    否则追加 ROI 请求与缩放视图请求；一致且 max(c0,c1)>=tauCommit 提交 a1；否则弃答；
 *    不一致则追加调和请求，c2>=tauCommit 提交 a2，否则弃答。弃答时不得再发模型请求，
 *    最终 assistant 消息必须显式标注 ⊥/ABSTAIN。
 * 4. 每次追加请求的 prompt 必须写回上一阶段产物（ROI 数值、两视图答案），禁止预先写死分支。
 *
 * runtimeCheck 用真实服务逐项覆盖 7 个核心机制；integrationCheck 用真实 Agent 回合验证
 * 不同置信度状态实际改变模型调用次数、内容与终止结果。
 */
const SERVICE = 'evadeSelectiveOrchestrator';

function textBlocks(content) {
  return Array.isArray(content)
    ? content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text)
    : [];
}
function messageText(message) {
  return textBlocks(message && message.content).join('\n');
}
function lastUserText(request) {
  const users = Array.isArray(request && request.messages)
    ? request.messages.filter(m => m && m.role === 'user')
    : [];
  return users.length ? messageText(users[users.length - 1]) : '';
}
function assistantTexts(events) {
  return (Array.isArray(events) ? events : [])
    .filter(e => e && e.type === 'assistant/message')
    .map(e => messageText(e.data && e.data.message))
    .filter(t => t.trim().length > 0);
}
function finalAssistantText(events) {
  const texts = assistantTexts(events);
  return texts.length ? texts[texts.length - 1] : '';
}
const near = (a, b) => Math.abs(a - b) < 1e-12;
const rejects = (fn, re) => {
  try { fn(); return false; } catch (error) { return re ? re.test(String(error && error.message)) : true; }
};

export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'orchestration', 'this acceptance binds the orchestration mechanism');
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', 'real installed profile must provide ' + SERVICE);
  for (const fn of ['sequenceConfidence', 'fuseConfidence', 'resolveRegion', 'zoomViewParams', 'normaliseAnswer', 'tokenF1', 'agree', 'decide', 'riskCoverage', 'aurc', 'tuneThresholds']) {
    assert.equal(typeof svc[fn], 'function', 'service is missing mechanism function ' + fn);
  }
  assert.equal(svc.defaults.tauHigh, 0.8, 'default tauHigh must stay 0.8');
  assert.equal(svc.defaults.tauCommit, 0.7, 'default tauCommit must stay 0.7');
  assert.equal(svc.defaults.lambda, 0.5, 'default lambda must stay 0.5');
  assert.equal(svc.defaults.padFraction, 0.1, 'default pad must stay 0.1');
  assert.equal(svc.defaults.centreFraction, 0.5, 'default centre fraction must stay 0.5');
  assert.equal(svc.defaults.f1Threshold, 0.5, 'default open-question F1 threshold must stay 0.5');

  // (1) Eq.(1) cp 几何均值 + Eq.(2) 融合
  assert.ok(near(svc.sequenceConfidence([0.5, 0.8]), Math.sqrt(0.4)), 'cp must be the geometric mean of answer-token probabilities');
  assert.ok(near(svc.sequenceConfidence([0.25, 0.25, 0.25, 0.25]), 0.25), 'cp of four equal tokens must be that probability');
  assert.ok(svc.sequenceConfidence([0.2, 0.8]) < 0.5, 'geometric mean must sit below the arithmetic mean for non-uniform tokens');
  assert.ok(near(svc.fuseConfidence(0.9, 0.5, 0.3), 0.62), 'c = lambda*cv + (1-lambda)*cp');
  assert.ok(near(svc.fuseConfidence(0.9, 0.5, 0), 0.5), 'lambda=0 must keep only the sequence channel');
  assert.ok(near(svc.fuseConfidence(0.9, 0.5, 1), 0.9), 'lambda=1 must keep only the verbalised channel');
  assert.ok(rejects(() => svc.fuseConfidence(0.5, 0.5, 1.5), /lambda/), 'lambda outside [0,1] must be rejected');
  assert.ok(rejects(() => svc.sequenceConfidence([0]), /probability/), 'cp=0 token probability must be rejected');

  // (2) Eq.(4) ROI 校验/投影，含越界裁剪、退化回退、最小面积边界
  const proposed = svc.resolveRegion({x1: 40, y1: 40, x2: 120, y2: 120}, 200, 200, 0, 0.5);
  assert.equal(proposed.source, 'proposed', 'valid in-frame box must be kept');
  assert.deepEqual([proposed.x1, proposed.y1, proposed.x2, proposed.y2], [40, 40, 120, 120], 'kept box coordinates');
  const clipped = svc.resolveRegion({x1: -50, y1: -50, x2: 250, y2: 250}, 200, 200, 0, 0.5);
  assert.equal(clipped.source, 'proposed', 'out-of-frame box must be projected, not discarded');
  assert.deepEqual([clipped.x1, clipped.y1, clipped.x2, clipped.y2], [0, 0, 200, 200], 'projection clips to the image domain');
  const reversed = svc.resolveRegion({x1: 120, y1: 120, x2: 40, y2: 40}, 200, 200, 0, 0.5);
  assert.deepEqual([reversed.x1, reversed.y1, reversed.x2, reversed.y2], [40, 40, 120, 120], 'corner order must be normalised');
  const degenerate = svc.resolveRegion({x1: 100, y1: 100, x2: 100, y2: 100}, 200, 200, 0, 0.5);
  assert.equal(degenerate.source, 'centre', 'zero-area proposal must fall back to the centre window');
  assert.deepEqual([degenerate.x1, degenerate.y1, degenerate.x2, degenerate.y2], [50, 50, 150, 150], 'centre window covers gamma=0.5 of each side');
  assert.equal(svc.resolveRegion({x1: 0, y1: 0, x2: 5, y2: 5}, 200, 200, 25, 0.5).source, 'proposed', 'area == amin is valid');
  assert.equal(svc.resolveRegion({x1: 0, y1: 0, x2: 5, y2: 5}, 200, 200, 25.5, 0.5).source, 'centre', 'area < amin must fall back');
  assert.ok(rejects(() => svc.resolveRegion(null, 0, 200, 0, 0.5), /dimension/), 'non-positive image size must be rejected');

  // (3) Eq.(5) pad 裁剪 + 上采样到 S>=max(H,W)
  const zoom = svc.zoomViewParams({x1: 50, y1: 50, x2: 150, y2: 150}, 200, 200, 0.1, 0);
  assert.deepEqual(zoom.crop, {x1: 40, y1: 40, x2: 160, y2: 160}, 'pad 0.1 must dilate the box by 10% of each side');
  assert.equal(zoom.outputSize, 200, 'S must be at least max(H,W)=200');
  assert.ok(near(zoom.scaleX, 200 / 120), 'upscale factor must be S/crop width');
  const clamped = svc.zoomViewParams({x1: 50, y1: 50, x2: 150, y2: 150}, 200, 200, 0.5, 400);
  assert.deepEqual(clamped.crop, {x1: 0, y1: 0, x2: 200, y2: 200}, 'padded crop must be clipped to the image');
  assert.equal(clamped.outputSize, 400, 'larger explicit target size must be honoured');
  assert.equal(svc.zoomViewParams({x1: 50, y1: 50, x2: 150, y2: 150}, 200, 200, 0.1, 100).outputSize, 200, 'target below max(H,W) must be raised to S=200');
  assert.ok(rejects(() => svc.zoomViewParams({x1: 5, y1: 5, x2: 5, y2: 5}, 200, 200, 0, 0), /extent/), 'degenerate region cannot be zoomed');

  // (4) 规范化与跨视图一致性谓词（封闭题精确、开放题 F1 阈值边界）
  assert.deepEqual(svc.normaliseAnswer('The Lung, is PRESENT!'), ['lung', 'is', 'yes'], 'casefold + punctuation + article + polarity canonicalisation');
  assert.deepEqual(svc.normaliseAnswer('Absent.'), ['no'], 'negative polarity canonicalisation');
  assert.equal(svc.agree('Yes', 'present', {closed: true}), true, 'closed questions compare canonicalised answers exactly');
  assert.equal(svc.agree('A lung', 'lung', {closed: true}), true, 'articles must not break closed agreement');
  assert.equal(svc.agree('Yes', 'No', {closed: true}), false, 'opposite polarity must disagree');
  assert.ok(near(svc.tokenF1('left lung', 'right lung'), 0.5), 'token-F1 partial overlap');
  assert.ok(near(svc.tokenF1('left lung', 'left lung region'), 0.8), 'token-F1 precision-aware overlap');
  assert.equal(svc.agree('left lung', 'left lung region', {closed: false, f1Threshold: 0.8}), true, 'F1 == threshold must agree');
  assert.equal(svc.agree('left lung', 'left lung region', {closed: false, f1Threshold: 0.81}), false, 'F1 < threshold must disagree');

  // (5)+(6) Eq.(6) 全部分支：g=max、快速提交、验证提交、弱一致弃答、不一致调和、否则弃答
  const fast = svc.decide({fullAnswer: 'yes', fullConfidence: 0.8, tauHigh: 0.8, tauCommit: 0.7});
  assert.equal(fast.stage, 'fast', 'c0 == tauHigh must take the fast-commit branch');
  assert.equal(fast.action, 'commit', 'fast branch commits a0');
  assert.equal(fast.answer, 'yes', 'fast branch returns the full-view answer');
  const below = svc.decide({fullAnswer: 'yes', fullConfidence: 0.7999, tauHigh: 0.8, tauCommit: 0.7});
  assert.equal(below.action, 'abstain', 'c0 < tauHigh without a zoom view must abstain, never fast-commit');
  assert.equal(below.stage, 'no-zoom', 'missing zoom evidence is its own stage');
  const verified = svc.decide({fullAnswer: 'present', fullConfidence: 0.4, zoomAnswer: 'yes', zoomConfidence: 0.9, tauHigh: 0.8, tauCommit: 0.7});
  assert.equal(verified.stage, 'verified', 'agreement with max confidence >= tauCommit must verify');
  assert.equal(verified.answer, 'yes', 'verified commit returns a1, not a0');
  assert.ok(near(verified.confidence, 0.9), 'committed confidence must be g=max(c0,c1)');
  const weak = svc.decide({fullAnswer: 'yes', fullConfidence: 0.4, zoomAnswer: 'yes', zoomConfidence: 0.4, tauHigh: 0.8, tauCommit: 0.7});
  assert.equal(weak.stage, 'weak-agreement', 'agreement below tauCommit is weak');
  assert.equal(weak.action, 'abstain', 'weak agreement must abstain');
  assert.equal(weak.answer, null, 'abstention carries no committed answer');
  const disagreement = svc.decide({fullAnswer: 'yes', fullConfidence: 0.4, zoomAnswer: 'no', zoomConfidence: 0.9, tauHigh: 0.8, tauCommit: 0.7});
  assert.equal(disagreement.action, 'abstain', 'disagreement must never commit the zoom answer even when g >= tauCommit');
  assert.equal(disagreement.stage, 'unresolved', 'unreconciled disagreement must abstain');
  const reconciled = svc.decide({fullAnswer: 'yes', fullConfidence: 0.4, zoomAnswer: 'no', zoomConfidence: 0.5, reconciledAnswer: 'no', reconciledConfidence: 0.7, tauHigh: 0.8, tauCommit: 0.7});
  assert.equal(reconciled.stage, 'reconciled', 'c2 == tauCommit must commit the reconciled view');
  assert.equal(reconciled.answer, 'no', 'reconciled branch returns a2');
  const unresolved = svc.decide({fullAnswer: 'yes', fullConfidence: 0.4, zoomAnswer: 'no', zoomConfidence: 0.5, reconciledAnswer: 'no', reconciledConfidence: 0.6999, tauHigh: 0.8, tauCommit: 0.7});
  assert.equal(unresolved.action, 'abstain', 'c2 < tauCommit must escape to abstention');
  assert.ok(rejects(() => svc.decide({fullAnswer: 'yes', fullConfidence: 0.5, tauHigh: Number.NaN, tauCommit: 0.7}), /tauHigh/), 'non-finite thresholds must be rejected');

  // (7) 风险-覆盖曲线、AURC 与开发集网格搜索（测试集不参与）
  const preds = [
    {confidence: 0.9, correct: true},
    {confidence: 0.8, correct: false},
    {confidence: 0.7, correct: true},
    {confidence: 0.6, correct: true},
  ];
  const curve = svc.riskCoverage(preds);
  assert.equal(curve.length, 4, 'one risk-coverage point per prediction');
  assert.deepEqual(curve.map(p => p.coverage), [0.25, 0.5, 0.75, 1], 'coverage must increase by 1/n');
  assert.deepEqual(curve.map(p => p.risk), [0, 0.5, 1 / 3, 0.25], 'risk must be the cumulative error rate, independent of abstention');
  assert.ok(near(svc.aurc(preds), 0.2708333333333333), 'AURC must integrate risk over coverage (fixture independently derived)');
  const dev = [
    {answer0: 'yes', verbalized0: 0.9, sequence0: 0.9, gold: 'yes'},
    {answer0: 'no', verbalized0: 0.6, sequence0: 0.6, answer1: 'no', verbalized1: 0.8, sequence1: 0.8, gold: 'no'},
    {answer0: 'yes', verbalized0: 0.55, sequence0: 0.55, answer1: 'no', verbalized1: 0.5, sequence1: 0.5, answer2: 'no', verbalized2: 0.45, sequence2: 0.45, gold: 'no'},
    {answer0: 'no', verbalized0: 0.5, sequence0: 0.5, gold: 'yes'},
  ];
  const best = svc.tuneThresholds(dev, {tauHigh: [0.5, 0.8, 0.9], tauCommit: [0.7], lambda: [0.5]});
  assert.equal(best.lambda, 0.5, 'selected fusion weight must come from the grid');
  assert.equal(best.tauHigh, 0.8, 'grid must reject tauHigh=0.5 because it fast-commits the wrong full-view answer');
  assert.equal(best.tauCommit, 0.7, 'selected commit threshold must come from the grid');
  assert.ok(near(best.coverage, 0.5), 'selected coverage must count committed cases over all development cases');
  assert.ok(near(best.aurc, 0), 'selected development AURC must be zero; the tuning objective is the minimum');
  assert.ok(rejects(() => svc.tuneThresholds([], {tauHigh: [0.8], tauCommit: [0.7], lambda: [0.5]}), /devItems/), 'tuning without development data must fail rather than invent thresholds');
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'orchestration', 'integration must exercise the orchestration control policy');
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.decide === 'function', 'integration needs the real installed service');
  const tauHigh = svc.defaults.tauHigh, tauCommit = svc.defaults.tauCommit;
  // 用真实服务核对每个场景的期望分支（与 runTask 使用同一组状态）
  const scenario = (label, c0, a0, c1, a1, c2, a2) => {
    const d = svc.decide({
      fullAnswer: a0, fullConfidence: c0,
      zoomAnswer: c1 === null ? null : a1, zoomConfidence: c1,
      reconciledAnswer: c2 === null ? null : a2, reconciledConfidence: c2,
      tauHigh, tauCommit,
    });
    // 由论文策略独立推出期望调用数：1 次全图 + (ROI, 缩放) 2 次 + 不一致时的 1 次调和
    const zoomCalls = c0 < tauHigh && c1 !== null ? 2 : 0;
    const viewsAgree = c1 !== null && svc.agree(a0, a1, {closed: true, f1Threshold: svc.defaults.f1Threshold});
    const reconcileCalls = zoomCalls > 0 && !viewsAgree ? 1 : 0;
    return {label, decision: d, viewsAgree, requests: 1 + zoomCalls + reconcileCalls};
  };
  const states = [
    scenario('fast', 0.9, 'yes', null, null, null, null),
    scenario('verified', 0.4, 'yes', 0.9, 'yes', null, null),
    scenario('reconciled', 0.4, 'yes', 0.5, 'no', 0.85, 'no'),
    scenario('weak', 0.4, 'yes', 0.4, 'yes', null, null),
    scenario('unresolved', 0.4, 'yes', 0.5, 'no', 0.5, 'no'),
    scenario('boundary-fast', 0.8, 'no', null, null, null, null),
  ];
  assert.equal(states[0].decision.stage, 'fast', 'fixture state for the one-call branch must be a fast commit');
  assert.equal(states[1].decision.stage, 'verified', 'fixture state for the zoom branch must verify');
  assert.equal(states[2].decision.stage, 'reconciled', 'fixture state for the reconcile branch must commit a2');
  assert.equal(states[3].decision.stage, 'weak-agreement', 'fixture state must trigger weak agreement');
  assert.equal(states[4].decision.stage, 'unresolved', 'fixture state must trigger final abstention');
  assert.equal(states[5].decision.stage, 'fast', 'boundary state c0 == tauHigh must fast-commit');

  const protocol = ' Reply with exactly one JSON object: {"answer":"yes" or "no","confidence":<number 0..1>}.';
  const report = [];
  const commitCheck = (result, answer, label) => {
    assert.ok(!/"confidence"\s*:/.test(finalAssistantText(result.events)), label + ': final assistant message must be the committed answer, not the raw protocol payload');
    assert.match(finalAssistantText(result.events), new RegExp('\\b' + answer + '\\b', 'i'), label + ': committed answer must be written back into the turn');
  };
  const abstainCheck = (result, label) => {
    assert.match(finalAssistantText(result.events), /⊥|\bABSTAIN\b/i, label + ': final assistant message must state abstention');
    assert.ok(!/"confidence"\s*:/.test(finalAssistantText(result.events)), label + ': abstention must not replay the raw protocol payload');
  };

  // 场景 1：c0=0.9 >= tauHigh，必须一次模型请求内提交 a0
  {
    const result = await runTask({
      prompt: 'Is there a pleural effusion? Answer from the full image.' + protocol,
      responses: ['{"answer":"yes","confidence":0.9}'],
    });
    assert.equal(result.requests.length, 1, 'fast path must not spend extra model calls after c0 >= tauHigh');
    assert.match(lastUserText(result.requests[0]), /pleural effusion/i, 'real user question must reach the model request');
    commitCheck(result, 'yes', 'fast');
    report.push({scenario: 'fast', requests: result.requests.length, outcome: 'commit yes'});
    assert.equal(report[0].requests, states[0].requests, 'fast branch call count must match the paper policy');
  }

  // 场景 2：c0=0.4 不确定 -> ROI -> 缩放视图一致且 g=0.9 >= tauCommit -> 提交 a1
  {
    const result = await runTask({
      prompt: 'Is there a pleural effusion? Answer from the full image.' + protocol,
      responses: [
        '{"answer":"yes","confidence":0.4}',
        '{"region":[40,40,120,120]}',
        '{"answer":"yes","confidence":0.9}',
      ],
    });
    assert.equal(result.requests.length, 3, 'uncertain + verified path must make exactly full, region and zoom requests');
    assert.match(lastUserText(result.requests[1]), /region|roi|box|bounding|localis|localiz/i, 'second request must ask the model to localise the diagnostic region');
    assert.match(lastUserText(result.requests[2]), /zoom|crop|upscal|magnif|view/i, 'third request must present the zoomed view to the model');
    assert.match(lastUserText(result.requests[2]), /40|120/, 'the model-proposed ROI must be written back into the zoom request');
    commitCheck(result, 'yes', 'verified');
    report.push({scenario: 'verified', requests: result.requests.length, outcome: 'commit yes'});
    assert.equal(report[1].requests, states[1].requests, 'verified branch call count must match the paper policy');
  }

  // 场景 3：不一致 -> 调和请求 c2=0.85 >= tauCommit -> 提交 a2="no"
  {
    const result = await runTask({
      prompt: 'Is there a pleural effusion? Answer from the full image.' + protocol,
      responses: [
        '{"answer":"yes","confidence":0.4}',
        '{"region":[40,40,120,120]}',
        '{"answer":"no","confidence":0.5}',
        '{"answer":"no","confidence":0.85}',
      ],
    });
    assert.equal(result.requests.length, 4, 'disagreement must add exactly one reconciliation request');
    const reconcileText = lastUserText(result.requests[3]);
    assert.match(reconcileText, /yes/i, 'reconciliation request must carry the full-view answer');
    assert.match(reconcileText, /no/i, 'reconciliation request must carry the zoom-view answer');
    commitCheck(result, 'no', 'reconciled');
    report.push({scenario: 'reconciled', requests: result.requests.length, outcome: 'commit no'});
    assert.equal(report[2].requests, states[2].requests, 'reconciled branch call count must match the paper policy');
  }

  // 场景 4：一致但 g=0.4 < tauCommit -> 弃答，不得提交 a1
  {
    const result = await runTask({
      prompt: 'Is there a pleural effusion? Answer from the full image.' + protocol,
      responses: [
        '{"answer":"yes","confidence":0.4}',
        '{"region":[40,40,120,120]}',
        '{"answer":"yes","confidence":0.4}',
      ],
    });
    assert.equal(result.requests.length, 3, 'weak agreement must end after the zoom answer without an extra model call');
    abstainCheck(result, 'weak');
    report.push({scenario: 'weak', requests: result.requests.length, outcome: 'abstain'});
    assert.equal(report[3].requests, states[3].requests, 'weak-agreement call count must match the paper policy');
  }

  // 场景 5：不一致且 c2=0.5 < tauCommit -> 弃答，且不再追加模型请求
  {
    const result = await runTask({
      prompt: 'Is there a pleural effusion? Answer from the full image.' + protocol,
      responses: [
        '{"answer":"yes","confidence":0.4}',
        '{"region":[40,40,120,120]}',
        '{"answer":"no","confidence":0.5}',
        '{"answer":"no","confidence":0.5}',
      ],
    });
    assert.equal(result.requests.length, 4, 'unresolved case must stop after reconciliation, not loop again');
    abstainCheck(result, 'unresolved');
    report.push({scenario: 'unresolved', requests: result.requests.length, outcome: 'abstain'});
    assert.equal(report[4].requests, states[4].requests, 'unresolved call count must match the paper policy');
  }

  // 场景 6：边界 c0=0.8 == tauHigh -> 快速提交，证明门控是阈值比较而非固定脚本
  {
    const result = await runTask({
      prompt: 'Is there a pleural effusion? Answer from the full image.' + protocol,
      responses: ['{"answer":"no","confidence":0.8}'],
    });
    assert.equal(result.requests.length, 1, 'c0 == tauHigh must commit without verification calls');
    commitCheck(result, 'no', 'boundary-fast');
    report.push({scenario: 'boundary-fast', requests: result.requests.length, outcome: 'commit no'});
    assert.equal(report[5].requests, states[5].requests, 'boundary fast-commit call count must match the paper policy');
  }

  assert.equal(report.length, 6, 'all six control states must be exercised in real turns');
  assert.ok(report.filter(r => r.outcome.startsWith('commit')).length === 4 && report.filter(r => r.outcome === 'abstain').length === 2, 'both commit and abstain outcomes must be observed');
}