// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  buildRationaleDocument,
  parseRationaleDocument,
  buildVerificationContext,
  renderVerificationContext,
  extractCodes,
  apply,
} from './index.mjs';

const STATE_NAME = 'icdagent-structured-context:state';
const DOCUMENT_NAME = 'icdagent-structured-context:document';

const NOTE_A = 'the note documents DMII diet controlled';
const NOTE_B = 'the note documents CAD s/p CABG';

function findContext(assembled, contextName) {
  const found = (assembled.contexts || []).find((item) => item.name === contextName);
  return found && typeof found.text === 'string' ? found.text : null;
}

test('exports name and inject', () => {
  assert.equal(name, 'icdagent-structured-context');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('buildRationaleDocument joins paragraphs with default separator and appends conclusion', () => {
  const doc = buildRationaleDocument([
    { code: 'E11.9', rationale: 'note mentions DMII diet controlled' },
    { code: 'I25.10', rationale: 'note mentions CAD s/p CABG' },
  ]);
  const parts = doc.split('\n\n');
  assert.equal(parts.length, 3);
  assert.equal(parts[0], '|E11.9| is supported because note mentions DMII diet controlled');
  assert.equal(parts[1], '|I25.10| is supported because note mentions CAD s/p CABG');
  assert.equal(parts[2], 'Therefore, the correct ICD codes are |E11.9|, |I25.10|.');
});

test('buildRationaleDocument honors custom separator, delimiter and conclusion template', () => {
  const doc = buildRationaleDocument(
    [{ code: 'A1', rationale: 'r1' }],
    { separator: '\n---\n', delimiter: '#', conclusionTemplate: 'Codes: {codes}' }
  );
  assert.equal(doc, '#A1# is supported because r1\n---\nCodes: #A1#');
});

test('buildRationaleDocument rejects invalid entries', () => {
  assert.throws(() => buildRationaleDocument('nope'), TypeError);
  assert.throws(() => buildRationaleDocument([null]), TypeError);
  assert.throws(() => buildRationaleDocument([{ code: '', rationale: 'x' }]), TypeError);
  assert.throws(() => buildRationaleDocument([{ code: 'A', rationale: '   ' }]), TypeError);
});

test('parseRationaleDocument round-trips a built document', () => {
  const entries = [
    { code: 'E11.9', rationale: 'note mentions DMII' },
    { code: 'I25.10', rationale: 'note mentions CAD' },
  ];
  const doc = buildRationaleDocument(entries);
  const parsed = parseRationaleDocument(doc);
  assert.deepEqual(parsed.entries, entries);
  assert.deepEqual(parsed.codes, ['E11.9', 'I25.10']);
  assert.match(parsed.conclusion, /Therefore, the correct ICD codes are/);
});

test('parseRationaleDocument round-trips custom separator and delimiter', () => {
  const doc = buildRationaleDocument(
    [{ code: 'A1', rationale: 'r1' }],
    { separator: '\n---\n', delimiter: '#', conclusionTemplate: 'Codes: {codes}' }
  );
  const parsed = parseRationaleDocument(doc, { separator: '\n---\n', delimiter: '#' });
  assert.deepEqual(parsed.entries, [{ code: 'A1', rationale: 'r1' }]);
  assert.deepEqual(parsed.codes, ['A1']);
});

test('parseRationaleDocument handles empty document and rejects non-string', () => {
  assert.throws(() => parseRationaleDocument(''), TypeError);
  assert.throws(() => parseRationaleDocument(42), TypeError);
  const parsed = parseRationaleDocument('Therefore, the correct ICD codes are |A|.');
  assert.equal(parsed.entries.length, 0);
  assert.deepEqual(parsed.codes, ['A']);
});

test('parseRationaleDocument keeps non-conforming middle segments as unparsed', () => {
  const doc = 'free text\n\n|A| is supported because x\n\nTherefore, the correct ICD codes are |A|.';
  const parsed = parseRationaleDocument(doc);
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].code, null);
  assert.equal(parsed.entries[0].rationale, 'free text');
  assert.equal(parsed.entries[1].code, 'A');
  assert.equal(parsed.entries[1].rationale, 'x');
});

test('buildVerificationContext produces fixed triple and appends rejected candidates', () => {
  const fragments = buildVerificationContext(
    {
      sourceText: 'clinical note body',
      candidateCode: 'E11.9',
      candidateRationale: 'DMII diet controlled',
      codeDescription: 'Type 2 diabetes mellitus without complications',
    },
    { rejectedCandidates: [{ code: 'I25.10', description: 'Atherosclerotic heart disease' }] }
  );
  assert.equal(fragments.length, 3);
  assert.equal(fragments[0].kind, 'source');
  assert.equal(fragments[0].text, 'clinical note body');
  assert.equal(fragments[1].kind, 'candidate');
  assert.match(fragments[1].text, /\|E11\.9\|: Type 2 diabetes mellitus without complications/);
  assert.match(fragments[1].text, /Rationale: DMII diet controlled/);
  assert.equal(fragments[2].kind, 'rejected');
  assert.equal(fragments[2].text, '|I25.10|: Atherosclerotic heart disease');
});

test('buildVerificationContext rejects missing fields', () => {
  assert.throws(() => buildVerificationContext(null), TypeError);
  assert.throws(
    () => buildVerificationContext({ sourceText: 'x', candidateCode: 'A', candidateRationale: 'r' }),
    TypeError
  );
  assert.throws(
    () =>
      buildVerificationContext(
        { sourceText: 'x', candidateCode: 'A', candidateRationale: 'r', codeDescription: 'd' },
        { rejectedCandidates: [{}] }
      ),
    TypeError
  );
});

test('renderVerificationContext joins fragments with kind tags', () => {
  const rendered = renderVerificationContext([
    { kind: 'source', text: 'note' },
    { kind: 'candidate', text: 'cand' },
  ]);
  assert.equal(rendered, '[source] note\n\n[candidate] cand');
  assert.throws(() => renderVerificationContext([{ kind: 'x' }]), TypeError);
});

test('extractCodes finds delimiter-wrapped codes', () => {
  assert.deepEqual(extractCodes('codes |A1| and |B2| here'), ['A1', 'B2']);
  assert.deepEqual(extractCodes('no codes'), []);
  assert.throws(() => extractCodes(''), TypeError);
});

test('apply registers prefixed section and contexts and exposes service', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section(s) {
        sections.push(s);
      },
      context(c) {
        contexts.push(c);
      },
    },
    provide(key, value) {
      provided[key] = value;
    },
  };
  const service = apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'icdagent-structured-context:format');
  assert.match(sections[0].text, /Structured rationale documents use the separator/);
  assert.match(sections[0].text, /\|CODE\|/);
  assert.equal(contexts.length, 2);
  assert.equal(contexts[0].name, STATE_NAME);
  assert.equal(contexts[1].name, DOCUMENT_NAME);
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(contexts[0].text(), 'No structured rationale document has been assembled yet.');
  assert.equal(typeof provided.icdagent_structured_context_service, 'object');
  assert.equal(provided.icdagent_structured_context_service, service);

  service.buildRationaleDocument([{ code: 'A', rationale: 'r' }]);
  assert.match(contexts[0].text(), /revision 1/);
  assert.match(contexts[0].text(), /1 rationale paragraph/);
  assert.equal(
    contexts[1].text(),
    '|A| is supported because r\n\nTherefore, the correct ICD codes are |A|.'
  );

  // Re-parsing the document that is already current is not a new observation.
  service.parseRationaleDocument(service.snapshot().lastDocument);
  assert.equal(service.snapshot().revision, 1);
  service.parseRationaleDocument('free text\n\nTherefore, the correct ICD codes are |A|.');
  assert.equal(service.snapshot().revision, 2);
  // The unparsed segment is not a valid rationale paragraph.
  assert.match(contexts[0].text(), /revision 2: 0 rationale paragraph/);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt is required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'the real host must expose ctx.reflect.get');

  // Use the service instance that the host already installed for this profile.
  const service = ctx.reflect.get('icdagent_structured_context_service');
  assert.ok(service, 'the installed profile must register icdagent_structured_context_service');
  for (const method of [
    'buildRationaleDocument',
    'parseRationaleDocument',
    'buildVerificationContext',
    'renderVerificationContext',
    'extractCodes',
    'snapshot',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }

  const initial = await ctx.systemPrompt.assemble({});
  const initialSectionNames = (initial.sections || []).map((s) => s.name);
  assert.ok(
    initialSectionNames.includes('icdagent-structured-context:format'),
    'format section must appear in the assembled prompt'
  );
  assert.equal(
    findContext(initial, STATE_NAME),
    'No structured rationale document has been assembled yet.',
    'initial dynamic context must report that no document exists'
  );

  const doc = service.buildRationaleDocument([
    { code: 'E11.9', rationale: NOTE_A },
    { code: 'I25.10', rationale: NOTE_B },
  ]);
  assert.equal(
    doc,
    `|E11.9| is supported because ${NOTE_A}\n\n|I25.10| is supported because ${NOTE_B}\n\n` +
      'Therefore, the correct ICD codes are |E11.9|, |I25.10|.'
  );

  const assembled = await ctx.systemPrompt.assemble({});
  assert.equal(
    findContext(assembled, STATE_NAME),
    'Structured rationale document revision 1: 2 rationale paragraph(s), 2 code(s) in conclusion.',
    'assembled dynamic context must reflect the document just built'
  );
  assert.equal(
    findContext(assembled, DOCUMENT_NAME),
    doc,
    'assembled document context must expose the current rationale document to the model'
  );

  const parsed = service.parseRationaleDocument(doc);
  assert.deepEqual(parsed.entries, [
    { code: 'E11.9', rationale: NOTE_A },
    { code: 'I25.10', rationale: NOTE_B },
  ]);
  assert.deepEqual(parsed.codes, ['E11.9', 'I25.10']);

  const malformed = service.parseRationaleDocument(
    'free text without code\n\n|A1| is supported because evidence\n\nTherefore, the correct ICD codes are |A1|.'
  );
  assert.equal(malformed.entries.length, 2);
  assert.equal(malformed.entries[0].code, null);
  assert.equal(malformed.entries[0].rationale, 'free text without code');
  assert.equal(malformed.entries[1].code, 'A1');

  const afterParse = await ctx.systemPrompt.assemble({});
  assert.equal(
    findContext(afterParse, STATE_NAME),
    'Structured rationale document revision 2: 1 rationale paragraph(s), 1 code(s) in conclusion.',
    'parsing a new document must change the model-visible dynamic context'
  );

  assert.deepEqual(service.extractCodes('candidate |A1| and |B2| here'), ['A1', 'B2']);
  assert.deepEqual(service.extractCodes('no wrapped codes here'), []);

  const fragments = service.buildVerificationContext(
    {
      sourceText: 'clinical note body',
      candidateCode: 'E11.9',
      candidateRationale: 'DMII diet controlled',
      codeDescription: 'Type 2 diabetes mellitus without complications',
    },
    { rejectedCandidates: [{ code: 'I25.10', description: 'Atherosclerotic heart disease' }] }
  );
  assert.equal(fragments.length, 3);
  assert.deepEqual(fragments.map((item) => item.kind), ['source', 'candidate', 'rejected']);

  const rendered = service.renderVerificationContext(fragments);
  assert.ok(rendered.includes('[source] clinical note body'));
  assert.ok(rendered.includes('[rejected] |I25.10|'));

  const snapshot = service.snapshot();
  assert.equal(snapshot.revision, 3, 'build, a new parse, and the verification context advance the revision');
  assert.deepEqual(snapshot.lastParsed.codes, ['A1']);
  assert.equal(snapshot.lastVerification.length, 3);

  assert.throws(() => service.buildRationaleDocument([{ code: 'A1', rationale: '   ' }]), TypeError);
  assert.throws(() => service.buildVerificationContext({ sourceText: 'only source' }), TypeError);
  assert.throws(() => service.parseRationaleDocument(''), TypeError);
}