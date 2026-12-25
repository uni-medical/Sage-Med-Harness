// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import {
  name,
  inject,
  DEFAULT_CONFIG,
  DEFAULT_SESSION_ID,
  normalizeQuestion,
  questionSimilarity,
  classifAnswer,
  toSingleSentence,
  appendCaseEntry,
  createInitialState,
  validateUpdateInput,
  extractQuestionAnswerPairs,
  findDuplicateInList,
  findDuplicateQuestion,
  applyUpdate,
  buildInjection,
  checkDuplicateQuestion,
  getMemorySnapshot,
  extractSessionId,
} from './index.mjs';

function extractAnyText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) parts.push(extractAnyText(item));
    return parts.join('');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return extractAnyText(value.content);
    if (value.message !== undefined) {
      const messageText = extractAnyText(value.message);
      if (messageText) return messageText;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return '';
}

function decodeToolResult(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if ('status' in raw || 'allowed' in raw || 'deleted' in raw || 'questions' in raw || 'caseText' in raw) return raw;
  }
  const text = extractAnyText(raw);
  if (text && text.trim()) {
    try {
      return JSON.parse(text);
    } catch {
    }
  }
  return raw;
}

function collectText(value, seen = new Set(), depth = 0) {
  if (typeof value === 'string') return value + String.fromCharCode(10);
  if (!value || typeof value !== 'object' || depth > 8) return '';
  if (seen.has(value)) return '';
  seen.add(value);
  const parts = [];
  if (Array.isArray(value)) {
    for (const item of value) parts.push(collectText(item, seen, depth + 1));
  } else {
    for (const key of Object.keys(value)) parts.push(collectText(value[key], seen, depth + 1));
  }
  return parts.join('');
}

test('plugin metadata', () => {
  assert.equal(name, 'medclarify-memory');
  assert.ok(inject.includes('systemPrompt'));
  assert.ok(inject.includes('tools'));
  assert.equal(createInitialState().sessionId, DEFAULT_SESSION_ID);
});

test('positive', () => {
  const q1 = 'Does the chest pain worsen during deep inspiration?';
  const a1 = 'Yes. It gets worse during deep inspiration.';
  const q2 = 'Do you have an elevated temperature?';
  const a2 = 'I am not sure';
  const initial = createInitialState('positive-cap', { initialCase: 'Initial case: chest pain.' });
  const config = { ...DEFAULT_CONFIG, active: true };
  const first = applyUpdate(initial, { question: q1, answer: a1 }, config);
  assert.equal(first.outcome.addedCount, 1);
  assert.equal(first.outcome.excludedCount, 0);
  assert.ok(first.state.caseText.includes('the patient answered'));
  assert.ok(first.state.caseText.includes('deep inspiration'));
  assert.equal(first.state.questions.length, 1);
  const second = applyUpdate(first.state, { question: q2, answer: a2 }, config);
  assert.equal(second.outcome.addedCount, 0);
  assert.equal(second.outcome.excludedCount, 1);
  assert.ok(!second.state.caseText.includes('I am not sure'));
  assert.equal(second.state.inquiries.length, 2);
  assert.equal(second.state.inquiries[1].status, 'excluded');
  assert.equal(second.state.inquiries[1].answer, null);
  const injection = buildInjection(second.state, config);
  assert.ok(injection.includes('<Patient Case>'));
  assert.ok(injection.includes('<Inquiries History>'));
  assert.ok(injection.includes('<Questions>'));
  assert.ok(injection.includes('Do not repeat the questions you have asked before in <Inquiries History> and <Questions>.'));
  assert.ok(injection.includes('deep inspiration'));
  assert.ok(injection.includes(q2));
  assert.ok(!injection.includes('I am not sure'));
  const duplicate = checkDuplicateQuestion(q1, second.state, config);
  assert.equal(duplicate.allowed, false);
  assert.equal(duplicate.duplicate, true);
  const fresh = checkDuplicateQuestion('Have you consumed alcohol recently?', second.state, config);
  assert.equal(fresh.allowed, true);
});

test('negative', () => {
  const q = 'Does the pain worsen during deep inspiration?';
  const a = 'Yes, it gets worse during deep inspiration.';
  const initial = createInitialState('negative-cap', { initialCase: 'Initial case: persistent cough.' });
  const inactive = { ...DEFAULT_CONFIG, active: false };
  const result = applyUpdate(initial, { question: q, answer: a }, inactive);
  assert.equal(result.outcome.addedCount, 0);
  assert.equal(result.state.caseText, 'Initial case: persistent cough.');
  assert.equal(result.state.questions.length, 0);
  assert.equal(result.state.inquiries.length, 0);
  assert.equal(buildInjection(result.state, inactive), '');
  const guard = checkDuplicateQuestion(q, result.state, inactive);
  assert.equal(guard.allowed, true);
  assert.equal(guard.duplicate, false);
  const fresh = createInitialState('negative-fresh');
  const active = { ...DEFAULT_CONFIG, active: true };
  assert.equal(buildInjection(fresh, active), '');
  assert.equal(checkDuplicateQuestion(q, fresh, active).allowed, true);
  const activeResult = applyUpdate(initial, { question: q, answer: a }, active);
  assert.equal(activeResult.outcome.addedCount, 1);
  assert.ok(activeResult.state.caseText.includes('deep inspiration'));
  assert.equal(checkDuplicateQuestion(q, activeResult.state, active).allowed, false);
});

test('filtering policy covers no-information and uncertain answers', () => {
  assert.equal(classifAnswer('', {}, '').informative, false);
  assert.equal(classifAnswer('None', {}, '').informative, false);
  assert.equal(classifAnswer('I am not sure', {}, '').informative, false);
  assert.equal(classifAnswer('不确定', {}, '').informative, false);
  assert.equal(classifAnswer('maybe', {}, '').informative, false);
  assert.equal(classifAnswer('Yes', {}, '').informative, true);
  assert.equal(classifAnswer('No', {}, '').informative, true);
  assert.equal(classifAnswer('The pain spreads to the back', {}, '').informative, true);
  assert.equal(classifAnswer('blue', { noInfoPatterns: [], extraNoInfoPatterns: ['^blue$'] }, '').informative, false);
  assert.equal(classifAnswer('anything', { answerFilter: () => false }, 'q').reason, 'custom-filter');
  assert.equal(classifAnswer('anything', { answerFilter: () => true }, 'q').informative, true);
});

test('single concise sentence and append behavior', () => {
  const sentence = toSingleSentence('Does it hurt?', 'Yes. It hurts during inspiration.', {});
  assert.equal(typeof sentence, 'string');
  assert.ok(!sentence.includes(String.fromCharCode(10)));
  assert.equal(sentence.slice(-1), '.');
  assert.equal((sentence.match(/[.]/g) || []).length, 1);
  assert.equal(appendCaseEntry('', sentence), sentence);
  assert.ok(appendCaseEntry('Initial.', sentence).includes('Initial.'));
  assert.ok(appendCaseEntry('Initial.', sentence).includes(sentence));
  const limited = toSingleSentence('A very long question '.repeat(10), 'answer '.repeat(40), { ...DEFAULT_CONFIG, maxSentenceLength: 40 });
  assert.ok(limited.length <= 40);
});

test('question dedup and similarity', () => {
  assert.equal(normalizeQuestion('  Does   IT hurt?  '), 'does it hurt');
  assert.equal(normalizeQuestion('Question: Does it hurt?'), 'does it hurt');
  const state = createInitialState('dedup', {});
  state.questions.push('Does the pain worsen when you take a deep inspiration?');
  const exact = findDuplicateQuestion('does the pain worsen when you take a deep inspiration', state, DEFAULT_CONFIG);
  assert.equal(exact.duplicate, true);
  const near = findDuplicateQuestion('Does the pain worsen when you take deep inspiration?', state, { ...DEFAULT_CONFIG, duplicateThreshold: 0.85 });
  assert.equal(near.duplicate, true);
  const distinct = findDuplicateQuestion('Have you consumed alcohol recently?', state, DEFAULT_CONFIG);
  assert.equal(distinct.duplicate, false);
  assert.ok(questionSimilarity('Does the pain worsen when you take a deep inspiration?', 'Does the pain worsen when you take a deep inspiration') > 0.99);
  const pairs = extractQuestionAnswerPairs({ qaPairs: [{ question: 'Q1' }, { question: 'Q2', answer: 'A2' }] });
  assert.equal(pairs.length, 2);
  assert.equal(pairs[0].answer, '');
});

test('candidate questions and asked questions interact correctly', () => {
  const q = 'Do you have an elevated temperature?';
  const initial = createInitialState('candidate-test');
  const config = { ...DEFAULT_CONFIG, active: true };
  const first = applyUpdate(initial, {
    candidateQuestions: [q],
    question: q,
    answer: 'Yes',
  }, config);
  assert.equal(first.outcome.candidateCount, 1);
  assert.equal(first.outcome.addedCount, 1);
  assert.equal(first.outcome.duplicateCount, 0);
  assert.equal(first.state.questions.length, 1);
  assert.equal(first.state.inquiries.length, 1);
  assert.ok(first.state.caseText.includes('temperature'));
  const second = applyUpdate(first.state, { question: q, answer: 'No' }, config);
  assert.equal(second.outcome.addedCount, 0);
  assert.equal(second.outcome.duplicateCount, 1);
  assert.equal(second.state.inquiries.length, 1);
});

test('invalid input and bounded pruning', () => {
  assert.equal(validateUpdateInput(null).valid, false);
  assert.equal(validateUpdateInput({}).valid, false);
  assert.equal(validateUpdateInput({ question: 7 }).valid, false);
  assert.equal(validateUpdateInput({ question: '   ' }).valid, false);
  const badResult = applyUpdate(createInitialState('invalid-test', { initialCase: 'Base.' }), {}, DEFAULT_CONFIG);
  assert.equal(badResult.state.caseText, 'Base.');
  assert.ok(badResult.outcome.errors.length > 0);
  const start = createInitialState('prune-test', { initialCase: 'Base.' });
  const one = applyUpdate(start, { question: 'Question one?', answer: 'Yes' }, { ...DEFAULT_CONFIG, maxCaseEntries: 1 });
  const two = applyUpdate(one.state, { question: 'Question two?', answer: 'Yes' }, { ...DEFAULT_CONFIG, maxCaseEntries: 1 });
  assert.ok(two.state.caseText.includes('Base.'));
  assert.ok(!two.state.caseText.includes('Question one'));
  assert.ok(two.state.caseText.includes('Question two'));
});

test('session extraction and memory snapshot', () => {
  assert.equal(extractSessionId({ session: { id: 's-1' } }), 's-1');
  assert.equal(extractSessionId({ agent: { session: { id: 's-2' } } }), 's-2');
  assert.equal(extractSessionId({ agent: { id: 's-3' } }), 's-3');
  assert.equal(extractSessionId(null), null);
  assert.equal(extractSessionId({}), null);
  const state = createInitialState('snap-test', { initialCase: 'Base.' });
  const result = applyUpdate(state, { question: 'Any pain?', answer: 'Yes' }, { ...DEFAULT_CONFIG, active: true });
  const snapshot = getMemorySnapshot(result.state, { ...DEFAULT_CONFIG, active: true });
  assert.equal(snapshot.sessionId, 'snap-test');
  assert.ok(snapshot.injectionFragment.includes('<Patient Case>'));
  assert.equal(snapshot.questions.length, 1);
  assert.equal(snapshot.inquiriesHistory.length, 1);
  const inactiveSnapshot = getMemorySnapshot(result.state, { ...DEFAULT_CONFIG, active: false });
  assert.equal(inactiveSnapshot.injectionFragment, '');
});

export async function runtimeCheck(ctx, assert) {
  const ensure = (condition, message) => {
    if (typeof assert?.ok === 'function') {
      assert.ok(condition, message);
      return;
    }
    if (typeof assert === 'function') {
      assert(condition, message);
      return;
    }
    if (!condition) throw new Error(message || 'condition failed');
  };
  const equal = (actual, expected, message) => {
    if (typeof assert?.equal === 'function') {
      assert.equal(actual, expected, message);
      return;
    }
    if (actual === expected) return;
    if (typeof assert === 'function') {
      assert(false, message || `expected ${expected}, got ${actual}`);
      return;
    }
    throw new Error(message || `expected ${expected}, got ${actual}`);
  };
  const uid = `mcm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  let counter = 0;
  const callTool = async (toolName, args) => {
    const callId = `${uid}_call_${counter += 1}`;
    const execution = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args ?? {}),
      }],
      signal: new AbortController().signal,
    });
    const results = execution && Array.isArray(execution.results) ? execution.results : [];
    const first = results.length > 0 ? results[0] : null;
    let raw = first && first.result !== undefined ? first.result : first;
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.result !== undefined && raw.type === undefined) {
      raw = raw.result;
    }
    return decodeToolResult(raw);
  };
  const otherSessionId = `${uid}_other`;
  try {
    await callTool('medclarify_memory_clear', {});
    const initialPrompt = collectText(await ctx.systemPrompt.assemble({}));
    ensure(!initialPrompt.includes(uid), 'initial prompt unexpectedly contained the new memory marker');
    const q1 = `Does the ${uid} chest pain worsen during deep inspiration?`;
    const a1 = `Yes, the ${uid} pain gets worse during deep inspiration`;
    const q2 = `Do you have an elevated ${uid} temperature?`;
    const update1 = await callTool('medclarify_memory_update', {
      question: q1,
      answer: a1,
      initialCase: `Initial case ${uid}: chest pain.`,
    });
    equal(update1.status, 'updated', 'update tool did not report updated');
    ensure(update1.addedCount === 1, 'informative answer was not added to the case');
    ensure(typeof update1.caseText === 'string' && update1.caseText.includes(uid), 'case text missing accumulated information');
    ensure(update1.caseText.includes('the patient answered'), 'case entry is not a single concise sentence');
    const update2 = await callTool('medclarify_memory_update', { question: q2, answer: 'I am not sure' });
    ensure(update2.excludedCount === 1, 'non-informative answer was not excluded');
    ensure(!update2.caseText.includes('I am not sure'), 'excluded noise answer entered the case');
    ensure(Array.isArray(update2.inquiriesHistory) && update2.inquiriesHistory.some(entry => entry.question === q2 && entry.status === 'excluded' && entry.answer === null), 'excluded inquiry was not recorded without raw noise');
    ensure(Array.isArray(update2.questions) && update2.questions.some(question => question === q2), 'asked question was not recorded in the Questions set');
    const assembled = await ctx.systemPrompt.assemble({});
    const assembledText = collectText(assembled);
    ensure(assembledText.includes('<Patient Case>'), 'assembled prompt is missing the Patient Case tag');
    ensure(assembledText.includes('<Inquiries History>'), 'assembled prompt is missing the Inquiries History tag');
    ensure(assembledText.includes('<Questions>'), 'assembled prompt is missing the Questions tag');
    ensure(assembledText.includes(uid), 'assembled prompt is missing accumulated case information');
    ensure(assembledText.includes(q2), 'assembled prompt is missing the asked question');
    ensure(assembledText.includes('Do not repeat the questions you have asked before in <Inquiries History> and <Questions>.'), 'assembled prompt is missing the no-repeat instruction');
    ensure(!assembledText.includes('I am not sure'), 'assembled prompt leaked the excluded noise answer');
    const duplicate = await callTool('medclarify_memory_check_question', { question: q1 });
    equal(duplicate.allowed, false, 'repeated asked question was not suppressed');
    equal(duplicate.duplicate, true, 'repeated asked question was not marked as duplicate');
    const fresh = await callTool('medclarify_memory_check_question', { question: `Did you notice ${uid} swelling?` });
    equal(fresh.allowed, true, 'new question was incorrectly suppressed');
    const repeatedUpdate = await callTool('medclarify_memory_update', { question: q1, answer: 'No' });
    ensure(repeatedUpdate.duplicateCount >= 1, 'duplicate update was not identified');
    const qOther = `Does the ${uid} other symptom appear?`;
    const aOther = `Yes, the ${uid} other symptom appears`;
    const otherUpdate = await callTool('medclarify_memory_update', {
      sessionId: otherSessionId,
      question: qOther,
      answer: aOther,
    });
    equal(otherUpdate.status, 'updated', 'other session update failed');
    ensure(otherUpdate.caseText.includes(aOther), 'other session case text was not updated');
    const assembledAfterOther = collectText(await ctx.systemPrompt.assemble({}));
    ensure(!assembledAfterOther.includes(qOther), 'memory from another session leaked into the default prompt assembly');
    ensure(assembledAfterOther.includes(uid), 'default memory disappeared after updating another session');
  } finally {
    try {
      await callTool('medclarify_memory_clear', {});
    } catch {
    }
    try {
      await callTool('medclarify_memory_clear', { sessionId: otherSessionId });
    } catch {
    }
  }
}
