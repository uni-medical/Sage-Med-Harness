// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAliasIndex,
  resolveAlias,
  resolveMargin,
  renderTemplates,
  buildContext,
  apply,
  name,
  inject,
} from './index.mjs';

const PREFIX = 'oncoagentCtx';
const SERVICE = `${PREFIX}Service`;

function count(haystack, needle) {
  if (typeof haystack !== 'string' || needle === '') return 0;
  let n = 0;
  let at = 0;
  for (;;) {
    const i = haystack.indexOf(needle, at);
    if (i === -1) return n;
    n += 1;
    at = i + needle.length;
  }
}

function evidenceLine(text, needle) {
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (raw.includes(needle)) return raw.trim().replace(/\s+/g, ' ');
  }
  return '';
}

function ownText(assembled) {
  const sections = (assembled && assembled.sections) || [];
  const contexts = (assembled && assembled.contexts) || [];
  return [
    ...sections.filter((s) => s && typeof s.name === 'string' && s.name.startsWith(PREFIX)).map((s) => s.text || ''),
    ...contexts.filter((c) => c && typeof c.name === 'string' && c.name.startsWith(PREFIX)).map((c) => c.text || ''),
  ].join('\n');
}

test('plugin metadata', () => {
  assert.equal(name, 'oncoagent-context-assembly');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('buildAliasIndex normalizes keys and rejects duplicates', () => {
  const idx = buildAliasIndex({ 'Lung': ['Lung_L', 'Lung_R'], 'VB whole': 'VB_whole' });
  assert.equal(idx.size, 2);
  assert.deepEqual(idx.get('lung').targets, ['Lung_L', 'Lung_R']);
  assert.deepEqual(idx.get('vbwhole').targets, ['VB_whole']);
  assert.throws(() => buildAliasIndex({ 'Lung': 'A', 'lung': 'B' }), /duplicate alias/);
  assert.throws(() => buildAliasIndex({ 'X': [] }), /at least one target/);
  assert.throws(() => buildAliasIndex(null), /plain object/);
});

test('resolveAlias matches case/space-insensitively and reports multi', () => {
  const idx = buildAliasIndex({ 'Lung': ['Lung_L', 'Lung_R'], 'Heart': 'Heart' });
  const a = resolveAlias(idx, ' lung ');
  assert.equal(a.matched, true);
  assert.equal(a.canonical, 'Lung');
  assert.deepEqual(a.targets, ['Lung_L', 'Lung_R']);
  assert.equal(a.multi, true);
  const b = resolveAlias(idx, 'HEART');
  assert.equal(b.multi, false);
  assert.deepEqual(b.targets, ['Heart']);
  const c = resolveAlias(idx, 'Spleen');
  assert.equal(c.matched, false);
  assert.deepEqual(c.targets, []);
  assert.throws(() => resolveAlias(idx, ''), /non-empty string/);
  assert.throws(() => resolveAlias({}, 'x'), /Map/);
});

test('resolveMargin parses string ranges and applies deterministic rules', () => {
  assert.deepEqual(resolveMargin('5-10 mm', {}), { value: 7.5, unit: 'mm', source: 'midpoint' });
  assert.deepEqual(resolveMargin('5-10 mm', { physicianPreference: 'low' }), { value: 5, unit: 'mm', source: 'physicianPreference:low' });
  assert.deepEqual(resolveMargin('5-10 mm', { physicianPreference: 'high' }), { value: 10, unit: 'mm', source: 'physicianPreference:high' });
  assert.deepEqual(resolveMargin('5-10 mm', { physicianPreference: 8 }), { value: 8, unit: 'mm', source: 'physicianPreference:number' });
  assert.deepEqual(resolveMargin('0-10 mm', { doseLevel: 50 }), { value: 5, unit: 'mm', source: 'doseLevel' });
  assert.deepEqual(resolveMargin('0-10 mm', { doseLevel: 200 }), { value: 10, unit: 'mm', source: 'doseLevel' });
  assert.deepEqual(resolveMargin({ min: 2, max: 4, unit: 'cm' }, {}), { value: 3, unit: 'cm', source: 'midpoint' });
});

test('resolveMargin rejects invalid input', () => {
  assert.throws(() => resolveMargin('abc', {}), /cannot parse/);
  assert.throws(() => resolveMargin({ min: 10, max: 5 }, {}), /must not exceed/);
  assert.throws(() => resolveMargin({ min: 'a', max: 5 }, {}), /finite numbers/);
  assert.throws(() => resolveMargin('5-10 mm', { physicianPreference: 20 }), /outside/);
  assert.throws(() => resolveMargin('5-10 mm', { physicianPreference: 'extreme' }), /physicianPreference/);
  assert.throws(() => resolveMargin('5-10 mm', { doseLevel: 'high' }), /doseLevel/);
  assert.throws(() => resolveMargin(42, {}), /range string or/);
});

test('renderTemplates formats entries and rejects bad shapes', () => {
  const out = renderTemplates([{ id: 'ctv', expression: 'CTV = X', description: 'd' }, { id: 'ptv', expression: 'PTV = Y' }]);
  assert.deepEqual(out, ['[ctv] CTV = X — d', '[ptv] PTV = Y']);
  assert.throws(() => renderTemplates([{ id: '', expression: 'x' }]), /non-empty string/);
  assert.throws(() => renderTemplates('nope'), /array/);
});

test('buildContext assembles sections deterministically', () => {
  const text = buildContext({
    role: 'expert radiation oncology agent',
    aliases: { Lung: ['Lung_L', 'Lung_R'], 'VB whole': 'VB_whole' },
    segmentableStructures: ['Lung_L', 'Lung_R', 'Heart'],
    margins: { m_ctv: '5-10 mm' },
    patientContext: { physicianPreference: 'low' },
  });
  assert.match(text, /Role: expert radiation oncology agent/);
  assert.match(text, /\[ctv\] CTV = \(GTV \+ m_ctv\) \\ OARs/);
  assert.match(text, /Lung -> Lung_L, Lung_R \(apply per component, then union\)/);
  assert.doesNotMatch(text, /VB whole -> VB_whole \(apply per component/, 'single-target alias must not be annotated as multi-component');
  assert.match(text, /Segmentable structures: Lung_L, Lung_R, Heart/);
  assert.match(text, /m_ctv = 5 mm \(source: physicianPreference:low\)/);
  assert.throws(() => buildContext(null), /plain object/);
});

test('apply registers a constant static section and one authoritative dynamic context', () => {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      section(s) { sections.push(s); },
      context(c) { contexts.push(c); },
    },
    provide(k, v) { provided.set(k, v); },
  };
  const svc = apply(fakeCtx, { role: 'r', margins: { m: '1-3 mm' } });

  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, `${PREFIX}.static`);
  assert.equal(typeof sections[0].text, 'string');
  assert.match(sections[0].text, /radiation oncology guideline-to-implementation agent/);
  assert.doesNotMatch(sections[0].text, /Mandatory templates:/, 'static section must not repeat configured template text');
  assert.doesNotMatch(sections[0].text, /Role:/, 'static section must not repeat the configured role');

  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, `${PREFIX}.dynamic`);
  assert.equal(typeof contexts[0].text, 'function');

  const initial = [sections[0].text, contexts[0].text()].join('\n');
  assert.match(initial, /\[ctv\] CTV = \(GTV \+ m_ctv\) \\ OARs/);
  assert.match(initial, /m = 2 mm/);
  assert.equal(count(initial, 'Role: r'), 1, 'the configured role must be contributed exactly once');
  assert.equal(count(initial, 'm = 2 mm'), 1, 'a resolved margin must be contributed exactly once');

  assert.ok(provided.has(SERVICE));
  assert.equal(provided.get(SERVICE), svc);
  assert.equal(svc.getText(), contexts[0].text());

  const staticText = sections[0].text;
  const updated = svc.update({ role: 'r2' });
  assert.match(updated, /Role: r2/);
  assert.equal(contexts[0].text(), updated);
  assert.equal(sections[0].text, staticText, 'static framing must not change with configuration');
  assert.equal(sections.length, 1, 'update must not register another section');
  assert.equal(contexts.length, 1, 'update must not register another context');
  const afterUpdate = [sections[0].text, contexts[0].text()].join('\n');
  assert.equal(count(afterUpdate, 'Role: r2'), 1);
  assert.ok(
    !afterUpdate.split(/\r?\n/).some((line) => line.trim() === 'Role: r'),
    'the superseded configuration must be replaced, not accumulated',
  );

  assert.throws(() => apply({}, {}), /systemPrompt/);
  assert.throws(() => apply({ systemPrompt: {} }, {}), /systemPrompt/);
});

test('service.update is atomic: a rejected configuration keeps text and resolvers intact', () => {
  const sections = [];
  const contexts = [];
  const svc = apply(
    { systemPrompt: { section(s) { sections.push(s); }, context(c) { contexts.push(c); } }, provide() {} },
    { role: 'accepted', aliases: { Lung: ['Lung_L', 'Lung_R'] }, margins: { m_ctv: '5-10 mm' }, patientContext: { physicianPreference: 'high' } },
  );
  const acceptedText = svc.getText();
  assert.match(acceptedText, /m_ctv = 10 mm \(source: physicianPreference:high\)/);
  assert.equal(svc.resolveMargin('5-10 mm').value, 10);

  const rejection = (nextConfig) => {
    try {
      svc.update(nextConfig);
      return null;
    } catch (error) {
      return String((error && error.message) || error);
    }
  };

  assert.match(rejection({ role: 'bad', margins: { m_ctv: '5-10 mm' }, patientContext: { physicianPreference: 30 } }), /outside/);
  assert.match(rejection({ role: 'bad', margins: { m_ctv: 'five to ten mm' } }), /cannot parse/);
  assert.match(rejection({ role: 'bad', margins: { m_ctv: { min: 10, max: 5 } } }), /must not exceed/);
  assert.match(rejection({ role: 'bad', aliases: { Heart: [] } }), /at least one target/);

  assert.equal(svc.getText(), acceptedText, 'rejected configurations must not change the injected text');
  assert.equal(contexts[0].text(), acceptedText);
  assert.equal(svc.resolveMargin('5-10 mm').value, 10, 'rejected configuration must not replace the margin context');
  assert.equal(svc.resolveAlias('lung').matched, true, 'rejected configuration must not replace the alias map');

  assert.match(svc.update({ role: 'recovered', margins: { m: '2-4 mm' } }), /m = 3 mm \(source: midpoint\)/);
  assert.equal(count([sections[0].text, contexts[0].text()].join('\n'), 'Role: recovered'), 1);
  assert.doesNotMatch(contexts[0].text(), /Role: accepted/);
});

/**
 * 原生自检：在真实 DSH Profile 中直接使用已安装实例（不再次 apply、不构造 mock ctx）。
 * 第三个参数是可选的宿主元数据，角色断言只在宿主提供 role 时生效。
 */
export async function runtimeCheck(ctx, assert, options = {}) {
  const { role } = options || {};
  if (role !== undefined) {
    assert.equal(role, 'contextMemory', 'declared harness role must be contextMemory');
  }
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt service required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'real host reflection layer required');

  const readOwn = async () => ownText(await ctx.systemPrompt.assemble({}));

  const boot = await ctx.systemPrompt.assemble({});
  assert.ok(
    ((boot && boot.sections) || []).some((s) => s.name === `${PREFIX}.static`),
    `installed plugin must register section ${PREFIX}.static`,
  );
  assert.ok(
    ((boot && boot.contexts) || []).some((c) => c.name === `${PREFIX}.dynamic`),
    `installed plugin must register context ${PREFIX}.dynamic`,
  );
  const bootText = ownText(boot);
  assert.match(bootText, /\[ctv\] CTV = \(GTV \+ m_ctv\) \\ OARs/, 'default CTV template must be compiled into the installed prompt');
  assert.match(bootText, /\[ptv\] PTV = CTV \+ m_ptv/, 'default PTV template must be compiled into the installed prompt');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc.update === 'function', `installed plugin must provide ${SERVICE}.update()`);

  const token = `selfcheck${Math.random().toString(36).slice(2, 10)}`;
  const lowConfig = {
    role: `role-${token}-low`,
    aliases: { Lung: ['Lung_L', 'Lung_R'], 'VB whole': 'VB_whole' },
    segmentableStructures: ['Lung_L', 'Lung_R'],
    margins: { m_ctv: '5-10 mm' },
    patientContext: { physicianPreference: 'low' },
  };
  svc.update(lowConfig);
  const low = await readOwn();
  assert.ok(evidenceLine(low, 'Role:').includes(`role-${token}-low`), 'configured role must reach the assembled prompt');
  assert.ok(evidenceLine(low, 'm_ctv =').includes('m_ctv = 5 mm (source: physicianPreference:low)'), 'low preference must select the range minimum');
  assert.ok(evidenceLine(low, 'Lung ->').includes('Lung -> Lung_L, Lung_R (apply per component, then union)'), 'multi-structure alias must expand');
  assert.doesNotMatch(low, /VB whole -> VB_whole \(apply per component/, 'single-target alias must not be annotated as multi');
  assert.equal(count(low, `role-${token}-low`), 1, 'configuration must be injected exactly once');
  assert.equal(await readOwn(), low, 'unchanged configuration must assemble byte-identically');

  svc.update({ ...lowConfig, role: `role-${token}-high`, patientContext: { physicianPreference: 'high' } });
  const high = await readOwn();
  assert.ok(evidenceLine(high, 'm_ctv =').includes('m_ctv = 10 mm (source: physicianPreference:high)'), 'high preference must select the range maximum');
  assert.ok(!high.includes(`role-${token}-low`), 'a new configuration must replace the previous text');
  assert.equal(svc.resolveMargin('5-10 mm').value, 10, 'service margin resolution must use the configured patient context');

  const accepted = svc.getText();
  const rejection = (nextConfig) => {
    try {
      svc.update(nextConfig);
      return null;
    } catch (error) {
      return String((error && error.message) || error);
    }
  };
  assert.match(rejection({ role: `role-${token}-bad`, margins: { m_ctv: '5-10 mm' }, patientContext: { physicianPreference: 30 } }), /outside/);
  assert.match(rejection({ role: `role-${token}-bad`, margins: { m_ctv: 'five to ten mm' } }), /cannot parse/);
  assert.match(rejection({ role: `role-${token}-bad`, aliases: { Heart: [] } }), /at least one target/);
  assert.equal(svc.getText(), accepted, 'a rejected configuration must not change the service text');
  assert.equal(await readOwn(), high, 'a rejected configuration must not change the injected prompt');
  assert.equal(svc.resolveMargin('5-10 mm').value, 10, 'a rejected configuration must not pollute the margin context');

  const miss = svc.resolveAlias('Spleen');
  assert.equal(miss.matched, false, 'unknown guideline term must not be silently mapped');
  assert.deepEqual(miss.targets, []);

  svc.update({ role: `role-${token}-final`, margins: { m: '2-4 mm' }, patientContext: {} });
  assert.ok(evidenceLine(await readOwn(), 'm =').includes('m = 3 mm (source: midpoint)'), 'service must keep working after a rejected configuration');
}