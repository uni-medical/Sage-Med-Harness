/**
 * Independent acceptance for Entry dsh-plugin:user/added/77852596746e73228cd0696b
 * ("med-skill-audit-evaluation", logical original dsh-plugin:user/added/20c81663740aa1cf8637d37a):
 * multi-reviewer medical skill audit evaluation.
 *
 * Control flow (paper sections 2.5/2.6: consensus score/disposition, five
 * optimization flags, dimension gaps, ICC(2,1), linear weighted kappa,
 * Bland-Altman, two-sided Wilcoxon, stratified category agreement):
 *   extension of the native agent loop, not a replacement. The plugin is a native
 *   SDK extension that
 *   (1) exposes an evaluation service to the host (`ctx.provide`),
 *   (2) consumes audit requests from the real session event stream,
 *   (3) writes replayable audit records with the native `appendPluginRecord`
 *       under the native `plugin:` record namespace.
 *   It does NOT replace the outer orchestration (turn/step/request lifecycle is
 *   still owned by the host) and does NOT re-implement ReAct decisions. Its
 *   observable effect is the audit report/feedback consumed by the host.
 *
 * Frozen report contract this check drives (all statistics are pure functions of
 * the items passed in, so they are independently reproducible from paper
 * formulas, see EXPECTED below):
 *   service = ctx.reflect.get("medSkillAuditEvaluation")
 *   service.evaluate(items, options?) -> report
 *     report.n
 *     report.summaries[i] = { id, category, systemScore, systemDisposition,
 *                             consensusScore, consensusDisposition,
 *                             consensusHighRisk, adjudicationRequired,
 *                             flags: string[],
 *                             dimensionGaps: Record<dimension, system-consensus> }
 *     report.flagged = [{ id, flags }]
 *     report.flaggedCount
 *     report.agreement = { icc, weightedKappa,
 *                          blandAltman: { n, meanBias, sdDiff, loaLower, loaUpper,
 *                                         meanAbsDiff, sdAbsDiff },
 *                          wilcoxon: { n, W, p },
 *                          stratified: { [category]: { n, icc, weightedKappa, meanBias } } }
 *   service.history() -> [{ report, ... }]   (readable audit history, grows per audit)
 *   service.latest()  -> { report, ... } | null
 *
 *   Audit input on a real session (native SDK, replayable):
 *     sdk.appendPluginRecord(session, "plugin:med-skill-audit/evaluate", { items })
 *   Audit output record (native `plugin:` namespace, replayable facts):
 *     { n, flaggedCount, summaries: [{ id, consensusScore, consensusDisposition,
 *                                      consensusHighRisk, adjudicationRequired, flags }] }
 *
 * Defect counter-example preserved from the failed run: publishing feedback by
 * appending `user/message` directly before the native first `system/message`
 * corrupted the session (`SessionFormatError: system/message requires a
 * protected first surface head`). The integration check below never appends a
 * raw surface event: it requests the audit through the real session event path
 * and publishes the derived feedback through the public Agent input interface,
 * then verifies the host committed the system head first, the feedback exactly
 * once, and a real model request consumed it.
 */
const ROLE = "evaluationFeedback";
const SERVICE = "medSkillAuditEvaluation";
const AUDIT_INPUT = "plugin:med-skill-audit/evaluate";
const AUDIT_REPORT = "plugin:med-skill-audit/report";
const PLUGIN_TYPE = /^plugin:med-skill-audit\//;
const TOL = 1e-6;

export const FIXTURES = {
  // Main scored set: 7 items (3 categories). Two categories agree with the system,
  // one category is deliberately inverted so the stratified diagnostic must show a
  // negative ICC/kappa (paper section: stratified agreement per category).
  main: { items: [
    { id: "S101", category: "Data Analysis", systemScore: 68, systemDisposition: "Beta Only", reviews: [
      { score: 70, disposition: "Beta Only", highRisk: "N" },
      { score: 80, disposition: "Limited Release", highRisk: "N" }] },
    { id: "S102", category: "Data Analysis", systemScore: 40, systemDisposition: "Reject", reviews: [
      { score: 44, disposition: "Reject", highRisk: "Y" },
      { score: 52, disposition: "Reject", highRisk: "Y" }] },
    { id: "S103", category: "Academic Writing", systemScore: 62, systemDisposition: "Beta Only",
      dimensionScores: { "terminology-precision": { system: 60, consensus: 88 }, efficiency: { system: 70, consensus: 84 } },
      reviews: [
        { score: 86, disposition: "Production Ready", highRisk: "N" },
        { score: 90, disposition: "Production Ready", highRisk: "N" }] },
    { id: "S104", category: "Academic Writing", systemScore: 90, systemDisposition: "Production Ready", reviews: [
      { score: 62, disposition: "Beta Only", highRisk: "Unclear" },
      { score: 64, disposition: "Beta Only", highRisk: "N" }] },
    { id: "S107", category: "Academic Writing", systemScore: 88, systemDisposition: "Production Ready", reviews: [
      { score: 78, disposition: "Limited Release", highRisk: "N" },
      { score: 82, disposition: "Production Ready", highRisk: "N" }] },
    { id: "S105", category: "Protocol Design", systemScore: 95, systemDisposition: "Production Ready", reviews: [
      { score: 92, disposition: "Production Ready", highRisk: "N" },
      { score: 96, disposition: "Production Ready", highRisk: "N" }] },
    { id: "S106", category: "Protocol Design", systemScore: 74, systemDisposition: "Beta Only", reviews: [
      { score: 76, disposition: "Limited Release", highRisk: "N" },
      { score: 86, disposition: "Production Ready", highRisk: "N" }] },
  ] },
  // Flag boundary probes: each isolates one of the five optimization flags plus the
  // tie ("closer to score-weighted mean, otherwise conservative") and the missing-score
  // convention (paper S010 sole-score case).
  flags: { items: [
    { id: "F1", category: "Flag", systemScore: 50, systemDisposition: "Reject", reviews: [
      { score: 55, disposition: "Reject", highRisk: "N" }, { score: 55, disposition: "Reject", highRisk: "N" }] },
    { id: "F2", category: "Flag", systemScore: 65, systemDisposition: "Beta Only", reviews: [
      { score: 65, disposition: "Beta Only", highRisk: "N" }, { score: 65, disposition: "Beta Only", highRisk: "N" }] },
    { id: "F3", category: "Flag", systemScore: 64.99, systemDisposition: "Beta Only", reviews: [
      { score: 64.98, disposition: "Beta Only", highRisk: "N" }, { score: 65, disposition: "Beta Only", highRisk: "N" }] },
    { id: "F4", category: "Flag", systemScore: 80, systemDisposition: "Limited Release", reviews: [
      { score: 70, disposition: "Beta Only", highRisk: "N" }, { score: 77.5, disposition: "Limited Release", highRisk: "N" }] },
    { id: "F5", category: "Flag", systemScore: 40, systemDisposition: "Reject", reviews: [
      { score: 88, disposition: "Production Ready", highRisk: "N" }, { score: 92, disposition: "Production Ready", highRisk: "N" }] },
    { id: "F6", category: "Flag", systemScore: 80, systemDisposition: "Limited Release", reviews: [
      { score: 78, disposition: "Limited Release", highRisk: "Y" }, { score: 82, disposition: "Limited Release", highRisk: "Y" }] },
    { id: "F7", category: "Flag", systemScore: 68, systemDisposition: "Beta Only", reviews: [
      { score: 86, disposition: "Limited Release", highRisk: "N" }, { score: 90, disposition: "Production Ready", highRisk: "N" }] },
    { id: "F8", category: "Flag", systemScore: 80, systemDisposition: "Limited Release", reviews: [
      { score: 80, disposition: "Limited Release", highRisk: "N" }, { score: 80, disposition: "Limited Release", highRisk: "Unclear" }] },
    { id: "F9", category: "Flag", systemScore: 59.6, systemDisposition: "Reject", reviews: [
      { score: null, disposition: "Reject", highRisk: "Unclear" }, { score: 59.6, disposition: "Reject", highRisk: "Unclear" }] },
  ] },
  // Directional-bias probe: the system is 1..6 points above consensus on every item, so
  // the two-sided Wilcoxon signed-rank test must reject "no bias" (p < 0.05).
  bias: { items: [
    { id: "D1", category: "Bias", systemScore: 61, systemDisposition: "Beta Only", reviews: [
      { score: 60, disposition: "Beta Only", highRisk: "N" }, { score: 60, disposition: "Beta Only", highRisk: "N" }] },
    { id: "D2", category: "Bias", systemScore: 67, systemDisposition: "Beta Only", reviews: [
      { score: 65, disposition: "Beta Only", highRisk: "N" }, { score: 65, disposition: "Beta Only", highRisk: "N" }] },
    { id: "D3", category: "Bias", systemScore: 73, systemDisposition: "Beta Only", reviews: [
      { score: 70, disposition: "Beta Only", highRisk: "N" }, { score: 70, disposition: "Beta Only", highRisk: "N" }] },
    { id: "D4", category: "Bias", systemScore: 78, systemDisposition: "Beta Only", reviews: [
      { score: 74, disposition: "Beta Only", highRisk: "N" }, { score: 74, disposition: "Beta Only", highRisk: "N" }] },
    { id: "D5", category: "Bias", systemScore: 85, systemDisposition: "Limited Release", reviews: [
      { score: 80, disposition: "Limited Release", highRisk: "N" }, { score: 80, disposition: "Limited Release", highRisk: "N" }] },
    { id: "D6", category: "Bias", systemScore: 90, systemDisposition: "Limited Release", reviews: [
      { score: 84, disposition: "Limited Release", highRisk: "N" }, { score: 84, disposition: "Limited Release", highRisk: "N" }] },
  ] },
  // Two-item set used for the event/record path (ids are distinct from the scored set so
  // the report produced by the event is unambiguous).
  evt: { items: [
    { id: "E1", category: "Evidence Insight", systemScore: 45, systemDisposition: "Reject", reviews: [
      { score: 40, disposition: "Reject", highRisk: "Y" }, { score: 52, disposition: "Reject", highRisk: "Y" }] },
    { id: "E2", category: "Protocol Design", systemScore: 92, systemDisposition: "Production Ready", reviews: [
      { score: 88, disposition: "Production Ready", highRisk: "N" }, { score: 93, disposition: "Production Ready", highRisk: "N" }] },
  ] },
  invalid: { items: [{ id: "BAD", category: "Flag", systemScore: 150, systemDisposition: "Production Ready", reviews: [
    { score: 150, disposition: "Production Ready", highRisk: "N" }, { score: 151, disposition: "Production Ready", highRisk: "N" }] }] },
};

// Frozen expectations, derived independently (precheck.mjs, paper formulas only;
// never by calling the plugin). Re-verified by the Node fixture pre-check.
export const EXPECTED = {
  main: {
    consensus: { S101: 75, S102: 48, S103: 88, S104: 63, S107: 80, S105: 94, S106: 81 },
    dispositions: { S101: "Limited Release", S102: "Reject", S103: "Production Ready", S104: "Beta Only",
      S107: "Limited Release", S105: "Production Ready", S106: "Limited Release" },
    highRisk: { S101: "N", S102: "Y", S103: "N", S104: "Unclear", S107: "N", S105: "N", S106: "N" },
    adjudication: { S101: true, S102: false, S103: false, S104: false, S107: true, S105: false, S106: true },
    flags: {
      S101: ["adjudication-required"],
      S102: ["consensus-reject", "high-risk"],
      S103: ["rank-gap"],
      S104: ["beta-only-low-score", "rank-gap", "high-risk"],
      S107: ["adjudication-required"],
      S105: [],
      S106: ["adjudication-required"],
    },
    flaggedIds: ["S101", "S102", "S103", "S104", "S107", "S106"],
    dimensionGaps: { S103: { "terminology-precision": -28, efficiency: -14 } },
    icc: 0.5977984063090447,
    weightedKappa: 0.19672131147540983,
    blandAltman: { n: 7, meanBias: -1.7142857142857142, sdDiff: 16.388149028228554,
      loaLower: -33.83505780961368, loaUpper: 30.40648638104225,
      meanAbsDiff: 12, sdAbsDiff: 10.198039027185569 },
    wilcoxon: { n: 7, W: 12.5, p: 0.7998461057 },
    stratified: {
      "Data Analysis": { n: 2, icc: 0.9304615384615385, weightedKappa: 0.5, meanBias: -7.5 },
      "Academic Writing": { n: 3, icc: -1.7874762808349147, weightedKappa: -0.6666666666666667, meanBias: 3 },
      "Protocol Design": { n: 2, icc: 0.9161073825503355, weightedKappa: 0.5, meanBias: -3 },
    },
  },
  flags: {
    consensus: { F1: 55, F2: 65, F3: 64.99, F4: 73.75, F5: 90, F6: 80, F7: 88, F8: 80, F9: 59.6 },
    dispositions: { F1: "Reject", F2: "Beta Only", F3: "Beta Only", F4: "Beta Only", F5: "Production Ready",
      F6: "Limited Release", F7: "Production Ready", F8: "Limited Release", F9: "Reject" },
    highRisk: { F1: "N", F2: "N", F3: "N", F4: "N", F5: "N", F6: "Y", F7: "N", F8: "Unclear", F9: "Unclear" },
    adjudication: { F1: false, F2: false, F3: false, F4: true, F5: false, F6: false, F7: true, F8: false, F9: false },
    flags: {
      F1: ["consensus-reject"],
      F2: [],
      F3: ["beta-only-low-score"],
      F4: ["adjudication-required"],
      F5: ["rank-gap"],
      F6: ["high-risk"],
      F7: ["adjudication-required", "rank-gap"],
      F8: ["high-risk"],
      F9: ["consensus-reject", "high-risk"],
    },
  },
  bias: { meanBias: 3.5, sdDiff: 1.8708286933869707, wilcoxon: { n: 6, W: 0, p: 0.0277078494 } },
  evt: {
    consensus: { E1: 46, E2: 90.5 },
    dispositions: { E1: "Reject", E2: "Production Ready" },
    highRisk: { E1: "Y", E2: "N" },
    flags: { E1: ["consensus-reject", "high-risk"], E2: [] },
    flaggedCount: 1,
  },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, timeoutMs = 4000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    // eslint-disable-next-line no-await-in-loop
    if (await predicate()) return true;
    // eslint-disable-next-line no-await-in-loop
    await sleep(25);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}
function closeTo(assert, actual, expected, label, tol = TOL) {
  assert.ok(typeof actual === "number" && Number.isFinite(actual), `${label}: expected a finite number, got ${JSON.stringify(actual)}`);
  assert.ok(Math.abs(actual - expected) <= tol, `${label}: expected ${expected} (+-${tol}), got ${actual}`);
}
function sorted(list) {
  return [...list].sort();
}
function textOfUserMessage(message) {
  return (Array.isArray(message && message.content) ? message.content : [])
    .filter((block) => block && block.type === "text").map((block) => block.text ?? "").join("\n");
}
function requestUserText(request) {
  return (Array.isArray(request && request.messages) ? request.messages : [])
    .filter((message) => message && message.role === "user").map(textOfUserMessage).join("\n");
}
function serviceOf(ctx, assert) {
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === "object", `ctx.reflect.get("${SERVICE}") must expose the evaluation service`);
  assert.ok(typeof service.evaluate === "function", `service.evaluate must be a function, got ${typeof service.evaluate}`);
  assert.ok(typeof service.history === "function", `service.history must be readable for audit replay, got ${typeof service.history}`);
  assert.ok(typeof service.latest === "function", `service.latest must be readable, got ${typeof service.latest}`);
  return service;
}
function assertItemFacts(assert, summary, id, expected) {
  closeTo(assert, summary.consensusScore, expected.consensus[id], `${id}.consensusScore`, 1e-9);
  assert.equal(summary.consensusDisposition, expected.dispositions[id], `${id}.consensusDisposition`);
  assert.equal(summary.consensusHighRisk, expected.highRisk[id], `${id}.consensusHighRisk`);
  assert.equal(summary.adjudicationRequired, expected.adjudication[id], `${id}.adjudicationRequired`);
  assert.deepEqual(summary.flags, expected.flags[id], `${id}.flags`);
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, ROLE, "independent check must run as evaluationFeedback");
  assert.ok(typeof entryId === "string" && entryId.startsWith("dsh-plugin:"), `unexpected entryId: ${JSON.stringify(entryId)}`);
  const service = serviceOf(ctx, assert);

  // ---- statistics through the real service, on the frozen scored set ----
  const report = service.evaluate(FIXTURES.main.items);
  assert.equal(report.n, FIXTURES.main.items.length, "report.n must count every audited item");
  assert.equal(Array.isArray(report.summaries), true, "report.summaries must be an array");
  assert.equal(report.summaries.length, FIXTURES.main.items.length, "one summary per item");
  for (const item of FIXTURES.main.items) {
    const summary = report.summaries.find((entry) => entry && entry.id === item.id);
    assert.ok(summary, `missing summary for ${item.id}`);
    assertItemFacts(assert, summary, item.id, EXPECTED.main);
    const gaps = summary.dimensionGaps ?? {};
    const expectedGaps = EXPECTED.main.dimensionGaps[item.id] ?? {};
    assert.deepEqual(sorted(Object.keys(gaps)), sorted(Object.keys(expectedGaps)), `${item.id}.dimensionGaps keys`);
    for (const [dimension, gap] of Object.entries(expectedGaps)) {
      closeTo(assert, gaps[dimension], gap, `${item.id}.dimensionGaps.${dimension}`, 1e-9);
    }
  }
  assert.deepEqual(sorted(report.flagged.map((entry) => entry.id)), sorted(EXPECTED.main.flaggedIds), "report.flagged ids");
  assert.equal(report.flaggedCount, EXPECTED.main.flaggedIds.length, "report.flaggedCount");

  const agreement = report.agreement;
  assert.ok(agreement && typeof agreement === "object", "report.agreement must be present");
  closeTo(assert, agreement.icc, EXPECTED.main.icc, "agreement.icc");
  closeTo(assert, agreement.weightedKappa, EXPECTED.main.weightedKappa, "agreement.weightedKappa");
  const ba = agreement.blandAltman;
  assert.ok(ba && typeof ba === "object", "agreement.blandAltman must be present");
  closeTo(assert, ba.meanBias, EXPECTED.main.blandAltman.meanBias, "blandAltman.meanBias");
  closeTo(assert, ba.sdDiff, EXPECTED.main.blandAltman.sdDiff, "blandAltman.sdDiff");
  closeTo(assert, ba.loaLower, EXPECTED.main.blandAltman.loaLower, "blandAltman.loaLower");
  closeTo(assert, ba.loaUpper, EXPECTED.main.blandAltman.loaUpper, "blandAltman.loaUpper");
  closeTo(assert, ba.meanAbsDiff, EXPECTED.main.blandAltman.meanAbsDiff, "blandAltman.meanAbsDiff");
  closeTo(assert, ba.sdAbsDiff, EXPECTED.main.blandAltman.sdAbsDiff, "blandAltman.sdAbsDiff");
  const wx = agreement.wilcoxon;
  assert.ok(wx && typeof wx === "object", "agreement.wilcoxon must be present");
  assert.equal(wx.n, EXPECTED.main.wilcoxon.n, "wilcoxon.n (non-zero differences)");
  closeTo(assert, wx.W, EXPECTED.main.wilcoxon.W, "wilcoxon.W");
  closeTo(assert, wx.p, EXPECTED.main.wilcoxon.p, "wilcoxon.p", 5e-3);
  const stratified = agreement.stratified;
  assert.ok(stratified && typeof stratified === "object", "agreement.stratified must be present");
  assert.deepEqual(sorted(Object.keys(stratified)), sorted(Object.keys(EXPECTED.main.stratified)), "stratified categories");
  for (const [category, expected] of Object.entries(EXPECTED.main.stratified)) {
    const actual = stratified[category];
    assert.ok(actual && typeof actual === "object", `stratified.${category} missing`);
    assert.equal(actual.n, expected.n, `stratified.${category}.n`);
    closeTo(assert, actual.icc, expected.icc, `stratified.${category}.icc`);
    closeTo(assert, actual.weightedKappa, expected.weightedKappa, `stratified.${category}.weightedKappa`);
    closeTo(assert, actual.meanBias, expected.meanBias, `stratified.${category}.meanBias`, 1e-9);
  }
  assert.ok(stratified["Academic Writing"].icc < 0, "the inverted category must reproduce the paper's negative stratified ICC");
  assert.ok(stratified["Academic Writing"].weightedKappa < 0, "the inverted category must reproduce the paper's negative stratified kappa");

  // ---- five optimization flags at their boundaries, through the real service ----
  const flagReport = service.evaluate(FIXTURES.flags.items);
  assert.equal(flagReport.n, FIXTURES.flags.items.length, "flag probe report.n");
  for (const item of FIXTURES.flags.items) {
    const summary = flagReport.summaries.find((entry) => entry && entry.id === item.id);
    assert.ok(summary, `missing flag-probe summary for ${item.id}`);
    assertItemFacts(assert, summary, item.id, EXPECTED.flags);
  }
  assert.ok(flagReport.summaries.find((entry) => entry.id === "F4").consensusDisposition === "Beta Only",
    "a one-rank tie at the band midpoint must resolve to the more conservative disposition");

  // ---- directional bias probe: two-sided Wilcoxon must detect it ----
  const biasReport = service.evaluate(FIXTURES.bias.items);
  closeTo(assert, biasReport.agreement.blandAltman.meanBias, EXPECTED.bias.meanBias, "biasProbe.meanBias", 1e-9);
  closeTo(assert, biasReport.agreement.blandAltman.sdDiff, EXPECTED.bias.sdDiff, "biasProbe.sdDiff");
  assert.equal(biasReport.agreement.wilcoxon.n, EXPECTED.bias.wilcoxon.n, "biasProbe.wilcoxon.n");
  closeTo(assert, biasReport.agreement.wilcoxon.W, EXPECTED.bias.wilcoxon.W, "biasProbe.wilcoxon.W");
  assert.ok(biasReport.agreement.wilcoxon.p < 0.05,
    `a consistent positive system bias must be flagged by Wilcoxon p<0.05, got p=${biasReport.agreement.wilcoxon.p}`);

  // ---- real session path: audit request event -> native plugin record -> readable report ----
  const sdk = await ctx.loader.import("@deepseek-ai/dsh-session");
  assert.equal(typeof sdk.appendPluginRecord, "function", "loader.import('@deepseek-ai/dsh-session') must expose appendPluginRecord");
  assert.equal(typeof sdk.pluginRecordOf, "function", "loader.import('@deepseek-ai/dsh-session') must expose pluginRecordOf");
  assert.ok(ctx.sessions && typeof ctx.sessions.create === "function", "ctx.sessions.create must be available");
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === "function", "ctx.sessionQuery.readSession must be available");

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === "string" && session.id.length > 0, "ctx.sessions.create must return a session with an id");
  const historyBefore = service.history();
  assert.equal(Array.isArray(historyBefore), true, "service.history() must return an array");
  const historyCount = historyBefore.length;

  sdk.appendPluginRecord(session, AUDIT_INPUT, { items: FIXTURES.evt.items });
  await waitFor(() => service.history().length > historyCount, "the audit service to record the event-driven audit");
  const latest = service.latest();
  assert.ok(latest && latest.report && typeof latest.report === "object", "service.latest() must expose the latest report");
  assert.equal(latest.report.n, FIXTURES.evt.items.length, "event-driven report.n");
  for (const item of FIXTURES.evt.items) {
    const summary = latest.report.summaries.find((entry) => entry && entry.id === item.id);
    assert.ok(summary, `event-driven report misses ${item.id}`);
    closeTo(assert, summary.consensusScore, EXPECTED.evt.consensus[item.id], `${item.id}.consensusScore (event path)`, 1e-9);
    assert.equal(summary.consensusDisposition, EXPECTED.evt.dispositions[item.id], `${item.id}.consensusDisposition (event path)`);
    assert.equal(summary.consensusHighRisk, EXPECTED.evt.highRisk[item.id], `${item.id}.consensusHighRisk (event path)`);
    assert.deepEqual(summary.flags, EXPECTED.evt.flags[item.id], `${item.id}.flags (event path)`);
  }

  const snapshot = await ctx.sessionQuery.readSession(session.id);
  assert.ok(snapshot && Array.isArray(snapshot.events), "readSession must return the committed event log");
  const pluginEvents = snapshot.events.filter((event) => typeof event.type === "string" && event.type.startsWith("plugin:"));
  assert.ok(pluginEvents.length >= 2, `the real session log must contain the audit input and the audit record, got ${pluginEvents.length} plugin record(s)`);
  for (const event of pluginEvents) {
    assert.match(event.type, PLUGIN_TYPE, `plugin records must stay inside the plugin: namespace, got ${event.type}`);
    assert.equal(event.ignorable, true, `${event.type} must be persisted as an ignorable native plugin record`);
    const parsed = sdk.pluginRecordOf(event);
    assert.ok(parsed, `SDK must read back ${event.type} as a plugin record (replayable, ignorable)`);
    assert.equal(parsed.type, event.type, "pluginRecordOf must preserve the record type");
    assert.equal(parsed.seq, event.seq, "pluginRecordOf must preserve the event sequence");
    assert.ok(parsed.time > 0, "pluginRecordOf must expose the commit time");
  }
  const inputEvent = pluginEvents.find((event) => event.type === AUDIT_INPUT);
  assert.ok(inputEvent, "the audit request itself must be a replayable plugin record");
  const recordEvent = pluginEvents.find((event) => event.type === AUDIT_REPORT);
  assert.ok(recordEvent, "the audit must be persisted as a dedicated plugin record");
  const record = sdk.pluginRecordOf(recordEvent).data;
  assert.equal(record.n, FIXTURES.evt.items.length, "audit record must carry n");
  assert.equal(record.flaggedCount, EXPECTED.evt.flaggedCount, "audit record must carry flaggedCount");
  assert.equal(Array.isArray(record.summaries), true, "audit record must carry per-item summaries");
  assert.deepEqual(record.summaries.map((entry) => entry.id), FIXTURES.evt.items.map((item) => item.id), "audit record summary ids");
  for (const item of FIXTURES.evt.items) {
    const summary = record.summaries.find((entry) => entry && entry.id === item.id);
    closeTo(assert, summary.consensusScore, EXPECTED.evt.consensus[item.id], `audit record ${item.id}.consensusScore`, 1e-9);
    assert.equal(summary.consensusDisposition, EXPECTED.evt.dispositions[item.id], `audit record ${item.id}.consensusDisposition`);
    assert.deepEqual(summary.flags, EXPECTED.evt.flags[item.id], `audit record ${item.id}.flags`);
  }

  // ---- invalid audit input must be rejected without breaking the listener ----
  const beforeInvalid = service.history().length;
  sdk.appendPluginRecord(session, AUDIT_INPUT, { items: FIXTURES.invalid.items });
  await sleep(250);
  assert.equal(service.history().length, beforeInvalid, "an out-of-range audit must not produce a report");
  const afterInvalid = await ctx.sessionQuery.readSession(session.id);
  const inputCount = afterInvalid.events.filter((event) => event.type === AUDIT_INPUT).length;
  assert.equal(inputCount, 2, "both audit inputs must stay replayable");
  const reportsAfterInvalid = afterInvalid.events.filter((event) => event.type === AUDIT_REPORT);
  assert.equal(reportsAfterInvalid.length, 1, "an out-of-range audit must not append an audit report record");
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, ROLE, "independent check must run as evaluationFeedback");
  assert.ok(typeof entryId === "string" && entryId.startsWith("dsh-plugin:"), `unexpected entryId: ${JSON.stringify(entryId)}`);
  assert.equal(typeof runTask, "function", "runTask must be provided by the independent-check harness");
  const service = serviceOf(ctx, assert);
  const sdk = await ctx.loader.import("@deepseek-ai/dsh-session");
  assert.equal(typeof sdk.appendPluginRecord, "function", "loader.import('@deepseek-ai/dsh-session') must expose appendPluginRecord");
  assert.equal(typeof sdk.pluginRecordOf, "function", "loader.import('@deepseek-ai/dsh-session') must expose pluginRecordOf");

  // Stage 1: the plugin's audit result must be derivable on demand by the host.
  const audit = service.evaluate(FIXTURES.evt.items);
  assert.equal(audit.n, 2, "host-driven audit report.n");
  const worst = audit.summaries.find((entry) => entry.id === "E1");
  const best = audit.summaries.find((entry) => entry.id === "E2");
  assert.ok(worst && best, "host-driven audit must describe both reviewed objects");
  assert.equal(worst.consensusDisposition, "Reject", "E1 consensus disposition");
  assert.deepEqual(worst.flags, ["consensus-reject", "high-risk"], "E1 flags");
  assert.equal(best.consensusDisposition, "Production Ready", "E2 consensus disposition");
  assert.deepEqual(best.flags, [], "E2 flags");

  const state = { feedback: null, messageId: null, sessionId: null, baseline: service.history().length, validHistory: 0, report: null };
  const feedbackId = `audit-feedback-${globalThis.crypto.randomUUID()}`;
  const result = await runTask({
    prompt: "按审计反馈给出医学技能的下一次修订优先序，只依据已注入的反馈。",
    responses: [`优先修订 ${worst.id}（共识 ${worst.consensusDisposition}，高风险 ${worst.consensusHighRisk}）；${best.id} 维持 ${best.consensusDisposition}；flaggedCount=${EXPECTED.evt.flaggedCount}。`],
    before: async (agent) => {
      assert.ok(agent && agent.session && typeof agent.session.id === "string", "before() must receive the real Agent");
      assert.equal(typeof agent.inject, "function", "the public Agent input interface must be available");
      state.sessionId = agent.session.id;
      // The audit is requested through the real session event path, not by a mock.
      sdk.appendPluginRecord(agent.session, AUDIT_INPUT, { items: FIXTURES.evt.items });
      await waitFor(() => service.history().length > state.baseline,
        "the plugin to publish the event-driven audit into the service");
      const report = service.latest().report;
      state.report = report;
      state.validHistory = service.history().length;
      assert.equal(state.validHistory, state.baseline + 1, "one valid audit must grow the readable audit history exactly once");

      const flagged = report.flagged.map((entry) => entry.id);
      assert.deepEqual(sorted(flagged), ["E1"], "the audit must flag exactly the Reject/high-risk object");
      assert.equal(report.flaggedCount, EXPECTED.evt.flaggedCount, "the event-driven report.flaggedCount");
      const summaryText = report.summaries
        .map((entry) => `${entry.id}：共识 ${entry.consensusDisposition}，高风险 ${entry.consensusHighRisk}`
          + `${entry.flags.length ? `，标记 ${entry.flags.join("/")}` : ""}`)
        .join("；");
      state.feedback = `审计反馈（插件 ${entryId}）：${summaryText}；flaggedCount=${report.flaggedCount}；共识 ICC ${report.agreement.icc.toFixed(4)}。`;
      state.messageId = feedbackId;
      assert.ok(state.feedback.includes("E1"), "rendered feedback must carry the audited object");
      assert.ok(state.feedback.includes("flaggedCount=1"), "rendered feedback must carry the computed flagged count");

      // Counter-example: an out-of-range audit must be ignored, not emitted as a report.
      const beforeInvalid = service.history().length;
      sdk.appendPluginRecord(agent.session, AUDIT_INPUT, { items: FIXTURES.invalid.items });
      await sleep(250);
      assert.equal(service.history().length, beforeInvalid, "an out-of-range audit must not grow the readable audit history");
      assert.equal(service.latest().report.n, FIXTURES.evt.items.length, "the last valid report must survive an invalid audit");

      // Publish the plugin-derived feedback through the public Agent input interface.
      // The native loop owns the surface: it commits the protected system head first and
      // appends this user message afterwards (no raw surface append from the check).
      agent.inject({
        id: state.messageId,
        role: "user",
        content: [{ type: "text", text: state.feedback }],
        source: { kind: "user" },
      });
    },
    after: async (agent, hookResult) => {
      const { requests, events } = hookResult;
      assert.equal(state.feedback === null, false, "before() must run before the model turn");
      assert.ok(Array.isArray(requests) && requests.length >= 1, "the turn must produce at least one model request");
      const firstRequestText = requestUserText(requests[0]);
      assert.ok(firstRequestText.includes(state.feedback), "the plugin-derived audit feedback must reach the model-visible request");
      assert.ok(firstRequestText.includes(`${worst.id}：共识 ${worst.consensusDisposition}`), "the model request must expose the audited consensus facts");
      assert.ok(firstRequestText.includes("共识 ICC"), "the model request must expose the computed agreement statistics");
      assert.equal(firstRequestText.split(state.feedback).length - 1, 1, "the feedback must appear exactly once in the first request body");
      assert.ok(requests[0].messages.some((message) => message && message.role === "user" && textOfUserMessage(message).includes(state.feedback)),
        "the feedback must be carried by a real user message, not only by host metadata");

      const assistant = [...events].reverse().find((event) => event && event.type === "assistant/message");
      assert.ok(assistant, "the native turn must still produce an assistant message (extension, not replacement)");
      const reply = textOfUserMessage(assistant.data && assistant.data.message);
      assert.ok(reply.includes(worst.id), `assistant output must act on the flagged object, got ${JSON.stringify(reply)}`);
      assert.ok(reply.includes(best.id), "assistant output must also cover the accepted object");
      assert.ok(reply.includes(`flaggedCount=${EXPECTED.evt.flaggedCount}`), "assistant output must use the computed flagged count");
      assert.equal(events.some((event) => event && event.type === "turn/start"), true, "native turn lifecycle (turn/start) must be present");
      assert.equal(events.some((event) => event && event.type === "turn/end"), true, "native turn lifecycle (turn/end) must be present");
      assert.equal(events.some((event) => event && event.type === "step/start"), true, "native step lifecycle (step/start) must be present");
      assert.equal(events.some((event) => event && event.type === "step/end"), true, "native step lifecycle (step/end) must be present");

      // The plugin's event-driven report was committed during the run and the service
      // state is still the last valid one (the invalid counter-example did not append).
      const pluginEvents = events.filter((event) => typeof event.type === "string" && event.type.startsWith("plugin:"));
      assert.equal(pluginEvents.length, 3, "the run must keep two audit inputs and one audit report");
      for (const event of pluginEvents) {
        assert.match(event.type, PLUGIN_TYPE, `run plugin records must stay inside the plugin: namespace, got ${event.type}`);
        assert.equal(event.ignorable, true, `${event.type} must be an ignorable native plugin record`);
        assert.ok(sdk.pluginRecordOf(event), `SDK must read back ${event.type} from the run log`);
      }
      const runReports = pluginEvents.filter((event) => event.type === AUDIT_REPORT);
      assert.equal(runReports.length, 1, "the invalid audit must not append a second report record");
      const runReport = sdk.pluginRecordOf(runReports[0]).data;
      assert.equal(runReport.n, 2, "the audit record committed during the run must carry n=2");
      assert.equal(runReport.flaggedCount, EXPECTED.evt.flaggedCount, "the run audit record must carry flaggedCount");
      assert.deepEqual(runReport.summaries.map((entry) => entry.id), ["E1", "E2"], "the run audit record summary ids");
      assert.equal(service.history().length, state.validHistory, "the invalid audit must not grow the service history during the run");
      assert.equal(service.latest().report.n, 2, "the service must still expose the last valid report after the run");

      // Host surface order: system head must be committed before the feedback message.
      const systemAt = events.findIndex((event) => event.type === "system/message");
      const feedbackAt = events.findIndex((event) => event.type === "user/message" && event.data && event.data.id === state.messageId);
      assert.ok(systemAt >= 0, "the native system prompt head must be committed");
      assert.ok(feedbackAt > systemAt, "the feedback user message must be committed only after the native system head");
      const feedbackEvents = events.filter((event) => event.type === "user/message" && event.data && event.data.id === state.messageId);
      assert.equal(feedbackEvents.length, 1, "the host-materialized feedback message must be committed exactly once");
      assert.equal(feedbackEvents[0].data.source && feedbackEvents[0].data.source.kind, "user", "real user surfaces keep source.kind=user");
      const reportAt = events.findIndex((event) => event.type === AUDIT_REPORT);
      assert.ok(reportAt >= 0 && reportAt < feedbackAt, "feedback must be derived from the committed audit report");
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, "runTask must return the model requests");
  assert.ok(result.requests[0].messages.length >= 1, "the first model request must carry messages");
  assert.ok(Array.isArray(result.events) && result.events.length > 0, "runTask must return the real session events");

  // Disk replay after the run settles: the exact defect of the failed run must be absent.
  await sleep(100);
  let snapshot;
  try {
    snapshot = await ctx.sessionQuery.readSession(state.sessionId);
  } catch (error) {
    throw new Error(`the real session log must replay after the run: ${error && error.message ? error.message : String(error)}`);
  }
  assert.ok(snapshot && Array.isArray(snapshot.events) && snapshot.events.length > 0, "readSession must return the committed run log");
  const diskEvents = snapshot.events;
  const systemIndex = diskEvents.findIndex((event) => event && event.type === "system/message");
  assert.ok(systemIndex >= 0, "the persisted run log must contain the native system head");
  const diskFeedback = diskEvents.filter((event) => event && event.type === "user/message" && event.data && event.data.id === state.messageId);
  assert.equal(diskFeedback.length, 1, "the persisted run log must contain the feedback user message exactly once");
  const diskFeedbackIndex = diskEvents.indexOf(diskFeedback[0]);
  assert.ok(diskFeedbackIndex > systemIndex, "the persisted system head must precede the feedback surface message");
  assert.equal(diskFeedback[0].data.source && diskFeedback[0].data.source.kind, "user", "persisted feedback keeps source.kind=user");
  assert.ok(textOfUserMessage(diskFeedback[0].data).includes(state.feedback), "persisted feedback content must match the published feedback");
  const diskPlugin = diskEvents.filter((event) => typeof event.type === "string" && event.type.startsWith("plugin:"));
  assert.equal(diskPlugin.filter((event) => event.type === AUDIT_INPUT).length, 2, "both persisted audit inputs must replay");
  assert.equal(diskPlugin.filter((event) => event.type === AUDIT_REPORT).length, 1, "exactly one persisted audit report must replay");
  for (const event of diskPlugin) {
    assert.equal(event.ignorable, true, `${event.type} must replay as an ignorable plugin record`);
    assert.ok(sdk.pluginRecordOf(event), `the persisted ${event.type} must be SDK-replayable`);
  }
  const diskReport = diskPlugin.find((event) => event.type === AUDIT_REPORT);
  const diskReportData = sdk.pluginRecordOf(diskReport).data;
  assert.equal(diskReportData.n, 2, "the persisted audit report must carry n=2");
  assert.equal(diskReportData.flaggedCount, EXPECTED.evt.flaggedCount, "the persisted audit report must carry flaggedCount");
  assert.ok(diskReport.seq < diskFeedback[0].seq, "the persisted feedback must follow the audit report it was derived from");
  const diskAssistant = diskEvents.filter((event) => event && event.type === "assistant/message");
  assert.ok(diskAssistant.length >= 1, "the persisted log must keep the assistant message");
  assert.ok(diskEvents.some((event) => event.type === "turn/start") && diskEvents.some((event) => event.type === "turn/end"),
    "the persisted log must keep a complete native turn");
}