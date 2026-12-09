// LOCKED: false
/**
 * Independent acceptance check for dsh-plugin:user/added/ff2eeda670a0221237fcd0da
 * (role: contextMemory — artifact context/memory ledger).
 *
 * Paper anchor (arXiv:2606.09500v4 §3.2, "Reproducibility is enforced at the data layer"):
 *   "Each demonstration pipeline carries a content-hash manifest recording a SHA-256 over every
 *    input and derived table together with a per-column value hash, and a verification command
 *    recomputes the hashes and reports any drift."
 * §4.3 audit-trail probe: each claim classified by whether it exact-matches a manifest-locked table
 * value (exact / partial / untraced).
 *
 * Declared mechanisms under test (each must be exercised at runtime):
 *   1. content-hash manifest (whole-file SHA-256 + per-column value hash) with recompute/verify drift report
 *   2. claim-tracing probe: exact / partial / untraced against manifest-locked table values
 *   3. systemPrompt ledger section that reflects the LATEST verification/trace observation at each assemble
 *
 * The check drives the service the real profile registered on ctx (ctx.reflect.get), the real
 * systemPrompt registry, and a real Agent turn. It does not import the plugin's pure functions, does
 * not build a fake ctx, and does not hardcode this entry's id/version. The manifest schema is the
 * entry's declared data contract; the column-hash *scheme* is discovered by observing which candidate
 * the installed service verifies clean, so a repaired implementation is not forced onto one hash input.
 */
import { createHash } from 'node:crypto';

const SERVICE_NAMES = [
  'artifactContextLedgerLedger',
  'artifactContextLedger',
  'artifactContext',
  'contextLedger',
  'artifactLedger',
];

const sha256 = (text) => createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');

// Fixture: manifest-locked numeric column carries 3.03 and 92.24.
const CSV = 'metric,value\nOR,3.03\nhet,92.24\n';
const CSV_DRIFT = 'metric,value\nOR,3.03\nhet,92.29\n';
const MANUSCRIPT = 'Pooled OR 3.03; heterogeneity 92.2; stray 12345.';

function parseCsv(text) {
  return String(text).replace(/\r/g, '').split('\n').filter((line) => line.length > 0).map((line) => line.split(','));
}

function columnValues(csvText) {
  const rows = parseCsv(csvText);
  const header = (rows[0] || []).map((h) => h.trim());
  const out = {};
  for (let c = 0; c < header.length; c += 1) {
    out[header[c]] = rows.slice(1).map((r) => String(r[c] ?? '').trim());
  }
  return { header, columns: out };
}

function fileOnlyManifest(csvText, path = 'analysis.csv') {
  return {
    version: 1,
    algorithm: 'sha256',
    entries: [{ path, sha256: sha256(csvText), bytes: Buffer.byteLength(csvText, 'utf8') }],
  };
}

/** Candidate manifest shapes; probing only needs the service's own verify() verdict. */
function candidateManifests(csvText, path = 'analysis.csv') {
  const base = fileOnlyManifest(csvText, path);
  const { header, columns } = columnValues(csvText);
  const variants = [];
  for (const join of ['\u0001', '\n', ',', '|']) {
    const columnHashes = {};
    for (const name of header) columnHashes[name] = sha256(columns[name].join(join));
    variants.push({
      version: 1,
      algorithm: 'sha256',
      entries: [{ ...base.entries[0], columns: header, columnHashes }],
    });
    variants.push({
      version: 1,
      algorithm: 'sha256',
      entries: [{ ...base.entries[0], columns: header, column_hashes: columnHashes }],
    });
  }
  variants.push(base);
  return variants;
}

function resolveService(ctx) {
  const found = [];
  for (const name of SERVICE_NAMES) {
    try {
      const value = ctx.reflect.get(name);
      if (value) found.push({ name, value });
    } catch {
      /* a name that is not provided is not an error */
    }
  }
  const complete = found.find(({ value }) => value
    && typeof value.setManifest === 'function'
    && typeof value.verify === 'function'
    && typeof value.trace === 'function');
  return complete || found[0] || null;
}

/** Find a manifest shape the installed service accepts: clean verify + a fully traced 3.03.
 *  A stricter implementation may reject an unfamiliar shape instead of ignoring it, so each
 *  candidate is attempted defensively; only the accepted shape is used by the assertions. */
function discoverManifest(service, csvText, manuscriptText) {
  const rejected = [];
  const candidates = candidateManifests(csvText);
  for (const [index, manifest] of candidates.entries()) {
    try {
      service.setManifest(manifest);
      const verification = service.verify([{ path: 'analysis.csv', content: csvText }]);
      if (!verification || verification.ok !== true) {
        rejected.push({ index, reason: (verification && verification.drifts && verification.drifts[0] && verification.drifts[0].kind) || 'drift' });
        continue;
      }
      const trace = service.trace(manuscriptText, [{ path: 'analysis.csv', content: csvText }]);
      if (trace && trace.counts && trace.counts.exact === 1 && trace.counts.untraced === 0) {
        return { manifest, verification, trace, rejected };
      }
      rejected.push({ index, reason: 'table not treated as manifest-locked for claim tracing' });
    } catch (error) {
      rejected.push({ index, reason: `rejected input shape: ${String((error && error.message) || error).slice(0, 120)}` });
    }
  }
  return { manifest: null, rejected };
}

function assembledLedger(assembly) {
  const sections = (assembly && assembly.sections) || [];
  const chosen = sections.find((s) => /ledger/i.test(String(s && s.name)))
    || sections.find((s) => /manifest entries/i.test(String(s && s.text)));
  return { section: chosen || null, text: String((chosen && chosen.text) || '') };
}

function messageText(request) {
  const parts = [];
  for (const message of (request && request.messages) || []) {
    const content = message && message.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) if (block && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function eventText(event) {
  if (!event) return '';
  const data = event.data;
  const flatten = (value) => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
    return '';
  };
  if (event.type === 'user/message') return flatten(data) || flatten(data && data.content);
  if (event.type === 'assistant/message') {
    const message = (data && data.message) || data || {};
    return flatten(message.content);
  }
  return '';
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory', 'entry role must be contextMemory');
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'real systemPrompt registry must be available on ctx');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'real reflect layer must be available on ctx');

  const resolved = resolveService(ctx);
  assert.ok(resolved, `installed ledger service must be registered on ctx.reflect (tried: ${SERVICE_NAMES.join(', ')})`);
  const service = resolved.value;

  // ---- mechanism 1: verify recomputes hashes and reports drift --------------------------------
  service.setManifest(fileOnlyManifest(CSV));
  const clean = service.verify([{ path: 'analysis.csv', content: CSV }]);
  assert.equal(clean.ok, true, 'an unchanged artifact set must verify clean');
  assert.equal((clean.drifts || []).length, 0, 'clean verification must report no drift entries');

  const drift = service.verify([{ path: 'analysis.csv', content: CSV_DRIFT }]);
  assert.equal(drift.ok, false, 'a changed table value must be reported as drift');
  assert.ok((drift.drifts || []).some((d) => d.path === 'analysis.csv' && /file|hash|content/i.test(String(d.kind))),
    'drift entry must identify the changed path with a hash-kind reason');
  assert.ok((drift.drifts || []).some((d) => d.expected !== undefined && d.actual !== undefined && d.expected !== d.actual),
    'drift must carry the recorded versus recomputed hash');

  const missing = service.verify([]);
  assert.equal(missing.ok, false, 'an entry absent from the workspace must be reported');
  assert.ok((missing.drifts || []).some((d) => d.path === 'analysis.csv' && /missing|absent|deleted/i.test(String(d.kind))),
    'a missing artifact must be reported as missing');

  const unexpected = service.verify([
    { path: 'analysis.csv', content: CSV },
    { path: 'extra.txt', content: 'not in manifest' },
  ]);
  assert.equal(unexpected.ok, false, 'an unrecorded artifact must be reported');
  assert.ok((unexpected.drifts || []).some((d) => d.path === 'extra.txt' && /unexpected|extra|unrecorded|new/i.test(String(d.kind))),
    'an unrecorded artifact must be reported as unexpected');

  // ---- mechanism 2: claim tracing against manifest-locked table values ------------------------
  const discovered = discoverManifest(service, CSV, 'Pooled OR 3.03.');
  assert.ok(discovered.manifest,
    `the service must accept a manifest that locks table values for tracing (tried ${candidateManifests(CSV).length} shapes; rejected: ${JSON.stringify(discovered.rejected.slice(0, 6))})`);
  service.setManifest(discovered.manifest);

  const trace = service.trace(MANUSCRIPT, [{ path: 'analysis.csv', content: CSV }]);
  assert.equal(trace.total, 3, 'three numeric claims must be extracted from the manuscript text');
  assert.equal(trace.counts.exact, 1, '3.03 must trace exactly to the locked table value');
  assert.equal(trace.counts.partial, 1, '92.2 must be a partial (rounded) match to locked 92.24');
  assert.equal(trace.counts.untraced, 1, '12345 has no locked table value and must be untraced');
  assert.equal(trace.counts.exact + trace.counts.partial + trace.counts.untraced, trace.total,
    'claim status counts must partition the extracted claims');
  const untracedClaim = trace.results.find((r) => r.status === 'untraced');
  assert.ok(untracedClaim && untracedClaim.match === null, 'an untraced claim must carry no locked match');
  const exactClaim = trace.results.find((r) => r.status === 'exact');
  assert.ok(exactClaim && exactClaim.match, 'an exact claim must reference the locked table value it matched');
  const partialClaim = trace.results.find((r) => r.status === 'partial');
  assert.ok(partialClaim && String(partialClaim.claim && partialClaim.claim.raw) === '92.2',
    'the partial classification must belong to the rounded claim 92.2');

  const tracedOnly = service.trace('Pooled OR 3.03.', [{ path: 'analysis.csv', content: CSV }]);
  assert.equal(tracedOnly.counts.untraced, 0, 'a fully traced manuscript must report no untraced claims');
  assert.equal(tracedOnly.counts.exact, 1, 'a fully traced manuscript has exactly one exact claim');

  // Counter-case: per-column value hash mismatch must not verify clean (whole-file digest matches).
  const tampered = JSON.parse(JSON.stringify(discovered.manifest));
  const tamperedEntry = tampered.entries[0];
  const columnKey = tamperedEntry.columnHashes ? 'columnHashes' : (tamperedEntry.column_hashes ? 'column_hashes' : null);
  if (columnKey) {
    for (const name of Object.keys(tamperedEntry[columnKey])) tamperedEntry[columnKey][name] = 'f'.repeat(64);
    service.setManifest(tampered);
    const columnDrift = service.verify([{ path: 'analysis.csv', content: CSV }]);
    assert.equal(columnDrift.ok, false, 'a per-column hash mismatch must not verify clean');
    assert.ok((columnDrift.drifts || []).some((d) => d.path === 'analysis.csv' && /column/i.test(String(d.kind))),
      'per-column value drift must be reported for the tampered column');
    service.setManifest(discovered.manifest);
  } else {
    assert.fail('manifest must record a per-column value hash for the locked table');
  }

  // ---- mechanism 3: systemPrompt section reflects the latest observation ----------------------
  service.verify([{ path: 'analysis.csv', content: CSV_DRIFT }]);
  const tracedDrift = service.trace(MANUSCRIPT, [{ path: 'analysis.csv', content: CSV }]);
  const first = assembledLedger(await ctx.systemPrompt.assemble({}));
  assert.ok(first.section, 'the ledger section must be registered in the real system prompt');
  assert.equal(typeof first.section.text, 'string', 'assembled section text must be a resolved string');
  assert.ok(first.text.includes('manifest entries: 1'), `assembled ledger must report the manifest size; got: ${first.text}`);
  assert.ok(/verification:\s*drift/i.test(first.text), `assembled ledger must report the observed drift; got: ${first.text}`);
  assert.ok(first.text.includes(`untraced=${tracedDrift.counts.untraced}`),
    `assembled ledger must report the latest untraced count; got: ${first.text}`);
  assert.ok(first.text.includes('analysis.csv'), 'assembled ledger must name the drifted artifact');

  service.verify([{ path: 'analysis.csv', content: CSV }]);
  const tracedClean = service.trace('Pooled OR 3.03.', [{ path: 'analysis.csv', content: CSV }]);
  const second = assembledLedger(await ctx.systemPrompt.assemble({}));
  assert.ok(second.section, 'the ledger section must still be registered after a clean re-verification');
  assert.match(second.text, /verification:\s*clean/i);
  assert.ok(second.text.includes(`untraced=${tracedClean.counts.untraced}`),
    `assembled ledger must reflect the latest untraced count; got: ${second.text}`);
  assert.notEqual(second.text, first.text,
    'assembly must change when the observed verification/trace state changes (not a static prompt)');
  // Mutually exclusive markers: one state must not report the other state's counts.
  assert.ok(!first.text.includes('untraced=0'), 'a drift assembly must not report the clean untraced count');
  assert.ok(!/verification:\s*clean/i.test(first.text), 'a drift assembly must not claim a clean verification');

  // ---- boundary / negative cases --------------------------------------------------------------
  assert.throws(() => service.trace(123, []), /string|TypeError/i, 'a non-string manuscript must be rejected');
  assert.throws(() => service.setManifest({}), /manifest|entries|TypeError/i, 'a malformed manifest must be rejected');
  assert.throws(() => service.setManifest(null), /manifest|entries|TypeError/i, 'a null manifest must be rejected');
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'entry role must be contextMemory');
  assert.equal(typeof runTask, 'function', 'runTask must be supplied by the real host');

  const resolved = resolveService(ctx);
  assert.ok(resolved, `installed ledger service must be registered for the agent turn (tried: ${SERVICE_NAMES.join(', ')})`);
  const service = resolved.value;
  const discovered = discoverManifest(service, CSV, 'Pooled OR 3.03.');
  assert.ok(discovered.manifest, 'the service must accept a manifest that locks table values before a real turn');

  // ---- stage 1: a drifted + untraced ledger state must reach the real model request ----------
  let staged = null;
  const turn1 = await runTask({
    prompt: 'State the current artifact ledger status for the results table and whether the manuscript numbers trace.',
    responses: ['The ledger reports drift with one untraced claim; re-verify the table before drafting.'],
    before(agent) {
      assert.ok(agent && agent.session && agent.session.header, 'before() must receive the real Agent');
      assert.equal(typeof agent.send, 'function', 'before() agent must be the full SDK Agent interface');
      service.setManifest(discovered.manifest);
      const verification = service.verify([{ path: 'analysis.csv', content: CSV_DRIFT }]);
      const trace = service.trace(MANUSCRIPT, [{ path: 'analysis.csv', content: CSV }]);
      assert.equal(verification.ok, false, 'stage 1 must stage a drift');
      assert.equal(trace.counts.untraced, 1, 'stage 1 must stage exactly one untraced claim');
      staged = { verification, trace };
    },
  });

  assert.ok(staged, 'stage 1 must set the ledger state through the real service');
  const requests1 = (turn1 && Array.isArray(turn1.requests)) ? turn1.requests : [];
  const events1 = (turn1 && Array.isArray(turn1.events)) ? turn1.events : [];
  assert.ok(requests1.length >= 1, 'stage 1 must return the real model request');
  const text1 = messageText(requests1[0]);
  assert.ok(text1.includes('manifest entries: 1'), `the model request must carry the ledger manifest state; got: ${text1.slice(0, 600)}`);
  assert.ok(/verification:\s*drift/i.test(text1), 'the model request must carry the drift verdict produced by the real service');
  assert.ok(text1.includes('untraced=1'), 'the model request must carry the untraced claim count');
  assert.ok(text1.includes('analysis.csv'), 'the model request must name the drifted artifact');
  assert.equal(text1.split('manifest entries:').length - 1, 1,
    'the ledger contribution must appear exactly once in a single request body');

  const userEvents = events1.filter((e) => e && e.type === 'user/message');
  assert.ok(userEvents.length >= 1, 'the prompt must be persisted as a real user/message event');
  assert.ok(userEvents.map(eventText).join('\n').includes('artifact ledger status'),
    'the persisted user message must carry the real prompt text');
  const assistantEvents = events1.filter((e) => e && e.type === 'assistant/message');
  assert.ok(assistantEvents.length >= 1, 'the deterministic response must be persisted as assistant/message');
  assert.ok(assistantEvents.map(eventText).join('\n').includes('one untraced claim'),
    'the persisted assistant message must carry the returned text');

  // ---- stage 2: a clean + fully traced state must change the next real request ---------------
  let stagedClean = null;
  const turn2 = await runTask({
    prompt: 'State the current artifact ledger status for the results table and whether the manuscript numbers trace.',
    responses: ['The ledger verifies clean and every number traces; drafting may proceed.'],
    before(agent) {
      assert.ok(agent && agent.session, 'before() must receive the real Agent');
      service.setManifest(discovered.manifest);
      const verification = service.verify([{ path: 'analysis.csv', content: CSV }]);
      const trace = service.trace('Pooled OR 3.03.', [{ path: 'analysis.csv', content: CSV }]);
      assert.equal(verification.ok, true, 'stage 2 must stage a clean verification');
      assert.equal(trace.counts.untraced, 0, 'stage 2 must stage a fully traced manuscript');
      stagedClean = { verification, trace };
    },
    after(agent, { requests, events }) {
      assert.ok(agent && agent.session && agent.session.header, 'after() must receive the real Agent');
      assert.ok(stagedClean && stagedClean.verification.ok === true,
        'after() must run against the ledger state the real service produced for this turn');
      const reqs = (requests && requests.length) ? requests : [];
      assert.ok(reqs.length >= 1, 'after() must receive the real model request of this turn');
      const persisted = (events || []).filter((e) => e && e.type === 'assistant/message').map(eventText).join('\n');
      assert.ok(persisted.includes('verifies clean'), 'after() must observe the persisted assistant message of this turn');
    },
  });

  assert.ok(stagedClean, 'stage 2 must set the ledger state through the real service');
  const requests2 = (turn2 && Array.isArray(turn2.requests)) ? turn2.requests : [];
  const events2 = (turn2 && Array.isArray(turn2.events)) ? turn2.events : [];
  assert.ok(requests2.length >= 1, 'stage 2 must return the real model request');
  assert.ok(events2.filter((e) => e && e.type === 'user/message').length >= 1,
    'stage 2 must persist the prompt as a real user/message event');
  const text2 = messageText(requests2[0]);
  assert.ok(text2.includes('manifest entries: 1'), 'stage 2 request must still carry the ledger state');
  assert.match(text2, /verification:\s*clean/i);
  assert.ok(text2.includes('untraced=0'), 'stage 2 request must carry the zero untraced count');
  assert.ok(!/verification:\s*drift/i.test(text2), 'stage 2 request must not claim a stale drift');
  assert.ok(!text2.includes('untraced=1'), 'stage 2 request must not claim the stale untraced count');
  assert.notEqual(text1, text2, 'different real ledger states must produce different model-visible context');
}