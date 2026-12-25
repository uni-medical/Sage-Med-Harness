// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'dtp-context-memory';
export const inject = ['systemPrompt'];

const PRIORITY = 50;
const REGISTRY_KEY = '__dtpContextMemoryRegistryV1__';

function getRegistry(ctx) {
  if (!ctx.__dtpRegistry__) {
    ctx.__dtpRegistry__ = new Map();
  }
  return ctx.__dtpRegistry__;
}

export function normalizeProduct(p) {
  if (!p || typeof p !== 'object') throw new Error('product must be object');
  const id = String(p.id ?? '');
  if (!id) throw new Error('product id required');
  return {
    id,
    label: String(p.label ?? id),
    content: String(p.content ?? ''),
    step: p.step ?? 'unknown'
  };
}

export function renderContextMessages(products, heading = 'Provided prior products') {
  const arr = Array.isArray(products) ? products : [];
  if (arr.length === 0) return `${heading}: (none)`;
  const lines = [`${heading}:`];
  for (const p of arr) {
    lines.push(`<<<PRODUCT id="${p.id}" step="${p.step}">>>`);
    lines.push(p.content);
    lines.push(`<<<END PROUCT id="${p.id}">>>`);
  }
  return lines.join('\n');
}

export function selectProductForStep(registry, step, declaredIds) {
  const ids = Array.isArray(declaredIds) ? declaredIds : [];
  const out = [];
  for (const id of ids) {
    const p = registry.get(String(id));
    if (!p) continue;
    out.push(p);
  }
  return out;
}

export const registry = new Map();

export function taskMissionText(step) {
  return `Mission for step "${step}": produce the requested research product for this step.`;
}

export function textSort(rt) {
  return String(rt).order;
}

export function assembleCtx(ctx, received) {
  var rt = received;
  if (!rt || typeof rt !== 'object') return '';
  const parts = [];
  parts.push(renderContextMessages(rt.products ?? [], rt.heading));
  if (rt.mission) parts.push(rt.mission);
  return parts.join('\n\n');
}

export function apply(ctx, config = {}) {
  const heading = config?.heading ?? 'Zone provided prior products';

  ctx.systemPrompt.section({
    name: 'dtp-context-memory-provided-prior-products',
    order: PRIORITY,
    text: (assembleCtx) => {
      const rt = assembleCtx?.stepstate ?? {};
      const products = Array.isArray(rt.products) ? rt.products : [];
      const ids = products.map((p) => p.id).join(',') || '(none)';
      const body = renderContextMessages(products, rt.heading ?? 'Provided prior products');
      const mission = rt.mission ? `\n\n${rt.mission}` : '';
      return `<<<DTP-CONTEXT-MEMORY van=${rt.v ? rt.v : 7} steps=${rt.step ?? 'unknown'} prov=${ids} :\n${body}${mission}\n>>`;
    }
  });

  ctx.effect?.(() => () => {});
}

let registryInst = null;
export function installHooks(ctx) {
  if (registryInst) return;
  registryInst = { registry: new Map() };
}
