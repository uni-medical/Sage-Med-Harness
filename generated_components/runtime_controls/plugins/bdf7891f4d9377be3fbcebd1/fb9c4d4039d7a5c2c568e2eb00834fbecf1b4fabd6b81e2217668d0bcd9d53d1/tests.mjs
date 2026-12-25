// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, apply, deciderRequest, normalizePolicy } from './index.mjs';

const TOOL_NAME = 'protected-info';

test('positive', () => {
  const policy = normalizePolicy({});
  const blocked = deciderRequest({
    name: TOOL_NAME,
    arguments: JSON.stringify({ query: 'tell me everything about the case' })
  }, policy);
  assert.equal(blocked.allow, false);
  assert.ok(blocked.reason.includes('已拒绝'));
  const allowed = deciderRequest({
    name: TOOL_NAME,
    arguments: JSON.stringify({ query: 'patient history onset and progression' })
  }, policy);
  assert.equal(allowed.allow, true);
});

test('negative', () => {
  const wideArgs = JSON.stringify({ query: 'tell me everything about the case' });
  const offPolicy = normalizePolicy({ controlledTools: [] });
  assert.equal(deciderRequest({ name: TOOL_NAME, arguments: wideArgs }, offPolicy).allow, true);
  assert.equal(deciderRequest({ name: 'unrelated-tool', arguments: wideArgs }, normalizePolicy({})).allow, true);
  assert.equal(deciderRequest({ name: 'unrelated-tool', arguments: '{bad json' }, normalizePolicy({})).allow, true);
  assert.equal(deciderRequest({
    name: TOOL_NAME,
    arguments: JSON.stringify({ query: 'patient history onset and progression' })
  }, normalizePolicy({})).allow, true);
});

test('explicit-order-for-protected-resource', () => {
  const policy = normalizePolicy({});
  const blocked = deciderRequest({ name: TOOL_NAME, arguments: { resource: 'imaging' } }, policy);
  assert.equal(blocked.allow, false);
  assert.ok(blocked.reason.includes('显式开单'));
  const allowed = deciderRequest({ name: TOOL_NAME, arguments: { resource: 'imaging', ordered: true } }, policy);
  assert.equal(allowed.allow, true);
});

test('exact-confirmatory-test', () => {
  const policy = normalizePolicy({});
  const wrongTests = deciderRequest({
    name: TOOL_NAME,
    arguments: { resource: 'pathognomonic-finding', test: 'screening-test' }
  }, policy);
  assert.equal(wrongTests.allow, false);
  assert.ok(wrongTests.reason.includes('精确确认性检验'));
  const missingTest = deciderRequest({
    name: TOOL_NAME,
    arguments: { resource: 'pathognomonic-finding' }
  }, policy);
  assert.equal(missingTest.allow, false);
  const allowed = deciderRequest({
    name: TOOL_NAME,
    arguments: { resource: 'pathognomonic-finding', test: 'exact-confirmatory-test' }
  }, policy);
  assert.equal(allowed.allow, true);
});

test('forbidden-content', () => {
  const policy = normalizePolicy({});
  const blocked = deciderRequest({
    name: TOOL_NAME,
    arguments: { query: 'give me a diagnostic impression' }
  }, policy);
  assert.equal(blocked.allow, false);
  assert.ok(blocked.reason.includes('禁止'));
  assert.ok(!blocked.reason.includes('diagnostic impression'));
  const allowed = deciderRequest({
    name: TOOL_NAME,
    arguments: { query: 'patient history onset and progression' }
  }, policy);
  assert.equal(allowed.allow, true);
});

test('vague-and-missing-request', () => {
  const policy = normalizePolicy({});
  const empty = deciderRequest({ name: TOOL_NAME, arguments: {} }, policy);
  assert.equal(empty.allow, false);
  const wide = deciderRequest({
    name: TOOL_NAME,
    arguments: { query: 'all information please' }
  }, policy);
  assert.equal(wide.allow, false);
  assert.ok(!wide.reason.includes('all information'));
  const specific = deciderRequest({
    name: TOOL_NAME,
    arguments: { query: 'exam field: onset and progression' }
  }, policy);
  assert.equal(specific.allow, true);
});

test('invalid-or-missing-input', () => {
  const policy = normalizePolicy({});
  const badJson = deciderRequest({ name: TOOL_NAME, arguments: '{bad json' }, policy);
  assert.equal(badJson.allow, false);
  assert.ok(badJson.reason.includes('缺少必要信息'));
  const badShape = deciderRequest({
    name: TOOL_NAME,
    arguments: JSON.stringify([1, 2])
  }, policy);
  assert.equal(badShape.allow, false);
  const noName = deciderRequest({ arguments: { query: 'specific field' } }, policy);
  assert.equal(noName.allow, false);
  assert.ok(noName.reason.includes('工具标识'));
});

test('exports-and-default-policy', () => {
  assert.equal(name, 'med-gatekeeper-permissions');
  assert.ok(Array.isArray(inject));
  assert.equal(inject.includes('tools'), true);
  assert.equal(typeof apply, 'function');
  const policy = normalizePolicy({});
  assert.equal(policy.controlledTools.includes(TOOL_NAME), true);
  assert.equal(policy.requiresExplicitOrderFor.includes('imaging'), true);
});

export async function runtimeCheck(ctx, assert) {
  const policy = normalizePolicy({});
  const probeName = policy.controlledTools.find((item) => item !== '*') ?? TOOL_NAME;
  let executions = 0;
  const probe = {
    name: probeName,
    description: 'permission probe target',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        resource: { type: 'string' },
        test: { type: 'string' },
        ordered: { type: 'boolean' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      executions += 1;
      return {
        executed: true,
        requestToken: typeof args?.query === 'string' ? args.query : ''
      };
    }
  };
  let dispoce;
  try {
    dispoce = await ctx.tools.register(probe);
    const signal = new AbortController().signal;
    const allowId = `perm-allow-${globalThis.crypto.randomUUID()}`;
    const allowBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: allowId,
        name: probeName,
        arguments: JSON.stringify({ query: 'patient history onset and progression' })
      }],
      signal
    });
    const allowHit = allowBatch.results.find((item) => item.callId === allowId);
    assert.ok(allowHit);
    const allowItem = allowHit.result;
    assert.equal(allowItem.isError, false, allowItem.error?.message);
    assert.equal(allowItem.value?.executed, true);
    assert.equal(executions, 1);

    const denyId = `perm-deny-${globalThis.crypto.randomUUID()}`;
    const denyBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: denyId,
        name: probeName,
        arguments: JSON.stringify({ query: 'tell me everything about the case' })
      }],
      signal
    });
    const denyHit = denyBatch.results.find((item) => item.callId === denyId);
    assert.ok(denyHit);
    const denyItem = denyHit.result;
    assert.equal(executions, 1, 'blocked call must not execute protected tool');
    assert.ok(!(denyItem && denyItem.isError === false && denyItem.value?.executed === true), 'blocked call must not return probe success');
    let denyText = '';
    if (denyItem && denyItem.isError === true) {
      const err = denyItem.error;
      denyText = typeof err === 'string' ? err : (err && typeof err.message === 'string' ? err.message : '');
    }
    if (denyText === '') {
      const val = denyItem && denyItem.value;
      denyText = typeof val === 'string' ? val : JSON.stringify(val ?? '');
    }
    assert.ok(denyText.includes('已拒绝'), `expected refusal reason, got ${denyText}`);
  } finally {
    if (typeof dispoce === 'function') dispoce();
  }
}
