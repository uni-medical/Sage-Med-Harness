// LOCKED: false
// LOCKED: false
/**
 * ChatDrug-style pluggable domain-feedback / evaluation plugin.
 *
 * Scope (honest limits): this plugin is an evaluation-feedback service only. It
 * observes real `assistant/message` session events, extracts the last non-empty
 * line as the candidate edit, judges it with a deterministic property counter or
 * a host-injected oracle, and exposes hit ratio + failure buckets. It does not
 * call the network, does not run an external MHCflurry / secondary-structure
 * model, and does not itself terminate or retry an agent turn (D feedback is
 * exposed on each record for the host to consume).
 *
 * Small-molecule and sequence "features" are deterministic character/grammar
 * level counts (documented approximants of RDKit-style descriptors), not a
 * chemistry engine and not a clinical or scientific validation.
 */

export const name = 'chatdrug-eval-feedback';
export const inject = [];

const PREFIX = 'chatdrugEval';

// ---------- Deterministic SMILES parsing (grammar level, no chemistry engine) ----------
const AROMATIC_ATOMS = new Set(['b', 'c', 'n', 'o', 'p', 's']);
const ORGANIC_ATOMS = new Set(['B', 'C', 'N', 'O', 'P', 'S', 'F', 'Cl', 'Br', 'I', 'I']);
const HALOGENS = new Set(['F', 'Cl', 'Br', 'I']);
const BOND_SYMBOLS = new Set(['-', '=', '#', ':', '/', '\\']);
const IGNORED_SYMBOLS = new Set(['+', '@']);

function tokenizeSmiles(smiles) {
  if (typeof smiles !== 'string' || smiles.trim().length === 0) {
    throw new TypeError('smiles must be a non-empty string');
  }
  const text = smiles.trim();
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '[') {
      const end = text.indexOf(']', i);
      if (end === -1) throw new SyntaxError('unbalanced bracket atom in SMILES');
      const inner = text.slice(i + 1, end);
      if (inner.length === 0) throw new SyntaxError('empty bracket atom in SMILES');
      tokens.push({ type: 'atom', text: inner, bracket: true });
      i = end + 1;
      continue;
    }
    if (ch === 'C' && text[i + 1] === 'l') {
      tokens.push({ type: 'atom', text: 'Cl', bracket: false });
      i += 2;
      continue;
    }
    if (ch === 'B' && text[i + 1] === 'r') {
      tokens.push({ type: 'atom', text: 'Br', bracket: false });
      i += 2;
      continue;
    }
    if (ORGANIC_ATOMS.has(ch)) {
      tokens.push({ type: 'atom', text: ch, bracket: false });
      i += 1;
      continue;
    }
    if (AROMATIC_ATOMS.has(ch)) {
      tokens.push({ type: 'atom', text: ch, bracket: false });
      i += 1;
      continue;
    }
    if (BOND_SYMBOLS.has(ch)) {
      tokens.push({ type: 'bond', text: ch });
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'branch', text: ch });
      i += 1;
      continue;
    }
    if (ch === '.') {
      tokens.push({ type: 'dot', text: ch });
      i += 1;
      continue;
    }
    if (IGNORED_SYMBOLS.has(ch)) {
      tokens.push({ type: 'ignore', text: ch });
      i += 1;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      tokens.push({ type: 'ring', text: ch });
      i += 1;
      continue;
    }
    if (ch === '%') {
      const label = text.slice(i + 1, i + 3);
      if (!/^[0-9]{2}$/.test(label)) throw new SyntaxError('malformed ring bond label in SMILES');
      tokens.push({ type: 'ring', text: '%' + label });
      i += 3;
      continue;
    }
    throw new SyntaxError('unsupported SMILES character: ' + ch);
  }
  return tokens;
}

function bracketInfo(token) {
  const m = token.text.match(/^([A-Z][a-z]?|[a-z]{1,2})/);
  if (!m) throw new SyntaxError('invalid bracket atom: ' + token.text);
  const element = m[1];
  const hMatch = token.text.match(/H([0-9]*)/);
  const h = hMatch ? (hMatch[1] === '' ? 1 : Number.parseInt(hMatch[1], 10)) : 0;
  return { element, h, aromatic: element === element.toLowerCase() };
}

// Parse into a heavy-atom graph; reject unbalanced branches and unclosed rings.
export function parseSmiles(smiles) {
  const tokens = tokenizeSmiles(smiles);
  const atoms = [];
  const bonds = [];
  const stack = [];
  const openRings = new Map();
  let prev = -1;
  let pendingBond = null;

  const addAtom = (token) => {
    let element;
    let aromatic;
    let h = 0;
    if (token.bracket) {
      const info = bracketInfo(token);
      element = info.element;
      aromatic = info.aromatic;
      h = info.h;
    } else {
      element = token.text;
      aromatic = token.text.length === 1 && token.text === token.text.toLowerCase();
    }
    const index = atoms.length;
    atoms.push({ element, aromatic, bracketH: h });
    if (prev >= 0) {
      const order = pendingBond || (atoms[prev].aromatic && aromatic ? 'aromatic' : 'single');
      bonds.push({ a: prev, b: index, order, ring: false });
    }
    prev = index;
    pendingBond = null;
  };

  for (const token of tokens) {
    if (token.type === 'atom') {
      addAtom(token);
      continue;
    }
    if (token.type === 'bond') {
      if (prev < 0) throw new SyntaxError('bond symbol without preceding atom');
      pendingBond = token.text === '-' ? 'single' : token.text === '=' ? 'double' : token.text === '#' ? 'triple' : token.text === ':' ? 'aromatic' : pendingBond;
      continue;
    }
    if (token.type === 'branch') {
      if (token.text === '(') {
        if (prev < 0) throw new SyntaxError('branch opens without preceding atom');
        stack.push(prev);
      } else {
        const back = stack.pop();
        if (back === undefined) throw new SyntaxError('unbalanced branch close in SMILES');
        prev = back;
      }
      pendingBond = null;
      continue;
    }
    if (token.type === 'dot') {
      prev = -1;
      pendingBond = null;
      continue;
    }
    if (token.type === 'ignore') continue;
    if (token.type === 'ring') {
      if (prev < 0) throw new SyntaxError('ring bond label without preceding atom');
      const opened = openRings.get(token.text);
      if (!opened) {
        openRings.set(token.text, { atom: prev, order: pendingBond });
      } else {
        bonds.push({ a: opened.atom, b: prev, order: pendingBond || opened.order || 'single', ring: true });
        openRings.delete(token.text);
      }
      pendingBond = null;
    }
  }

  if (openRings.size > 0) {
    throw new SyntaxError('unclosed ring bond: ' + Array.from(openRings.keys()).join(','));
  }
  if (stack.length > 0) throw new SyntaxError('unclosed branch in SMILES');
  if (atoms.length === 0) throw new SyntaxError('SMILES contains no heavy atoms');
  return { atoms, bonds };
}

export function moleculeFeatures(smiles) {
  const { atoms, bonds } = parseSmiles(smiles);
  const degree = new Array(atoms.length).fill(0);
  let ringCount = 0;
  let rotatableBonds = 0;
  for (const bond of bonds) {
    degree[bond.a] += 1;
    degree[bond.b] += 1;
    if (bond.ring) ringCount += 1;
  }
  for (const bond of bonds) {
    if (!bond.ring && bond.order === 'single' && degree[bond.a] >= 2 && degree[bond.b] >= 2) rotatableBonds += 1;
  }

  let hbd = 0;
  let hba = 0;
  let heavyAtoms = 0;
  let polar = 0;
  let halogenCount = 0;
  for (const atom of atoms) {
    heavyAtoms += 1;
    const el = atom.element;
    if (HALOGENS.has(el)) halogenCount += 1;
    const isN = el === 'N' || el === 'n';
    const isO = el === 'O' || el === 'o';
    const isS = el === 'S' || el === 's';
    if (isN || isO) {
      polar += 1;
      hba += 1;
    }
    if (isS) polar += 1;
    // Hydrogen-bond donors: an explicit H on N/O/S, or an unbracketed
    // (shorthand) N/O which carries an implicit hydrogen. Aromatic n/o/s and
    // carbon-bound H are not donors in this deterministic model.
    if (atom.bracketH > 0 && (isN || isO || isS)) {
      hbd += atom.bracketH;
    } else if (!atom.aromatic && !atom.bracket && (el === 'N' || el === 'O')) {
      // Unbracketed N/O carry the implicit hydrogen of the SMILES shorthand.
      hbd += 1;
    }
  }
  const heavySafe = heavyAtoms === 0 ? 1 : heavyAtoms;
  return {
    heavyAtoms,
    ringCount,
    hbd,
    hba,
    halogenCount,
    rotatableBonds,
    polarFraction: polar / heavySafe,
    halogenFraction: halogenCount / heavySafe,
  };
}

// ---------- Deterministic sequence composition ----------
const HYDROPHOBIC = new Set(['A', 'V', 'I', 'L', 'M', 'F', 'W', 'Y', 'P']);
const CHARGED = new Set(['D', 'E', 'K', 'R', 'H']);
const HELIX_FORMING = new Set(['A', 'E', 'L', 'M', 'Q', 'K', 'R', 'H']);
const STRAND_FORMING = new Set(['V', 'I', 'Y', 'C', 'W', 'F', 'T']);
const VALID_AA = new Set('ACDEFGHIKLMNPQRSTVWY'.split(''));

export function sequenceFeatures(seq) {
  if (typeof seq !== 'string' || seq.length === 0) {
    throw new TypeError('sequence must be a non-empty string');
  }
  const upper = seq.toUpperCase();
  for (const ch of upper) {
    if (!VALID_AA.has(ch)) throw new SyntaxError('invalid amino acid: ' + ch);
  }
  const n = upper.length;
  let hydro = 0;
  let charged = 0;
  let helix = 0;
  let strand = 0;
  for (const ch of upper) {
    if (HYDROPHOBIC.has(ch)) hydro += 1;
    if (CHARGED.has(ch)) charged += 1;
    if (HELIX_FORMING.has(ch)) helix += 1;
    if (STRAND_FORMING.has(ch)) strand += 1;
  }
  return {
    length: n,
    hydrophobicFraction: hydro / n,
    chargedFraction: charged / n,
    helixFraction: helix / n,
    strandFraction: strand / n,
  };
}

// ---------- Deterministic judges ----------
// judge({input, output, taskId}) -> {valid, success, feedback, reason, metrics}
// `success` is the E decision (strictDelta > strictThreshold); `feedback` is the
// D decision (strictDelta > threshold). Invalid output has valid=false and a
// reason prefixed with 'invalid', so it never enters the hit-ratio denominator.

const MOLECULE_PROPERTIES = new Set([
  'heavyAtoms',
  'ringCount',
  'hbd',
  'hba',
  'halogenCount',
  'rotatableBonds',
  'polarFraction',
  'halogenFraction',
]);
const SEQUENCE_PROPERTIES = new Set([
  'length',
  'hydrophobicFraction',
  'chargedFraction',
  'helixFraction',
  'strandFraction',
]);

function assertDirection(direction) {
  if (direction !== 'increase' && direction !== 'decrease') {
    throw new TypeError('direction must be increase|decrease');
  }
}

function assertThreshold(value, label) {
  if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
    throw new TypeError(label + ' must be a finite number');
  }
}

function decide(signedDelta, threshold, strictThreshold) {
  const success = signedDelta > strictThreshold;
  const feedback = signedDelta > threshold;
  const reason = success ? 'hit' : signedDelta <= 0 ? 'no-change' : 'below-threshold';
  return { success, feedback, reason };
}

export function makeMoleculeJudge({ property, direction, threshold = 0, strictThreshold = null }) {
  if (typeof property !== 'string' || !MOLECULE_PROPERTIES.has(property)) {
    throw new TypeError('unknown molecule property: ' + String(property));
  }
  assertDirection(direction);
  assertThreshold(threshold, 'threshold');
  if (strictThreshold !== null && strictThreshold !== undefined) assertThreshold(strictThreshold, 'strictThreshold');
  const strict = strictThreshold === null || strictThreshold === undefined ? threshold : strictThreshold;
  return function judge({ input, output }) {
    let inFeat;
    let outFeat;
    try {
      inFeat = moleculeFeatures(input);
      outFeat = moleculeFeatures(output);
    } catch {
      return { valid: false, success: false, feedback: false, reason: 'invalid-smiles', metrics: {} };
    }
    const delta = outFeat[property] - inFeat[property];
    const signed = direction === 'increase' ? delta : -delta;
    const { success, feedback, reason } = decide(signed, threshold, strict);
    return {
      valid: true,
      success,
      feedback,
      reason,
      metrics: {
        input: inFeat[property],
        output: outFeat[property],
        delta,
        threshold,
        strictThreshold: strict,
      },
    };
  };
}

export function makeSequenceJudge({ property, direction, threshold = 0, strictThreshold = null }) {
  if (typeof property !== 'string' || !SEQUENCE_PROPERTIES.has(property)) {
    throw new TypeError('unknown sequence property: ' + String(property));
  }
  assertDirection(direction);
  assertThreshold(threshold, 'threshold');
  if (strictThreshold !== null && strictThreshold !== undefined) assertThreshold(strictThreshold, 'strictThreshold');
  const strict = strictThreshold === null || strictThreshold === undefined ? threshold : strictThreshold;
  return function judge({ input, output }) {
    let inFeat;
    let outFeat;
    try {
      inFeat = sequenceFeatures(input);
      outFeat = sequenceFeatures(output);
    } catch {
      return { valid: false, success: false, feedback: false, reason: 'invalid-sequence', metrics: {} };
    }
    const delta = outFeat[property] - inFeat[property];
    const signed = direction === 'increase' ? delta : -delta;
    const { success, feedback, reason } = decide(signed, threshold, strict);
    return {
      valid: true,
      success,
      feedback,
      reason,
      metrics: {
        input: inFeat[property],
        output: outFeat[property],
        delta,
        threshold,
        strictThreshold: strict,
      },
    };
  };
}

// ---------- Hit ratio and failure classification ----------
// hitRatio = successes / valid edits; invalid outputs are skipped and never enter
// the denominator. No valid edit => null (never a fabricated 0).
export function hitRatio(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be array');
  let valid = 0;
  let success = 0;
  for (const r of records) {
    if (!r || typeof r !== 'object') throw new TypeError('record must be object');
    if (r.valid === true) {
      valid += 1;
      if (r.success === true) success += 1;
    }
  }
  if (valid === 0) return null;
  return success / valid;
}

export function classifyFailures(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be array');
  const counts = { invalid: 0, 'no-change': 0, 'below-threshold': 0, hit: 0, other: 0 };
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    if (r.valid === false) {
      counts.invalid += 1;
      continue;
    }
    if (r.success === true) {
      counts.hit += 1;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(counts, r.reason)) counts[r.reason] += 1;
    else counts.other += 1;
  }
  return counts;
}

// ---------- Message / candidate extraction ----------
function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export function candidateFromText(text) {
  if (typeof text !== 'string') return '';
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return '';
  let candidate = lines[lines.length - 1];
  candidate = candidate.replace(/^[-*•]\s*/, '');
  candidate = candidate.replace(/^\d+[.)]\s*/, '');
  candidate = candidate.replace(/^`+/, '').replace(/`+$/, '');
  candidate = candidate.replace(/[.,;]+$/, '');
  return candidate.trim();
}

// Cheap shape check used to pick the registered task whose `kind` can consume
// the candidate. Full validation still happens inside the judge.
function candidateShapes(candidate) {
  const sequence = /^[ACDEFGHIKLMNPQRSTVWY]+$/i.test(candidate);
  const molecule = /^[A-Za-z0-9@+\-\[\]()=#$.%:\\/]+$/.test(candidate);
  return { sequence, molecule };
}

// ---------- Plugin assembly ----------
export function apply(ctx, config = {}) {
  void config;
  const tasks = new Map();
  const judges = new Map();
  const records = [];

  function pushRecord(record) {
    records.push(record);
    return record;
  }

  function registerTask(input = {}) {
    const { taskId, kind, input: xIn, property, direction = 'increase', threshold = 0, strictThreshold = null } = input;
    if (typeof taskId !== 'string' || taskId.length === 0) throw new TypeError('taskId must be a non-empty string');
    if (kind !== 'molecule' && kind !== 'sequence' && kind !== 'custom') {
      throw new TypeError('kind must be molecule|sequence|custom');
    }
    if (typeof xIn !== 'string' || xIn.length === 0) throw new TypeError('input (x_in) must be a non-empty string');
    if (kind === 'molecule' && !MOLECULE_PROPERTIES.has(property)) {
      throw new TypeError('molecule task requires a known property (hbd|hba|ringCount|heavyAtoms|rotatableBonds|polarFraction|halogenCount|halogenFraction)');
    }
    if (kind === 'sequence' && !SEQUENCE_PROPERTIES.has(property)) {
      throw new TypeError('sequence task requires a known property (length|hydrophobicFraction|chargedFraction|helixFraction|strandFraction)');
    }
    assertDirection(direction);
    assertThreshold(threshold, 'threshold');
    if (strictThreshold !== null && strictThreshold !== undefined) assertThreshold(strictThreshold, 'strictThreshold');
    const strict = strictThreshold === null || strictThreshold === undefined ? threshold : strictThreshold;
    const task = {
      taskId,
      kind,
      input: xIn,
      property,
      direction,
      threshold,
      strictThreshold: strict,
      judge: null,
    };
    if (kind === 'molecule') {
      task.judge = makeMoleculeJudge({ property, direction, threshold, strictThreshold: strict });
    } else if (kind === 'sequence') {
      task.judge = makeSequenceJudge({ property, direction, threshold, strictThreshold: strict });
    }
    tasks.set(taskId, task);
    return { taskId };
  }

  function registerJudge(taskId, judgeFn) {
    if (typeof taskId !== 'string' || taskId.length === 0) throw new TypeError('taskId must be a non-empty string');
    if (typeof judgeFn !== 'function') throw new TypeError('judge must be a function');
    judges.set(taskId, judgeFn);
  }

  function normalizeJudgeResult(result) {
    if (typeof result === 'boolean') {
      return {
        valid: true,
        success: result,
        feedback: result,
        reason: result ? 'hit' : 'no-change',
        metrics: {},
      };
    }
    if (!result || typeof result !== 'object') {
      return { valid: false, success: false, feedback: false, reason: 'invalid-judge-result', metrics: {} };
    }
    return result;
  }

  function finalizeRecord(task, inputText, outputText, result) {
    const judged = normalizeJudgeResult(result);
    const valid = judged.valid === true;
    const success = valid && judged.success === true;
    let reason;
    if (!valid) {
      const raw = typeof judged.reason === 'string' && judged.reason.length > 0 ? judged.reason : 'invalid';
      reason = /^invalid/.test(raw) ? raw : 'invalid-' + raw;
    } else if (success) {
      reason = 'hit';
    } else if (judged.reason === 'no-change' || judged.reason === 'below-threshold') {
      reason = judged.reason;
    } else {
      const delta = judged.metrics && typeof judged.metrics.delta === 'number' ? judged.metrics.delta : null;
      const signed = delta === null ? 0 : (task.direction === 'decrease' ? -delta : delta);
      reason = signed > 0 ? 'below-threshold' : 'no-change';
    }
    const feedback = valid && (judged.feedback === undefined ? success : judged.feedback === true);

    const metrics = {};
    if (judged.metrics && typeof judged.metrics === 'object' && !Array.isArray(judged.metrics)) {
      Object.assign(metrics, judged.metrics);
    }
    if (metrics.threshold === undefined) metrics.threshold = task.threshold;
    if (metrics.strictThreshold === undefined) metrics.strictThreshold = task.strictThreshold;

    return {
      taskId: task.taskId,
      valid,
      success,
      feedback,
      reason,
      input: inputText,
      output: outputText,
      metrics,
    };
  }

  function evaluate({ taskId, output, input } = {}) {
    if (typeof taskId !== 'string' || taskId.length === 0) throw new TypeError('taskId must be a non-empty string');
    if (typeof output !== 'string' || output.length === 0) throw new TypeError('output must be a non-empty string');
    const task = tasks.get(taskId);
    if (!task) {
      return pushRecord({
        taskId,
        valid: false,
        success: false,
        feedback: false,
        reason: 'invalid-unknown-task',
        input: typeof input === 'string' ? input : null,
        output,
        metrics: {},
      });
    }
    const inputText = typeof input === 'string' ? input : task.input;
    let result;
    const custom = judges.get(taskId);
    try {
      if (typeof custom === 'function') {
        result = custom({ input: inputText, output, taskId });
      } else if (typeof task.judge === 'function') {
        result = task.judge({ input: inputText, output, taskId });
      } else {
        result = { valid: false, success: false, feedback: false, reason: 'invalid-no-judge', metrics: {} };
      }
    } catch {
      result = { valid: false, success: false, feedback: false, reason: 'invalid-judge-error', metrics: {} };
    }
    return pushRecord(finalizeRecord(task, inputText, output, result));
  }

  function summary() {
    const perTask = {};
    for (const [taskId, task] of tasks) {
      const taskRecords = records.filter((record) => record.taskId === taskId);
      perTask[taskId] = {
        hitRatio: hitRatio(taskRecords),
        total: taskRecords.length,
        failures: classifyFailures(taskRecords),
      };
    }
    // Records for a taskId registered through a judge but no task cannot exist
    // (evaluate rejects them as invalid-unknown-task and records them here).
    for (const record of records) {
      if (!perTask[record.taskId]) {
        const taskRecords = records.filter((r) => r.taskId === record.taskId);
        perTask[record.taskId] = {
          hitRatio: hitRatio(taskRecords),
          total: taskRecords.length,
          failures: classifyFailures(taskRecords),
        };
      }
    }
    return {
      overall: {
        hitRatio: hitRatio(records),
        total: records.length,
        failures: classifyFailures(records),
      },
      perTask,
    };
  }

  function reset() {
    records.length = 0;
    tasks.clear();
    judges.clear();
  }

  function selectTask(candidate) {
    const shapes = candidateShapes(candidate);
    const ordered = Array.from(tasks.values()).reverse();
    for (const task of ordered) {
      if (task.kind === 'custom') {
        if (judges.has(task.taskId)) return task;
        continue;
      }
      if (task.kind === 'molecule' && shapes.molecule) return task;
      if (task.kind === 'sequence' && shapes.sequence) return task;
    }
    // Fallback: the most recently registered task still owns the record so an
    // unparseable candidate is counted as invalid instead of silently dropped.
    return ordered.length > 0 ? ordered[0] : null;
  }

  function observeSessionEvent(_session, event) {
    if (!event || typeof event !== 'object') return;
    if (event.type !== 'assistant/message') return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    const candidate = candidateFromText(messageText(data.message));
    if (!candidate) return;
    const task = selectTask(candidate);
    if (!task) return;
    try {
      evaluate({ taskId: task.taskId, output: candidate });
    } catch {
      // Observers must not break the real session commit path.
    }
  }

  const service = {
    registerTask,
    registerJudge,
    evaluate,
    summary,
    records: () => records.slice(),
    listJudges: () => Array.from(judges.keys()),
    reset,
  };

  ctx.provide(PREFIX + 'Service', service);

  if (typeof ctx.on === 'function') {
    // Real DSH path: every committed session event arrives here; the plugin
    // judges the assistant's last non-empty line automatically.
    ctx.on('session/event', observeSessionEvent);
  }

  return service;
}