// LOCKED: false
/**
 * 独立验收：MARCH 检索增强上下文装配（contextMemory 角色）。
 *
 * 依据论文：
 * - §3.2 每个 Retrieval Agent 取 top-3 相似病例，拼接为结构化证据 R，供 Fellow 修订使用。
 * - §3.3 / Prompt 4-5 多轮讨论中把当前共识 T(t) 与该 agent 上一轮报告 Ti' 一并注入。
 *
 * 本文件只通过真实 ctx 中已注册的服务（marchRetrievalContext）与真实 Agent 的提示组装/
 * 模型请求验证机制；不导入原插件源码，不创建伪 ctx/伪 Agent，不复制自测。
 * 检索语料注入接口要求：service.setCorpus(cases) 或 service.setQuery(session, query, cases)。
 * 说明：已安装条目没有配置语料，插件必须提供运行时证据库入口，否则机制在真实宿主中不可驱动。
 */
import { randomUUID } from 'node:crypto';

const SERVICE_NAME = 'marchRetrievalContext';
const EVIDENCE_OPEN = '[RETRIEVED EVIDENCE]';
const EVIDENCE_CLOSE = '[/RETRIEVED EVIDENCE]';
const CONSENSUS_MARK = 'CONSENSUS-MARK-2026-REPAIR30';
const PREVIOUS_MARK = 'PREVIOUS-MARK-2026-REPAIR30';
const QUERY = 'pleural effusion atelectasis';
const ALT_QUERY = 'cardiomegaly pulmonary edema';
const POSITIVE_IDS = ['casealpha', 'casebeta', 'casegamma', 'casedelta'];
const CORPUS = [
  { id: 'casealpha', text: 'casealpha pleural effusion atelectasis right base' },
  { id: 'casebeta', text: 'casebeta large pleural effusion' },
  { id: 'casegamma', text: 'casegamma mild atelectasis' },
  { id: 'casedelta', text: 'casedelta pleural effusion right atelectasis' },
  { id: 'caseepsilon', text: 'caseepsilon cardiomegaly pulmonary edema' },
];

function getService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', '需要真实 DSH ctx');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '需要真实 ctx.reflect.get');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `真实 Profile 中未注册服务 ${SERVICE_NAME}`);
  for (const method of ['setQuery', 'setRound', 'snapshot', 'reset']) {
    assert.equal(typeof service[method], 'function', `服务 ${SERVICE_NAME} 缺少 ${method}()`);
  }
  return service;
}

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.map((message) => blockText(message && message.content)).join('\n');
}

function contextsText(assembly) {
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
  return contexts.map((entry) => (entry && typeof entry.text === 'string' ? entry.text : '')).join('\n');
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function idsOf(result, assert) {
  assert.ok(result && Array.isArray(result.retrievedIds), 'setQuery 必须返回 {retrievedIds, evidence}');
  assert.ok(typeof result.evidence === 'string', 'setQuery 结果的 evidence 必须是字符串');
  return result.retrievedIds;
}

/**
 * 真实运行时：创建真实 Agent 会话，驱动证据库/轮次状态，检查真实 systemPrompt 组装。
 * 覆盖：top-3 检索、结构化证据块、会话隔离、共识/上一轮报告注入、reset、反例。
 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory');
  assert.ok(ctx && typeof ctx.systemPrompt === 'object', '需要真实 ctx.systemPrompt');
  const service = getService(ctx, assert);
  assert.equal(typeof ctx.agents?.create, 'function', '需要真实 ctx.agents.create 以建立会话级组装');

  const failures = [];
  const verify = async (name, fn) => {
    try {
      await fn();
    } catch (error) {
      failures.push(`${name}: ${error && error.message ? error.message : String(error)}`);
    }
  };

  let handleA;
  let handleB;
  let corpusMode = 'unknown';
  const withCorpus = async (session, query) => {
    if (corpusMode === 'unknown') {
      if (typeof service.setCorpus === 'function') {
        await service.setCorpus(CORPUS);
        corpusMode = 'setCorpus';
      } else {
        corpusMode = 'inline';
      }
    }
    if (corpusMode === 'setCorpus') return service.setQuery(session, query);
    return service.setQuery(session, query, CORPUS);
  };
  const assembleFor = (agent) => ctx.systemPrompt.assemble({ agent, scope: agent });

  try {
    handleA = await ctx.agents.create({ sessionId: `review-a-${randomUUID()}`, meta: { cwd: process.cwd() } });
    handleB = await ctx.agents.create({ sessionId: `review-b-${randomUUID()}`, meta: { cwd: process.cwd() } });
    const agentA = handleA.agent;
    const agentB = handleB.agent;
    assert.ok(agentA && agentA.session && agentA.id, 'agents.create 必须返回真实完整 Agent');
    assert.ok(agentB && agentB.session && agentB.id, 'agents.create 必须返回真实完整 Agent');

    let hitsA;
    await verify('基线：查询前无检索证据注入', async () => {
      const text = contextsText(await assembleFor(agentA));
      assert.ok(!text.includes(EVIDENCE_OPEN), '尚未设置查询时组装上下文不得含检索证据');
    });

    await verify('检索：注入语料后默认 top-k=3 且只含相似病例', async () => {
      hitsA = await withCorpus(agentA.session, QUERY);
      const ids = idsOf(hitsA, assert);
      assert.equal(
        ids.length,
        3,
        `默认 top-k 必须为 3，实际 ${ids.length}（语料不可达：服务需支持 setCorpus(cases) 或 setQuery(session, query, cases)）`,
      );
      assert.equal(new Set(ids).size, ids.length, 'top-k 结果不得重复');
      for (const id of ids) {
        assert.ok(POSITIVE_IDS.includes(id), `不应检索到零相似病例 ${id}`);
        assert.ok(hitsA.evidence.includes(id), `证据块必须包含检索到的 ${id}`);
      }
      assert.ok(hitsA.evidence.includes(EVIDENCE_OPEN), '证据块必须有起止标记');
      assert.ok(hitsA.evidence.includes(EVIDENCE_CLOSE), '证据块必须有起止标记');
      assert.ok(!hitsA.evidence.includes('caseepsilon'), '零相似病例不得进入证据块');
    });

    await verify('检索：证据块实际进入该 Agent 的 systemPrompt 上下文且只注入一次', async () => {
      if (!hitsA) return;
      const text = contextsText(await assembleFor(agentA));
      assert.equal(countOccurrences(text, EVIDENCE_OPEN), 1, '单个组装上下文中证据块必须恰好出现一次');
      for (const id of hitsA.retrievedIds) {
        assert.ok(text.includes(`id=${id}`) || text.includes(id), `组装上下文缺少检索病例 ${id}`);
      }
      assert.ok(!text.includes('caseepsilon'), '未检索病例不得注入');
      const snapshot = await service.snapshot(agentA.session);
      assert.equal(snapshot.query, QUERY, '会话检索状态必须记录查询');
      assert.deepEqual(snapshot.retrievedIds, hitsA.retrievedIds, '会话检索状态必须与返回的 top-k 一致');
    });

    await verify('轮次：共识 T(t) 与上一轮报告 Ti\' 实际进入组装上下文', async () => {
      await service.setRound(agentA.session, {
        consensus: `共识：${CONSENSUS_MARK} 双侧胸腔积液伴肺不张，继续观察。`,
        previousReport: `上一轮：${PREVIOUS_MARK} 仅见少量胸腔积液。`,
        round: 2,
      });
      const snapshot = await service.snapshot(agentA.session);
      assert.equal(snapshot.round, 2, '轮次状态必须更新');
      assert.ok(snapshot.consensus.includes(CONSENSUS_MARK), '共识状态必须更新');
      assert.ok(snapshot.previousReport.includes(PREVIOUS_MARK), '上一轮报告状态必须更新');
      const text = contextsText(await assembleFor(agentA));
      assert.ok(text.includes(CONSENSUS_MARK), '组装上下文缺少当前共识 T(t)');
      assert.ok(text.includes(PREVIOUS_MARK), '组装上下文缺少该 agent 上一轮报告 Ti\'');
      assert.ok(text.includes('[ROUND 2]'), '组装上下文缺少轮次标记');
      assert.equal(countOccurrences(text, CONSENSUS_MARK), 1, '共识在单个组装上下文中必须只出现一次');
    });

    await verify('会话隔离：另一真实 Agent 不继承证据与轮次状态', async () => {
      const textB = contextsText(await assembleFor(agentB));
      assert.ok(!textB.includes(EVIDENCE_OPEN), '未设置查询的会话不得出现证据块');
      assert.ok(!textB.includes(CONSENSUS_MARK), '轮次上下文不得跨会话泄漏');
      assert.ok(!textB.includes(PREVIOUS_MARK), '上一轮报告不得跨会话泄漏');
      if (hitsA) {
        for (const id of hitsA.retrievedIds) {
          assert.ok(!textB.includes(id), `检索病例 ${id} 不得跨会话泄漏`);
        }
      }
      const globalText = contextsText(await ctx.systemPrompt.assemble({}));
      assert.ok(!globalText.includes(EVIDENCE_OPEN), '无 Agent 的组装不得出现会话证据');
      assert.ok(!globalText.includes(CONSENSUS_MARK), '无 Agent 的组装不得出现会话轮次状态');
    });

    await verify('检索结果随查询变化：另一查询替换证据且不污染上一会话', async () => {
      const hitsB = await withCorpus(agentB.session, ALT_QUERY);
      const ids = idsOf(hitsB, assert);
      assert.deepEqual(ids, ['caseepsilon'], `不同查询必须返回不同 top-k，实际 ${JSON.stringify(ids)}`);
      const textB = contextsText(await assembleFor(agentB));
      assert.ok(textB.includes('caseepsilon'), '新查询证据必须注入该会话');
      assert.ok(!textB.includes(EVIDENCE_OPEN) || !textB.includes('casealpha'), '新会话证据不得含旧查询病例');
      if (hitsA) {
        const textA = contextsText(await assembleFor(agentA));
        assert.ok(textA.includes('caseepsilon') === false, '会话 A 证据不得被会话 B 查询污染');
        for (const id of hitsA.retrievedIds) {
          assert.ok(textA.includes(id), `会话 A 的检索病例 ${id} 不得被其他会话查询清除`);
        }
      }
    });

    await verify('reset：清除会话证据但不影响其他会话', async () => {
      await service.reset(agentA.session);
      const snapshot = await service.snapshot(agentA.session);
      assert.equal(snapshot.query, '', 'reset 必须清空查询');
      assert.deepEqual(snapshot.retrievedIds, [], 'reset 必须清空检索结果');
      assert.equal(snapshot.round, 0, 'reset 必须清空轮次');
      const textA = contextsText(await assembleFor(agentA));
      assert.ok(!textA.includes(EVIDENCE_OPEN), 'reset 后不得注入证据');
      assert.ok(!textA.includes(CONSENSUS_MARK), 'reset 后不得注入共识');
      const textB = contextsText(await assembleFor(agentB));
      assert.ok(textB.includes('caseepsilon'), 'reset 其他会话不得影响本会话证据');
    });

    await verify('反例：空查询无检索结果', async () => {
      const empty = await withCorpus(agentA.session, '');
      assert.deepEqual(idsOf(empty, assert), [], '空查询不得检索出病例');
      assert.ok(!empty.evidence.includes(EVIDENCE_OPEN), '空查询不得生成证据块');
    });

    await verify('反例：非法输入必须被拒绝', async () => {
      let typeRejected = false;
      try {
        await service.setQuery(agentA.session, 42);
      } catch (error) {
        typeRejected = error instanceof TypeError;
      }
      assert.ok(typeRejected, '非字符串查询必须以 TypeError 拒绝');
      let roundRejected = false;
      try {
        await service.setRound(agentA.session, { round: -1 });
      } catch (error) {
        roundRejected = error instanceof RangeError;
      }
      assert.ok(roundRejected, '负轮次必须以 RangeError 拒绝');
    });
  } finally {
    if (handleA) await Promise.resolve(handleA.dispose()).catch(() => {});
    if (handleB) await Promise.resolve(handleB.dispose()).catch(() => {});
  }

  assert.equal(
    failures.length,
    0,
    `contextMemory 独立运行时检查未通过（${failures.length} 项）：\n${failures.join('\n')}`,
  );
}

/**
 * 真实 Agent 回合：before 用真实服务写入检索证据与轮次状态，检查实际模型请求中的上下文，
 * after 同时核对服务状态与持久化事件，证明机制改变的是任务上下文而非空跑。
 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory');
  assert.equal(typeof runTask, 'function', '需要真实 runTask');
  const service = getService(ctx, assert);

  let injected = null;
  let corpusMode = 'unknown';
  const withCorpus = async (session, query) => {
    if (corpusMode === 'unknown') {
      if (typeof service.setCorpus === 'function') {
        await service.setCorpus(CORPUS);
        corpusMode = 'setCorpus';
      } else {
        corpusMode = 'inline';
      }
    }
    if (corpusMode === 'setCorpus') return service.setQuery(session, query);
    return service.setQuery(session, query, CORPUS);
  };

  const result = await runTask({
    prompt: '请依据当前检索证据和多轮共识修订影像报告，并声明你的立场。',
    responses: ['已依据检索证据修订：双侧胸腔积液伴肺不张，维持当前共识。'],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 Agent');
      assert.ok(agent.session && typeof agent.session === 'object', 'before 的真实 Agent 必须带 session');
      assert.ok(typeof agent.id === 'string' && agent.id.length > 0, 'before 的真实 Agent 必须有 id');
      assert.equal(typeof agent.cancel, 'function', 'before 必须收到完整 Agent（缺少 cancel）');
      assert.equal(typeof agent.whenIdle, 'function', 'before 必须收到完整 Agent（缺少 whenIdle）');

      const baseline = contextsText(await ctx.systemPrompt.assemble({ agent, scope: agent }));
      assert.ok(!baseline.includes(EVIDENCE_OPEN), '设置检索状态前的真实组装不得含证据');

      const hits = await withCorpus(agent.session, QUERY);
      const ids = idsOf(hits, assert);
      assert.equal(
        ids.length,
        3,
        `默认 top-k 必须为 3，实际 ${ids.length}（语料不可达：服务需支持 setCorpus(cases) 或 setQuery(session, query, cases)）`,
      );
      assert.ok(!ids.includes('caseepsilon'), '零相似病例不得进入 top-k');
      await service.setRound(agent.session, {
        consensus: `共识：${CONSENSUS_MARK} 双侧胸腔积液伴肺不张。`,
        previousReport: `上一轮：${PREVIOUS_MARK} 仅见少量胸腔积液。`,
        round: 2,
      });
      injected = { ids, evidence: hits.evidence };

      const assembled = contextsText(await ctx.systemPrompt.assemble({ agent, scope: agent }));
      assert.ok(assembled.includes(EVIDENCE_OPEN), '真实 Agent 的组装提示必须含检索证据');
      for (const id of ids) {
        assert.ok(assembled.includes(id), `真实 Agent 的组装提示缺少检索病例 ${id}`);
      }
      assert.ok(assembled.includes(CONSENSUS_MARK), '真实 Agent 的组装提示缺少当前共识 T(t)');
      assert.ok(assembled.includes(PREVIOUS_MARK), '真实 Agent 的组装提示缺少上一轮报告 Ti\'');
      assert.ok(assembled.includes('[ROUND 2]'), '真实 Agent 的组装提示缺少轮次标记');
    },
    after: async (agent, turn) => {
      assert.ok(turn && Array.isArray(turn.requests) && turn.requests.length >= 1, '真实回合必须产生模型请求');
      assert.ok(Array.isArray(turn.events) && turn.events.some((event) => event && event.type === 'assistant/message'),
        '真实回合必须持久化 assistant/message');
      assert.ok(injected, 'before 阶段未完成检索状态注入');

      const snapshot = await service.snapshot(agent.session);
      assert.equal(snapshot.query, QUERY, '真实回合后服务应保留该会话查询');
      assert.deepEqual(snapshot.retrievedIds, injected.ids, '真实回合后服务应保留该会话 top-k');
      assert.equal(snapshot.round, 2, '真实回合后服务应保留共识轮次');

      const firstText = requestText(turn.requests[0]);
      assert.ok(firstText.includes('请依据当前检索证据'), '首个请求必须包含真实用户输入');
      assert.equal(countOccurrences(firstText, EVIDENCE_OPEN), 1,
        '单个真实请求正文中证据块必须恰好注入一次（不得重复注入）');
      for (const id of injected.ids) {
        assert.ok(firstText.includes(id), `模型请求正文缺少检索病例 ${id}`);
      }
      assert.ok(!firstText.includes('caseepsilon'), '模型请求正文不得含未检索病例');
      assert.equal(countOccurrences(firstText, CONSENSUS_MARK), 1,
        '单个真实请求正文中共识必须恰好出现一次');
      assert.equal(countOccurrences(firstText, PREVIOUS_MARK), 1,
        '单个真实请求正文中上一轮报告必须恰好出现一次');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1,
    'runTask 必须返回真实模型请求');
}