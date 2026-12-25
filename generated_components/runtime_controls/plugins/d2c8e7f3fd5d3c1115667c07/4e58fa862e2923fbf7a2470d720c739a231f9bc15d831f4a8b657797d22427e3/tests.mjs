// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as impl from './index.mjs';

const skills = [
  { name: 'infographics', description: 'create infographics and schematic charts', body: '# Infographics\nRead references/charts.md and scripts/plot.py.', references: ['references/charts.md'], describes: [] },
  { name: 'dou-sant', description: 'retrieve and clean tabular data sets', body: '# Data\nUse references/clean.md only.', references: ['references/clean.md'], describes: [] },
  { name: 'scientific-schematics', description: 'draw scientific schematic figures', body: '# Schematics\nSee references/schematics.md.', references: ['references/schematics.md'], describes: [] }
];

test('positive', () => {
  const hits = impl.selectSkills('create an infographic chart for the result', skills, 0.25);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].name, 'infographics');
  const hit = hits[0].name;
  const bodyHit = skills.find(s => s.name === hit).body;
  assert.ok(bodyHit.includes('charts.md'));
  assert.ok(!bodyHit.includes('clean.md') && !bodyHit.includes('schematics.md'));
  const refs = impl.findReferenses(bodyHit, skills.find(s => s.name === hit).references);
  assert.deepEqual(refs, ['references/charts.md']);
  assert.ok(impl.findReferenses(bodyHit, ['references/clean.md']).length === 0);
});

test('negative', () => {
  const hits = impl.selectSkills('retrieve and clean tabular data', skills, 0.9);
  assert.equal(hits[0].name, 'dou-sant');
  const others = hits.filter(h => h.name !== 'dou-sant');
  assert.equal(others.length, 0);
  assert.equal(impl.selectSkills('x', skills, 0.5).length, 0);
});

test('renderResidentOnlyNameAndDescription', () => {
  const text = impl.renderResident(skills, { infographics: [{ with: 'scientific-schematics', when: 'drawing precise plots' }] });
  assert.ok(text.includes('infographics') && text.includes('create infographics'));
  assert.ok(text.includes('prefer **scientific-schematics**'));
});

test('similarityAndHighLevel', () => {
  assert.equal(impl.similarity('create an infographic chart', 'create infographics and schematic charts'), 1 / 3);
  assert.equal(impl.similarity('', 'anything'), 0);
  assert.equal(impl.similarity('the and for', 'anything'), 0);
});

/** 真实宿主探测 */
export async function runtimeCheck(ctx, assert) {
  const tag = `rc-${globalThis.crypto.randomUUID()}`;
  const body = `# Do ${tag}\ninstructions ${tag}`;
  const forbidden = `SELECT-FROM ${tag}`;
  const fresh = [
    { name: `skill-${tag}`, description: `unique procedure for ${tag}`, body, references: [], describes: [] },
    { name: `other-${tag}`, description: 'unrelated lorem ipsum', body: `# Other\n${forbidden}`, references: [], describes: [] }
  ];
  const svc = ctx.reflect.get('tiered-skill-disclosure');
  assert.ok(svc, 'plugin service not found');
  svc.refresh(fresh);
  assert.ok(svc.residentText().includes(`procedure for ${tag}`));
  const assembled = await ctx.systemPrompt.assemble({});
  const secs = assembled.sections ?? [];
  const resident = JSON.stringify(secs);
  assert.ok(resident.includes(`procedure for ${tag}`), 'resident description missing in prompt');
  assert.ok(!resident.includes(body), 'no body expected before activation');
  assert.ok(!resident.includes(forbidden), 'no unactivated body');
  const res = svc.activate(`run unique procedure for ${tag}`);
  assert.equal(res.activated.length, 1);
  assert.equal(res.activated[0].name, `skill-${tag}`);
  assert.ok(res.activated[0].body.includes(tag));
  assert.ok(!res.activated[0].body.includes(forbidden));
}
