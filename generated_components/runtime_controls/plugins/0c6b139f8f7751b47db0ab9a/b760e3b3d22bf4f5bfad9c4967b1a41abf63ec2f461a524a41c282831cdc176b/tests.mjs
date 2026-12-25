// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  chooseRetrievalAction,
  normalizeEvidenceRecords,
  buildCitations,
  renderEvidenceSection
} from './index.mjs';

const NL = String.fromCharCode(10);

function collectPromptStrings(value, output, seen, depth) {
  if (value === null || value === undefined || depth > 8) return;
  if (typeof value === 'string') { output.push(value); return; }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectPromptStrings(item, output, seen, depth + 1);
    return;
  }
  if (typeof value.text === 'string') output.push(value.text);
  if (typeof value.content === 'string') output.push(value.content);
  if (value.sections !== undefined) collectPromptStrings(value.sections, output, seen, depth + 1);
  if (value.contexts !== undefined) collectPromptStrings(value.contexts, output, seen, depth + 1);
}

function promptText(assembled) {
  const output = [];
  collectPromptStrings(assembled && assembled.sections !== undefined ? assembled.sections : assembled, output, new Set(), 0);
  if (output.length > 0) return output.join(NL);
  try { return JSON.stringify(assembled); } catch (error) { return ''; }
}

test('plugin name is the target mechanism id', () => {
  assert.equal(name, 'retrieval-evidence-integration-control');
});

test('positive', () => {
  const action = chooseRetrievalAction({ enabled: true, needEvidence: true, recordCount: 0, retrievalReady: true });
  assert.equal(action, 'retrieve');
  const normalized = normalizeEvidenceRecords({ evidence: [{ id: 'ev-a', sourceRef: 'ref-a', text: ' synthetic evidence alpha ' }] });
  assert.equal(normalized.rejected, 0);
  assert.deepEqual(normalized.items, [{ id: 'ev-a', sourceRef: 'ref-a', text: 'synthetic evidence alpha' }]);
  const citations = buildCitations(normalized.items);
  assert.deepEqual(citations, [{ label: 'E1', evId: 'ev-a', sourceRef: 'ref-a' }]);
  const section = renderEvidenceSection({ enabled: true, needEvidence: true, items: normalized.items, reason: null });
  assert.ok(section.includes('[retrievalEvidenceIntegrationControl]'));
  assert.ok(section.includes('[E1]'));
  assert.ok(section.includes('synthetic evidence alpha'));
  assert.ok(section.includes('ref-a'));
  assert.ok(!section.includes('Evidence insufficient'));
});

test('negative', () => {
  const base = { enabled: true, needEvidence: true, recordCount: 0, retrievalReady: true };
  assert.equal(chooseRetrievalAction({ ...base, enabled: false }), 'skip-disabled');
  assert.equal(chooseRetrievalAction({ ...base, needEvidence: false }), 'skip-not-needed');
  assert.equal(chooseRetrievalAction({ ...base, retrievalReady: false }), 'mark-insufficient');
  const items = normalizeEvidenceRecords([{ id: 'ev-b', sourceRef: 'ref-b', text: 'synthetic evidence beta' }]).items;
  assert.equal(renderEvidenceSection({ enabled: false, needEvidence: true, items, reason: null }), '');
  assert.equal(renderEvidenceSection({ enabled: true, needEvidence: false, items, reason: null }), '');
  const insufficient = renderEvidenceSection({ enabled: true, needEvidence: true, items: [], reason: 'missing-config:retrievalTool' });
  assert.ok(insufficient.includes('Evidence insufficient'));
  assert.ok(insufficient.includes('missing-config:retrievalTool'));
  assert.ok(!insufficient.includes('sourceRef='));
  assert.deepEqual(buildCitations([]), []);
});

test('decision rule keeps single-condition boundaries', () => {
  const base = { enabled: true, needEvidence: true, recordCount: 0, retrievalReady: true };
  assert.equal(chooseRetrievalAction(base), 'retrieve');
  assert.equal(chooseRetrievalAction({ ...base, recordCount: 1 }), 'already-supported');
  assert.throws(() => chooseRetrievalAction({ ...base, enabled: 'yes' }), TypeError);
  assert.throws(() => chooseRetrievalAction({ ...base, recordCount: -1 }), TypeError);
  assert.throws(() => chooseRetrievalAction({ ...base, retrievalReady: 1 }), TypeError);
  assert.throws(() => chooseRetrievalAction(null), TypeError);
});

test('evidence normalization requires canonical unique records', () => {
  const normalized = normalizeEvidenceRecords([
    { id: ' ev-1 ', sourceRef: ' ref-1 ', text: ' text-1 ' },
    { id: 'ev-1', sourceRef: 'ref-2', text: 'duplicate' },
    { id: 'ev-2', sourceRef: '', text: 'no source' },
    'not-an-object',
    { id: 'ev-3', sourceRef: 'ref-3', text: 'text-3' }
  ]);
  assert.deepEqual(normalized.items, [
    { id: 'ev-1', sourceRef: 'ref-1', text: 'text-1' },
    { id: 'ev-3', sourceRef: 'ref-3', text: 'text-3' }
  ]);
  assert.equal(normalized.rejected, 3);
  assert.deepEqual(normalizeEvidenceRecords({ evidence: normalized.items }).items, normalized.items);
  assert.deepEqual(normalizeEvidenceRecords({}), { items: [], rejected: 0 });
  assert.deepEqual(normalizeEvidenceRecords(null), { items: [], rejected: 0 });
  assert.deepEqual(normalizeEvidenceRecords('not-an-array'), { items: [], rejected: 0 });
});

test('citation and prompt formatting fail closed', () => {
  assert.throws(() => buildCitations([{ id: '', sourceRef: 'ref' }]), TypeError);
  assert.throws(() => buildCitations('not-an-array'), TypeError);
  assert.throws(() => renderEvidenceSection({ enabled: true, needEvidence: true, items: 'bad', reason: null }), TypeError);
  assert.throws(() => renderEvidenceSection({ enabled: true, needEvidence: true, items: [{ id: 'ev', sourceRef: 'ref' }], reason: null }), TypeError);
  const items = normalizeEvidenceRecords([{ id: 'ev-z', sourceRef: 'ref-z', text: 'text-z' }]).items;
  const section = renderEvidenceSection({ enabled: true, needEvidence: true, items, reason: null });
  assert.ok(section.includes('Citation associations:'));
  assert.ok(section.includes('[E1] -> ref-z (ev-z)'));
});

export async function runtimeCheck(ctx, assert) {
  const serviceName = 'retrievalEvidenceIntegrationControl';
  const ctrl = ctx.reflect.get(serviceName);
  assert.ok(ctrl && typeof ctrl.handleRequest === 'function', serviceName + ' service must be registered');
  const original = ctrl.getState();
  const originalEnabled = original && typeof original.enabled === 'boolean' ? original.enabled : true;
  try {
    const rid = globalThis.crypto.randomUUID();
    const requestIdNeed = 'rc-need-' + rid;
    const evidenceId = 'rc-ev-' + rid;
    const sourceRef = 'rc-ref-' + rid;
    const evidenceText = 'synthetic runtime evidence ' + rid;
    ctrl.reset();
    ctrl.setEnabled(true);
    const pending = await ctrl.handleRequest({ requestId: requestIdNeed, needEvidence: true, query: 'synthetic query ' + rid });
    assert.equal(pending.enabled, true);
    assert.equal(pending.needEvidence, true);
    assert.ok(pending.status === 'insufficient' || pending.status === 'ready', 'enabled evidence request must be ready or insufficient, got ' + pending.status);
    const p1 = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(p1.includes('[' + serviceName + ']'), 'enabled evidence request must add the dynamic evidence section');
    const accepted = ctrl.acceptEvidence([{ id: evidenceId, sourceRef: sourceRef, text: evidenceText }]);
    assert.equal(accepted.status, 'ready');
    assert.equal(accepted.evidence.length, 1);
    assert.equal(accepted.citations.length, 1);
    assert.equal(accepted.citations[0].evId, evidenceId);
    assert.equal(accepted.citations[0].sourceRef, sourceRef);
    const p2 = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(p2.includes(evidenceText), 'accepted evidence must appear in assembled prompt');
    assert.ok(p2.includes(sourceRef), 'accepted source must appear in assembled prompt');
    assert.ok(p2.includes('[E1]'), 'citation label must appear in assembled prompt');
    assert.ok(!p2.includes('Evidence insufficient'), 'integrated evidence must not be marked insufficient');
    ctrl.setEnabled(false);
    const disabled = ctrl.getState();
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.status, 'disabled');
    assert.equal(disabled.evidence.length, 0);
    assert.equal(disabled.citations.length, 0);
    assert.equal(disabled.callTrace, null);
    const p3 = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!p3.includes('[' + serviceName + ']'), 'disabled state must not render the evidence section');
    assert.ok(!p3.includes(evidenceText), 'disabled state must not leak evidence text');
    const disabledReq = await ctrl.handleRequest({ requestId: 'rc-off-' + rid, needEvidence: true, query: 'synthetic query off ' + rid });
    assert.equal(disabledReq.status, 'disabled');
    assert.equal(disabledReq.callTrace, null);
    assert.equal(disabledReq.evidence.length, 0);
    ctrl.setEnabled(true);
    const notNeeded = await ctrl.handleRequest({ requestId: 'rc-nn-' + rid, needEvidence: false });
    assert.equal(notNeeded.status, 'not-needed');
    const p4 = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(!p4.includes('[' + serviceName + ']'), 'not-needed state must not render the evidence section');
  } finally {
    try { ctrl.setEnabled(originalEnabled); } finally { ctrl.reset(); }
  }
}
