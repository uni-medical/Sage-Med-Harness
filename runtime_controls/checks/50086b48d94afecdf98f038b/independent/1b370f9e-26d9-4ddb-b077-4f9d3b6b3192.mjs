// LOCKED: false
/**
 * 独立真实宿主验收：GeneAgent 四阶段自验证编排（role=orchestration，扩展服务，不替换 AgentFactory）。
 *
 * 论文依据（Nature Methods 2025, GeneAgent）：D → generation (P_ini, A_ini) → claim 抽取 →
 * self-verification(过程名) 报告 R_P → modification（R_P 决定 retain/modify）→
 * self-verification(叙述) 报告 R_A → summarization → 最终 (P, A)。验证报告把每个 claim
 * 归为 supported / partially supported / refuted（无法给出决定时为 unknown）。
 *
 * runtimeCheck：通过 ctx.reflect.get('geneagentOrchestrator') 驱动真实已安装服务，
 * 覆盖 claim 抽取与去重、基因符号/过程名提取、报告计数与比例（独立手算）、
 * retain/modify 决定、轮次预算与终止、最终 (P, A)，并保留空基因集、空文本、
 * 非法状态转移等反例。
 *
 * integrationCheck：真实 DSH Agent 回合（runTask，确定性模型响应）中，模型调用
 * 模型可见编排工具 geneagent_orchestrate，逐步推进同一状态机；断言 refuted 报告后的
 * modify 决定与最终 (P, A) 实际进入后续模型请求，终止后继续 advance 不会推进状态机。
 * 该工具契约见 review.json 的 controlFlow.integrationContract。
 */

const TOOL_NAME = 'geneagent_orchestrate';

function blockText(value, depth = 0) {
  if (value == null || depth > 4) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => blockText(item, depth + 1)).filter(Boolean).join('\n');
  if (typeof value !== 'object') return '';
  const parts = [];
  if (typeof value.text === 'string') parts.push(value.text);
  if (Array.isArray(value.content)) parts.push(blockText(value.content, depth + 1));
  return parts.filter(Boolean).join('\n');
}

function requestText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    if (typeof message?.content === 'string') {
      parts.push(message.content);
    } else if (Array.isArray(message?.content)) {
      for (const block of message.content) {
        if (typeof block?.text === 'string') parts.push(block.text);
        else if (Array.isArray(block?.content)) parts.push(blockText(block.content));
      }
    }
  }
  return parts.join('\n');
}

function toolResultText(event) {
  return blockText(event?.data?.message?.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', '此 Entry 声明的角色为 orchestration');

  const svc = ctx.reflect.get('geneagentOrchestrator');
  assert.ok(svc && typeof svc === 'object', '真实 Profile 中必须注册 geneagentOrchestrator 服务');
  for (const method of [
    'start',
    'advance',
    'shouldStop',
    'isTerminal',
    'extractClaims',
    'extractGeneSymbols',
    'extractProcessName',
    'buildVerificationPrompt',
    'summarizeReports',
    'decideModification',
  ]) {
    assert.equal(typeof svc[method], 'function', `服务缺少机制方法 ${method}`);
  }

  // claim 抽取：只保留含 'be involved in'/'related to' 等句式的句子，并去重。
  const narrative =
    'ERBB2, KRAS and FGFR2 are involved in RTK signaling. This sentence is background. ' +
    'MAPK signaling pathway is related to cell growth. ERBB2, KRAS and FGFR2 are involved in RTK signaling.';
  const claims = svc.extractClaims(narrative);
  assert.equal(claims.length, 2, `claim 抽取应去重后得到 2 条，实际 ${claims.length}: ${JSON.stringify(claims)}`);
  assert.ok(claims.some((c) => /are involved in/i.test(c)), '应保留 are involved in 句式 claim');
  assert.ok(claims.some((c) => /is related to/i.test(c)), '应保留 is related to 句式 claim');
  assert.equal(
    claims.filter((c) => /are involved in/i.test(c)).length,
    1,
    '重复 claim 必须去重',
  );

  // 基因符号与过程名提取；无基因符号时不可查询数据库。
  const prompt = svc.buildVerificationPrompt('ERBB4, FGFR2, HRAS and KRAS are involved in RTK signaling');
  assert.equal(prompt.queryable, true, '含基因符号与过程名的 claim 应可查询');
  for (const gene of ['ERBB4', 'FGFR2', 'HRAS', 'KRAS']) {
    assert.ok(Array.isArray(prompt.genes) && prompt.genes.includes(gene), `基因符号提取缺少 ${gene}`);
  }
  assert.equal(prompt.processName, 'RTK signaling', '过程名提取应得到 RTK signaling');
  const noGene = svc.buildVerificationPrompt('the pathway is involved in growth');
  assert.equal(noGene.queryable, false, '无基因符号的 claim 不应可查询（论文中 0.4% claim 因缺少基因名未验证）');
  assert.equal(svc.extractProcessName('KRAS is a gene.'), null, '无过程名句式时应返回 null');

  // 验证报告聚合：独立手算计数与比例（3 supported / 1 partially supported / 1 refuted / 1 unknown）。
  const summary = svc.summarizeReports([
    { decision: 'supported' },
    { decision: 'Supported' },
    { decision: 'supports' },
    { decision: 'partially supported' },
    { decision: 'refuted' },
    { decision: 'unknown' },
  ]);
  assert.equal(summary.total, 6, '报告总数应为 6');
  assert.equal(summary.counts.supported, 3, 'supported 计数应为 3');
  assert.equal(summary.counts['partially supported'], 1, 'partially supported 计数应为 1');
  assert.equal(summary.counts.refuted, 1, 'refuted 计数应为 1');
  assert.equal(summary.counts.unknown, 1, 'unknown 计数应为 1');
  assert.ok(Math.abs(summary.supportedRatio - 3 / 6) < 1e-9, `supportedRatio 应为 0.5，实际 ${summary.supportedRatio}`);
  assert.ok(summary.unsupportedCount >= 2, '未支持计数至少应包含 partially supported 与 refuted');
  assert.equal(summary.hasUnsupported, true, '存在未支持 claim 时 hasUnsupported 应为 true');

  const allSupported = svc.summarizeReports([{ decision: 'supported' }, { decision: 'supported' }]);
  assert.equal(allSupported.total, 2);
  assert.ok(Math.abs(allSupported.supportedRatio - 1) < 1e-9, '全 supported 时比例应为 1');
  assert.equal(allSupported.hasUnsupported, false, '全 supported 时不应存在未支持 claim');

  // retain/modify：报告分歧必须驱动修改决定。
  assert.equal(svc.decideModification(allSupported), 'retain', '全部 supported 时应 retain');
  assert.equal(
    svc.decideModification(svc.summarizeReports([{ decision: 'refuted' }])),
    'modify',
    'refuted 报告必须驱动 modify',
  );
  assert.equal(
    svc.decideModification(svc.summarizeReports([{ decision: 'partially supported' }])),
    'modify',
    'partially supported 报告必须驱动 modify',
  );

  // 四阶段状态机：generation → verify-process-name → modification → verify-narratives → summarization。
  const initialNarratives = 'ERBB2, KRAS and FGFR2 are involved in RTK signaling.';
  const finalNarratives = 'Final: ERBB2, KRAS and FGFR2 are involved in MAPK signaling pathway.';
  let state = svc.start({ geneSet: ['ERBB2', 'KRAS', 'FGFR2'] });
  assert.equal(state.stage, 'generation', 'start 后应处于 generation');
  state = svc.advance(state, { processName: 'RTK signaling', narratives: initialNarratives });
  assert.equal(state.stage, 'verify-process-name', 'generation 之后应验证过程名');
  state = svc.advance(state, { reports: [{ claim: initialNarratives, decision: 'refuted' }] });
  assert.equal(state.stage, 'modification', '过程名验证报告之后应进入 modification');
  state = svc.advance(state, {
    processName: 'MAPK signaling pathway',
    narratives: 'ERBB2, KRAS and FGFR2 are involved in MAPK signaling pathway.',
  });
  assert.equal(state.processName, 'MAPK signaling pathway', 'refuted 报告后修改阶段必须替换过程名');
  assert.equal(state.stage, 'verify-narratives', 'modification 之后应验证叙述（过程名被验证两次）');
  assert.equal(state.iteration, 1, '完成一次修改后轮次应为 1');
  state = svc.advance(state, { reports: [{ decision: 'supported' }] });
  assert.equal(state.stage, 'summarization', '叙述验证之后应进入 summarization');
  state = svc.advance(state, { processName: 'MAPK signaling pathway', narratives: finalNarratives });
  assert.equal(state.stage, 'done', 'summarization 之后应终止');
  assert.equal(svc.isTerminal(state), true, 'done 状态必须是终止态');
  assert.equal(state.processName, 'MAPK signaling pathway', '最终 (P) 必须是汇总后的过程名');
  assert.equal(state.narratives, finalNarratives, '最终 (A) 必须是汇总后的叙述');
  assert.ok(Array.isArray(state.history) && state.history.length === 5, '完整流程应记录 5 次状态转移');

  // 反例：全部 supported 时修改阶段必须保留原 (P, A)，不得采纳幻觉内容。
  let kept = svc.start({ geneSet: ['KRAS'] });
  kept = svc.advance(kept, { processName: 'RTK signaling', narratives: 'KRAS is involved in RTK signaling.' });
  kept = svc.advance(kept, { reports: [{ decision: 'supported' }] });
  assert.equal(kept.stage, 'modification', '全 supported 仍需经过 modification 阶段');
  kept = svc.advance(kept, { processName: 'HALLUCINATED NAME', narratives: 'HALLUCINATED NARRATIVE' });
  assert.equal(kept.processName, 'RTK signaling', '全 supported 时不得替换过程名');
  assert.equal(kept.narratives, 'KRAS is involved in RTK signaling.', '全 supported 时不得替换叙述');

  // 停止条件：终止态、轮次预算。
  const doneStop = svc.shouldStop(state);
  assert.equal(doneStop.stop, true, '终止态必须停止');
  assert.match(String(doneStop.reason), /done/i, `终止原因应标记 done，实际 ${doneStop.reason}`);
  const limit = Number.isInteger(svc.maxIterations) && svc.maxIterations >= 0 ? svc.maxIterations : 1;
  const exhausted = svc.shouldStop({ ...svc.start({ geneSet: ['KRAS'] }), stage: 'modification', iteration: limit + 1 });
  assert.equal(exhausted.stop, true, `轮次预算（maxIterations=${limit}）用尽时必须停止`);
  const fresh = svc.shouldStop(svc.start({ geneSet: ['KRAS'] }));
  assert.equal(fresh.stop, limit === 0, '未开始迭代时只有在预算为 0 才应停止');

  // 边界与非法输入。
  let emptyGeneSet = false;
  try {
    svc.start({ geneSet: [] });
  } catch (error) {
    emptyGeneSet = error instanceof TypeError;
  }
  assert.equal(emptyGeneSet, true, '空基因集必须被拒绝');
  let emptyText = false;
  try {
    svc.extractClaims('   ');
  } catch {
    emptyText = true;
  }
  assert.equal(emptyText, true, '空叙述文本必须被拒绝');
  let invalidTransition = false;
  try {
    svc.advance(state, { processName: 'x', narratives: 'y' });
  } catch {
    invalidTransition = true;
  }
  assert.equal(invalidTransition, true, 'done 状态不得再次推进');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration', '此 Entry 声明的角色为 orchestration');

  // 真实服务调用：独立算出本回合两组报告各自应得的决定，供与宿主内工具结果比对。
  const svc = ctx.reflect.get('geneagentOrchestrator');
  assert.ok(svc && typeof svc.summarizeReports === 'function', '集成检查同样依赖已安装的 geneagentOrchestrator 服务');
  const refutedDecision = svc.decideModification(svc.summarizeReports([{ decision: 'refuted' }]));
  const supportedDecision = svc.decideModification(svc.summarizeReports([{ decision: 'supported' }]));
  assert.equal(refutedDecision, 'modify', '真实服务：refuted 报告应得 modify');
  assert.equal(supportedDecision, 'retain', '真实服务：supported 报告应得 retain');

  const geneSet = ['ERBB2', 'KRAS', 'FGFR2'];
  const initialNarratives = 'ERBB2, KRAS and FGFR2 are involved in RTK signaling.';
  const modifiedNarratives = 'ERBB2, KRAS and FGFR2 are involved in MAPK signaling pathway.';
  const finalNarratives = 'Final: ERBB2, KRAS and FGFR2 are involved in MAPK signaling pathway.';

  const responses = [
    { tool: TOOL_NAME, arguments: { operation: 'start', geneSet } },
    { tool: TOOL_NAME, arguments: { operation: 'advance', processName: 'RTK signaling', narratives: initialNarratives } },
    {
      tool: TOOL_NAME,
      arguments: {
        operation: 'advance',
        reports: [{ claim: initialNarratives, decision: 'refuted' }],
      },
    },
    { tool: TOOL_NAME, arguments: { operation: 'advance', processName: 'MAPK signaling pathway', narratives: modifiedNarratives } },
    { tool: TOOL_NAME, arguments: { operation: 'advance', reports: [{ decision: 'supported' }] } },
    { tool: TOOL_NAME, arguments: { operation: 'advance', processName: 'MAPK signaling pathway', narratives: finalNarratives } },
    // 终止后继续推进必须被拒绝（论文的停止条件由编排器决定，不由模型自行终止）。
    { tool: TOOL_NAME, arguments: { operation: 'advance', reports: [{ decision: 'supported' }] } },
    '编排已终止：最终过程名为 MAPK signaling pathway。',
  ];

  let discoveryError = null;
  let toolDefinition = null;
  let outcome = null;
  try {
    outcome = await runTask({
      prompt: '对基因集 ERBB2, KRAS, FGFR2 执行 GeneAgent 自验证编排。',
      responses,
      before: (agent) => {
        const definitions = ctx.tools.definitions(agent);
        toolDefinition = definitions.find((definition) => definition.name === TOOL_NAME) ?? null;
        if (!toolDefinition) {
          const related = definitions.map((definition) => definition.name).filter((name) => /geneagent|orchestr/i.test(name));
          throw new Error(
            `真实工具 ${TOOL_NAME} 未注册：GeneAgent 的 retain/modify/终止决定无法驱动真实 Agent 回合。` +
              ` 已注册的相关工具: [${related.join(', ')}]`,
          );
        }
        const parameters = JSON.stringify(toolDefinition.parameters ?? {});
        if (!parameters.includes('operation') || !parameters.includes('reports')) {
          throw new Error(
            `工具 ${TOOL_NAME} 参数结构不符：需要 operation 与 reports 参数，实际 ${parameters.slice(0, 400)}`,
          );
        }
      },
    });
  } catch (error) {
    discoveryError = `真实 Agent 回合未能由 GeneAgent 编排驱动: ${error && error.message ? error.message : String(error)}`;
  }
  assert.equal(discoveryError, null, discoveryError ?? '');
  const { requests, events } = outcome;

  assert.ok(toolDefinition, '真实 Agent 回合必须能看到编排工具定义');
  assert.ok(
    requests.length >= 6 && requests.length <= responses.length,
    `真实模型请求数 ${requests.length} 与声明响应序列 ${responses.length} 不一致`,
  );
  const prompts = requests.map(requestText);
  assert.ok(prompts[0].includes('ERBB2') && prompts[0].includes('KRAS'), '首个模型请求应包含任务基因集');

  // 过程名验证报告为 refuted：modify 决定必须作为工具结果进入下一次真实模型请求。
  assert.match(prompts[3] ?? '', /modify/i, 'refuted 报告后 modify 决定必须进入下一次模型请求');
  assert.match(prompts[3] ?? '', /modification/i, '下一次模型请求必须看到状态机已进入 modification');
  assert.equal(refutedDecision, 'modify', '宿主内决定的来源必须与真实服务一致');

  // 最终 (P, A) 必须进入模型请求（第 7 个请求已包含第 6 次工具结果）。
  assert.match(prompts[6] ?? '', /done|terminal/i, '最终模型请求必须看到状态机终止');
  assert.ok((prompts[6] ?? '').includes('MAPK signaling pathway'), '最终过程名必须进入模型请求');
  assert.ok((prompts[6] ?? '').includes(finalNarratives), '最终叙述必须进入模型请求');

  const calls = events.filter((event) => event.type === 'tool/call' && event.data?.name === TOOL_NAME);
  assert.equal(calls.length, 7, `真实回合中 ${TOOL_NAME} 调用次数应为 7，实际 ${calls.length}`);
  const results = events.filter((event) => event.type === 'tool/result');
  assert.ok(results.length >= 6, `真实工具结果事件不足，实际 ${results.length}`);

  assert.match(toolResultText(results[2]), /modify/i, '第 3 次工具结果（过程名验证后）必须给出 modify 决定');
  assert.match(toolResultText(results[2]), /modification/i, '第 3 次工具结果必须报告 modification 阶段');
  assert.match(toolResultText(results[5]), /done|terminal/i, '第 6 次工具结果必须报告状态机终止');
  assert.ok(
    toolResultText(results[5]).includes(finalNarratives),
    '第 6 次工具结果必须返回最终 (P, A) 中的叙述',
  );

  const refusal = results[6];
  const refused =
    refusal !== undefined &&
    (refusal.data?.message?.isError === true || /stop|done|terminal|already|unknown|refus/i.test(toolResultText(refusal)));
  assert.equal(refused, true, '终止后继续 advance 必须被拒绝或保持终止态，不能被推进');

  const assistantMessages = events.filter((event) => event.type === 'assistant/message');
  assert.ok(assistantMessages.length >= 6, `真实回合助手消息数异常，实际 ${assistantMessages.length}`);
}