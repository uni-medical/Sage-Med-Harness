// LOCKED: false
/**
 * Independent acceptance for entry role `evaluationFeedback`
 * (GenoMAS per-step review loop / 评价反馈机制).
 *
 * Paper basis (GenoMAS §4.3.2 / F.1.2 / F.1.3 / F.2 / E.5):
 *  - a step is executed, then reviewed; the review decision is approve/deny;
 *  - deny requires at least one concrete suggestion and triggers a revision,
 *    and the review/revision loop repeats;
 *  - the loop is bounded by configurable review rounds and then terminates;
 *  - reviewer context isolation: the reviewer sees the current attempt plus
 *    task history, never the earlier review feedback of the same step;
 *  - the reviser receives the full attempt+review history plus the explicit
 *    caveat that feedback may be wrong or impractical;
 *  - domain-expert consultation is continuous: an execution error is routed
 *    back to the same expert thread;
 *  - the decision state (decision, round, status, thread) is host-readable so
 *    the next step / host can act on it.
 *
 * Both checks drive only the installed plugin through the real host surface:
 * runtimeCheck uses the service registered by `ctx.provide` and a real
 * `ctx.sessions` session; integrationCheck drives a real Agent turn through
 * `runTask` and reads the real model requests and the real session log.
 *
 * Host-contract correction against the frozen preflight check (documented in
 * review.json): the plugin must publish its durable review state as ignorable
 * `plugin:genomas-review-loop/<kind>` records (`appendPluginRecord`), because
 * raw `genomas-review-loop/*` session event types are unknown to the harness,
 * are not ignorable, and make `sessionQuery.readSession` / `validateStoredEvents`
 * refuse the whole log. The behavioral assertions of the frozen check are kept
 * unchanged; only the durable-log evidence is moved onto the replayable record
 * channel and the event-name matching is made name-agnostic where the fixed
 * implementation may legitimately rename the record kind.
 */

const SERVICE_KEY = 'genomasReviewLoop';
const EVENT_PREFIX = 'genomas-review-loop/';
const PLUGIN_PREFIX = 'plugin:genomas-review-loop';
/** The plugin-record grammar from @deepseek-ai/dsh-session. */
const PLUGIN_RECORD_TYPE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;
const CAVEAT = /may occasionally be wrong|may be wrong|可能有误|可能不准确|偶尔有误|未必正确/i;
const REVIEW_WORD = /review|reviewer|评审|审查/i;

function fail(assert, message, detail) {
  assert.ok(false, detail === undefined ? message : message + ' :: ' + String(detail));
}

function getService(ctx, assert) {
  let svc;
  try {
    svc = ctx.reflect.get(SERVICE_KEY);
  } catch (error) {
    fail(assert, '真实宿主中未注册评价反馈服务 ' + SERVICE_KEY, error && error.message);
  }
  assert.ok(svc, 'ctx.reflect.get("' + SERVICE_KEY + '") 必须返回真实服务值');
  for (const method of [
    'beginStep',
    'submitAttempt',
    'submitReview',
    'reviewerContext',
    'reviserContext',
    'consultExpert',
    'canReview',
    'summary',
  ]) {
    assert.equal(typeof svc[method], 'function', '评价反馈服务缺少契约方法 ' + method);
  }
  assert.equal(typeof svc.events, 'function', '评价反馈服务必须暴露事件通道 events()');
  return svc;
}

/** Text blocks of a message content payload only (never a whole object dump). */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
    else if (typeof block === 'string') parts.push(block);
  }
  return parts.join('\n');
}

/** Model-visible text of one request: messages[].content text blocks only. */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const text = contentText(message.content);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

function allRequestText(requests) {
  const list = Array.isArray(requests) ? requests : [];
  return list.map(requestText).join('\n\n--- request ---\n\n');
}

function surfaceText(event) {
  const data = event && typeof event === 'object' ? event.data : null;
  if (data === null || data === undefined) return '';
  if (typeof data === 'string') return data;
  const parts = [];
  for (const key of ['content', 'message', 'text', 'prompt', 'instruction', 'body', 'code', 'error']) {
    const value = data[key];
    if (typeof value === 'string') parts.push(value);
    else if (Array.isArray(value)) parts.push(contentText(value));
    else if (value && typeof value === 'object' && value.content) parts.push(contentText(value.content));
  }
  try {
    parts.push(JSON.stringify(data));
  } catch {
    // Non-serializable payload: the explicit fields above are the evidence.
  }
  return parts.join('\n');
}

function normalizeEvents(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const type = typeof item.type === 'string' ? item.type : item.event && item.event.type;
      const data = item.data !== undefined ? item.data : item.event && item.event.data;
      if (typeof type !== 'string') return null;
      return { type, data };
    })
    .filter(Boolean);
}

function jsonOf(event) {
  try {
    return JSON.stringify(event && typeof event === 'object' ? event.data : null) || '';
  } catch {
    return '';
  }
}

/** Real service call: the optional session argument makes the call publish to the real log. */
function callStep(svc, method, ...args) {
  return svc[method](...args);
}

function agentSession(agent) {
  if (!agent || typeof agent !== 'object') return undefined;
  return (
    (agent.session && typeof agent.session.append === 'function' && agent.session) ||
    (agent.context && agent.context.session) ||
    (agent.state && agent.state.session) ||
    undefined
  );
}

function logEvents(snapshot) {
  return snapshot && Array.isArray(snapshot.events) ? snapshot.events : [];
}

function pluginRecords(snapshot) {
  return logEvents(snapshot).filter(
    (event) => event && typeof event.type === 'string' && event.type.startsWith('plugin:'),
  );
}

/** Round numbers carried by any nested record payload (implementation-agnostic). */
function roundNumbers(records) {
  const rounds = new Set();
  for (const record of records) {
    const text = jsonOf(record);
    const pattern = /"round":(\d+)/g;
    let match;
    while ((match = pattern.exec(text)) !== null) rounds.add(Number(match[1]));
  }
  return [...rounds].sort((a, b) => a - b);
}

function threadIds(records) {
  const ids = [];
  for (const record of records) {
    const match = /"threadId":"([^"]*)"/.exec(jsonOf(record));
    if (match && match[1]) ids.push(match[1]);
  }
  return ids;
}

/** Every event the mechanism owns, whatever channel name the fixed build uses. */
function mechanismEvents(events, marker) {
  const list = Array.isArray(events) ? events : [];
  return list.filter(
    (event) =>
      event &&
      typeof event.type === 'string' &&
      (event.type.startsWith(EVENT_PREFIX) || event.type.startsWith(PLUGIN_PREFIX)) &&
      jsonOf(event).includes(marker),
  );
}

/** Read the durable log back through the host: this is the replay gate. */
async function replaySession(ctx, assert, sessionId, label) {
  assert.ok(
    ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function',
    '真实宿主必须提供 ctx.sessionQuery.readSession 以核对会话日志能否重放',
  );
  assert.ok(typeof sessionId === 'string' && sessionId.length > 0, label + ' 必须有真实 sessionId');
  try {
    return await ctx.sessionQuery.readSession(sessionId);
  } catch (error) {
    fail(
      assert,
      label + '：真实会话日志必须能被 sessionQuery 重放（未知或不可忽略的事件类型会破坏持久化与会话恢复）',
      error && (error.message || String(error)),
    );
  }
}

/** Shared durable-log assertions: plugin records exist, are ignorable and replayable. */
function assertReplayableRecords(assert, snapshot, label) {
  const records = pluginRecords(snapshot);
  assert.ok(
    records.length > 0,
    label + '：机制必须把评价反馈状态写入可重放的 plugin: 记录（宿主需要读回决策与终态）',
  );
  for (const record of records) {
    assert.equal(
      record.ignorable,
      true,
      label + '：插件记录必须标记 ignorable，否则旧读取器会拒绝整个会话日志（type=' + record.type + '）',
    );
    assert.ok(
      PLUGIN_RECORD_TYPE.test(record.type),
      label + '：插件记录类型必须符合 plugin:<package>/<kind> 语法，实际 ' + record.type,
    );
    assert.equal(typeof record.seq, 'number', label + '：插件记录必须带真实序号，实际 ' + String(record.seq));
  }
  assert.equal(
    logEvents(snapshot).some(
      (event) => typeof event.type === 'string' && event.type.startsWith(EVENT_PREFIX),
    ),
    false,
    label + '：会话日志不得再出现裸 ' + EVENT_PREFIX + ' 自定义事件类型（那会破坏持久化重放）',
  );
  return records;
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback', 'harness 角色必须是 evaluationFeedback');
  assert.ok(ctx && ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create 必须存在');

  const svc = getService(ctx, assert);
  const suffix = 'rc-' + Date.now().toString(36);
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', '必须创建真实 session');
  assert.ok(typeof session.id === 'string' && session.id.length > 0, '真实 session 必须带 id');

  // ---- 1) approve path: decision changes state and closes the loop --------
  const okStep = suffix + '-approve';
  svc.beginStep(okStep, 'geo-load');
  const submitted = callStep(svc, 'submitAttempt', okStep, { code: 'print("ok-1")' }, session);
  assert.equal(submitted.attempts, 1, '提交尝试后 attempt 计数必须为 1');
  const approved = callStep(svc, 'submitReview', okStep, { decision: 'approved' }, session);
  assert.equal(approved.status, 'approved', '批准后状态必须为 approved');
  assert.equal(approved.approvedAttempt, 1, '批准必须记录被批准的 attempt 序号');
  assert.equal(approved.rounds, 1, '批准同样消耗一轮评审');
  assert.equal(approved.rejections, 0, '批准不得计入拒绝');
  assert.equal(svc.canReview(okStep).allowed, false, '已批准步骤不得再评审');
  assert.throws(
    () => callStep(svc, 'submitAttempt', okStep, { code: 'print("again")' }, session),
    /approved|已批准|closed|terminal/i,
    '已批准步骤不得接受新尝试（循环必须终止）',
  );

  // ---- 2) reviewer isolation vs reviser history --------------------------
  const isoStep = suffix + '-iso';
  const FIRST = 'print("FIRST_ATTEMPT_a71")';
  const SECOND = 'print("SECOND_ATTEMPT_b82")';
  const SUGGESTION = 'ADJUST_BATCH_EFFECT_c93';
  svc.beginStep(isoStep, 'clinical-extract');
  callStep(svc, 'submitAttempt', isoStep, { code: FIRST }, session);
  callStep(svc, 'submitReview', isoStep, { decision: 'rejected', suggestions: [SUGGESTION] }, session);
  callStep(svc, 'submitAttempt', isoStep, { code: SECOND }, session);

  const reviewer = svc.reviewerContext(isoStep);
  const reviewerJson = JSON.stringify(reviewer);
  assert.equal(
    reviewerJson.includes(SUGGESTION),
    false,
    '评审者上下文泄露了同一步骤的先前评审反馈（上下文隔离失效）',
  );
  assert.equal(reviewer.priorReviewsExcluded, true, '评审者上下文必须显式标记先前评审被排除');
  assert.ok(reviewerJson.includes('SECOND_ATTEMPT_b82'), '评审者必须看到当前尝试的代码');
  assert.ok(reviewerJson.includes('FIRST_ATTEMPT_a71'), '评审者必须看到此前的任务历史（先前尝试）');

  const reviser = svc.reviserContext(isoStep);
  const reviserJson = JSON.stringify(reviser);
  assert.ok(reviserJson.includes(SUGGESTION), '修订者必须拿到先前的评审建议全文');
  assert.ok(CAVEAT.test(reviserJson), '修订者上下文必须提示反馈可能有误');
  assert.ok(reviserJson.includes('SECOND_ATTEMPT_b82'), '修订者必须看到当前尝试的代码');

  // ---- 3) bounded review rounds then hard termination --------------------
  const capStep = suffix + '-cap';
  svc.beginStep(capStep, 'stat-regression');
  callStep(svc, 'submitAttempt', capStep, { code: 'print("cap-1")' }, session);
  let performed = 0;
  let refusedBy = null;
  for (let i = 1; i <= 25; i += 1) {
    if (i > 1) {
      try {
        callStep(svc, 'submitAttempt', capStep, { code: 'print("cap-' + i + '")' }, session);
      } catch {
        refusedBy = 'attempt';
        break;
      }
    }
    try {
      callStep(svc, 'submitReview', capStep, { decision: 'rejected', suggestions: ['fix-' + i] }, session);
      performed += 1;
    } catch {
      refusedBy = 'review';
      break;
    }
  }
  assert.ok(performed >= 1, '至少允许一轮评审后拒绝');
  assert.ok(performed <= 20, '最大评审轮数必须有界（观察到 ' + performed + ' 轮）');
  assert.equal(refusedBy !== null, true, '达到最大评审轮数后必须拒绝继续评审或继续提交尝试');
  const capped = svc.summary(capStep);
  assert.equal(capped.status, 'exhausted', '达到轮数上限后状态必须为 exhausted');
  assert.equal(capped.rounds, performed, '记录的轮数必须等于实际执行的评审次数');
  assert.equal(capped.rejections, performed, '记录的拒绝数必须等于实际拒绝次数');
  assert.equal(svc.canReview(capStep).allowed, false, 'exhausted 步骤不得再评审');
  assert.throws(
    () => callStep(svc, 'submitReview', capStep, { decision: 'approved' }, session),
    /exhaust|轮|round|closed/i,
    'exhausted 步骤不得被事后批准',
  );

  // ---- 4) rejection requires feedback (input sensitivity / boundary) -----
  const needStep = suffix + '-need';
  svc.beginStep(needStep, 'normalize');
  callStep(svc, 'submitAttempt', needStep, { code: 'print("need")' }, session);
  assert.throws(
    () => callStep(svc, 'submitReview', needStep, { decision: 'rejected', suggestions: [] }, session),
    /suggestion|建议/i,
    '拒绝必须附带至少一条建议',
  );
  assert.equal(svc.summary(needStep).rounds, 0, '被拒绝的评审请求不得推进轮数');

  // ---- 5) domain-expert continuity on execution failure ------------------
  const expStep = suffix + '-expert';
  svc.beginStep(expStep, 'gene-map');
  callStep(svc, 'consultExpert', expStep, { phase: 'generate' }, session);
  callStep(svc, 'consultExpert', expStep, { phase: 'debug', error: 'KeyError: gene_symbol' }, session);

  const events = normalizeEvents(svc.events());
  assert.ok(events.length > 0, '评价反馈机制必须记录事件');
  const expertEvents = mechanismEvents(events, expStep).filter(
    (event) => event.data && /expert|thread|咨询/i.test(event.type),
  );
  assert.equal(expertEvents.length, 2, '两次专家咨询必须各产出一条专家事件');
  const debugEvent = expertEvents.find(
    (event) => event.data && (event.data.phase === 'debug' || /debug/i.test(String(event.data.phase))),
  );
  assert.ok(debugEvent, '执行失败必须被记录为 debug 阶段');
  const threads = expertEvents.map((event) => event.data && event.data.threadId).filter(Boolean);
  assert.equal(threads.length, 2, '专家事件必须暴露 threadId 以供宿主核对连续性');
  assert.equal(threads[0], threads[1], '执行失败必须路由回同一专家线程');
  assert.ok(
    surfaceText(debugEvent).includes('KeyError: gene_symbol'),
    '专家线程必须收到真实执行错误正文',
  );

  // ---- 6) decisions are host-readable with real counts -------------------
  const reviewEvents = mechanismEvents(events, capStep).filter(
    (event) => event.data && typeof event.data.decision === 'string',
  );
  assert.equal(
    reviewEvents.length,
    performed,
    '评审事件数必须等于实际评审次数（应为 ' + performed + '，实际 ' + reviewEvents.length + '）',
  );
  for (const event of reviewEvents) {
    assert.equal(event.data.decision, 'rejected', '拒绝事件的 decision 必须为 rejected');
    assert.ok(typeof event.data.round === 'number', '评审事件必须暴露轮数');
    assert.ok(typeof event.data.status === 'string', '评审事件必须暴露步骤状态');
  }

  // ---- 7) durable log: replayable plugin records, no raw event types -----
  const snapshot = await replaySession(ctx, assert, session.id, '运行时评价反馈');
  const records = assertReplayableRecords(assert, snapshot, '运行时评价反馈');

  const capRecords = records.filter((record) => jsonOf(record).includes(capStep));
  assert.ok(capRecords.length >= performed, '可重放日志必须覆盖每个评审轮次的状态');
  const capReviews = capRecords.filter((record) => /"decision":"rejected"/.test(jsonOf(record)));
  assert.equal(
    capReviews.length,
    performed,
    '可重放日志中的评审记录数必须等于实际评审次数（应为 ' + performed + '，实际 ' + capReviews.length + '）',
  );
  assert.deepEqual(
    roundNumbers(capReviews),
    Array.from({ length: performed }, (_, index) => index + 1),
    '每轮评审必须各有一条带 round 的可重放记录',
  );
  assert.equal(
    capReviews.some((record) => /"status":"exhausted"/.test(jsonOf(record))),
    true,
    '可重放记录必须暴露 exhausted 终态，供宿主在下一步终止循环',
  );

  const expertRecords = records.filter((record) => jsonOf(record).includes(expStep));
  assert.equal(expertRecords.length, 2, '两次专家咨询必须各产出一条可重放记录');
  const replayedThreads = threadIds(expertRecords);
  assert.equal(replayedThreads.length, 2, '可重放专家记录必须暴露 threadId');
  assert.equal(replayedThreads[0], replayedThreads[1], '可重放日志中的执行失败必须路由回同一专家线程');
  assert.ok(
    expertRecords.some(
      (record) => /"phase":"debug"/.test(jsonOf(record)) && jsonOf(record).includes('KeyError: gene_symbol'),
    ),
    '可重放日志必须保存真实执行错误正文与 debug 阶段',
  );
  assert.ok(
    capRecords.some((record) => /"attempt":/.test(jsonOf(record))),
    '可重放日志必须保存尝试记录，供宿主重建步骤历史',
  );

  return { steps: svc.steps ? svc.steps().length : null, performed, replayed: logEvents(snapshot).length };
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', 'harness 角色必须是 evaluationFeedback');
  assert.equal(typeof runTask, 'function', '集成检查必须通过宿主提供的 runTask 驱动真实 Agent 回合');

  const svc = getService(ctx, assert);
  const token = Date.now().toString(36);
  const reviseStep = 'it-revise-' + token;
  const reviewStep = 'it-review-' + token;
  const capStep = 'it-cap-' + token;

  const ATTEMPT_ONE = 'ATTEMPT_ONE_CODE_b31' + token;
  const ATTEMPT_TWO = 'ATTEMPT_TWO_CODE_c42' + token;
  const REVISE_SUGGESTION = 'REVISER_SUGGESTION_d53' + token;
  const OLD_REVIEW_FEEDBACK = 'OLD_REVIEW_FEEDBACK_e64' + token;
  const REVIEW_CURRENT = 'REVIEW_CURRENT_CODE_f75' + token;

  const observed = {
    requests: [],
    events: [],
    notes: [],
    performed: 0,
    refused: false,
    attemptAfterExhaust: false,
    reviewAfterExhaust: false,
    sessionId: null,
    snapshot: null,
    replayError: null,
  };

  const result = await runTask({
    prompt: '按评审循环推进当前分析步骤，并根据反馈修订代码。',
    responses: ['已按评审反馈修订当前步骤代码。'],
    before: (agent) => {
      const session = agentSession(agent);
      assert.ok(session && typeof session.append === 'function', '真实 Agent 必须暴露其真实会话，供机制写入可重放记录');
      observed.sessionId = session.id;

      // Revisable step: attempt rejected with a findable suggestion, then revised.
      callStep(svc, 'beginStep', reviseStep, 'geo-preprocess', session);
      callStep(svc, 'submitAttempt', reviseStep, { code: ATTEMPT_ONE }, session);
      callStep(svc, 'submitReview', reviseStep, { decision: 'rejected', suggestions: [REVISE_SUGGESTION] }, session);
      callStep(svc, 'submitAttempt', reviseStep, { code: ATTEMPT_TWO }, session);
      try {
        callStep(svc, 'requestReview', reviseStep, session);
      } catch (error) {
        observed.notes.push('requestReview(revise) failed: ' + String(error));
      }

      // Review-facing step: one rejected attempt then a new current attempt.
      callStep(svc, 'beginStep', reviewStep, 'clinical-extract', session);
      callStep(svc, 'submitAttempt', reviewStep, { code: 'REVIEW_HISTORY_CODE_g86' + token }, session);
      callStep(svc, 'submitReview', reviewStep, { decision: 'rejected', suggestions: [OLD_REVIEW_FEEDBACK] }, session);
      callStep(svc, 'submitAttempt', reviewStep, { code: REVIEW_CURRENT }, session);
      try {
        callStep(svc, 'requestReview', reviewStep, session);
      } catch (error) {
        observed.notes.push('requestReview(review) failed: ' + String(error));
      }

      // Bounded loop must terminate in the real host.
      callStep(svc, 'beginStep', capStep, 'stat-regression', session);
      let performed = 0;
      let refused = false;
      for (let i = 1; i <= 25; i += 1) {
        if (i > 1) {
          try {
            callStep(svc, 'submitAttempt', capStep, { code: 'CAP_ATTEMPT_' + i }, session);
          } catch {
            refused = true;
            break;
          }
        }
        try {
          callStep(svc, 'submitReview', capStep, { decision: 'rejected', suggestions: ['cap-fix-' + i] }, session);
          performed += 1;
        } catch {
          refused = true;
          break;
        }
      }
      observed.performed = performed;
      observed.refused = refused;
      observed.attemptAfterExhaust = false;
      try {
        callStep(svc, 'submitAttempt', capStep, { code: 'CAP_AFTER_EXHAUST' }, session);
      } catch {
        observed.attemptAfterExhaust = true;
      }
      observed.reviewAfterExhaust = false;
      try {
        callStep(svc, 'submitReview', capStep, { decision: 'approved' }, session);
      } catch {
        observed.reviewAfterExhaust = true;
      }
    },
    after: async (agent, payload) => {
      observed.requests = (payload && payload.requests) || [];
      observed.events = normalizeEvents(payload && payload.events);
      const session = agentSession(agent);
      const sessionId = (session && session.id) || observed.sessionId;
      observed.sessionId = sessionId;
      try {
        observed.snapshot = await ctx.sessionQuery.readSession(sessionId);
      } catch (error) {
        observed.replayError = String(error && (error.message || error));
      }
    },
  });

  const requests = observed.requests.length ? observed.requests : normalizeEvents(result && result.requests);
  const events = observed.events.length ? observed.events : normalizeEvents(result && result.events);
  const promptText = allRequestText(observed.requests.length ? observed.requests : result && result.requests);
  assert.ok(promptText.length > 0, '真实 Agent 回合必须产生模型可见请求');
  assert.ok(events.length > 0, '真实会话必须产生事件日志');
  assert.equal(observed.notes.length, 0, '评审上下文驱动调用不得失败：' + observed.notes.join('; '));

  // ---- A) rejection actually drives the next model-visible context -------
  assert.ok(
    promptText.includes(ATTEMPT_TWO),
    '拒绝后模型上下文必须包含修订后的当前尝试（评审决策未驱动执行）',
  );
  assert.ok(
    promptText.includes(REVISE_SUGGESTION),
    '拒绝后模型上下文必须包含上一条评审建议正文（反馈未进入模型请求）',
  );
  assert.ok(CAVEAT.test(promptText), '修订上下文必须提示评审反馈可能有误');

  // ---- B) reviewer isolation is present in a real session artifact -------
  const stepArtifacts = events.filter((event) => surfaceText(event).includes(reviewStep));
  const isolated = stepArtifacts.filter((event) => {
    const text = surfaceText(event);
    return text.includes(REVIEW_CURRENT) && REVIEW_WORD.test(text) && !text.includes(OLD_REVIEW_FEEDBACK);
  });
  assert.ok(
    isolated.length > 0,
    '真实会话中没有“只含当前尝试、不含同步骤先前反馈”的评审上下文工件',
  );
  const reviserArtifact = stepArtifacts.filter(
    (event) => surfaceText(event).includes(REVIEW_CURRENT) && surfaceText(event).includes(OLD_REVIEW_FEEDBACK),
  );
  assert.ok(reviserArtifact.length > 0, '修订者工件必须同时包含当前尝试与先前评审反馈');

  // ---- C) terminal states block the loop in the real host ----------------
  assert.equal(observed.refused, true, '达到轮数上限后机制必须拒绝继续循环');
  assert.equal(observed.attemptAfterExhaust, true, 'exhausted 步骤不得再接受尝试');
  assert.equal(observed.reviewAfterExhaust, true, 'exhausted 步骤不得再被评审');
  assert.equal(svc.summary(capStep).status, 'exhausted', '宿主可读状态必须为 exhausted');

  // ---- D) decisions are readable from the real, replayable event log -----
  assert.equal(
    observed.replayError,
    null,
    '真实 Agent 回合的会话日志必须可被 sessionQuery 重放：' + String(observed.replayError),
  );
  const records = assertReplayableRecords(assert, observed.snapshot, '真实 Agent 回合');
  const capRecords = records.filter((record) => jsonOf(record).includes(capStep));
  const capReviews = capRecords.filter((record) => /"decision":"rejected"/.test(jsonOf(record)));
  assert.equal(
    capReviews.length,
    observed.performed,
    '真实可重放日志中的评审记录数必须等于实际评审次数（' +
      observed.performed +
      ' vs ' +
      capReviews.length +
      '）',
  );
  assert.deepEqual(
    roundNumbers(capReviews),
    Array.from({ length: observed.performed }, (_, index) => index + 1),
    '真实回合中每轮评审必须各有一条带 round 的可重放记录',
  );
  assert.equal(
    capReviews.every((record) => typeof record.ignorable === 'boolean' && record.ignorable === true),
    true,
    '真实回合的评审记录必须标记 ignorable，宿主才能安全跳过而不拒绝日志',
  );
  assert.equal(
    capReviews.some((record) => /"status":"exhausted"/.test(jsonOf(record))),
    true,
    '真实回合的可重放记录必须暴露 exhausted 终态',
  );
  assert.ok(
    records.filter((record) => jsonOf(record).includes(reviseStep)).length > 0,
    '真实回合必须为被修订步骤写入可重放记录',
  );
  assert.ok(
    records.filter((record) => jsonOf(record).includes(reviewStep)).length > 0,
    '真实回合必须为被评审步骤写入可重放记录',
  );

  return { performed: observed.performed, requests: requests.length, records: records.length };
}