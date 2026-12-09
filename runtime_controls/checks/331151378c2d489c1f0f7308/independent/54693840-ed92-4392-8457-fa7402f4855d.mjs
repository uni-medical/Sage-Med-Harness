// LOCKED: false
/**
 * 独立验收：HetMedAgent 的 evaluationFeedback 角色（论文 Eq.10/11/12/13，Algorithm 1 第 5-16 行）。
 *
 * 论文依据（Why Specialist Models Still Matter, arXiv:2605.29744v1）：
 *   Eq.(10) U = λconf·Uconf + λconflict·Uconflict + λcoherence·Ucoherence，
 *           Uconf = 1 - max_i(c_i)，Uconflict = (1/k) Σ δ_i（k>=2 才存在，单专家时结构缺失），
 *           Ucoherence = 1 - mean_t sim(s_t, s_{t+1})；三等分实验设置 λ=1/3，
 *           分量结构缺失时在剩余分量上重新归一化（Appendix M 同一规则）。
 *   Eq.(11) U <= θ 自主输出；U > θ 升级临床医生复核（含等号边界为自主）。
 *   Eq.(12) θ <- θ + 0.001·(1-2m)，m=1 表示临床医生修改；只有“已升级到 AP 并被解决”的
 *           病例才允许校准——Algorithm 1 第 10-15 行把 Eq.12 放在 else（升级）分支内。
 *   Eq.(13) AIR = F1_autonomous / F1_intervention。
 *
 * 控制流程与集成方式：该 Entry 声明为 evaluationFeedback 服务扩展，不替换 Agent/ReAct
 * 循环、不控制工具调用、不评价临床有效性；它通过 ctx.provide('hetmedEvalFeedback') 暴露
 * Eq.(10)-(13) 的路由与校准结果，宿主在真实回合中读取该结果并写入会话存储。因此集成断言
 * 的是：(a) 真实服务状态完全由任务输入驱动，路由决策随真实反馈改变；(b) 真实 Agent 回合
 * 具有完整 turn/step/request 生命周期，插件不破坏会话重放；(c) 宿主读到的反馈以 SDK 支持的
 * ignorable `plugin:` 记录持久化，且绝不进入模型可见 surface。
 *
 * 与旧检查（repair-54）的差异（详见 review.json）：
 *   - 旧检查在 before 中记录同一 BORDERLINE 证据两次（校准前、校准后），第二次因 θ 下调
 *     路由为 escalate，却又断言“累计 escalations 只 +1”，且 after 中要求路由序列
 *     ['autonomous','escalate','escalate']。按论文与完整记录序列独立重算：total=3、
 *     autonomous=1、escalations=2，故统一为 2，并新增 total = autonomous + escalations
 *     的累计一致性不变量（含从 records 独立重数）。保留全部行为断言与缺陷反例。
 *   - 旧检查只要求 θ 落在实现声明的 [min,max] 内并逐次驱动到边界；本检查保留边界语义，
 *     但不硬编码 max 取值：改为在到达上界后验证 U=1 的证据仍能触发 Eq.11 升级，从而由
 *     行为反推出 max<1（θ=1 会永久关闭升级通道）。默认 θ=0.5 与步长 0.001 仍按论文断言。
 *   - 会话事件注入仍不使用自定义非 ignorable 事件（v4 存储只保留发布类型与 ignorable
 *     `plugin:` 记录），观察输入走 Entry 声明的真实服务接口，真实回合走 runTask。
 */

const SERVICE = 'hetmedEvalFeedback';
const THETA0 = 0.5;
const PAPER_STEP = 0.001;
const EPS = 1e-9;

// U = (0.5 + 0.5 + 0.5)/3 = 0.5：与默认 θ 相等，用于 Eq.11 的含等号边界。
const BORDERLINE = {confidences: [0.5], conflictScores: [0.5, 0.5], stepSimilarities: [0.5]};
// Uconf=0.8, Uconflict=0.8, Ucoherence=0.7 => U = 2.3/3 ≈ 0.7667 > θ0。
const ESCALATING = {confidences: [0.2], conflictScores: [0.7, 0.9], stepSimilarities: [0.2, 0.4]};
// 三分量：Uconf=0.1, Uconflict=0.4, Ucoherence=0.4 => U = 0.3。
const THREE = {confidences: [0.9, 0.7], conflictScores: [0.2, 0.4, 0.6], stepSimilarities: [0.5, 0.7]};
// 单专家：Uconflict 结构缺失；Uconf=0.25, Ucoherence=0.5 => 重新归一化 U = 0.375。
const SINGLE = {confidences: [0.75], conflictScores: [], stepSimilarities: [0.4, 0.6]};
// 最大不确定性 U = 1（1+1+1)/3，用于验证上界钳制后升级通道仍可达。
const MAXIMAL = {confidences: [0], conflictScores: [1, 1], stepSimilarities: [0]};
const EMPTY = {confidences: [], conflictScores: [], stepSimilarities: []};

function near(actual, expected, label, assert, eps = EPS) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: expected ${expected}, got ${actual}`);
}

function getService(ctx) {
  const reflect = ctx && ctx.reflect;
  return reflect && typeof reflect.get === 'function' ? reflect.get(SERVICE) : undefined;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 独立公式（不导入插件实现）：按 Eq.10 及分量缺失归一化重算期望值。 */
function expectedComposite(observation) {
  const conf = observation.confidences.length > 0 ? 1 - Math.max(...observation.confidences) : null;
  const conflict = observation.conflictScores.length >= 2
    ? observation.conflictScores.reduce((sum, value) => sum + value, 0) / observation.conflictScores.length
    : null;
  const coherence = observation.stepSimilarities.length > 0
    ? 1 - observation.stepSimilarities.reduce((sum, value) => sum + value, 0) / observation.stepSimilarities.length
    : null;
  const present = [['conf', conf], ['conflict', conflict], ['coherence', coherence]]
    .filter(([, value]) => value !== null);
  if (present.length === 0) return {conf, conflict, coherence, value: null, weights: {}};
  const weight = 1 / present.length;
  const value = present.reduce((sum, [, component]) => sum + weight * component, 0);
  const weights = Object.fromEntries(present.map(([key]) => [key, weight]));
  return {conf, conflict, coherence, value, weights};
}

/** 记录序列的一致性不变量：累计计数必须等于完整记录序列的独立重数。 */
function checkLedger(snapshot, assert, label) {
  const counts = snapshot.counts;
  const records = Array.isArray(snapshot.records) ? snapshot.records : [];
  assert.equal(counts.total, records.length, `${label}: total equals the number of recorded observations`);
  const autonomous = records.filter((record) => record.route === 'autonomous').length;
  const escalations = records.filter((record) => record.route === 'escalate').length;
  assert.equal(counts.autonomous, autonomous, `${label}: autonomous count recomputed from every record`);
  assert.equal(counts.escalations, escalations, `${label}: escalation count recomputed from every record`);
  assert.equal(counts.total, counts.autonomous + counts.escalations,
    `${label}: every observation is either autonomous or escalated (no third bucket)`);
  assert.ok(counts.reviews <= counts.escalations, `${label}: reviews cannot exceed escalated cases`);
  assert.ok(counts.modifications <= counts.reviews, `${label}: modifications cannot exceed reviews`);
  for (const record of records) {
    assert.ok(record.route === 'autonomous' || record.route === 'escalate',
      `${label}: record route is one of the two Eq.11 branches`);
    assert.ok(record.uncertainty === null
      || (typeof record.uncertainty === 'number' && record.uncertainty >= 0 && record.uncertainty <= 1),
    `${label}: recorded U is null or in [0,1]`);
    assert.ok(record.threshold >= snapshot.min && record.threshold <= snapshot.max,
      `${label}: each record stores a theta inside the declared bounds`);
    if (record.reviewed) {
      assert.equal(record.route, 'escalate',
        `${label}: only escalated cases can be resolved by the clinician agent (Eq.12 premise)`);
    }
  }
  assert.ok(snapshot.threshold >= snapshot.min && snapshot.threshold <= snapshot.max,
    `${label}: live theta stays inside the declared bounds`);
}

function requestMessageTexts(request) {
  const texts = [];
  for (const message of (request && request.messages) || []) {
    const content = message && message.content;
    if (typeof content === 'string') texts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
      }
    }
  }
  return texts;
}

function messageText(data) {
  const content = data && data.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('\n');
}

/** assistant/message 的正文在 event.data.message.content。 */
function assistantText(event) {
  return messageText(event && event.data && event.data.message);
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'evaluationFeedback', 'entry must be reviewed under its declared evaluationFeedback role');
  assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'), 'a real catalog entry id is required');
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'a real DSH ctx with ctx.reflect.get is required');

  const service = getService(ctx);
  assert.ok(
    service && typeof service.evaluate === 'function' && typeof service.applyReview === 'function'
    && typeof service.snapshot === 'function' && typeof service.air === 'function',
    `plugin must provide the real '${SERVICE}' service with evaluate/applyReview/snapshot/air`,
  );

  const s0 = service.snapshot();
  near(s0.threshold, THETA0, 'paper default intervention threshold theta=0.5', assert);
  near(s0.step, PAPER_STEP, 'paper Eq.(12) calibration step 0.001', assert);
  assert.ok(typeof s0.min === 'number' && typeof s0.max === 'number'
    && Number.isFinite(s0.min) && Number.isFinite(s0.max)
    && s0.min >= 0 && s0.max <= 1 && s0.min < s0.max,
  'threshold bounds must be explicit and valid');
  assert.ok(s0.threshold >= s0.min && s0.threshold <= s0.max,
    'paper default theta=0.5 must lie inside the declared bounds');
  assert.equal(s0.counts.total, 0, 'a fresh evaluation profile holds no prior observations');
  assert.equal(s0.counts.autonomous, 0, 'a fresh profile has no autonomous records');
  assert.equal(s0.counts.escalations, 0, 'a fresh profile has no escalated records');
  checkLedger(s0, assert, 'initial state');

  let theta = s0.threshold;
  const expectTheta = (label) => near(service.threshold, theta, label, assert);
  const stepTheta = (modified) => {
    theta = clamp(theta + PAPER_STEP * (1 - 2 * modified), s0.min, s0.max);
  };

  // 1) Eq.10 三分量等权：U = (0.1 + 0.4 + 0.4)/3 = 0.3，低于 θ 自主。
  const expectedThree = expectedComposite(THREE);
  near(expectedThree.value, 0.3, 'independent recomputation of the three-component fixture', assert);
  const three = service.evaluate(THREE);
  near(three.components.conf, 0.1, 'Uconf = 1 - max(confidence)', assert);
  near(three.components.conflict, 0.4, 'Uconflict = mean(conflictScores)', assert);
  near(three.components.coherence, 0.4, 'Ucoherence = 1 - mean(stepSimilarities)', assert);
  near(three.uncertainty, expectedThree.value, 'composite equals the independent equal-weight recomputation', assert);
  assert.deepEqual([...three.usedComponents].sort(), ['coherence', 'conf', 'conflict'], 'all three components used');
  near(three.weights.conf, 1 / 3, 'normalised lambda conf', assert);
  near(three.weights.conflict, 1 / 3, 'normalised lambda conflict', assert);
  near(three.weights.coherence, 1 / 3, 'normalised lambda coherence', assert);
  assert.equal(three.route, 'autonomous', 'U=0.30 below theta routes autonomous');
  assert.equal(three.threshold, THETA0, 'record stores the threshold in force');

  // 2) Eq.10 缺失分量归一化：单专家时 Uconflict 结构缺失，λ 在 conf/coherence 上各取 1/2。
  const expectedSingle = expectedComposite(SINGLE);
  const single = service.evaluate(SINGLE);
  assert.equal(single.components.conflict, null, 'single specialist has no conflict component');
  near(single.components.conf, 0.25, 'single-specialist Uconf', assert);
  near(single.components.coherence, 0.5, 'single-specialist Ucoherence', assert);
  near(single.uncertainty, expectedSingle.value, 'renormalised composite (0.25+0.5)/2', assert);
  near(single.uncertainty, 0.375, 'renormalised composite is 0.375', assert);
  assert.deepEqual([...single.usedComponents].sort(), ['coherence', 'conf'], 'only present components are used');
  near(single.weights.conf, 0.5, 'renormalised conf weight', assert);
  near(single.weights.coherence, 0.5, 'renormalised coherence weight', assert);
  assert.equal(single.weights.conflict, undefined, 'missing component receives no weight');
  assert.equal(single.route, 'autonomous', 'renormalised U=0.375 stays autonomous');

  // 3) Eq.11 含等号边界：U == θ 自主；U > θ 升级。
  const border1 = service.evaluate(BORDERLINE);
  near(border1.uncertainty, THETA0, 'borderline U equals theta', assert);
  assert.equal(border1.route, 'autonomous', 'U <= theta routes autonomously (boundary inclusive)');

  const escalate = service.evaluate(ESCALATING);
  near(escalate.uncertainty, 2.3 / 3, 'escalating composite 2.3/3', assert);
  assert.ok(escalate.uncertainty > THETA0, 'escalating evidence exceeds the default theta');
  assert.equal(escalate.route, 'escalate', 'U > theta escalates to clinician review');

  let snapshot = service.snapshot();
  assert.equal(snapshot.counts.total, 4, 'four observations recorded so far');
  assert.equal(snapshot.counts.autonomous, 3, 'three autonomous observations so far');
  assert.equal(snapshot.counts.escalations, 1, 'one escalated observation so far');
  checkLedger(snapshot, assert, 'after routing fixtures');

  // 4) Eq.12 正向（m=1）：θ 下调一个步长；同一证据因此跨越阈值。
  const reviewsBefore = service.snapshot().counts.reviews;
  const modificationsBefore = service.snapshot().counts.modifications;
  service.applyReview(escalate.id, 1);
  stepTheta(1);
  expectTheta('theta -> theta + step*(1-2m), m=1');
  near(theta, THETA0 - PAPER_STEP, 'paper step: modified case lowers theta to 0.499', assert);
  snapshot = service.snapshot();
  assert.equal(snapshot.counts.reviews, reviewsBefore + 1, 'review counter advanced');
  assert.equal(snapshot.counts.modifications, modificationsBefore + 1, 'modification counter advanced');
  const reviewedRecord = snapshot.records.find((record) => record.id === escalate.id);
  assert.equal(reviewedRecord.reviewed, true, 'escalated record marked reviewed');
  assert.equal(reviewedRecord.modified, 1, 'review stores the clinician modification flag');

  const border2 = service.evaluate(BORDERLINE);
  near(border2.uncertainty, border1.uncertainty, 'identical evidence yields identical U', assert);
  assert.equal(border2.route, 'escalate', 'same U now exceeds the reduced theta: real feedback changed routing');
  assert.equal(border2.threshold, theta, 'second record used the calibrated theta');
  assert.equal(border1.threshold, THETA0, 'first record used the pre-review theta');
  snapshot = service.snapshot();
  assert.equal(snapshot.counts.total, 5, 'the post-feedback observation is recorded');
  assert.equal(snapshot.counts.autonomous, 3, 'post-feedback escalation does not add an autonomous record');
  assert.equal(snapshot.counts.escalations, 2, 'both escalated records are counted independently');
  checkLedger(snapshot, assert, 'after feedback-driven escalation');

  // 5) Eq.12 前提：只有升级病例的复核可以校准 θ；对自主记录的复核不得移动 θ。
  const gated = service.evaluate(THREE);
  assert.equal(gated.route, 'autonomous', 'low-uncertainty record is autonomous');
  const thetaBeforeGate = service.threshold;
  const countsBeforeGate = service.snapshot().counts;
  try {
    service.applyReview(gated.id, 1);
  } catch {
    /* 显式拒绝是合法契约；下面只要求状态未被校准。 */
  }
  const afterGate = service.snapshot();
  near(afterGate.threshold, thetaBeforeGate, 'Eq.12: reviewing a non-escalated case must not recalibrate theta', assert);
  assert.equal(afterGate.counts.modifications, countsBeforeGate.modifications,
    'Eq.12: a non-escalated case cannot count as a clinician modification');
  const gatedAfter = afterGate.records.find((record) => record.id === gated.id);
  assert.equal(gatedAfter.route, 'autonomous', 'rejected review does not re-route the autonomous record');
  assert.notEqual(gatedAfter.reviewed, true, 'an autonomous record is never resolved as a clinician review');
  checkLedger(afterGate, assert, 'after gated review');

  // 6) Eq.12 接受（m=0）上调 θ，且复核作用于升级记录。
  const escalate2 = service.evaluate(ESCALATING);
  assert.equal(escalate2.route, 'escalate', 'second high-uncertainty case escalates');
  const reviewsBeforeAccept = service.snapshot().counts.reviews;
  const modificationsBeforeAccept = service.snapshot().counts.modifications;
  service.applyReview(escalate2.id, 0);
  stepTheta(0);
  expectTheta('theta increases on accepted review');
  snapshot = service.snapshot();
  assert.equal(snapshot.counts.reviews, reviewsBeforeAccept + 1, 'accepted review advances the review counter');
  assert.equal(snapshot.counts.modifications, modificationsBeforeAccept, 'accepted review is not a modification');
  assert.equal(snapshot.records.find((record) => record.id === escalate2.id).reviewed, true,
    'review targets the escalated record');
  checkLedger(snapshot, assert, 'after accepted review');

  // 7) 非法输入不得改变状态。
  assert.throws(() => service.applyReview('missing-record-id', 0), 'unknown record id is rejected');
  const invalidRecord = service.evaluate(ESCALATING);
  const countsBeforeInvalid = service.snapshot().counts;
  const thetaBeforeInvalid = service.threshold;
  assert.throws(() => service.applyReview(invalidRecord.id, 3), 'invalid modified flag is rejected');
  const afterInvalid = service.snapshot();
  near(afterInvalid.threshold, thetaBeforeInvalid, 'invalid flag does not recalibrate theta', assert);
  assert.equal(afterInvalid.counts.reviews, countsBeforeInvalid.reviews,
    'invalid flag does not advance review counter');
  assert.equal(afterInvalid.records.find((record) => record.id === invalidRecord.id).reviewed, false,
    'invalid flag does not mark the escalated record reviewed');
  checkLedger(afterInvalid, assert, 'after invalid review attempt');

  // 8) Eq.13 AIR = F1_autonomous / F1_intervention。
  near(service.air(0.89, 0.543), 0.89 / 0.543, 'AIR = F1_autonomous / F1_intervention', assert);
  assert.equal(service.air(0.5, 0), null, 'AIR is null when intervention F1 is zero');
  assert.equal(service.air(0.5, -0.2), null, 'AIR rejects a negative intervention F1');
  assert.equal(service.air(-1, 0.5), null, 'AIR rejects negative autonomous F1');
  assert.equal(service.air('x', 0.5), null, 'AIR rejects non-numeric F1');

  // 9) 无可用分量：不得自主放行（缺证据不能当作低不确定性）。
  const totalBeforeEmpty = service.snapshot().counts.total;
  const autonomousBeforeEmpty = service.snapshot().counts.autonomous;
  const empty = service.evaluate(EMPTY);
  assert.equal(empty.uncertainty, null, 'no applicable component yields no composite U');
  assert.equal(empty.route, 'escalate', 'absence of any uncertainty evidence cannot be autonomous');
  snapshot = service.snapshot();
  assert.equal(snapshot.counts.total, totalBeforeEmpty + 1, 'empty observation is still recorded');
  assert.equal(snapshot.counts.autonomous, autonomousBeforeEmpty, 'empty observation is not counted autonomous');
  checkLedger(snapshot, assert, 'after empty observation');

  // 10) 阈值上界：驱动到上界后，U=1 的证据仍必须可升级（Eq.11 通道不能被校准关闭）。
  const upSteps = Math.ceil((s0.max - service.threshold) / s0.step) + 2;
  for (let index = 0; index < upSteps; index += 1) {
    const maximal = service.evaluate(MAXIMAL);
    near(maximal.uncertainty, 1, 'maximal evidence yields U=1', assert);
    assert.equal(maximal.route, 'escalate', 'U=1 always exceeds theta, so Eq.11 escalation remains reachable');
    service.applyReview(maximal.id, 0);
    stepTheta(0);
  }
  near(service.threshold, s0.max, 'theta is clamped at the declared upper bound', assert);
  assert.ok(service.threshold < 1, 'upper bound below 1 keeps the Eq.11 escalation channel open');
  service.applyReview(service.evaluate(MAXIMAL).id, 0);
  near(service.threshold, s0.max, 'theta stays at the upper bound', assert);

  // 11) 阈值下界：连续修改驱动到 min，不得更低。
  const downSteps = Math.ceil((s0.max - s0.min) / s0.step) + 2;
  for (let index = 0; index < downSteps; index += 1) {
    service.applyReview(service.evaluate(MAXIMAL).id, 1);
    stepTheta(1);
  }
  near(service.threshold, s0.min, 'theta is clamped at the declared lower bound', assert);
  service.applyReview(service.evaluate(MAXIMAL).id, 1);
  near(service.threshold, s0.min, 'theta stays at the lower bound', assert);
  assert.ok(service.threshold >= 0, 'theta never becomes negative');

  snapshot = service.snapshot();
  assert.equal(snapshot.counts.total, snapshot.counts.autonomous + snapshot.counts.escalations,
    'cumulative total equals the independently recounted autonomous + escalated records');
  checkLedger(snapshot, assert, 'final state');
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'evaluationFeedback', 'integration must run under the declared evaluationFeedback role');
  assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'), 'a real catalog entry id is required');
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'real DSH context required');
  assert.equal(typeof runTask, 'function', 'host must provide runTask with deterministic model responses');
  assert.ok(ctx.loader && typeof ctx.loader.import === 'function',
    'host Loader is required to obtain the SDK appendPluginRecord contract');

  const service = getService(ctx);
  assert.ok(service && typeof service.evaluate === 'function' && typeof service.applyReview === 'function'
    && typeof service.snapshot === 'function', `plugin must install the real '${SERVICE}' service`);
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function',
    'native ctx.sessionQuery.readSession is required to replay the stored session');

  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk.appendPluginRecord, 'function', 'SDK exposes appendPluginRecord for ignorable plugin records');
  assert.ok(sdk.KNOWN_SESSION_EVENT_TYPES && typeof sdk.KNOWN_SESSION_EVENT_TYPES.has === 'function',
    'SDK exposes KNOWN_SESSION_EVENT_TYPES for storage-contract validation');

  const s0 = service.snapshot();
  near(s0.threshold, THETA0, 'integration starts from paper theta=0.5', assert);
  near(s0.step, PAPER_STEP, 'integration uses the paper calibration step', assert);
  checkLedger(s0, assert, 'fresh integration profile');
  const counts0 = {...s0.counts};
  assert.equal(counts0.total, 0, 'fresh integration profile holds no prior evaluation observations');

  const AUDIT_TYPE = 'plugin:hetmed-eval-feedback/audit';
  const AUDIT_MARKER = 'HETMED_EVAL_ROUTE_PROBE';
  const prompt = '请依据当前评价反馈说明下一步动作。';
  const answer = '已记录评价反馈：需要临床医生复核时升级，否则给出自主建议。';
  let hostRead = null;

  const result = await runTask({
    prompt,
    responses: [answer],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function',
        'before hook receives a real Agent with a real session');
      assert.ok(typeof agent.session.id === 'string' && agent.session.id.length > 0, 'real session id');
      assert.ok(agent.session.header && typeof agent.session.header.cwd === 'string'
        && agent.session.header.cwd.length > 0,
      'real session exposes its working directory');

      // 真实任务输入进入机制：同一证据在真实反馈前后必须给出不同的 Eq.11 路由。
      const first = service.evaluate(BORDERLINE);
      near(first.uncertainty, THETA0, 'borderline U for the real task', assert);
      assert.equal(first.route, 'autonomous', 'first identical evidence is autonomous at the default theta');
      const escalated = service.evaluate(ESCALATING);
      assert.equal(escalated.route, 'escalate', 'escalating evidence reaches the escalate branch');
      const thetaBefore = service.threshold;
      near(thetaBefore, THETA0, 'theta before real feedback', assert);

      // 真实反馈（临床医生修改）-> Eq.(12) 校准。
      service.applyReview(escalated.id, 1);
      const thetaAfter = service.threshold;
      near(thetaAfter, THETA0 - PAPER_STEP, 'real clinician modification lowered theta', assert);

      const later = service.evaluate(BORDERLINE);
      near(later.uncertainty, first.uncertainty, 'identical evidence before and after feedback', assert);
      assert.equal(later.route, 'escalate',
        'feedback changed the host-readable routing for identical evidence, not the evidence itself');
      assert.equal(first.threshold, thetaBefore, 'pre-feedback record stored the default theta');
      assert.equal(later.threshold, thetaAfter, 'post-feedback record stored the calibrated theta');

      const snapshot = service.snapshot();
      assert.equal(snapshot.counts.total, counts0.total + 3, 'plugin recorded all three real task observations');
      assert.equal(snapshot.counts.autonomous, counts0.autonomous + 1,
        'exactly one of the three observations stayed autonomous');
      assert.equal(snapshot.counts.escalations, counts0.escalations + 2,
        'the escalating observation and the post-feedback repeat are both escalated');
      assert.equal(snapshot.counts.total, snapshot.counts.autonomous + snapshot.counts.escalations,
        'the real-task ledger accounts for every observation');
      assert.equal(snapshot.counts.reviews, counts0.reviews + 1, 'real review recorded');
      assert.equal(snapshot.counts.modifications, counts0.modifications + 1, 'real modification recorded');
      assert.deepEqual(snapshot.records.slice(-3).map((record) => record.route),
        ['autonomous', 'escalate', 'escalate'],
        'routing sequence follows from the real feedback, not from a queue length');
      checkLedger(snapshot, assert, 'real task ledger');

      hostRead = {route: later.route, theta: thetaAfter, uncertainty: later.uncertainty};
      // 宿主把读到的反馈写成 SDK 支持的 ignorable 审计记录，可重放且不进入模型 surface。
      const seq = sdk.appendPluginRecord(agent.session, AUDIT_TYPE, {
        marker: AUDIT_MARKER,
        route: later.route,
        theta: thetaAfter,
        uncertainty: later.uncertainty,
      });
      assert.ok(Number.isInteger(seq), 'SDK committed the host feedback record as an ignorable plugin record');
    },
    async after(agent, {requests, events}) {
      assert.ok(hostRead, 'before hook must read the mechanism state');
      const types = (events || []).map((event) => event && event.type);
      for (const required of ['turn/start', 'turn/end', 'step/start', 'step/end', 'request/header']) {
        assert.ok(types.includes(required), `real Agent turn must persist ${required}`);
      }
      const countOf = (type) => types.filter((value) => value === type).length;
      assert.ok(countOf('step/start') >= 1, 'the real turn ran at least one step');
      assert.equal(countOf('turn/start'), countOf('turn/end'), 'turn lifecycle is balanced');
      assert.equal(countOf('step/start'), countOf('step/end'), 'step lifecycle is balanced');

      assert.ok(Array.isArray(requests) && requests.length >= 1, 'real model request captured');
      const firstTexts = requestMessageTexts(requests[0]);
      assert.ok(firstTexts.some((text) => text.includes(prompt)), 'the real model request carries the task prompt');
      assert.equal(firstTexts.filter((text) => text.includes(prompt)).length, 1,
        'the task prompt appears exactly once in a single request body (no duplicated injection)');
      assert.ok(!requests.some((request) => requestMessageTexts(request).some((text) => text.includes(AUDIT_MARKER))),
        'ignorable plugin record never enters the model-visible surface');

      // 机制状态在真实回合后保持，且原生 turn 事件没有被误读成评价观测。
      const snapshot = service.snapshot();
      assert.equal(snapshot.counts.total, counts0.total + 3, 'mechanism state survives the real Agent turn');
      assert.equal(snapshot.counts.total, snapshot.counts.autonomous + snapshot.counts.escalations,
        'cumulative counts remain consistent after the real turn');
      near(snapshot.threshold, hostRead.theta, 'calibrated theta survives the real Agent turn', assert);
      checkLedger(snapshot, assert, 'post-turn ledger');
      assert.deepEqual(snapshot.records.slice(-3).map((record) => record.route),
        ['autonomous', 'escalate', 'escalate'],
        'host-observable routing sequence reflects feedback across the real turn');

      // 原生会话重放：所有事件必须是已发布类型或 ignorable `plugin:` 记录。
      const sessionId = agent && agent.session && agent.session.id;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'replayed session id');
      let stored;
      try {
        stored = await ctx.sessionQuery.readSession(sessionId);
      } catch (error) {
        assert.ok(false, `stored session ${sessionId} must replay: ${error && error.message}`);
        return;
      }
      assert.ok(stored && Array.isArray(stored.events) && stored.events.length > 0, 'replayed session log is non-empty');
      for (const [index, event] of stored.events.entries()) {
        const known = sdk.KNOWN_SESSION_EVENT_TYPES.has(event.type);
        const pluginRecord = event.ignorable === true && typeof event.type === 'string' && event.type.startsWith('plugin:');
        assert.ok(known || pluginRecord,
          `stored event ${index} type ${JSON.stringify(event.type)} must be a released type or an ignorable plugin record`);
      }
      const audit = stored.events.find((event) => event.type === AUDIT_TYPE);
      assert.ok(audit, 'host feedback record persisted in the replayed log');
      assert.equal(audit.ignorable, true, 'host feedback record is marked ignorable');
      assert.equal(audit.data.marker, AUDIT_MARKER, 'host feedback record keeps its payload');
      assert.equal(audit.data.route, hostRead.route, 'host feedback record stores the route read from the service');
      near(audit.data.theta, hostRead.theta, 'host feedback record stores the calibrated theta', assert);
      near(audit.data.uncertainty, hostRead.uncertainty, 'host feedback record stores the uncertainty', assert);
      assert.ok(stored.events.some((event) => event.type === 'turn/end'), 'replayed log carries a complete turn');
      const assistant = stored.events.find((event) => event.type === 'assistant/message');
      assert.ok(assistant, 'assistant message persisted in the replayed log');
      assert.ok(assistantText(assistant).includes(answer),
        'deterministic model answer persisted per event type contract');
      const userMessages = stored.events.filter((event) => event.type === 'user/message');
      const promptMessage = userMessages.find((event) => messageText(event.data).includes(prompt));
      assert.ok(promptMessage, 'the task prompt is persisted as a real user message');
      assert.equal(promptMessage.data.message, undefined,
        'user/message stores the UserMessage directly in event.data, not wrapped in data.message');
      assert.ok(promptMessage.data.content !== undefined,
        'the persisted user message body lives in event.data.content');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length > 0,
    'runTask must expose raw model requests');
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask must expose raw session events');
}