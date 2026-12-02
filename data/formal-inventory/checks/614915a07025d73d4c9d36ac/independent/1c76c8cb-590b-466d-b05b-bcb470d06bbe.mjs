/**
 * 独立验收：纵向 AMD 随访决策支持编排（role=orchestration）。
 *
 * 论文依据（Chen et al., npj Digit. Med. 2026, "A multimodal tool-augmented agent for
 * evidence-based clinical decision support in longitudinal AMD follow-up"）：
 *   纵向病例上下文 -> 计划并真实调度 schema 工具（OCT / OCTA / 眼底 / 指南检索）
 *   -> 证据整合并标注来源 -> 模板枚举候选管理选项 -> 逐项受限 verdict 评估
 *   -> 程序化聚合（序数排名 + 规则约束 + 冲突/缺失检测）-> 冲突或缺失时优先保守动作
 *   （复查影像 / 专家复核）-> 输出建议、置信度、全部选项与审计轨迹。
 *
 * 控制流判断：论文的「计划 -> 逐工具调用 -> 证据整合 -> 逐选项评估 -> 程序化聚合」
 * 是本 Entry 的核心机制，它必须实际决定哪一次工具调用发生。本插件把它实现为一个
 * 真实 DSH 工具（amd-orchestrator.analyze）加一组真实注册的计划工具，由该工具内部通过
 * ctx.tools.execute 真实派发；原生 Agent 循环保留。因此本验收按「扩展原生 Agent」验证：
 * 真实 Agent 回合 -> 真实工具调用 -> 工具内部真实派发 -> 聚合结果回写模型请求。
 *
 * 本文件不导入插件源码、不复制自测、不创建假 ctx；运行期行为只通过真实 ctx 的服务、
 * 真实 DSH 工具注册表、真实 ctx.tools.execute 与真实 Agent 回合（runTask）验证。
 */

const CONSERVATIVE_IDS = ['repeat-imaging', 'expert-review'];
const PLAN_TOOLS = ['oct-analysis', 'octa-analysis', 'fundus-analysis', 'guideline-retrieval'];
const ALLOWED_VERDICTS = ['support', 'conditional', 'not_supported', 'insufficient'];
const RANK = { support: 3, conditional: 2, insufficient: 1, not_supported: 0 };
const GUIDELINE_QUERY_RE = /treat-and-extend/i;

// 确定性病例输入契约：visits[].fluid / cnvFlow / hemorrhage 等是预处理得到的定量测量，
// 工具输出必须由这些测量驱动，而不是由安装期配置驱动。
const STABLE_CASE = {
  caseId: 'acc-stable-01',
  visits: [
    { visitId: 'v1', bcva: 0.5, fluid: 0, cnvFlow: 0 },
    { visitId: 'v2', bcva: 0.6, fluid: 0, cnvFlow: 0 },
  ],
  treatmentHistory: [{ agent: 'aflibercept', intervalWeeks: 8 }],
  modalityAvailability: { oct: true, octa: true },
};

const CONFLICT_CASE = {
  caseId: 'acc-conflict-01',
  visits: [
    { visitId: 'v1', bcva: 0.4, fluid: 5, cnvFlow: 0 },
    { visitId: 'v2', bcva: 0.4, fluid: 5, cnvFlow: 0 },
  ],
  treatmentHistory: [{ agent: 'ranibizumab', intervalWeeks: 4 }],
  modalityAvailability: { oct: true, octa: true },
};

const MISSING_MEASURE_CASE = {
  caseId: 'acc-missing-01',
  visits: [
    { visitId: 'v1', bcva: 0.5 },
    { visitId: 'v2', bcva: 0.5, fluid: 0, cnvFlow: 0 },
  ],
  treatmentHistory: [{ agent: 'aflibercept', intervalWeeks: 12 }],
  modalityAvailability: { oct: true },
};

const FUNDUS_CASE = {
  caseId: 'acc-fundus-01',
  visits: [
    { visitId: 'v1', bcva: 0.4, fluid: 5, cnvFlow: 3, centralSubfieldThickness: 320, hemorrhage: true },
    { visitId: 'v2', bcva: 0.5, fluid: 0, cnvFlow: 0, centralSubfieldThickness: 260, hemorrhage: false },
  ],
  treatmentHistory: [{ agent: 'aflibercept', intervalWeeks: 6 }],
  modalityAvailability: { oct: true, octa: true, fundus: true },
};

// ---------------------------------------------------------------------------
// helpers（只读真实请求正文的文本块，不递归收集整个对象）
// ---------------------------------------------------------------------------

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n');
}

function requestText(req) {
  if (!req || typeof req !== 'object') return '';
  const parts = [];
  // 模型可见文本：顶部系统指令（若宿主把上下文渲染进 system）与消息正文的文本块。
  for (const key of ['system', 'systemPrompt', 'instructions']) {
    const sys = req[key];
    if (typeof sys === 'string') parts.push(sys);
    else parts.push(blockText(sys));
  }
  const messages = Array.isArray(req.messages) ? req.messages : [];
  for (const m of messages) parts.push(blockText(m && m.content));
  return parts.filter(Boolean).join('\n');
}

function textsOf(requests) {
  return (Array.isArray(requests) ? requests : []).map(requestText);
}

function parseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through to the embedded object */
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

/** 真实会话事件：tool/call 与 tool/result，按 callId 配对。 */
function toolEvents(events) {
  const calls = [];
  const results = [];
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || typeof e !== 'object') continue;
    const data = e.data || {};
    if (e.type === 'tool/call') {
      calls.push({
        callId: String(data.callId ?? data.id ?? ''),
        name: String(data.name ?? ''),
        args: data.arguments,
      });
    } else if (e.type === 'tool/result') {
      const msg = data.message || {};
      results.push({
        callId: String(msg.toolCallId ?? data.callId ?? data.id ?? ''),
        content: blockText(msg.content),
        isError: msg.isError === true,
      });
    }
  }
  return { calls, results };
}

/** 取与本次编排调用配对的真实 tool/result。 */
function resultFor(events, call) {
  return (
    events.results.find((r) => call && call.callId && r.callId === call.callId) ||
    events.results.find((r) => r.content.trim().startsWith('{')) ||
    events.results[0] ||
    null
  );
}

function callArgsOf(call) {
  if (!call) return null;
  if (typeof call.args === 'string') return parseJson(call.args);
  return call.args && typeof call.args === 'object' ? call.args : null;
}

function definitionsFor(ctx, agent) {
  if (agent) {
    try {
      const scoped = ctx.tools.definitions(agent);
      if (Array.isArray(scoped) && scoped.length > 0) return scoped;
    } catch {
      /* host may expect a ScopeKey; fall back to the calling scope below */
    }
  }
  return ctx.tools.definitions();
}

function definitionNames(defs) {
  return (Array.isArray(defs) ? defs : []).map((d) => String((d && d.name) || ''));
}

/** 核对真实工具定义：parameters 是 JSON Schema 对象，字段在 properties，必填名在顶层 required。 */
function assertSchemaShape(assert, defs, names, label) {
  for (const name of names) {
    const def = (defs || []).find((d) => d && d.name === name);
    assert.ok(def, `${label}：真实注册表必须包含工具 ${name}`);
    assert.equal(typeof def.description, 'string', `${label}：${name} 必须有模型可见描述`);
    assert.ok(def.description.trim().length > 0, `${label}：${name} 的描述不能为空`);
    const params = def.parameters;
    assert.ok(params && typeof params === 'object' && !Array.isArray(params), `${label}：${name} 的 parameters 必须是 JSON Schema 对象`);
    assert.equal(params.type, 'object', `${label}：${name} 的 parameters.root type 必须是 object`);
    assert.ok(params.properties && typeof params.properties === 'object', `${label}：${name} 的字段必须声明在 properties`);
    assert.ok(params.required === undefined || Array.isArray(params.required), `${label}：${name} 的 required 必须是顶层数组`);
    for (const req of params.required || []) {
      assert.ok(Object.prototype.hasOwnProperty.call(params.properties, req), `${label}：${name} 的必填字段 ${req} 必须同时出现在 properties`);
    }
  }
}

function assertArgsFit(assert, def, args, label) {
  assert.ok(def && def.parameters && typeof def.parameters === 'object', `${label}：缺少参数 schema`);
  const params = def.parameters;
  for (const req of params.required || []) {
    assert.ok(args && Object.prototype.hasOwnProperty.call(args, req), `${label}：缺少必填参数 ${req}`);
  }
  for (const key of Object.keys(args || {})) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(params.properties || {}, key),
      `${label}：参数 ${key} 未在 ${def.name} 的 properties 中声明`,
    );
  }
}

function optionsById(payload) {
  const map = new Map();
  for (const o of (payload && Array.isArray(payload.options) ? payload.options : [])) {
    if (o && typeof o.id === 'string') map.set(o.id, o);
  }
  return map;
}

function verdictsById(payload) {
  const map = new Map();
  for (const e of (payload && Array.isArray(payload.evaluations) ? payload.evaluations : [])) {
    if (e && typeof e.optionId === 'string') map.set(e.optionId, e);
  }
  return map;
}

/**
 * 独立复核「程序化聚合」：由本检查自己按 verdict 序数排名、按不确定性收缩到保守选项、
 * 计算最大排名与置信度，再与插件输出对齐；不假定具体平局规则，但要求建议来自
 * 允许集合中排名最高的一项，且置信度与排名一致。
 */
function assertAggregation(assert, payload, label) {
  const options = payload && Array.isArray(payload.options) ? payload.options : [];
  const evaluations = payload && Array.isArray(payload.evaluations) ? payload.evaluations : [];
  assert.equal(options.length, 6, `${label}：必须枚举固定候选选项集合（实际 ${options.length}）`);
  assert.equal(evaluations.length, options.length, `${label}：每个候选选项都必须被独立评估`);
  const verdicts = verdictsById(payload);
  for (const o of options) {
    const ev = verdicts.get(o.id);
    assert.ok(ev, `${label}：选项 ${o.id} 缺少逐项评估`);
    assert.ok(ALLOWED_VERDICTS.includes(ev.verdict), `${label}：选项 ${o.id} 的 verdict 必须是受限取值（实际 ${ev.verdict}）`);
    assert.ok(typeof ev.rationale === 'string' && ev.rationale.trim().length > 0, `${label}：选项 ${o.id} 必须给出 rationale`);
    assert.ok(Array.isArray(ev.citations), `${label}：选项 ${o.id} 必须给出证据引用`);
  }

  const exists = (id) => options.some((o) => o.id === id);
  for (const id of ['repeat-imaging', 'expert-review']) {
    assert.ok(exists(id), `${label}：必须枚举安全导向选项 ${id}`);
  }

  const uncertain = (payload.integrated?.conflicts?.length || 0) > 0 || (payload.integrated?.missing?.length || 0) > 0;
  if (uncertain) {
    assert.equal(payload.recommendation.conservativeFallback, true, `${label}：证据冲突或缺失必须触发保守回退`);
  }
  const pool = uncertain ? options.filter((o) => o.conservative === true) : options;
  assert.ok(pool.length > 0, `${label}：保守回退池不能为空`);
  if (uncertain) {
    assert.ok(
      pool.every((o) => CONSERVATIVE_IDS.includes(o.id)),
      `${label}：保守回退池只能包含重复影像或专家复核类动作`,
    );
  }

  let best = null;
  for (const o of pool) {
    const rank = RANK[verdicts.get(o.id).verdict];
    if (!best || rank > best.rank) best = { rank, ids: [o.id] };
    else if (rank === best.rank) best.ids.push(o.id);
  }
  assert.ok(best && best.ids.length > 0, `${label}：聚合必须能在候选中选出建议`);
  const chosen = payload.recommendation.recommendation;
  assert.ok(best.ids.includes(chosen), `${label}：建议 ${chosen} 必须是允许集合中排名最高者（期望集合 ${best.ids.join('/')}）`);
  const conf = payload.recommendation.confidence;
  assert.equal(typeof conf, 'number', `${label}：confidence 必须是数值`);
  assert.ok(conf > 0 && conf <= 1, `${label}：confidence 必须落在 (0,1]（实际 ${conf}）`);
  assert.ok(Math.abs(conf - best.rank / 3) < 1e-9, `${label}：confidence 必须由排名程序化导出（期望 ${best.rank / 3}，实际 ${conf}）`);
  if (uncertain) {
    assert.ok(CONSERVATIVE_IDS.includes(chosen), `${label}：保守回退建议必须是重复影像或专家复核（实际 ${chosen}）`);
  } else {
    assert.ok(!CONSERVATIVE_IDS.includes(chosen), `${label}：证据充分且不冲突时不应无谓回退到保守动作（实际 ${chosen}）`);
  }
  assert.ok(typeof payload.recommendation.rationale === 'string' && payload.recommendation.rationale.trim().length > 0, `${label}：建议必须给出依据`);
  const aggOptions = payload.recommendation.options;
  assert.ok(Array.isArray(aggOptions) && aggOptions.length === options.length, `${label}：聚合结果必须保留全部已评估选项`);
  return { chosen, rank: best.rank, conservative: uncertain };
}

function assertToolLog(assert, payload, label) {
  const plan = payload && Array.isArray(payload.plan) ? payload.plan : [];
  const log = payload && Array.isArray(payload.toolLog) ? payload.toolLog : [];
  assert.equal(log.length, plan.length, `${label}：每个计划步骤都必须留下执行日志`);
  assert.deepEqual(log.map((e) => e.tool), plan.map((s) => s.tool), `${label}：执行日志顺序必须与计划顺序一致`);
  return log;
}

// ---------------------------------------------------------------------------
// runtimeCheck：真实 DSH Profile 中的服务与提示上下文
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration');

  const service = ctx.reflect.get('amd-orchestrator.service');
  assert.ok(service, '真实 DSH Profile 必须注册编排服务');
  for (const fn of ['orchestrate', 'planSteps', 'integrateEvidence', 'enumerateOptions', 'evaluateOption', 'aggregateRecommendation']) {
    assert.equal(typeof service[fn], 'function', `编排服务必须暴露 ${fn}`);
  }

  // 内部注册表：计划工具必须是真实注册的具名工具，而不是硬编码分支。
  const registry = service.registry && typeof service.registry.list === 'function' ? service.registry.list() : [];
  assert.ok(Array.isArray(registry), '服务必须暴露内部工具注册表');
  const registryNames = registry.map((t) => (typeof t === 'string' ? t : String((t && t.name) || '')));
  for (const name of PLAN_TOOLS) {
    assert.ok(registryNames.includes(name), `计划工具 ${name} 必须在注册表中`);
  }

  // 真实宿主注册表可枚举时，核对其模型可见定义形状（工具可见性本身在 integrationCheck 中验证）。
  assert.equal(typeof ctx.tools.definitions, 'function', 'ctx.tools.definitions 必须是真实宿主接口');
  assert.ok(Array.isArray(ctx.tools.definitions()), 'ctx.tools.definitions() 必须返回定义数组');

  // 纵向稳定病例：证据一致，不得无谓回退。
  const stable = service.orchestrate(STABLE_CASE);
  assert.equal(stable.ok, true, '稳定病例必须被接受：' + JSON.stringify(stable.errors || []));
  assert.equal(stable.caseId, STABLE_CASE.caseId);
  assert.deepEqual(stable.plan.map((s) => s.tool), [
    'oct-analysis',
    'oct-analysis',
    'octa-analysis',
    'octa-analysis',
    'guideline-retrieval',
  ], 'OCT/OCTA 必须先按基线与随访各执行一次，再执行指南检索');
  const stableLog = assertToolLog(assert, stable, '稳定病例');
  assert.ok(stableLog.every((e) => e.status === 'ok'), '稳定病例的全部工具调用必须成功');
  assert.equal(stableLog.filter((e) => e.tool === 'oct-analysis')[0].result.fluid, 0);
  assert.equal(stableLog.filter((e) => e.tool === 'oct-analysis')[1].result.fluid, 0);
  assert.equal(stable.integrated.conflicts.length, 0, '无渗出且无血流不应被判为冲突');
  assert.equal(stable.integrated.missing.length, 0);
  assert.ok(stable.integrated.findings.every((f) => f.source === 'tool'), '每条证据都必须标注来源');
  const stableGuide = stable.integrated.findings.find((f) => f.tool === 'guideline-retrieval');
  assert.ok(stableGuide, '指南检索结果必须进入证据整合');
  assert.ok(GUIDELINE_QUERY_RE.test(String(stable.plan[stable.plan.length - 1].args.query)), '指南检索必须带 treat-and-extend 查询');
  assert.ok(Array.isArray(stableGuide.values.passages) && stableGuide.values.passages.length > 0, '指南工具必须返回真实段落');
  const stableAgg = assertAggregation(assert, stable, '稳定病例');
  assert.equal(stableAgg.conservative, false);
  const stableVerdicts = verdictsById(stable);
  assert.equal(stableVerdicts.get('extend-interval').verdict, 'support', '无渗出无血流时延长期隔应被判为支持');
  assert.equal(stableVerdicts.get('shorten-interval').verdict, 'not_supported', '无活动证据时缩短间隔应被判为不支持');

  // 冲突病例：OCT 渗出 + OCTA 无血流 -> 冲突 -> 保守回退，且与稳定病例建议不同。
  const conflict = service.orchestrate(CONFLICT_CASE);
  assert.equal(conflict.ok, true, '冲突病例必须被接受');
  assert.equal(conflict.integrated.conflicts.length, 2, '两个访视的多模态不一致都必须被识别为冲突');
  assert.equal(conflict.integrated.missing.length, 0);
  assert.ok(conflict.evaluations.some((e) => e.verdict === 'insufficient'), '冲突时必须如实标记证据不足，而不是伪造支持');
  const conflictAgg = assertAggregation(assert, conflict, '冲突病例');
  assert.equal(conflictAgg.conservative, true);
  assert.notEqual(conflictAgg.chosen, stableAgg.chosen, '冲突病例与稳定病例必须给出不同建议');
  assert.ok(conflict.recommendation.citations === undefined || Array.isArray(conflict.recommendation.citations));

  // 缺失测量：缺失不等于 0，必须记录工具失败并以保守动作回退。
  const missing = service.orchestrate(MISSING_MEASURE_CASE);
  assert.equal(missing.ok, true, '测量缺失的病例本身仍应可编排');
  const missingLog = assertToolLog(assert, missing, '缺失测量病例');
  const failedOct = missingLog.find((e) => e.tool === 'oct-analysis' && e.args.visitId === 'v1');
  assert.ok(failedOct, '缺失测量的基线 OCT 仍必须被计划');
  assert.notEqual(failedOct.status, 'ok', '缺失测量必须记录为失败，而不是静默变成 0');
  assert.equal(missing.integrated.missing.length, 1, '缺失测量必须进入证据缺失清单');
  assert.ok(
    !missing.integrated.findings.some((f) => f.tool === 'oct-analysis' && f.visitId === 'v1'),
    '失败的测量不得作为有效证据进入整合',
  );
  assertAggregation(assert, missing, '缺失测量病例');
  const zeroIsMeasured = service.orchestrate(STABLE_CASE);
  assert.ok(zeroIsMeasured.toolLog.every((e) => e.status === 'ok'), '显式 fluid=0 必须被视为有效测量（与缺失区分）');

  // 眼底模态选择：可用时计划眼底且参数带真实出血测量；不可用时不得计划。
  const fundus = service.orchestrate(FUNDUS_CASE);
  assert.equal(fundus.ok, true, '多模态病例必须被接受');
  assert.deepEqual(fundus.plan.map((s) => s.tool), [
    'oct-analysis',
    'oct-analysis',
    'octa-analysis',
    'octa-analysis',
    'fundus-analysis',
    'guideline-retrieval',
  ], '眼底可用时必须按 OCT -> OCTA -> 眼底 -> 指南的顺序编排');
  const fundusStep = fundus.plan.find((s) => s.tool === 'fundus-analysis');
  assert.equal(fundusStep.args.visitId, 'v2', '眼底分析必须针对随访访视');
  assert.equal(fundusStep.args.hemorrhage, false, '眼底工具参数必须携带该访视的真实出血测量');
  const fundusLog = assertToolLog(assert, fundus, '眼底病例').find((e) => e.tool === 'fundus-analysis');
  assert.equal(fundusLog.status, 'ok');
  assert.equal(fundusLog.result.hemorrhage, false, '眼底工具输出必须由输入测量驱动');
  const fundusAgg = assertAggregation(assert, fundus, '眼底病例');
  assert.equal(fundusAgg.conservative, false, '存在明确活动证据且不冲突时不应回退到保守动作');
  assert.notEqual(fundusAgg.chosen, stableAgg.chosen, '活动证据变化必须改变聚合建议');
  assert.equal(verdictsById(fundus).get('shorten-interval').verdict, 'support', '持续渗出时缩短间隔必须被判为支持');
  assert.equal(verdictsById(fundus).get('extend-interval').verdict, 'not_supported', '持续渗出时延长期隔必须被判为不支持');

  const noFundus = service.orchestrate({ ...FUNDUS_CASE, caseId: 'acc-nofundus-01', modalityAvailability: { oct: true, octa: true } });
  assert.equal(noFundus.ok, true);
  assert.ok(!noFundus.plan.some((s) => s.tool === 'fundus-analysis'), '模态不可用时不得计划眼底分析');

  // 单访视边界：没有随访就没有纵向比较，不得重复计划随访步骤。
  const single = service.orchestrate({
    caseId: 'acc-single-01',
    visits: [{ visitId: 'v1', fluid: 0, cnvFlow: 0 }],
    modalityAvailability: { oct: true, octa: true, fundus: true },
  });
  assert.equal(single.ok, true);
  assert.equal(single.plan.filter((s) => s.tool === 'oct-analysis').length, 1, '单访视不得重复计划 OCT');
  assert.equal(single.plan.filter((s) => s.tool === 'octa-analysis').length, 1, '单访视不得重复计划 OCTA');
  assert.equal(single.plan.filter((s) => s.tool === 'guideline-retrieval').length, 1);

  // 输入边界：结构非法必须明确拒绝，而不是返回空建议。
  const invalidInputs = [
    null,
    { visits: [] },
    { visits: [{ fluid: 0 }] },
    { visits: [{ visitId: '' }] },
    { visits: [{ visitId: 'v1', fluid: Number.NaN }] },
  ];
  for (const bad of invalidInputs) {
    const rejected = service.orchestrate(bad);
    assert.equal(rejected.ok, false, '非法输入必须被拒绝：' + JSON.stringify(bad));
    assert.ok(Array.isArray(rejected.errors) && rejected.errors.length > 0, '拒绝必须给出可审计错误');
    assert.equal(rejected.recommendation, undefined, '拒绝路径不得输出建议');
    assert.equal(rejected.plan, undefined, '拒绝路径不得计划工具');
  }

  // 确定性：同一输入重复编排必须给出相同建议与调用序列。
  const repeat = service.orchestrate(CONFLICT_CASE);
  assert.deepEqual(repeat.recommendation, conflict.recommendation, '编排必须确定性');
  assert.deepEqual(repeat.toolLog.map((e) => [e.tool, e.status]), conflict.toolLog.map((e) => [e.tool, e.status]));

  // 真实提示组装：必须是异步接口，await 后才能读取 sections/contexts。
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled && typeof assembled === 'object', 'systemPrompt.assemble 必须返回组装结果');
  assert.ok(Array.isArray(assembled.sections), 'assemble 结果必须含 sections 数组');
  assert.ok(Array.isArray(assembled.contexts), 'assemble 结果必须含 contexts 数组');
  const guidance = assembled.contexts.find((c) => /amd-orchestrator/i.test(String(c && c.name)));
  assert.ok(guidance, '提示上下文必须注册 amd-orchestrator 指导段落');
  assert.equal(typeof guidance.text, 'string');
  assert.ok(guidance.text.includes('Prefer conservative actions'), '指导段落必须要求冲突/缺失时优先保守动作');
  assert.ok(guidance.text.includes('amd-orchestrator.analyze'), '指导段落必须指向真实编排入口工具');
}

// ---------------------------------------------------------------------------
// integrationCheck：全新真实 DSH Profile 中的真实 Agent 回合
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration');
  assert.equal(typeof runTask, 'function', 'integrationCheck 必须收到真实 runTask');

  const service = ctx.reflect.get('amd-orchestrator.service');
  assert.ok(service && typeof service.orchestrate === 'function', '真实 Profile 必须注册编排服务');

  const defs = definitionsFor(ctx, null);
  assert.ok(Array.isArray(defs) && defs.length > 0, '真实宿主注册表必须暴露工具定义');
  const names = definitionNames(defs);
  const analyzeName = names.find((n) => /^amd-orchestrator[.:/_-]analyze$/i.test(n));
  assert.ok(analyzeName, '真实宿主注册表必须包含编排入口工具 amd-orchestrator.analyze；实际：' + names.join(','));
  for (const name of PLAN_TOOLS) {
    assert.ok(names.includes(name), `真实宿主注册表必须包含计划工具 ${name}`);
  }
  assertSchemaShape(assert, defs, [analyzeName, ...PLAN_TOOLS], '注册表');
  const analyzeDef = defs.find((d) => d.name === analyzeName);
  assertArgsFit(assert, analyzeDef, { caseContext: CONFLICT_CASE }, '编排入口参数');
  assertArgsFit(assert, analyzeDef, { ...STABLE_CASE }, '编排入口顶层参数');

  // ---- 阶段 1：冲突病例，真实 Agent 回合内由机制决定工具调度 ----
  let agentHandle = null;
  let afterSummary = null;
  const conflictRun = await runTask({
    prompt:
      'AMD 纵向随访病例（JSON）：' +
      JSON.stringify(CONFLICT_CASE) +
      '\n请调用 ' +
      analyzeName +
      ' 执行确定性编排，并依据其聚合结果给出管理建议。',
    responses: [
      { tool: analyzeName, arguments: { caseContext: CONFLICT_CASE } },
      '已依据编排结果给出管理建议。',
    ],
    before(agent) {
      agentHandle = agent;
    },
    after(_agent, result) {
      afterSummary = {
        requests: Array.isArray(result && result.requests) ? result.requests.length : -1,
        events: Array.isArray(result && result.events) ? result.events.length : -1,
      };
    },
  });
  assert.ok(agentHandle, 'before(agent) 必须拿到真实 Agent');
  assert.ok(afterSummary, 'after(agent, result) 必须拿到真实 requests/events');
  assert.ok(afterSummary.requests >= 2, '真实回合必须至少产生两次模型请求（工具调用与结果回写）');
  assert.ok(afterSummary.events > 0, '真实回合必须产生会话事件');
  assert.ok(Array.isArray(conflictRun.requests) && conflictRun.requests.length >= 2, 'runTask 必须返回真实模型请求');
  assert.ok(Array.isArray(conflictRun.events) && conflictRun.events.length > 0, 'runTask 必须返回真实会话事件');

  const conflictEvents = toolEvents(conflictRun.events);
  const conflictCall = conflictEvents.calls.find((c) => c.name === analyzeName);
  assert.ok(conflictCall, '真实 Agent 回合必须发起编排入口工具调用');
  const conflictArgs = callArgsOf(conflictCall);
  assert.ok(conflictArgs && typeof conflictArgs === 'object', '真实工具调用参数必须是对象');
  const visitIds = (Array.isArray(conflictArgs.visits) ? conflictArgs.visits : conflictArgs.caseContext?.visits || []).map((v) => v && v.visitId);
  assert.deepEqual(visitIds, ['v1', 'v2'], '真实工具调用必须携带病例的两个访视');

  const conflictResult = resultFor(conflictEvents, conflictCall);
  assert.ok(conflictResult && conflictResult.content, '编排入口必须产生真实 tool/result');
  assert.equal(conflictResult.isError, false, '编排必须在宿主内正常执行：' + String(conflictResult.content).slice(0, 300));
  const payload = parseJson(conflictResult.content);
  assert.ok(payload && typeof payload === 'object', '编排结果必须是可解析结构：' + String(conflictResult.content).slice(0, 300));
  assert.equal(payload.ok, true, '冲突病例必须在真实宿主内完成编排：' + JSON.stringify(payload.errors || []));
  assert.equal(payload.caseId, CONFLICT_CASE.caseId);

  const plan = Array.isArray(payload.plan) ? payload.plan : [];
  assert.deepEqual(plan.map((s) => s.tool), [
    'oct-analysis',
    'oct-analysis',
    'octa-analysis',
    'octa-analysis',
    'guideline-retrieval',
  ], '真实宿主内计划工具与实际执行顺序必须符合论文流程');
  const octSteps = plan.filter((s) => s.tool === 'oct-analysis');
  assert.deepEqual(octSteps.map((s) => s.args.visitId), ['v1', 'v2'], 'OCT 必须按基线/随访各调用一次');
  assert.deepEqual(octSteps.map((s) => s.args.fluid), [5, 5], 'OCT 调用参数必须携带该访视的真实渗出测量');
  const octaSteps = plan.filter((s) => s.tool === 'octa-analysis');
  assert.deepEqual(octaSteps.map((s) => s.args.cnvFlow), [0, 0], 'OCTA 调用参数必须携带该访视的真实血流测量');
  const guidelineStep = plan[plan.length - 1];
  assert.equal(guidelineStep.tool, 'guideline-retrieval');
  assert.ok(typeof guidelineStep.args.query === 'string' && GUIDELINE_QUERY_RE.test(guidelineStep.args.query), '指南检索必须带可审计查询');

  const log = assertToolLog(assert, payload, '真实冲突回合');
  assert.ok(log.every((e) => e.status === 'ok'), '机制派发的每个工具都必须真实执行成功：' + JSON.stringify(log.map((e) => [e.tool, e.status])));
  assert.equal(log.find((e) => e.tool === 'oct-analysis' && e.args.visitId === 'v1').result.fluid, 5, '计划工具的真实输出必须由输入测量驱动');
  assert.equal(log.find((e) => e.tool === 'octa-analysis' && e.args.visitId === 'v1').result.cnvFlow, 0);
  const guidelineLog = log.find((e) => e.tool === 'guideline-retrieval');
  assert.ok(Array.isArray(guidelineLog.result.passages) && guidelineLog.result.passages.length > 0, '指南工具必须返回检索段落');
  assert.ok(guidelineLog.result.passages.some((p) => GUIDELINE_QUERY_RE.test(String(p))), '指南段落必须与 treat-and-extend 查询相关');

  // 同一 Profile 的真实注册表执行一次计划步骤，证明日志里的数值来自真实工具调度。
  const probeId = 'amd-probe-' + Date.now().toString(36);
  const probe = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: probeId,
        name: 'oct-analysis',
        arguments: JSON.stringify({ visitId: 'v1', fluid: 5 }),
      },
    ],
    signal: new AbortController().signal,
  });
  const probeResult = probe && Array.isArray(probe.results) ? probe.results[0] && probe.results[0].result : null;
  assert.ok(probeResult, '计划使用的工具必须能被真实 ctx.tools.execute 调度');
  assert.equal(probeResult.isError, false, '计划工具独立调度必须成功：' + blockText(probeResult.content).slice(0, 300));
  const probeValue = probeResult.value && typeof probeResult.value === 'object' ? probeResult.value : parseJson(blockText(probeResult.content));
  assert.ok(probeValue && probeValue.fluid === 5, '计划工具的真实输出必须包含输入测量值');

  assert.equal(payload.integrated.conflicts.length, 2, '真实回合内多模态冲突必须被识别');
  assert.equal(payload.integrated.missing.length, 0);
  assert.ok(payload.integrated.findings.every((f) => f.source === 'tool'), '真实回合内证据必须逐条标注来源');
  const conflictAgg = assertAggregation(assert, payload, '真实冲突回合');
  assert.equal(conflictAgg.conservative, true, '真实回合内冲突必须触发保守回退');

  // 机制在真实 Profile 中的服务结果必须与回合内工具结果一致（同一机制，不是文案模板）。
  const serviceConflict = service.orchestrate(CONFLICT_CASE);
  assert.equal(serviceConflict.ok, true);
  assert.deepEqual(serviceConflict.recommendation, payload.recommendation, '回合内的编排结果必须与该 Profile 的真实服务结果一致');

  const conflictTexts = textsOf(conflictRun.requests);
  assert.ok(conflictTexts[0].includes('acc-conflict-01'), '真实用户输入必须进入首个模型请求');
  assert.ok(conflictTexts[0].includes('Prefer conservative actions'), '插件注册的提示上下文必须实际进入模型请求');
  const conflictLast = conflictTexts[conflictTexts.length - 1];
  assert.ok(conflictLast.includes(String(payload.recommendation.recommendation)), '聚合建议必须回写到下一次模型请求');
  assert.ok(conflictLast.includes('Discordant multimodal findings'), '检索到的指南证据必须随工具结果进入模型可见上下文');

  // ---- 阶段 2：稳定病例，不同实际状态必须产生不同调度与建议 ----
  const stableRun = await runTask({
    prompt: 'AMD 纵向随访病例（JSON）：' + JSON.stringify(STABLE_CASE) + '\n请调用 ' + analyzeName + ' 执行确定性编排。',
    responses: [{ tool: analyzeName, arguments: { ...STABLE_CASE } }, '已依据编排结果给出管理建议。'],
  });
  const stableEvents = toolEvents(stableRun.events);
  const stableCall = stableEvents.calls.find((c) => c.name === analyzeName);
  assert.ok(stableCall, '稳定病例同样必须经真实编排入口');
  const stableResult = resultFor(stableEvents, stableCall);
  assert.ok(stableResult && stableResult.content);
  assert.equal(stableResult.isError, false);
  const stablePayload = parseJson(stableResult.content);
  assert.ok(stablePayload && stablePayload.ok === true, '稳定病例必须完成编排：' + String(stableResult.content).slice(0, 300));
  assert.equal(stablePayload.integrated.conflicts.length, 0, '稳定病例不得被误判为冲突');
  assert.equal(stablePayload.integrated.missing.length, 0);
  const stableLog = assertToolLog(assert, stablePayload, '真实稳定回合');
  assert.ok(stableLog.every((e) => e.status === 'ok'));
  assert.equal(stableLog.find((e) => e.tool === 'oct-analysis' && e.args.visitId === 'v1').result.fluid, 0, '显式 0 测量必须被真实工具接受');
  const stableVerdicts = verdictsById(stablePayload);
  assert.equal(stableVerdicts.get('extend-interval').verdict, 'support', '稳定病例的延长期隔必须被判为支持');
  assert.equal(stableVerdicts.get('shorten-interval').verdict, 'not_supported', '稳定病例的缩短间隔必须被判为不支持');
  const stableAgg = assertAggregation(assert, stablePayload, '真实稳定回合');
  assert.equal(stableAgg.conservative, false, '稳定病例不应触发保守回退');
  assert.notEqual(stableAgg.chosen, conflictAgg.chosen, '输入变化必须改变真实回合内的聚合建议');
  const stableTexts = textsOf(stableRun.requests);
  assert.ok(
    stableTexts[stableTexts.length - 1].includes(String(stableAgg.chosen)),
    '稳定病例的聚合建议必须回写到下一次模型请求',
  );

  // ---- 阶段 3：眼底模态可用 -> 计划并执行眼底工具；不可用 -> 不调度 ----
  const fundusRun = await runTask({
    prompt: 'AMD 纵向随访病例（JSON）：' + JSON.stringify(FUNDUS_CASE) + '\n请调用 ' + analyzeName + ' 执行确定性编排。',
    responses: [{ tool: analyzeName, arguments: { ...FUNDUS_CASE } }, '已依据编排结果给出管理建议。'],
  });
  const fundusEvents = toolEvents(fundusRun.events);
  const fundusCall = fundusEvents.calls.find((c) => c.name === analyzeName);
  assert.ok(fundusCall, '多模态病例必须经真实编排入口');
  const fundusResult = resultFor(fundusEvents, fundusCall);
  assert.ok(fundusResult && fundusResult.content);
  assert.equal(fundusResult.isError, false);
  const fundusPayload = parseJson(fundusResult.content);
  assert.ok(fundusPayload && fundusPayload.ok === true, '多模态病例必须完成编排：' + String(fundusResult.content).slice(0, 300));
  assert.deepEqual(fundusPayload.plan.map((s) => s.tool), [
    'oct-analysis',
    'oct-analysis',
    'octa-analysis',
    'octa-analysis',
    'fundus-analysis',
    'guideline-retrieval',
  ], '眼底可用时真实回合必须按 OCT -> OCTA -> 眼底 -> 指南顺序调度');
  const fundusStep = fundusPayload.plan.find((s) => s.tool === 'fundus-analysis');
  assert.equal(fundusStep.args.visitId, 'v2', '眼底分析必须针对随访访视');
  assert.equal(fundusStep.args.hemorrhage, false, '眼底调用参数必须携带真实出血测量');
  const fundusLog = assertToolLog(assert, fundusPayload, '真实眼底回合').find((e) => e.tool === 'fundus-analysis');
  assert.equal(fundusLog.status, 'ok', '眼底工具必须在真实宿主内执行成功');
  assert.equal(fundusLog.result.hemorrhage, false, '眼底工具输出必须由输入测量驱动');
  const fundusAgg = assertAggregation(assert, fundusPayload, '真实眼底回合');
  assert.equal(fundusAgg.conservative, false, '明确活动证据且不冲突时不得回退');
  assert.notEqual(fundusAgg.chosen, stableAgg.chosen, '随访活动性变化必须改变聚合建议');
  assert.equal(verdictsById(fundusPayload).get('shorten-interval').verdict, 'support', '活动性渗出时缩短间隔必须被判为支持');
  assert.equal(verdictsById(fundusPayload).get('extend-interval').verdict, 'not_supported', '活动性渗出时延长期隔必须被判为不支持');

  // ---- 阶段 4：输入边界 -> 校验闸门提前终止，不得派发计划工具 ----
  const invalidArgs = { caseId: 'acc-invalid-01', visits: [] };
  const badRun = await runTask({
    prompt: 'AMD 纵向随访病例（JSON）：' + JSON.stringify(invalidArgs) + '\n请调用 ' + analyzeName + ' 执行确定性编排。',
    responses: [{ tool: analyzeName, arguments: { ...invalidArgs } }, '输入不完整，未生成建议。'],
  });
  const badEvents = toolEvents(badRun.events);
  const badCall = badEvents.calls.find((c) => c.name === analyzeName);
  assert.ok(badCall, '非法输入也必须真实经过编排入口');
  const badResult = resultFor(badEvents, badCall);
  assert.ok(badResult && badResult.content, '非法输入必须产生真实 tool/result');
  assert.equal(badResult.isError, false, '输入校验拒绝应是正常结果而非基础设施故障：' + String(badResult.content).slice(0, 300));
  const badPayload = parseJson(badResult.content);
  assert.ok(badPayload && typeof badPayload === 'object', '拒绝结果必须是可解析结构');
  assert.equal(badPayload.ok, false, '空访视必须被拒绝');
  assert.ok(Array.isArray(badPayload.errors) && badPayload.errors.length > 0, '拒绝必须给出可审计错误');
  assert.equal(badPayload.recommendation, undefined, '拒绝路径不得输出建议');
  assert.equal(badPayload.plan, undefined, '拒绝路径不得计划工具');
  const dispatchedPlanTools = badEvents.calls.filter((c) => PLAN_TOOLS.includes(c.name));
  assert.equal(dispatchedPlanTools.length, 0, '校验失败必须在派发任何影像/指南工具前提前终止');
}