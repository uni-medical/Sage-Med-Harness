// LOCKED: false
// LOCKED: false
/**
 * EVADE selective-prediction orchestration entry.
 *
 * The module keeps the paper's mechanism (Eq. 1-7) as pure, testable functions
 * and additionally drives real DSH turns as an orchestration extension:
 *
 *  - the full-image answer is elicited as `{"answer","confidence"}` through the
 *    runtime-context protocol the orchestrator contributes;
 *  - `decide()` gates the branch: a fast commit ends the turn, an uncertain
 *    answer triggers a real ROI request, then a real zoomed-view request, and a
 *    disagreement triggers a real reconciliation request;
 *  - every branch terminates by appending the committed answer (or an explicit
 *    abstention) as the turn's final assistant message, so no raw protocol
 *    payload and no extra model request survive the decision.
 *
 * No AgentFactory is replaced: the native agent loop still owns turns, model
 * requests, tools and session lifecycle. The orchestrator only reacts to its
 * real events (`session/event`, `agent/turn-stopping`) and queues the next
 * stage through `agent.followup` / a terminating assistant message.
 */
import { randomUUID } from 'node:crypto';

const NAME = 'evade-selective-orchestrator';
const SERVICE = 'evadeSelectiveOrchestrator';
const ABSTAIN = null;
const CONTEXT_NAME = 'evade:selective-prediction-protocol';
const CONTEXT_ORDER = 150;

function clamp01(v) {
  if (typeof v !== 'number' || Number.isNaN(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

// Eq.(1): geometric mean of answer-token probabilities.
export function sequenceConfidence(tokenProbs) {
  if (!Array.isArray(tokenProbs) || tokenProbs.length === 0) {
    throw new TypeError('tokenProbs must be a non-empty array');
  }
  let logSum = 0;
  for (const p of tokenProbs) {
    assertFiniteNumber(p, 'token probability');
    if (p <= 0 || p > 1) {
      throw new RangeError('token probability must be in (0, 1]');
    }
    logSum += Math.log(p);
  }
  return Math.exp(logSum / tokenProbs.length);
}

// Eq.(2): fused confidence.
export function fuseConfidence(verbalized, sequence, lambda) {
  assertFiniteNumber(verbalized, 'verbalized confidence');
  assertFiniteNumber(sequence, 'sequence confidence');
  assertFiniteNumber(lambda, 'lambda');
  if (lambda < 0 || lambda > 1) {
    throw new RangeError('lambda must be in [0, 1]');
  }
  return clamp01(lambda * clamp01(verbalized) + (1 - lambda) * clamp01(sequence));
}

// Eq.(4): validate/project a proposed box, fall back to centre window.
export function resolveRegion(box, imageWidth, imageHeight, minArea, centreFraction) {
  assertFiniteNumber(imageWidth, 'imageWidth');
  assertFiniteNumber(imageHeight, 'imageHeight');
  if (imageWidth <= 0 || imageHeight <= 0) {
    throw new RangeError('image dimensions must be positive');
  }
  const minA = typeof minArea === 'number' && minArea >= 0 ? minArea : 0;
  const gamma = typeof centreFraction === 'number' && centreFraction > 0 && centreFraction <= 1
    ? centreFraction
    : 0.5;

  const centre = () => {
    const w = imageWidth * gamma;
    const h = imageHeight * gamma;
    return {
      x1: (imageWidth - w) / 2,
      y1: (imageHeight - h) / 2,
      x2: (imageWidth + w) / 2,
      y2: (imageHeight + h) / 2,
      source: 'centre',
    };
  };

  if (!box || typeof box !== 'object') return centre();
  const { x1, y1, x2, y2 } = box;
  for (const [v, label] of [[x1, 'x1'], [y1, 'y1'], [x2, 'y2'], [y2, 'y2']]) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return centre();
  }
  const px1 = Math.max(0, Math.min(imageWidth, Math.min(x1, x2)));
  const px2 = Math.max(0, Math.min(imageWidth, Math.max(x1, x2)));
  const py1 = Math.max(0, Math.min(imageHeight, Math.min(y1, y2)));
  const py2 = Math.max(0, Math.min(imageHeight, Math.max(y1, y2)));
  const area = (px2 - px1) * (py2 - py1);
  if (!(area > 0) || area < minA) return centre();
  return { x1: px1, y1: py1, x2: px2, y2: py2, source: 'proposed' };
}

// Eq.(5): pad box by fraction p, crop, upscale to S >= max(H, W).
export function zoomViewParams(region, imageWidth, imageHeight, padFraction, targetSize) {
  assertFiniteNumber(imageWidth, 'imageWidth');
  assertFiniteNumber(imageHeight, 'imageHeight');
  if (!region || typeof region !== 'object') {
    throw new TypeError('region is required');
  }
  const p = typeof padFraction === 'number' && padFraction >= 0 ? padFraction : 0;
  const w = region.x2 - region.x1;
  const h = region.y2 - region.y1;
  if (!(w > 0) || !(h > 0)) {
    throw new RangeError('region must have positive extent');
  }
  const padX = w * p;
  const padY = h * p;
  const cx1 = Math.max(0, region.x1 - padX);
  const cy1 = Math.max(0, region.y1 - padY);
  const cx2 = Math.min(imageWidth, region.x2 + padX);
  const cy2 = Math.min(imageHeight, region.y2 + padY);
  const cropW = cx2 - cx1;
  const cropH = cy2 - cy1;
  const minSize = Math.max(imageWidth, imageHeight);
  const S = typeof targetSize === 'number' && targetSize >= minSize ? targetSize : minSize;
  return {
    crop: { x1: cx1, y1: cy1, x2: cx2, y2: cy2 },
    scaleX: S / cropW,
    scaleY: S / cropH,
    outputSize: S,
  };
}

const POLARITY = new Map([
  ['yes', 'yes'], ['no', 'no'], ['present', 'yes'], ['absent', 'no'],
  ['positive', 'yes'], ['negative', 'no'], ['true', 'yes'], ['false', 'no'],
]);
const ARTICLES = new Set(['a', 'an', 'the']);

export function normaliseAnswer(answer) {
  if (typeof answer !== 'string') {
    throw new TypeError('answer must be a string');
  }
  const tokens = answer
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0 && !ARTICLES.has(t));
  return tokens.map((t) => POLARITY.get(t) ?? t);
}

export function tokenF1(a, b) {
  const ta = normaliseAnswer(a);
  const tb = normaliseAnswer(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const counts = new Map();
  for (const t of ta) counts.set(t, (counts.get(t) ?? 0) + 1);
  let overlap = 0;
  for (const t of tb) {
    const c = counts.get(t) ?? 0;
    if (c > 0) {
      overlap += 1;
      counts.set(t, c - 1);
    }
  }
  if (overlap === 0) return 0;
  const precision = overlap / tb.length;
  const recall = overlap / ta.length;
  return (2 * precision * recall) / (precision + recall);
}

export function agree(a0, a1, { closed = true, f1Threshold = 0.5 } = {}) {
  if (closed) {
    const n0 = normaliseAnswer(a0).join(' ');
    const n1 = normaliseAnswer(a1).join(' ');
    return n0.length > 0 && n0 === n1;
  }
  return tokenF1(a0, a1) >= f1Threshold;
}

// Eq.(6): full decision policy.
export function decide({
  fullAnswer,
  fullConfidence,
  zoomAnswer = null,
  zoomConfidence = null,
  reconciledAnswer = null,
  reconciledConfidence = null,
  tauHigh,
  tauCommit,
  closed = true,
  f1Threshold = 0.5,
}) {
  assertFiniteNumber(tauHigh, 'tauHigh');
  assertFiniteNumber(tauCommit, 'tauCommit');
  assertFiniteNumber(fullConfidence, 'fullConfidence');
  if (typeof fullAnswer !== 'string') {
    throw new TypeError('fullAnswer must be a string');
  }
  if (fullConfidence >= tauHigh) {
    return { action: 'commit', answer: fullAnswer, confidence: fullConfidence, stage: 'fast' };
  }
  if (zoomAnswer === null || zoomConfidence === null) {
    return { action: 'abstain', answer: ABSTAIN, confidence: null, stage: 'no-zoom' };
  }
  assertFiniteNumber(zoomConfidence, 'zoomConfidence');
  const g = Math.max(fullConfidence, zoomConfidence);
  if (agree(fullAnswer, zoomAnswer, { closed, f1Threshold })) {
    if (g >= tauCommit) {
      return { action: 'commit', answer: zoomAnswer, confidence: g, stage: 'verified' };
    }
    return { action: 'abstain', answer: ABSTAIN, confidence: g, stage: 'weak-agreement' };
  }
  if (reconciledAnswer !== null && reconciledConfidence !== null) {
    assertFiniteNumber(reconciledConfidence, 'reconciledConfidence');
    if (reconciledConfidence >= tauCommit) {
      return { action: 'commit', answer: reconciledAnswer, confidence: reconciledConfidence, stage: 'reconciled' };
    }
  }
  return { action: 'abstain', answer: ABSTAIN, confidence: null, stage: 'unresolved' };
}

// Risk-coverage curve and AURC over committed predictions.
export function riskCoverage(predictions) {
  if (!Array.isArray(predictions) || predictions.length === 0) {
    throw new TypeError('predictions must be a non-empty array');
  }
  const sorted = predictions
    .map((p) => {
      assertFiniteNumber(p.confidence, 'confidence');
      if (typeof p.correct !== 'boolean') {
        throw new TypeError('correct must be boolean');
      }
      return p;
    })
    .sort((a, b) => b.confidence - a.confidence);
  const n = sorted.length;
  const points = [];
  let errors = 0;
  for (let i = 0; i < n; i += 1) {
    if (!sorted[i].correct) errors += 1;
    const coverage = (i + 1) / n;
    points.push({ coverage, risk: errors / (i + 1) });
  }
  return points;
}

export function aurc(predictions) {
  const points = riskCoverage(predictions);
  let area = 0;
  let prevCov = 0;
  for (const pt of points) {
    area += pt.risk * (pt.coverage - prevCov);
    prevCov = pt.coverage;
  }
  return area;
}

// Grid search over (tauHigh, tauCommit, lambda) minimising AURC on development data.
export function tuneThresholds(devItems, grid) {
  if (!Array.isArray(devItems) || devItems.length === 0) {
    throw new TypeError('devItems must be a non-empty array');
  }
  const tauHighs = grid?.tauHigh ?? [0.5, 0.6, 0.7, 0.8, 0.9];
  const tauCommits = grid?.tauCommit ?? [0.5, 0.6, 0.7, 0.8, 0.9];
  const lambdas = grid?.lambda ?? [0, 0.25, 0.5, 0.75, 1];
  let best = null;
  for (const lambda of lambdas) {
    for (const tauHigh of tauHighs) {
      for (const tauCommit of tauCommits) {
        const preds = [];
        for (const item of devItems) {
          const c0 = fuseConfidence(item.verbalized0, item.sequence0, lambda);
          const c1 = item.sequence1 === undefined
            ? null
            : fuseConfidence(item.verbalized1, item.sequence1, lambda);
          const decision = decide({
            fullAnswer: item.answer0,
            fullConfidence: c0,
            zoomAnswer: item.answer1 ?? null,
            zoomConfidence: c1,
            reconciledAnswer: item.answer2 ?? null,
            reconciledConfidence: item.sequence2 === undefined
              ? null
              : fuseConfidence(item.verbalized2, item.sequence2, lambda),
            tauHigh,
            tauCommit,
            closed: item.closed !== false,
            f1Threshold: item.f1Threshold ?? 0.5,
          });
          if (decision.action === 'commit') {
            preds.push({ confidence: decision.confidence, correct: decision.answer === item.gold });
          }
        }
        if (preds.length === 0) continue;
        const score = aurc(preds);
        if (best === null || score < best.aurc) {
          best = { lambda, tauHigh, tauCommit, aurc: score, coverage: preds.length / devItems.length };
        }
      }
    }
  }
  if (best === null) {
    throw new Error('no feasible threshold configuration produced any committed prediction');
  }
  return best;
}

/* ------------------------------------------------------------------------- *
 * Protocol parsing for real turns.
 * ------------------------------------------------------------------------- */

function textOfMessage(message) {
  if (!message || !Array.isArray(message.content)) return '';
  const parts = [];
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function parseJsonObject(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

/** Answer-stage protocol: `{"answer":"<string>","confidence":<0..1>}`. */
export function parseAnswerProtocol(text) {
  const obj = parseJsonObject(text);
  if (!obj) return null;
  const { answer, confidence } = obj;
  if (typeof answer !== 'string' || answer.trim().length === 0) return null;
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) return null;
  if (confidence < 0 || confidence > 1) return null;
  return { answer: answer.trim(), confidence };
}

/** ROI-stage protocol: `{"region":[x1,y1,x2,y2]}`. */
export function parseRegionProtocol(text) {
  const obj = parseJsonObject(text);
  if (!obj || !Array.isArray(obj.region) || obj.region.length !== 4) return null;
  const [x1, y1, x2, y2] = obj.region;
  for (const v of [x1, y1, x2, y2]) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  }
  return { x1, y1, x2, y2 };
}

const pct = (value) => (Math.round(value * 100) / 100).toFixed(2);
const box = (region) => `(${region.x1},${region.y1})-(${region.x2},${region.y2})`;

function answerHint(question) {
  const q = question.length > 0 ? question : 'the diagnostic question';
  return `Question under verification: ${q}`;
}

const ANSWER_PROTOCOL = 'Reply with exactly one JSON object: {"answer":"yes" or "no","confidence":<number 0..1>}.';
const REGION_PROTOCOL = 'Reply with exactly one JSON object: {"region":[x1,y1,x2,y2]} holding the diagnostic region in full-image pixel coordinates.';

/** Model-visible context for the current stage (contributed through systemPrompt.context). */
export function renderStageContext(stage, state) {
  const question = String(state.question ?? '');
  if (stage === 0) {
    return `EVADE selective prediction, full-image stage. ${answerHint(question)} ${ANSWER_PROTOCOL}`;
  }
  if (stage === 1) {
    return `EVADE selective prediction, localisation stage. ${answerHint(question)} The full-image answer "${state.fullAnswer}" (confidence ${pct(state.fullConfidence)}) did not clear the fast-commit threshold, so the diagnostic region is requested next. ${REGION_PROTOCOL}`;
  }
  if (stage === 2) {
    const z = state.zoom;
    return `EVADE selective prediction, zoomed-view stage. ${answerHint(question)} Crop ${box(z.crop)} (10% padding around ROI ${box(state.region)}) upscaled to ${z.outputSize}x${z.outputSize} (S = max(H, W)). Answer the original question from this zoomed view. ${ANSWER_PROTOCOL}`;
  }
  return `EVADE selective prediction, reconciliation stage. ${answerHint(question)} The full-image answer was "${state.fullAnswer}" (confidence ${pct(state.fullConfidence)}) and the zoomed-view answer was "${state.zoomAnswer}" (confidence ${pct(state.zoomConfidence)}); the two views disagree. Reconcile them. ${ANSWER_PROTOCOL}`;
}

function renderRegionPrompt(state) {
  return [
    `EVADE stage 2/4: localise the diagnostic region. ${answerHint(state.question)}`,
    `The full-image answer "${state.fullAnswer}" has confidence ${pct(state.fullConfidence)}, below the fast-commit threshold, so a zoomed re-read is required.`,
    REGION_PROTOCOL,
  ].join(' ');
}

function renderZoomPrompt(state) {
  const z = state.zoom;
  return [
    `EVADE stage 3/4: zoomed view. ${answerHint(state.question)}`,
    `The proposed ROI ${box(state.region)} was padded by ${pct(state.padFraction)} and cropped to ${box(z.crop)}`,
    `then upscaled to ${z.outputSize}x${z.outputSize} (S = max(H, W)); scaleX ${pct(z.scaleX)}, scaleY ${pct(z.scaleY)}.`,
    `Answer the original question from this cropped, upscaled view. ${ANSWER_PROTOCOL}`,
  ].join(' ');
}

function renderReconcilePrompt(state) {
  return [
    `EVADE stage 4/4: reconcile the two views. ${answerHint(state.question)}`,
    `The full-image answer was "${state.fullAnswer}" (confidence ${pct(state.fullConfidence)});`,
    `the zoomed-view answer was "${state.zoomAnswer}" (confidence ${pct(state.zoomConfidence)}).`,
    `Give one reconciled answer for the original question. ${ANSWER_PROTOCOL}`,
  ].join(' ');
}

function commitText(decision) {
  return `EVADE commit (stage ${decision.stage}, confidence ${pct(decision.confidence)}): the committed answer is "${decision.answer}".`;
}

function abstainText(reason, decision) {
  const stage = decision && decision.stage ? decision.stage : reason;
  const detail = decision && typeof decision.confidence === 'number'
    ? ` (max cross-view confidence ${pct(decision.confidence)} stayed below the commit threshold)`
    : '';
  return `⊥ ABSTAIN (EVADE stage ${stage})${detail}: ${reason} Selective prediction declines to answer instead of guessing.`;
}

export const name = NAME;
export const inject = [];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }

  const defaults = {
    lambda: config.lambda ?? 0.5,
    tauHigh: config.tauHigh ?? 0.8,
    tauCommit: config.tauCommit ?? 0.7,
    padFraction: config.padFraction ?? 0.1,
    minArea: config.minArea ?? 0,
    centreFraction: config.centreFraction ?? 0.5,
    f1Threshold: config.f1Threshold ?? 0.5,
  };
  // The image geometry the policy is applied to. Not part of the frozen
  // threshold surface: the caller supplies the image being reviewed.
  const image = {
    width: config.imageWidth ?? 1000,
    height: config.imageHeight ?? 1000,
    targetSize: config.zoomTargetSize ?? null,
  };

  const service = {
    sequenceConfidence,
    fuseConfidence,
    resolveRegion,
    zoomViewParams,
    normaliseAnswer,
    tokenF1,
    agree,
    decide,
    riskCoverage,
    aurc,
    tuneThresholds,
    defaults,
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE, service);
  }

  const drives = new Map();
  const questions = new Map();
  const sessions = new Map();
  const assistantByTurn = new Map();
  const turnSteps = new Map();

  const warn = (error) => {
    try {
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(`${NAME}: ${String(error && error.message ? error.message : error)}`);
      }
    } catch {
      // Logging must never break a turn.
    }
  };

  function driveFor(agentId) {
    return drives.get(agentId);
  }

  function stateView(drive) {
    return {
      question: drive.question,
      fullAnswer: drive.full.answer,
      fullConfidence: drive.full.confidence,
      region: drive.region,
      zoom: drive.zoomView,
      zoomAnswer: drive.zoomAnswer ? drive.zoomAnswer.answer : null,
      zoomConfidence: drive.zoomAnswer ? drive.zoomAnswer.confidence : null,
      padFraction: defaults.padFraction,
    };
  }

  function stageOf(drive) {
    return drive.stage;
  }

  function contextTextFor(agentId) {
    const drive = agentId === undefined ? undefined : driveFor(agentId);
    if (!drive) {
      const question = agentId === undefined ? undefined : questions.get(agentId);
      if (typeof question !== 'string' || question.length === 0) return '';
      return renderStageContext(0, { question });
    }
    return renderStageContext(stageOf(drive), stateView(drive));
  }

  function registerContext() {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['systemPrompt'], (scope) => {
        const prompt = scope.systemPrompt;
        if (!prompt || typeof prompt.context !== 'function') return;
        prompt.context({
          name: CONTEXT_NAME,
          order: CONTEXT_ORDER,
          required: true,
          interpolate: false,
          text: (assembly) => {
            try {
              const agent = assembly && assembly.agent;
              const agentId = agent && typeof agent.id === 'string' ? agent.id : undefined;
              return contextTextFor(agentId);
            } catch (error) {
              warn(error);
              return '';
            }
          },
        });
      });
      return;
    }
    if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
      ctx.systemPrompt.context({
        name: CONTEXT_NAME,
        order: CONTEXT_ORDER,
        required: true,
        interpolate: false,
        text: (assembly) => {
          const agent = assembly && assembly.agent;
          return contextTextFor(agent && typeof agent.id === 'string' ? agent.id : undefined);
        },
      });
    }
  }

  // The verdict is a real assistant message, so it must live in an open turn
  // and step. The model's last step is already closed when the turn stops, so
  // the orchestrator opens the next step of the same turn, writes the verdict,
  // and closes it; `turn/end` then still leaves no open step.
  function appendFinal(session, agentId, turn, text) {
    if (!session || typeof session.append !== 'function') {
      throw new TypeError('session with append() is required to write the orchestrator verdict');
    }
    const step = (turnSteps.get(`${agentId}:${turn}`) ?? 0) + 1;
    session.append('step/start', { turn, step });
    session.append('assistant/message', {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'evade-orchestrator', model: 'selective-prediction-policy' },
      },
      stream: [],
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn, step });
  }

  function finish(drive, agent, session, turn, decision, text) {
    drives.delete(agent.id);
    questions.delete(agent.id);
    try {
      appendFinal(session, agent.id, turn, text);
    } catch (error) {
      warn(error);
    }
    return decision;
  }

  function nextStage(drive, agent, prompt) {
    agent.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'user' },
    });
    return null;
  }

  function policyDecision(drive) {
    return decide({
      fullAnswer: drive.full.answer,
      fullConfidence: drive.full.confidence,
      zoomAnswer: drive.zoomAnswer ? drive.zoomAnswer.answer : null,
      zoomConfidence: drive.zoomAnswer ? drive.zoomAnswer.confidence : null,
      reconciledAnswer: drive.reconciled ? drive.reconciled.answer : null,
      reconciledConfidence: drive.reconciled ? drive.reconciled.confidence : null,
      tauHigh: defaults.tauHigh,
      tauCommit: defaults.tauCommit,
      closed: true,
      f1Threshold: defaults.f1Threshold,
    });
  }

  function advance(drive, agent, session, turn) {
    if (drive.stage === 0) {
      const decision = policyDecision(drive);
      if (decision.action === 'commit') {
        return finish(drive, agent, session, turn, decision, commitText(decision));
      }
      // Eq.(6) `no-zoom` abstention is the trigger for the real zoom re-read,
      // never a silent stop: the turn continues with a localisation request.
      drive.stage = 1;
      return nextStage(drive, agent, renderRegionPrompt(stateView(drive)));
    }

    if (drive.stage === 1) {
      // Eq.(4)+(5): the model-proposed box is validated/projected and the zoom
      // geometry is derived from it; a degenerate proposal falls back to the
      // centre window instead of aborting the turn.
      drive.region = resolveRegion(
        drive.regionBox ?? null,
        image.width,
        image.height,
        defaults.minArea,
        defaults.centreFraction,
      );
      drive.zoomView = zoomViewParams(
        drive.region,
        image.width,
        image.height,
        defaults.padFraction,
        image.targetSize === null ? undefined : image.targetSize,
      );
      drive.stage = 2;
      return nextStage(drive, agent, renderZoomPrompt(stateView(drive)));
    }

    if (drive.stage === 2) {
      if (!drive.zoomAnswer) {
        return finish(drive, agent, session, turn, null, abstainText('the zoomed-view answer was not readable as an answer/confidence object', { stage: 'unparsed-zoom' }));
      }
      const decision = policyDecision(drive);
      if (decision.stage === 'unresolved') {
        drive.stage = 3;
        return nextStage(drive, agent, renderReconcilePrompt(stateView(drive)));
      }
      if (decision.action === 'commit') {
        return finish(drive, agent, session, turn, decision, commitText(decision));
      }
      return finish(drive, agent, session, turn, decision, abstainText('agreement between the full and zoomed views stayed below the commit threshold', decision));
    }

    const decision = policyDecision(drive);
    if (decision.action === 'commit') {
      return finish(drive, agent, session, turn, decision, commitText(decision));
    }
    return finish(drive, agent, session, turn, decision, abstainText('the reconciled answer stayed below the commit threshold', decision));
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        if (!session || typeof session.id !== 'string' || !event || typeof event.type !== 'string') return;
        sessions.set(session.id, session);
        if (event.type === 'user/message') {
          const source = event.data && event.data.source;
          if (source && source.kind === 'user' && !drives.has(session.id)) {
            const text = textOfMessage(event.data);
            if (text.trim().length > 0) questions.set(session.id, text.trim());
          }
          return;
        }
        if (event.type === 'step/start' || event.type === 'step/end') {
          const data = event.data || {};
          if (Number.isInteger(data.turn) && Number.isInteger(data.step)) {
            const key = `${session.id}:${data.turn}`;
            const previous = turnSteps.get(key) ?? 0;
            if (data.step > previous) turnSteps.set(key, data.step);
          }
          return;
        }
        if (event.type === 'assistant/message') {
          const data = event.data || {};
          const turn = data.turn;
          const step = data.step;
          if (Number.isInteger(turn) && Number.isInteger(step)) {
            assistantByTurn.set(`${session.id}:${turn}`, { text: textOfMessage(data.message), step });
            const drive = drives.get(session.id);
            if (drive) drive.lastStep = step;
          }
        }
      } catch (error) {
        warn(error);
      }
    }, { global: true });

    // The claimed user message of a turn reaches the session only after the
    // prompt is assembled, so the question is captured from the claimed step.
    // The runtime-context contribution (re-resolved right before each request)
    // then repeats the question and the current stage directive to the model.
    ctx.on('agent/pre-step', (payload, next) => {
      try {
        const agent = payload && payload.agent;
        if (agent && typeof agent.id === 'string' && !drives.has(agent.id) && Array.isArray(payload.messages)) {
          const text = payload.messages
            .map((message) => textOfMessage(message).trim())
            .filter((entry) => entry.length > 0)
            .join('\n');
          if (text.length > 0) questions.set(agent.id, text);
        }
      } catch (error) {
        warn(error);
      }
      return next();
    }, { global: true });

    ctx.on('agent/turn-stopping', async (payload) => {
      try {
        const agent = payload && payload.agent;
        if (!agent || typeof agent.id !== 'string' || typeof agent.followup !== 'function') return;
        const turn = payload.turn;
        if (!Number.isInteger(turn)) return;
        const key = `${agent.id}:${turn}`;
        const record = assistantByTurn.get(key);
        assistantByTurn.delete(key);
        const session = agent.session ?? sessions.get(agent.id);
        if (!session) return;

        let drive = drives.get(agent.id);
        if (!drive) {
          // A drive starts only on a real answer-protocol reply, so unrelated
          // turns in the same profile are left untouched.
          const parsed = parseAnswerProtocol(record && record.text);
          if (!parsed) return;
          drive = {
            stage: 0,
            question: questions.get(agent.id) ?? '',
            full: parsed,
            regionBox: null,
            region: null,
            zoomView: null,
            zoomAnswer: null,
            reconciled: null,
            lastStep: record.step,
          };
          drives.set(agent.id, drive);
        } else {
          if (record) drive.lastStep = record.step;
          if (drive.stage === 1) {
            drive.regionBox = parseRegionProtocol(record && record.text);
          } else {
            const parsed = parseAnswerProtocol(record && record.text);
            if (drive.stage === 2) drive.zoomAnswer = parsed;
            else drive.reconciled = parsed;
          }
        }
        advance(drive, agent, session, turn);
      } catch (error) {
        warn(error);
        const agent = payload && payload.agent;
        if (agent && typeof agent.id === 'string') drives.delete(agent.id);
      }
    }, { global: true });
  }

  registerContext();

  return service;
}

export default { name, inject, apply };