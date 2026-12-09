// LOCKED: false
/**
 * 独立行为验收：OncoAgent 指南感知上下文装配（role = contextMemory）。
 *
 * 论文依据（arXiv 2603.09448v2 第 2.2 节 “System Prompt Strategies”）：系统提示把指南文本编译为
 * 确定性的上下文片段——临床角色、固定计算模板 CTV=(GTV⊕m_ctv)\OARs、PTV=CTV⊕m_ptv、
 * OAR 别名表（多结构别名按分量展开后求并）、可分割结构清单，以及按患者上下文解析的边界值范围。
 *
 * 本文件不导入被测源码、不复制自测、不创建假 ctx：runtimeCheck 通过当前 Profile 已安装插件暴露的
 * 真实 service 与真实 systemPrompt.assemble 取证；integrationCheck 通过真实 Agent 回合，检查该上下文
 * 是否实际进入模型请求，以及配置变化/越界拒绝是否改变（或不得改变）真实提示。
 */

const PREFIX = 'oncoagentCtx';
const SERVICE = 'oncoagentCtxService';

function count(haystack, needle) {
  if (typeof haystack !== 'string' || needle === '') return 0;
  let n = 0;
  let at = 0;
  for (;;) {
    const i = haystack.indexOf(needle, at);
    if (i === -1) return n;
    n += 1;
    at = i + needle.length;
  }
}

function ownText(assembled) {
  const sections = (assembled && assembled.sections) || [];
  const contexts = (assembled && assembled.contexts) || [];
  const ownSections = sections.filter((s) => s && typeof s.name === 'string' && s.name.startsWith(PREFIX));
  const ownContexts = contexts.filter((c) => c && typeof c.name === 'string' && c.name.startsWith(PREFIX));
  return [...ownSections.map((s) => s.text || ''), ...ownContexts.map((c) => c.text || '')].join('\n');
}

function evidenceLine(text, needle) {
  const lines = String(text || '').split(/\r?\n/);
  for (const raw of lines) {
    if (raw.includes(needle)) return raw.trim().replace(/\s+/g, ' ');
  }
  return '';
}

function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && typeof b === 'object' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

function modelText(request) {
  const messages = (request && request.messages) || [];
  return messages.map(messageText).join('\n');
}

/** 当前请求中“最近一次”由插件贡献的上下文正文；避免把跨轮历史重复误判为重复注入。 */
function currentContextText(request) {
  const messages = (request && request.messages) || [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const t = messageText(messages[i]);
    if (t.includes('Mandatory templates:') || t.includes('Resolved margins:')) return t;
  }
  return '';
}

function eventText(event) {
  if (!event || !event.data) return '';
  const body = event.type === 'user/message'
    ? event.data.content
    : event.type === 'assistant/message'
      ? event.data.message && event.data.message.content
      : undefined;
  if (typeof body === 'string') return body;
  if (Array.isArray(body)) {
    return body
      .filter((b) => b && typeof b === 'object' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

function configFor(token, suffix, patientContext) {
  return {
    role: `role-${token}-${suffix}`,
    templates: [
      { id: 'ctv', expression: 'CTV = (GTV + m_ctv) \\ OARs', description: 'per-direction CTV base minus OAR union' },
      { id: 'ptv', expression: 'PTV = CTV + m_ptv', description: 'PTV from resolved CTV margin' },
    ],
    aliases: { Lung: ['Lung_L', 'Lung_R'], 'VB whole': 'VB_whole' },
    segmentableStructures: ['Lung_L', 'Lung_R', 'Heart'],
    margins: { m_ctv: '5-10 mm' },
    patientContext,
  };
}

/**
 * 独立检查：真实 Profile 中已安装插件的 section / 动态 context / service 行为。
 * 逐项覆盖：模板编译、别名展开、边界值确定性解析与越界拒绝、提示去重与确定性、拒绝后状态不被污染。
 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt service required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'real host reflection layer required');

  const token = `ctxchk${Math.random().toString(36).slice(2, 10)}`;

  // 1) 已注册的带前缀 section 与动态 context 必须出现在真实组装结果中。
  const base = await ctx.systemPrompt.assemble({});
  assert.ok(
    ((base && base.sections) || []).some((s) => s.name === `${PREFIX}.static`),
    `assembled prompt must contain the registered section ${PREFIX}.static`,
  );
  assert.ok(
    ((base && base.contexts) || []).some((c) => c.name === `${PREFIX}.dynamic`),
    `assembled prompt must contain the registered dynamic context ${PREFIX}.dynamic`,
  );
  const baseText = ownText(base);
  assert.match(baseText, /\[ctv\] CTV = \(GTV \+ m_ctv\) \\ OARs/, 'default CTV template must be compiled into the prompt');
  assert.match(baseText, /\[ptv\] PTV = CTV \+ m_ptv/, 'default PTV template must be compiled into the prompt');

  // 2) 真实 service 必须由插件注册到宿主注册表。
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.update === 'function', `plugin must register ${SERVICE}.update() on the host registry`);

  // 3) 结构化配置 → 提示文本；下限偏好 'low' 解析为 5 mm。
  svc.update(configFor(token, 'low', { physicianPreference: 'low' }));
  const lowText = ownText(await ctx.systemPrompt.assemble({}));
  assert.ok(
    evidenceLine(lowText, 'Role:').includes(`Role: role-${token}-low`),
    `assembled prompt must carry the configured domain role; got: ${evidenceLine(lowText, 'Role:')}`,
  );
  assert.ok(
    evidenceLine(lowText, 'Lung ->').includes('Lung -> Lung_L, Lung_R (apply per component, then union)'),
    'multi-structure alias must expand per component and require a union',
  );
  assert.ok(
    !/VB whole -> VB_whole \(apply per component/.test(lowText),
    'single-target alias must not be annotated as multi-component',
  );
  assert.ok(
    evidenceLine(lowText, 'Segmentable structures:').includes('Segmentable structures: Lung_L, Lung_R, Heart'),
    'segmentable structure list must be compiled into the prompt',
  );
  assert.ok(
    evidenceLine(lowText, 'm_ctv =').includes('m_ctv = 5 mm (source: physicianPreference:low)'),
    `range must resolve to the low bound; got: ${evidenceLine(lowText, 'm_ctv =')}`,
  );
  assert.ok(
    evidenceLine(lowText, '—').includes('per-direction CTV base minus OAR union'),
    'template description must be rendered with its expression',
  );

  // 4) 组装确定性 + 去重：同一配置连续组装两次结果一致，且新配置只注入一次。
  const lowAgain = ownText(await ctx.systemPrompt.assemble({}));
  assert.equal(lowAgain, lowText, 'assembly must be deterministic for an unchanged configuration');
  assert.equal(count(lowAgain, `role-${token}-low`), 1, 'a configuration must be injected exactly once');

  // 5) 输入变化 → 提示变化：'high' 取上界。
  svc.update(configFor(token, 'high', { physicianPreference: 'high' }));
  const highText = ownText(await ctx.systemPrompt.assemble({}));
  assert.ok(
    evidenceLine(highText, 'm_ctv =').includes('m_ctv = 10 mm (source: physicianPreference:high)'),
    `high preference must select the upper bound; got: ${evidenceLine(highText, 'm_ctv =')}`,
  );
  assert.ok(!highText.includes(`role-${token}-low`), 'a new configuration must replace the previous prompt text');

  // 6) 数值偏好含上下边界（端点必须可接受）。
  svc.update({ role: `role-${token}-numhigh`, margins: { m_ctv: '5-10 mm' }, patientContext: { physicianPreference: 10 } });
  assert.ok(
    evidenceLine(ownText(await ctx.systemPrompt.assemble({})), 'm_ctv =').includes('m_ctv = 10 mm (source: physicianPreference:number)'),
    'numeric preference at the range maximum must be accepted verbatim',
  );
  svc.update({ role: `role-${token}-numlow`, margins: { m_ctv: '5-10 mm' }, patientContext: { physicianPreference: 5 } });
  assert.ok(
    evidenceLine(ownText(await ctx.systemPrompt.assemble({})), 'm_ctv =').includes('m_ctv = 5 mm (source: physicianPreference:number)'),
    'numeric preference at the range minimum must be accepted verbatim',
  );

  // 7) 剂量级线性插值（含 clamp）与无上下文时的中点兜底。
  svc.update({ role: `role-${token}-dose`, margins: { m: '0-10 mm' }, patientContext: { doseLevel: 25 } });
  assert.ok(
    evidenceLine(ownText(await ctx.systemPrompt.assemble({})), 'm =').includes('m = 2.5 mm (source: doseLevel)'),
    'dose level must interpolate deterministically inside the range',
  );
  assert.equal(svc.resolveMargin('0-10 mm').value, 2.5, 'service-level margin resolution must match the injected text');
  svc.update({ role: `role-${token}-dosecap`, margins: { m: '0-10 mm' }, patientContext: { doseLevel: 200 } });
  assert.ok(
    evidenceLine(ownText(await ctx.systemPrompt.assemble({})), 'm =').includes('m = 10 mm (source: doseLevel)'),
    'out-of-scale dose level must clamp, not overflow',
  );
  svc.update({ role: `role-${token}-mid`, margins: { m: '0-10 mm' }, patientContext: {} });
  assert.ok(
    evidenceLine(ownText(await ctx.systemPrompt.assemble({})), 'm =').includes('m = 5 mm (source: midpoint)'),
    'missing patient context must fall back to the documented midpoint rule',
  );

  // 8) 别名与边界值经 service 解析：多结构展开、大小写/空格不敏感、未命中不抛错。
  svc.update({
    role: `role-${token}-alias`,
    aliases: { Lung: ['Lung_L', 'Lung_R'], Heart: 'Heart' },
    margins: { m_ctv: '5-10 mm' },
    patientContext: { physicianPreference: 'high' },
  });
  const multi = svc.resolveAlias(' lung ');
  assert.equal(multi.matched, true, 'alias lookup must be case/space insensitive');
  assert.equal(multi.canonical, 'Lung');
  assert.equal(JSON.stringify(multi.targets), JSON.stringify(['Lung_L', 'Lung_R']));
  assert.equal(multi.multi, true, 'multi-structure alias must be reported as multi');
  const single = svc.resolveAlias('HEART');
  assert.equal(single.matched, true);
  assert.equal(single.multi, false);
  assert.equal(JSON.stringify(single.targets), JSON.stringify(['Heart']));
  const miss = svc.resolveAlias('Spleen');
  assert.equal(miss.matched, false, 'unknown guideline term must not be silently mapped');
  assert.equal(JSON.stringify(miss.targets), JSON.stringify([]));
  assert.equal(svc.resolveMargin('5-10 mm').value, 10, 'service margin resolution must use the configured patient context');

  // 9) 反例：越界/非法配置必须被拒绝，且不得污染已注入的提示。
  const good = ownText(await ctx.systemPrompt.assemble({}));
  const reject = (nextConfig) => {
    try {
      svc.update(nextConfig);
      return null;
    } catch (error) {
      return String((error && error.message) || error);
    }
  };
  const outside = reject({ role: `role-${token}-bad`, margins: { m_ctv: '5-10 mm' }, patientContext: { physicianPreference: 20 } });
  assert.ok(outside && /outside/.test(outside), `out-of-range physician preference must be rejected; got: ${outside}`);
  const unparsable = reject({ role: `role-${token}-bad`, margins: { m_ctv: 'five to ten mm' }, patientContext: {} });
  assert.ok(unparsable && /cannot parse/.test(unparsable), `unparsable range must be rejected; got: ${unparsable}`);
  const inverted = reject({ role: `role-${token}-bad`, margins: { m_ctv: { min: 10, max: 5 } }, patientContext: {} });
  assert.ok(inverted && /must not exceed/.test(inverted), `inverted range must be rejected; got: ${inverted}`);
  assert.equal(
    ownText(await ctx.systemPrompt.assemble({})),
    good,
    'a rejected configuration must not change the injected prompt',
  );

  // 10) 拒绝后仍可恢复：合法配置再次生效。
  svc.update({ role: `role-${token}-final`, margins: { m: '2-4 mm' }, patientContext: {} });
  assert.ok(
    evidenceLine(ownText(await ctx.systemPrompt.assemble({})), 'm =').includes('m = 3 mm (source: midpoint)'),
    'service must keep working after a rejected configuration',
  );
}

/**
 * 集成检查：在另一个全新真实 DSH Profile 中完成真实 Agent 回合。
 * 断言该上下文实际进入模型请求，且配置变化/越界拒绝真实改变（或不得改变）模型可见正文。
 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the integration harness');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt service required');

  const base = await ctx.systemPrompt.assemble({});
  assert.ok(
    ((base && base.sections) || []).some((s) => s.name === `${PREFIX}.static`),
    'plugin must be loaded in the fresh profile and register its prefixed section',
  );

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.update === 'function', `${SERVICE} must be registered in the fresh profile`);

  const token = `itgchk${Math.random().toString(36).slice(2, 10)}`;
  const observed = [];

  // 阶段 1：真实 Agent 回合；before() 通过真实 service 设定 high 偏好配置。
  const r1 = await runTask({
    prompt: 'Read the assembled guideline context and report the CTV margin you will use for this case.',
    responses: ['I will use the CTV margin stated in the assembled guideline context.'],
    before: () => {
      svc.update(configFor(token, 'high', { physicianPreference: 'high' }));
    },
    after: (agent, { requests, events } = {}) => {
      const userText = ((events || [])
        .filter((e) => e && e.type === 'user/message')
        .map(eventText)).join('\n');
      observed.push({
        requestCount: (requests || []).length,
        contextText: currentContextText((requests || [])[0]),
        eventCount: (events || []).length,
        userText,
      });
    },
  });
  assert.equal(observed.length, 1, 'after() must observe the real task result');
  assert.ok(observed[0].requestCount >= 1, 'the real agent turn must issue at least one model request');
  assert.ok(
    observed[0].contextText.includes(`role-${token}-high`),
    'the service-configured context must be visible in the actual model request',
  );
  assert.equal(
    count(observed[0].contextText, `role-${token}-high`),
    1,
    'the context must be injected exactly once into the model-visible text',
  );
  assert.ok(
    evidenceLine(observed[0].contextText, 'm_ctv =').includes('m_ctv = 10 mm'),
    `the resolved high-preference margin must reach the model; got: ${evidenceLine(observed[0].contextText, 'm_ctv =')}`,
  );
  assert.ok(
    evidenceLine(observed[0].contextText, 'Lung ->').includes('Lung_L, Lung_R'),
    'the expanded alias map must reach the model',
  );
  assert.ok(
    observed[0].userText.includes('Read the assembled guideline context'),
    'the real user turn must be persisted as a user/message event',
  );
  assert.ok(observed[0].eventCount > 0, 'the real session must record events');
  assert.ok(Array.isArray(r1.requests) && r1.requests.length >= 1, 'runTask must return the real model requests');

  // 阶段 2：配置变化必须替换模型可见的上下文，而不是堆叠旧配置。
  const r2 = await runTask({
    prompt: 'Report the margin for the low-preference protocol now in context.',
    responses: ['Using the low-preference margin from the assembled context.'],
    before: () => {
      svc.update(configFor(token, 'low', { physicianPreference: 'low' }));
    },
  });
  const assembled2 = ownText(await ctx.systemPrompt.assemble({}));
  assert.ok(assembled2.includes(`role-${token}-low`), 're-registered context must reflect the new configuration');
  const ctx2 = currentContextText(r2.requests[0]);
  assert.ok(ctx2.includes(`role-${token}-low`), 'the new configuration must reach the next real model request');
  assert.ok(!ctx2.includes(`role-${token}-high`), 'the superseded configuration must not remain in the injected context');
  assert.equal(count(ctx2, `role-${token}-low`), 1, 'the updated context must still be injected exactly once');
  assert.ok(
    evidenceLine(ctx2, 'm_ctv =').includes('m_ctv = 5 mm'),
    `the low-preference margin must reach the model; got: ${evidenceLine(ctx2, 'm_ctv =')}`,
  );

  // 阶段 3：越界配置必须在回合前被拒绝，且不得改变模型可见上下文。
  const phase3 = {};
  let rejection = null;
  const r3 = await runTask({
    prompt: 'Apply the guideline margin after the rejected out-of-range preference.',
    responses: ['Keeping the previously accepted margin.'],
    before: () => {
      try {
        svc.update(configFor(token, 'bad', { physicianPreference: 30 }));
        rejection = 'accepted';
      } catch (error) {
        rejection = String((error && error.message) || error);
      }
    },
    after: (agent, { requests } = {}) => {
      const text = currentContextText((requests || [])[0]);
      phase3.markerLow = count(text, `role-${token}-low`);
      phase3.markerBad = count(text, `role-${token}-bad`);
      phase3.marginLine = evidenceLine(text, 'm_ctv =');
    },
  });
  assert.ok(/outside/.test(String(rejection)), `out-of-range preference must be rejected before the turn; got: ${rejection}`);
  assert.equal(phase3.markerBad, 0, 'a rejected configuration must not reach the model-visible context');
  assert.equal(phase3.markerLow, 1, 'the previously accepted context must stay intact in the model request');
  assert.ok(
    phase3.marginLine.includes('m_ctv = 5 mm'),
    `the accepted margin must remain effective after rejection; got: ${phase3.marginLine}`,
  );
  assert.ok(Array.isArray(r3.requests) && r3.requests.length >= 1, 'the rejected-config turn must still run a real request');
}