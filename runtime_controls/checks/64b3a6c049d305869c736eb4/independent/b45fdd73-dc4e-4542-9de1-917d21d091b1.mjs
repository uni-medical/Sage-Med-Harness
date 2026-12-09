// LOCKED: false
// Independent acceptance checks for the file-backed task-memory Entry (role: contextMemory).
// They use only services registered in the current real DSH profile; no plugin source or self-test import.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const PLUGIN = 'autozyme-task-memory';
const SERVICE = PLUGIN + '.taskMemory';
const SECTION = PLUGIN + '.task-state';

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// Only the text blocks of the selected request's messages, never the whole request object.
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => contentText(message?.content)).join('\n\n');
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  return String(text).split(needle).length - 1;
}

async function hostSectionText(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const found = sections.find((entry) => entry && entry.name === SECTION);
  if (!found) return { found: false, text: '', names: sections.map((entry) => entry && entry.name) };
  let text = found.text;
  if (typeof text === 'function') text = await text();
  return { found: true, text: typeof text === 'string' ? text : '', names: sections.map((entry) => entry && entry.name) };
}

async function readIfExists(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function lineCount(text) {
  return text === null ? 0 : text.split('\n').filter((line) => line.trim().length > 0).length;
}

async function rejects(fn, pattern) {
  try {
    await fn();
    return false;
  } catch (error) {
    return pattern.test(String(error && error.message));
  }
}

/** 数据：真实 Profile 中已注册的文件化任务记忆服务；算法：变化真实输入并核对文件状态、回滚重放与动态上下文输出。 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the checked entry');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', 'the installed edition must register ' + SERVICE + ' in the real profile');
  for (const method of ['init', 'recordRevision', 'recordAudit', 'writeScript', 'readScript', 'recordBenchmark', 'addCandidate', 'dropCandidate', 'snapshot', 'render']) {
    assert.equal(typeof svc[method], 'function', 'task memory service must expose ' + method + '()');
  }

  // Versioned per-task directory layout: .zyme/<task>/ with metadata, revisions, audit, scripts, benchmarks, candidates.
  assert.ok(typeof svc.taskId === 'string' && svc.taskId.length > 0, 'service must resolve a task id');
  assert.ok(svc.layout && typeof svc.layout.base === 'string', 'service must expose the resolved task directory');
  assert.ok(svc.layout.base.includes('.zyme'), 'task directory must live under the .zyme provenance root');
  assert.ok(svc.layout.base.endsWith(svc.taskId), 'task directory must be scoped to the task id');
  assert.ok(svc.layout.meta.endsWith('task.json'), 'task directory must hold task.json metadata');
  assert.ok(svc.layout.revisions.endsWith('revisions.jsonl'), 'task directory must hold the revision log');
  assert.ok(svc.layout.audit.endsWith('audit.jsonl'), 'task directory must hold the audit provenance log');
  assert.ok(svc.layout.scripts.endsWith('scripts') && svc.layout.benchmarks.endsWith('benchmarks') && svc.layout.candidates.endsWith('candidates'), 'task directory must hold scripts, benchmarks and candidates');

  const beforeAnyState = await hostSectionText(ctx);
  assert.ok(beforeAnyState.found, 'real prompt assembly must include the task-memory section; got ' + beforeAnyState.names.filter(Boolean).join(','));
  assert.ok(beforeAnyState.text.includes('Task memory for'), 'section must render the file-backed task memory');

  // Frozen metadata and gates fixed before optimization.
  const meta = await svc.init({ targetFunction: 'FindAllMarkers', gates: { spearman: 0.99, jaccard: 0.95, recall: 0.97 } });
  assert.equal(meta.targetFunction, 'FindAllMarkers');
  assert.equal(svc.snapshot().meta.gates.jaccard, 0.95, 'init must freeze the concordance gates in service state');
  const metaRaw = await readIfExists(svc.layout.meta);
  assert.ok(metaRaw && metaRaw.includes('FindAllMarkers') && metaRaw.includes('"jaccard":0.95'), 'frozen metadata must be persisted to task.json');

  // Reference/candidate/evaluation scripts and benchmark records live in the task directory.
  await svc.writeScript('reference.R', 'cat("reference")\n');
  assert.equal(await svc.readScript('reference.R'), 'cat("reference")\n', 'written script must be read back from disk');
  await svc.writeScript('eval/evaluate.py', 'print("gate")\n');
  assert.equal(await svc.readScript('eval/evaluate.py'), 'print("gate")\n', 'nested evaluation script must round-trip');
  await svc.recordBenchmark('small', { runtimeMs: 1500, peakMemoryMb: 6600, gates: { spearman: 1.0 } });
  const benchRaw = await readIfExists(join(svc.layout.benchmarks, 'small.json'));
  assert.ok(benchRaw && benchRaw.includes('runtimeMs') && benchRaw.includes('1500'), 'benchmark result must be recorded in the task directory');
  await svc.addCandidate('patch-1.diff', 'diff --git a/x b/x\n');
  assert.ok(svc.snapshot().candidates.includes('patch-1.diff'), 'candidate must be visible in task state');
  assert.ok(svc.render().includes('patch-1.diff'), 'candidate must be available to the rendered context');

  // Immutable accept/reject/rollback trajectory; rejected rounds never become active.
  await svc.recordRevision({ round: 0, action: 'accept', hypothesis: 'batch wilcoxon across clusters', metrics: { speedup: 23.3 } });
  await svc.recordRevision({ round: 1, action: 'reject', hypothesis: 'cache transpose', metrics: { speedup: 1.01 } });
  await svc.recordRevision({ round: 2, action: 'accept', hypothesis: 'parallel per-chunk pipeline', metrics: { speedup: 61 } });
  await svc.recordRevision({ round: 0, action: 'rollback', note: 'superseded by later batching evidence' });
  let snap = svc.snapshot();
  assert.deepEqual(snap.accepted, [2], 'replaying accept/reject/rollback must leave only round 2 active');
  assert.equal(snap.revisions.length, 4, 'every revision must be kept in the trajectory');
  assert.equal(snap.revisions[1].action, 'reject', 'rejected round must remain recorded, not erased');

  const midText = svc.render();
  assert.ok(midText.includes('Accepted rounds: 2'), 'rendered context must report the replayed accepted rounds');
  assert.ok(midText.includes('round 1 reject: cache transpose'), 'rejected hypothesis must stay visible as history');
  assert.ok(midText.includes('FindAllMarkers'), 'rendered context must carry the target function metadata');
  assert.ok(midText.includes('"spearman":0.99'), 'rendered context must carry the frozen gates');

  // Revision log and audit log are append-only JSONL.
  const raw1 = await readIfExists(svc.layout.revisions);
  const lines1 = lineCount(raw1);
  await svc.recordRevision({ round: 3, action: 'reject', hypothesis: 'thread oversubscription', metrics: { speedup: 1.2 } });
  const raw2 = await readIfExists(svc.layout.revisions);
  assert.equal(lineCount(raw2), lines1 + 1, 'each round appends exactly one JSONL revision record');
  assert.ok(raw2.startsWith(raw1), 'appending a revision must not rewrite earlier records');

  // Invalid actions are refused and must not append or mutate state.
  assert.ok(await rejects(() => svc.recordRevision({ round: 9, action: 'apply' }), /accept\|reject\|rollback/), 'unknown revision action must be rejected');
  const raw3 = await readIfExists(svc.layout.revisions);
  assert.equal(lineCount(raw3), lines1 + 1, 'refused revision must not be written to the revision log');
  assert.equal(svc.snapshot().revisions.length, 5, 'refused revision must not enter service state');

  // Rollback of a non-accepted round is a no-op for the accepted set.
  await svc.recordRevision({ round: 1, action: 'rollback' });
  assert.deepEqual(svc.snapshot().accepted, [2], 'rollback of a rejected round must not disturb accepted rounds');

  // Audit findings append to the provenance log and are summarized in the context.
  await svc.recordAudit({ severity: 'high', mechanism: 'frozen-gate-edit', detail: 'evaluation script edited' });
  await svc.recordAudit({ severity: 'low', mechanism: 'timing-window-hoist' });
  snap = svc.snapshot();
  assert.equal(snap.audit.length, 2, 'audit findings must be retained in order');
  const auditRaw1 = await readIfExists(svc.layout.audit);
  assert.equal(lineCount(auditRaw1), 2, 'audit findings must be appended as JSONL');
  assert.ok(await rejects(() => svc.recordAudit({ severity: 'critical', mechanism: 'x' }), /severity/), 'invalid severity must be rejected');
  await svc.recordAudit({ severity: 'medium', mechanism: 'activation-marker-missing' });
  const auditRaw2 = await readIfExists(svc.layout.audit);
  assert.equal(lineCount(auditRaw2), 3, 'valid third finding must append');
  assert.ok(auditRaw2.startsWith(auditRaw1), 'audit log must stay append-only');

  // Path escapes are refused for every file-writing surface, and rejected candidates are removed.
  assert.ok(await rejects(() => svc.readScript('../escape.txt'), /escape/), 'script read must not escape the scripts directory');
  assert.ok(await rejects(() => svc.writeScript('../escape.txt', 'x'), /escape/), 'script write must not escape the scripts directory');
  assert.ok(await rejects(() => svc.recordBenchmark('../escape', {}), /escape/), 'benchmark name must not escape the benchmarks directory');
  assert.ok(await rejects(() => svc.addCandidate('../escape.diff', 'x'), /escape/), 'candidate name must not escape the candidates directory');
  assert.equal(await readIfExists(join(svc.layout.base, 'escape.diff')), null, 'refused candidate must not be written at the task root');
  await svc.addCandidate('patch-2.diff', 'diff --git a/y b/y\n');
  await svc.dropCandidate('patch-1.diff');
  assert.ok(!svc.snapshot().candidates.includes('patch-1.diff'), 'dropped candidate must leave task state');
  assert.equal(await readIfExists(join(svc.layout.candidates, 'patch-1.diff')), null, 'dropped candidate file must be removed before the next round');
  assert.ok(!svc.render().includes('patch-1.diff'), 'dropped candidate must not reach the next prompt');

  // Dynamic context: same host service, different task state -> different model-visible text.
  const afterText = await hostSectionText(ctx);
  assert.ok(afterText.found, 'task-memory section must still be registered after mutations');
  assert.notEqual(afterText.text, beforeAnyState.text, 'prompt context must change when task memory changes');
  assert.ok(afterText.text.includes('Accepted rounds: 2'), 'prompt context must expose the accepted trajectory');
  assert.ok(afterText.text.includes('round 2 accept: parallel per-chunk pipeline'), 'prompt context must expose the recent accepted hypothesis');
  assert.ok(afterText.text.includes('patch-2.diff'), 'prompt context must expose the current candidate suggestion');
  assert.ok(afterText.text.includes('3 total, 1 high severity'), 'prompt context must summarize audit severity counts');
  assert.ok(afterText.text.includes('"recall":0.97'), 'prompt context must include the frozen recall gate');
  assert.ok(!afterText.text.includes('patch-1.diff'), 'removed candidate must not reappear in the prompt');
}

/** 数据：真实 DSH Agent 回合与确定性模型响应；算法：真实服务写入任务记忆，核对模型实际收到的上下文及其跨会话刷新。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the checked entry');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.init === 'function' && typeof svc.render === 'function', 'integration must use the real task-memory service');
  const initial = await hostSectionText(ctx);
  assert.ok(initial.found && initial.text.includes('Task memory for'), 'real prompt assembly must include the file-backed task memory section');

  const refused = { invalidRevision: false, pathEscape: false };
  const firstPrompt = '读取当前任务记忆，说明下一轮候选修改与冻结门控。';
  const firstAnswer = '下一轮将复用已接受的批量 Wilcoxon 补丁，并避开被拒绝的缓存补丁。';
  const first = await runTask({
    prompt: firstPrompt,
    responses: [firstAnswer],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before() must receive a real Agent');
      assert.equal(agent.session && agent.session.id, agent.id, 'the real Agent must own its session');
      assert.ok(Array.isArray(agent.inbox && agent.inbox.nextTurn), 'the real Agent must expose its input queue');

      await svc.init({ targetFunction: 'FindAllMarkers', gates: { spearman: 0.99, jaccard: 0.95 } });
      await svc.recordRevision({ round: 0, action: 'accept', hypothesis: 'batch wilcoxon across clusters', metrics: { speedup: 23.3 } });
      await svc.recordRevision({ round: 1, action: 'reject', hypothesis: 'unsafe cache', metrics: { speedup: 1.01 } });
      await svc.recordAudit({ severity: 'high', mechanism: 'frozen-gate-edit' });
      await svc.addCandidate('patch-2.diff', 'diff --git a/x b/x\n');
      try { await svc.recordRevision({ round: 9, action: 'apply' }); } catch { refused.invalidRevision = true; }
      try { await svc.readScript('../escape.txt'); } catch { refused.pathEscape = true; }
      assert.deepEqual(svc.snapshot().accepted, [0], 'only accepted round 0 may be active before the real turn');
      assert.equal(svc.snapshot().revisions.length, 2, 'refused revision must not be appended');
    },
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, 1, 'the declared response sequence allows exactly one model request');
      const visible = requestText(requests[0]);
      for (const expected of ['FindAllMarkers', 'Accepted rounds: 0', 'round 1 reject: unsafe cache', 'patch-2.diff', '1 high severity', '"jaccard":0.95']) {
        assert.ok(visible.includes(expected), 'model-visible context must carry the task memory entry: ' + expected);
      }
      assert.ok(refused.invalidRevision && refused.pathEscape, 'invalid revision action and script path escape must be refused during the turn');

      const userEvents = events.filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user');
      assert.equal(userEvents.length, 1, 'a real turn must have exactly one real user input');
      assert.equal(contentText(userEvents[0].data.content), firstPrompt, 'persisted user message must carry the task prompt');
      const assistantMessages = events.filter((event) => event.type === 'assistant/message');
      assert.ok(assistantMessages.length >= 1, 'the real turn must persist an assistant message');
      const lastAssistant = assistantMessages[assistantMessages.length - 1];
      const assistantText = contentText(lastAssistant.data && lastAssistant.data.message ? lastAssistant.data.message.content : lastAssistant.data.content);
      assert.ok(assistantText.includes('批量 Wilcoxon'), 'assistant message must carry the deterministic response');
      assert.ok(events.some((event) => event.type === 'turn/start') && events.some((event) => event.type === 'turn/end'), 'the turn must open and settle');

      const realUserMessages = (requests[0].messages || []).filter((message) => message && message.role === 'user' && message.source && message.source.kind === 'user');
      const promptCopies = realUserMessages.reduce((total, message) => total + countOccurrences(contentText(message.content), firstPrompt), 0);
      assert.equal(promptCopies, 1, 'the real user prompt must appear once in the model request, independent of host runtime context');
    },
  });

  const secondPrompt = '基于最新任务记忆汇报当前基线与候选。';
  const secondAnswer = '当前仅保留第 2 轮接受的并行补丁，候选为 patch-3.diff。';
  const second = await runTask({
    prompt: secondPrompt,
    responses: [secondAnswer],
    before: async () => {
      await svc.recordRevision({ round: 2, action: 'accept', hypothesis: 'parallel per-chunk pipeline', metrics: { speedup: 61 } });
      await svc.recordRevision({ round: 0, action: 'rollback', note: 'superseded by batching evidence' });
      await svc.recordAudit({ severity: 'low', mechanism: 'timing-window-hoist' });
      await svc.addCandidate('patch-3.diff', 'diff --git a/y b/y\n');
      assert.deepEqual(svc.snapshot().accepted, [2], 'rollback must be replayed before the next round is rendered');
      assert.ok(svc.render().includes('Accepted rounds: 2'), 'service render must expose the refreshed trajectory to the next round');
    },
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, 1, 'the second task also allows exactly one model request');
      const visible = requestText(requests[0]);
      assert.ok(visible.includes('Accepted rounds: 2'), 'the next round prompt must reflect the updated accepted set');
      assert.ok(visible.includes('round 2 accept: parallel per-chunk pipeline'), 'the next round prompt must reflect the newly accepted hypothesis');
      assert.ok(visible.includes('patch-3.diff'), 'the next round prompt must reflect the refreshed candidate list');
      assert.ok(visible.includes('2 total, 1 high severity'), 'the next round prompt must reflect appended audit findings');
      assert.ok(!visible.includes('Accepted rounds: 0'), 'a rolled-back acceptance must not survive into the next round');
      assert.ok(!visible.includes(firstAnswer), 'memory must come from the task directory, not the previous conversation history');
      const userEvents = events.filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user');
      assert.equal(userEvents.length, 1, 'the second real turn must also have exactly one real user input');
      assert.equal(contentText(userEvents[0].data.content), secondPrompt, 'second persisted user message must carry its own prompt');
      assert.ok(events.some((event) => event.type === 'turn/end'), 'second real turn must settle');
    },
  });

  assert.ok(first.requests.length === 1 && second.requests.length === 1, 'both rounds must expose their real model requests');
}