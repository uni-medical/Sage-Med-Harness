// LOCKED: false
// Independent acceptance checks for the PathNavigate scan-search-readout
// orchestration Entry. The checks only use the service registered by the
// installed plugin (`ctx.reflect.get('pathnavigateScanSearchReadout')`) and the
// public `over` configuration merge. Nothing is imported from the plugin, no
// `apply(ctx)` is called, and no host context is fabricated. The integration
// check drives a real Agent through the host-provided runTask() and a
// deterministic adapter. This repair passes the service-derived brief through
// the real prompt and drives one bash round-trip; it does not append a raw
// user/message from before(), which could precede the host's protected
// system/message surface and make the stored session unreplayable.
//
// This repair round recomputes the lambda scaling of the post-warm-up surprise
// threshold from first principles. The previous check's lambda fixture was
// self-contradictory: its third tile scored 0.735 while the warm-up mean was
// 30.8, so both lambda=0 and lambda=1e9 decayed and the memories matched. The
// previous clip assertion also compared a gated update with a 0.5*forget
// baseline while warm-up used forget=0.999, and inspected W1, which does not
// move when GELU is inactive for large inputs. Both cases are replaced by
// independently satisfiable fixtures below.

const EPS = 1e-12

// ---------------------------------------------------------------------------
// deterministic fixtures and independent reference math
// ---------------------------------------------------------------------------

function vec(seed, dim, scale) {
  let s = seed >>> 0
  const out = new Array(dim)
  for (let i = 0; i < dim; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    out[i] = ((s / 4294967296) * 2 - 1) * scale
  }
  return out
}

function minMax(values) {
  let mn = Infinity
  let mx = -Infinity
  for (const v of values) {
    if (v < mn) mn = v
    if (v > mx) mx = v
  }
  const span = mx - mn + EPS
  return values.map((v) => (v - mn) / span)
}

function stats(scores) {
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length
  const variance = scores.reduce((a, b) => a + (b - mean) * (b - mean), 0) / scores.length
  return { mean, std: Math.sqrt(variance) }
}

function maxDiff(a, b) {
  let m = 0
  for (let i = 0; i < a.length; i += 1) m = Math.max(m, Math.abs(a[i] - b[i]))
  return m
}

function close(a, b, tol = 1e-9) {
  return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b))
}

const fmt = (v) => (Number.isFinite(v) ? v.toFixed(6) : String(v))

// Distance NMS keeps a point only when it is at least rho from every already
// kept point; ties are ordered by score and then by the caller's tile index.
function referenceNms(points, rho) {
  const sorted = points
    .map((p, idx) => ({ x: p.x, y: p.y, score: p.score, idx }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
  const kept = []
  for (const p of sorted) {
    let far = true
    for (const k of kept) {
      if (Math.hypot(p.x - k.x, p.y - k.y) < rho) {
        far = false
        break
      }
    }
    if (far) kept.push(p)
  }
  return kept
}

const PIPELINE = {
  dim: 6,
  hidden: 5,
  lr: 0.02,
  gradClip: 5.0,
  forget: 0.999,
  warmup: 2,
  lambda: 0,
  huberDelta: 1e6,
  alpha: 0.5,
  k0: 4,
  poolMin: 3,
  rmax: 1,
  topT: 2,
  vmax: 15,
}

// Eight low-magnification tiles along a line. Background tiles are closer than
// the morphology spacing; the listed outliers carry the only decisive
// morphology. PLIP rises with x, so fusion alpha controls the first target.
function makeSlide(outliers, seedBase, question) {
  const n = 8
  const coords = Array.from({ length: n }, (_, i) => ({ x: i * 3000, y: 0 }))
  const features = Array.from({ length: n }, (_, i) =>
    vec(seedBase + i, PIPELINE.dim, outliers.includes(i) ? 60 : 0.02),
  )
  const plip = Array.from({ length: n }, (_, i) => (i - 3.5) / 7)
  const high = {}
  for (let i = 0; i < n; i += 1) {
    high[i] = [
      vec(seedBase + 100 + i, PIPELINE.dim, 0.5),
      vec(seedBase + 200 + i, PIPELINE.dim, 2),
      vec(seedBase + 300 + i, PIPELINE.dim, 0.1),
    ]
  }
  return {
    high,
    plip,
    input: {
      question,
      lowFeatures: features,
      lowCoords: coords,
      plipScores: plip,
      highFeaturesByTarget: high,
    },
  }
}

function sortedTop(values, take) {
  return values
    .map((v, i) => ({ v, i }))
    .sort((a, b) => b.v - a.v || a.i - b.i)
    .slice(0, Math.max(0, Math.min(take, values.length)))
}

function coreOf(out) {
  const target = out.targets[0]
  const evidence = (target && out.evidence.find((e) => e.target.idx === target.idx)) || out.evidence[0]
  const patch = evidence && evidence.patches[0]
  return {
    candidates: out.pool.length,
    firstTarget: fmt(target.x) + ',' + fmt(target.y),
    firstPatch: patch ? patch.index : 'none',
    mean: fmt(out.summary.mean),
    std: fmt(out.summary.std),
    fraction: fmt(out.summary.highSurpriseFraction),
  }
}

function briefOf(out, marker) {
  const c = coreOf(out)
  return (
    marker +
    ' slide-mean=' + c.mean +
    '; slide-std=' + c.std +
    '; high-surprise-fraction=' + c.fraction +
    '; candidates=' + c.candidates +
    '; firstTarget=' + c.firstTarget +
    '; firstPatch=' + c.firstPatch
  )
}

function answerOf(out) {
  const c = coreOf(out)
  return 'firstTarget=' + c.firstTarget + '; candidates=' + c.candidates + '; firstPatch=' + c.firstPatch
}

// ---------------------------------------------------------------------------
// message helpers (only model-visible text blocks count)
// ---------------------------------------------------------------------------

function textBlocks(content) {
  if (!Array.isArray(content)) return []
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text)
}

function textOfValue(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textOfValue).join(' ')
  if (!value || typeof value !== 'object') return ''
  const own = []
  if (typeof value.text === 'string') own.push(value.text)
  if (value.content !== undefined) own.push(textOfValue(value.content))
  if (value.message !== undefined) own.push(textOfValue(value.message))
  return own.join(' ')
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((m) => textBlocks(m && m.content).join('\n')).join('\n')
}

function assistantText(events) {
  return events
    .filter((e) => e.type === 'assistant/message')
    .map((e) => textOfValue(e.data && e.data.message && e.data.message.content))
    .join('\n')
}

function countOf(haystack, needle) {
  return haystack.split(needle).length - 1
}

// ---------------------------------------------------------------------------
// shared assertions
// ---------------------------------------------------------------------------

function assertServiceShape(svc, assert) {
  assert.ok(svc && typeof svc === 'object', 'the plugin must register the navigation service object')
  assert.equal(typeof svc.name, 'string')
  for (const method of [
    'scanTiles',
    'routeBudget',
    'distanceNms',
    'thresholdField',
    'minMaxNormalize',
    'fuseScores',
    'selectTargets',
    'localReadout',
    'navigationSummary',
    'runPipeline',
  ]) {
    assert.equal(typeof svc[method], 'function', 'service must expose ' + method)
  }
}

// Recompute the search-readout contract from the service's own scores and
// pool, independently of its fusion and selection code.
function assertSearchReadout(out, plip, assert) {
  assert.equal(out.stage, 'complete')
  assert.ok(out.pool.length >= 2, 'fixture must yield at least two ROI candidates')
  const rho = out.budget.rho
  for (let i = 0; i < out.pool.length; i += 1) {
    for (let j = i + 1; j < out.pool.length; j += 1) {
      assert.ok(
        Math.hypot(out.pool[i].x - out.pool[j].x, out.pool[i].y - out.pool[j].y) >= rho - 1e-9,
        'kept ROI centers must be at least rho apart',
      )
    }
  }
  const poolIdx = out.pool.map((p) => p.idx)
  assert.equal(new Set(poolIdx).size, poolIdx.length, 'pool must not repeat a tile')
  for (let i = 1; i < out.pool.length; i += 1) {
    assert.ok(out.pool[i - 1].score >= out.pool[i].score, 'NMS pool must be ordered by surprise')
  }

  const surpriseN = minMax(out.pool.map((p) => p.score))
  const plipN = minMax(out.pool.map((p) => plip[p.idx]))
  const fused = out.pool.map((_, i) => 0.5 * surpriseN[i] + 0.5 * plipN[i])
  const expected = sortedTop(fused, out.budget.ksearch)
  assert.equal(out.budget.ksearch, 6, 'morphology question must request K0 + 2 candidates')
  assert.equal(out.targets.length, expected.length)
  for (let j = 0; j < expected.length; j += 1) {
    const poolIndex = expected[j].i
    const target = out.targets[j]
    assert.equal(target.idx, out.pool[poolIndex].idx)
    assert.equal(target.poolIndex, poolIndex)
    assert.ok(close(target.fused, expected[j].v, 1e-9), 'fused score must be alpha*PLIPhat + (1-alpha)*surpriseHat')
    assert.equal(target.score, out.pool[poolIndex].score)
    assert.equal(target.x, out.pool[poolIndex].x)
    assert.equal(target.y, out.pool[poolIndex].y)
  }
  assert.equal(out.evidence.length, out.targets.length, 'each target must receive a readout')
  for (const ev of out.evidence) {
    assert.ok(out.targets.some((t) => t.idx === ev.target.idx), 'readout must reference an emitted target')
  }
}

function assertSummary(out, assert) {
  const s = stats(out.scores)
  assert.ok(close(out.summary.mean, s.mean), 'summary mean must aggregate the full surprise field')
  assert.ok(close(out.summary.std, s.std), 'summary std must aggregate the full surprise field')
  const high = out.scores.filter((v) => v > s.mean + s.std).length / out.scores.length
  assert.ok(close(out.summary.highSurpriseFraction, high, 1e-12), 'fraction must count scores above mean + std')
  assert.equal(out.summary.candidateCount, out.pool.length, 'candidate count must be the surviving pool size')
}

// ---------------------------------------------------------------------------
// runtime check: installed service behavior in a native profile
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, helpers) {
  assert.equal(helpers.role, 'orchestration', 'entry must be declared as an orchestration plugin')
  assert.match(helpers.entryId, /^dsh-plugin:user\/added\/[0-9a-f]{16,}$/)

  const svc = ctx.reflect.get('pathnavigateScanSearchReadout')
  assertServiceShape(svc, assert)

  // 1. Question routing budgets: morphology K0+2 / max(dmin,4096), clinical
  //    K0+3 / max(dmin,20480), other K0 / max(dmin,0.08*diag); Kpool =
  //    max(poolMin, ceil(ksearch*rmax)).
  const morphQ = 'What is the nuclear grade and mitotic count in this ductal carcinoma?'
  const clinicalQ = 'What is the HER2 receptor status and molecular subtype?'
  const otherQ = 'Describe the overall appearance of the slide.'
  const morph = svc.routeBudget(morphQ)
  assert.equal(morph.kind, 'morphology')
  assert.equal(morph.ksearch, 12)
  assert.equal(morph.rho, 4096)
  const clinical = svc.routeBudget(clinicalQ)
  assert.equal(clinical.kind, 'clinical')
  assert.equal(clinical.ksearch, 13)
  assert.equal(clinical.rho, 20480)
  const other = svc.routeBudget(otherQ, { diag: 100000 })
  assert.equal(other.kind, 'other')
  assert.equal(other.ksearch, 10)
  assert.equal(other.rho, 8000)
  assert.equal(svc.routeBudget(otherQ, { diag: 100000, dmin: 6000 }).rho, 8000)
  assert.equal(svc.routeBudget(otherQ, { diag: 100000, dmin: 9000 }).rho, 9000)
  assert.equal(svc.routeBudget(morphQ, { k0: 4, poolMin: 3, rmax: 2 }).ksearch, 6)
  assert.equal(svc.routeBudget(morphQ, { k0: 4, poolMin: 3, rmax: 2 }).kpool, 12)
  assert.throws(() => svc.routeBudget(otherQ), (e) => e instanceof RangeError, 'other route needs diag or dmin')
  assert.throws(() => svc.routeBudget(42), (e) => e instanceof TypeError)

  // 2. Threshold gate and distance NMS, including the exact-rho boundary.
  assert.deepEqual(svc.thresholdField([1, 2, 3], 2), [2], 'gate must be strict >')
  const field = [
    { x: 0, y: 0, score: 5 },
    { x: 1600, y: 1200, score: 4.5 },
    { x: 6000, y: 0, score: 4 },
    { x: 7000, y: 0, score: 3.5 },
    { x: 15000, y: 0, score: 3 },
    { x: 1000, y: 0, score: 2.5 },
  ]
  const kept = svc.distanceNms(field, 4096)
  assert.deepEqual(kept.map((p) => p.idx), referenceNms(field, 4096).map((p) => p.idx))
  assert.deepEqual(kept.map((p) => p.score), [5, 4, 3])
  assert.equal(svc.distanceNms([{ x: 0, y: 0, score: 2 }, { x: 4096, y: 0, score: 1 }], 4096).length, 2)
  assert.equal(svc.distanceNms([{ x: 0, y: 0, score: 2 }, { x: 4095.5, y: 0, score: 1 }], 4096).length, 1)
  assert.equal(svc.distanceNms(field, 20480).length, 1)
  assert.throws(() => svc.distanceNms([], -1), (e) => e instanceof RangeError)

  // 3. Shared online memory: pre-update gradient surprise, warm-up updates,
  //    lambda scaling of the post-warm-up threshold, multiplicative decay and
  //    clipped SGD.
  const dim = 4
  const hidden = 3
  const a = vec(11, dim, 0.02)
  const big = vec(22, dim, 60)
  const memCfg = { dim, hidden, lr: 0.05, gradClip: 5, forget: 0.999, warmup: 1, lambda: 1, huberDelta: 1e6 }
  const init = svc.scanTiles([a], { ...memCfg, lr: 0 })
  const initAgain = svc.scanTiles([a], { ...memCfg, lr: 0 })
  assert.deepEqual(init.scores, initAgain.scores)
  assert.deepEqual(Array.from(init.memory.W1), Array.from(initAgain.memory.W1), 'same input must give the same memory')
  const warm = svc.scanTiles([a], memCfg)
  assert.ok(maxDiff(Array.from(warm.memory.W1), Array.from(init.memory.W1)) > 1e-6, 'warm-up tiles must be updated')

  // Identical tiles after the warm-up window stay at or below the threshold,
  // so the only state change is the documented multiplicative decay.
  const pair = svc.scanTiles([a, a], { ...memCfg, lr: 0, forget: 0.5 })
  assert.equal(pair.scores[1], pair.scores[0], 'surprise must be measured before the current tile update')
  for (const key of ['W1', 'b1', 'W2', 'b2']) {
    const expected = Array.from(init.memory[key]).map((v) => 0.5 * v)
    assert.ok(maxDiff(Array.from(pair.memory[key]), expected) < 1e-12, 'non-surprising tile must only decay memory (' + key + ')')
  }

  // Lambda must scale the standard deviation of the *warm-up* score field. The
  // fixture is chosen so the post-warm-up tile lies strictly between mu_w and
  // mu_w + sigma_w: with lambda=0 it is surprising (gate, lr=0 so no movement),
  // with lambda=1 it decays. A mean-only threshold would gate in both cases.
  const A = vec(10, dim, 0.02)
  const B = vec(20, dim, 1)
  const C = vec(30, dim, 0.5)
  const lamCfg = { dim, hidden, lr: 0, gradClip: 5, forget: 0.5, warmup: 2, lambda: 0, huberDelta: 1e6 }
  const warmOnly = svc.scanTiles([A, B], lamCfg)
  const s0 = warmOnly.scores[0]
  const s1 = warmOnly.scores[1]
  const muW = (s0 + s1) / 2
  const sigmaW = Math.sqrt(((s0 - muW) ** 2 + (s1 - muW) ** 2) / 2)
  assert.ok(sigmaW > 1e-6, 'warm-up scores must have a positive spread for this fixture')
  const lamZero = svc.scanTiles([A, B, C], lamCfg)
  const lamOne = svc.scanTiles([A, B, C], { ...lamCfg, lambda: 1 })
  const s2 = lamZero.scores[2]
  assert.deepEqual(lamZero.scores, lamOne.scores, 'lambda must not change the reported surprise scores')
  assert.ok(s2 > muW + 1e-6, 'fixture tile must be surprising against the mean-only threshold')
  assert.ok(s2 < muW + sigmaW - 1e-6, 'fixture tile must sit below mu_w + sigma_w')
  const lambdaStar = (s2 - muW) / sigmaW
  assert.ok(lambdaStar > 0 && lambdaStar < 1, 'threshold crossing must be a finite positive lambda')
  // lambda=0: gate, and lr=0 makes the gated step a no-op.
  for (const key of ['W1', 'b1', 'W2', 'b2']) {
    assert.ok(maxDiff(Array.from(lamZero.memory[key]), Array.from(warmOnly.memory[key])) < 1e-15, 'gated tile must take the (lr=0) step, not decay (' + key + ')')
  }
  // lambda=1: the same tile now decays, so every parameter is multiplied by 0.5.
  for (const key of ['W1', 'b1', 'W2', 'b2']) {
    const half = Array.from(warmOnly.memory[key]).map((v) => 0.5 * v)
    assert.ok(maxDiff(Array.from(lamOne.memory[key]), half) < 1e-12, 'lambda=1 must decay the in-between tile (' + key + ')')
  }
  // Bracketing the independently computed crossing lambda flips the decision.
  const below = svc.scanTiles([A, B, C], { ...lamCfg, lambda: 0.5 * lambdaStar })
  const above = svc.scanTiles([A, B, C], { ...lamCfg, lambda: 2 * lambdaStar })
  assert.deepEqual(below.scores, lamZero.scores, 'lambda scaling must not alter surprise')
  assert.deepEqual(above.scores, lamZero.scores, 'lambda scaling must not alter surprise')
  for (const key of ['W1', 'b1', 'W2', 'b2']) {
    assert.ok(maxDiff(Array.from(below.memory[key]), Array.from(warmOnly.memory[key])) < 1e-15, 'lambda below crossing must gate')
    const half = Array.from(warmOnly.memory[key]).map((v) => 0.5 * v)
    assert.ok(maxDiff(Array.from(above.memory[key]), half) < 1e-12, 'lambda above crossing must decay')
  }

  // A surprising high-magnitude tile takes a clipped SGD step, not decay. The
  // step is read from b2 because large inputs put all GELU units in their
  // inactive region, leaving W1/W2 unchanged; the unclipped warm-up is the
  // reference state.
  const surprising = svc.scanTiles([a, big], { ...memCfg, lr: 0.05, forget: 0.5 })
  const clipped = svc.scanTiles([a, big], { ...memCfg, lr: 0.05, forget: 0.5, gradClip: 1e-6 })
  assert.ok(surprising.scores[1] > surprising.scores[0] * 20, 'surprise must be the pre-update gradient norm')
  assert.deepEqual(clipped.scores, surprising.scores, 'clipping must not change the surprise value')
  const decayedB2 = Array.from(warm.memory.b2).map((v) => 0.5 * v)
  assert.ok(maxDiff(Array.from(surprising.memory.b2), decayedB2) > 1e-3, 'surprising tile must update memory, not decay')
  const stepUnclipped = maxDiff(Array.from(surprising.memory.b2), Array.from(warm.memory.b2))
  const stepClipped = maxDiff(Array.from(clipped.memory.b2), Array.from(warm.memory.b2))
  assert.ok(stepUnclipped > 1e-3, 'unclipped surprising update must move memory')
  assert.ok(stepClipped < 1e-6, 'clipped update must respect the clip norm, saw ' + stepClipped)
  assert.ok(stepClipped < stepUnclipped / 1000, 'clip must shrink the update')

  // Surprise depends on the preceding memory, and the scan is deterministic.
  const cfgS = { dim: 6, hidden: 5, lr: 0.05, gradClip: 5, forget: 0.999, warmup: 2, lambda: 1, huberDelta: 1e6 }
  const A6 = vec(31, 6, 0.02)
  const B6 = vec(32, 6, 4)
  const C6 = vec(33, 6, 0.5)
  const abc = svc.scanTiles([A6, B6, C6], cfgS)
  const bac = svc.scanTiles([B6, A6, C6], cfgS)
  assert.ok(Math.abs(abc.scores[0] - bac.scores[1]) > 1e-9, 'surprise must depend on the previous tiles')
  assert.deepEqual(svc.scanTiles([A6, B6, C6], cfgS).scores, abc.scores, 'scan must be deterministic')
  assert.throws(() => svc.scanTiles([[1, 2]], { dim: 3 }), (e) => e instanceof RangeError)
  assert.throws(() => svc.scanTiles([[1, 2, NaN]], { dim: 3 }), (e) => e instanceof TypeError)

  // 4. End-to-end scan-search-readout: threshold/NMS pool, within-pool alpha
  //    fusion, top-k search targets, per-ROI fresh local memory, Vmax cap.
  const slide = makeSlide([2, 5], 100, morphQ)
  const out = svc.runPipeline(slide.input, PIPELINE)
  assertSearchReadout(out, slide.plip, assert)
  assertSummary(out, assert)
  assert.equal(out.budget.kind, 'morphology')
  assert.equal(out.summary.candidateCount, 2)
  assert.deepEqual(out.pool.map((p) => p.idx), [2, 5], 'only the spaced high-surprise outliers survive NMS')

  // Readout: a fresh local memory per ROI, local warm-up
  // min(max(floor(Tw/5),5), |P_h|), Top-T local-surprise patches.
  for (const ev of out.evidence) {
    const localWarmup = Math.min(Math.max(Math.floor(PIPELINE.warmup / 5), 5), slide.high[ev.target.idx].length)
    const local = svc.scanTiles(slide.high[ev.target.idx], { ...PIPELINE, warmup: localWarmup })
    const expected = sortedTop(Array.from(local.scores), PIPELINE.topT).map((s) => ({ index: s.i, score: s.v }))
    assert.deepEqual(
      ev.patches.map((p) => ({ index: p.index, score: p.score })),
      expected,
      'readout must be the Top-T patches of a fresh per-ROI memory',
    )
  }
  const onlyFirst = { 2: slide.high[2] }
  const isolated = svc.runPipeline({ ...slide.input, highFeaturesByTarget: onlyFirst }, PIPELINE)
  const firstEvidence = out.evidence.find((e) => e.target.idx === 2)
  const isolatedEvidence = isolated.evidence.find((e) => e.target.idx === 2)
  assert.deepEqual(isolatedEvidence.patches, firstEvidence.patches, 'a ROI readout must not depend on other ROIs')
  const shared = Array.from({ length: 8 }, () => slide.high[2])
  const duplicate = svc.runPipeline({ ...slide.input, highFeaturesByTarget: shared }, PIPELINE)
  assert.deepEqual(duplicate.evidence[0].patches, duplicate.evidence[1].patches, 'equal ROI features need equal readouts')

  // No high-magnification features: a low-magnification fallback target.
  const fallback = svc.runPipeline({ ...slide.input, highFeaturesByTarget: {} }, PIPELINE)
  assert.equal(fallback.evidence.length, fallback.targets.length)
  for (const ev of fallback.evidence) {
    assert.equal(ev.patches.length, 1)
    assert.equal(ev.patches[0].index, -1)
    assert.equal(ev.patches[0].fallback, true)
    assert.equal(ev.patches[0].score, ev.target.score)
  }

  // Alpha is the fusion switch; fusion happens after within-pool min-max, so a
  // positive affine rescale of PLIP and the NMS pool are invariant.
  const flipped = slide.plip.map((v) => -v)
  const alphaZero = svc.runPipeline({ ...slide.input, plipScores: flipped }, { ...PIPELINE, alpha: 0 })
  const alphaMid = svc.runPipeline({ ...slide.input, plipScores: flipped }, PIPELINE)
  const alphaOneA = svc.runPipeline(slide.input, { ...PIPELINE, alpha: 1 })
  const alphaOneB = svc.runPipeline({ ...slide.input, plipScores: flipped }, { ...PIPELINE, alpha: 1 })
  for (const o of [alphaZero, alphaMid, alphaOneA, alphaOneB]) {
    assert.deepEqual(o.pool.map((p) => p.idx), out.pool.map((p) => p.idx), 'PLIP must not change the NMS pool')
  }
  assert.deepEqual(
    svc
      .runPipeline({ ...slide.input, plipScores: slide.plip.map((v) => 3 * v + 7) }, PIPELINE)
      .targets.map((t) => t.idx)
      .sort(),
    out.targets.map((t) => t.idx).sort(),
    'fusion must be invariant to a positive affine rescale of PLIP',
  )
  assert.deepEqual(alphaZero.targets.map((t) => t.idx).sort(), out.targets.map((t) => t.idx).sort())
  assert.deepEqual(
    alphaZero.targets.map((t) => t.poolIndex),
    sortedTop(minMax(out.pool.map((p) => p.score)), 6).map((s) => s.i),
    'alpha=0 must rank by surprise only',
  )
  assert.deepEqual(
    alphaOneA.targets.map((t) => t.poolIndex),
    sortedTop(minMax(out.pool.map((p) => slide.plip[p.idx])), 6).map((s) => s.i),
    'alpha=1 must rank by PLIP only',
  )
  assert.notEqual(alphaOneA.targets[0].idx, alphaOneB.targets[0].idx, 'alpha=1 must follow PLIP orientation')
  assert.equal(alphaMid.targets.length, 2)

  // Empty pool, boundary errors, and the global Vmax perceptor cap.
  const empty = svc.runPipeline(slide.input, { ...PIPELINE, lambda: 1e9 })
  assert.equal(empty.stage, 'empty-pool')
  assert.deepEqual(empty.pool, [])
  assert.deepEqual(empty.targets, [])
  assert.deepEqual(empty.evidence, [])
  assert.equal(empty.summary.candidateCount, 0)
  const emptyStats = stats(empty.scores)
  const emptyHigh = empty.scores.filter((v) => v > emptyStats.mean + emptyStats.std).length / empty.scores.length
  assert.ok(close(empty.summary.highSurpriseFraction, emptyHigh, 1e-12), 'empty pool still summarizes the surprise field')
  assert.equal(svc.navigationSummary([5], 0).highSurpriseFraction, 0)
  assert.throws(() => svc.runPipeline({ ...slide.input, plipScores: slide.plip.slice(1) }, PIPELINE), (e) => e instanceof RangeError)
  assert.throws(() => svc.runPipeline({ ...slide.input, question: 42 }, PIPELINE), (e) => e instanceof TypeError)
  assert.throws(() => svc.fuseScores([1], [1], 1.5), (e) => e instanceof RangeError)
  assert.throws(() => svc.selectTargets([{ x: 0, y: 0, score: 1, idx: 0 }], [0.5], -1), (e) => e instanceof RangeError)
  const capped = svc.runPipeline(slide.input, { ...PIPELINE, vmax: 3 })
  const patchCount = capped.evidence.reduce((n, ev) => n + ev.patches.length, 0)
  assert.equal(patchCount, 3, 'Vmax=3 must cap the global evidence patch count')
  assert.deepEqual(capped.evidence[0].patches, out.evidence[0].patches, 'the first ROI keeps its Top-T patches')
  assert.deepEqual(capped.evidence[1].patches, [out.evidence[1].patches[0]], 'the second ROI gets the remaining budget')

  return {
    service: svc.name,
    tiles: out.scores.length,
    candidates: out.pool.length,
    targets: out.targets.length,
    evidencePatches: out.evidence.reduce((n, ev) => n + ev.patches.length, 0),
    cappedPatches: patchCount,
    lambdaStar,
  }
}

// ---------------------------------------------------------------------------
// integration check: real Agent turn, service-derived navigation brief and a
// real bash round-trip. The passive service is not an AgentFactory: the native
// Agent loop is retained; the service only supplies the scan/search/readout
// plan that selects the tool command and the expected report values.
// ---------------------------------------------------------------------------

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context')
  assert.equal(role, 'orchestration')
  assert.match(entryId, /^dsh-plugin:user\/added\/[0-9a-f]{16,}$/)
  assert.equal(typeof runTask, 'function', 'host must provide runTask')
  assert.ok(
    ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function',
    'host must expose session replay',
  )

  const svc = ctx.reflect.get('pathnavigateScanSearchReadout')
  assertServiceShape(svc, assert)

  const question = 'What is the nuclear grade and mitotic count in this ductal carcinoma?'

  async function drive(slide, label) {
    const out = svc.runPipeline(slide.input, PIPELINE)
    assert.equal(out.stage, 'complete', label + ': the scan-search-readout pipeline must complete')
    const expected = coreOf(out)
    const marker = 'NAV_BRIEF_R20_' + label
    const brief = briefOf(out, marker)
    const answer = answerOf(out)
    const command = "printf '%s\n' " + shellQuote('NAV_RESULT=' + answer)
    const prompt =
      'Navigation brief from the installed PathNavigate service: ' +
      brief +
      '\nUse only this brief. First call the bash tool exactly once with ' +
      'description "Print the navigation result" and command ' +
      JSON.stringify(command) +
      '. After the tool result, reply on one line exactly as: ' +
      'firstTarget=<x,y>; candidates=<n>; firstPatch=<index>. Use the brief values.'
    let beforeCalls = 0
    let afterCalls = 0
    let sessionId = null
    let visible = ''
    let said = ''

    const result = await runTask({
      prompt,
      responses: [
        { tool: 'bash', arguments: { description: 'Print the navigation result', command } },
        answer,
      ],
      before: async (agent) => {
        beforeCalls += 1
        assert.ok(agent && agent.session, label + ': a real Agent session is required')
        sessionId = agent.session.id ?? (agent.session.header && agent.session.header.id)
        assert.equal(typeof sessionId, 'string', label + ': the real session must have an id')
        const again = svc.runPipeline(slide.input, PIPELINE)
        assert.deepEqual(
          coreOf(again),
          expected,
          label + ': the service must be deterministic inside the real turn',
        )
        assert.equal(
          typeof ctx.tools.definitions,
          'function',
          label + ': the host must expose real tool definitions',
        )
        const definitions = await ctx.tools.definitions(agent)
        const bash = Array.isArray(definitions)
          ? definitions.find((d) => d && d.name === 'bash')
          : undefined
        assert.ok(bash, label + ': the native bash tool must be available')
        const params =
          typeof bash.parameters === 'string' ? JSON.parse(bash.parameters) : bash.parameters
        assert.equal(params && params.type, 'object', label + ': bash must declare an object schema')
        assert.ok(
          params.properties && params.properties.description,
          label + ': bash.description is required',
        )
        assert.ok(
          params.properties && params.properties.command,
          label + ': bash.command is required',
        )
        const required = Array.isArray(params.required) ? params.required : bash.required
        assert.ok(Array.isArray(required), label + ': bash schema must list required fields')
        assert.ok(
          required.includes('description') && required.includes('command'),
          label + ': bash schema must require description and command',
        )
      },
      after: async (agent, observation) => {
        afterCalls += 1
        assert.ok(agent && agent.session, label + ': after() must receive the real Agent')
        const requests = observation.requests
        const events = observation.events
        assert.ok(
          Array.isArray(requests) && requests.length >= 2,
          label + ': the tool round-trip must reach the model at least twice',
        )
        assert.ok(Array.isArray(events) && events.length > 0, label + ': the turn must report real events')

        visible = requestText(requests[0])
        assert.equal(
          countOf(visible, marker),
          1,
          label + ': the brief must reach the first model-visible context exactly once',
        )
        const afterTool = requestText(requests[1])
        for (const fragment of [
          'candidates=' + expected.candidates,
          'firstTarget=' + expected.firstTarget,
          'firstPatch=' + expected.firstPatch,
          'slide-mean=' + expected.mean,
          'slide-std=' + expected.std,
          'high-surprise-fraction=' + expected.fraction,
        ]) {
          assert.ok(visible.includes(fragment), label + ': request must carry ' + fragment)
        }
        assert.ok(
          afterTool.includes('NAV_RESULT=' + answer),
          label + ': the second request must carry the bash result',
        )
        assert.deepEqual(
          coreOf(svc.runPipeline(slide.input, PIPELINE)),
          expected,
          label + ': service state after the turn must match the brief',
        )

        said = assistantText(events)
        assert.ok(
          said.includes('firstTarget=' + expected.firstTarget),
          label + ': assistant event must carry the deterministic answer',
        )
        assert.ok(said.includes('candidates=' + expected.candidates))
        assert.ok(said.includes('firstPatch=' + expected.firstPatch))

        const toolCalls = events.filter((e) => e.type === 'tool/call')
        const call = toolCalls.find((e) => {
          const args = e.data && e.data.arguments
          let parsed = args
          if (typeof args === 'string') {
            try {
              parsed = JSON.parse(args)
            } catch {
              parsed = null
            }
          }
          return e.data && e.data.name === 'bash' && parsed && parsed.command === command
        })
        assert.ok(call, label + ': the real bash call must carry the service-derived command')
        const parsedArgs =
          typeof call.data.arguments === 'string'
            ? JSON.parse(call.data.arguments)
            : call.data.arguments
        assert.equal(
          parsedArgs.description,
          'Print the navigation result',
          label + ': the real bash call must satisfy the required description field',
        )
        const resultEvent = events.find(
          (e) =>
            e.type === 'tool/result' &&
            e.data &&
            (e.data.callId === call.data.callId ||
              (e.data.message &&
                e.data.message.source &&
                e.data.message.source.callId === call.data.callId)),
        )
        assert.ok(resultEvent, label + ': the bash call must produce a tool/result event')
        assert.ok(!resultEvent.data.error, label + ': the bash result must not be an error')
        assert.ok(
          textOfValue(resultEvent.data.message).includes('NAV_RESULT=' + answer),
          label + ': the tool result must carry the printed navigation result',
        )

        const userMessages = events.filter((e) => e.type === 'user/message')
        assert.ok(userMessages.length >= 1, label + ': the real turn must report user input')
        const briefMessages = userMessages.filter((e) =>
          textOfValue(e.data && e.data.content).includes(marker),
        )
        assert.equal(
          briefMessages.length,
          1,
          label + ': exactly one real user message must carry the brief',
        )
        assert.ok(events.some((e) => e.type === 'turn/start'), label + ': the real turn must start')
        assert.ok(events.some((e) => e.type === 'turn/end'), label + ': the real turn must end')
        assert.ok(events.some((e) => e.type === 'step/start'), label + ': the real turn must report steps')
        assert.ok(events.some((e) => e.type === 'step/end'), label + ': the real turn must close steps')
        assert.ok(
          events.some((e) => e.type === 'request/header'),
          label + ': the real turn must report model request headers',
        )
        assert.equal(
          events.filter((e) => e.type === 'step/start').length,
          events.filter((e) => e.type === 'step/end').length,
          label + ': every step must close',
        )
        assert.equal(
          events.filter((e) => e.type === 'turn/start').length,
          events.filter((e) => e.type === 'turn/end').length,
          label + ': every turn must close',
        )

        assert.equal(typeof sessionId, 'string', label + ': the real session id must be captured before the turn')
        const replay = await ctx.sessionQuery.readSession(sessionId)
        assert.ok(
          replay && replay.session && Array.isArray(replay.events),
          label + ': readSession must return a header and raw events',
        )
        assert.equal(
          typeof replay.session.cwd,
          'string',
          label + ': the replayed session must report its real working directory',
        )
        assert.ok(
          replay.events.length >= events.length,
          label + ': replay must cover the turn events',
        )
        const replayTypes = replay.events.map((e) => e.type)
        for (const type of ['turn/start', 'tool/call', 'tool/result', 'turn/end']) {
          assert.ok(replayTypes.includes(type), label + ': replay must contain ' + type)
        }
        const replayBriefs = replay.events.filter(
          (e) =>
            e.type === 'user/message' &&
            textOfValue(e.data && e.data.content).includes(marker),
        )
        assert.equal(
          replayBriefs.length,
          1,
          label + ': replay must contain exactly one brief-bearing user message',
        )
      },
    })
    assert.ok(
      result && Array.isArray(result.requests) && Array.isArray(result.events),
      label + ': runTask must report raw requests and events',
    )
    assert.equal(beforeCalls, 1)
    assert.equal(afterCalls, 1)
    assert.ok(visible.includes('candidates=' + expected.candidates))
    assert.ok(said.includes('firstTarget=' + expected.firstTarget))
    return { out, expected, brief, command, answer }
  }

  const slide1 = makeSlide([2, 5], 100, question)
  const first = await drive(slide1, 'run1')
  assert.equal(first.expected.candidates, 2, 'first slide must yield two spaced candidates')

  const slide2 = makeSlide([0, 3, 6], 505, question)
  const second = await drive(slide2, 'run2')
  assert.equal(second.expected.candidates, 3, 'second slide must yield three spaced candidates')
  assert.deepEqual(
    second.out.pool.map((p) => p.idx),
    [0, 6, 3],
    'second slide must keep the three spaced high-surprise tiles',
  )
  assert.notEqual(
    second.expected.firstTarget,
    first.expected.firstTarget,
    'a different slide must produce a different first target',
  )
  assert.notEqual(
    second.command,
    first.command,
    'a different slide must produce a different tool command',
  )

  return {
    tasks: 2,
    candidates: [first.expected.candidates, second.expected.candidates],
    firstTargets: [first.expected.firstTarget, second.expected.firstTarget],
    commands: [first.command, second.command],
    answers: [first.answer, second.answer],
  }
}