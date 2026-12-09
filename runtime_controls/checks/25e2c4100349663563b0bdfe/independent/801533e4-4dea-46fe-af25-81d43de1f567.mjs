// LOCKED: false
/**
 * 独立验收（DeepRoot KG 上下文记忆，role=contextMemory）。
 *
 * 约束：不导入插件源码、不复用 tests.mjs、不构造假 ctx、不发外部模型请求。
 * 全部行为都通过传入的真实宿主服务（systemPrompt / 反射服务）与插件自己注册的
 * 真实服务观察。
 *
 * 本 Entry 声明的核心机制，逐项对应：
 *  M1 类型化图长期记忆：六类节点 / 七类边（证据类型标签、T1–T4 层级先验、
 *     来源库溯源字段、原始外部分数）。
 *  M2 按查询组装的结构化上下文块：claim、Pass-1 确定性信号（桶分布/闭环计数/
 *     最高桶分数）、top-K 机制链、靶点泛化度、来源级靶点汇聚、同源兄弟裁决。
 *  M3 路径排序：B(p)=min T(ei) 为主键，S(p)=∏c(ei) 为桶内次序。
 *  M4 通过 ctx.systemPrompt.context 注册带唯一前缀的动态上下文，每次 assemble
 *     按当前记忆状态重新渲染。
 */

const HEADER = '## DeepRoot KG memory context';
const SERVICE_NAME = 'deeprootKgMemoryService';
const NAME_RE = /deeproot/i;

function occ(hay, needle) {
  let n = 0;
  let i = 0;
  for (;;) {
    const at = hay.indexOf(needle, i);
    if (at === -1) return n;
    n += 1;
    i = at + needle.length;
  }
}

function newTag(prefix) {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`;
}

function deeprootContexts(assembly) {
  const list = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
  return list.filter((c) => c && typeof c.name === 'string' && NAME_RE.test(c.name));
}

function chainScore(text, compound) {
  const line = text.split('\n').find((l) => l.includes(`- ${compound} ->`));
  if (!line) return null;
  const m = /score=([0-9]+(?:\.[0-9]+)?)/.exec(line);
  return m ? Number(m[1]) : null;
}

/** 只读所选请求 messages[].content 中的文本块，不递归收集对象字符串。 */
function requestText(request) {
  const out = [];
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      out.push(content);
      continue;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
      }
    }
  }
  return out.join('\n');
}

/* ------------------------------------------------------------------ */
/* 探针图：全部经真实 store 写入，六类节点、七类边都实际用到。          */
/* ------------------------------------------------------------------ */
function buildProbe(store, tag) {
  const id = (k) => `kgp:${tag}:${k}`;
  const N = {
    source: `ProbeSource-${tag}`,
    malady1: `probe-malady-one-${tag}`,
    malady2: `probe-malady-two-${tag}`,
    disease1: `ProbeDiseaseOne-${tag}`,
    disease2: `ProbeDiseaseTwo-${tag}`,
    compoundA: `probeCompoundA-${tag}`,
    compoundB: `probeCompoundB-${tag}`,
    compoundC: `probeCompoundC-${tag}`,
    target1: `PROBETARGET1-${tag}`,
    target2: `PROBETARGET2-${tag}`,
    generic: `PROBEGENERIC-${tag}`,
    prep: `probe-decoction-${tag}`,
    span: `span-${tag}`,
  };

  // 六类节点
  store.addNode({ id: id('S'), type: 'Source', name: N.source, props: { aliases: [`alias-${tag}`] } });
  store.addNode({ id: id('M1'), type: 'TraditionalMalady', name: N.malady1, props: { description: `desc-${tag}` } });
  store.addNode({ id: id('M2'), type: 'TraditionalMalady', name: N.malady2 });
  store.addNode({ id: id('D1'), type: 'ModernDisease', name: N.disease1 });
  store.addNode({ id: id('D2'), type: 'ModernDisease', name: N.disease2 });
  store.addNode({ id: id('C1'), type: 'ChemicalCompound', name: N.compoundA });
  store.addNode({ id: id('C2'), type: 'ChemicalCompound', name: N.compoundB });
  store.addNode({ id: id('C3'), type: 'ChemicalCompound', name: N.compoundC });
  store.addNode({ id: id('T1'), type: 'BiologicalTarget', name: N.target1 });
  store.addNode({ id: id('T2'), type: 'BiologicalTarget', name: N.target2 });
  store.addNode({ id: id('TG'), type: 'BiologicalTarget', name: N.generic });
  store.addNode({ id: id('P1'), type: 'PreparationMethod', name: N.prep });
  for (let i = 0; i < 50; i += 1) {
    store.addNode({ id: id(`DP${i}`), type: 'ModernDisease', name: `probe-generic-disease-${tag}-${i}` });
  }

  // 七类边。前若干条只用 evidenceType（验证层级先验/默认先验），
  // 另有一条显式覆盖置信度但保留 T4 层级（验证先验与原始分数相互独立）。
  store.addEdge({ type: 'TREATS_TRADITIONALLY', from: id('S'), to: id('M1'), evidenceType: 'icd10 exact', rawScores: { evidenceSpan: N.span } });
  store.addEdge({ type: 'TREATS_TRADITIONALLY', from: id('S'), to: id('M2'), evidenceType: 'syndrome component' });
  store.addEdge({ type: 'MAPS_TO', from: id('M1'), to: id('D1'), evidenceType: 'icd10 exact', rawScores: { role: 'primary', rationale: `rationale-${tag}` } });
  store.addEdge({ type: 'PREPARED_AS', from: id('S'), to: id('P1'), tier: 'T2', confidence: 0.65 });
  store.addEdge({ type: 'IS_EXTRACTED_FROM', from: id('S'), to: id('C1'), evidenceType: 'coconut organism canonical', provenance: { db: 'COCONUT' }, rawScores: { npLikeness: 3.5 } });
  store.addEdge({ type: 'IS_EXTRACTED_FROM', from: id('S'), to: id('C2'), evidenceType: 'coconut organism alias' });
  store.addEdge({ type: 'IS_EXTRACTED_FROM', from: id('S'), to: id('C3'), evidenceType: 'pubchem chemical formula', confidence: 0.95, provenance: { db: 'PubChem' }, rawScores: { pubchemCid: 10112 } });
  store.addEdge({ type: 'TARGETS', from: id('C1'), to: id('T1'), evidenceType: 'chembl mechanism', rawScores: { assayId: 'ASSAY-1' } });
  store.addEdge({ type: 'TARGETS', from: id('C2'), to: id('T1'), evidenceType: 'chembl activity weak' });
  store.addEdge({ type: 'TARGETS', from: id('C3'), to: id('T2'), evidenceType: 'chembl mechanism' });
  store.addEdge({ type: 'TARGETS', from: id('C3'), to: id('TG'), evidenceType: 'chembl activity moderate' });
  store.addEdge({ type: 'RELATES_TO', from: id('T1'), to: id('D1'), evidenceType: 'ot association moderate', rawScores: { otOverall: 0.55 } });
  store.addEdge({ type: 'RELATES_TO', from: id('T2'), to: id('D1'), evidenceType: 'ot association strong', rawScores: { otOverall: 0.82 } });
  for (let i = 0; i < 50; i += 1) {
    store.addEdge({ type: 'RELATES_TO', from: id('TG'), to: id(`DP${i}`), evidenceType: 'ot association weak' });
  }
  store.addEdge({ type: 'KNOWN_TREATS', from: id('C1'), to: id('D2'), evidenceType: 'clinical phase 3', rawScores: { clinicalPhase: 3 } });

  return { id, N };
}

/* ------------------------------------------------------------------ */
/* 真实 Profile 内的运行时检查                                          */
/* ------------------------------------------------------------------ */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(ctx && ctx.systemPrompt, 'real ctx.systemPrompt is required');
  assert.equal(typeof ctx.systemPrompt.context, 'function');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function');

  // ---- A. 注册契约（M4）：带唯一前缀的动态上下文，且声明前就渲染出非空文本 ----
  const boot = await ctx.systemPrompt.assemble({});
  const bootContexts = deeprootContexts(boot);
  assert.equal(
    bootContexts.length,
    1,
    `exactly one deeproot-prefixed context must be registered, saw: ${bootContexts.map((c) => c.name).join(' | ') || 'none'}`,
  );
  assert.ok(bootContexts[0].text.trim().length > 0, 'context provider must render non-empty text');
  assert.ok(
    occ(bootContexts[0].text, HEADER) <= 1,
    'a single context contribution must not repeat its own render header',
  );

  // ---- B. 真实服务（M1）：类型化图 store 必须由插件自己提供 ----
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, `plugin must provide "${SERVICE_NAME}" through the real reflection service`);
  assert.ok(
    svc.store && typeof svc.store.addNode === 'function' && typeof svc.store.addEdge === 'function',
    'service must expose the typed graph store',
  );
  assert.equal(typeof svc.setFocus, 'function');
  assert.equal(typeof svc.assembleContext, 'function');

  const { id, N } = buildProbe(svc.store, newTag('rv'));

  // M1：边记录上的证据标签 / 层级先验 / 溯源字段 / 原始外部分数。
  const extA = svc.store.outEdges(id('S'), 'IS_EXTRACTED_FROM').find((e) => e.to === id('C1'));
  assert.ok(extA, 'IS_EXTRACTED_FROM edge must be stored');
  assert.equal(extA.evidenceType, 'coconut organism canonical');
  assert.equal(extA.tier, 'T1', 'evidence type must resolve to its T1 tier prior');
  assert.equal(extA.confidence, 0.75, 'flat prior confidence must be applied');
  assert.equal(extA.provenance.db, 'COCONUT', 'provenance field must be preserved');
  assert.equal(extA.rawScores.npLikeness, 3.5, 'raw external score must be preserved');

  const extC = svc.store.outEdges(id('S'), 'IS_EXTRACTED_FROM').find((e) => e.to === id('C3'));
  assert.ok(extC);
  assert.equal(extC.tier, 'T4', 'pubchem formula stays on the T4 tier');
  assert.equal(extC.confidence, 0.95, 'explicit confidence may differ from the flat prior');
  assert.equal(svc.store.getNode(id('S')).type, 'Source');

  // 拒绝路径：未知节点类型 / 缺失端点 / 无法解析层级的边都不落库。
  assert.throws(() => svc.store.addNode({ type: 'BogusType', name: 'x' }), /unknown node type/);
  assert.throws(
    () => svc.store.addEdge({ type: 'TARGETS', from: id('S'), to: `kgp:missing:${id('S')}`, evidenceType: 'chembl mechanism' }),
    /not found/,
  );
  assert.throws(
    () => svc.store.addEdge({ type: 'PREPARED_AS', from: id('S'), to: id('P1'), evidenceType: 'unmapped evidence' }),
    /tier/,
  );
  assert.equal(svc.store.outEdges(id('S'), 'PREPARED_AS').length, 1, 'rejected edge must not be partially written');

  // ---- C. 组装（M2）与排序（M3）----
  // 期望（按论文 B(p)=min T, S(p)=∏c 手算）：
  //   A: ext T1 .75 × TARGETS T1 .95 × RELATES_TO T2 .70 = 0.49875  -> 桶 T2
  //   C: ext T4 .95 × TARGETS T1 .95 × RELATES_TO T1 .85 = 0.767125 -> 桶 T4
  //   B: ext T2 .55 × TARGETS T4 .40 × RELATES_TO T2 .70 = 0.154    -> 桶 T4
  // 桶为主键 => A 必须排在分数更高的 C 之前；同桶内 C 必须排在 B 之前。
  svc.setFocus({ sourceId: id('S'), maladyId: id('M1'), diseaseId: id('D1'), topK: 5 });
  const focused = deeprootContexts(await ctx.systemPrompt.assemble({}));
  assert.equal(focused.length, 1, 'focus update must not register a second context');
  const text = focused[0].text;

  assert.ok(text.includes(`claim: source=${N.source} malady=${N.malady1} disease=${N.disease1}`), 'claim identity must be assembled');
  assert.ok(text.includes(`evidence_span: ${N.span}`), 'evidence span from the TREATS edge must reach the block');
  assert.ok(text.includes('pass1: loop_closures=3'), `expected three loop-closing chains, got: ${text.split('\n').find((l) => l.startsWith('pass1:')) || 'no pass1 line'}`);
  assert.ok(text.includes('buckets=T1:0,T2:1,T3:0,T4:2'), 'bucket distribution must count chains per weakest-link tier');
  assert.ok(text.includes('top_bucket=T2'), 'top bucket must be the best-ranked chain bucket');

  const chainA = text.includes(`- ${N.compoundA} -> ${N.target1} -> ${N.disease1}`);
  const chainB = text.includes(`- ${N.compoundB} -> ${N.target1} -> ${N.disease1}`);
  const chainC = text.includes(`- ${N.compoundC} -> ${N.target2} -> ${N.disease1}`);
  assert.ok(chainA && chainB && chainC, 'top-K mechanistic chains must be rendered');
  assert.ok(text.includes(`[bucket=T2 score=`), 'chain lines must carry their weakest-link bucket and score');

  const iA = text.indexOf(`- ${N.compoundA} ->`);
  const iB = text.indexOf(`- ${N.compoundB} ->`);
  const iC = text.indexOf(`- ${N.compoundC} ->`);
  assert.ok(iA < iC && iC < iB, `bucket must be the primary sort key (got order A=${iA} C=${iC} B=${iB})`);
  const sA = chainScore(text, N.compoundA);
  const sC = chainScore(text, N.compoundC);
  assert.ok(typeof sA === 'number' && typeof sC === 'number', 'chain scores must be numeric');
  assert.ok(sC > sA, `inversion case must hold: S(C)=${sC} > S(A)=${sA}`);
  // 渲染保留 4 位小数，故容差取 1e-4（4 位四舍五入的最大误差为 5e-5）。
  assert.ok(Math.abs(sC - 0.767125) < 1e-4, `S(C) must equal the multiplicative product 0.767125, got ${sC}`);
  assert.ok(Math.abs(sA - 0.49875) < 1e-4, `S(A) must equal the multiplicative product 0.49875, got ${sA}`);
  const sB = chainScore(text, N.compoundB);
  assert.ok(Math.abs(sB - 0.154) < 1e-4, `S(B) must equal 0.154, got ${sB}`);

  // 汇聚 / 泛化 / 兄弟裁决
  assert.ok(text.includes(`source_target_convergence: ${N.target1}(2)`), 'source-level target convergence (two compounds on one target) must be assembled');
  const genericLine = text.split('\n').find((l) => l.startsWith('generic_targets:')) || '';
  assert.ok(genericLine.includes(`${N.generic}(50)`), `target genericity at the >=50 disease threshold must be flagged, got: ${genericLine || 'no generic_targets line'}`);
  assert.ok(!genericLine.includes(N.target1), 'a single-disease target must not be reported as generic');
  assert.ok(text.includes(`sibling_claims: ${N.malady2}[T2]`), 'sibling verdicts for other claims on the same source must be assembled');

  // ---- D. 边界：无闭环的疾病 -> 零闭环而不是崩溃 ----
  svc.setFocus({ diseaseId: id('D2') });
  const noLoop = deeprootContexts(await ctx.systemPrompt.assemble({}));
  assert.equal(noLoop.length, 1);
  assert.ok(noLoop[0].text.includes(`disease=${N.disease2}`), 'focus switch must be picked up by the next assembly');
  assert.ok(noLoop[0].text.includes('loop_closures=0'), 'a disease without a closing chain must report zero closures');
  assert.ok(noLoop[0].text.includes('top_chains: none'), 'no closing chain must be reported explicitly');

  // ---- E. 边界：topK 截断按排序后的名次截取 ----
  svc.setFocus({ diseaseId: id('D1'), topK: 2 });
  const truncated = deeprootContexts(await ctx.systemPrompt.assemble({}));
  assert.equal(truncated.length, 1);
  assert.ok(truncated[0].text.includes(`- ${N.compoundA} ->`), 'top-2 must keep the best chain');
  assert.ok(!truncated[0].text.includes(`- ${N.compoundB} ->`), 'top-2 must drop the worst chain after sorting');

  // ---- F. 动态重渲染（M4）：记忆内容变化必须立即出现在下一次 assemble ----
  svc.setFocus({ topK: 5 });
  svc.store.addEdge({ type: 'TARGETS', from: id('C2'), to: id('T2'), evidenceType: 'chembl mechanism' });
  // 新路径 B': ext T2 .55 × TARGETS T1 .95 × RELATES_TO T1 .85 = 0.444125 -> 桶 T2
  const after = deeprootContexts(await ctx.systemPrompt.assemble({}));
  assert.equal(after.length, 1, 'memory update must not re-register the context');
  const updated = after[0].text;
  assert.ok(updated.includes(`- ${N.compoundB} -> ${N.target2} -> ${N.disease1}`), 'newly added memory edge must appear without re-registration');
  assert.ok(updated.includes('pass1: loop_closures=4'), 'closure count must reflect the new edge');
  assert.ok(updated.includes('buckets=T1:0,T2:2,T3:0,T4:2'), 'bucket distribution must reflect the new edge');
  const iB2 = updated.indexOf(`- ${N.compoundB} -> ${N.target2} ->`);
  const iC2 = updated.indexOf(`- ${N.compoundC} ->`);
  assert.ok(iB2 < iC2, 'the new T2-bucket path must outrank the higher-scoring T4 path');

  return { ok: true, entryId: entryId || null, mechanisms: ['M1 typed graph', 'M2 assembled block', 'M3 bucket-first ranking', 'M4 dynamic render'] };
}

/* ------------------------------------------------------------------ */
/* 全新 Profile 内的集成检查：真实 Agent 回合                           */
/* ------------------------------------------------------------------ */
function buildIntegrationProbe(store, tag) {
  const id = (k) => `kgp:${tag}:${k}`;
  const N = {
    source: `IntSource-${tag}`,
    malady: `IntMalady-${tag}`,
    disease: `IntDisease-${tag}`,
    compoundA: `IntCompoundA-${tag}`,
    compoundB: `IntCompoundB-${tag}`,
    target: `INTTARGET-${tag}`,
  };
  store.addNode({ id: id('S'), type: 'Source', name: N.source });
  store.addNode({ id: id('M'), type: 'TraditionalMalady', name: N.malady, props: { description: `int-desc-${tag}` } });
  store.addNode({ id: id('D'), type: 'ModernDisease', name: N.disease });
  store.addNode({ id: id('C1'), type: 'ChemicalCompound', name: N.compoundA });
  store.addNode({ id: id('C2'), type: 'ChemicalCompound', name: N.compoundB });
  store.addNode({ id: id('T'), type: 'BiologicalTarget', name: N.target });
  store.addEdge({ type: 'TREATS_TRADITIONALLY', from: id('S'), to: id('M'), evidenceType: 'icd10 exact', rawScores: { evidenceSpan: `int-span-${tag}` } });
  store.addEdge({ type: 'MAPS_TO', from: id('M'), to: id('D'), evidenceType: 'icd10 exact', rawScores: { role: 'primary' } });
  store.addEdge({ type: 'IS_EXTRACTED_FROM', from: id('S'), to: id('C1'), evidenceType: 'coconut organism canonical' });
  store.addEdge({ type: 'TARGETS', from: id('C1'), to: id('T'), evidenceType: 'chembl mechanism' });
  store.addEdge({ type: 'RELATES_TO', from: id('T'), to: id('D'), evidenceType: 'ot association strong' });
  return { id, N };
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function');

  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, `plugin must provide "${SERVICE_NAME}" in a fresh profile`);
  assert.ok(svc.store && typeof svc.store.addEdge === 'function', 'service must expose the typed graph store');

  const tag = newTag('it');
  const { id, N } = buildIntegrationProbe(svc.store, tag);

  // 阶段 1：把记忆设为「有一条闭环链」并让真实 Agent 跑一个回合。
  svc.setFocus({ sourceId: id('S'), maladyId: id('M'), diseaseId: id('D'), topK: 3 });
  const assembled = deeprootContexts(await ctx.systemPrompt.assemble({}));
  assert.equal(assembled.length, 1, 'exactly one deeproot context must be registered in a fresh profile');
  assert.ok(assembled[0].text.includes('loop_closures=1'), 'real service must assemble one closing chain before the turn');

  let phase1 = null;
  const first = await runTask({
    prompt: '根据当前记忆上下文，说明这条历史主张是否有闭合机制链。',
    responses: ['当前记忆显示该主张存在一条闭合机制链。'],
    before: (agent) => {
      assert.ok(agent, 'runTask must hand the real agent to before()');
    },
    after: (agent, { requests, events }) => {
      assert.ok(agent, 'after() must receive the real agent');
      assert.ok(Array.isArray(events) && events.some((e) => e && e.type === 'user/message'), 'the turn must record a real user message event');
      const body = requestText(requests[0]);
      assert.ok(body.includes(HEADER), 'the registered dynamic context must reach the model request');
      assert.equal(occ(body, HEADER), 1, 'one assembly must inject the memory block exactly once');
      assert.ok(body.includes(`- ${N.compoundA} -> ${N.target} -> ${N.disease}`), 'the model must see the assembled mechanism chain');
      assert.ok(body.includes('pass1: loop_closures=1'), 'the model must see the Pass-1 signals');
      phase1 = body;
    },
  });
  assert.ok(phase1, 'phase 1 after() hook must have run');
  assert.ok(Array.isArray(first.requests) && first.requests.length >= 1);

  // 阶段 2：真实服务改动记忆后，同一机制必须改变模型实际收到的上下文。
  const second = await runTask({
    prompt: '现在重新评估这条主张的证据强度。',
    responses: ['记忆更新后，该主张多了一条更弱的旁路机制链。'],
    before: () => {
      // 幂等重建同一探针记忆（同一进程内为覆盖写），再叠加新的机制链。
      buildIntegrationProbe(svc.store, tag);
      svc.setFocus({ sourceId: id('S'), maladyId: id('M'), diseaseId: id('D'), topK: 3 });
      svc.store.addEdge({ type: 'IS_EXTRACTED_FROM', from: id('S'), to: id('C2'), evidenceType: 'coconut organism alias' });
      svc.store.addEdge({ type: 'TARGETS', from: id('C2'), to: id('T'), evidenceType: 'chembl activity weak' });
      assert.equal(svc.store.outEdges(id('C2'), 'TARGETS').length, 1, 'real service must accept the new memory edge');
    },
    after: (agent, { requests }) => {
      const last = requests[requests.length - 1];
      const body = requestText(last);
      assert.ok(body.includes(HEADER), 'the memory context must still reach the model after a memory update');
      const tail = body.slice(body.lastIndexOf(HEADER));
      assert.ok(tail.includes('pass1: loop_closures=2'), 'the model-visible block must show the updated closure count');
      assert.ok(tail.includes('T4:1'), 'the model-visible block must show the newly added weakest-link bucket');
      assert.ok(!tail.includes('pass1: loop_closures=1'), 'the superseded closure count must not remain in the current block');
      assert.ok(tail.includes(`- ${N.compoundB} -> ${N.target} -> ${N.disease}`), 'the new chain must be visible to the model');
    },
  });
  assert.ok(Array.isArray(second.requests) && second.requests.length >= 1);

  return { ok: true, mechanisms: ['M2 assembled block in model request', 'M4 re-render after memory update'] };
}