// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DISPOSITIONS,
  DEFAULT_THRESHOLDS,
  SERVICE_KEY,
  AUDIT_INPUT_TYPE,
  AUDIT_RECORD_TYPE,
  dispositionForScore,
  dispositionRank,
  moreConservative,
  consensusScore,
  consensusDisposition,
  consensusHighRisk,
  adjudicationRequired,
  dimensionGaps,
  summarizeItem,
  icc21,
  weightedKappa,
  biasStats,
  blandAltman,
  wilcoxonSignedRank,
  optimizationFlags,
  evaluateAudit,
  auditRecordPayload,
} from './index.mjs';

// ---------------------------------------------------------------------------
// 纯逻辑单元测试（论文 §2.5/§2.6 公式与边界）
// ---------------------------------------------------------------------------

test('dispositionForScore 边界', () => {
  assert.equal(dispositionForScore(85), 'Production Ready');
  assert.equal(dispositionForScore(84.999), 'Limited Release');
  assert.equal(dispositionForScore(75), 'Limited Release');
  assert.equal(dispositionForScore(74.999), 'Beta Only');
  assert.equal(dispositionForScore(60), 'Beta Only');
  assert.equal(dispositionForScore(59.999), 'Reject');
  assert.equal(dispositionForScore(0), 'Reject');
  assert.equal(dispositionForScore(100), 'Production Ready');
});

test('dispositionForScore 非法输入', () => {
  assert.throws(() => dispositionForScore(-1), RangeError);
  assert.throws(() => dispositionForScore(101), RangeError);
  assert.throws(() => dispositionForScore('80'), TypeError);
  assert.throws(() => dispositionForScore(NaN), TypeError);
});

test('dispositionRank 与 moreConservative', () => {
  assert.equal(dispositionRank('Production Ready'), 0);
  assert.equal(dispositionRank('Reject'), 3);
  assert.equal(moreConservative('Production Ready', 'Beta Only'), 'Beta Only');
  assert.equal(moreConservative('Reject', 'Limited Release'), 'Reject');
  assert.throws(() => dispositionRank('Unknown'), RangeError);
});

test('consensusScore 算术平均与缺分处理', () => {
  assert.equal(consensusScore([{ score: 80 }, { score: 60 }]), 70);
  assert.equal(consensusScore([{ score: 59.6 }, { score: null }]), 59.6);
  assert.throws(() => consensusScore([]), TypeError);
  assert.throws(() => consensusScore([{ score: null }]), RangeError);
  assert.throws(() => consensusScore([{ score: 120 }]), RangeError);
});

test('consensusDisposition 一致与一档分歧', () => {
  assert.equal(
    consensusDisposition([{ score: 80, disposition: 'Limited Release' }, { score: 82, disposition: 'Limited Release' }]),
    'Limited Release',
  );
  // 一档分歧：共识分 80，Limited Release 锚点 80，Production Ready 锚点 92.5 -> 取 Limited Release
  assert.equal(
    consensusDisposition([{ score: 78, disposition: 'Limited Release' }, { score: 82, disposition: 'Production Ready' }]),
    'Limited Release',
  );
  // 一档分歧：共识分 88，Production Ready 锚点 92.5 更近 -> Production Ready
  assert.equal(
    consensusDisposition([{ score: 86, disposition: 'Limited Release' }, { score: 90, disposition: 'Production Ready' }]),
    'Production Ready',
  );
  // 一档分歧且等距（80 恰在 BO 锚点 67.5 与 LR 锚点 80 的中点 73.75 之上？）
  // 78.75 与两锚点等距 -> 取更保守档 Beta Only
  assert.equal(
    consensusDisposition([{ score: 70, disposition: 'Beta Only' }, { score: 77.5, disposition: 'Limited Release' }]),
    'Beta Only',
  );
});

test('consensusDisposition 大分歧取更保守', () => {
  assert.equal(
    consensusDisposition([{ score: 90, disposition: 'Production Ready' }, { score: 55, disposition: 'Reject' }]),
    'Reject',
  );
  assert.equal(
    consensusDisposition([{ score: 80, disposition: 'Limited Release' }, { score: 62, disposition: 'Beta Only' }]),
    'Beta Only',
  );
});

test('consensusHighRisk 与 adjudicationRequired', () => {
  assert.equal(consensusHighRisk([{ highRisk: 'Y' }, { highRisk: 'Y' }]), 'Y');
  assert.equal(consensusHighRisk([{ highRisk: 'N' }, { highRisk: 'N' }]), 'N');
  assert.equal(consensusHighRisk([{ highRisk: 'Y' }, { highRisk: 'N' }]), 'Unclear');
  assert.equal(consensusHighRisk([{ highRisk: null }]), 'Unclear');
  assert.equal(adjudicationRequired([{ disposition: 'Reject' }, { disposition: 'Reject' }]), false);
  assert.equal(adjudicationRequired([{ disposition: 'Reject' }, { disposition: 'Beta Only' }]), true);
});

test('dimensionGaps 逐维分数缺口', () => {
  assert.deepEqual(
    dimensionGaps({ id: 'D', dimensionScores: { 'terminology-precision': { system: 60, consensus: 88 }, efficiency: { system: 70, consensus: 84 } } }),
    { 'terminology-precision': -28, efficiency: -14 },
  );
  assert.deepEqual(dimensionGaps({ id: 'D' }), {});
  assert.throws(() => dimensionGaps({ id: 'D', dimensionScores: { x: { system: 10 } } }), TypeError);
});

test('summarizeItem 汇总', () => {
  const s = summarizeItem({
    id: 'S001',
    category: 'Data Analysis',
    reviews: [
      { score: 70, disposition: 'Beta Only', highRisk: 'N' },
      { score: 80, disposition: 'Limited Release', highRisk: 'N' },
    ],
  });
  assert.equal(s.id, 'S001');
  assert.equal(s.consensusScore, 75);
  assert.equal(s.consensusDisposition, 'Limited Release');
  assert.equal(s.consensusHighRisk, 'N');
  assert.equal(s.adjudicationRequired, true);
  assert.deepEqual(s.dimensionGaps, {});
});

test('icc21 完全一致与已知值', () => {
  // 完全一致：ICC = 1
  const perfect = icc21([[10, 10], [20, 20], [30, 30]]);
  assert.ok(Math.abs(perfect - 1) < 1e-9);
  // 已知小样本：手算验证（评分者 B = 评分者 A + 1 的恒定偏移）
  // matrix = [[1,2],[3,4],[5,6]]
  // grand=3.5, rowMeans=[1.5,3.5,5.5], colMeans=[3,4]
  // ssRows = 2*((1.5-3.5)^2+(3.5-3.5)^2+(5.5-3.5)^2)=2*(4+0+4)=16
  // ssCols = 3*((3-3.5)^2+(4-3.5)^2)=3*(0.25+0.25)=1.5
  // ssTotal = (1-3.5)^2+(2-3.5)^2+(3-3.5)^2+(4-3.5)^2+(5-3.5)^2+(6-3.5)^2 = 17.5
  // ssErr = 17.5-16-1.5=0
  // msRows=16/2=8, msCols=1.5/1=1.5, msErr=0/2=0
  // denom = 8 + 1*0 + 2*(1.5-0)/3 = 9
  // ICC = (8-0)/9 = 0.8888...（恒定偏移不伤害一致性）
  const v = icc21([[1, 2], [3, 4], [5, 6]]);
  assert.ok(Math.abs(v - 8 / 9) < 1e-9, `got ${v}`);
});

test('icc21 非法输入', () => {
  assert.throws(() => icc21([[1]]), TypeError);
  assert.throws(() => icc21([[1, 2], [3]]), TypeError);
  assert.throws(() => icc21([[1, 'a'], [3, 4]]), TypeError);
});

test('weightedKappa 完全一致与已知值', () => {
  const cats = DISPOSITIONS;
  // 单一类别退化情形：po = pe = 1，按完全一致处理（论文表格不会出现，但 API 必须稳定）。
  assert.equal(weightedKappa(['Reject', 'Reject'], ['Reject', 'Reject'], cats), 1);
  // 手算：A=[PR, LR], B=[LR, PR] -> kappa = -1
  const k = weightedKappa(['Production Ready', 'Limited Release'], ['Limited Release', 'Production Ready'], cats);
  assert.ok(Math.abs(k - (-1)) < 1e-9, `got ${k}`);
});

test('weightedKappa 非法输入', () => {
  assert.throws(() => weightedKappa(['Reject'], ['Reject', 'Reject']), RangeError);
  assert.throws(() => weightedKappa([], []), RangeError);
  assert.throws(() => weightedKappa(['Unknown'], ['Reject']), RangeError);
});

test('biasStats 与 blandAltman', () => {
  const s = biasStats([80, 70, 60], [75, 75, 55]);
  assert.equal(s.n, 3);
  assert.ok(Math.abs(s.meanBias - 5 / 3) < 1e-9);
  assert.ok(Math.abs(s.meanAbsDiff - 5) < 1e-9);
  const ba = blandAltman([80, 70, 60], [75, 75, 55]);
  assert.ok(Math.abs(ba.lowerLoA - (5 / 3 - 1.96 * ba.sdDiff)) < 1e-9);
  assert.ok(Math.abs(ba.upperLoA - (5 / 3 + 1.96 * ba.sdDiff)) < 1e-9);
});

test('wilcoxonSignedRank 全正差与零差', () => {
  const r = wilcoxonSignedRank([1, 2, 3, 4, 5]);
  assert.equal(r.n, 5);
  assert.equal(r.W, 0);
  assert.ok(r.p < 0.1);
  const z = wilcoxonSignedRank([0, 0, 0]);
  assert.equal(z.n, 0);
  assert.equal(z.p, 1);
});

test('wilcoxonSignedRank 方向性偏差显著', () => {
  // 系统分系统性高于共识 1..6 分：双侧检验应拒绝无偏假设。
  const r = wilcoxonSignedRank([1, 2, 3, 4, 5, 6]);
  assert.equal(r.n, 6);
  assert.equal(r.W, 0);
  assert.ok(r.p < 0.05, `got p=${r.p}`);
  // 平衡偏差不显著
  const balanced = wilcoxonSignedRank([-7, -8, -26, 27, 8, 1, -7]);
  assert.ok(balanced.p > 0.05, `got p=${balanced.p}`);
});

test('optimizationFlags 五条准则', () => {
  const base = {
    id: 'X',
    consensusScore: 50,
    consensusDisposition: 'Reject',
    consensusHighRisk: 'N',
    adjudicationRequired: false,
  };
  assert.deepEqual(optimizationFlags(base), ['consensus-reject']);
  assert.deepEqual(
    optimizationFlags({ ...base, consensusDisposition: 'Beta Only', consensusScore: 62 }),
    ['beta-only-low-score'],
  );
  assert.deepEqual(
    optimizationFlags({ ...base, consensusDisposition: 'Beta Only', consensusScore: 65 }),
    [],
  );
  assert.deepEqual(
    optimizationFlags({ ...base, consensusDisposition: 'Limited Release', consensusScore: 80, adjudicationRequired: true }),
    ['adjudication-required'],
  );
  assert.deepEqual(
    optimizationFlags(
      { ...base, consensusDisposition: 'Limited Release', consensusScore: 80 },
      { systemDisposition: 'Reject' },
    ),
    ['rank-gap'],
  );
  assert.deepEqual(
    optimizationFlags({ ...base, consensusDisposition: 'Limited Release', consensusScore: 80, consensusHighRisk: 'Unclear' }),
    ['high-risk'],
  );
});

test('evaluateAudit 端到端与报告契约', () => {
  const items = [
    {
      id: 'S001',
      category: 'Data Analysis',
      systemScore: 72,
      systemDisposition: 'Beta Only',
      dimensionScores: { efficiency: { system: 70, consensus: 84 } },
      reviews: [
        { score: 70, disposition: 'Beta Only', highRisk: 'N' },
        { score: 80, disposition: 'Limited Release', highRisk: 'N' },
      ],
    },
    {
      id: 'S002',
      category: 'Data Analysis',
      systemScore: 52,
      systemDisposition: 'Reject',
      reviews: [
        { score: 60, disposition: 'Beta Only', highRisk: 'Y' },
        { score: 50, disposition: 'Reject', highRisk: 'Y' },
      ],
    },
    {
      id: 'S003',
      category: 'Protocol Design',
      systemScore: 90,
      systemDisposition: 'Production Ready',
      reviews: [
        { score: 86, disposition: 'Production Ready', highRisk: 'N' },
        { score: 90, disposition: 'Production Ready', highRisk: 'N' },
      ],
    },
  ];
  const report = evaluateAudit(items);
  assert.equal(report.n, 3);
  assert.equal(report.summaries.length, 3);
  assert.ok(report.agreement != null);
  assert.ok(report.agreement.icc <= 1);
  assert.ok(report.agreement.weightedKappa != null);
  assert.ok(report.agreement.blandAltman && report.agreement.blandAltman.n === 3);
  assert.ok(report.agreement.wilcoxon && report.agreement.wilcoxon.n === 3);
  assert.ok(report.agreement.stratified['Data Analysis']);
  assert.ok(report.agreement.stratified['Protocol Design']);
  assert.ok(report.flaggedCount >= 1);
  const s1 = report.summaries.find((s) => s.id === 'S001');
  assert.deepEqual(s1.dimensionGaps, { efficiency: -14 });
  const s2 = report.summaries.find((s) => s.id === 'S002');
  assert.ok(s2.flags.includes('high-risk'));
  assert.deepEqual(report.flagged.map((f) => f.id).sort(), ['S001', 'S002']);

  const payload = auditRecordPayload(report);
  assert.equal(payload.n, 3);
  assert.deepEqual(payload.summaries.map((s) => s.id), ['S001', 'S002', 'S003']);
  assert.equal(typeof payload.summaries[0].consensusDisposition, 'string');
});

test('评审计数约束', () => {
  assert.throws(() => evaluateAudit([]), TypeError);
  assert.throws(() => evaluateAudit([{ id: 'X', reviews: [{ score: 150, disposition: 'Reject' }] }]), RangeError);
});

// ---------------------------------------------------------------------------
// 真实 DSH Profile 运行时检查：使用宿主已安装的插件实例，不二次 apply。
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 4000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    // eslint-disable-next-line no-await-in-loop
    if (predicate()) return;
    // eslint-disable-next-line no-await-in-loop
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export async function runtimeCheck(ctx, hostAssert) {
  const check = hostAssert ?? assert;
  check.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'runtimeCheck requires the host reflect API');
  const service = ctx.reflect.get(SERVICE_KEY);
  check.ok(service && typeof service === 'object', 'the host must expose the medSkillAuditEvaluation service');
  check.equal(typeof service.evaluate, 'function');
  check.equal(typeof service.history, 'function');
  check.equal(typeof service.latest, 'function');

  const report = service.evaluate([
    {
      id: 'RT-1',
      category: 'Data Analysis',
      systemScore: 70,
      systemDisposition: 'Beta Only',
      reviews: [
        { score: 68, disposition: 'Beta Only', highRisk: 'N' },
        { score: 78, disposition: 'Limited Release', highRisk: 'N' },
      ],
    },
    {
      id: 'RT-2',
      category: 'Data Analysis',
      systemScore: 50,
      systemDisposition: 'Reject',
      reviews: [
        { score: 55, disposition: 'Reject', highRisk: 'Y' },
        { score: 45, disposition: 'Reject', highRisk: 'Y' },
      ],
    },
  ]);
  check.equal(report.n, 2);
  check.equal(report.summaries.find((s) => s.id === 'RT-2').consensusHighRisk, 'Y');
  check.ok(report.flagged.some((f) => f.id === 'RT-2'));
  check.ok(report.agreement.icc != null);
  check.ok(service.history().length >= 1);
  check.equal(service.latest().report.n, 2);

  // 非法审计被拒绝，且不增长可读取历史。
  const beforeInvalid = service.history().length;
  check.throws(() => service.evaluate([{ id: 'BAD', systemScore: 150, systemDisposition: 'Production Ready', reviews: [{ score: 150, disposition: 'Production Ready' }] }]));
  check.equal(service.history().length, beforeInvalid);

  // 原生会话事件 → 插件记录 → 服务历史。
  if (ctx.sessions && typeof ctx.sessions.create === 'function' && ctx.loader && typeof ctx.loader.import === 'function') {
    const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
    check.equal(typeof sdk.appendPluginRecord, 'function');
    check.equal(typeof sdk.pluginRecordOf, 'function');
    const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    const before = service.history().length;
    sdk.appendPluginRecord(session, AUDIT_INPUT_TYPE, {
      items: [
        {
          id: 'RT-3',
          category: 'Protocol Design',
          systemScore: 92,
          systemDisposition: 'Production Ready',
          reviews: [
            { score: 88, disposition: 'Production Ready', highRisk: 'N' },
            { score: 93, disposition: 'Production Ready', highRisk: 'N' },
          ],
        },
      ],
    });
    await waitFor(() => service.history().length > before, 'the audit record');
    check.equal(service.latest().report.n, 1);
    check.equal(service.latest().report.summaries[0].consensusDisposition, 'Production Ready');

    if (ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function') {
      const snapshot = await ctx.sessionQuery.readSession(session.id);
      const records = snapshot.events.filter((e) => typeof e.type === 'string' && e.type.startsWith('plugin:med-skill-audit/'));
      check.ok(records.length >= 2, 'input and report plugin records must be committed');
      const output = records.find((e) => e.type === AUDIT_RECORD_TYPE);
      check.ok(output && output.data && output.data.n === 1);
      check.ok(sdk.pluginRecordOf(output));
    }
  }
}

export { DEFAULT_THRESHOLDS };
