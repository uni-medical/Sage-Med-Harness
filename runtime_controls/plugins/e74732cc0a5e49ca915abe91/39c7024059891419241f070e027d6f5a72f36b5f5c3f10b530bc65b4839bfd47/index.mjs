// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'deepevidence-evidence-graph-memory';
export const inject = ['systemPrompt'];

export const ENTITY_TYPES = Object.freeze([
  'GENE',
  'PROTEIN',
  'DISEASE',
  'PHENOTYPE',
  'CHEMICAL',
  'DRUG',
  'CELL_LINE',
  'TISSUE',
  'PATHWAY',
  'GENE_SET',
  'PAPER',
  'FINDING',
]);

export const RELATION_PREDICATES = Object.freeze([
  'ACTIVATES',
  'INHIBITS',
  'BINDS',
  'PHOSPHORYLATES',
  'REGULATES_EXPRESSION',
  'MEMBER_OF_PATHWAY',
  'HAS_GENESET_MEMBER',
  'EXPRESSED_IN',
  'ASSOCIATED_WITH',
  'CO_OCCURS',
  'SUPPORTS',
  'REFUTES',
  'INCONCLUSIVE_FOR',
  'CITES',
  'DERIVED_FROM_KG',
]);

const CURIE_PREFIXES = Object.freeze([
  'HGNC',
  'NCBIGene',
  'UniProtKB',
  'DOID',
  'MESH',
  'UMLS',
  'CHEBI',
  'DRUGBANK',
  'CELLOSAURUS',
  'REACTOME',
  'KEGG',
  'GO',
  'MSIGDB',
  'PMID',
]);

const CURIE_RE = new RegExp('^(' + CURIE_PREFIXES.join('|') + '):[A-Za-z0-9_.\\-]+$');
const KG_PROVENANCE_RE = /^KG:[A-Za-z0-9_.\-]+@[A-Za-z0-9_.\-]+$/;
const PMID_PROVENANCE_RE = /^PMID:[0-9]+$/;

const DEFAULT_MAX_NEW_ENTITIES = 10;
const DEFAULT_MAX_NEW_RELATIONS = 16;
const DEFAULT_MAX_OBSERVATIONS_PER_NODE = 32;
const DEFAULT_MAX_OBSERVATION_WORDS = 30;
const DEFAULT_PROMPT_MAX_ENTITIES = 24;
const DEFAULT_PROMPT_MAX_RELATIONS = 32;

export function normalizeLabel(label) {
  if (typeof label !== 'string') return '';
  return label.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function isCanonicalCurie(id) {
  return typeof id === 'string' && CURIE_RE.test(id);
}

export function isValidProvenance(provenance) {
  if (typeof provenance !== 'string') return false;
  return PMID_PROVENANCE_RE.test(provenance) || KG_PROVENANCE_RE.test(provenance);
}

export function countWords(text) {
  if (typeof text !== 'string') return 0;
  const trimmed = text.trim();
  if (trimmed === '') return 0;
  return trimmed.split(/\s+/).length;
}

export function validateEntityInput(input) {
  const errors = [];
  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['entity must be an object'] };
  }
  if (typeof input.type !== 'string' || !ENTITY_TYPES.includes(input.type)) {
    errors.push('entity.type must be one of ' + ENTITY_TYPES.join('|'));
  }
  if (typeof input.label !== 'string' || input.label.trim() === '') {
    errors.push('entity.label must be a non-empty string');
  } else if (countWords(input.label) > 5 || input.label.trim().length > 40) {
    errors.push('entity.label must be <=5 words and <=40 characters');
  }
  if (input.id !== undefined && input.id !== null) {
    if (typeof input.id !== 'string' || !isCanonicalCurie(input.id)) {
      errors.push('entity.id must be a canonical CURIE when provided');
    }
  }
  if (input.type === 'PAPER') {
    const idOk = typeof input.id === 'string' && /^PMID:[0-9]+$/.test(input.id);
    const labelOk = typeof input.label === 'string' && input.label.startsWith('PMID:');
    if (!idOk && !labelOk) {
      errors.push('PAPER entities must use a PMID: identifier or a label starting with PMID:');
    }
  }
  if (!isValidProvenance(input.provenance)) {
    errors.push('entity.provenance must be PMID:<digits> or KG:<name@version>');
  }
  if (input.observation !== undefined && input.observation !== null) {
    if (typeof input.observation !== 'string') {
      errors.push('entity.observation must be a string when provided');
    } else if (countWords(input.observation) > DEFAULT_MAX_OBSERVATION_WORDS) {
      errors.push('entity.observation must be <=30 words');
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateRelationInput(input) {
  const errors = [];
  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['relation must be an object'] };
  }
  if (typeof input.predicate !== 'string' || !RELATION_PREDICATES.includes(input.predicate)) {
    errors.push('relation.predicate must be one of ' + RELATION_PREDICATES.join('|'));
  }
  if (typeof input.subject !== 'string' || input.subject.trim() === '') {
    errors.push('relation.subject must be a non-empty string');
  }
  if (typeof input.object !== 'string' || input.object.trim() === '') {
    errors.push('relation.object must be a non-empty string');
  }
  if (!isValidProvenance(input.provenance)) {
    errors.push('relation.provenance must be PMID:<digits> or KG:<name@version>');
  }
  if (input.conflictGroup !== undefined && input.conflictGroup !== null) {
    if (typeof input.conflictGroup !== 'string' || input.conflictGroup.trim() === '') {
      errors.push('relation.conflictGroup must be a non-empty string when provided');
    }
  }
  return { ok: errors.length === 0, errors };
}

export function createEvidenceGraph(options = {}) {
  const maxNewEntities = Number.isInteger(options.maxNewEntities) && options.maxNewEntities > 0
    ? options.maxNewEntities
    : DEFAULT_MAX_NEW_ENTITIES;
  const maxNewRelations = Number.isInteger(options.maxNewRelations) && options.maxNewRelations > 0
    ? options.maxNewRelations
    : DEFAULT_MAX_NEW_RELATIONS;
  const maxObservationsPerNode = Number.isInteger(options.maxObservationsPerNode) && options.maxObservationsPerNode > 0
    ? options.maxObservationsPerNode
    : DEFAULT_MAX_OBSERVATIONS_PER_NODE;

  const nodes = new Map();
  const byCurie = new Map();
  const byLabel = new Map();
  const relations = [];
  const relationKeys = new Set();
  let cycleNewEntities = 0;
  let cycleNewRelations = 0;
  let cycleMergedEntities = 0;
  let cycleMergedRelations = 0;
  let cycleRejected = 0;

  function resolveNodeKey(ref) {
    if (typeof ref !== 'string') return null;
    if (byCurie.has(ref)) return byCurie.get(ref);
    const norm = normalizeLabel(ref);
    if (byLabel.has(norm)) return byLabel.get(norm);
    return null;
  }

  function addEntity(input) {
    const check = validateEntityInput(input);
    if (!check.ok) {
      cycleRejected += 1;
      return { ok: false, reason: 'invalid-entity', errors: check.errors };
    }
    const curie = typeof input.id === 'string' ? input.id : null;
    const normLabel = normalizeLabel(input.label);
    let existingKey = null;
    if (curie && byCurie.has(curie)) existingKey = byCurie.get(curie);
    else if (byLabel.has(normLabel)) existingKey = byLabel.get(normLabel);

    if (existingKey) {
      const node = nodes.get(existingKey);
      if (curie && !node.ids.includes(curie)) {
        node.ids.push(curie);
        byCurie.set(curie, existingKey);
      }
      if (input.observation && typeof input.observation === 'string') {
        const obs = input.observation.trim();
        if (obs !== '' && !node.observations.some((o) => o.text === obs && o.provenance === input.provenance)) {
          if (node.observations.length >= maxObservationsPerNode) {
            node.observations.shift();
          }
          node.observations.push({ text: obs, provenance: input.provenance });
        }
      }
      if (!node.provenance.includes(input.provenance)) {
        node.provenance.push(input.provenance);
      }
      cycleMergedEntities += 1;
      return { ok: true, merged: true, key: existingKey, node };
    }

    if (cycleNewEntities >= maxNewEntities) {
      cycleRejected += 1;
      return { ok: false, reason: 'merge-cycle-entity-limit', limit: maxNewEntities };
    }

    const key = randomUUID();
    const node = {
      key,
      type: input.type,
      label: input.label.trim(),
      ids: curie ? [curie] : [],
      observations: input.observation && typeof input.observation === 'string' && input.observation.trim() !== ''
        ? [{ text: input.observation.trim(), provenance: input.provenance }]
        : [],
      provenance: [input.provenance],
    };
    nodes.set(key, node);
    if (curie) byCurie.set(curie, key);
    if (!byLabel.has(normLabel)) byLabel.set(normLabel, key);
    cycleNewEntities += 1;
    return { ok: true, merged: false, key, node };
  }

  function addRelation(input) {
    const check = validateRelationInput(input);
    if (!check.ok) {
      cycleRejected += 1;
      return { ok: false, reason: 'invalid-relation', errors: check.errors };
    }
    const subjectKey = resolveNodeKey(input.subject);
    const objectKey = resolveNodeKey(input.object);
    if (!subjectKey) {
      cycleRejected += 1;
      return { ok: false, reason: 'unknown-subject', subject: input.subject };
    }
    if (!objectKey) {
      cycleRejected += 1;
      return { ok: false, reason: 'unknown-object', object: input.object };
    }
    const conflictGroup = typeof input.conflictGroup === 'string' ? input.conflictGroup.trim() : null;
    const dedupeKey = [subjectKey, input.predicate, objectKey, input.provenance, conflictGroup || ''].join('|');
    if (relationKeys.has(dedupeKey)) {
      cycleMergedRelations += 1;
      return { ok: true, merged: true, dedupeKey };
    }
    if (cycleNewRelations >= maxNewRelations) {
      cycleRejected += 1;
      return { ok: false, reason: 'merge-cycle-relation-limit', limit: maxNewRelations };
    }
    const relation = {
      subjectKey,
      objectKey,
      predicate: input.predicate,
      provenance: input.provenance,
      conflictGroup,
      dedupeKey,
    };
    relations.push(relation);
    relationKeys.add(dedupeKey);
    cycleNewRelations += 1;
    return { ok: true, merged: false, relation };
  }

  function addEntities(list) {
    if (!Array.isArray(list)) {
      return { ok: false, reason: 'entities-must-be-array', results: [] };
    }
    const results = list.map((item) => addEntity(item));
    return { ok: results.every((r) => r.ok), results };
  }

  function addRelations(list) {
    if (!Array.isArray(list)) {
      return { ok: false, reason: 'relations-must-be-array', results: [] };
    }
    const results = list.map((item) => addRelation(item));
    return { ok: results.every((r) => r.ok), results };
  }

  function retrieve(query = {}) {
    const typeFilter = typeof query.type === 'string' ? query.type : null;
    const labelFilter = typeof query.label === 'string' ? normalizeLabel(query.label) : null;
    const predicateFilter = typeof query.predicate === 'string' ? query.predicate : null;
    const limit = Number.isInteger(query.limit) && query.limit > 0 ? query.limit : 50;

    const matchedNodes = [];
    for (const node of nodes.values()) {
      if (typeFilter && node.type !== typeFilter) continue;
      if (labelFilter) {
        const norm = normalizeLabel(node.label);
        if (!norm.includes(labelFilter)) continue;
      }
      matchedNodes.push(node);
      if (matchedNodes.length >= limit) break;
    }
    const matchedKeys = new Set(matchedNodes.map((n) => n.key));
    const matchedRelations = relations.filter((rel) => {
      if (predicateFilter && rel.predicate !== predicateFilter) return false;
      if (matchedKeys.size === 0) return true;
      return matchedKeys.has(rel.subjectKey) || matchedKeys.has(rel.objectKey);
    }).slice(0, limit);

    return {
      nodes: matchedNodes.map((n) => ({
        key: n.key,
        type: n.type,
        label: n.label,
        ids: [...n.ids],
        observations: n.observations.map((o) => ({ ...o })),
        provenance: [...n.provenance],
      })),
      relations: matchedRelations.map((r) => ({ ...r })),
    };
  }

  function stats() {
    return {
      nodeCount: nodes.size,
      relationCount: relations.length,
      // Model-facing aliases keep stats() consistent with the injected summary vocabulary.
      entities: nodes.size,
      relations: relations.length,
      cycleNewEntities,
      cycleNewRelations,
      cycleMergedEntities,
      cycleMergedRelations,
      cycleRejected,
      limits: { maxNewEntities, maxNewRelations, maxObservationsPerNode },
    };
  }

  function resetCycle() {
    cycleNewEntities = 0;
    cycleNewRelations = 0;
    cycleMergedEntities = 0;
    cycleMergedRelations = 0;
    cycleRejected = 0;
  }

  function renderSummary(opts = {}) {
    const maxEntities = Number.isInteger(opts.maxEntities) && opts.maxEntities > 0
      ? opts.maxEntities
      : DEFAULT_PROMPT_MAX_ENTITIES;
    const maxRelations = Number.isInteger(opts.maxRelations) && opts.maxRelations > 0
      ? opts.maxRelations
      : DEFAULT_PROMPT_MAX_RELATIONS;
    const nodeList = [...nodes.values()];
    if (nodeList.length === 0) {
      return 'Evidence graph is empty. Record entities and relations with provenance before concluding.';
    }
    const labelOf = (key) => {
      const node = nodes.get(key);
      return node ? node.label : key;
    };
    const lines = [];
    lines.push('Evidence graph: ' + nodeList.length + ' entities, ' + relations.length + ' relations.');
    lines.push('Entities:');
    for (const node of nodeList.slice(0, maxEntities)) {
      const idPart = node.ids.length > 0 ? ' [' + node.ids.join(', ') + ']' : '';
      const obsPart = node.observations.length > 0 ? ' :: ' + node.observations[node.observations.length - 1].text : '';
      lines.push('- ' + node.type + ' ' + node.label + idPart + obsPart);
    }
    if (nodeList.length > maxEntities) {
      lines.push('- ... ' + (nodeList.length - maxEntities) + ' more entities');
    }
    if (relations.length > 0) {
      lines.push('Relations:');
      for (const rel of relations.slice(0, maxRelations)) {
        const conflict = rel.conflictGroup ? ' {conflict_group:' + rel.conflictGroup + '}' : '';
        lines.push('- ' + labelOf(rel.subjectKey) + ' -' + rel.predicate + '-> ' + labelOf(rel.objectKey) + ' (' + rel.provenance + ')' + conflict);
      }
      if (relations.length > maxRelations) {
        lines.push('- ... ' + (relations.length - maxRelations) + ' more relations');
      }
    }
    return lines.join('\n');
  }

  return {
    addEntity,
    addEntities,
    addRelation,
    addRelations,
    retrieve,
    stats,
    resetCycle,
    renderSummary,
  };
}

export function apply(ctx, config = {}) {
  const graph = createEvidenceGraph({
    maxNewEntities: config.maxNewEntities,
    maxNewRelations: config.maxNewRelations,
    maxObservationsPerNode: config.maxObservationsPerNode,
  });
  const promptMaxEntities = Number.isInteger(config.promptMaxEntities) && config.promptMaxEntities > 0
    ? config.promptMaxEntities
    : DEFAULT_PROMPT_MAX_ENTITIES;
  const promptMaxRelations = Number.isInteger(config.promptMaxRelations) && config.promptMaxRelations > 0
    ? config.promptMaxRelations
    : DEFAULT_PROMPT_MAX_RELATIONS;

  const service = {
    addEntity: (input) => graph.addEntity(input),
    addEntities: (list) => graph.addEntities(list),
    addRelation: (input) => graph.addRelation(input),
    addRelations: (list) => graph.addRelations(list),
    retrieve: (query) => graph.retrieve(query),
    stats: () => graph.stats(),
    resetCycle: () => graph.resetCycle(),
    renderSummary: (opts) => graph.renderSummary(opts),
  };

  ctx.provide('deepevidenceEvidenceGraph', service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: 'deepevidence-evidence-graph',
      order: 40,
      text: () => {
        const summary = graph.renderSummary({ maxEntities: promptMaxEntities, maxRelations: promptMaxRelations });
        return [
          'Evidence graph memory protocol (DeepEvidence-derived, deterministic layer):',
          '- Store only normalized biomedical entities with canonical CURIEs when available; deduplicate by ID or normalized label.',
          '- Use the controlled predicate set; direction is always subject -> object.',
          '- Every node and relation must carry provenance (PMID:<digits> or KG:<name@version>).',
          '- Query the graph before adding; update observations instead of creating duplicate nodes.',
          '- Keep conflicting findings as separate relations tagged with a conflict_group.',
          '- Respect per-cycle limits on new entities and relations.',
          '',
          summary,
        ].join('\n');
      },
    });
  }

  return service;
}
