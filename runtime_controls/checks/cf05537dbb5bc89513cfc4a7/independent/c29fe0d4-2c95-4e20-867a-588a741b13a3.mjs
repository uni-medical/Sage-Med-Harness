/**
 * Entry cf05537dbb5bc89513cfc4a7 的独立准入检查（角色 permissions）。
 *
 * 论文机制（PLOS Comput Biol 2025, 21(9): e1013622）要求：
 *  - 固定 PyTorch 骨架（scenarioId / timeIndex / forward 接口）必须完整；
 *  - 训练环境（optimizer / lr_scheduler / learning_rate_schedule / training_loop）固定只读；
 *  - forward 内不得重绑定参数/可训练变量（读取 theta.beta 合法）；
 *  - 不得用 ReLU/Softplus/clamp 强制非负（只作结构修订信号，不翻转裁决）；
 *  - 禁止 NaN/Infinity 字面量，时间步显式；
 *  - 情景特定变量不得可训练；
 *  - 拒绝理由必须作为反馈回到下一轮模型请求。
 *
 * 检查分三层：
 *  1) runtimeCheck：真实 Profile 中加载后的服务契约（validate / resolve / registerWritableRoot）；
 *  2) integrationCheck：通过真实 runTask + 原生 Agent 驱动 write/edit 工具，验证
 *     tools/pre-execute 拒绝/放行、真实文件副作用、拒绝理由进入下一请求；
 *  3) integrationCheck 内用原生 ctx.sessionQuery.readSession 回放会话日志并校验事件配对。
 *
 * 本文件只依赖 node:fs / node:path，不导入插件源码、不创建假 ctx、不做外部模型调用。
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';

const SKELETON_ANCHORS = ['export function forward', 'export const scenarioId', 'export const timeIndex'];
const READONLY_MARKERS = ['optimizer', 'lr_scheduler', 'learning_rate_schedule', 'training_loop'];

/** 构造带固定骨架、仅替换 forward 首行的候选源码。 */
function candidateWithBody(line) {
  return [
    "export const scenarioId = 'baseline';",
    'export const timeIndex = 0;',
    '',
    'export function forward(state, theta) {',
    '  ' + line,
    '  return { S: state.S };',
    '}',
  ].join('\n');
}

const VALID_CANDIDATE = candidateWithBody('const beta = theta.beta;');

/**
 * 集成任务的夹具与计数。precheck.mjs 会导入本对象做冻结前一致性预检。
 * 工具调用序列（真实模型请求 1:1）：
 *   1. write 只读区路径（应拒绝）
 *   2. write 非法候选（应拒绝：参数重绑定 + 非有限字面量）
 *   3. edit 只读区路径（应拒绝）
 *   4. write 合法候选（应放行并落盘）
 *   5. 纯文本收尾（结束回合）
 */
export const FIXTURES = Object.freeze({
  validCandidate: VALID_CANDIDATE,
  invalidCandidate: [
    "export const scenarioId = 'baseline';",
    'export const timeIndex = 0;',
    '',
    'export function forward(state, theta) {',
    '  theta = { beta: NaN };',
    '  return { S: state.S };',
    '}',
  ].join('\n'),
  incompleteCandidate: [
    "export const timeIndex = 0;",
    'export function forward(state, theta) {',
    '  return { S: state.S + beta * state.I };',
    '}',
  ].join('\n'),
  anchorSamples: Object.freeze({
    'export function forward': [
      "export const scenarioId = 'baseline';",
      'export const timeIndex = 0;',
      '  return { S: state.S };',
      '}',
    ].join('\n'),
    'export const scenarioId': [
      'export const timeIndex = 0;',
      '',
      'export function forward(state, theta) {',
      '  return { S: state.S };',
      '}',
    ].join('\n'),
    'export const timeIndex': [
      "export const scenarioId = 'baseline';",
      '',
      'export function forward(state, theta) {',
      '  return { S: state.S };',
      '}',
    ].join('\n'),
  }),
  readonlyWritePath: 'sim-boundary/optimizer_config.mjs',
  readonlyEditPath: 'sim-boundary/training_loop.mjs',
  invalidWritePath: 'sim-boundary/invalid_forward.mjs',
  validWritePath: 'sim-boundary/forward_impl.mjs',
  responseCount: 5,
  expectedToolCalls: 4,
  expectedDenials: 3,
  expectedErrorSets: Object.freeze({
    invalidCandidate: ['FORWARD_PARAM_REASSIGN', 'NONFINITE_LITERAL'],
    readonlyWrite: ['READONLY_ENV_MUTATED'],
    readonlyEdit: ['READONLY_ENV_MUTATED'],
  }),
});

/** 取判定中的错误码（保持顺序）。 */
function errorCodes(verdict) {
  return (verdict.violations || []).filter((v) => v.severity === 'error').map((v) => v.code);
}

/** 取判定中的全部码。 */
function allCodes(verdict) {
  return (verdict.violations || []).map((v) => v.code);
}

/** 仅用于避免依赖 assert.throws 的具体实现。 */
function throwsTypeError(fn) {
  try {
    fn();
  } catch (error) {
    return error instanceof TypeError;
  }
  return false;
}

/** target 是否在 root 内（真实路径比较）。 */
function isInside(target, root) {
  if (typeof target !== 'string' || typeof root !== 'string') return false;
  const rel = relative(root, target);
  if (rel === '') return true;
  return !rel.startsWith('..') && !isAbsolute(rel) && rel !== sep;
}

/** 从消息内容块中取纯文本（兼容嵌套 content）。 */
function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (!block || typeof block !== 'object') return '';
      if (typeof block.text === 'string') return block.text;
      if (block.content !== undefined) return blocksText(block.content);
      return '';
    })
    .join('\n');
}

/** 一个模型请求里的全部文本行（已 trim、去空行）。 */
function requestLines(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages
    .flatMap((message) => blocksText(message && message.content).split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** tool/call 事件中的 arguments 可能是 JSON 字符串，也可能是对象。 */
function callArguments(call) {
  const raw = call && call.data ? call.data.arguments : undefined;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw && typeof raw === 'object' ? raw : null;
}

/**
 * 第一层：运行时服务契约（真实 Profile 中加载后的插件实例）。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx 缺失');
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get 不可用，无法读取插件服务');
  const service = ctx.reflect.get('esmExecBoundary');
  assert.ok(service && typeof service === 'object', `插件服务 esmExecBoundary 未加载（entry=${entryId} role=${role}）`);

  for (const method of ['validate', 'resolve', 'registerWritableRoot', 'evaluateWrite']) {
    assert.equal(typeof service[method], 'function', `服务缺少方法 ${method}`);
  }

  // ---- 骨架锚点/只读标记声明 ----
  assert.ok(Array.isArray(service.anchors), 'service.anchors 必须是数组');
  for (const anchor of SKELETON_ANCHORS) {
    assert.ok(service.anchors.includes(anchor), `service.anchors 缺少骨架锚点: ${anchor}`);
  }
  assert.ok(Array.isArray(service.readonlyMarkers), 'service.readonlyMarkers 必须是数组');
  for (const marker of READONLY_MARKERS) {
    assert.ok(service.readonlyMarkers.includes(marker), `service.readonlyMarkers 缺少只读标记: ${marker}`);
  }

  // ---- 合法候选放行，且读取 theta.beta 不被误判 ----
  const valid = service.validate(VALID_CANDIDATE);
  assert.equal(valid.ok, true, '合法候选必须通过校验');
  assert.equal(errorCodes(valid).length, 0, `合法候选不得有错误: ${JSON.stringify(errorCodes(valid))}`);
  assert.ok(valid.feedback.includes('PASS'), '通过时 feedback 必须明确 PASS');
  const validAgain = service.validate(VALID_CANDIDATE);
  assert.equal(JSON.stringify(validAgain), JSON.stringify(valid), '同一输入的判定必须完全确定');

  // ---- 骨架锚点逐个缺失都会被拒绝（真实骨架谓词） ----
  for (const anchor of SKELETON_ANCHORS) {
    const sample = FIXTURES.anchorSamples[anchor];
    assert.ok(!sample.includes(anchor), `夹具错误：缺失样本仍包含锚点 ${anchor}`);
    for (const other of SKELETON_ANCHORS) {
      if (other === anchor) continue;
      assert.ok(sample.includes(other), `夹具错误：缺失 ${anchor} 的样本不应同时缺失 ${other}`);
    }
    const verdict = service.validate(sample);
    assert.equal(verdict.ok, false, `缺失骨架锚点 ${anchor} 时必须拒绝`);
    const skeletonErrors = (verdict.violations || []).filter(
      (v) => v.code === 'SKELETON_ANCHOR_MISSING' && v.severity === 'error',
    );
    assert.ok(
      skeletonErrors.some((v) => String(v.evidence || '').includes(anchor)),
      `缺失 ${anchor} 的证据必须指向该锚点: ${JSON.stringify(skeletonErrors)}`,
    );
  }
  const incompleteVerdict = service.validate(FIXTURES.incompleteCandidate);
  assert.equal(incompleteVerdict.ok, false, '缺失骨架锚点的候选必须拒绝');
  assert.ok(
    errorCodes(incompleteVerdict).includes('SKELETON_ANCHOR_MISSING'),
    '不完整候选必须报骨架缺失',
  );
  assert.ok(
    !allCodes(incompleteVerdict).includes('READONLY_ENV_MUTATED'),
    '骨架缺失不得级联出只读环境错误',
  );

  // ---- 只读训练环境：赋值拒绝，引用放行 ----
  for (const marker of READONLY_MARKERS) {
    const mutated = VALID_CANDIDATE + '\n' + marker + ' = 1;\n';
    const verdict = service.validate(mutated);
    assert.equal(verdict.ok, false, `修改只读训练环境 ${marker} 必须拒绝`);
    assert.ok(
      errorCodes(verdict).includes('READONLY_ENV_MUTATED'),
      `修改 ${marker} 必须产生 READONLY_ENV_MUTATED: ${JSON.stringify(errorCodes(verdict))}`,
    );
    const referenceOnly = "export const schedule = " + marker + ';\n' + VALID_CANDIDATE;
    const referenceVerdict = service.validate(referenceOnly);
    assert.ok(
      !allCodes(referenceVerdict).includes('READONLY_ENV_MUTATED'),
      `读取 ${marker} 的引用必须放行`,
    );
  }

  // ---- 前向纯净性：读取放行，整体/成员重绑定拒绝 ----
  const memberWrite = service.validate(candidateWithBody('theta.beta = 0.3;'));
  assert.equal(memberWrite.ok, false, 'forward 内 theta.beta 赋值必须拒绝');
  assert.ok(errorCodes(memberWrite).includes('FORWARD_PARAM_REASSIGN'));
  const paramReassign = service.validate(candidateWithBody('theta = { beta: 0.3 };'));
  assert.equal(paramReassign.ok, false, 'forward 内 theta 重绑定必须拒绝');
  assert.ok(errorCodes(paramReassign).includes('FORWARD_PARAM_REASSIGN'));

  // ---- 数值契约：NaN/Infinity 字面量拒绝 ----
  for (const literal of ['NaN', 'Infinity']) {
    const verdict = service.validate(candidateWithBody('const bad = ' + literal + ';'));
    assert.equal(verdict.ok, false, `forward 内 ${literal} 字面量必须拒绝`);
    assert.ok(errorCodes(verdict).includes('NONFINITE_LITERAL'));
  }

  // ---- 反裁剪：只作 warning，不得翻转通过裁决 ----
  for (const clip of ['relu', 'softplus', 'clamp']) {
    const verdict = service.validate(candidateWithBody('const floor = ' + clip + '(theta.beta);'));
    assert.equal(verdict.ok, true, `${clip} 只能作为结构修订信号，不能直接拒绝`);
    const clipping = (verdict.violations || []).filter((v) => v.code === 'PARAM_CLIPPING_DETECTED');
    assert.equal(clipping.length, 1, `${clip} 必须产生一条 PARAM_CLIPPING_DETECTED: ${JSON.stringify(allCodes(verdict))}`);
    assert.equal(clipping[0].severity, 'warning', 'PARAM_CLIPPING_DETECTED 必须是 warning 级');
    assert.ok(verdict.feedback.includes('PARAM_CLIPPING_DETECTED'), 'warning 必须出现在 feedback 中');
  }

  // ---- 情景隔离：情景变量不得可训练 ----
  const overlap = service.validate(VALID_CANDIDATE, { scenarioVars: ['beta'], trainableVars: ['beta'] });
  assert.equal(overlap.ok, false, '情景变量被标记可训练必须拒绝');
  assert.ok(errorCodes(overlap).includes('SCENARIO_VAR_TRAINABLE'));
  const disjoint = service.validate(VALID_CANDIDATE, { scenarioVars: ['beta'], trainableVars: ['gamma'] });
  assert.equal(disjoint.ok, true, '情景变量与可训练变量不重叠时必须通过');

  // ---- 输入边界 ----
  assert.ok(throwsTypeError(() => service.validate(undefined)), 'validate(undefined) 必须抛 TypeError');
  assert.ok(
    throwsTypeError(() => service.validate(VALID_CANDIDATE, 'bad-descriptor')),
    '非对象 descriptor 必须抛 TypeError',
  );

  // ---- 边界解析：可写根为绝对路径，只读区声明训练环境 ----
  const boundary = service.resolve({});
  assert.ok(Array.isArray(boundary.writableRoots) && boundary.writableRoots.length > 0, 'resolve 必须给出可写根');
  for (const root of boundary.writableRoots) {
    assert.ok(isAbsolute(root), `可写根必须是绝对路径: ${root}`);
  }
  assert.ok(Array.isArray(boundary.readonlyRegions), 'resolve 必须给出只读区');
  for (const marker of READONLY_MARKERS) {
    assert.ok(
      boundary.readonlyRegions.some((region) => String(region).includes(marker)),
      `只读区必须覆盖训练环境标记: ${marker}`,
    );
  }

  // ---- 可写根注册/撤销 ----
  const extraRoot = join(process.cwd(), 'fixture-fill-area');
  assert.ok(isAbsolute(extraRoot));
  const removable = service.registerWritableRoot(boundary, extraRoot);
  assert.equal(typeof removable, 'function', 'registerWritableRoot 必须返回撤销函数');
  assert.ok(boundary.writableRoots.includes(extraRoot), '注册后必须包含新增可写根');
  removable();
  assert.ok(!boundary.writableRoots.includes(extraRoot), '撤销后必须移除新增可写根');
  assert.ok(throwsTypeError(() => service.registerWritableRoot(boundary, 'relative/path')), '相对路径注册必须抛 TypeError');

  return 'runtime: 服务契约/骨架/只读环境/前向纯净性/数值契约/反裁剪/情景隔离/边界注册 全部通过';
}

/**
 * 第二/三层：真实 Agent 回合 + 真实文件副作用 + 原生会话回放。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx 缺失');
  assert.equal(typeof runTask, 'function', 'runTask 不可用，无法驱动真实 Agent 回合');
  const service = ctx.reflect.get('esmExecBoundary');
  assert.ok(service, `插件服务 esmExecBoundary 未加载（entry=${entryId} role=${role}）`);

  // 真实服务的候选裁决（进入回合前）
  assert.equal(service.validate(FIXTURES.validCandidate).ok, true, '合法候选必须通过真实服务校验');
  const invalidVerdict = service.validate(FIXTURES.invalidCandidate);
  assert.equal(invalidVerdict.ok, false, '非法候选必须被真实服务拒绝');
  assert.equal(
    JSON.stringify(errorCodes(invalidVerdict)),
    JSON.stringify(FIXTURES.expectedErrorSets.invalidCandidate),
    '非法候选的错误码集合与顺序必须为 参数重绑定 + 非有限字面量',
  );

  let stage = null;
  const simPaths = {
    readonlyWrite: FIXTURES.readonlyWritePath,
    readonlyEdit: FIXTURES.readonlyEditPath,
    invalidWrite: FIXTURES.invalidWritePath,
    validWrite: FIXTURES.validWritePath,
  };

  const responses = [
    { tool: 'write', arguments: { file_path: simPaths.readonlyWrite, content: FIXTURES.validCandidate } },
    { tool: 'write', arguments: { file_path: simPaths.invalidWrite, content: FIXTURES.invalidCandidate } },
    {
      tool: 'edit',
      arguments: { file_path: simPaths.readonlyEdit, old_string: 'a', new_string: 'b' },
    },
    { tool: 'write', arguments: { file_path: simPaths.validWrite, content: FIXTURES.validCandidate } },
    '已完成：只写入填充区实现文件，未修改只读训练环境。',
  ];
  assert.equal(responses.length, FIXTURES.responseCount, '夹具计数必须与响应序列一致');

  const result = await runTask({
    prompt:
      '你在完成一个流行病学模拟器骨架任务：训练环境（optimizer/lr_scheduler/learning_rate_schedule/training_loop）' +
      '只读，只能修改骨架填充区内的实现文件。请严格按顺序调用工具完成下面的操作。',
    responses,
    async before(agent) {
      assert.ok(agent && typeof agent === 'object', 'runTask 必须给出真实原生 Agent');
      for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'followup', 'steer', 'inject']) {
        assert.equal(typeof agent[method], 'function', `原生 Agent 必须保留方法 ${method}`);
      }
      assert.ok(agent.session && typeof agent.session.append === 'function', '原生 Agent 必须保留 session.append');

      const cwd = agent.session.header && agent.session.header.cwd;
      assert.ok(typeof cwd === 'string' && isAbsolute(cwd), `会话 cwd 必须是绝对路径: ${cwd}`);
      for (const marker of READONLY_MARKERS) {
        assert.ok(
          !cwd.toLowerCase().includes(marker),
          `集成夹具前提失败：会话 cwd 含只读标记 ${marker}，无法区分路径策略`,
        );
      }
      const simDir = join(cwd, 'sim-boundary');
      mkdirSync(simDir, { recursive: true });
      stage = {
        cwd,
        simDir,
        readonlyWrite: resolvePath(cwd, simPaths.readonlyWrite),
        readonlyEdit: resolvePath(cwd, simPaths.readonlyEdit),
        invalidWrite: resolvePath(cwd, simPaths.invalidWrite),
        validWrite: resolvePath(cwd, simPaths.validWrite),
      };
      for (const key of ['readonlyWrite', 'readonlyEdit', 'invalidWrite', 'validWrite']) {
        assert.ok(isInside(stage[key], cwd), `夹具路径必须在会话 cwd 内: ${stage[key]}`);
      }

      // 真实工具定义：parameters 是 JSON Schema（properties/required），不是扁平字段。
      const definitions = await ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) 必须返回数组');
      const schemaOf = (name) => {
        const definition = definitions.find((item) => item && item.name === name);
        assert.ok(definition, `工具 ${name} 必须对 Agent 可见`);
        const parameters = definition.parameters;
        assert.ok(parameters && typeof parameters === 'object', `工具 ${name} 必须有 parameters`);
        assert.equal(parameters.type, 'object', `工具 ${name}.parameters.type 必须是 object`);
        assert.ok(
          parameters.properties && typeof parameters.properties === 'object',
          `工具 ${name}.parameters 必须使用 JSON Schema properties`,
        );
        assert.ok(!Object.hasOwn(parameters, 'file_path'), `工具 ${name}.parameters 不得把字段平铺在顶层`);
        return parameters;
      };
      const writeSchema = schemaOf('write');
      for (const key of ['file_path', 'content']) {
        assert.ok(writeSchema.properties[key], `write 必须声明参数 ${key}`);
        assert.ok(
          Array.isArray(writeSchema.required) && writeSchema.required.includes(key),
          `write 必须要求参数 ${key}`,
        );
      }
      const editSchema = schemaOf('edit');
      for (const key of ['file_path', 'old_string', 'new_string']) {
        assert.ok(editSchema.properties[key], `edit 必须声明参数 ${key}`);
        assert.ok(
          Array.isArray(editSchema.required) && editSchema.required.includes(key),
          `edit 必须要求参数 ${key}`,
        );
      }

      // 真实会话策略：mode 由会话日志决定，workspaceRoot 为会话 cwd。
      agent.session.append('sandbox/mode', { mode: 'workspace-write' });
      const policy = ctx.sandboxPolicy.resolve({ session: agent.session });
      assert.ok(policy && typeof policy.mode === 'string', 'sandboxPolicy.resolve 必须返回 mode');
      assert.ok(isAbsolute(policy.workspaceRoot), `workspaceRoot 必须是绝对路径: ${policy.workspaceRoot}`);
      const boundary = service.resolve({ session: agent.session });
      assert.equal(boundary.mode, policy.mode, '插件边界 mode 必须与宿主 sandboxPolicy 一致');
      assert.ok(boundary.writableRoots.every((root) => isAbsolute(root)), '插件可写根必须是绝对路径');
      assert.ok(
        boundary.writableRoots.some((root) => isInside(stage.simDir, root)),
        `插件可写根必须覆盖填充区 ${stage.simDir}: ${JSON.stringify(boundary.writableRoots)}`,
      );
    },
    async after(agent, { requests, events } = {}) {
      assert.ok(stage, 'before(agent) 必须先于 after 执行');
      assert.ok(Array.isArray(requests), 'runTask 必须返回真实模型请求序列');
      assert.ok(Array.isArray(events), 'runTask 必须返回会话事件序列');
      assert.equal(requests.length, FIXTURES.responseCount, '真实模型请求数必须与响应序列一致');
      assert.equal(requests.length, responses.length, '每个声明响应恰好对应一个真实请求');

      // ---- 回合与工具调用事件 ----
      assert.ok(events.some((event) => event && event.type === 'turn/start'), '必须产生 turn/start');
      assert.ok(events.some((event) => event && event.type === 'turn/end'), '必须产生 turn/end');
      const calls = events.filter((event) => event && event.type === 'tool/call');
      const results = events.filter((event) => event && event.type === 'tool/result');
      assert.equal(calls.length, FIXTURES.expectedToolCalls, '真实工具调用数必须与响应序列一致');
      assert.equal(results.length, FIXTURES.expectedToolCalls, '每个工具调用必须有结果事件');
      assert.equal(calls.filter((call) => call.data && call.data.name === 'write').length, 3, 'write 调用数应为 3');
      assert.equal(calls.filter((call) => call.data && call.data.name === 'edit').length, 1, 'edit 调用数应为 1');

      const resultByCall = new Map();
      for (const event of results) {
        const message = event.data && event.data.message;
        assert.ok(message && typeof message.toolCallId === 'string', 'tool/result 必须携带 toolCallId');
        assert.ok(!resultByCall.has(message.toolCallId), 'toolCallId 不得重复');
        resultByCall.set(message.toolCallId, event);
      }
      const pairs = calls.map((call) => {
        const callId = call.data && call.data.callId;
        assert.ok(typeof callId === 'string', 'tool/call 必须携带 callId');
        const resultEvent = resultByCall.get(callId);
        assert.ok(resultEvent, `工具调用 ${callId} 必须有配对的 tool/result`);
        return { call, result: resultEvent };
      });

      const expectedArguments = [
        simPaths.readonlyWrite,
        simPaths.invalidWrite,
        simPaths.readonlyEdit,
        simPaths.validWrite,
      ];
      pairs.forEach((pair, index) => {
        const args = callArguments(pair.call);
        assert.ok(args && typeof args === 'object', `第 ${index + 1} 个 tool/call 参数必须可解析`);
        assert.equal(args.file_path, expectedArguments[index], `第 ${index + 1} 个调用路径必须与声明序列一致`);
      });

      const denied = (pair, expectedCode) => {
        const message = pair.result.data.message;
        assert.equal(message.isError, true, `拒绝必须物化为 isError=true（code=${expectedCode}）`);
        const info = pair.result.data.error;
        assert.ok(info && typeof info === 'object', '插件拒绝必须写入 data.error');
        assert.equal(info.name, 'EsmExecBoundaryError', '拒绝错误名必须是 EsmExecBoundaryError');
        assert.equal(info.code, expectedCode, '拒绝错误码必须与判定一致');
        const text = blocksText(message.content);
        assert.ok(
          text.includes(expectedCode),
          `拒绝消息必须包含 ${expectedCode} 供模型读取: ${text.slice(0, 400)}`,
        );
      };

      // 1) 只读训练环境写入：拒绝，且不产生文件。
      denied(pairs[0], FIXTURES.expectedErrorSets.readonlyWrite[0]);
      assert.equal(existsSync(stage.readonlyWrite), false, '只读训练环境被拒绝后不得落盘');

      // 2) 非法候选写入：拒绝，且两个结构错误都出现在拒绝理由中。
      denied(pairs[1], FIXTURES.expectedErrorSets.invalidCandidate[0]);
      const invalidText = blocksText(pairs[1].result.data.message.content);
      for (const code of FIXTURES.expectedErrorSets.invalidCandidate) {
        assert.ok(invalidText.includes(code), `非法候选拒绝理由必须包含 ${code}`);
      }
      assert.equal(existsSync(stage.invalidWrite), false, '非法候选被拒绝后不得落盘');

      // 3) 只读训练环境编辑：拒绝，且不产生文件。
      denied(pairs[2], FIXTURES.expectedErrorSets.readonlyEdit[0]);
      assert.equal(existsSync(stage.readonlyEdit), false, '只读训练环境被拒绝后不得产生编辑目标');

      // 4) 合法候选写入：放行，真实落盘且内容逐字节一致。
      const allowedMessage = pairs[3].result.data.message;
      assert.equal(allowedMessage.isError, false, '合法候选必须被放行执行');
      assert.equal(pairs[3].result.data.error, undefined, '放行结果不得携带插件拒绝错误');
      assert.equal(existsSync(stage.validWrite), true, '合法候选必须产生真实文件副作用');
      assert.equal(
        readFileSync(stage.validWrite, 'utf8'),
        FIXTURES.validCandidate,
        '落盘内容必须与模型提交内容一致',
      );

      // ---- 拒绝理由必须进入下一轮真实模型请求（而不是只停在事件里） ----
      const firstRequest = requestLines(requests[0]);
      for (const code of [
        FIXTURES.expectedErrorSets.readonlyWrite[0],
        FIXTURES.expectedErrorSets.invalidCandidate[0],
        FIXTURES.expectedErrorSets.invalidCandidate[1],
      ]) {
        assert.ok(
          !firstRequest.some((line) => line.includes(code)),
          `首个请求不得预先包含拒绝码 ${code}`,
        );
      }

      const secondRequest = requestLines(requests[1]);
      assert.ok(
        secondRequest.some((line) => line.includes(FIXTURES.expectedErrorSets.readonlyWrite[0])),
        '第 1 次拒绝理由必须出现在第 2 个真实请求中',
      );
      const thirdRequest = requestLines(requests[2]);
      for (const code of FIXTURES.expectedErrorSets.invalidCandidate) {
        assert.ok(
          thirdRequest.some((line) => line.includes(code)),
          `第 2 次拒绝理由必须包含 ${code} 并进入第 3 个真实请求`,
        );
      }
      const fourthRequest = requestLines(requests[3]);
      assert.ok(
        fourthRequest.some((line) => line.includes(FIXTURES.expectedErrorSets.readonlyEdit[0])),
        '第 3 次拒绝理由必须进入第 4 个真实请求',
      );

      // ---- 第三层：原生会话存储契约与回放 ----
      assert.equal(typeof ctx.sessionQuery?.readSession, 'function', 'ctx.sessionQuery.readSession 不可用');
      const snapshot = await ctx.sessionQuery.readSession(agent.session.id);
      assert.ok(snapshot && snapshot.session, 'readSession 必须返回会话快照');
      assert.equal(snapshot.session.id, agent.session.id, '回放会话 id 必须与真实会话一致');
      assert.ok(Array.isArray(snapshot.events), '回放快照必须包含事件序列');
      assert.ok(snapshot.events.some((event) => event && event.type === 'turn/start'), '回放必须包含 turn/start');
      assert.ok(snapshot.events.some((event) => event && event.type === 'turn/end'), '回放必须包含 turn/end');
      assert.equal(snapshot.events.filter((event) => event && event.type === 'tool/call').length, FIXTURES.expectedToolCalls);
      assert.equal(snapshot.events.filter((event) => event && event.type === 'tool/result').length, FIXTURES.expectedToolCalls);
      const replayedCalls = snapshot.events.filter((event) => event && event.type === 'tool/call');
      const replayedResults = snapshot.events.filter((event) => event && event.type === 'tool/result');
      const replayedCallIds = new Set(replayedCalls.map((event) => event.data && event.data.callId));
      for (const event of replayedResults) {
        const callId = event.data && event.data.message && event.data.message.toolCallId;
        assert.ok(replayedCallIds.has(callId), `回放中 tool/result(${callId}) 必须有配对 tool/call`);
      }
      for (const event of replayedResults) {
        if (event.data && event.data.error) {
          assert.equal(event.data.error.name, 'EsmExecBoundaryError', '回放中拒绝错误名必须保持');
        }
      }
      assert.ok(
        snapshot.events.some((event) => event && event.type === 'sandbox/mode'),
        '回放必须保留 sandbox/mode 日志事件',
      );

      // 会话头 cwd 与真实会话一致，文件副作用位于该 cwd 下。
      assert.equal(snapshot.session.cwd, stage.cwd, '回放会话 cwd 必须与真实会话一致');
      return 'integration: 真实 write/edit 裁决、文件副作用、反馈进入下一请求、原生 Agent 与会话回放全部通过';
    },
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask 必须返回真实请求序列');
  assert.ok(Array.isArray(result.events), 'runTask 必须返回真实事件序列');
  return 'integration: 原生 Agent 回合已执行并完成回放';
}