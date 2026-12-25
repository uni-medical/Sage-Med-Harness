function checkRole(role, assert) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  checkRole(role, assert);

  const routing = ctx.reflect.get('fracmasRouting');
  assert.ok(routing, 'fracmasRouting service must be registered');
  assert.equal(typeof routing.handle, 'function');
  assert.equal(typeof routing.getRunState, 'function');
  assert.equal(typeof routing.registerDirectHandler, 'function');
  assert.equal(typeof routing.registerVerifiedPipeline, 'function');
  assert.equal(typeof routing.setEnabled, 'function');
  assert.equal(typeof routing.getEnabled, 'function');
  assert.equal(typeof routing.clearRunState, 'function');

  const tag = globalThis.crypto.randomUUID();
  const adminId = 'runtime-admin-' + tag;
  const adminRepeatId = 'runtime-admin-repeat-' + tag;
  const radiographId = 'runtime-radiograph-' + tag;
  const disabledAdminId = 'runtime-disabled-admin-' + tag;
  const disabledRadiographId = 'runtime-disabled-radiograph-' + tag;
  const missingId = 'runtime-missing-type-' + tag;
  const unknownId = 'runtime-unknown-type-' + tag;
  const pipelineErrorId = 'runtime-pipeline-error-' + tag;
  const noPipelineId = 'runtime-no-pipeline-' + tag;
  const noDirectId = 'runtime-no-direct-' + tag;

  const allIds = [
    adminId, adminRepeatId, radiographId, disabledAdminId, disabledRadiographId,
    missingId, unknownId, pipelineErrorId, noPipelineId, noDirectId
  ];

  const directCalls = [];
  const pipelineCalls = [];

  let previousEnabled = null;
  let enabledSaved = false;
  let previousDirect = null;
  let directSaved = false;
  let previousPipeline = null;
  let pipelineSaved = false;

  try {
    previousEnabled = routing.getEnabled();
    enabledSaved = true;

    previousDirect = routing.registerDirectHandler((request) => {
      directCalls.push(request);
      return { synthetic: 'direct', requestId: request.requestId };
    });
    directSaved = true;

    const verifiedPipeline = (request) => {
      pipelineCalls.push(request);
      if (request.requestId === pipelineErrorId) {
        throw new Error('synthetic pipeline failure');
      }
      return { synthetic: 'verified', requestId: request.requestId };
    };
    previousPipeline = routing.registerVerifiedPipeline(verifiedPipeline);
    pipelineSaved = true;

    routing.setEnabled(true);

    // 原文规则：administrative 仅走直接处理器，不调用下游已验证流水线。
    const adminDirectStart = directCalls.length;
    const adminPipelineStart = pipelineCalls.length;
    const adminRequest = {
      requestId: adminId,
      requestType: 'administrative',
      syntheticContext: { painLevel: 4 }
    };
    const admin = await routing.handle(adminRequest);
    assert.equal(admin.state, 'administrative-direct');
    assert.equal(admin.route, 'administrative-direct');
    assert.equal(admin.blockDirectLlm, false);
    assert.equal(admin.allowDirectLlm, false);
    assert.equal(admin.action, 'direct');
    assert.equal(admin.ok, true);
    assert.equal(directCalls.length - adminDirectStart, 1);
    assert.equal(pipelineCalls.length - adminPipelineStart, 0);
    assert.equal(directCalls[directCalls.length - 1], adminRequest);
    assert.equal(admin.result?.synthetic, 'direct');
    assert.equal(admin.result?.requestId, adminId);
    const adminRun = routing.getRunState(adminId);
    assert.ok(adminRun);
    assert.equal(adminRun.action, 'direct');
    assert.equal(adminRun.result?.requestId, adminId);

    // 相同类型的另一请求必须得到同一路由状态转移。
    const repeatDirectStart = directCalls.length;
    const repeatPipelineStart = pipelineCalls.length;
    const adminRepeat = await routing.handle({
      requestId: adminRepeatId,
      requestType: 'administrative'
    });
    assert.equal(adminRepeat.state, admin.state);
    assert.equal(adminRepeat.route, admin.route);
    assert.equal(adminRepeat.blockDirectLlm, admin.blockDirectLlm);
    assert.equal(adminRepeat.allowDirectLlm, admin.allowDirectLlm);
    assert.equal(adminRepeat.action, admin.action);
    assert.equal(directCalls.length - repeatDirectStart, 1);
    assert.equal(pipelineCalls.length - repeatPipelineStart, 0);

    // 原文规则：radiograph-assessment 只走已验证流水线，并阻断无约束参数化 LLM 直答。
    const radiographDirectStart = directCalls.length;
    const radiographPipelineStart = pipelineCalls.length;
    const radiographRequest = {
      requestId: radiographId,
      requestType: 'radiograph-assessment',
      uploadedRadiograph: { syntheticImageRef: 'synthetic-image-' + tag }
    };
    const radiograph = await routing.handle(radiographRequest);
    assert.equal(radiograph.state, 'radiograph-verified');
    assert.equal(radiograph.route, 'verified-pipeline');
    assert.equal(radiograph.blockDirectLlm, true);
    assert.equal(radiograph.allowDirectLlm, false);
    assert.equal(radiograph.action, 'verified-pipeline');
    assert.equal(radiograph.ok, true);
    assert.equal(directCalls.length - radiographDirectStart, 0);
    assert.equal(pipelineCalls.length - radiographPipelineStart, 1);
    assert.equal(pipelineCalls[pipelineCalls.length - 1], radiographRequest);
    assert.equal(radiograph.result?.synthetic, 'verified');
    assert.equal(radiograph.result?.requestId, radiographId);
    const radiographRun = routing.getRunState(radiographId);
    assert.ok(radiographRun);
    assert.equal(radiographRun.action, 'verified-pipeline');
    assert.equal(radiographRun.blockDirectLlm, true);

    // 原文规则：禁用时返回 host-default、允许直答且不调用任何分支。
    routing.setEnabled(false);
    const disabledDirectStart = directCalls.length;
    const disabledPipelineStart = pipelineCalls.length;
    const disabledAdmin = await routing.handle({
      requestId: disabledAdminId,
      requestType: 'administrative'
    });
    const disabledRadiograph = await routing.handle({
      requestId: disabledRadiographId,
      requestType: 'radiograph-assessment'
    });
    assert.equal(disabledAdmin.route, 'host-default');
    assert.equal(disabledAdmin.blockDirectLlm, false);
    assert.equal(disabledAdmin.allowDirectLlm, true);
    assert.equal(disabledAdmin.action, 'none');
    assert.equal(disabledRadiograph.route, 'host-default');
    assert.equal(disabledRadiograph.blockDirectLlm, false);
    assert.equal(disabledRadiograph.allowDirectLlm, true);
    assert.equal(disabledRadiograph.action, 'none');
    assert.equal(directCalls.length - disabledDirectStart, 0);
    assert.equal(pipelineCalls.length - disabledPipelineStart, 0);

    routing.setEnabled(true);

    // 原文规则：缺失或未知请求类型进入 halted 并阻断直答。
    const missingDirectStart = directCalls.length;
    const missingPipelineStart = pipelineCalls.length;
    const missing = await routing.handle({ requestId: missingId });
    assert.equal(missing.state, 'halted');
    assert.equal(missing.blockDirectLlm, true);
    assert.equal(missing.allowDirectLlm, false);
    assert.equal(missing.action, 'none');
    assert.equal(directCalls.length - missingDirectStart, 0);
    assert.equal(pipelineCalls.length - missingPipelineStart, 0);
    const missingRun = routing.getRunState(missingId);
    assert.ok(missingRun);
    assert.equal(missingRun.state, 'halted');

    const unknownDirectStart = directCalls.length;
    const unknownPipelineStart = pipelineCalls.length;
    const unknown = await routing.handle({
      requestId: unknownId,
      requestType: 'unrecognized-request-type-' + tag
    });
    assert.equal(unknown.state, 'halted');
    assert.equal(unknown.blockDirectLlm, true);
    assert.equal(unknown.allowDirectLlm, false);
    assert.equal(unknown.action, 'none');
    assert.equal(directCalls.length - unknownDirectStart, 0);
    assert.equal(pipelineCalls.length - unknownPipelineStart, 0);

    // 已验证流水线抛错时不得回退到直接处理器。
    const errorDirectStart = directCalls.length;
    const errorPipelineStart = pipelineCalls.length;
    const failedPipeline = await routing.handle({
      requestId: pipelineErrorId,
      requestType: 'radiograph-assessment'
    });
    assert.equal(failedPipeline.route, 'verified-pipeline');
    assert.equal(failedPipeline.blockDirectLlm, true);
    assert.equal(failedPipeline.allowDirectLlm, false);
    assert.equal(failedPipeline.action, 'verified-pipeline');
    assert.equal(failedPipeline.ok, false);
    assert.equal(directCalls.length - errorDirectStart, 0);
    assert.equal(pipelineCalls.length - errorPipelineStart, 1);

    // 未注册已验证流水线时仅阻断，不得回退到无约束参数化直答。
    const savedPipeline = routing.registerVerifiedPipeline(null);
    const noPipelineDirectStart = directCalls.length;
    const noPipelinePipelineStart = pipelineCalls.length;
    const noPipeline = await routing.handle({
      requestId: noPipelineId,
      requestType: 'radiograph-assessment'
    });
    assert.equal(noPipeline.route, 'verified-pipeline');
    assert.equal(noPipeline.blockDirectLlm, true);
    assert.equal(noPipeline.allowDirectLlm, false);
    assert.equal(noPipeline.action, 'blocked');
    assert.equal(noPipeline.ok, false);
    assert.equal(directCalls.length - noPipelineDirectStart, 0);
    assert.equal(pipelineCalls.length - noPipelinePipelineStart, 0);
    routing.registerVerifiedPipeline(savedPipeline);

    // 未注册直接处理器时行政查询阻断，不得误调用已验证流水线。
    const savedDirect = routing.registerDirectHandler(null);
    const noDirectStart = directCalls.length;
    const noDirectPipelineStart = pipelineCalls.length;
    const noDirect = await routing.handle({
      requestId: noDirectId,
      requestType: 'administrative'
    });
    assert.equal(noDirect.route, 'administrative-direct');
    assert.equal(noDirect.blockDirectLlm, false);
    assert.equal(noDirect.allowDirectLlm, false);
    assert.equal(noDirect.action, 'blocked');
    assert.equal(noDirect.ok, false);
    assert.equal(directCalls.length - noDirectStart, 0);
    assert.equal(pipelineCalls.length - noDirectPipelineStart, 0);
    routing.registerDirectHandler(savedDirect);
  } finally {
    if (enabledSaved) routing.setEnabled(previousEnabled);
    if (directSaved) routing.registerDirectHandler(previousDirect);
    if (pipelineSaved) routing.registerVerifiedPipeline(previousPipeline);
    for (const id of allIds) {
      routing.clearRunState(id);
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  checkRole(role, assert);

  const routing = ctx.reflect.get('fracmasRouting');
  assert.ok(routing, 'fracmasRouting service must be registered');
  assert.equal(typeof routing.handle, 'function');
  assert.equal(typeof routing.getRunState, 'function');
  assert.equal(typeof routing.registerDirectHandler, 'function');
  assert.equal(typeof routing.registerVerifiedPipeline, 'function');
  assert.equal(typeof routing.setEnabled, 'function');
  assert.equal(typeof routing.getEnabled, 'function');
  assert.equal(typeof routing.clearRunState, 'function');
  assert.equal(typeof runTask, 'function');

  const tag = globalThis.crypto.randomUUID();
  const adminId = 'integration-admin-' + tag;
  const radiographId = 'integration-radiograph-' + tag;
  const unknownId = 'integration-unknown-' + tag;
  const disabledId = 'integration-disabled-' + tag;
  const allIds = [adminId, radiographId, unknownId, disabledId];

  const directCalls = [];
  const pipelineCalls = [];

  let beforeRan = false;
  let adminDecision = null;
  let radiographDecision = null;
  let unknownDecision = null;
  let disabledDecision = null;

  let previousEnabled = null;
  let enabledSaved = false;
  let previousDirect = null;
  let directSaved = false;
  let previousPipeline = null;
  let pipelineSaved = false;

  try {
    previousEnabled = routing.getEnabled();
    enabledSaved = true;

    previousDirect = routing.registerDirectHandler((request) => {
      directCalls.push(request);
      return { synthetic: 'integration-direct', requestId: request.requestId };
    });
    directSaved = true;

    previousPipeline = routing.registerVerifiedPipeline((request) => {
      pipelineCalls.push(request);
      return { synthetic: 'integration-verified', requestId: request.requestId };
    });
    pipelineSaved = true;

    routing.setEnabled(true);

    const taskResult = await runTask({
      prompt: '执行一个合成会话回合，以核验确定性路由服务在真实 Agent 回合中的行为；不要生成临床结论。',
      responses: ['已完成合成回合。'],
      before: async () => {
        beforeRan = true;

        adminDecision = await routing.handle({
          requestId: adminId,
          requestType: 'administrative'
        });

        radiographDecision = await routing.handle({
          requestId: radiographId,
          requestType: 'radiograph-assessment',
          uploadedRadiograph: { syntheticImageRef: 'integration-image-' + tag }
        });

        unknownDecision = await routing.handle({
          requestId: unknownId,
          requestType: 'integration-unknown-type-' + tag
        });

        routing.setEnabled(false);
        try {
          disabledDecision = await routing.handle({
            requestId: disabledId,
            requestType: 'radiograph-assessment'
          });
        } finally {
          routing.setEnabled(true);
        }
      }
    });

    assert.equal(beforeRan, true);
    assert.ok(taskResult && taskResult.requests, 'runTask must return requests');
    assert.ok(taskResult.requests.length >= 1, 'at least one model request must occur');

    assert.ok(adminDecision, 'administrative decision must be recorded');
    assert.equal(adminDecision.state, 'administrative-direct');
    assert.equal(adminDecision.route, 'administrative-direct');
    assert.equal(adminDecision.blockDirectLlm, false);
    assert.equal(adminDecision.allowDirectLlm, false);
    assert.equal(adminDecision.action, 'direct');
    assert.equal(adminDecision.ok, true);
    assert.equal(adminDecision.result?.synthetic, 'integration-direct');
    assert.equal(adminDecision.result?.requestId, adminId);

    assert.ok(radiographDecision, 'radiograph decision must be recorded');
    assert.equal(radiographDecision.state, 'radiograph-verified');
    assert.equal(radiographDecision.route, 'verified-pipeline');
    assert.equal(radiographDecision.blockDirectLlm, true);
    assert.equal(radiographDecision.allowDirectLlm, false);
    assert.equal(radiographDecision.action, 'verified-pipeline');
    assert.equal(radiographDecision.ok, true);
    assert.equal(radiographDecision.result?.synthetic, 'integration-verified');
    assert.equal(radiographDecision.result?.requestId, radiographId);

    assert.ok(unknownDecision, 'unknown-type decision must be recorded');
    assert.equal(unknownDecision.state, 'halted');
    assert.equal(unknownDecision.blockDirectLlm, true);
    assert.equal(unknownDecision.allowDirectLlm, false);
    assert.equal(unknownDecision.action, 'none');

    assert.ok(disabledDecision, 'disabled decision must be recorded');
    assert.equal(disabledDecision.route, 'host-default');
    assert.equal(disabledDecision.blockDirectLlm, false);
    assert.equal(disabledDecision.allowDirectLlm, true);
    assert.equal(disabledDecision.action, 'none');

    assert.equal(directCalls.length, 1);
    assert.equal(pipelineCalls.length, 1);
    assert.equal(directCalls[0].requestId, adminId);
    assert.equal(pipelineCalls[0].requestId, radiographId);

    const adminRun = routing.getRunState(adminId);
    assert.ok(adminRun);
    assert.equal(adminRun.action, 'direct');
    assert.equal(adminRun.result?.requestId, adminId);
    const radiographRun = routing.getRunState(radiographId);
    assert.ok(radiographRun);
    assert.equal(radiographRun.action, 'verified-pipeline');
    assert.equal(radiographRun.blockDirectLlm, true);
    const unknownRun = routing.getRunState(unknownId);
    assert.ok(unknownRun);
    assert.equal(unknownRun.state, 'halted');
  } finally {
    if (enabledSaved) routing.setEnabled(previousEnabled);
    if (directSaved) routing.registerDirectHandler(previousDirect);
    if (pipelineSaved) routing.registerVerifiedPipeline(previousPipeline);
    for (const id of allIds) {
      routing.clearRunState(id);
    }
  }
}
