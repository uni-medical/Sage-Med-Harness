// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGlobalMemory,
  createLocalMemory,
  createToolRegistry,
  createMemoryService,
  name,
  inject,
  apply,
} from './index.mjs';

const SECTION_NAMES = [
  'cellagent-memory:global',
  'cellagent-memory:local',
  'cellagent-memory:tools',
];

test('global memory records and overwrites by stepId', () => {
  const g = createGlobalMemory();
  g.record('1', 'code-a');
  g.record('2', 'code-b');
  g.record('1', 'code-a2');
  assert.equal(g.size(), 2);
  assert.equal(g.get('1').content, 'code-a2');
  assert.equal(g.get('2').content, 'code-b');
  assert.equal(g.get('3'), null);
});

test('global memory rejects invalid input', () => {
  const g = createGlobalMemory();
  assert.throws(() => g.record(null, 'x'), TypeError);
  assert.throws(() => g.record('1', ''), TypeError);
  assert.throws(() => g.record('1', 123), TypeError);
});

test('global memory evicts oldest beyond maxEntries', () => {
  const g = createGlobalMemory({ maxEntries: 2 });
  g.record('1', 'a');
  g.record('2', 'b');
  g.record('3', 'c');
  assert.equal(g.size(), 2);
  assert.equal(g.get('1'), null);
  assert.equal(g.get('3').content, 'c');
});

test('local memory resets on new task', () => {
  const l = createLocalMemory();
  l.begin('task-1');
  l.append('error', 'boom');
  assert.equal(l.size(), 1);
  assert.equal(l.currentTaskId(), 'task-1');
  l.begin('task-2');
  assert.equal(l.size(), 0);
  assert.equal(l.currentTaskId(), 'task-2');
});

test('local memory rejects invalid input', () => {
  const l = createLocalMemory();
  assert.throws(() => l.begin(''), TypeError);
  assert.throws(() => l.append('', 'x'), TypeError);
  assert.throws(() => l.append('error', ''), TypeError);
});

test('tool registry search ranks by term hits', () => {
  const r = createToolRegistry();
  r.register('scanpy', 'single cell clustering and normalization');
  r.register('harmony', 'batch correction integration');
  const hits = r.search('batch correction');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, 'harmony');
});

test('tool registry rejects invalid input', () => {
  const r = createToolRegistry();
  assert.throws(() => r.register('', 'doc'), TypeError);
  assert.throws(() => r.register('x', ''), TypeError);
  assert.throws(() => r.search('x', 0), TypeError);
});

test('memory service renders sections', () => {
  const s = createMemoryService();
  s.global.record('1', 'final-code');
  s.local.begin('t1');
  s.local.append('error', 'oops');
  s.tools.register('scanpy', 'clustering');
  assert.match(s.renderGlobalSection(), /final-code/);
  assert.match(s.renderLocalSection(), /oops/);
  assert.match(s.renderToolsSection('clustering'), /scanpy/);
});

test('plugin exports expected shape', () => {
  assert.equal(name, 'cellagent-dual-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

function occurrences(text, marker) {
  return text.split(marker).length - 1;
}

/**
 * 原生 Profile 自检：插件已经由宿主加载，因此只能读取宿主实际注册的
 * cellagentMemory 服务（ctx.reflect.get），不能对同一个 live ctx 再次 apply。
 */
export async function runtimeCheck(ctx, check) {
  check.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'runtimeCheck requires the live DSH systemPrompt service');
  check.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'runtimeCheck requires the live DSH service reflection (ctx.reflect.get)');
  const service = ctx.reflect.get('cellagentMemory');
  check.ok(service, 'the loaded plugin must register the cellagentMemory service');
  check.ok(service.global && service.local && service.tools, 'the memory service must expose global, local and tools');
  for (const method of ['record', 'get', 'list', 'render', 'clear']) {
    check.equal(typeof service.global[method], 'function', 'global memory must expose ' + method);
  }
  for (const method of ['begin', 'append', 'reset', 'list', 'render', 'currentTaskId']) {
    check.equal(typeof service.local[method], 'function', 'local memory must expose ' + method);
  }
  for (const method of ['register', 'get', 'list', 'search']) {
    check.equal(typeof service.tools[method], 'function', 'tool registry must expose ' + method);
  }

  const markers = {
    globalOld: 'SELFCHECK_GLOBAL_OLD_C1A2',
    globalNew: 'SELFCHECK_GLOBAL_NEW_C3A4',
    local: 'SELFCHECK_LOCAL_TRACE_C5A6',
    tool: 'SELFCHECK_TOOL_DOC_C7A8',
  };

  service.global.clear();
  service.local.reset();
  try {
    service.global.record('1', markers.globalOld);
    service.global.record('1', markers.globalNew);
    service.local.begin('selfcheck-subtask');
    service.local.append('error', markers.local);
    service.tools.register('selfcheck-tool', markers.tool + ' annotate cell types');

    check.equal(service.global.get('1').content, markers.globalNew, 'the final artifact must replace the earlier artifact of the same step');
    check.equal(service.global.size(), 1, 'global memory keeps one final artifact per step');
    check.equal(service.local.currentTaskId(), 'selfcheck-subtask', 'local memory must track the current subtask');

    const assembled = await ctx.systemPrompt.assemble({});
    const entries = Array.isArray(assembled.sections) ? assembled.sections : [];
    const findSection = (sectionName) => entries.find((entry) => entry && entry.name === sectionName);
    const globalSection = findSection(SECTION_NAMES[0]);
    const localSection = findSection(SECTION_NAMES[1]);
    const toolsSection = findSection(SECTION_NAMES[2]);
    check.ok(globalSection, 'the plugin must contribute the global memory section to the live prompt');
    check.ok(localSection, 'the plugin must contribute the local memory section to the live prompt');
    check.ok(toolsSection, 'the plugin must contribute the tool documentation section to the live prompt');
    check.equal(entries.filter((entry) => entry && typeof entry.name === 'string' && entry.name.startsWith('cellagent-memory:')).length, 3, 'the plugin contributes exactly three uniquely named prompt sections');

    const globalText = String(globalSection.text);
    const localText = String(localSection.text);
    const toolsText = String(toolsSection.text);
    check.equal(occurrences(globalText, markers.globalNew), 1, 'the live global artifact must be injected exactly once');
    check.equal(occurrences(globalText, markers.globalOld), 0, 'a superseded artifact must not be injected');
    check.equal(occurrences(localText, markers.local), 1, 'the live local trace must be injected exactly once');
    check.equal(occurrences(toolsText, markers.tool), 1, 'the registered tool documentation must be injected exactly once');
    check.ok(!globalText.includes(markers.local), 'global and local memory must be separate contributions');
    check.ok(!localText.includes(markers.globalNew), 'local memory must not contain the global artifact');

    service.local.reset();
    const cleared = await ctx.systemPrompt.assemble({});
    const clearedText = (Array.isArray(cleared.sections) ? cleared.sections : [])
      .map((entry) => (entry && typeof entry.text === 'string' ? entry.text : ''))
      .join('\n');
    check.equal(occurrences(clearedText, markers.local), 0, 'ending the subtask must clear the local trace from the live prompt');
    check.equal(occurrences(clearedText, markers.globalNew), 1, 'clearing local memory must not clear global memory');
  } finally {
    service.global.clear();
    service.local.reset();
  }
}