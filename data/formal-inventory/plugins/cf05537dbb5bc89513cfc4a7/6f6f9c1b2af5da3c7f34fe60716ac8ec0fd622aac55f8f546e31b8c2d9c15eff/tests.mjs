// LOCKED: false
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { isAbsolute, join } from 'node:path';
import {
  name,
  inject,
  apply,
  checkSkeleton,
  checkReadonlyEnvironment,
  checkForwardPurity,
  checkNoClipping,
  checkNumericContract,
  checkScenarioIsolation,
  validateCandidate,
  resolveBoundary,
  registerWritableRoot,
  evaluateWriteRequest,
} from './index.mjs';

// 合法候选：锚点齐全；forward 只读 theta.beta（不得被判为参数重绑定）。
const VALID_SOURCE = `
export const scenarioId = 'A';
export const timeIndex = 0;
export function forward(state, theta) {
  const beta = theta.beta;
  const dS = -beta * state.S * state.I;
  return { S: state.S + dS };
}
`;

// 非法候选：forward 内重绑定可训练参数 + NaN 字面量。
const INVALID_SOURCE = `
export const scenarioId = 'A';
export const timeIndex = 0;
export function forward(state, theta) {
  theta = { beta: NaN };
  return state;
}
`;

test('name and inject are exported', () => {
  assert.equal(name, 'esm-exec-boundary');
  assert.deepEqual(inject, []);
});

test('valid source passes all checks', () => {
  const r = validateCandidate({ source: VALID_SOURCE });
  assert.equal(r.ok, true);
  assert.equal(r.violations.filter((v) => v.severity === 'error').length, 0);
  assert.equal(typeof r.feedback, 'string');
  assert.ok(r.feedback.length > 0);
});

test('valid source verdict is deterministic', () => {
  assert.equal(JSON.stringify(validateCandidate({ source: VALID_SOURCE })), JSON.stringify(validateCandidate({ source: VALID_SOURCE })));
});

test('missing skeleton anchor is rejected', () => {
  const src = 'export function forward(state) { return state; }';
  const v = checkSkeleton(src);
  assert.ok(v.some((x) => x.code === 'SKELETON_ANCHOR_MISSING'));
});

test('readonly environment mutation is rejected', () => {
  const src = VALID_SOURCE + '\noptimizer = "sgd";\n';
  const v = checkReadonlyEnvironment(src);
  assert.ok(v.some((x) => x.code === 'READONLY_ENV_MUTATED'));
});

test('readonly marker reference is allowed', () => {
  const src = VALID_SOURCE + '\nexport const schedule = lr_scheduler;\n';
  assert.equal(checkReadonlyEnvironment(src).length, 0);
});

test('forward parameter reassignment is rejected', () => {
  const v = checkForwardPurity(INVALID_SOURCE);
  assert.ok(v.some((x) => x.code === 'FORWARD_PARAM_REASSIGN'));
});

test('forward member reassignment is rejected', () => {
  const src = `
export function forward(state, theta) {
  theta.beta = 1;
  return state;
}
`;
  assert.ok(checkForwardPurity(src).some((x) => x.code === 'FORWARD_PARAM_REASSIGN'));
});

test('reading trainable parameters is not a reassignment', () => {
  // 读取 theta.beta / 本地别名声明都是合法读取，不能误判为前向重绑定。
  const v = checkForwardPurity(VALID_SOURCE);
  assert.equal(v.length, 0);
});

test('clipping detection flags relu on parameters', () => {
  const src = VALID_SOURCE + '\nconst b = relu(beta);\n';
  const v = checkNoClipping(src);
  assert.ok(v.some((x) => x.code === 'PARAM_CLIPPING_DETECTED'));
});

test('clipping is a warning and never flips the verdict', () => {
  const r = validateCandidate({ source: VALID_SOURCE + '\nexport const betaFloor = relu(0);\n' });
  assert.equal(r.ok, true);
  assert.equal(r.violations.find((v) => v.code === 'PARAM_CLIPPING_DETECTED').severity, 'warning');
});

test('nonfinite literal is rejected', () => {
  const src = VALID_SOURCE + '\nconst x = NaN;\n';
  const v = checkNumericContract(src);
  assert.ok(v.some((x) => x.code === 'NONFINITE_LITERAL'));
});

test('scenario variable marked trainable is rejected', () => {
  const v = checkScenarioIsolation({ scenarioVars: ['vaxRate'], trainableVars: ['vaxRate', 'beta'] });
  assert.ok(v.some((x) => x.code === 'SCENARIO_VAR_TRAINABLE'));
});

test('scenario isolation passes when disjoint', () => {
  const v = checkScenarioIsolation({ scenarioVars: ['vaxRate'], trainableVars: ['beta'] });
  assert.equal(v.length, 0);
});

test('scenario isolation is enforced through validateCandidate', () => {
  const bad = validateCandidate({ source: VALID_SOURCE, descriptor: { scenarioVars: ['vaxRate'], trainableVars: ['vaxRate'] } });
  assert.equal(bad.ok, false);
  assert.ok(bad.feedback.includes('SCENARIO_VAR_TRAINABLE'));
});

test('invalid input types throw', () => {
  assert.throws(() => checkSkeleton(123), TypeError);
  assert.throws(() => checkScenarioIsolation(null), TypeError);
  assert.throws(() => validateCandidate(null), TypeError);
  assert.throws(() => validateCandidate({ source: undefined }), TypeError);
});

test('resolveBoundary returns absolute writable and readonly regions', () => {
  const b = resolveBoundary({ writableRoots: ['/tmp/a'] });
  assert.equal(b.mode, 'workspace-write');
  assert.deepEqual(b.writableRoots, ['/tmp/a']);
  assert.ok(b.readonlyRegions.includes('optimizer'));
  assert.ok(b.writableRoots.every((root) => isAbsolute(root)));
});

test('resolveBoundary without roots falls back to an absolute cwd', () => {
  const b = resolveBoundary({});
  assert.equal(b.writableRoots.length, 1);
  assert.ok(isAbsolute(b.writableRoots[0]));
});

test('registerWritableRoot adds and revokes', () => {
  const b = resolveBoundary({});
  const probe = join(process.cwd(), 'boundary-unit');
  const revoke = registerWritableRoot(b, probe);
  assert.ok(b.writableRoots.includes(probe));
  revoke();
  assert.ok(!b.writableRoots.includes(probe));
});

test('registerWritableRoot rejects invalid directory', () => {
  const b = resolveBoundary({});
  assert.throws(() => registerWritableRoot(b, ''), TypeError);
  assert.throws(() => registerWritableRoot(b, 'relative/dir'), TypeError);
});

test('evaluateWriteRequest denies readonly training environment paths', () => {
  const svc = apply({ provide() {} }, {});
  const decision = evaluateWriteRequest(svc, {
    filePath: join(process.cwd(), 'sim', 'optimizer_config.mjs'),
    content: VALID_SOURCE,
  });
  assert.equal(decision.kind, 'deny');
  assert.equal(decision.code, 'READONLY_ENV_MUTATED');
  assert.ok(decision.reason.includes('optimizer'));
});

test('evaluateWriteRequest denies writes outside the fill area', () => {
  const svc = apply({ provide() {} }, {});
  const decision = evaluateWriteRequest(svc, {
    filePath: join(process.cwd(), '..', 'escape.mjs'),
    content: VALID_SOURCE,
  });
  assert.equal(decision.kind, 'deny');
  assert.equal(decision.code, 'OUTSIDE_FILL_AREA');
});

test('evaluateWriteRequest denies invalid candidates and allows valid ones', () => {
  const svc = apply({ provide() {} }, {});
  const fillFile = join(process.cwd(), 'sim', 'forward_impl.mjs');
  const invalid = evaluateWriteRequest(svc, { filePath: fillFile, content: INVALID_SOURCE });
  assert.equal(invalid.kind, 'deny');
  const lines = invalid.reason.split('\n');
  assert.ok(lines.some((line) => line.includes('FORWARD_PARAM_REASSIGN')));
  assert.ok(lines.some((line) => line.includes('NONFINITE_LITERAL')));
  const valid = evaluateWriteRequest(svc, { filePath: fillFile, content: VALID_SOURCE });
  assert.equal(valid.kind, 'allow');
});

test('apply provides prefixed service', () => {
  const provided = {};
  const ctx = { provide(k, v) { provided[k] = v; } };
  const svc = apply(ctx, {});
  assert.ok(provided.esmExecBoundary);
  assert.equal(typeof svc.validate, 'function');
  const r = svc.validate(VALID_SOURCE);
  assert.equal(r.ok, true);
});

test('apply registers a real tools/pre-execute policy', async () => {
  const listeners = {};
  const ctx = {
    provide(k, v) { this.provided = v; },
    on(event, fn) { listeners[event] = fn; },
  };
  apply(ctx, {});
  const hook = listeners['tools/pre-execute'];
  assert.equal(typeof hook, 'function');

  const cwd = process.cwd();
  const agent = { session: { header: { cwd } } };
  const denyDecision = await hook(
    { name: 'write', arguments: { file_path: join(cwd, 'sim', 'optimizer_config.mjs'), content: VALID_SOURCE }, agent },
    () => ({ kind: 'allow' }),
  );
  assert.equal(denyDecision.kind, 'deny');
  assert.ok(denyDecision.reason.includes('READONLY_ENV_MUTATED'));

  const invalidDecision = await hook(
    { name: 'write', arguments: { file_path: join(cwd, 'sim', 'forward_impl.mjs'), content: INVALID_SOURCE }, agent },
    () => ({ kind: 'allow' }),
  );
  assert.equal(invalidDecision.kind, 'deny');

  let continued = false;
  const allowDecision = await hook(
    { name: 'write', arguments: { file_path: join(cwd, 'sim', 'forward_impl.mjs'), content: VALID_SOURCE }, agent },
    () => { continued = true; return { kind: 'allow' }; },
  );
  assert.ok(continued);
  assert.equal(allowDecision.kind, 'allow');

  // 其它工具不得被本策略改写。
  let otherContinued = false;
  await hook({ name: 'read', arguments: {} }, () => { otherContinued = true; return { kind: 'allow' }; });
  assert.ok(otherContinued);
});

test('apply rejects missing ctx.provide', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

// ---- runtimeCheck: 在真实 DSH Profile 中执行 ----
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');

  // 通过真实宿主反射读取插件提供的服务（不枚举 reflect.store）。
  const svc = ctx.reflect.get('esmExecBoundary');
  assert.ok(svc, 'esmExecBoundary service must be provided by plugin');
  assert.equal(typeof svc.validate, 'function');
  assert.equal(typeof svc.resolve, 'function');
  assert.equal(typeof svc.registerWritableRoot, 'function');
  assert.equal(typeof svc.evaluateWrite, 'function');
  assert.equal(ctx.reflect.get('esmExecBoundary'), svc, 'service identity must be stable');

  // 1) 合法候选通过，反馈非空且无 error。
  const okResult = svc.validate(VALID_SOURCE);
  assert.equal(okResult.ok, true, 'valid candidate should pass: ' + JSON.stringify(okResult.violations));
  assert.equal(okResult.violations.filter((v) => v.severity === 'error').length, 0);
  assert.equal(typeof okResult.feedback, 'string');
  assert.ok(okResult.feedback.length > 0);

  // 2) 裁决确定。
  assert.equal(JSON.stringify(svc.validate(VALID_SOURCE)), JSON.stringify(okResult));

  // 3) 非法候选被拒绝：只读训练环境 + 非法数值。
  const badResult = svc.validate(VALID_SOURCE + '\noptimizer = "adam";\nconst x = NaN;\n');
  assert.equal(badResult.ok, false, 'invalid candidate must be rejected');
  assert.ok(badResult.violations.some((v) => v.code === 'READONLY_ENV_MUTATED'));
  assert.ok(badResult.violations.some((v) => v.code === 'NONFINITE_LITERAL'));
  assert.ok(badResult.feedback.includes('READONLY_ENV_MUTATED'));

  // 4) 前向纯净性与缺失函数体。
  const repure = svc.validate(INVALID_SOURCE);
  assert.equal(repure.ok, false);
  assert.ok(repure.violations.some((v) => v.code === 'FORWARD_PARAM_REASSIGN'));
  const noForward = svc.validate("export const scenarioId = 'A';\nexport const timeIndex = 0;\n");
  assert.ok(noForward.violations.some((v) => v.code === 'FORWARD_BODY_MISSING'));

  // 5) 反裁剪只是结构信号。
  const clampOnly = svc.validate(VALID_SOURCE + '\nexport const betaFloor = relu(0);\n');
  assert.ok(clampOnly.violations.some((v) => v.code === 'PARAM_CLIPPING_DETECTED'));
  assert.equal(clampOnly.ok, true);

  // 6) 情景隔离。
  const iso = svc.validate(VALID_SOURCE, { scenarioVars: ['vax'], trainableVars: ['vax'] });
  assert.equal(iso.ok, false);
  assert.ok(iso.violations.some((v) => v.code === 'SCENARIO_VAR_TRAINABLE'));
  assert.equal(svc.validate(VALID_SOURCE, { scenarioVars: ['vax'], trainableVars: ['beta'] }).ok, true);

  // 7) 缺失输入路径被拒绝。
  assert.throws(() => svc.validate(undefined), TypeError);

  // 8) 边界解析与撤销：可写根必须是绝对路径，只读区含优化器。
  const boundary = svc.resolve({});
  assert.equal(typeof boundary.mode, 'string');
  assert.ok(Array.isArray(boundary.writableRoots) && boundary.writableRoots.length > 0);
  assert.ok(boundary.writableRoots.every((root) => isAbsolute(root)));
  assert.ok(boundary.readonlyRegions.some((region) => String(region).toLowerCase().includes('optimizer')));
  const probeRoot = join(process.cwd(), 'boundary-probe-runtime');
  const revoke = svc.registerWritableRoot(boundary, probeRoot);
  assert.ok(boundary.writableRoots.includes(probeRoot));
  revoke();
  assert.ok(!boundary.writableRoots.includes(probeRoot));
  assert.throws(() => svc.registerWritableRoot(boundary, ''), TypeError);

  // 9) 写入裁决：只读区与非法候选被拒绝，合法候选放行。
  const cwd = process.cwd();
  const readonlyDecision = svc.evaluateWrite({ filePath: join(cwd, 'sim', 'optimizer_config.mjs'), content: VALID_SOURCE });
  assert.equal(readonlyDecision.kind, 'deny');
  assert.equal(readonlyDecision.code, 'READONLY_ENV_MUTATED');
  const invalidDecision = svc.evaluateWrite({ filePath: join(cwd, 'sim', 'forward_impl.mjs'), content: INVALID_SOURCE });
  assert.equal(invalidDecision.kind, 'deny');
  assert.ok(invalidDecision.reason.includes('FORWARD_PARAM_REASSIGN'));
  const validDecision = svc.evaluateWrite({ filePath: join(cwd, 'sim', 'forward_impl.mjs'), content: VALID_SOURCE });
  assert.equal(validDecision.kind, 'allow');

  // 10) 真实宿主工具契约：write 工具以 file_path/content 暴露（DSH 投影为 JSON Schema）。
  if (ctx.tools && typeof ctx.tools.definitions === 'function') {
    const definitions = (await ctx.tools.definitions()) ?? [];
    const write = definitions.find((definition) => definition && definition.name === 'write');
    assert.ok(write, 'real profile should expose the write tool');
    const params = write.parameters ?? write.inputSchema ?? {};
    const properties = params.properties && typeof params.properties === 'object' ? params.properties : params;
    assert.ok('file_path' in properties, 'write tool must declare file_path');
    assert.ok('content' in properties, 'write tool must declare content');
    if (Array.isArray(params.required)) {
      assert.ok(params.required.includes('file_path'));
      assert.ok(params.required.includes('content'));
    }
  }
  assert.ok(ctx.sandboxPolicy && typeof ctx.sandboxPolicy.resolve === 'function', 'real host should expose sandboxPolicy');

  return { ok: true };
}