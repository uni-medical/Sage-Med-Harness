// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'dsh-med-context-product-repo';
export const inject = ['systemPrompt'];

const PREFIX = 'dshMedProductRepo';
const SERVICE_NAME = `${PREFIX}:repository`;
const SECTION_NAME = `${PREFIX}:context`;
const CONTEXT_NAME = `${PREFIX}:state`;
const PRODUCT_KINDS = new Set([
  'free-text',
  'latex',
  'structured',
  'binary',
  'citations',
  'python-code',
  'numeric',
]);

function fail(message) {
  throw new TypeError(message);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} must be a non-empty string`);
  }
  return value;
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be a plain object`);
  }
  return value;
}

function assertStringArray(value, label) {
  if (!Array.isArray(value)) fail(`${label} must be an array`);
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      fail(`${label} must contain only non-empty strings`);
    }
  }
  return value;
}

function normalizeKind(kind) {
  if (!PRODUCT_KINDS.has(kind)) {
    fail(`unknown product kind: ${String(kind)}`);
  }
  return kind;
}

function normalizeLineRange(range) {
  if (range === undefined || range === null) return null;
  assertPlainObject(range, 'sourceLines');
  const { start, end } = range;
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    fail('sourceLines.start and sourceLines.end must be integers');
  }
  if (start < 1 || end < start) {
    fail('sourceLines must satisfy 1 <= start <= end');
  }
  return { start, end };
}

function normalizeSource(source) {
  assertPlainObject(source, 'source');
  const out = {};
  if (source.productId !== undefined) {
    out.productId = assertNonEmptyString(source.productId, 'source.productId');
  }
  if (source.codeProductId !== undefined) {
    out.codeProductId = assertNonEmptyString(source.codeProductId, 'source.codeProductId');
  }
  const lines = normalizeLineRange(source.sourceLines);
  if (lines) out.sourceLines = lines;
  if (source.note !== undefined) {
    out.note = assertNonEmptyString(source.note, 'source.note');
  }
  if (Object.keys(out).length === 0) {
    fail('source must declare at least one of productId, codeProductId, sourceLines, note');
  }
  return out;
}

function normalizeValue(kind, value) {
  if (kind === 'numeric') {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) fail('numeric product value must be finite');
      return value;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item !== 'number' || !Number.isFinite(item)) {
          fail('numeric product array must contain only finite numbers');
        }
      }
      return value.slice();
    }
    if (value !== null && typeof value === 'object') {
      const copy = {};
      for (const [k, v] of Object.entries(value)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          fail('numeric product object must contain only finite numbers');
        }
        copy[k] = v;
      }
      return copy;
    }
    fail('numeric product value must be a finite number, array of numbers, or object of numbers');
  }
  if (kind === 'binary') {
    if (value !== 0 && value !== 1 && value !== true && value !== false) {
      fail('binary product value must be 0, 1, true, or false');
    }
    return value === true || value === 1 ? 1 : 0;
  }
  if (kind === 'structured') {
    assertPlainObject(value, 'structured product value');
    return JSON.parse(JSON.stringify(value));
  }
  if (kind === 'citations') {
    if (!Array.isArray(value)) fail('citations product value must be an array');
    return value.map((item, index) => {
      assertPlainObject(item, `citations[${index}]`);
      return JSON.parse(JSON.stringify(item));
    });
  }
  return assertNonEmptyString(value, `${kind} product value`);
}

function renderValue(kind, value) {
  if (kind === 'structured' || kind === 'citations') {
    return JSON.stringify(value, null, 2);
  }
  if (kind === 'numeric') {
    return JSON.stringify(value);
  }
  if (kind === 'binary') {
    return value === 1 ? '1' : '0';
  }
  return String(value);
}

function renderSourceChain(sources) {
  if (!sources || sources.length === 0) return 'sources: (none declared)';
  const parts = sources.map((source) => {
    const bits = [];
    if (source.productId) bits.push(`product=${source.productId}`);
    if (source.codeProductId) bits.push(`code=${source.codeProductId}`);
    if (source.sourceLines) bits.push(`lines=${source.sourceLines.start}-${source.sourceLines.end}`);
    if (source.note) bits.push(`note=${source.note}`);
    return bits.join(' ');
  });
  return `sources: ${parts.join(' | ')}`;
}

export function createProductRepository() {
  const products = new Map();
  const steps = new Map();
  let activeStepId = null;

  function addProduct(input) {
    assertPlainObject(input, 'product');
    const stepId = assertNonEmptyString(input.stepId, 'product.stepId');
    const kind = normalizeKind(input.kind);
    const label = assertNonEmptyString(input.label, 'product.label');
    const value = normalizeValue(kind, input.value);
    const sources = input.sources === undefined ? [] : input.sources;
    if (!Array.isArray(sources)) fail('product.sources must be an array');
    const normalizedSources = sources.map(normalizeSource);
    const id = input.id === undefined ? `${PREFIX}-${randomUUID()}` : assertNonEmptyString(input.id, 'product.id');
    if (products.has(id)) fail(`duplicate product id: ${id}`);
    const record = {
      id,
      stepId,
      kind,
      label,
      value,
      sources: normalizedSources,
      asCodeInput: input.asCodeInput === true,
      createdAt: typeof input.createdAt === 'string' ? input.createdAt : null,
    };
    products.set(id, record);
    return record;
  }

  function getProduct(id) {
    assertNonEmptyString(id, 'product id');
    const record = products.get(id);
    if (!record) fail(`unknown product id: ${id}`);
    return record;
  }

  function listProducts(filter = {}) {
    assertPlainObject(filter, 'filter');
    const out = [];
    for (const record of products.values()) {
      if (filter.stepId !== undefined && record.stepId !== filter.stepId) continue;
      if (filter.kind !== undefined && record.kind !== filter.kind) continue;
      if (filter.asCodeInput !== undefined && record.asCodeInput !== filter.asCodeInput) continue;
      out.push(record);
    }
    return out;
  }

  function declareStep(input) {
    assertPlainObject(input, 'step');
    const stepId = assertNonEmptyString(input.stepId, 'step.stepId');
    const identity = assertNonEmptyString(input.identity, 'step.identity');
    const mission = assertNonEmptyString(input.mission, 'step.mission');
    const dependsOn = input.dependsOn === undefined ? [] : assertStringArray(input.dependsOn, 'step.dependsOn');
    const seen = new Set();
    for (const dep of dependsOn) {
      if (seen.has(dep)) fail(`duplicate dependency in step ${stepId}: ${dep}`);
      seen.add(dep);
      if (!products.has(dep)) fail(`step ${stepId} depends on unknown product: ${dep}`);
    }
    const record = { stepId, identity, mission, dependsOn: dependsOn.slice() };
    steps.set(stepId, record);
    // The step being declared is the conversation the host should materialize
    // for the next turn. callers may re-activate an earlier step explicitly.
    activeStepId = stepId;
    return record;
  }

  function getStep(stepId) {
    assertNonEmptyString(stepId, 'step id');
    const record = steps.get(stepId);
    if (!record) fail(`unknown step id: ${stepId}`);
    return record;
  }

  function activateStep(stepId) {
    assertNonEmptyString(stepId, 'step id');
    if (!steps.has(stepId)) fail(`unknown step id: ${stepId}`);
    activeStepId = stepId;
    return getStep(stepId);
  }

  function getActiveStepId() {
    return activeStepId;
  }

  function traceProduct(id) {
    assertNonEmptyString(id, 'product id');
    const root = getProduct(id);
    const visited = new Set();
    const chain = [];
    const queue = [root];
    while (queue.length > 0) {
      const current = queue.shift();
      if (visited.has(current.id)) continue;
      visited.add(current.id);
      chain.push({
        id: current.id,
        stepId: current.stepId,
        kind: current.kind,
        label: current.label,
        sources: current.sources.map((s) => ({ ...s })),
      });
      for (const source of current.sources) {
        if (source.productId && products.has(source.productId)) {
          queue.push(products.get(source.productId));
        }
        if (source.codeProductId && products.has(source.codeProductId)) {
          queue.push(products.get(source.codeProductId));
        }
      }
    }
    return chain;
  }

  function assembleMessages(stepId) {
    const step = getStep(stepId);
    const messages = [];
    messages.push({ role: 'system', content: step.identity });
    for (const depId of step.dependsOn) {
      const product = getProduct(depId);
      const body = [
        `[${product.kind}] ${product.label}`,
        renderValue(product.kind, product.value),
        renderSourceChain(product.sources),
      ].join('\n');
      messages.push({ role: 'user', content: body });
      messages.push({ role: 'assistant', content: `Acknowledged: ${product.label}.` });
    }
    messages.push({ role: 'user', content: step.mission });
    return messages;
  }

  function codeInputFiles(stepId) {
    const step = getStep(stepId);
    const files = [];
    for (const depId of step.dependsOn) {
      const product = getProduct(depId);
      if (!product.asCodeInput) continue;
      files.push({
        productId: product.id,
        kind: product.kind,
        label: product.label,
        content: renderValue(product.kind, product.value),
      });
    }
    return files;
  }

  function snapshot() {
    return {
      activeStepId,
      products: [...products.values()].map((p) => ({
        ...p,
        value: p.kind === 'structured' || p.kind === 'citations' || p.kind === 'numeric'
          ? JSON.parse(JSON.stringify(p.value))
          : p.value,
        sources: p.sources.map((s) => ({ ...s })),
      })),
      steps: [...steps.values()].map((s) => ({ ...s, dependsOn: s.dependsOn.slice() })),
    };
  }

  function restore(state) {
    assertPlainObject(state, 'state');
    if (!Array.isArray(state.products) || !Array.isArray(state.steps)) {
      fail('state must contain products and steps arrays');
    }
    products.clear();
    steps.clear();
    activeStepId = null;
    for (const raw of state.products) {
      addProduct(raw);
    }
    for (const raw of state.steps) {
      declareStep(raw);
    }
    if (state.activeStepId !== undefined && state.activeStepId !== null) {
      activateStep(state.activeStepId);
    }
    return snapshot();
  }

  return {
    addProduct,
    getProduct,
    listProducts,
    declareStep,
    getStep,
    activateStep,
    getActiveStepId,
    traceProduct,
    assembleMessages,
    codeInputFiles,
    snapshot,
    restore,
  };
}

/**
 * Render the repository catalogue for the system-role prompt section.
 * Only step ids and declared dependency ids appear here: product labels and
 * values stay out of the global section so undeclared products never leak.
 */
function renderRepositorySection(repo) {
  const snap = repo.snapshot();
  const lines = [
    'Product repository (controlled information flow):',
    `products: ${snap.products.length}`,
    `steps: ${snap.steps.length}`,
  ];
  for (const step of snap.steps) {
    lines.push(`- step ${step.stepId} depends on [${step.dependsOn.join(', ')}]`);
  }
  const activeStepId = repo.getActiveStepId();
  if (activeStepId) {
    const step = repo.getStep(activeStepId);
    lines.push('', `Current research step: ${step.stepId}`, step.identity);
  }
  return lines.join('\n');
}

/**
 * Render the prefilled conversation of the active step as dynamic runtime
 * context. DSH materializes context contributions as a USER-role runtime
 * snapshot; the declared product subset, its short acknowledgements and the
 * mission prompt keep their fixed order inside that snapshot, and nothing
 * outside the declared dependency subset is included.
 */
function renderStepContext(repo) {
  const activeStepId = repo.getActiveStepId();
  if (!activeStepId) return '';
  const step = repo.getStep(activeStepId);
  const lines = [`Prefilled conversation for research step ${step.stepId}.`];
  for (const depId of step.dependsOn) {
    const product = repo.getProduct(depId);
    lines.push('');
    lines.push(`USER: [${product.kind}] ${product.label}`);
    lines.push(renderValue(product.kind, product.value));
    lines.push(renderSourceChain(product.sources));
    lines.push('');
    lines.push(`ASSISTANT: Acknowledged: ${product.label}.`);
  }
  lines.push('');
  lines.push(`USER: ${step.mission}`);
  return lines.join('\n');
}

function installedRepository(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (!ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  try {
    return ctx.reflect.get(SERVICE_NAME);
  } catch {
    return undefined;
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') fail('ctx is required');
  assertPlainObject(config, 'config');
  // Loading the Plugin twice into one Profile must not register the prompt
  // contributions twice; the second apply observes the live service instead.
  const existing = installedRepository(ctx);
  if (existing) return existing;

  const repo = createProductRepository();

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: typeof config.order === 'number' ? config.order : 40,
      text: () => renderRepositorySection(repo),
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: typeof config.order === 'number' ? config.order : 41,
      text: () => renderStepContext(repo),
    });
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, repo);
  }

  return repo;
}