// LOCKED: false
export const name = 'medgate-evaluation';
export const inject = ['tools', 'loader'];
export const ALL_DETECTORS = ['references', 'numerics', 'counts', 'checklist', 'scope', 'code', 'manifest'];
export const DEFAULT_DETECTORS = ['references', 'numerics', 'counts', 'checklist', 'scope', 'code', 'manifest'];
export const DEFAULT_EXTENSION_BASES = { 'STARD-AI': 'STARD', 'TRIPOD+AI': 'TRIPOD', 'PRISMA-DTA': 'PRISMA' };

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const numberOrUndefined = (value) => isFiniteNumber(value) ? value : undefined;
const toLowerCase = (value) => typeof value === 'string' ? value.toLowerCase() : '';
const toUpperCase = (value) => typeof value === 'string' ? value.toUpperCase() : '';

const safeObject = (value) => {
  if (value === undefined || value === null) return {};
  if (isObject(value)) return value;
  if (Array.isArray(value)) return {};
  if (typeof value === 'string') {
    const s = value.trim();
    if (s === '') return {};
    try {
      const parsed = JSON.parse(s);
      return isObject(parsed) ? parsed : {};
    } catch (error) {
      return {};
    }
  }
  return {};
};

export function normalizeDetectors(value) {
  if (value === undefined || value === null) return DEFAULT_DETECTORS.slice();
  if (!Array.isArray(value)) return DEFAULT_DETECTORS.slice();
  const out = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim() !== '') out.push(item.trim());
  }
  return out;
}

export function parseArtifactArg(value) {
  if (isObject(value)) return { ...value };
  if (Array.isArray(value)) return { kind: 'table', rows: value };
  if (typeof value === 'string') {
    const s = value.trim();
    if (s === '') throw new Error('artifact must not be empty');
    if (s[0] === '{' || s[0] === '[' || s[0] === '"') {
      let parsed;
      try { parsed = JSON.parse(s); } catch (error) { throw new Error('artifact JSON parse error: ' + String(error && error.message ? error.message : error)); }
      if (isObject(parsed)) return parsed;
      if (Array.isArray(parsed)) return { kind: 'table', rows: parsed };
      if (typeof parsed === 'string') return { kind: 'text', text: parsed };
      throw new Error('artifact JSON must be an object, array or string');
    }
    return { kind: 'text', text: value };
  }
  throw new Error('artifact must be an object, array or string');
}

export function parseObjectArg(value, label = 'object') {
  if (value === undefined || value === null) return {};
  if (isObject(value)) return value;
  if (Array.isArray(value)) throw new Error(label + ' must be an object');
  if (typeof value === 'string') {
    const s = value.trim();
    if (s === '') return {};
    let parsed;
    try { parsed = JSON.parse(s); } catch (error) { throw new Error(label + ' JSON parse error: ' + String(error && error.message ? error.message : error)); }
    if (!isObject(parsed)) throw new Error(label + ' must be a JSON object');
    return parsed;
  }
  throw new Error(label + ' must be an object or JSON string');
}

export function normalizeArtifact(raw, candidateId) {
  const artifact = parseArtifactArg(raw);
  if (!isObject(artifact)) throw new Error('artifact must be an object');
  if (candidateId !== undefined && candidateId !== null && String(candidateId).trim() !== '' && !artifact.candidateId) artifact.candidateId = String(candidateId).trim();
  return artifact;
}

export function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (isObject(item)) {
        if (typeof item.text === 'string') parts.push(item.text);
        else if (item.content !== undefined) parts.push(extractTextContent(item.content));
      }
    }
    return parts.join('');
  }
  if (isObject(content)) {
    if (typeof content.text === 'string') return content.text;
    if (content.content !== undefined) return extractTextContent(content.content);
    try { return JSON.stringify(content); } catch (error) { return ''; }
  }
  if (content === undefined || content === null) return '';
  return String(content);
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = stableValue(value[key]);
    }
    return out;
  }
  return value;
}

export function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

export function fingerprintText(text) {
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  let h1 = 0x811c9c6d >>> 0;
  let h2 = 0x9e37701c >>> 0;
  let h3 = 0x1f1234ab >>> 0;
  let h4 = 0x6a09b7d3 >>> 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 = (Math.imul(h1, 31) + c) >>> 0;
    h2 = (Math.imul(h2, 131) ^ c) >>> 0;
    h3 = (Math.imul(h3, 8191) + (c << (i & 7))) >>> 0;
    h4 = (Math.imul(h4, 131071) ^ (c + i)) >>> 0;
  }
  h1 = (h1 ^ (s.length + 0x9e37701c)) >>> 0;
  h2 = (h2 + (s.length * 131)) >>> 0;
  h3 = (h3 ^ (s.length * 8191)) >>> 0;
  h4 = (h4 + (s.length * 131071)) >>> 0;
  const hex = (n) => (n >>> 0).toString(16).padStart(8, '0');
  return hex(h1) + hex(h2) + hex(h3) + hex(h4);
}

function mapOfValues(source) {
  const out = new Map();
  if (!isObject(source)) return out;
  const push = (key, value) => {
    if (typeof key === 'string' && key.trim() !== '' && (typeof value === 'number' || typeof value === 'string')) out.set(key.trim(), value);
  };
  const vals = source.values ?? source.lockedValues ?? source.metrics ?? source.analysisValues;
  if (isObject(vals)) {
    for (const key of Object.keys(vals)) push(key, vals[key]);
  } else if (Array.isArray(vals)) {
    for (const item of vals) {
      if (isObject(item)) push(item.key ?? item.id ?? item.name, item.value);
    }
  }
  return out;
}

function asFiniteNumber(value) {
  if (isFiniteNumber(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function valuesMatch(actual, expected, tolerance) {
  const a = asFiniteNumber(actual);
  const e = asFiniteNumber(expected);
  if (a !== null && e !== null) return Math.abs(a - e) <= (isFiniteNumber(tolerance) ? tolerance : 0);
  if (a !== null || e !== null) return false;
  return String(actual) === String(expected);
}

function normalizeNumbers(artifact) {
  const out = [];
  const add = (item, fallbackPath) => {
    if (!isObject(item)) return;
    const key = item.key ?? item.id ?? item.name;
    if (typeof key !== 'string' || key.trim() === '' || item.value === undefined) return;
    out.push({
      key: key.trim(),
      value: item.value,
      expectedKey: typeof item.expectedKey === 'string' && item.expectedKey.trim() !== '' ? item.expectedKey.trim() : undefined,
      line: numberOrUndefined(item.line),
      path: typeof item.path === 'string' && item.path !== '' ? item.path : fallbackPath,
      mustTrace: item.mustTrace === true
    });
  };
  if (Array.isArray(artifact.numbers)) {
    for (let i = 0; i < artifact.numbers.length; i += 1) add(artifact.numbers[i], 'numbers[' + i + ']');
  }
  if (Array.isArray(artifact.claims)) {
    for (let i = 0; i < artifact.claims.length; i += 1) {
      const claim = artifact.claims[i];
      if (isObject(claim) && (claim.kind === 'numeric' || claim.type === 'numeric' || (claim.key !== undefined && claim.value !== undefined))) add(claim, 'claims[' + i + ']');
    }
  }
  if (isObject(artifact.metrics)) {
    for (const key of Object.keys(artifact.metrics)) {
      const v = artifact.metrics[key];
      if (typeof v === 'number' || typeof v === 'string') add({ key, value: v, path: 'metrics.' + key }, 'metrics.' + key);
    }
  }
  return out;
}

function diagOf(detector, code, path, message, extra) {
  const out = { detetor: detector, code, path, message };
  if (extra !== undefined) {
    for (const key of Object.keys(extra)) {
      if (extra[key] !== undefined) out[key] = extra[key];
    }
  }
  return out;
}

function detetorReferences(artifact, manifest) {
  const diags = [];
  let refs = artifact.references;
  if (refs === undefined && isObject(artifact.bibliography)) refs = artifact.bibliography.references;
  if (isObject(refs)) {
    const tmp = [];
    for (const key of Object.keys(refs)) {
      const value = refs[key];
      tmp.push(isObject(value) ? { key, ...value } : { key, value });
    }
    refs = tmp;
  }
  if (!Array.isArray(refs)) return diags;
  const authRaw = Array.isArray(manifest && manifest.referenceDois) ? manifest.referenceDois : (Array.isArray(manifest && manifest.referenceDOIs) ? manifest.referenceDOIs : []);
  const authority = new Set();
  for (const item of authRaw) {
    if (typeof item === 'string' && item.trim() !== '') authority.add(item.trim().toLowerCase());
  }
  const seen = new Map();
  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i];
    if (!isObject(ref)) continue;
    const line = numberOrUndefined(ref.line);
    const path = typeof ref.path === 'string' && ref.path !== '' ? ref.path : 'references[' + i + ']';
    const push = (code, message, extra) => diags.push(diagOf('references', code, path, message, { line, ...(extra ?? {}) }));
    const status = toLowerCase(ref.status);
    const placeholder = ref.placeholder === true || status === 'placeholder';
    if (placeholder) push('REF_PLACEHOLDER', 'Reference is a placeholder');
    else if (ref.exists === false) push('REF_NOT_FOUND', 'Reference does not exist in supplied authority');
    else if (ref.verified === false || status === 'unverified' || status === 'not-found' || status === 'unverified-placeholder') push('REF_UNVERIFIED', 'Reference is not verified');
    const keyRaw = ref.key ?? ref.id ?? ref.doi ?? ref.title;
    if (typeof keyRaw === 'string' && keyRaw.trim() !== '') {
      const norm = keyRaw.trim().toLowerCase();
      if (seen.has(norm)) push('REF_DUPLICATE', 'Duplicate reference entry', { value: keyRaw, duplicateOf: seen.get(norm) });
      else seen.set(norm, i);
    }
    const doi = typeof ref.doi === 'string' ? ref.doi.trim() : '';
    if (doi !== '') {
      if (!/^10\.\d{4,9}\/\S+$/.test(doi)) push('REF_BAD_DOI', 'Malformed DOI', { value: doi });
      else if (authority.size > 0 && !authority.has(doi.toLowerCase())) push('REF_NOT_IN_AUTHORITY', 'DOI not in manifest reference authority', { value: doi });
    }
  }
  return diags;
}

function detetorNumerics(artifact, manifest, sourceData, options) {
  const diags = [];
  const analysis = mapOfValues(manifest);
  const source = mapOfValues(sourceData);
  const tolerance = isFiniteNumber(options && options.numericTolerance) && options.numericTolerance >= 0 ? options.numericTolerance : 0;
  for (const key of analysis.keys()) {
    if (source.has(key) && !valuesMatch(analysis.get(key), source.get(key), 0)) {
      diags.push(diagOf('numerics', 'NUM_SOURCE_DRIFT', 'values.' + key, 'Analysis value differs from source value', { value: analysis.get(key), expected: source.get(key) }));
    }
  }
  const nums = normalizeNumbers(artifact);
  for (const n of nums) {
    const expectedKey = n.expectedKey ?? n.key;
    let found = false;
    let expected;
    if (analysis.has(expectedKey)) { found = true; expected = analysis.get(expectedKey); }
    else if (source.has(expectedKey)) { found = true; expected = source.get(expectedKey); }
    else if (analysis.has(n.key)) { found = true; expected = analysis.get(n.key); }
    else if (source.has(n.key)) { found = true; expected = source.get(n.key); }
    if (!found) {
      if (n.mustTrace) diags.push(diagOf('numerics', 'NUM_UNTRACED', n.path, 'Numeric claim has no matching manifest or source value', { line: n.line, value: n.key, mustTrace: true }));
      continue;
    }
    if (!valuesMatch(n.value, expected, tolerance)) {
      diags.push(diagOf('numerics', 'NUM_MISMATCH', n.path, 'Candidate numeric value does not reconcile with manifest or source value', { line: n.line, value: n.value, expected }));
    }
  }
  return diags;
}

function detetorCounts(artifact) {
  const diags = [];
  let list = artifact.counts;
  if (isObject(list)) {
    const tmp = [];
    for (const key of Object.keys(list)) {
      const value = list[key];
      if (isObject(value)) tmp.push({ id: key, ...value });
    }
    list = tmp;
  }
  if (!Array.isArray(list)) return diags;
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!isObject(item)) continue;
    const line = numberOrUndefined(item.line);
    const path = typeof item.path === 'string' && item.path !== '' ? item.path : 'counts[' + i + ']';
    const id = item.id ?? item.key ?? item.name ?? ('count#' + i);
    const push = (code, message, extra) => diags.push(diagOf('counts', code, path, message, { line, value: id, ...(extra ?? {}) }));
    if (Array.isArray(item.parts)) {
      const total = asFiniteNumber(item.total ?? item.value);
      let sum = 0;
      let ok = true;
      for (const p of item.parts) {
        const n = asFiniteNumber(isObject(p) ? (p.value ?? p.count) : p);
        if (n === null) { ok = false; break; }
        sum += n;
      }
      if (total !== null && ok && Math.abs(total - sum) > 0) {
        push('COUNT_MISMATCH', 'Total does not equal sum of parts', { value: total, expected: sum });
      }
    }
    if (Array.isArray(item.exclusions) && (item.start !== undefined || item.final !== undefined || item.end !== undefined)) {
      const start = asFiniteNumber(item.start);
      const final = asFiniteNumber(item.final ?? item.end);
      let sum = 0;
      let ok = true;
      for (const e of item.exclusions) {
        const n = asFiniteNumber(isObject(e) ? e.value : e);
        if (n === null) { ok = false; break; }
        sum += n;
      }
      if (start !== null && final !== null && ok) {
        const expected = start - sum;
        if (Math.abs(final - expected) > 0) {
          push('COHORT_CASCADE_MISMATCH', 'Exclusion cascade does not balance', { value: final, expected });
        }
      }
    }
  }
  return diags;
}

function detetorChecklist(artifact, manifest, sourceData, options) {
  const diags = [];
  let list = artifact.checklist;
  if (isObject(list)) {
    const tmp = [];
    for (const key of Object.keys(list)) {
      const value = list[key];
      if (isObject(value)) tmp.push({ id: key, ...value });
    }
    list = tmp;
  }
  const seen = new Set();
  const addressedStatus = new Set(['met', 'addressed', 'done', 'covered']);
  const unaddressedStatus = new Set(['unmet', 'missing', 'not-addressed', 'open', 'uncovered', 'not-covered']);
  if (Array.isArray(list)) {
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (!isObject(item)) continue;
      const id = item.id ?? item.item ?? item.key ?? ('#' + i);
      seen.add(String(id));
      const status = toLowerCase(item.status);
      const addressedFlag = item.addressed === true || item.covered === true || addressedStatus.has(status);
      const unaddressed = item.addressed === false || item.covered === false || unaddressedStatus.has(status);
      const applicable = item.applicable !== false && item.applicaple !== false;
      const line = numberOrUndefined(item.line);
      const path = typeof item.path === 'string' && item.path !== '' ? item.path : 'checklist[' + i + ']';
      if (applicable && (unaddressed || (item.required === true && !addressedFlag))) {
        diags.push(diagOf('checklist', 'CHECKLIST_ITEM_UNMET', path, 'Applicable checklist item is not addressed', { line, value: id }));
      }
    }
  }
  const requiredItems = options && Array.isArray(options.requiredChecklistItems) ? options.requiredChecklistItems : [];
  for (const req of requiredItems) {
    if (!seen.has(String(req))) diags.push(diagOf('checklist', 'CHECKLIST_ITEM_MISSING', 'checklist', 'Required checklist item is missing', { value: req }));
  }
  let fws = artifact.frameworks ?? artifact.reportingFrameworks;
  if (typeof fws === 'string') fws = [fws];
  if (Array.isArray(fws)) {
    const clean = [];
    const upper = new Set();
    for (const raw of fws) {
      if (typeof raw === 'string' && raw.trim() !== '') {
        const s = raw.trim();
        clean.push(s);
        upper.add(s.toUpperCase());
      }
    }
    const ext = isObject(options && options.extensionBases) ? options.extensionBases : DEFAULT_EXTENSION_BASES;
    const extUpper = new Map();
    for (const key of Object.keys(ext)) {
      if (typeof ext[key] === 'string') extUpper.set(key.toUpperCase(), ext[key]);
    }
    for (const raw of clean) {
      const up = raw.toUpperCase();
      let base = extUpper.has(up) ? extUpper.get(up) : null;
      if (base === null) {
        if (up.endsWith('-AI')) base = raw.slice(0, raw.length - 3).trim();
        else if (up.endsWith('+AI')) base = raw.slice(0, raw.length - 3).trim();
        else if (up.endsWith('-DTA')) base = raw.slice(0, raw.length - 4).trim();
      }
      if (typeof base === 'string' && base.trim() !== '' && !upper.has(base.trim().toUpperCase())) {
        diags.push(diagOf('checklist', 'FRAMEWORK_BASE_MISSING', 'frameworks', 'Extension framework is named without its base instrument', { value: raw, expected: base.trim() }));
      }
    }
  }
  return diags;
}

function detetorScope(artifact) {
  const diags = [];
  const design = toLowerCase(artifact.design ?? artifact.studyDesign ?? (artifact.meta && artifact.meta.design) ?? '');
  const cross = design.includes('cross-sectional') || design.includes('cross sectional') || design.includes('single-time-point') || design.includes('single time point');
  if (!cross) return diags;
  if (!Array.isArray(artifact.claims)) return diags;
  const proglike = /\b(?:prognostic|prognosis|predicts?|predicting|predicted|forecasts?|risk of developing|future incidence)\b/i;
  for (let i = 0; i < artifact.claims.length; i += 1) {
    const claim = artifact.claims[i];
    if (!isObject(claim)) continue;
    if (claim.kind === 'numeric' || claim.type === 'numeric' || claim.asserted === false) continue;
    const sc = toLowerCase(claim.scope ?? claim.claimscope ?? claim.type ?? claim.kind ?? '');
    const text = typeof claim.text === 'string' ? claim.text : (typeof claim.claim === 'string' ? claim.claim : '');
    const explicit = sc.includes('prognostic') || sc.includes('prognosis') || sc.includes('forecast') || sc === 'predictive';
    if (explicit || (claim.asserted === true && proglike.test(text))) {
      diags.push(diagOf('scope', 'SCOPE_OVERREACH', typeof claim.path === 'string' ? claim.path : 'claims[' + i + ']', 'Cross-sectional design licenses a prognostic or predictive claim', { line: numberOrUndefined(claim.line), value: text || sc }));
    }
  }
  return diags;
}

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

function detetorCode(artifact) {
  const diags = [];
  let script = artifact.script ?? artifact.code;
  if ((script === undefined || script === null) && (artifact.kind === 'script' || artifact.type === 'script')) script = artifact.text;
  if (typeof script !== 'string' || script.trim() === '') return diags;
  const randomUse = /\b(?:numpy\.random|np\.random|random\.|train_test_split|sklearn|torch|tensorflow|tf\.random|rand\s*\(|shuffle\s*\()/i;
  const seedUse = /(?:random\.seed\s*\(|np\.random\.seed\s*\(|numpy\.random\.seed\s*\(|random_state\s*=|\bset_seed\s*\(|\bmanual_seed\s*\(|\bseed\s*=\s*\d+)/i;
  const randomMatch = randomUse.exec(script);
  if (randomMatch && !seedUse.test(script)) {
    diags.push(diagOf('code', 'CODE_MISSING_SEED', 'script', 'Generated code uses randomness without a seed', { line: lineAt(script, randomMatch.index), value: randomMatch[0] }));
  }
  const absolutePath = /(?:\/(?:Users|home|mnt|tmp|var|opt|root)\/[^\s\x22'`,;)]+|[A-Z]:\\[^\s\x22'`,;)]+)/gi;
  absolutePath.lastIndex = 0;
  let match;
  while ((match = absolutePath.exec(script)) !== null) {
    if (match[0].length === 0) { absolutePath.lastIndex += 1; continue; }
    diags.push(diagOf('code', 'CODE_HARDCODED_PATH', 'script', 'Generated code contains a non-portable hard-coded absolute path', { line: lineAt(script, match.index), value: match[0] }));
  }
  return diags;
}

function detetorManifest(artifact, manifest) {
  const diags = [];
  const required = new Map();
  const mFiles = manifest && (manifest.files ?? manifest.fileHashes ?? manifest.hashes);
  if (isObject(mFiles)) {
    for (const key of Object.keys(mFiles)) if (typeof mFiles[key] === 'string') required.set(key, mFiles[key]);
  } else if (Array.isArray(mFiles)) {
    for (const item of mFiles) {
      if (!isObject(item)) continue;
      const p = item.path ?? item.file;
      const h = item.sha256 ?? item.hash;
      if (typeof p === 'string' && typeof h === 'string') required.set(p, h);
    }
  }
  const seen = new Set();
  const checkFile = (filePath, hash, line, indexPath) => {
    seen.add(filePath);
    if (!required.has(filePath) || typeof hash !== 'string') return;
    if (hash !== required.get(filePath)) {
      diags.push(diagOf('manifest', 'MANIFEST_HASH_DRIFT', indexPath, 'Candidate file hash differs from manifest hash', { line, value: filePath, hash, expected: required.get(filePath) }));
    }
  };
  const cFiles = artifact.files;
  if (isObject(cFiles)) {
    for (const key of Object.keys(cFiles)) {
      const value = cFiles[key];
      const hash = isObject(value) ? (value.sha256 ?? value.hash) : value;
      if (typeof key === 'string') checkFile(key, hash, isObject(value) ? numberOrUndefined(value.line) : undefined, 'files.' + key);
    }
  } else if (Array.isArray(cFiles)) {
    for (let i = 0; i < cFiles.length; i += 1) {
      const item = cFiles[i];
      if (!isObject(item)) continue;
      const p = item.path ?? item.file;
      const h = item.sha256 ?? item.hash;
      if (typeof p === 'string') checkFile(p, h, numberOrUndefined(item.line), 'files[' + i + ']');
    }
  }
  if (manifest && manifest.requireAllFiles === true) {
    for (const requiredPath of required.keys()) {
      if (!seen.has(requiredPath)) diags.push(diagOf('manifest', 'MANIFEST_FILE_MISSING', 'manifest.files', 'Candidate does not report a manifest-required file', { value: requiredPath }));
    }
  }
  const mSha = manifest && (manifest.artifactSha256 ?? manifest.sha256);
  const cSha = artifact.artifactSha256 ?? artifact.sha256;
  if (typeof mSha === 'string' && typeof cSha === 'string' && mSha !== cSha) {
    diags.push(diagOf('manifest', 'MANIFEST_HASH_DRIFT', 'artifactSha256', 'Candidate artifact hash differs from manifest artifact hash', { value: cSha, expected: mSha }));
  }
  return diags;
}

const DETECTOR_TABLE = {
  references: detetorReferences,
  numerics: detetorNumerics,
  counts: detetorCounts,
  checklist: detetorChecklist,
  scope: detetorScope,
  code: detetorCode,
  manifest: detetorManifest
};

export function evaluateArtifact(artifactInput, options = {}) {
  const artifact = normalizeArtifact(artifactInput);
  const opts = isObject(options) ? options : {};
  const detetors = normalizeDetectors(opts.detetors ?? opts.detectors);
  const manifest = typeof opts.manifest === 'string' ? parseObjectArg(opts.manifest, 'manifest') : (isObject(opts.manifest) ? opts.manifest : {});
  const sourceData = typeof opts.sourceData === 'string' ? parseObjectArg(opts.sourceData, 'sourceData') : (isObject(opts.sourceData) ? opts.sourceData : {});
  const checks = [];
  const all = [];
  for (const id of detetors) {
    const check = { detetor: id, passed: true, diagnostics: [] };
    const fn = DETECTOR_TABLE[id] ?? (id === 'checklist' ? DETECTOR_TABLE['checklists'] : (id === 'checklists' ? DETECTOR_TABLE['checklist'] : undefined));
    if (typeof fn !== 'function') {
      const d = diagOf('config', 'CONFIG_UNKNOWN_DETECTOR', 'detectors', 'Unknown detector id: ' + String(id), { value: id });
      check.passed = false;
      check.diagnostics.push(d);
      all.push(d);
      checks.push(check);
      continue;
    }
    let ds = [];
    try { ds = fn(artifact, manifest, sourceData, opts) ?? []; } catch (error) {
      ds = [diagOf(id, 'DETECTOR_ERROR', '', 'Detector execution failed: ' + String(error && error.message ? error.message : error))];
    }
    if (!Array.isArray(ds)) ds = [];
    for (const d of ds) {
      if (isObject(d)) {
        if (!d.detector) d.detector = id;
        check.diagnostics.push(d);
        all.push(d);
      }
    }
    check.passed = check.diagnostics.length === 0;
    checks.push(check);
  }
  const codes = [];
  const seenCodes = new Set();
  for (const d of all) {
    const code = d && d.code;
    if (typeof code === 'string' && !seenCodes.has(code)) { seenCodes.add(code); codes.push(code); }
  }
  codes.sort();
  const passed = all.length === 0;
  return {
    candidateId: typeof artifact.candidateId === 'string' && artifact.candidateId !== '' ? artifact.candidateId : null,
    verdict: passed ? 'clean' : 'blocked',
    veredict: passed ? 'clean' : 'blocked',
    veridct: passed ? 'clean' : 'blocked',
    veridct: passed ? 'clean' : 'blocked',
    passed,
    ok: passed,
    verifiedClean: passed,
    blocked: !passed,
    allowed: passed,
    artifactHash: fingerprintText(stableStringify(artifact)),
    detetors: checks,
    diagnostics: all,
    defecCodes: codes
    ,defecCodes: codes
    ,defectCodes: codes
  };
}

export function buildFeedbackMessage(candidateId, evaluation) {
  if (evaluation && evaluation.veredict === 'clean') return '[medgate-evaluation] candidate ' + String(candidateId) + ' re-verified clean; released.';
  const codes = [];
  if (evaluation && Array.isArray(evaluation.defecCodes)) {
    for (const c of evaluation.defecCodes) if (typeof c === 'string') codes.push(c);
  } else if (evaluation && Array.isArray(evaluation.diagnostics)) {
    const seen = new Set();
    for (const d of evaluation.diagnostics) {
      if (d && typeof d.code === 'string' && !seen.has(d.code)) { seen.add(d.code); codes.push(d.code); }
    }
  }
  return '[medgate-evaluation] blocked candidate ' + String(candidateId) + ' (verdict=' + String(evaluation && evaluation.verdict ? evaluation.verdict : 'blocked') + '; defects=' + (codes.length > 0 ? codes.join(', ') : 'unspecified') + '). Repair the listed diagnostics and re-run verification before this artifact may advance.';
}

export function createFeedbackStore(options = {}) {
  const sessions = new Map();
  const candidateRevisions = new Map();
  const maxHistory = isFiniteNumber(options && options.maxHistory) && options.maxHistory > 0 ? Math.floor(options.maxHistory) : 20;
  const sidOf = (sessionId) => typeof sessionId === 'string' && sessionId !== '' ? sessionId : '__global__';
  const ensure = (sessionId) => {
    const sid = sidOf(sessionId);
    if (!sessions.has(sid)) sessions.set(sid, { candidates: new Map(), toolCalls: new Map(), lastCandidateId: null });
    return sessions.get(sid);
  };
  const put = (sessionId, evaluation, meta = {}) => {
    const sid = sidOf(sessionId);
    const ss = ensure(sid);
    const candidateId = evaluation && typeof evaluation.candidateId === 'string' ? evaluation.candidateId : '';
    if (candidateId === '') throw new Error('evaluation.candidateId is required');
    const prev = ss.candidates.get(candidateId);
    const hash = evaluation.artifactHash ?? null;
    const attempt = prev ? prev.attempt + 1 : 1;
    const tracked = candidateRevisions.get(candidateId);
    const baselineRevision = tracked ? tracked.revision : (prev ? prev.revision : 0);
    const lastHash = tracked ? tracked.artifactHash : (prev ? prev.artifactHash : null);
    let revision = baselineRevision;
    if (hash && lastHash && hash !== lastHash) revision += 1;
    if (hash) candidateRevisions.set(candidateId, { artifactHash: hash, revision });
    const veredict = (evaluation.veredict ?? evaluation.verdict) === 'clean' ? 'clean' : 'blocked';
    const verifiedClean = veredict === 'clean';
    const defecCodes = Array.isArray(evaluation.defectCodes) ? evaluation.defectCodes.slice() : [];
    const history = (prev && Array.isArray(prev.history) ? prev.history.slice() : []);
    history.push({ attempt, revision, artifactHash: hash, veredict, defecCodes });
    while (history.length > maxHistory) history.shift();
    const record = {
      candidateId,
      sessionId: sid,
      verdict: veredict,
      veredict,
      veridct: veredict,
      veridct: veredict,
      verifiedClean,
      passed: verifiedClean,
      ok: verifiedClean,
      blocked: !verifiedClean,
      revision,
      attempt,
      artifactHash: hash,
      previousVeredict: prev ? prev.veredict : null,
      diagnostics: Array.isArray(evaluation.diagnostics) ? evaluation.diagnostics : [],
      detetors: Array.isArray(evaluation.detectors) ? evaluation.detectors : [],
      defecCodes,
      updatedAt: meta && meta.at !== undefined ? meta.at : null,
      history
    };
    ss.candidates.set(candidateId, record);
    ss.lastCandidateId = candidateId;
    return record;
  };
  const getFeedback = (sessionId, candidateId) => {
    const ss = sessions.get(sidOf(sessionId));
    if (!ss) return null;
    return ss.candidates.get(candidateId) ?? null;
  };
  const lastFeedback = (sessionId) => {
    const ss = sessions.get(sidOf(sessionId));
    if (!ss || !ss.lastCandidateId) return null;
    return ss.candidates.get(ss.lastCandidateId) ?? null;
  };
  const listFeedback = (sessionId) => {
    const ss = sessions.get(sidOf(sessionId));
    if (!ss) return [];
    return Array.from(ss.candidates.values());
  };
  const canAdmit = (sessionId, candidateId) => {
    const rec = getFeedback(sessionId, candidateId);
    if (!rec) return { allowed: false, candidateId, veredict: null, verifiedClean: false, reason: 'candidate_not_evaluated', diagnostics: [], defecCodes: [] };
    if (rec.veredict === 'clean' && rec.verifiedClean === true) {
      return { allowed: true, candidateId, veredict: rec.veredict, verifiedClean: true, reason: 'verified_clean', revision: rec.revision, diagnostics: [], defecCodes: [] };
    }
    return { allowed: false, candidateId, veredict: rec.veredict, verifiedClean: false, reason: 'blocked_by_medgate', revision: rec.revision, diagnostics: rec.diagnostics, defecCodes: rec.defecCodes };
  };
  const clearSession = (sessionId) => { sessions.delete(sidOf(sessionId)); };
  const clearAll = () => { sessions.clear(); candidateRevisions.clear(); };
  const recordToolCall = (sessionId, callId, toolName) => {
    const ss = ensure(sessionId);
    if (typeof callId !== 'string' || callId === '' || typeof toolName !== 'string' || toolName === '') return;
    ss.toolCalls.set(callId, toolName);
    if (ss.toolCalls.size > 200) {
      const first = ss.toolCalls.keys().next();
      if (!first.done) ss.toolCalls.delete(first.value);
    }
  };
  const takeToolCall = (sessionId, callId) => {
    const ss = sessions.get(sidOf(sessionId));
    if (!ss || typeof callId !== 'string') return null;
    const name = ss.toolCalls.get(callId);
    if (name === undefined) return null;
    ss.toolCalls.delete(callId);
    return name;
  };
  return { put, getFeedback, lastFeedback, listFeedback, canAdmit, clearSession, clearAll, recordToolCall, takeToolCall };
}

export function apply(ctx, config = {}) {
  const cfg = isObject(config) ? config : {};
  const detetors = normalizeDetectors(cfg.detetors ?? cfg.detectors);
  const numericTolerance = isFiniteNumber(cfg.numericTolerance) && cfg.numericTolerance >= 0 ? cfg.numericTolerance : 0;
  const extensionBases = isObject(cfg.extensionBases) ? cfg.extensionBases : DEFAULT_EXTENSION_BASES;
  const requiredChecklistItems = Array.isArray(cfg.requiredChecklistItems) ? cfg.requiredChecklistItems.map((x) => String(x)) : undefined;
  const guardedTools = Array.isArray(cfg.guardedTools) ? cfg.guardedTools.filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : [];
  const defaultManifest = safeObject(cfg.manifest ?? cfg.defaultManifest);
  const defaultSourceData = safeObject(cfg.sourceData ?? cfg.defaultSourceData);
  const emitFeedbackMessages = cfg.emitFeedbackMessages !== false;
  const appendOnTool = cfg.appendOnTool !== false;
  const maxHistory = isFiniteNumber(cfg.maxHistory) && cfg.maxHistory > 0 ? Math.floor(cfg.maxHistory) : 20;
  const store = createFeedbackStore({ maxHistory });
  let lastActiveSession = null;
  let localCounter = 0;
  const makeId = (prefix) => { localCounter += 1; return prefix + '-' + Date.now() + '-' + localCounter; };
  const evalOptions = (manifest = defaultManifest, sourceData = defaultSourceData) => ({ detetors, numericTolerance, extensionBases, requiredChecklistItems, manifest, sourceData });
  const sessionIdOf = (session) => {
    if (session && typeof session.id === 'string' && session.id !== '') return session.id;
    if (session && typeof session.sessionId === 'string' && session.sessionId !== '') return session.sessionId;
    return '__global__';
  };
  const resolveSession = (exec) => {
    const s = exec && exec.agent && exec.agent.session;
    if (s) return s;
    return null;
  };
  const writeAudit = async (session, payload) => {
    if (!session) return false;
    try {
      const mod = await ctx.loader.import('@deepseek-ai/dsh-session');
      if (mod && typeof mod.appendPluginRecord === 'function') {
        mod.appendPluginRecord(session, 'plugin:medgate-evaluation/audit', payload);
        return true;
      }
    } catch (error) {}
    return false;
  };
  const appendFeedback = async (session, text) => {
    if (!session || typeof session.append !== 'function') return false;
    try {
      await session.append('user/message', { id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' });
      return true;
    } catch (error) { return false; }
  };
  const audPayload = (record) => ({
    candidateId: record.candidateId,
    veredict: record.veredict,
    verifiedClean: record.verifiedClean,
    revision: record.revision,
    artifactHash: record.artifactHash,
    defecCodes: record.defecCodes
  });
  ctx.tools.register({
    name: 'medgate_verify_candidate',
    description: 'Deterministically verify a candidate artifact against manifest and source data, returning per-detector pass/fail, defect codes, localized diagnostics, veredict and feedback state.',
    parameters: {
      type: 'object',
      properties: {
        artifact: { type: ['object', 'string'], description: 'Candidate artifact object, JSON string, or plain text/script string.' },
        manifest: { type: ['object', 'string'], description: 'Optional manifest object or JSON string with values, referenceDois and files hashes.' },
        sourceData: { type: ['object', 'string'], description: 'Optional source data object or JSON string with values.' },
        candidateId: { type: 'string', description: 'Optional stable candidate identifier used for re-verification and admission.' }
      },
      required: ['artifact']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const artifactRaw = parseArtifactArg(args.artifact);
      const manifest = args.manifest === undefined || args.manifest === null ? defaultManifest : parseObjectArg(args.manifest, 'manifest');
      const sourceData = args.sourceData === undefined || args.sourceData === null ? defaultSourceData : parseObjectArg(args.sourceData, 'sourceData');
      const requestedId = typeof args.candidateId === 'string' ? args.candidateId.trim() : '';
      const artifact = { ...artifactRaw };
      const candidateId = requestedId !== '' ? requestedId : (typeof artifact.candidateId === 'string' && artifact.candidateId.trim() !== '' ? artifact.candidateId.trim() : (typeof artifact.id === 'string' && artifact.id.trim() !== '' ? artifact.id.trim() : makeId('candidate')));
      artifact.candidateId = candidateId;
      const evaluation = evaluateArtifact(artifact, evalOptions(manifest, sourceData));
      const session = resolveSession(exec);
      const sessionId = session ? sessionIdOf(session) : sessionIdOf(null);
      const record = store.put(sessionId, evaluation, { at: Date.now() });
      const audited = session ? await writeAudit(session, audPayload(record)) : false;
      if (session && appendOnTool && emitFeedbackMessages && (record.veredict !== 'clean' || record.revision > 0)) {
        await appendFeedback(session, buildFeedbackMessage(record.candidateId, record));
      }
      return { ...record, sessionId, allowed: record.verifiedClean === true && record.veredict === 'clean', action: record.veredict === 'clean' ? 'advance' : 'block', audited };
    }
  });
  ctx.tools.register({
    name: 'medgate_check_admission',
    description: 'Read stored evaluation feedback for a candidate and allow or block downstream admission. Unknown candidates are refused.',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string', description: 'Candidate identifier previously evaluated by medgate_verify_candidate or the guarded tool hook.' }
      },
      required: ['candidateId']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const candidateId = typeof args.candidateId === 'string' ? args.candidateId.trim() : '';
      if (candidateId === '') throw new Error('candidateId must not be empty');
      const session = resolveSession(exec);
      const sessionId = session ? sessionIdOf(session) : sessionIdOf(null);
      const gate = store.canAdmit(sessionId, candidateId);
      return { ...gate, sessionId, action: gate.allowed ? 'advance' : 'block' };
    }
  });
  const service = {
    version: 1,
    detetors: detetors.slice(),
    evaluateArtifact,
    getFeedback: (sessionId, candidateId) => store.getFeedback(sessionId, candidateId),
    lastFeedback: (sessionId) => store.lastFeedback(sessionId),
    listFeedback: (sessionId) => store.listFeedback(sessionId),
    canAdmit: (sessionId, candidateId) => store.canAdmit(sessionId, candidateId),
    clearSession: (sessionId) => store.clearSession(sessionId)
  };
  ctx.provide('medgateEvaluation', service);
  ctx.effect(() => () => {
    store.clearAll();
    lastActiveSession = null;
  });
  ctx.on('session/event', (session, event) => {
    try {
      if (session) lastActiveSession = session;
      const effectiveSession = session ?? lastActiveSession;
      const type = event && event.type;
      if (type === 'tool/call') {
        const data = event.data ?? {};
        const msg = data.message ?? data;
        const callId = msg && msg.callId ? msg.callId : data.callId;
        const toolName = msg && (msg.name ?? msg.toolName) ? (msg.name ?? msg.toolName) : (data.toolName ?? data.name);
        if (effectiveSession && typeof callId === 'string' && callId !== '' && typeof toolName === 'string' && toolName !== '') {
          store.recordToolCall(sessionIdOf(effectiveSession), callId, toolName);
        }
        return;
      }
      if (type !== 'tool/result') return;
      const data = event.data ?? {};
      const msg = data.message ?? data;
      const callId = msg && msg.toolCallId ? msg.toolCallId : (data.toolCallId ?? (msg && msg.callId));
      const sid = sessionIdOf(effectiveSession);
      const mapped = typeof callId === 'string' && callId !== '' ? store.takeToolCall(sid, callId) : null;
      const toolName = mapped ?? (msg && (msg.toolName ?? msg.name)) ?? data.toolName ?? data.name ?? null;
      if (typeof toolName !== 'string' || toolName === '' || toolName.startsWith('medgate_')) return;
      if (guardedTools.length > 0 && !guardedTools.includes(toolName)) return;
      const text = extractTextContent((msg && msg.content !== undefined ? msg.content : data.content) ?? msg);
      if (!text || text.trim() === '') return;
      let parsedValue = null;
      try { parsedValue = JSON.parse(text); } catch (error) { parsedValue = null; }
      if (guardedTools.length === 0) {
        const looks = isObject(parsedValue) && (parsedValue.medgateCandidate === true || typeof parsedValue.candidateId === 'string');
        if (!looks) return;
      }
      const fallbackId = toolName + ':' + (typeof callId === 'string' && callId !== '' ? callId : makeId('call'));
      let artifact = parsedValue;
      if (artifact === null) artifact = { kind: 'text', text };
      else if (Array.isArray(artifact)) artifact = { kind: 'table', rows: artifact };
      else if (!isObject(artifact)) artifact = { kind: 'text', text: String(artifact) };
      artifact = { ...artifact };
      const cid = typeof artifact.candidateId === 'string' && artifact.candidateId.trim() !== '' ? artifact.candidateId.trim() : fallbackId;
      artifact.candidateId = cid;
      const evaluation = evaluateArtifact(artifact, evalOptions());
      const record = store.put(sid, evaluation, { at: Date.now() });
      const wantsFeed = record.veredict !== 'clean' || record.revision > 0;
      if (emitFeedbackMessages && wantsFeed && effectiveSession) appendFeedback(effectiveSession, buildFeedbackMessage(record.candidateId, record));
      if (effectiveSession) { writeAudit(effectiveSession, audPayload(record)).catch(() => {}); }
    } catch (error) {}
  });
}
