// LOCKED: false
export const name = 'ctxmem-assembly';
export const inject = ['systemPrompt'];
export const serviceName = 'ctxmemAssembly';
export const sectionName = 'ctxmem-assembly-state';
export const ownershipThreshold = 0.7;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch (error) { return String(value); }
}

function sessionIdOf(value, fallback = 'default') {
  let sid;
  if (isObject(value)) sid = value.sessionId ?? value.session?.id ?? value.agent?.session?.id;
  else sid = value;
  if (sid === undefined || sid === null || String(sid).trim() === '') return fallback;
  return String(sid);
}

function sessionIdFromAssemble(context) {
  if (!isObject(context)) return null;
  let sid = context.sessionId;
  if (sid === undefined && typeof context.session === 'string') sid = context.session;
  if (sid === undefined && isObject(context.session)) sid = context.session.id;
  if (sid === undefined) sid = context.agent?.session?.id ?? context.agent?.sessionId;
  if (sid === undefined) sid = context.request?.sessionId;
  if (sid === undefined || sid === null || String(sid).trim() === '') return null;
  return String(sid);
}

function tokenizeName(value) {
  const text = textOf(value).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return text.split(/[^a-z0-9]+/).filter((part) => part.length > 0);
}

function protectedFromTool(tool) {
  const full = new Set();
  const tokens = new Set();
  for (const raw of [tool?.name, tool?.server]) {
    const text = textOf(raw).trim().toLowerCase();
    if (!text) continue;
    full.add(text);
    for (const token of tokenizeName(text)) tokens.add(token);
  }
  return { full, tokens };
}

function candidateNamesTool(value, protectedNames) {
  const text = textOf(value).trim().toLowerCase();
  if (!text) return false;
  if (protectedNames.full.has(text)) return true;
  const tokens = tokenizeName(text);
  if (tokens.length === 0) return false;
  if (tokens.length === 1) return protectedNames.tokens.has(tokens[0]);
  if (/[\/\\.]/.test(text)) return false;
  return tokens.every((token) => protectedNames.tokens.has(token));
}

function valueKey(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return textOf(value).trim();
}

export function countWrites(requestText, value) {
  const hay = textOf(requestText).toLowerCase();
  const needle = valueKey(value).toLowerCase();
  if (!needle) return 0;
  const wordStart = /[a-z0-9]/.test(needle[0]);
  const wordEnd = /[a-z0-9]/.test(needle[needle.length - 1]);
  let count = 0;
  let from = 0;
  while (from <= hay.length - needle.length) {
    const index = hay.indexOf(needle, from);
    if (index < 0) break;
    const before = index > 0 ? hay[index - 1] : '';
    const after = hay[index + needle.length] ?? '';
    const okBefore = !wordStart || !/[a-z0-9]/.test(before);
    const okAfter = !wordEnd || !/[a-z0-9]/.test(after);
    if (okBefore && okAfter) count += 1;
    from = index + Math.max(1, needle.length);
  }
  return count;
}

export function writtenCapacity(requestText, value) {
  const count = countWrites(requestText, value);
  return count > 0 ? count : 1;
}

export function firstChars(value, limit = 1200) {
  const text = textOf(value);
  const numeric = Number(limit);
  const size = Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : 1200;
  return text.slice(0, size);
}

function normalizeSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const out = [];
  for (const step of list) {
    if (!isObject(step)) continue;
    out.push({ call: textOf(step.call), result: firstChars(step.result, 1200) });
  }
  return out;
}

function normalizeInput(input) {
  const source = isObject(input) ? input : {};
  const toolSource = isObject(source.tool) ? source.tool : {};
  const schemaSource = source.schema ?? toolSource.schema ?? toolSource.parameters ?? {};
  return {
    sessionId: sessionIdOf(source, 'default'),
    request: textOf(source.request),
    tool: {
      name: textOf(toolSource.name),
      server: textOf(toolSource.server),
      description: textOf(toolSource.description)
    },
    schema: isObject(schemaSource) ? schemaSource : {},
    environment: isObject(source.environment) ? source.environment : {},
    steps: normalizeSteps(source.steps),
    setted: Array.isArray(source.setted ?? source.settled) ? (source.setted ?? source.settled).filter((item) => isObject(item)) : []
  };
}

function effectiveSchema(prop) {
  if (!isObject(prop)) return {};
  let schema = prop;
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.find((item) => item !== 'null');
    schema = { ...schema, type: nonNull };
  }
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const group = Array.isArray(schema.anyOf) ? schema.anyOf : schema.oneOf;
    const found = group.find((item) => isObject(item) && item.type !== 'null');
    if (found) schema = { ...schema, ...found, description: schema.description ?? found.description };
  }
  return schema;
}

function argumentKind(argName, prop) {
  const schema = effectiveSchema(prop);
  const type = schema.type;
  if (type === 'boolean') return 'boolean';
  if (type === 'integer' || type === 'number') return 'number';
  if (type === 'array') return 'list';
  if (type === 'object') return 'object';
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (schema.enum.every((item) => typeof item === 'number')) return 'number';
    if (schema.enum.every((item) => typeof item === 'boolean')) return 'boolean';
  }
  const hint = (textOf(argName) + ' ' + textOf(schema.format) + ' ' + textOf(schema.description)).toLowerCase();
  if (/column|field|header/.test(hint)) return 'column';
  if (/path|file|folder|directory|dir\b/.test(hint) || schema.format === 'path') return 'path';
  return 'free';
}

function propertyEntries(schema) {
  if (!isObject(schema) || !isObject(schema.properties)) return [];
  const out = [];
  for (const [argName, prop] of Object.entries(schema.properties)) {
    if (!isObject(prop)) continue;
    out.push({ arg: argName, prop, kind: argumentKind(argName, prop) });
  }
  return out;
}

function coerceCandidate(value, kind) {
  if (value === null || value === undefined) return null;
  let source = value;
  if (typeof source === 'string') {
    source = source.trim();
    if (!source) return null;
  }
  if (kind === 'number') {
    if (typeof source === 'number') return Number.isFinite(source) ? source : null;
    if (typeof source === 'boolean') return null;
    const cleaned = String(source).replace(/,/g, '').trim();
    if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) return null;
    const number = Number(cleaned);
    return Number.isFinite(number) ? number : null;
  }
  if (kind === 'boolean') {
    if (typeof source === 'boolean') return source;
    const text = String(source).trim().toLowerCase();
    if (['true', 'on', 'yes', 'enable'].includes(text)) return true;
    if (['false', 'off', 'no', 'disable'].includes(text)) return false;
    return null;
  }
  if (kind === 'object' || kind === 'list') {
    if (isObject(source) || Array.isArray(source)) return textOf(source);
    return String(source);
  }
  return String(source);
}

function looksLikePath(value) {
  const text = textOf(value).trim();
  if (!text) return false;
  if (/[\/\\]/.test(text)) return true;
  return /^[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}$/.test(text) && !/^-?\d+(?:\.\d+)?$/.test(text);
}

function extractQuoted(text) {
  const out = [];
  const re = /[\x22\x27\x60]([^\x22\x27\x60\n]{1,300})[\x22\x27\x60]/g;
  let match;
  while ((match = re.exec(text)) !== null) out.push(match[1]);
  return out;
}

function extractPaths(text) {
  const out = [];
  const re = /(?:~|\.{0,2})?(?:\/?[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,8}/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const found = match[0].trim();
    if (found && !/^-?\d+(?:\.\d+)?$/.test(found)) out.push(found);
  }
  return out;
}

function extractNumbers(text) {
  const out = [];
  const re = /-?\d+(?:\.\d+)?/g;
  let match;
  while ((match = re.exec(text)) !== null) out.push(match[0]);
  return out;
}

const NUMBER_WORD_MAP = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20
};

function extractWordNumbers(text) {
  const out = [];
  const re = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const number = NUMBER_WORD_MAP[match[0].toLowerCase()];
    if (number !== undefined) out.push(number);
  }
  return out;
}

function extractRanges(text) {
  const out = [];
  const re = /(-?\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(-?\d+(?:\.\d+)?)/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    out.push(match[1]);
    out.push(match[2]);
  }
  return out;
}

function extractIdentifiers(text) {
  const out = [];
  const re = /\b[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+\b|\b(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{4,}\b/g;
  let match;
  while ((match = re.exec(text)) !== null) out.push(match[0]);
  return out;
}

function normalizeLabel(value) {
  return textOf(value).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function extractLabels(text) {
  const map = new Map();
  const re = /(?:^|[\s,;])([A-Za-z][A-Za-z0-9 _-]{0,30})\s*[:=]\s*([^\n;]{1,200})/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const label = normalizeLabel(match[1]);
    const value = match[2].trim().replace(/^[\x22\x27\x60]+|[\x22\x27\x60]+$/g, '');
    if (!label || !value) continue;
    if (!map.has(label)) map.set(label, []);
    map.get(label).push(value);
  }
  return map;
}

function labelsForArg(text, argName) {
  const map = extractLabels(text);
  const argNorm = normalizeLabel(argName);
  const out = [];
  for (const [label, values] of map) {
    if (label === argNorm || argNorm.endsWith('_' + label)) {
      for (const value of values) out.push(value);
    }
  }
  return out;
}

function extractNamePhrases(text) {
  const out = [];
  const re = /(?:named|called|name|search(?:\s+for)?|query)\s+([A-Za-z][A-Za-z0-9'-]*(?:\s+[A-Za-z][A-Za-z0-9'-]*){0,2})/gi;
  let match;
  while ((match = re.exec(text)) !== null) out.push(match[1].trim());
  return out;
}

function extractArrayItems(text) {
  const out = [];
  const re = /\[([^\[\]\n]{1,500})\]/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    for (const part of match[1].split(/[,|]/)) {
      const item = part.trim().replace(/^[\x22\x27\x60]+|[\x22\x27\x60]+$/g, '');
      if (item) out.push(item);
    }
  }
  return out;
}

function extractObjectWholes(text) {
  const out = [];
  const re = /\{([^\{\}\n]{1,500})\}/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    try {
      const parsed = JSON.parse('{' + match[1] + '}');
      if (isObject(parsed)) out.push(JSON.stringify(parsed));
    } catch (error) {}
  }
  return out;
}

function extractBooleans(text) {
  const out = [];
  const re = /\b(true|false|on|off|yes|no|enable|disable)\b/gi;
  const map = { true: true, on: true, yes: true, enable: true, false: false, off: false, no: false, disable: false };
  let match;
  while ((match = re.exec(text)) !== null) {
    const value = map[match[0].toLowerCase()];
    if (value !== undefined) out.push(value);
  }
  return out;
}

function extractRequestCandidates(request, argName, prop, kind) {
  const out = [];
  const add = (value) => { if (value !== undefined && value !== null) out.push(value); };
  for (const quoted of extractQuoted(request)) add(quoted);
  for (const labeled of labelsForArg(request, argName)) {
    if (kind === 'column' || kind === 'list') {
      for (const part of labeled.split(/[,|]/)) {
        const item = part.trim();
        if (item) add(item);
      }
    } else if (kind === 'path') {
      const paths = extractPaths(labeled);
      if (paths.length > 0) for (const found of paths) add(found);
      else if (!/[,\s]/.test(labeled)) add(labeled);
    } else add(labeled);
  }
  if (kind === 'number') {
    for (const number of extractNumbers(request)) add(number);
    for (const number of extractWordNumbers(request)) add(number);
    for (const number of extractRanges(request)) add(number);
  } else if (kind === 'boolean') {
    for (const flag of extractBooleans(request)) add(flag);
  } else if (kind === 'path') {
    for (const path of extractPaths(request)) add(path);
  } else if (kind === 'column') {
    for (const id of extractIdentifiers(request)) add(id);
    for (const item of extractArrayItems(request)) add(item);
  } else if (kind === 'list') {
    for (const item of extractArrayItems(request)) add(item);
    for (const id of extractIdentifiers(request)) add(id);
    for (const number of extractNumbers(request)) add(number);
  } else if (kind === 'object') {
    for (const whole of extractObjectWholes(request)) add(whole);
  } else {
    for (const id of extractIdentifiers(request)) add(id);
    for (const path of extractPaths(request)) add(path);
    for (const item of extractArrayItems(request)) add(item);
  }
  if (kind !== 'boolean' && /\b(?:name|search|query|title)\b/i.test(argName + ' ' + textOf(prop?.description))) {
    for (const phrase of extractNamePhrases(request)) add(phrase);
  }
  return out;
}

const UNIT_DEFS = {
  ms: [0.001, 'time'], s: [1, 'time'], min: [60, 'time'], h: [3600, 'time'],
  mm: [0.001, 'length'], cm: [0.01, 'length'], m: [1, 'length'], km: [1000, 'length'],
  mg: [0.001, 'mass'], g: [1, 'mass'], kg: [1000, 'mass'],
  ml: [0.001, 'volume'], l: [1, 'volume']
};

function targetUnitOf(argName, prop) {
  const text = (textOf(argName) + ' ' + textOf(prop?.description)).toLowerCase();
  const units = ['min', 'ms', 'mm', 'cm', 'km', 'kg', 'mg', 'ml', 's', 'h', 'm', 'g', 'l'];
  for (const unit of units) {
    const re = new RegExp('(?:^|[^a-z])' + unit + '(?:$|[^a-z])');
    if (re.test(text)) return unit;
  }
  return null;
}

function deriveRequestCandidates(request, argName, prop, kind) {
  const out = [];
  if (kind === 'number') {
    let match;
    const percentRe = /(-?\d+(?:\.\d+)?)\s*(?:%|percent\b)/gi;
    while ((match = percentRe.exec(request)) !== null) {
      const number = Number(match[1]);
      if (Number.isFinite(number)) out.push(Number((number / 100).toPrecision(12)));
    }
    const fractionRe = /\b(\d+)\s*\/\s*(\d+)\b/g;
    while ((match = fractionRe.exec(request)) !== null) {
      const numerator = Number(match[1]);
      const denominator = Number(match[2]);
      if (denominator !== 0 && Number.isFinite(numerator) && Number.isFinite(denominator)) {
        out.push(Number((numerator / denominator).toPrecision(12)));
      }
    }
    const target = targetUnitOf(argName, prop);
    if (target) {
      const unitRe = /(-?\d+(?:\.\d+)?)\s*(min|ms|mm|cm|km|kg|mg|ml|s|h|m|g|l)\b/gi;
      while ((match = unitRe.exec(request)) !== null) {
        const sourceUnit = match[2].toLowerCase();
        const sourceDef = UNIT_DEFS[sourceUnit];
        const targetDef = UNIT_DEFS[target];
        if (!sourceDef || !targetDef || sourceDef[1] !== targetDef[1] || sourceUnit === target) continue;
        const number = Number(match[1]);
        if (!Number.isFinite(number)) continue;
        const converted = Number((number * sourceDef[0] / targetDef[0]).toPrecision(12));
        if (Number.isFinite(converted)) out.push(converted);
      }
    }
  } else if (kind === 'path') {
    const dirs = [];
    const dirRe = /(?:~|\.{0,2})?(?:\/?[A-Za-z0-9_.-]+\/)+/g;
    let match;
    while ((match = dirRe.exec(request)) !== null) dirs.push(match[0]);
    const files = extractPaths(request).filter((path) => !/[\/\\]/.test(path) && looksLikePath(path));
    for (const dir of dirs) {
      for (const file of files) {
        const joined = (dir.endsWith('/') ? dir : dir + '/') + file;
        if (!request.includes(joined)) out.push(joined);
      }
    }
  }
  return out;
}

function extractSchemaCandidates(prop) {
  const out = [];
  if (!isObject(prop)) return out;
  if (Array.isArray(prop.enum)) for (const value of prop.enum) out.push(value);
  if (prop.const !== undefined) out.push(prop.const);
  if (isObject(prop.items)) for (const value of extractSchemaCandidates(prop.items)) out.push(value);
  const description = textOf(prop.description);
  if (!description) return out;
  for (const quoted of extractQuoted(description)) out.push(quoted);
  let match;
  const keywordRe = /(?:one of|values?|options?|allowed|either|choices?)\s*[:=]\s*([^\n.;]{1,300})/gi;
  while ((match = keywordRe.exec(description)) !== null) {
    for (const part of match[1].split(/[,|]|\bor\b/i)) {
      const item = part.trim().replace(/^[\x22\x27\x60]+|[\x22\x27\x60]+$/g, '').replace(/[.;]+$/g, '');
      if (item && item.length <= 80) out.push(item);
    }
  }
  const pipeRe = /\(([^()\n|]{1,40}(?:\|[^()\n|]{1,40})+)\)/g;
  while ((match = pipeRe.exec(description)) !== null) {
    for (const part of match[1].split('|')) {
      const item = part.trim();
      if (item) out.push(item);
    }
  }
  return out;
}

function headersFromEnvironment(environment) {
  const map = new Map();
  if (!isObject(environment)) return map;
  const addMap = (obj) => {
    if (!isObject(obj)) return;
    for (const [path, value] of Object.entries(obj)) {
      if (!path) continue;
      let headers = [];
      if (Array.isArray(value)) headers = value;
      else if (typeof value === 'string') headers = value.split(',');
      else if (isObject(value) && Array.isArray(value.headers)) headers = value.headers;
      const cleaned = headers.map((item) => textOf(item).trim()).filter((item) => item.length > 0);
      if (cleaned.length > 0) map.set(path, cleaned);
    }
  };
  addMap(environment.csvHeaders);
  addMap(environment.headersByPath);
  return map;
}

function extractEnvironmentCandidates(environment, argName, kind, contextKeys, headerMap) {
  const out = [];
  if (!isObject(environment)) return out;
  const valuesByArg = isObject(environment.valuesByArgument) ? environment.valuesByArgument : null;
  if (valuesByArg && valuesByArg[argName] !== undefined) {
    const values = Array.isArray(valuesByArg[argName]) ? valuesByArg[argName] : [valuesByArg[argName]];
    for (const value of values) out.push(value);
  }
  if (kind === 'column' && contextKeys.size > 0) {
    for (const [path, headers] of headerMap) {
      if (!contextKeys.has(path.toLowerCase())) continue;
      for (const header of headers) out.push(header);
    }
  }
  return out;
}

function tryJson(text) {
  try { return { ok: true, value: JSON.parse(text) }; } catch (error) { return { ok: false }; }
}

function collectJsonValues(node, values, keys) {
  if (Array.isArray(node)) {
    for (const item of node) collectJsonValues(item, values, keys);
    return;
  }
  if (isObject(node)) {
    for (const [key, value] of Object.entries(node)) {
      keys.push(key);
      collectJsonValues(value, values, keys);
    }
    return;
  }
  if (node !== null && node !== undefined) values.push(node);
}

function extractStepCandidates(steps, argName, prop, kind) {
  const out = [];
  for (const step of steps) {
    const text = textOf(step.result);
    if (!text) continue;
    const parsed = tryJson(text);
    if (parsed.ok) {
      const values = [];
      const keys = [];
      collectJsonValues(parsed.value, values, keys);
      for (const key of keys) out.push(key);
      for (const value of values) out.push(value);
      continue;
    }
    for (const quoted of extractQuoted(text)) out.push(quoted);
    for (const path of extractPaths(text)) out.push(path);
    for (const id of extractIdentifiers(text)) out.push(id);
    for (const number of extractNumbers(text)) out.push(number);
    for (const line of text.split('\n')) {
      for (const cell of line.split(',')) {
        const item = cell.trim().replace(/^[\x22\x27\x60]+|[\x22\x27\x60]+$/g, '');
        if (!item || item.length > 120 || /[{}\[\]:]/.test(item)) continue;
        if (kind === 'path' && !looksLikePath(item)) continue;
        if (kind === 'column' && /\s/.test(item)) continue;
        out.push(item);
      }
    }
  }
  return out;
}

function buildStateText(view) {
  const lines = [
    '[' + sectionName + ':state]',
    'Request: ' + view.request,
    'Tool name: ' + view.tool.name,
    'Tool description: ' + view.tool.description
  ];
  if (view.steps.length > 0) {
    lines.push('Earlier steps:');
    for (let index = 0; index < view.steps.length; index += 1) {
      const step = view.steps[index];
      lines.push('Step ' + (index + 1) + ' call: ' + step.call);
      lines.push('Step ' + (index + 1) + ' result (first 1,200 chars): ' + step.result);
    }
  } else {
    lines.push('Earlier steps: none');
  }
  lines.push('Candidate boundary: only request, fixed-rule, schema, environment, and prior-step sources; tool/server name words are not offered.');
  if (view.settled.length > 0) {
    lines.push('Settled arguments: ' + view.settled.map((item) => item.argument + '=' + JSON.stringify(item.value)).join('; '));
  }
  if (view.usedValues.length > 0) {
    lines.push('Used values (visible; exhausted values cannot be picked again):');
    for (const used of view.usedValues) {
      lines.push('- ' + JSON.stringify(used.value) + ' used=' + used.used + '/' + used.capacity + (used.exhausted ? ' exhausted' : ''));
    }
  } else {
    lines.push('Used values: none');
  }
  for (const question of view.questions) {
    lines.push('Question argument=' + JSON.stringify(question.argument) + ' kind=' + question.kind + ':');
    if (question.candidates.length === 0) {
      lines.push('- (no selectable candidates)');
    } else {
      for (const candidate of question.candidates) {
        lines.push('- option ' + JSON.stringify(candidate.value) + ' [source=' + candidate.source + ']');
      }
    }
  }
  for (const ownership of view.ownershipQuestions) {
    lines.push('Ownership question value=' + JSON.stringify(ownership.value) + ' claimed by arguments [' + ownership.arguments.map((arg) => JSON.stringify(arg)).join(', ') + ']; accept only if probability reaches ' + ownership.threshold + '.');
  }
  return lines.join('\n');
}

export function buildQuestionState(input = {}) {
  const normalized = normalizeInput(input);
  const protectedNames = protectedFromTool(normalized.tool);
  const args = propertyEntries(normalized.schema);
  const argInfo = new Map();
  for (const info of args) argInfo.set(info.arg, info);
  const capacityCache = new Map();
  const capacityOf = (value) => {
    const key = valueKey(value);
    if (!capacityCache.has(key)) capacityCache.set(key, writtenCapacity(normalized.request, value));
    return capacityCache.get(key);
  };
  const setted = [];
  const usedTotal = new Map();
  const usedValue = new Map();
  for (const item of normalized.setted) {
    const arg = textOf(item.argument);
    const info = argInfo.get(arg);
    if (!info) continue;
    if (setted.some((entry) => entry.argument === arg)) continue;
    const value = coerceCandidate(item.value, info.kind);
    if (value === null) continue;
    const key = valueKey(value);
    const capacity = capacityOf(value);
    const used = usedTotal.get(key) ?? 0;
    if (used >= capacity) continue;
    setted.push({ argument: arg, value });
    usedTotal.set(key, used + 1);
    if (!usedValue.has(key)) usedValue.set(key, value);
  }
  const headerMap = headersFromEnvironment(normalized.environment);
  const contextKeys = new Set();
  for (const path of extractPaths(normalized.request)) contextKeys.add(path.toLowerCase());
  for (const path of deriveRequestCandidates(normalized.request, '', {}, 'path')) contextKeys.add(path.toLowerCase());
  for (const entry of setted) {
    const text = textOf(entry.value);
    if (!text) continue;
    if (looksLikePath(text) || headerMap.has(text) || headerMap.has(text.toLowerCase())) contextKeys.add(text.toLowerCase());
  }
  const questions = [];
  const claimants = new Map();
  for (const info of args) {
    if (setted.some((entry) => entry.argument === info.arg)) continue;
    const raw = [];
    for (const value of extractRequestCandidates(normalized.request, info.arg, info.prop, info.kind)) raw.push({ value, source: 'request' });
    for (const value of deriveRequestCandidates(normalized.request, info.arg, info.prop, info.kind)) raw.push({ value, source: 'fixed-rule' });
    for (const value of extractSchemaCandidates(info.prop)) raw.push({ value, source: 'schema' });
    for (const value of extractEnvironmentCandidates(normalized.environment, info.arg, info.kind, contextKeys, headerMap)) raw.push({ value, source: 'environment' });
    for (const value of extractStepCandidates(normalized.steps, info.arg, info.prop, info.kind)) raw.push({ value, source: 'prior-step' });
    const candidates = [];
    const seen = new Set();
    for (const item of raw) {
      if (candidateNamesTool(item.value, protectedNames)) continue;
      const value = coerceCandidate(item.value, info.kind);
      if (value === null) continue;
      if (typeof value === 'string' && value.trim() === '') continue;
      const key = valueKey(value);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const capacity = capacityOf(value);
      const used = usedTotal.get(key) ?? 0;
      if (used >= capacity) continue;
      candidates.push({ value, source: item.source });
      if (!claimants.has(key)) claimants.set(key, { value, args: [], argSet: new Set() });
      const claim = claimants.get(key);
      if (!claim.argSet.has(info.arg)) {
        claim.argSet.add(info.arg);
        claim.args.push(info.arg);
      }
    }
    questions.push({ argument: info.arg, kind: info.kind, candidates });
  }
  const usedValues = [];
  for (const [key, value] of usedValue) {
    const used = usedTotal.get(key) ?? 0;
    const capacity = capacityOf(value);
    usedValues.push({ value, used, capacity, exhausted: used >= capacity });
  }
  const ownershipQuestions = [];
  for (const [key, claim] of claimants) {
    if (claim.args.length < 2) continue;
    const used = usedTotal.get(key) ?? 0;
    const capacity = capacityOf(claim.value);
    const remaining = capacity - used;
    if (remaining > 0 && claim.args.length > remaining) {
      ownershipQuestions.push({ value: claim.value, arguments: claim.args.slice(), threshold: ownershipThreshold, remainingCapacity: remaining });
    }
  }
  const view = {
    sessionId: normalized.sessionId,
    request: normalized.request,
    tool: { name: normalized.tool.name, description: normalized.tool.description },
    steps: normalized.steps,
    setted,
    settled: setted,
    questions,
    usedValues,
    ownershipQuestions
  };
  view.stateText = buildStateText(view);
  return view;
}

export function ownershipAccepted(probability) {
  if (typeof probability !== 'number' || !Number.isFinite(probability) || probability < 0 || probability > 1) {
    throw new Error('probability must be a finite number in [0,1]');
  }
  return probability >= ownershipThreshold;
}

export function settleAnswer(input, answer) {
  const before = buildQuestionState(input);
  const arg = textOf(answer?.argument);
  const question = before.questions.find((item) => item.argument === arg);
  if (!question) {
    const already = before.settled.some((item) => item.argument === arg);
    return { accepted: false, reason: already ? 'already-settled' : 'unknown-argument', view: before };
  }
  if (answer === undefined || answer === null || answer.value === undefined || answer.value === null) {
    return { accepted: false, reason: 'invalid-value', view: before };
  }
  const value = coerceCandidate(answer.value, question.kind);
  if (value === null) return { accepted: false, reason: 'invalid-value', view: before };
  const key = valueKey(value);
  if (before.ownershipQuestions.some((item) => valueKey(item.value) === key)) {
    return { accepted: false, reason: 'ownership-required', view: before };
  }
  const offer = question.candidates.find((item) => valueKey(item.value) === key);
  if (!offer) return { accepted: false, reason: 'not-allowed', view: before };
  const nextInput = {
    ...(isObject(input) ? input : {}),
    setted: [...(Array.isArray(input?.setted) ? input.setted : []), { argument: arg, value: offer.value }]
  };
  const nextView = buildQuestionState(nextInput);
  return { accepted: true, reason: 'accepted', argument: arg, value: offer.value, input: { ...nextInput, setted: nextView.setted }, view: nextView };
}

export function resolveOwnershipAnswer(input, answer) {
  const accepted = ownershipAccepted(answer?.probability);
  const before = buildQuestionState(input);
  const arg = textOf(answer?.argument);
  const key = valueKey(answer?.value);
  const question = before.ownershipQuestions.find((item) => valueKey(item.value) === key);
  if (!question) return { accepted: false, reason: 'no-ownership-issue', view: before };
  if (!question.arguments.includes(arg)) return { accepted: false, reason: 'argument-not-contending', view: before };
  if (!accepted) return { accepted: false, reason: 'below-threshold', view: before };
  const nextInput = {
    ...(isObject(input) ? input : {}),
    setted: [...(Array.isArray(input?.setted) ? input.setted : []), { argument: arg, value: question.value }]
  };
  const nextView = buildQuestionState(nextInput);
  const recorded = nextView.settled.some((item) => item.argument === arg && valueKey(item.value) === valueKey(question.value));
  if (!recorded) return { accepted: false, reason: 'capacity-exhausted', view: before };
  return { accepted: true, reason: 'accepted', argument: arg, value: question.value, input: { ...nextInput, setted: nextView.setted }, view: nextView };
}

export function apply(ctx, config = {}) {
  const store = new Map();
  let activeSessionId = null;
  const service = {
    prepare(input = {}) {
      const sid = sessionIdOf(input, 'default');
      const normalized = normalizeInput({ ...(isObject(input) ? input : {}), sessionId: sid });
      const view = buildQuestionState(normalized);
      store.set(sid, { input: { ...normalized, setted: view.setted }, view });
      activeSessionId = sid;
      return view;
    },
    settel(input = {}) {
      const sid = sessionIdOf(input, 'default');
      const record = store.get(sid);
      if (!record) return { accepted: false, reason: 'no-prepared-state', view: null };
      const result = settleAnswer(record.input, { argument: input?.argument, value: input?.value });
      if (result.accepted) {
        record.input = result.input;
        record.view = result.view;
        activeSessionId = sid;
      }
      return { accepted: result.accepted, reason: result.reason, view: result.view };
    },
    resolveOwnership(input = {}) {
      const sid = sessionIdOf(input, 'default');
      const record = store.get(sid);
      if (!record) return { accepted: false, reason: 'no-prepared-state', view: null };
      const result = resolveOwnershipAnswer(record.input, { value: input?.value, argument: input?.argument, probability: input?.probability });
      if (result.accepted) {
        record.input = result.input;
        record.view = result.view;
        activeSessionId = sid;
      }
      return { accepted: result.accepted, reason: result.reason, view: result.view };
    },
    get(sessionId) {
      const sid = sessionIdOf(sessionId, '');
      if (!sid) return null;
      const record = store.get(sid);
      return record ? record.view : null;
    },
    clear(sessionId) {
      if (sessionId === undefined || sessionId === null || String(sessionId).trim() === '') {
        store.clear();
        activeSessionId = null;
        return;
      }
      const sid = String(sessionId);
      store.delete(sid);
      if (activeSessionId === sid) activeSessionId = null;
    }
  };
  const provideService = typeof ctx.provide === 'function' ? ctx.provide.bind(ctx) : (typeof ctx.provide === 'function' ? ctx.provide.bind(ctx) : null);
  if (provideService) provideService(serviceName, service);
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      store.clear();
      activeSessionId = null;
    });
  }
  ctx.systemPrompt.section({
    name: sectionName,
    order: 60,
    text: (assembleContext) => {
      const sid = sessionIdFromAssemble(assembleContext);
      const record = sid !== null ? store.get(sid) : (activeSessionId !== null ? store.get(activeSessionId) : null);
      return record ? record.view.stateText : '';
    }
  });
  return;
}
