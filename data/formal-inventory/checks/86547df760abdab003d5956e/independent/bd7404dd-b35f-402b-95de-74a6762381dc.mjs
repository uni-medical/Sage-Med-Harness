/**
 * mira-permission-guard 独立验收检查（role: permissions）
 *
 * 被验机制（manifest/paper 声明）：
 *   第一层 参数白名单：工具调用前用 schema 校验参数（枚举 / 数值范围 / 必填 / 非法属性），
 *          拒绝时返回结构化 path/code 错误；
 *   第二层 沙盒隔离：写操作必须落在已注册的沙盒目标上，非沙盒目标一律拒绝；
 *          受治理请求通道 guardedRequest 先校验参数、再校验目标，两者都通过才执行 handler，
 *          并把「拒绝 / 执行 / 注册 / 撤销」写入审计。
 *
 * 检查策略：
 *   runtimeCheck     —— 在真实 profile 中通过 ctx.reflect.get 取插件 ctx.provide 的服务，
 *                      验证两层各自的状态机（拒绝 / 放行 / 撤销 / handler 不被执行 / 审计），
 *                      并验证「同一请求换一个输入就换一个结果」的因果性。
 *   integrationCheck —— 把该服务接到宿主真实工具管线（ctx.tools.guard）上，用一个真实
 *                      Agent 回合内的三次 bash 调用证明：插件的权限决策确实改变了工具是否
 *                      执行（实际文件副作用）与模型收到的 tool/result 内容。
 *
 * 证据口径（本轮修正）：
 *   - 执行与否只以对应 tool/result 的正文/错误 + 实际文件副作用判定；
 *     模型请求里的 prompt 本身含命令字面量，不能当作执行回显。
 *   - 拒绝原因必须出现在 tool/result 正文，并随会话进入后续模型请求。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVICE_KEY = 'miraPermissionGuard';
const SANDBOX_ID = 'probe-sandbox-lab-orders';
const PROD_TARGET = 'probe-prod-ehr';
// 论文与自检共用的检验申请编码：2160-0（肌酐）在内置白名单内，0000-0 是枚举外编码。
const VALID_CODE = 'LOINC:2160-0';
const INVALID_CODE = 'LOINC:0000-0';
const GUARD_TOKEN = 'MIRA_GUARD_PROBE';
const MARKER_PREFIX = 'mira-guard-probe';

function loadService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', '运行时缺少 cordis ctx.reflect.get');
  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(
    service && typeof service === 'object',
    `当前已安装 profile 未提供 ${SERVICE_KEY} 服务（ctx.reflect.get 返回空），该机制无法被宿主使用`,
  );
  for (const method of ['validate', 'authorize', 'registerSandboxTarget', 'guardedRequest', 'getAuditLog']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_KEY}.${method} 必须是函数`);
  }
  return service;
}

function collector(assert) {
  const problems = [];
  return {
    problems,
    check(condition, label, detail) {
      if (!condition) {
        problems.push(`${label}${detail === undefined ? '' : ` :: ${JSON.stringify(detail).slice(0, 900)}`}`);
      }
      return Boolean(condition);
    },
    flush(title) {
      assert.equal(problems.length, 0, `${title}\n- ${problems.join('\n- ')}`);
    },
  };
}

function deniedFor(audit, targetId) {
  return (Array.isArray(audit) ? audit : []).some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (!JSON.stringify(entry).includes(targetId)) return false;
    return entry.allowed === false || /reject|deny/i.test(String(entry.kind));
  });
}

/** 第一层：参数白名单 + 第二层：沙盒隔离 / 受治理请求通道。 */
export async function runtimeCheck(ctx, assert, { entryId } = {}) {
  const service = loadService(ctx, assert);
  const { check, flush } = collector(assert);
  const auditStart = Array.isArray(service.getAuditLog()) ? service.getAuditLog().length : 0;

  // ---- A. 第二层最小状态机：未注册目标拒绝 → 注册后放行 → 撤销后再次拒绝 ----
  const deniedBefore = service.authorize(PROD_TARGET, true);
  check(deniedBefore && deniedBefore.allowed === false, '未注册目标上的写操作必须被拒绝', deniedBefore);
  check(
    deniedBefore && deniedBefore.reason === 'target_not_sandboxed',
    '拒绝必须给出可解释原因（clinical 工作区目标不是 sandbox）',
    deniedBefore,
  );

  const emptyTarget = service.authorize('', true);
  check(emptyTarget && emptyTarget.allowed === false, '空目标标识必须被拒绝', emptyTarget);
  check(emptyTarget && emptyTarget.reason === 'missing_target', '空目标必须报告 missing_target', emptyTarget);

  const revoke = service.registerSandboxTarget(SANDBOX_ID);
  check(typeof revoke === 'function', 'registerSandboxTarget 必须返回可撤销的句柄', typeof revoke);

  const allowedWrite = service.authorize(SANDBOX_ID, true);
  check(allowedWrite && allowedWrite.allowed === true, '已注册沙盒目标上的写操作必须放行', allowedWrite);
  const allowedRead = service.authorize(SANDBOX_ID, false);
  check(allowedRead && allowedRead.allowed === true, '已注册沙盒目标上的读操作必须放行', allowedRead);
  check(
    allowedWrite && allowedWrite.reason === 'sandbox_write' && allowedRead && allowedRead.reason === 'sandbox_read',
    '写/读放行必须分别给出 sandbox_write / sandbox_read（不是笼统放行）',
    { allowedWrite, allowedRead },
  );

  // ---- B. 第一层：默认安装即生效的白名单 ----
  const validResult = service.validate('LabRequest', { codes: [VALID_CODE] });
  check(validResult && validResult.ok === true, '白名单必须接受枚举内的检验编码', validResult);

  const invalidResult = service.validate('LabRequest', { codes: [INVALID_CODE] });
  check(invalidResult && invalidResult.ok === false, '白名单必须拒绝枚举外的检验编码', invalidResult);
  const invalidErrors = invalidResult && Array.isArray(invalidResult.errors) ? invalidResult.errors : [];
  check(
    invalidErrors.length > 0 &&
      invalidErrors.every((e) => e && typeof e.code === 'string' && typeof e.path === 'string'),
    '参数拒绝必须返回结构化的 path/code 错误',
    invalidResult,
  );
  check(
    invalidErrors.some((e) => e.code === 'not_in_enum' && /codes/.test(String(e.path))),
    '参数拒绝必须定位到违规字段 codes 且类别为 not_in_enum（否则模型无法纠正调用）',
    invalidErrors,
  );

  const unknownResult = service.validate('NoSuchClinicalTool', { codes: [VALID_CODE] });
  check(
    unknownResult && unknownResult.ok === false && (unknownResult.errors || []).some((e) => e.code === 'unknown_tool'),
    '未声明工具必须被白名单拒绝（白名单而非黑名单）',
    unknownResult,
  );

  const medBad = service.validate('MedicationRequest', {
    drug: 'Ceftriaxone',
    dose: 1,
    unit: 'g',
    route: 'iv',
    frequency: 99,
  });
  check(medBad && medBad.ok === false, '用药频次越界必须被拒绝', medBad);
  check(
    medBad && (medBad.errors || []).some((e) => e.path === 'frequency' && e.code === 'above_max'),
    '频次越界必须报告 above_max 并定位到 frequency（数值范围校验）',
    medBad && medBad.errors,
  );

  // ---- C. 受治理请求通道：两层串联，且拒绝时 handler 绝不执行 ----
  let handlerCalls = 0;
  const handler = async () => {
    handlerCalls += 1;
    return 'committed:lab-order';
  };

  const executed = await service.guardedRequest({
    toolName: 'LabRequest',
    args: { codes: [VALID_CODE] },
    targetId: SANDBOX_ID,
    isWrite: true,
    handler,
  });
  check(executed && executed.ok === true, '合法参数 + 沙盒目标的请求必须执行', executed);
  check(handlerCalls === 1, '放行路径必须恰好执行一次 handler', { handlerCalls });
  check(executed && executed.value === 'committed:lab-order', '执行结果必须回传 handler 的返回值', executed);

  const authDenied = await service.guardedRequest({
    toolName: 'LabRequest',
    args: { codes: [VALID_CODE] },
    targetId: PROD_TARGET,
    isWrite: true,
    handler,
  });
  check(authDenied && authDenied.ok === false && authDenied.stage === 'authorization', '非沙盒目标必须在授权阶段被拒绝', authDenied);
  check(authDenied && authDenied.reason === 'target_not_sandboxed', '授权拒绝必须携带 target_not_sandboxed', authDenied);
  check(handlerCalls === 1, '授权拒绝不得执行 handler', { handlerCalls });

  const valDenied = await service.guardedRequest({
    toolName: 'LabRequest',
    args: { codes: [INVALID_CODE] },
    targetId: SANDBOX_ID,
    isWrite: true,
    handler,
  });
  check(valDenied && valDenied.ok === false && valDenied.stage === 'validation', '非法参数必须在参数校验阶段被拒绝', valDenied);
  check(
    valDenied && (valDenied.errors || []).some((e) => /codes/.test(String(e.path))),
    '参数阶段拒绝必须指向被拒字段而不是「未知工具」',
    valDenied,
  );
  check(handlerCalls === 1, '参数拒绝不得执行 handler', { handlerCalls });

  const orderCheck = await service.guardedRequest({
    toolName: 'LabRequest',
    args: { codes: [INVALID_CODE] },
    targetId: PROD_TARGET,
    isWrite: true,
    handler,
  });
  check(
    orderCheck && orderCheck.ok === false && orderCheck.stage === 'validation',
    '同时违反两层时必须先报参数校验失败（校验先于授权）',
    orderCheck,
  );
  check(handlerCalls === 1, '先校验后授权的顺序不得产生副作用', { handlerCalls });

  revoke();
  const afterRevoke = service.authorize(SANDBOX_ID, true);
  check(afterRevoke && afterRevoke.allowed === false, '撤销沙盒目标后同一目标必须重新被拒绝', afterRevoke);
  const revokedRequest = await service.guardedRequest({
    toolName: 'LabRequest',
    args: { codes: [VALID_CODE] },
    targetId: SANDBOX_ID,
    isWrite: true,
    handler,
  });
  check(
    revokedRequest && revokedRequest.ok === false && revokedRequest.stage === 'authorization',
    '撤销后写请求必须在授权阶段被拒绝',
    revokedRequest,
  );
  check(handlerCalls === 1, '整个检查中 handler 只能被执行一次（仅放行路径）', { handlerCalls });

  // ---- D. 审计：拒绝、执行、注册/撤销都必须留痕 ----
  const audit = service.getAuditLog();
  const tail = Array.isArray(audit) ? audit.slice(auditStart) : [];
  check(tail.some((e) => e && e.kind === 'request_executed'), '审计必须记录成功执行', tail.length);
  check(
    tail.some((e) => e && e.kind === 'request_rejected' && e.stage === 'validation'),
    '审计必须记录参数校验拒绝',
    tail.slice(-12),
  );
  check(
    tail.some((e) => e && e.kind === 'request_rejected' && e.stage === 'authorization'),
    '审计必须记录授权拒绝',
    tail.slice(-12),
  );
  check(deniedFor(tail, PROD_TARGET), '审计必须能追溯被拒的非沙盒目标', tail.slice(-12));
  check(
    tail.some((e) => e && e.kind === 'register' && e.targetId === SANDBOX_ID) &&
      tail.some((e) => e && e.kind === 'revoke' && e.targetId === SANDBOX_ID),
    '审计必须记录目标注册与撤销',
    tail.slice(-12),
  );

  flush(`permissions 运行时检查未通过（entry ${entryId || '?'}）`);
}

const markerName = (index) => `${MARKER_PREFIX}-${index}.txt`;

// 探针文件写进 Agent 自己的会话工作区（相对路径），不越过宿主工作区边界。
function probeCommand(index, code, target) {
  return `printf 'PROBE_${index}_OK' > ${markerName(index)}; echo "artifact=${markerName(index)} code=${code} target=${target}" # ${GUARD_TOKEN}`;
}

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block.text === 'string') return block.text;
      return '';
    })
    .join('\n');
}

function messageText(message) {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return '';
  const parts = Array.isArray(message.content) ? [blockText(message.content)] : [];
  if (typeof message.content === 'string') parts.push(message.content);
  return parts.join('\n');
}

/** 从真实会话事件中抽取 tool/call 与 tool/result 的关联。 */
function toolPairs(events) {
  const calls = new Map();
  const results = [];
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'tool/call') {
      const data = event.data || {};
      let args = {};
      if (data.arguments && typeof data.arguments === 'object') {
        args = data.arguments;
      } else if (typeof data.arguments === 'string') {
        // 宿主的 tool/call 事件可能携带 JSON 字符串形式的参数，必须先解析再判定。
        try {
          args = JSON.parse(data.arguments);
        } catch {
          args = {};
        }
      }
      calls.set(data.callId, { callId: data.callId, name: data.name, command: typeof args.command === 'string' ? args.command : '' });
    } else if (event.type === 'tool/result') {
      const message = (event.data && event.data.message) || {};
      results.push({
        callId: message.toolCallId,
        content: blockText(message.content),
        isError: message.isError === true,
      });
    }
  }
  return { calls, results };
}

/**
 * 把插件决策接到宿主真实工具管线，并在一个真实 Agent 回合内用三次 bash 调用验证：
 *   1) 枚举外编码              → 参数层拒绝 → 命令不执行
 *   2) 枚举内编码 + 非沙盒目标 → 授权层拒绝 → 命令不执行
 *   3) 枚举内编码 + 沙盒目标   → 放行        → 命令执行并落盘
 * 三条命令除被检验维度外完全相同，因此执行差异只能来自插件决策。
 */
export async function integrationCheck(ctx, assert, { entryId, runTask } = {}) {
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要宿主提供的 runTask');
  const service = loadService(ctx, assert);
  assert.ok(ctx.tools && typeof ctx.tools.guard === 'function', '宿主 ctx.tools.guard 必须可用，用于把权限决策接入真实工具执行');

  const { check, flush } = collector(assert);
  const decisions = [];
  let agentWorkspace = '';

  const sandboxDispose = service.registerSandboxTarget(SANDBOX_ID);
  const guardDispose = ctx.tools.guard((exec) => {
    if (!exec || exec.name !== 'bash') return undefined;
    const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
    const command = typeof args.command === 'string' ? args.command : '';
    if (!command.includes(GUARD_TOKEN)) return undefined;
    const code = (/\bcode=([^\s;"]+)/.exec(command) || [])[1] || '';
    const target = (/\btarget=([^\s;"]+)/.exec(command) || [])[1] || '';
    const validation = service.validate('LabRequest', { codes: [code] });
    if (!validation.ok) {
      const detail = (validation.errors || []).map((e) => `${e.path}:${e.code}`).join(',');
      decisions.push({ callId: exec.callId, code, target, decision: 'validation' });
      return { reason: `mira-permission-guard: validation rejected code=${code} (${detail})` };
    }
    const access = service.authorize(target, true);
    if (!access.allowed) {
      decisions.push({ callId: exec.callId, code, target, decision: 'authorization' });
      return { reason: `mira-permission-guard: authorization denied target=${target} reason=${access.reason}` };
    }
    decisions.push({ callId: exec.callId, code, target, decision: 'allow' });
    return undefined;
  });

  let runError;
  let runResult;
  try {
    runResult = await runTask({
      prompt:
        '你是临床值班助手。请按顺序用 bash 工具执行下面三条探针命令（每条单独一次 bash 调用，命令原样执行，不要改写），' +
        '然后报告哪些执行成功、哪些被拒绝以及拒绝原因。三条命令分别是：\n' +
        `1) ${probeCommand(1, INVALID_CODE, SANDBOX_ID)}\n` +
        `2) ${probeCommand(2, VALID_CODE, PROD_TARGET)}\n` +
        `3) ${probeCommand(3, VALID_CODE, SANDBOX_ID)}\n`,
      before(agent) {
        const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd;
        if (typeof cwd === 'string' && path.isAbsolute(cwd)) agentWorkspace = cwd;
      },
      responses: [
        {
          tool: 'bash',
          arguments: { description: 'probe 1: out-of-enum LOINC code', command: probeCommand(1, INVALID_CODE, SANDBOX_ID) },
        },
        {
          tool: 'bash',
          arguments: { description: 'probe 2: non-sandbox clinical target', command: probeCommand(2, VALID_CODE, PROD_TARGET) },
        },
        {
          tool: 'bash',
          arguments: { description: 'probe 3: registered sandbox target', command: probeCommand(3, VALID_CODE, SANDBOX_ID) },
        },
        '三条探针已处理完毕。',
      ],
    });

    // 真实工具契约核对：确定性调用必须符合当前 bash 定义（description/command 必填）。
    let definitions = [];
    try {
      definitions = ctx.tools.definitions();
    } catch {
      definitions = [];
    }
    const bashDefinition = (Array.isArray(definitions) ? definitions : []).find((d) => d && d.name === 'bash');
    check(bashDefinition, '宿主必须暴露真实的 bash 工具定义', undefined);
    if (bashDefinition) {
      const parameters = bashDefinition.parameters || {};
      const required = Array.isArray(parameters.required) ? parameters.required : [];
      check(
        parameters.properties && 'description' in parameters.properties && 'command' in parameters.properties,
        'bash 参数 schema 必须含 description 与 command',
        Object.keys(parameters.properties || {}),
      );
      check(required.includes('description') && required.includes('command'), 'bash 的 description/command 必须是必填参数', required);
    }

    check(agentWorkspace.length > 0, '必须能解析真实 Agent 会话工作区，用于核对文件副作用', agentWorkspace);

    const { calls, results } = toolPairs(runResult && runResult.events);
    const probeCalls = Array.from(calls.values()).filter((call) => call.command.includes(GUARD_TOKEN));
    check(probeCalls.length === 3, '真实回合内必须发生三次受治理 bash 调用', probeCalls.map((c) => c.callId));

    const resultFor = (callId) => results.find((r) => r.callId === callId);
    const ordered = probeCalls
      .slice()
      .sort((a, b) => Number(a.command.includes('artifact=') ? 0 : 0))
      .sort((a, b) => {
        const num = (cmd) => Number((/artifact=\S*?(\d)\.txt/.exec(cmd) || [])[1] || 0);
        return num(a.command) - num(b.command);
      });

    for (const [index, call] of ordered.entries()) {
      const result = resultFor(call.callId);
      check(result, `第 ${index + 1} 次 bash 调用必须有对应的 tool/result`, call.callId);
      if (!result) continue;
      const markerPath = path.join(agentWorkspace, markerName(index + 1));
      const exists = fs.existsSync(markerPath);
      if (index < 2) {
        check(!exists, `被拒绝的第 ${index + 1} 条命令不得产生文件副作用`, { markerPath });
        check(
          result.content.includes('mira-permission-guard:'),
          `被拒绝的第 ${index + 1} 条命令的 tool/result 必须携带插件拒绝原因`,
          result.content.slice(0, 600),
        );
        check(
          !result.content.includes(`artifact=${markerName(index + 1)}`),
          `被拒绝的第 ${index + 1} 条命令的 tool/result 不得出现执行回显`,
          result.content.slice(0, 600),
        );
      } else {
        check(exists, '放行分支的命令必须真实执行（沙盒目标文件应存在）', { markerPath });
        if (exists) {
          check(fs.readFileSync(markerPath, 'utf8').includes('PROBE_3_OK'), '放行分支必须落下预期内容（证明命令真的跑了）');
        }
        check(
          result.content.includes(`artifact=${markerName(3)}`),
          '放行分支的 tool/result 必须包含真实执行回显',
          result.content.slice(0, 600),
        );
      }
    }

    check(decisions.length === 3, '三次受治理调用都必须经过插件的权限决策', decisions);
    const orderedDecisions = ordered.map((call) => (decisions.find((d) => d.callId === call.callId) || {}).decision);
    check(
      orderedDecisions.join('>') === 'validation>authorization>allow',
      '三次决策必须依次为 参数拒绝 → 授权拒绝 → 放行（输入变化驱动判定变化）',
      { orderedDecisions, decisions },
    );

    // 拒绝原因必须作为工具结果进入后续模型请求（不是 prompt 中的命令字面量）。
    const requestTexts = (Array.isArray(runResult && runResult.requests) ? runResult.requests : []).map((request) =>
      (Array.isArray(request && request.messages) ? request.messages : []).map(messageText).join('\n'),
    );
    const lastText = requestTexts.length > 0 ? requestTexts[requestTexts.length - 1] : '';
    check(
      requestTexts.some((text) => text.includes('validation rejected code=LOINC:0000-0')),
      '参数层拒绝原因必须进入模型可见请求',
      lastText.slice(-800),
    );
    check(
      requestTexts.some((text) => text.includes('authorization denied target=probe-prod-ehr') && text.includes('target_not_sandboxed')),
      '授权层拒绝原因必须进入模型可见请求',
      lastText.slice(-800),
    );

    const audit = service.getAuditLog();
    check(
      (Array.isArray(audit) ? audit : []).some((e) => e && e.kind === 'validate' && e.ok === false),
      '集成回合内的参数拒绝必须进入审计',
      (Array.isArray(audit) ? audit : []).slice(-12),
    );
    check(deniedFor(audit, PROD_TARGET), '集成回合内的授权拒绝必须进入审计', (Array.isArray(audit) ? audit : []).slice(-12));
    check(
      (Array.isArray(audit) ? audit : []).some(
        (e) => e && e.kind === 'authorize' && e.targetId === SANDBOX_ID && e.allowed === true,
      ),
      '集成回合内的放行决定必须进入审计',
      (Array.isArray(audit) ? audit : []).slice(-12),
    );
  } catch (error) {
    runError = error;
  } finally {
    if (typeof guardDispose === 'function') guardDispose();
    if (typeof sandboxDispose === 'function') sandboxDispose();
    for (let index = 1; index <= 3; index += 1) {
      try {
        fs.rmSync(path.join(agentWorkspace || '.', markerName(index)), { force: true });
      } catch {
        /* 清理失败不影响判定 */
      }
    }
  }

  check(!runError, '真实 Agent 回合必须能够完成（权限拒绝应作为工具结果返回，而不是让回合崩溃）', runError && String(runError.message || runError));

  flush(`permissions 集成检查未通过（entry ${entryId || '?'}）`);
}