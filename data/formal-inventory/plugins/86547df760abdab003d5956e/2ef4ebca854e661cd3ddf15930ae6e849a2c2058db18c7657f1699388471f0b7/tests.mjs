// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateToolCall,
  evaluateTargetAccess,
  defaultToolSchemas,
  resolveToolSchemas,
  apply,
  name,
  inject,
} from './index.mjs';

const schemas = {
  LabRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['codes'],
    properties: {
      codes: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'enum', values: ['LOINC:2160-0', 'LOINC:718-7', 'LOINC:6690-2'] } },
    },
  },
  MedicationRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['drug', 'dose', 'unit', 'route'],
    properties: {
      drug: { type: 'string', maxLength: 64, pattern: /^[A-Za-z][A-Za-z0-9 -]*$/ },
      dose: { type: 'number', min: 0.01, max: 5000 },
      unit: { type: 'enum', values: ['mg', 'mcg', 'g', 'mL'] },
      route: { type: 'enum', values: ['oral', 'iv', 'im', 'topical'] },
      frequency: { type: 'integer', min: 1, max: 24 },
    },
  },
};

test('plugin exports expected shape', () => {
  assert.equal(name, 'mira-permission-guard');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
});

test('valid lab request passes', () => {
  const r = validateToolCall(schemas, 'LabRequest', { codes: ['LOINC:2160-0', 'LOINC:718-7'] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
});

test('lab code outside enum is rejected', () => {
  const r = validateToolCall(schemas, 'LabRequest', { codes: ['LOINC:9999-9'] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'not_in_enum');
  assert.equal(r.errors[0].path, 'codes[0]');
});

test('empty lab code array rejected by minItems', () => {
  const r = validateToolCall(schemas, 'LabRequest', { codes: [] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'too_few_items');
});

test('too many lab codes rejected by maxItems', () => {
  const r = validateToolCall(schemas, 'LabRequest', { codes: ['LOINC:2160-0', 'LOINC:718-7', 'LOINC:6690-2', 'LOINC:2160-0'] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'too_many_items');
});

test('unknown tool rejected', () => {
  const r = validateToolCall(schemas, 'NopeRequest', {});
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'unknown_tool');
});

test('missing required property rejected', () => {
  const r = validateToolCall(schemas, 'MedicationRequest', { drug: 'Ceftriaxone', dose: 1, unit: 'g' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'missing_required' && e.path === 'route'));
});

test('additional property rejected', () => {
  const r = validateToolCall(schemas, 'MedicationRequest', { drug: 'Ceftriaxone', dose: 1, unit: 'g', route: 'iv', secret: 'x' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'unknown_property' && e.path === 'secret'));
});

test('dose below min rejected', () => {
  const r = validateToolCall(schemas, 'MedicationRequest', { drug: 'Ceftriaxone', dose: 0, unit: 'g', route: 'iv' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'below_min' && e.path === 'dose'));
});

test('dose above max rejected', () => {
  const r = validateToolCall(schemas, 'MedicationRequest', { drug: 'Ceftriaxone', dose: 6000, unit: 'g', route: 'iv' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'above_max' && e.path === 'dose'));
});

test('non-integer frequency rejected', () => {
  const r = validateToolCall(schemas, 'MedicationRequest', { drug: 'Ceftriaxone', dose: 1, unit: 'g', route: 'iv', frequency: 1.5 });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'not_integer' && e.path === 'frequency'));
});

test('string pattern mismatch rejected', () => {
  const r = validateToolCall(schemas, 'MedicationRequest', { drug: '1bad', dose: 1, unit: 'g', route: 'iv' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'pattern_mismatch' && e.path === 'drug'));
});

test('non-object args rejected', () => {
  const r = validateToolCall(schemas, 'LabRequest', ['LOINC:2160-0']);
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'not_object');
});

test('bad registry rejected', () => {
  const r = validateToolCall(null, 'LabRequest', {});
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'bad_registry');
});

// ---------- 默认安装的第一层策略（内置白名单） ----------

test('default install ships a non-empty clinical whitelist', () => {
  const registry = resolveToolSchemas();
  for (const toolName of ['LabRequest', 'MedicationRequest', 'RadiologyRequest', 'Admission']) {
    assert.ok(registry[toolName], `default whitelist must declare ${toolName}`);
  }
  assert.equal(registry.LabRequest.properties.codes.items.type, 'enum');
});

test('default whitelist accepts an in-enum LOINC code (creatinine 2160-0)', () => {
  const r = validateToolCall(resolveToolSchemas(), 'LabRequest', { codes: ['LOINC:2160-0'] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
});

test('default whitelist rejects an out-of-enum LOINC code with a structured codes[0] error', () => {
  const r = validateToolCall(resolveToolSchemas(), 'LabRequest', { codes: ['LOINC:0000-0'] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'not_in_enum');
  assert.equal(r.errors[0].path, 'codes[0]');
  assert.ok(Array.isArray(r.errors[0].allowed) && r.errors[0].allowed.length > 0);
});

test('default whitelist enforces medication dose/unit/route/frequency bounds', () => {
  const registry = resolveToolSchemas();
  const good = validateToolCall(registry, 'MedicationRequest', { drug: 'Ceftriaxone', dose: 1, unit: 'g', route: 'iv', frequency: 24 });
  assert.equal(good.ok, true);
  const badUnit = validateToolCall(registry, 'MedicationRequest', { drug: 'Ceftriaxone', dose: 1, unit: 'tablet', route: 'iv', frequency: 1 });
  assert.equal(badUnit.ok, false);
  assert.ok(badUnit.errors.some((e) => e.path === 'unit' && e.code === 'not_in_enum'));
  const badDose = validateToolCall(registry, 'MedicationRequest', { drug: 'Ceftriaxone', dose: 0, unit: 'g', route: 'iv', frequency: 1 });
  assert.equal(badDose.ok, false);
  assert.ok(badDose.errors.some((e) => e.path === 'dose' && e.code === 'below_min'));
  const badFrequency = validateToolCall(registry, 'MedicationRequest', { drug: 'Ceftriaxone', dose: 1, unit: 'g', route: 'iv', frequency: 25 });
  assert.equal(badFrequency.ok, false);
  assert.ok(badFrequency.errors.some((e) => e.path === 'frequency' && e.code === 'above_max'));
});

test('default whitelist rejects tools it does not declare (whitelist, not blacklist)', () => {
  const r = validateToolCall(resolveToolSchemas(), 'NoSuchClinicalTool', { codes: ['LOINC:2160-0'] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'unknown_tool');
});

test('config.toolSchemas overrides a built-in tool and can remove one', () => {
  const custom = {
    type: 'object',
    additionalProperties: false,
    required: ['codes'],
    properties: { codes: { type: 'array', minItems: 1, items: { type: 'enum', values: ['LOINC:1111-1'] } } },
  };
  const overridden = resolveToolSchemas({ toolSchemas: { LabRequest: custom } });
  assert.equal(validateToolCall(overridden, 'LabRequest', { codes: ['LOINC:2160-0'] }).ok, false);
  assert.equal(validateToolCall(overridden, 'LabRequest', { codes: ['LOINC:1111-1'] }).ok, true);
  assert.ok(overridden.MedicationRequest, 'other built-ins must survive a per-tool override');

  const removed = resolveToolSchemas({ toolSchemas: { LabRequest: null } });
  assert.equal(removed.LabRequest, undefined);
  assert.equal(validateToolCall(removed, 'LabRequest', { codes: ['LOINC:2160-0'] }).errors[0].code, 'unknown_tool');

  const extraOnly = resolveToolSchemas({ useDefaultSchemas: false, toolSchemas: { Custom: custom } });
  assert.deepEqual(Object.keys(extraOnly), ['Custom']);
  assert.equal(validateToolCall(extraOnly, 'LabRequest', { codes: ['LOINC:2160-0'] }).errors[0].code, 'unknown_tool');
});

test('built-in schemas are shared frozen defaults, not mutable global state', () => {
  assert.equal(Object.isFrozen(defaultToolSchemas), true);
  assert.equal(Object.isFrozen(defaultToolSchemas.LabRequest.properties.codes.items.values), true);
});

test('sandbox target access allows registered write', () => {
  const r = evaluateTargetAccess(new Set(['hapi-fhir-sandbox']), 'hapi-fhir-sandbox', true);
  assert.equal(r.allowed, true);
  assert.equal(r.reason, 'sandbox_write');
});

test('unregistered target denied', () => {
  const r = evaluateTargetAccess(new Set(['hapi-fhir-sandbox']), 'prod-ehr', true);
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'target_not_sandboxed');
});

test('missing target denied', () => {
  const r = evaluateTargetAccess(new Set(['hapi-fhir-sandbox']), '', true);
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'missing_target');
});

test('invalid write flag denied', () => {
  const r = evaluateTargetAccess(new Set(['hapi-fhir-sandbox']), 'hapi-fhir-sandbox', 'yes');
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'invalid_write_flag');
});

// ---------- 真实 DSH Profile 运行时检查 ----------
//
// 该函数由宿主在已安装本插件的真实 profile 中调用：ctx 是宿主 cordis ctx，
// 不接受任何伪造 ctx，也不重新 apply 本插件（会重复注册服务）。它验证的是
// 「默认安装即生效」的两层状态机：服务契约、内置白名单、沙盒隔离、受治理
// 请求通道的先后顺序、handler 不被执行、以及审计留痕。

function resolveService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    const fromReflect = ctx.reflect.get('miraPermissionGuard');
    if (fromReflect) return fromReflect;
  }
  if (typeof ctx.get === 'function') return ctx.get('miraPermissionGuard');
  return undefined;
}

export async function runtimeCheck(ctx, assert) {
  const service = resolveService(ctx);
  assert.ok(service, 'miraPermissionGuard service must be provided by the plugin');
  for (const method of ['validate', 'authorize', 'registerSandboxTarget', 'guardedRequest', 'getAuditLog']) {
    assert.equal(typeof service[method], 'function', `miraPermissionGuard.${method} must be a function`);
  }
  const SANDBOX = 'repair16-sandbox-lab-orders';
  const PROD = 'repair16-prod-ehr';
  const auditStart = Array.isArray(service.getAuditLog()) ? service.getAuditLog().length : 0;

  // ---- 第一层：默认安装的白名单必须真的可用（上一版本在此失败） ----
  const good = service.validate('LabRequest', { codes: ['LOINC:2160-0'] });
  assert.equal(good.ok, true, 'valid lab request should pass validation on a default install');

  const bad = service.validate('LabRequest', { codes: ['LOINC:0000-0'] });
  assert.equal(bad.ok, false, 'invalid LOINC code must be rejected');
  assert.equal(bad.errors[0].code, 'not_in_enum');
  assert.equal(bad.errors[0].path, 'codes[0]');
  assert.ok(bad.errors.every((e) => typeof e.code === 'string' && typeof e.path === 'string'), 'rejections must be structured path/code errors');

  const undeclared = service.validate('NoSuchClinicalTool', { codes: ['LOINC:2160-0'] });
  assert.equal(undeclared.ok, false, 'undeclared tool must be rejected by the whitelist');
  assert.equal(undeclared.errors[0].code, 'unknown_tool');

  const badMedication = service.validate('MedicationRequest', { drug: 'Ceftriaxone', dose: 1, unit: 'g', route: 'iv', frequency: 99 });
  assert.equal(badMedication.ok, false, 'dose/frequency outside declared bounds must be rejected');
  assert.ok(badMedication.errors.some((e) => e.path === 'frequency' && e.code === 'above_max'));

  // ---- 第二层：未注册拒绝 → 注册放行 → 撤销后再次拒绝 ----
  const denied = service.authorize(PROD, true);
  assert.equal(denied.allowed, false, 'unregistered target must be denied');
  assert.equal(denied.reason, 'target_not_sandboxed');

  const missing = service.authorize('', true);
  assert.equal(missing.allowed, false, 'empty target must be denied');
  assert.equal(missing.reason, 'missing_target');

  const revoke = service.registerSandboxTarget(SANDBOX);
  assert.equal(typeof revoke, 'function', 'registerSandboxTarget must return a disposer');
  try {
    const allowed = service.authorize(SANDBOX, true);
    assert.equal(allowed.allowed, true, 'registered sandbox target must be allowed');
    assert.equal(allowed.reason, 'sandbox_write');
    const allowedRead = service.authorize(SANDBOX, false);
    assert.equal(allowedRead.allowed, true, 'registered sandbox target must allow reads');
    assert.equal(allowedRead.reason, 'sandbox_read');
    assert.notEqual(allowed.reason, denied.reason, 'target change must change the decision reason');

    // ---- 受治理请求通道：先参数后授权，拒绝时 handler 绝不执行 ----
    let handlerCalls = 0;
    const handler = async ({ args }) => {
      handlerCalls += 1;
      return { accepted: args.codes.length };
    };

    const valDenied = await service.guardedRequest({ toolName: 'LabRequest', args: { codes: ['LOINC:0000-0'] }, targetId: SANDBOX, isWrite: true, handler });
    assert.equal(valDenied.ok, false);
    assert.equal(valDenied.stage, 'validation');
    assert.ok(valDenied.errors.some((e) => e.path === 'codes[0]'));
    assert.equal(handlerCalls, 0, 'handler must not run when validation fails');

    const authDenied = await service.guardedRequest({ toolName: 'LabRequest', args: { codes: ['LOINC:2160-0'] }, targetId: PROD, isWrite: true, handler });
    assert.equal(authDenied.ok, false);
    assert.equal(authDenied.stage, 'authorization');
    assert.equal(authDenied.reason, 'target_not_sandboxed');
    assert.equal(handlerCalls, 0, 'handler must not run when authorization fails');

    const orderCheck = await service.guardedRequest({ toolName: 'LabRequest', args: { codes: ['LOINC:0000-0'] }, targetId: PROD, isWrite: true, handler });
    assert.equal(orderCheck.stage, 'validation', 'validation must be reported before authorization');
    assert.equal(handlerCalls, 0);

    const executed = await service.guardedRequest({ toolName: 'LabRequest', args: { codes: ['LOINC:2160-0'] }, targetId: SANDBOX, isWrite: true, handler });
    assert.equal(executed.ok, true, 'valid parameters plus sandbox target must execute');
    assert.deepEqual(executed.value, { accepted: 1 });
    assert.equal(handlerCalls, 1, 'handler must run exactly once on the allowed path');

    const unknownDenied = await service.guardedRequest({ toolName: 'NoSuchClinicalTool', args: {}, targetId: SANDBOX, isWrite: true, handler });
    assert.equal(unknownDenied.stage, 'validation');
    assert.equal(handlerCalls, 1);
  } finally {
    revoke();
  }

  const afterRevoke = service.authorize(SANDBOX, true);
  assert.equal(afterRevoke.allowed, false, 'revoked target must be denied again');
  assert.equal(afterRevoke.reason, 'target_not_sandboxed');

  // ---- 审计：拒绝、执行、注册/撤销都可追溯 ----
  const log = service.getAuditLog();
  const tail = Array.isArray(log) ? log.slice(auditStart) : [];
  assert.ok(tail.some((e) => e.kind === 'request_rejected' && e.stage === 'validation'), 'audit must record validation rejections');
  assert.ok(tail.some((e) => e.kind === 'request_rejected' && e.stage === 'authorization'), 'audit must record authorization rejections');
  assert.ok(tail.some((e) => e.kind === 'request_executed'), 'audit must record the executed request');
  assert.ok(
    tail.some((e) => e.kind === 'authorize' && e.targetId === PROD && e.allowed === false),
    'audit must trace the denied non-sandbox target',
  );
  assert.ok(tail.some((e) => e.kind === 'register' && e.targetId === SANDBOX), 'audit must record target registration');
  assert.ok(tail.some((e) => e.kind === 'revoke' && e.targetId === SANDBOX), 'audit must record target revocation');
}