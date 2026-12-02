// LOCKED: false
/**
 * 独立宿主行为验收：DeepRare 罕见病诊断编排器（role=orchestration）。
 *
 * 论文依据（Methods「Main workflow」/ 主工作流，Extended Data Fig. 1c）：
 *   两阶段循环状态机。阶段一信息收集：表型 lane = HPO 标准化 -> 知识检索 + 病例检索 -> 表型分析；
 *   基因型 lane = VCF 注释 -> 变异排序 -> 合成分析；两 lane 并行，检索深度为 N。
 *   阶段二自反诊断：对候选假设做 validate/refute，被反驳的假设出列；
 *   若反思后候选为空，则检索深度 N += ΔN 并回到阶段一重收集，直到候选非空或迭代/深度预算耗尽；
 *   终止后合成带引用的推理链，并对引用 URL 做后处理（丢弃非法 / 非 http(s) / 重复）。
 *
 * controlFlow：本 Entry 声明为「扩展原生 Agent 循环」而非替换 ReAct —— 它注册模型可见工具
 *   deeprare_orchestrate 推进 collect/reflect/synthesize，并通过 system prompt section 把阶段决策写回
 *   该 Agent 的模型上下文。验收因此要求：该工具在真实 Agent 回合内被真实调用、状态机随之推进、
 *   决策出现在后续模型请求上下文中；只做成「需人工调用的服务」则不算驱动。
 *
 * runtimeCheck：直接调用宿主中真实注册的 deeprareOrchestrator 服务，验证输入变化引起的状态/输出变化与反例。
 * integrationCheck：在全新真实 DSH Profile 中，用 runTask 驱动真实 Agent 回合（确定性响应），
 *   验证工具执行 -> 状态推进 -> 决策写回上下文；真实用户消息按 source.kind 区分宿主注入的
 *   runtime-context，不压制宿主 required context。
 */

const PROTOCOL_MARKER = 'DeepRare rare-disease diagnostic orchestration protocol';
const STATE_MARKER = 'DeepRare orchestration state for this case';
const PROMPT_MARKER = 'CASE-MARKER-7f3d';
const FINAL_MARKER = 'ORCHESTRATION-ROUND-REPORT';
const DRIVER_TOOL = 'deeprare_orchestrate';

// ---------- 事件/请求正文读取（按真实契约：只取 content 里的文本块） ----------
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text !== '')
    .join('\n');
}

// 先在原文中分行，再对选中的行做判断，避免把整段请求折叠成单行当证据。
function requestLines(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const lines = [];
  for (const message of messages) {
    const body = textOfContent(message && message.content);
    if (body === '') continue;
    for (const line of body.split('\n')) lines.push(line);
  }
  return lines;
}

function requestText(request) {
  return requestLines(request).join('\n');
}

function findLine(request, pattern) {
  return requestLines(request).find((line) => pattern.test(line));
}

function countOf(haystack, needle) {
  if (typeof haystack !== 'string' || needle === '') return 0;
  return haystack.split(needle).length - 1;
}

function assistantText(event) {
  const data = (event && event.data) || {};
  if (data.message) return textOfContent(data.message.content);
  return textOfContent(data.content);
}

async function attempt(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error };
  }
}

function messageOfToolResult(event) {
  return (event && event.data && event.data.message) || {};
}

// tool/result 的真实载荷是 {turn, step, message: ToolResultMessage}，callId 在 message 上。
function toolResultOf(results, callId) {
  return (results || []).find((event) => messageOfToolResult(event).toolCallId === callId);
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration', 'Entry 角色必须为 orchestration');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '需要真实 DSH 上下文');

  const svc = ctx.reflect.get('deeprareOrchestrator');
  assert.ok(
    svc && typeof svc === 'object',
    '插件必须通过 ctx.provide("deeprareOrchestrator", service) 注册真实服务（当前未注册）',
  );
  for (const method of ['start', 'plan', 'record', 'advance', 'status']) {
    assert.equal(typeof svc[method], 'function', 'deeprareOrchestrator.' + method + ' 必须是可调用方法');
  }
  // 声明「扩展，不替换 AgentFactory」：原生 Agent 工厂必须保持可用。
  assert.equal(typeof ctx.agents?.create, 'function', '原生 Agent 创建入口必须保持可用（插件只声明扩展）');
  assert.equal(typeof ctx.agents?.resume, 'function', '原生 Agent 恢复入口必须保持可用');

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, '必须能创建真实 session');
  const caseId = session.id;

  // ---- A. 新 run 从 collect 开始，表型 lane 覆盖论文四步并携带当前深度 ----
  const started = await svc.start({ hasGenotype: false, caseId });
  assert.equal(started.runId, caseId, 'caseId 必须绑定为 runId（run 与真实 session 对齐）');
  assert.equal(started.phase, 'collect', '新 run 必须从信息收集阶段开始');
  const st0 = await svc.status(caseId);
  const depth0 = st0.searchDepth;
  assert.ok(Number.isInteger(depth0) && depth0 >= 1, '初始检索深度必须为正整数，实际 ' + depth0);
  assert.equal(st0.iteration, 0, '新 run 的迭代计数必须为 0');
  assert.equal(st0.phase, 'collect');

  const plan0 = await svc.plan(caseId);
  assert.equal(plan0.genotype.length, 0, '无基因型输入时不得产生基因型 lane');
  assert.equal(plan0.parallelLanes, 1, '无基因型输入时并行 lane 数必须为 1');
  const phenoSteps = plan0.phenotype.map((step) => String(step && step.step));
  assert.ok(phenoSteps.length >= 4, '表型 lane 至少包含标准化、知识检索、病例检索、表型分析，实际 ' + phenoSteps.length);
  assert.equal(new Set(phenoSteps).size, phenoSteps.length, '表型 lane 步骤不得重复: ' + phenoSteps.join('|'));
  for (const [label, pattern] of [
    ['HPO 标准化', /hpo|standardi/i],
    ['知识检索', /knowledge|literature|web|search/i],
    ['病例检索', /case/i],
    ['表型分析', /analys|analy/i],
  ]) {
    assert.ok(phenoSteps.some((step) => pattern.test(step)), '缺少' + label + '步骤: ' + phenoSteps.join('|'));
  }
  assert.ok(
    plan0.phenotype.every((step) => step.searchDepth === depth0),
    '收集计划必须携带当前检索深度 ' + depth0,
  );

  // ---- B. 有基因型时并行第二条 lane ----
  const genRun = await svc.start({ hasGenotype: true });
  assert.ok(genRun && typeof genRun.runId === 'string' && genRun.runId.length > 0, '无 caseId 的 run 必须自造 runId');
  const planGen = await svc.plan(genRun.runId);
  assert.equal(planGen.parallelLanes, 2, '有基因型输入时必须并行两条 lane');
  const genoSteps = planGen.genotype.map((step) => String(step && step.step));
  assert.equal(genoSteps.length, 3, '基因型 lane 必须包含注释、排序、合成分析三步，实际 ' + genoSteps.join('|'));
  assert.ok(genoSteps.some((step) => /vcf|annotat/i.test(step)), '缺少 VCF 注释步骤: ' + genoSteps.join('|'));
  assert.ok(genoSteps.some((step) => /variant|rank/i.test(step)), '缺少变异排序步骤: ' + genoSteps.join('|'));
  assert.ok(genoSteps.some((step) => /synth|integrat/i.test(step)), '缺少合成分析步骤: ' + genoSteps.join('|'));
  assert.ok(planGen.genotype.every((step) => step.searchDepth >= 1), '基因型计划必须携带检索深度');

  // ---- C. memory bank 写入与来源校验 ----
  await svc.record(caseId, 'knowledge-search', { key: 'pmid:154700', text: 'Marfan syndrome evidence' });
  assert.ok((await svc.status(caseId)).memorySize >= 1, '采集证据必须写入 memory bank');
  assert.ok((await attempt(() => svc.record(caseId, '', { key: 'x' }))).ok === false, '空来源必须被拒绝');
  assert.ok((await attempt(() => svc.record('unknown-run', 'x', {}))).ok === false, '未知 run 的记录必须被拒绝');

  // ---- D. 全部反驳：保持在 collect，深度按 ΔN 增长，引用被过滤 ----
  const references = [
    { url: 'https://omim.org/entry/154700' },
    { url: 'https://omim.org/entry/154700' },
    { url: 'javascript:alert(1)' },
    { url: 'ftp://example.org/evidence.txt' },
    { url: 'not a url' },
    { url: '' },
  ];
  const r1 = await svc.advance(caseId, {
    hypotheses: [{ disease: 'Marfan syndrome' }, { disease: 'Loeys-Dietz syndrome' }],
    verdicts: [
      { disease: 'Marfan syndrome', verdict: 'refute' },
      { disease: 'Loeys-Dietz syndrome', verdict: 'refute', reason: 'phenotype mismatch' },
    ],
    references,
  });
  assert.equal(r1.phase, 'collect', '全部假设被反驳且预算允许时必须回到 collect 重收集');
  assert.deepEqual(r1.kept, [], '全部反驳后不得保留候选');
  assert.deepEqual(r1.removed.slice().sort(), ['Loeys-Dietz syndrome', 'Marfan syndrome'], '被反驳假设必须出列');
  assert.equal(r1.canIterate, true, '预算允许时 canIterate 必须为 true');
  assert.ok(r1.nextDepth > depth0, '检索深度必须按 ΔN 增长（' + depth0 + ' -> ' + r1.nextDepth + '）');
  const deltaN = r1.nextDepth - depth0;
  assert.ok(deltaN >= 1, 'ΔN 必须为正整数，实际 ' + deltaN);
  assert.equal(r1.references.length, 1, '引用过滤后只应保留 1 条合法 http(s) 链接，实际 ' + JSON.stringify(r1.references));
  assert.equal(r1.references[0].url, 'https://omim.org/entry/154700', '保留的必须是合法且首次出现的链接');
  assert.equal(r1.droppedReferences.length, 5, '必须丢弃 5 条非法/重复引用，实际 ' + r1.droppedReferences.length);
  const dropReasons = r1.droppedReferences.map((item) => String(item && item.reason)).sort();
  assert.deepEqual(
    dropReasons,
    ['duplicate', 'malformed-url', 'missing-url', 'non-http-protocol', 'non-http-protocol'],
    '引用丢弃原因必须分类正确，实际 ' + JSON.stringify(dropReasons),
  );
  const st1 = await svc.status(caseId);
  assert.equal(st1.searchDepth, r1.nextDepth, '状态中的深度必须是增长后的深度');
  assert.equal(st1.iteration, 1, '一次反思轮必须把迭代计数推进到 1');
  assert.equal(st1.phase, 'collect');
  assert.equal(st1.history.length, 1, '必须记录一轮反思历史');
  const plan1 = await svc.plan(caseId);
  assert.ok(
    plan1.phenotype.every((step) => step.searchDepth === r1.nextDepth),
    '重收集计划必须使用增长后的深度 ' + r1.nextDepth,
  );

  // ---- E. 有幸存假设：进入 synthesize，深度不再增长 ----
  const r2 = await svc.advance(caseId, {
    hypotheses: [{ disease: 'Ehlers-Danlos syndrome' }, { disease: 'Marfan syndrome' }],
    verdicts: [{ disease: 'Marfan syndrome', verdict: 'refute' }],
    references: [
      { url: 'https://www.orpha.net/consor/cgi-bin/OC_Exp.php?Expert=98249' },
      { url: 'https://www.orpha.net/consor/cgi-bin/OC_Exp.php?Expert=98249' },
    ],
  });
  assert.equal(r2.phase, 'synthesize', '存在幸存假设时必须进入合成阶段并停止迭代');
  assert.equal(r2.canIterate, false, '存在幸存假设时不得继续加深检索');
  assert.deepEqual(r2.kept.map((item) => item.disease), ['Ehlers-Danlos syndrome'], '只有被支持的假设保留');
  assert.deepEqual(r2.removed, ['Marfan syndrome'], '被反驳假设必须出列');
  assert.equal(r2.nextDepth, st1.searchDepth, '合成阶段不得继续加深检索深度');
  assert.equal(r2.references.length, 1, '合成阶段的引用也必须去重');
  assert.equal(r2.droppedReferences.length, 1, '重复引用必须被丢弃');
  assert.equal(r2.droppedReferences[0].reason, 'duplicate');
  const st2 = await svc.status(caseId);
  assert.equal(st2.phase, 'synthesize');
  assert.equal(st2.iteration, 2);
  assert.equal(st2.history.length, 2, '两轮反思必须各自留痕');
  assert.deepEqual(st2.history[0].removed.slice().sort(), ['Loeys-Dietz syndrome', 'Marfan syndrome']);
  assert.equal(st2.history[0].searchDepth, r1.nextDepth, '历史必须记录当轮使用的检索深度');
  assert.deepEqual(st2.history[1].kept, ['Ehlers-Danlos syndrome']);

  // ---- F. 深度/迭代预算耗尽 -> 强制 synthesize 并停止迭代 ----
  const budgetRun = (await svc.start({ hasGenotype: false })).runId;
  const trace = [];
  let previousDepth = (await svc.status(budgetRun)).searchDepth;
  let last;
  for (let round = 0; ; round += 1) {
    assert.ok(round <= 12, '深度/迭代预算未能在有限轮内终止，已进行 ' + round + ' 轮');
    last = await svc.advance(budgetRun, {
      hypotheses: [{ disease: 'Gaucher disease' }],
      verdicts: [{ disease: 'Gaucher disease', verdict: 'refute' }],
      references: [],
    });
    const state = await svc.status(budgetRun);
    assert.equal(state.phase, last.phase, '状态阶段必须与轮次输出一致');
    assert.equal(state.searchDepth, last.nextDepth, '状态深度必须与轮次输出一致');
    assert.equal(state.iteration, last.iteration, '迭代计数必须与轮次输出一致');
    assert.ok(last.nextDepth >= previousDepth, '检索深度必须单调不减');
    trace.push({ phase: last.phase, canIterate: last.canIterate, depth: last.nextDepth });
    previousDepth = last.nextDepth;
    if (last.canIterate === false) break;
    assert.equal(last.phase, 'collect', '仍可重收集时必须处于 collect');
  }
  assert.ok(trace.length >= 2, '预算至少需要两轮才能体现 ΔN 增长与终止，实际 ' + trace.length);
  assert.equal(trace[trace.length - 1].phase, 'synthesize', '预算耗尽必须强制 synthesize');
  assert.equal(last.canIterate, false, '预算耗尽后 canIterate 必须为 false');
  const settledDepth = last.nextDepth;
  const again = await svc.advance(budgetRun, {
    hypotheses: [{ disease: 'Gaucher disease' }],
    verdicts: [{ disease: 'Gaucher disease', verdict: 'refute' }],
    references: [],
  });
  assert.equal(again.phase, 'synthesize', '预算耗尽后的再次反思必须停留在 synthesize');
  assert.equal(again.canIterate, false, '预算耗尽后不得重新开启迭代');
  assert.equal(again.nextDepth, settledDepth, '预算耗尽后检索深度不得继续增长');
  assert.deepEqual(again.kept, [], '无幸存假设时合成阶段不得凭空产生候选');
  for (let i = 1; i < trace.length; i += 1) {
    assert.ok(trace[i].depth >= trace[i - 1].depth, 'ΔN 增长必须单调: ' + JSON.stringify(trace));
  }

  // ---- G. 反例：未知 run、非法裁决、非法假设结构都必须拒绝且不推进状态 ----
  const beforeNeg = await svc.status(caseId);
  for (const [label, call] of [
    ['plan 未知 run', () => svc.plan('does-not-exist')],
    ['status 未知 run', () => svc.status('does-not-exist')],
    ['advance 未知 run', () => svc.advance('does-not-exist', { hypotheses: [], verdicts: [], references: [] })],
    [
      '非法反思裁决',
      () => svc.advance(caseId, { hypotheses: [{ disease: 'Marfan syndrome' }], verdicts: [{ disease: 'Marfan syndrome', verdict: 'maybe' }], references: [] }),
    ],
    ['缺省假设列表', () => svc.advance(caseId, { verdicts: [], references: [] })],
  ]) {
    const failed = await attempt(call);
    assert.equal(failed.ok, false, label + ' 必须抛出错误');
    assert.match(String(failed.error && failed.error.message), /unknown run|verdict|support|refute|hypoth|array|must be/i, label + ' 的错误信息必须可诊断: ' + String(failed.error && failed.error.message).slice(0, 200));
  }
  const afterNeg = await svc.status(caseId);
  assert.equal(afterNeg.phase, beforeNeg.phase, '非法输入不得改变阶段');
  assert.equal(afterNeg.searchDepth, beforeNeg.searchDepth, '非法输入不得改变检索深度');
  assert.equal(afterNeg.iteration, beforeNeg.iteration, '非法输入不得推进迭代计数');
  assert.equal(afterNeg.history.length, beforeNeg.history.length, '非法输入不得写入反思历史');

  // ---- H. run 隔离 ----
  const isolated = (await svc.start({ hasGenotype: false })).runId;
  const isoPlan = await svc.plan(isolated);
  const isoStatus = await svc.status(isolated);
  assert.ok(
    isoPlan.phenotype.every((step) => step.searchDepth === isoStatus.searchDepth),
    '隔离 run 的收集计划必须使用自身检索深度',
  );
  assert.equal(isoStatus.phase, 'collect', '新 run 不得继承其他 run 的阶段');
  assert.equal(isoStatus.iteration, 0, '新 run 不得继承其他 run 的迭代计数');
  assert.notEqual(isoStatus.searchDepth, undefined);
  assert.equal((await svc.status(caseId)).phase, 'synthesize', '推进一个 run 不得改变其他 run');
}

// ---------- integration：真实 Agent 回合 ----------
function pickProperty(properties, preferred, pattern) {
  const keys = Object.keys(properties || {});
  if (keys.includes(preferred)) return preferred;
  return keys.find((key) => pattern.test(key));
}

function findDriver(defs, preferred) {
  const list = Array.isArray(defs) ? defs : [];
  if (preferred) {
    const exact = list.find((def) => def && def.name === preferred);
    if (exact) return exact;
  }
  return list.find((def) => def && def.name === DRIVER_TOOL) || list.find((def) => def && /deeprare|orchestrat/i.test(String(def.name)));
}

/** 按工具真实参数 schema 组参，避免沿用过时接口的参数名。 */
function buildRunArguments(def, assert, { runId, hasGenotype, hypotheses, verdicts, references }) {
  const params = (def && def.parameters) || {};
  const props = params.properties || {};
  const runKey = pickProperty(props, 'runId', /run|case/i);
  const hypoKey = pickProperty(props, 'hypotheses', /hypoth|candidate/i);
  const verdictKey = pickProperty(props, 'verdicts', /verdict|reflect/i);
  const refKey = pickProperty(props, 'references', /ref/i);
  const genotypeKey = pickProperty(props, 'hasGenotype', /genotype/i);
  for (const [label, key] of [
    ['runId', runKey],
    ['hypotheses', hypoKey],
    ['verdicts', verdictKey],
    ['references', refKey],
  ]) {
    assert.ok(key, '工具参数缺少 ' + label + '，实际属性=' + Object.keys(props).join(','));
  }
  const itemProps = (key) => (props[key] && props[key].items && props[key].items.properties) || {};
  const hypoProps = itemProps(hypoKey);
  const verdictProps = itemProps(verdictKey);
  const refProps = itemProps(refKey);
  const hypoDiseaseKey = pickProperty(hypoProps, 'disease', /disease|name|label/i);
  const verdictDiseaseKey = pickProperty(verdictProps, 'disease', /disease|name|label/i);
  const verdictValueKey = pickProperty(verdictProps, 'verdict', /verdict|decision/i);
  const refUrlKey = pickProperty(refProps, 'url', /url|link/i);
  assert.ok(hypoDiseaseKey, '假设条目缺少疾病字段，实际=' + Object.keys(hypoProps).join(','));
  assert.ok(verdictDiseaseKey && verdictValueKey, '裁决条目缺少疾病/裁决字段，实际=' + Object.keys(verdictProps).join(','));
  assert.ok(refUrlKey, '引用条目缺少 url 字段，实际=' + Object.keys(refProps).join(','));

  const args = {};
  args[runKey] = runId;
  if (genotypeKey) args[genotypeKey] = hasGenotype;
  args[hypoKey] = hypotheses.map((item) => ({ [hypoDiseaseKey]: item.disease }));
  args[verdictKey] = verdicts.map((item) => ({ [verdictDiseaseKey]: item.disease, [verdictValueKey]: item.verdict }));
  args[refKey] = references.map((item) => ({ [refUrlKey]: item.url }));
  return args;
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration', 'Entry 角色必须为 orchestration');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '需要真实 DSH 上下文');
  assert.equal(typeof runTask, 'function', '必须提供真实 Agent 回合执行器 runTask');
  const svc = ctx.reflect.get('deeprareOrchestrator');
  assert.ok(svc && typeof svc.status === 'function', '需要可按 runId 复核状态的 deeprareOrchestrator 服务');

  const prompt =
    PROMPT_MARKER + ' 患儿男性，6 岁，反复关节过度活动、主动脉根部扩张，家族史提示结缔组织病。' +
    '请按 DeepRare 编排协议推进本轮诊断编排：先收集表型证据，再做反思裁决，并按工具返回的阶段与检索深度继续。';
  const finalReply =
    FINAL_MARKER + ' 阶段=synthesize，检索深度 N=2，保留候选 Ehlers-Danlos syndrome；编排状态仅供参考，非临床诊断结论。';

  // runTask 在调用前就会校验确定性响应，且真实 Agent 句柄只在 before/after 中出现；
  // 因此 runId 用固定值（plugin 按 exec.agent.id 绑定 run，随后由上下文状态行证明绑定），
  // 参数按真实工具定义组好后再发起回合。
  const caseId = 'deeprare-orchestrate-case-7f3d1a';
  const rounds = [
    {
      hasGenotype: false,
      hypotheses: [{ disease: 'Marfan syndrome' }],
      verdicts: [{ disease: 'Marfan syndrome', verdict: 'refute' }],
      references: [
        { url: 'https://omim.org/entry/154700' },
        { url: 'https://omim.org/entry/154700' },
        { url: 'ftp://example.org/evidence.txt' },
        { url: 'not a url' },
        { url: '' },
        { url: 'javascript:alert(1)' },
      ],
    },
    {
      hasGenotype: false,
      hypotheses: [{ disease: 'Ehlers-Danlos syndrome' }, { disease: 'Marfan syndrome' }],
      verdicts: [{ disease: 'Marfan syndrome', verdict: 'refute' }],
      references: [
        { url: 'https://www.orpha.net/consor/cgi-bin/OC_Exp.php?Expert=98249' },
        { url: 'https://www.orpha.net/consor/cgi-bin/OC_Exp.php?Expert=98249' },
      ],
    },
    {
      // 反例：非法反思裁决必须由工具错误反馈，状态不得推进。
      hasGenotype: false,
      hypotheses: [{ disease: 'Marfan syndrome' }],
      verdicts: [{ disease: 'Marfan syndrome', verdict: 'maybe' }],
      references: [{ url: 'https://omim.org/entry/154700' }],
    },
  ];
  const preDefs = await attempt(() => ctx.tools.definitions());
  const preDriver = preDefs.ok ? findDriver(preDefs.value) : null;
  if (preDefs.ok) {
    assert.ok(
      preDriver,
      '必须注册模型可见编排工具 ' + DRIVER_TOOL + '，当前可见工具：' +
        (preDefs.value || []).map((def) => def.name).slice(0, 40).join(','),
    );
  }
  const driverName = (preDriver && preDriver.name) || DRIVER_TOOL;
  const sentArguments = rounds.map((round) =>
    preDriver
      ? buildRunArguments(preDriver, assert, { runId: caseId, ...round })
      : { runId: caseId, hasGenotype: round.hasGenotype, hypotheses: round.hypotheses, verdicts: round.verdicts, references: round.references },
  );
  const responses = [
    { tool: driverName, arguments: sentArguments[0] },
    { tool: driverName, arguments: sentArguments[1] },
    { tool: driverName, arguments: sentArguments[2] },
    finalReply,
  ];
  const captured = { agent: null, driver: preDriver, caseId, preSectionText: '' };

  let result = null;
  result = await runTask({
    prompt,
    responses,
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before 必须拿到真实 Agent 句柄');
      captured.agent = agent;
      // 扩展式集成：原生 Agent 工厂必须保持可用（不是替换 ReAct）。
      assert.equal(typeof ctx.agents?.create, 'function', '原生 agents.create 必须保持可用（插件声明为扩展）');
      assert.equal(typeof ctx.agents?.resume, 'function', '原生 agents.resume 必须保持可用');

      let defs = [];
      const scoped = await attempt(() => ctx.tools.definitions(agent));
      if (scoped.ok) defs = scoped.value;
      else {
        const global = await attempt(() => ctx.tools.definitions());
        assert.ok(global.ok, '必须能通过 ctx.tools.definitions 读取真实工具定义: ' + String(scoped.error && scoped.error.message));
        defs = global.value;
      }
      const driver = findDriver(defs, driverName);
      assert.ok(
        driver,
        '模型可见编排工具 ' + driverName + ' 必须在带 Agent scope 的 tools.definitions 中出现，当前可见工具：' +
          (defs || []).map((def) => def.name).slice(0, 40).join(','),
      );
      captured.driver = driver;
      assert.equal(driver.parameters && driver.parameters.type, 'object', '编排工具参数必须是 JSON object schema');
      assert.ok(driver.output && driver.output.schema, '编排工具必须按真实 tools 契约声明 output schema');
      // 本次用例发出的参数必须落在真实工具契约内（含必填项），否则失败由工具语义产生而非接口猜测。
      const required = (driver.parameters && driver.parameters.required) || [];
      for (const key of required) {
        assert.ok(sentArguments[0][key] !== undefined, '工具必填参数 ' + key + ' 未被用例覆盖（接口已漂移）');
      }
      const rebuilt = buildRunArguments(driver, assert, { runId: caseId, ...rounds[0] });
      assert.deepEqual(Object.keys(rebuilt).sort(), Object.keys(sentArguments[0]).sort(), '用例参数名必须与真实工具契约一致');

      // 工具执行前：协议已在 system prompt，但该 Agent 尚无编排状态。
      const pre = await ctx.systemPrompt.assemble({ scope: agent });
      const preSection = (pre.sections || []).find((section) => /deeprare|orchestr/i.test(String(section.name)));
      assert.ok(preSection, 'systemPrompt 必须包含 DeepRare 编排 section');
      assert.ok(preSection.text.includes(PROTOCOL_MARKER), 'system prompt 必须声明编排协议');
      for (const phase of ['collect', 'reflect', 'synthesize']) {
        assert.ok(preSection.text.includes(phase), '协议文本必须声明 ' + phase + ' 阶段');
      }
      assert.ok(!preSection.text.includes(STATE_MARKER), '工具执行前该 Agent 不应已有编排状态');
      captured.preSectionText = preSection.text;
    },
    after: async (agent, outcome) => {
      const requests = (outcome && outcome.requests) || [];
      const events = (outcome && outcome.events) || [];
      assert.ok(captured.agent, 'before 必须先提供真实 Agent');
      assert.equal(agent.id, captured.agent.id, 'after 提供的 Agent 必须与 before 是同一真实句柄');
      assert.ok(requests.length >= 4, '三次工具调用加最终回复必须产生至少 4 次模型请求，实际 ' + requests.length);

      // ---- 用户输入来源区分：真实用户消息不重复，宿主 runtime-context 不被压制 ----
      const userEvents = events.filter((event) => event && event.type === 'user/message');
      const runtimeContext = userEvents.filter((event) => {
        const data = event.data || {};
        return data.source && data.source.kind === 'runtime-context';
      });
      const realUser = userEvents.filter((event) => {
        const data = event.data || {};
        return !data.source || data.source.kind !== 'runtime-context';
      });
      assert.equal(
        realUser.length,
        1,
        '一个回合必须只追加一条真实用户输入，实际 ' + realUser.length + '；来源=' +
          userEvents.map((event) => (event.data && event.data.source ? event.data.source.kind : 'none')).join(','),
      );
      for (const event of userEvents) {
        assert.ok(textOfContent(event.data && event.data.content).trim() !== '', 'user/message 必须携带正文（data.content）');
      }
      assert.ok(textOfContent(realUser[0].data.content).includes(PROMPT_MARKER), '真实用户消息必须包含本轮任务原文');
      const foreignSources = userEvents.filter((event) => {
        const kind = event.data && event.data.source && event.data.source.kind;
        return kind !== undefined && kind !== 'user' && kind !== 'runtime-context';
      });
      assert.equal(foreignSources.length, 0, '不得由插件伪造用户消息来源：' + foreignSources.map((event) => event.data.source.kind).join(','));
      if (runtimeContext.length > 0) {
        const body = textOfContent(runtimeContext[runtimeContext.length - 1].data.content);
        const markerLine = body.split('\n').map((line) => line.trim()).find((line) => line !== '') || body.trim();
        assert.ok(
          requests.some((request) => requestText(request).includes(markerLine)),
          '宿主注入的 runtime-context 必须保留在模型请求中，找不到行: ' + markerLine.slice(0, 80),
        );
      }
      // 单个请求正文内去重：真实用户输入恰好出现一次（不跨请求累计）。
      requests.forEach((request, index) => {
        assert.equal(countOf(requestText(request), PROMPT_MARKER), 1, '请求#' + index + ' 的真实用户输入必须恰好出现一次（不得重复注入）');
      });
      assert.ok(findLine(requests[0], new RegExp(PROTOCOL_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))), '首个模型请求必须携带编排协议');

      // ---- 完整工具回合：模型可见工具被真实调用，且调用/结果配对 ----
      const driverName = captured.driver.name;
      const calls = events.filter((event) => event && event.type === 'tool/call');
      const results = events.filter((event) => event && event.type === 'tool/result');
      assert.equal(calls.length, 3, '确定性响应序列必须驱动 3 次编排工具调用，实际 ' + calls.length);
      assert.equal(results.length, 3, '三次编排工具调用必须各有结果，实际 ' + results.length);
      for (const call of calls) assert.equal(call.data.name, driverName, '工具调用名必须是被测编排工具');
      const callIds = calls.map((call) => call.data.callId);
      assert.equal(new Set(callIds).size, 3, '每次工具调用必须有唯一 callId');
      for (const callId of callIds) {
        assert.ok(toolResultOf(results, callId), '工具调用 ' + callId + ' 缺少对应 tool/result');
      }
      const first = toolResultOf(results, callIds[0]);
      const second = toolResultOf(results, callIds[1]);
      const third = toolResultOf(results, callIds[2]);
      const firstText = textOfContent(messageOfToolResult(first).content);
      assert.equal(messageOfToolResult(first).isError, false, '第一轮编排调用必须成功返回: ' + firstText.slice(0, 300));
      assert.match(firstText, /phase=collect/, '全部假设被反驳且预算允许时必须回到 collect: ' + firstText.slice(0, 300));
      assert.match(firstText, /search depth N=2/, '检索深度必须按 ΔN 从 1 增长到 2: ' + firstText.slice(0, 300));
      assert.match(firstText, /refuted=\[Marfan syndrome\]/, '工具结果必须反映本轮输入的被反驳假设: ' + firstText.slice(0, 300));
      assert.match(firstText, /kept=\[\]/, '全部假设被反驳后不得保留候选: ' + firstText.slice(0, 300));
      assert.match(firstText, /references kept=1 dropped=5/, '引用过滤必须在工具输出中体现（1 保留 / 5 丢弃）: ' + firstText.slice(0, 300));
      const secondText = textOfContent(messageOfToolResult(second).content);
      assert.equal(messageOfToolResult(second).isError, false, '第二轮编排调用必须成功返回: ' + secondText.slice(0, 300));
      assert.match(secondText, /phase=synthesize/, '存在幸存假设时必须进入 synthesize: ' + secondText.slice(0, 300));
      assert.match(secondText, /kept=\[Ehlers-Danlos syndrome\]/, '幸存假设必须保留: ' + secondText.slice(0, 300));
      assert.match(secondText, /references kept=1 dropped=1/, '合成阶段仍必须过滤重复引用: ' + secondText.slice(0, 300));
      const thirdText = textOfContent(messageOfToolResult(third).content);
      assert.equal(messageOfToolResult(third).isError, true, '非法反思裁决必须以工具错误结束（失败反馈），实际: ' + thirdText.slice(0, 300));
      assert.match(thirdText, /verdict|support|refute/i, '工具错误必须指出裁决不合法: ' + thirdText.slice(0, 300));

      // ---- 状态机真实推进：阶段/深度/迭代/历史 ----
      const caseRunId = captured.caseId;
      assert.ok(svc.status(caseRunId), '工具执行必须建立以本 Agent caseId 为键的编排 run');
      const state = svc.status(caseRunId);
      assert.equal(state.phase, 'synthesize', '回合结束后状态必须停在 synthesize');
      assert.equal(state.iteration, 2, '非法裁决不得推进迭代计数，实际 ' + state.iteration);
      assert.equal(state.searchDepth, 2, '搜索深度必须按 ΔN=1 从 1 增长到 2 并保持，实际 ' + state.searchDepth);
      assert.equal(state.history.length, 2, '两轮合法反思必须各自留痕，实际 ' + state.history.length);
      assert.deepEqual(state.history[0].removed, ['Marfan syndrome'], '第一轮被反驳假设必须出列');
      assert.deepEqual(state.history[1].kept, ['Ehlers-Danlos syndrome'], '第二轮幸存假设必须记录');

      // ---- 决策写回该 Agent 的模型上下文（真实完整 Agent 组装） ----
      const post = await ctx.systemPrompt.assemble({ scope: agent });
      const postSection = (post.sections || []).find((section) => /deeprare|orchestr/i.test(String(section.name)));
      assert.ok(postSection, '回合结束后仍必须存在 DeepRare 编排 section');
      assert.ok(postSection.text.includes(STATE_MARKER), 'section 必须写回本 case 的编排状态');
      assert.ok(postSection.text.includes('runId=' + caseRunId), '写回的状态必须绑定本 Agent 的 run');
      assert.match(postSection.text, /phase=synthesize/, '写回状态必须包含最终阶段');
      assert.match(postSection.text, /refuted=\[Marfan syndrome\]/, '写回状态必须包含反思出列结果');

      // 同一回合内的后续模型请求必须看到工具产生的阶段决策。
      const stateLineAfterFirst = findLine(requests[1], new RegExp(STATE_MARKER));
      assert.ok(stateLineAfterFirst, '第一次工具调用后，后续模型请求必须携带编排状态（system prompt 按 Agent 刷新）');
      assert.match(stateLineAfterFirst, /phase=collect/, '后续请求中的编排阶段必须是工具返回的 collect: ' + stateLineAfterFirst.slice(0, 300));
      assert.match(stateLineAfterFirst, /search depth N=2/, '后续请求中的检索深度必须是工具返回的 N=2: ' + stateLineAfterFirst.slice(0, 300));
      const stateLineAfterSecond = findLine(requests[2], new RegExp(STATE_MARKER));
      assert.ok(stateLineAfterSecond, '第二次工具调用后，模型请求必须携带更新后的编排状态');
      assert.match(stateLineAfterSecond, /phase=synthesize/, '第二轮后模型上下文必须切换为 synthesize: ' + stateLineAfterSecond.slice(0, 300));
      assert.ok(
        requests[3] && requestText(requests[3]).includes('phase=synthesize'),
        '失败的工具调用之后仍必须给出后续模型请求并保留编排决策',
      );

      // ---- 会话事件完整性与最终回复 ----
      const assistants = events.filter((event) => event && event.type === 'assistant/message');
      assert.ok(assistants.length >= 3, '工具回合必须产生多次助手消息，实际 ' + assistants.length);
      const lastAssistant = assistantText(assistants[assistants.length - 1]);
      assert.ok(lastAssistant.includes(FINAL_MARKER), '最终助手回复必须落在真实会话事件中: ' + lastAssistant.slice(0, 200));
      assert.ok(events.some((event) => event && event.type === 'turn/end'), '回合必须正常结束');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 必须返回真实 requests 与 events');
  assert.ok(captured.agent && captured.caseId, '本轮必须绑定真实 Agent 句柄与 caseId');
}