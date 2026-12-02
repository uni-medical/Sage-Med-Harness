// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCsv,
  columnValueHashes,
  buildManifest,
  verifyManifest,
  extractNumericClaims,
  collectLockedValues,
  traceClaims,
  summarizeLedger,
  apply,
  resolveInstalledService,
  name,
  inject,
} from './index.mjs';

const SECTION_NAME = 'artifactContextLedger.ledger';

test('parseCsv handles quotes and commas', () => {
  const rows = parseCsv('a,b\n1,"x,y"\n2,"he said ""hi"""\n');
  assert.deepEqual(rows, [['a', 'b'], ['1', 'x,y'], ['2', 'he said "hi"']]);
});

test('parseCsv rejects unterminated quote', () => {
  assert.throws(() => parseCsv('a,b\n1,"oops\n'), /unterminated/);
});

test('columnValueHashes is stable and column-scoped', () => {
  const h1 = columnValueHashes('x,y\n1,2\n3,4\n');
  const h2 = columnValueHashes('x,y\n1,2\n3,4\n');
  assert.deepEqual(h1.hashes, h2.hashes);
  assert.deepEqual(h1.columns, ['x', 'y']);
  const h3 = columnValueHashes('x,y\n1,2\n3,5\n');
  assert.equal(h3.hashes.x, h1.hashes.x);
  assert.notEqual(h3.hashes.y, h1.hashes.y);
});

test('buildManifest sorts entries and records csv columns', () => {
  const m = buildManifest([
    { path: 'b.csv', content: 'k,v\n1,2\n' },
    { path: 'a.txt', content: 'hello' },
  ]);
  assert.deepEqual(m.entries.map((e) => e.path), ['a.txt', 'b.csv']);
  assert.deepEqual(m.entries[1].columns, ['k', 'v']);
  assert.equal(m.entries[0].bytes, 5);
});

test('buildManifest rejects bad input', () => {
  assert.throws(() => buildManifest('nope'), /array/);
  assert.throws(() => buildManifest([{ content: 'x' }]), /path/);
});

test('verifyManifest reports clean, file drift, column drift, missing, unexpected', () => {
  const files = [
    { path: 't.csv', content: 'a,b\n1,2\n' },
    { path: 'n.txt', content: 'note' },
  ];
  const m = buildManifest(files);
  assert.equal(verifyManifest(m, files).ok, true);

  const fileDrift = verifyManifest(m, [{ path: 't.csv', content: 'a,b\n1,2\n' }, { path: 'n.txt', content: 'changed' }]);
  assert.equal(fileDrift.ok, false);
  assert.equal(fileDrift.drifts[0].kind, 'file-hash');

  const colDrift = verifyManifest(m, [{ path: 't.csv', content: 'a,b\n1,3\n' }, { path: 'n.txt', content: 'note' }]);
  assert.equal(colDrift.ok, false);
  assert.equal(colDrift.drifts[0].kind, 'file-hash');

  const missing = verifyManifest(m, [{ path: 't.csv', content: 'a,b\n1,2\n' }]);
  assert.ok(missing.drifts.some((d) => d.kind === 'missing' && d.path === 'n.txt'));

  const extra = verifyManifest(m, [...files, { path: 'z.txt', content: 'z' }]);
  assert.ok(extra.drifts.some((d) => d.kind === 'unexpected' && d.path === 'z.txt'));
});

test('verifyManifest detects a per-column hash mismatch with a matching file digest', () => {
  const files = [{ path: 't.csv', content: 'a,b\n1,2\n' }];
  const m = buildManifest(files);
  const tampered = JSON.parse(JSON.stringify(m));
  for (const col of Object.keys(tampered.entries[0].columnHashes)) tampered.entries[0].columnHashes[col] = 'f'.repeat(64);
  const drift = verifyManifest(tampered, files);
  assert.equal(drift.ok, false);
  assert.ok(drift.drifts.some((d) => d.kind === 'column-hash' && d.path === 't.csv'));
});

test('verifyManifest rejects malformed manifest', () => {
  assert.throws(() => verifyManifest({}, []), /entries/);
  assert.throws(() => verifyManifest({ entries: [] }, 'x'), /array/);
});

test('extractNumericClaims finds integers, decimals, thousands separators', () => {
  const claims = extractNumericClaims('N = 5,010; OR 3.03 (2.29-4.02); p > 0.5');
  const values = claims.map((c) => c.value);
  assert.deepEqual(values, [5010, 3.03, 2.29, 4.02, 0.5]);
});

test('extractNumericClaims keeps a real negative sign', () => {
  const claims = extractNumericClaims('change -0.42 and range 1.10-2.30');
  assert.deepEqual(claims.map((c) => c.value), [-0.42, 1.1, 2.3]);
});

test('extractNumericClaims rejects non-string', () => {
  assert.throws(() => extractNumericClaims(42), /string/);
});

test('collectLockedValues reads numeric cells from manifest-locked csv', () => {
  const csv = 'metric,value\nAUC,0.998\nN,569\n';
  const m = buildManifest([{ path: 'r.csv', content: csv }]);
  const locked = collectLockedValues(m, [{ path: 'r.csv', content: csv }]);
  assert.equal(locked.length, 2);
  assert.deepEqual(locked.map((l) => l.value).sort(), [0.998, 569]);
});

test('traceClaims classifies exact, partial, untraced', () => {
  const locked = [{ path: 'r.csv', column: 'value', row: 1, value: 0.998 }, { path: 'r.csv', column: 'value', row: 2, value: 569 }];
  const claims = [
    { raw: '0.998', value: 0.998 },
    { raw: '1.00', value: 1.0 },
    { raw: '569', value: 569 },
    { raw: '42', value: 42 },
  ];
  const res = traceClaims(claims, locked);
  assert.equal(res.counts.exact, 2);
  assert.equal(res.counts.untraced, 2);
  assert.equal(res.total, 4);
});

test('traceClaims partial match uses declared decimals', () => {
  const locked = [{ path: 'r.csv', column: 'v', row: 1, value: 0.9984 }];
  const res = traceClaims([{ raw: '0.998', value: 0.998 }], locked);
  assert.equal(res.results[0].status, 'partial');
});

test('traceClaims partial match does not accept a rounding that crosses the integer part', () => {
  const locked = [
    { path: 'r.csv', column: 'v', row: 1, value: 0.998 },
    { path: 'r.csv', column: 'v', row: 2, value: 92.24 },
  ];
  const res = traceClaims([
    { raw: '1.00', value: 1 },
    { raw: '92.2', value: 92.2 },
    { raw: '0.998', value: 0.998 },
  ], locked);
  assert.equal(res.results[0].status, 'untraced');
  assert.equal(res.results[1].status, 'partial');
  assert.equal(res.results[2].status, 'exact');
  assert.equal(res.counts.exact + res.counts.partial + res.counts.untraced, res.total);
});

test('traceClaims rejects bad claim', () => {
  assert.throws(() => traceClaims([{ raw: 'x', value: NaN }], []), /finite/);
});

test('summarizeLedger renders manifest, verification, trace', () => {
  const text = summarizeLedger({
    manifest: { entries: [{ path: 'a' }] },
    verification: { ok: false, drifts: [{ kind: 'file-hash', path: 'a' }] },
    trace: { total: 3, counts: { exact: 1, partial: 1, untraced: 1 } },
  });
  assert.match(text, /manifest entries: 1/);
  assert.match(text, /verification: drift/);
  assert.match(text, /untraced=1/);
});

test('apply registers prefixed prompt section and exposes service', () => {
  const sections = [];
  const provided = {};
  const ctx = {
    systemPrompt: { section: (s) => sections.push(s) },
    provide: (k, v) => { provided[k] = v; },
  };
  const svc = apply(ctx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION_NAME);
  assert.equal(typeof sections[0].text, 'function');
  assert.ok(provided.artifactContextLedgerLedger);
  assert.equal(svc, provided.artifactContextLedgerLedger);
});

test('apply is idempotent for one scope and reuses the same state', () => {
  const sections = [];
  const ctx = {
    systemPrompt: {
      section: (s) => {
        if (sections.some((x) => x.name === s.name)) throw new Error(`prompt section "${s.name}" is already registered`);
        sections.push(s);
      },
    },
    provide: () => {},
  };
  const first = apply(ctx, {});
  const second = apply(ctx, { order: 41 });
  assert.equal(first, second, 'a second apply must not create a second ledger state');
  assert.equal(sections.length, 1, 'the section must be registered exactly once per scope');
  assert.equal(resolveInstalledService(ctx), first);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), /systemPrompt/);
});

test('service verify requires manifest', () => {
  const ctx = { systemPrompt: { section: () => {} }, provide: () => {} };
  const svc = apply(ctx, {});
  assert.throws(() => svc.verify([]), /no manifest/);
});

// 真实宿主装配检查：只使用宿主已经安装的实例，不再对同一 scope 调用 apply 注册第二个 section。
async function assembleLedgerSection(ctx) {
  const assembly = await ctx.systemPrompt.assemble({});
  const sections = (assembly && Array.isArray(assembly.sections)) ? assembly.sections : [];
  const ledgerSections = sections.filter((s) => s && s.name === SECTION_NAME);
  if (ledgerSections.length !== 1) return { section: null, text: '', count: ledgerSections.length };
  const text = ledgerSections[0].text;
  return { section: ledgerSections[0], text: typeof text === 'string' ? text : String(null), count: 1 };
}

export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble required');
  if (meta && meta.role) assert.equal(meta.role, 'contextMemory', 'entry role must be contextMemory');

  const svc = resolveInstalledService(ctx);
  assert.ok(svc, 'the host must already have installed the ledger service (apply provides artifactContextLedgerLedger)');
  assert.equal(apply(ctx), svc, 'apply must be idempotent for one scope: same instance, no duplicate section');
  assert.equal(svc, resolveInstalledService(ctx), 'the installed instance must be resolvable through ctx.reflect');

  const csv = 'metric,value\nAUC,0.998\nN,569\n';
  const driftedCsv = 'metric,value\nAUC,0.998\nN,570\n';
  const tables = [{ path: 'analysis.csv', content: csv }];
  const manifest = buildManifest([{ path: 'analysis.csv', content: csv }]);

  svc.setManifest(manifest);
  const clean = svc.verify(tables);
  assert.equal(clean.ok, true, 'clean verification should pass');
  assert.equal(clean.drifts.length, 0, 'clean verification must report no drift');

  const drifted = svc.verify([{ path: 'analysis.csv', content: driftedCsv }]);
  assert.equal(drifted.ok, false, 'drift must be detected');
  assert.ok(drifted.drifts.some((d) => d.path === 'analysis.csv' && d.kind === 'file-hash'),
    'drift entries must name the changed path');
  assert.ok(drifted.drifts.some((d) => d.expected !== undefined && d.actual !== undefined && d.expected !== d.actual),
    'drift must carry recorded versus recomputed hash');

  assert.ok(svc.verify([]).drifts.some((d) => d.path === 'analysis.csv' && d.kind === 'missing'),
    'an absent manifest entry must be reported as missing');
  assert.ok(svc.verify([...tables, { path: 'extra.txt', content: 'x' }]).drifts.some((d) => d.kind === 'unexpected'),
    'an unrecorded artifact must be reported as unexpected');

  const tampered = JSON.parse(JSON.stringify(manifest));
  for (const col of Object.keys(tampered.entries[0].columnHashes)) tampered.entries[0].columnHashes[col] = 'f'.repeat(64);
  svc.setManifest(tampered);
  const columnDrift = svc.verify(tables);
  assert.equal(columnDrift.ok, false, 'a per-column hash mismatch must not verify clean');
  assert.ok(columnDrift.drifts.some((d) => d.kind === 'column-hash' && d.path === 'analysis.csv'),
    'per-column drift must be reported independently of the file digest');

  svc.setManifest(manifest);
  const trace = svc.trace('The AUC was 0.998 in N = 569 patients; a stray 42 appears.', tables);
  assert.equal(trace.total, 3, 'three claims expected');
  assert.equal(trace.counts.exact, 2, 'two exact matches expected');
  assert.equal(trace.counts.untraced, 1, 'one untraced claim expected');
  assert.equal(trace.counts.exact + trace.counts.partial + trace.counts.untraced, trace.total,
    'claim statuses must partition the extracted claims');

  svc.setManifest(manifest);
  const drift = svc.verify([{ path: 'analysis.csv', content: driftedCsv }]);
  assert.equal(drift.ok, false, 'drift staged for prompt assembly');
  const driftTrace = svc.trace('The AUC was 0.998 in N = 569 patients; a stray 42 appears.', tables);
  const first = await assembleLedgerSection(ctx);
  assert.ok(first.section, 'ledger section present in assembled prompt');
  assert.equal(first.count, 1, 'the ledger section must appear exactly once in the assembly');
  assert.match(first.text, /manifest entries: 1/, 'assembled ledger reports manifest size');
  assert.match(first.text, /verification: drift/, 'assembled text reflects the latest drift observation');
  assert.ok(first.text.includes(`untraced=${driftTrace.counts.untraced}`), 'assembled text reflects trace counts');
  assert.ok(first.text.includes('analysis.csv'), 'assembled text names the drifted artifact');
  assert.equal(first.text.split('manifest entries:').length - 1, 1, 'the ledger block must not repeat');

  svc.setManifest(manifest);
  const cleanAgain = svc.verify(tables);
  assert.equal(cleanAgain.ok, true, 'clean state staged for prompt assembly');
  const cleanTrace = svc.trace('The AUC was 0.998 in N = 569 patients.', tables);
  const second = await assembleLedgerSection(ctx);
  assert.ok(second.section, 'ledger section still registered after a clean re-verification');
  assert.match(second.text, /verification: clean/);
  assert.ok(second.text.includes(`untraced=${cleanTrace.counts.untraced}`));
  assert.ok(!/verification: drift/.test(second.text), 'a clean assembly must not report stale drift');
  assert.notEqual(second.text, first.text, 'assembly must change when the observed state changes');

  assert.throws(() => svc.trace(123, []), /string/, 'rejects non-string manuscript');
  assert.throws(() => svc.setManifest({}), /manifest|entries/, 'rejects malformed manifest');
  assert.throws(() => svc.setManifest(null), /manifest|entries/, 'rejects null manifest');
}