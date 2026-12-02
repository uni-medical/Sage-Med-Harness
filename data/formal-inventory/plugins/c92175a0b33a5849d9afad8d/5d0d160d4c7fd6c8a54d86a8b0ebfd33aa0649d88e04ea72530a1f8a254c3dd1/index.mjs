// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'drugmcts-layered-context';
export const inject = ['systemPrompt'];

const PREFIX = 'drugmcts-layered-context';
const SECTION_NAME = `${PREFIX}:protocol`;
const CONTEXT_NAME = `${PREFIX}:ledger`;
const SERVICE_NAME = `${PREFIX}:ledger`;

export const STAGES = ['A1_retrieval', 'A2_molecule_analysis', 'A3_molecule_selection', 'A4_interaction_analysis', 'A5_protein_selection', 'A6_end'];

const STAGE_LABEL = {
  A1_retrieval: 'A1 Retrieval',
  A2_molecule_analysis: 'A2 Molecule Analysis',
  A3_molecule_selection: 'A3 Molecule Selection',
  A4_interaction_analysis: 'A4 Interaction Analysis',
  A5_protein_selection: 'A5 Protein Selection',
  A6_end: 'A6 End',
};

const PROPERTY_FIELDS = [
  ['chiralCenters', 'chiral centers'],
  ['murckoScaffold', 'Murcko scaffold'],
  ['functionalGroups', 'functional groups'],
  ['molecularWeight', 'molecular weight (Da)'],
  ['logP', 'logP'],
  ['polarSurfaceArea', 'polar surface area (A^2)'],
  ['hBondDonors', 'H-bond donors'],
  ['hBondAcceptors', 'H-bond acceptors'],
  ['rotatableBonds', 'rotatable bonds'],
  ['heavyAtomCount', 'heavy atom count'],
];

const SMILES_ALLOWED = /^[A-Za-z0-9@+\-\[\]()=#$:/.%\\*]+$/;

export function normalizeSmiles(value) {
  if (typeof value !== 'string') {
    throw new TypeError('smiles must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error('smiles must not be empty');
  }
  if (trimmed.length > 4096) {
    throw new Error('smiles exceeds 4096 characters');
  }
  if (!SMILES_ALLOWED.test(trimmed)) {
    throw new Error('smiles contains characters outside the SMILES alphabet');
  }
  return trimmed;
}

function formatScalar(value) {
  if (value === null || value === undefined) return 'unknown';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'unknown';
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
  }
  if (typeof value === 'string') {
    const t = value.trim();
    return t.length === 0 ? 'unknown' : t;
  }
  if (Array.isArray(value)) {
    const items = value.map((v) => (typeof v === 'string' ? v.trim() : String(v))).filter((v) => v.length > 0);
    return items.length === 0 ? 'unknown' : items.join(', ');
  }
  return 'unknown';
}

export function buildMolecularPropertyReport(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('molecular property input must be an object');
  }
  const smiles = normalizeSmiles(input.smiles);
  const props = input.properties;
  if (props === null || typeof props !== 'object' || Array.isArray(props)) {
    throw new TypeError('properties must be an object');
  }
  const lines = [`Molecule: ${smiles}`];
  let known = 0;
  for (const [key, label] of PROPERTY_FIELDS) {
    const rendered = formatScalar(props[key]);
    if (rendered !== 'unknown') known += 1;
    lines.push(`- ${label}: ${rendered}`);
  }
  const missing = PROPERTY_FIELDS.length - known;
  lines.push(`Coverage: ${known}/${PROPERTY_FIELDS.length} properties resolved, ${missing} unknown.`);
  return { smiles, text: lines.join('\n'), knownFields: known, missingFields: missing };
}

export function formatPocketParagraph(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('pocket input must be an object');
  }
  const proteinId = typeof input.proteinId === 'string' ? input.proteinId.trim() : '';
  if (proteinId.length === 0) {
    throw new Error('proteinId is required');
  }
  const pdbId = typeof input.pdbId === 'string' ? input.pdbId.trim() : '';
  const contacts = Array.isArray(input.contacts) ? input.contacts : [];
  const parts = [];
  parts.push(`Binding pocket of ${proteinId}${pdbId ? ` (PDB ${pdbId})` : ''}.`);
  if (contacts.length === 0) {
    parts.push('No residue-level contacts were supplied for this pocket.');
  } else {
    const described = contacts.map((c) => {
      if (c === null || typeof c !== 'object') {
        throw new TypeError('each contact must be an object');
      }
      const residue = typeof c.residue === 'string' ? c.residue.trim() : '';
      if (residue.length === 0) {
        throw new Error('contact residue is required');
      }
      const type = typeof c.interactionType === 'string' && c.interactionType.trim().length > 0 ? c.interactionType.trim() : 'unspecified interaction';
      const dist = typeof c.distance === 'number' && Number.isFinite(c.distance) ? ` at ${Math.round(c.distance * 100) / 100} A` : '';
      return `${residue} via ${type}${dist}`;
    });
    parts.push(`Residues in contact: ${described.join('; ')}.`);
  }
  if (typeof input.volume === 'number' && Number.isFinite(input.volume)) {
    parts.push(`Pocket volume: ${Math.round(input.volume * 100) / 100} A^3.`);
  }
  return { proteinId, pdbId: pdbId || null, text: parts.join(' '), contactCount: contacts.length };
}

export function formatLiteratureSnippets(input) {
  if (!Array.isArray(input)) {
    throw new TypeError('literature input must be an array');
  }
  const seen = new Set();
  const out = [];
  for (const item of input) {
    if (item === null || typeof item !== 'object') {
      throw new TypeError('each literature item must be an object');
    }
    const pmid = typeof item.pmid === 'string' ? item.pmid.trim() : '';
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const abstract = typeof item.abstract === 'string' ? item.abstract.trim() : '';
    if (pmid.length === 0 && title.length === 0) {
      throw new Error('literature item requires pmid or title');
    }
    const key = pmid.length > 0 ? `pmid:${pmid}` : `title:${title.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const head = pmid.length > 0 ? `PMID ${pmid}` : 'PMID unknown';
    const body = abstract.length > 0 ? abstract : 'abstract not supplied';
    out.push(`${head}${title.length > 0 ? ` - ${title}` : ''}: ${body}`);
  }
  return { text: out.join('\n'), count: out.length };
}

function clip(text, budget) {
  if (budget === null || budget === undefined) return { text, truncated: false };
  if (!Number.isInteger(budget) || budget < 0) {
    throw new TypeError('tokenBudget must be a non-negative integer or null');
  }
  if (text.length <= budget) return { text, truncated: false };
  const marker = '\n[truncated]';
  const keep = Math.max(0, budget - marker.length);
  return { text: text.slice(0, keep) + marker, truncated: true };
}

export function composeStageContext(entries, options = {}) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array');
  }
  const tokenBudget = options.tokenBudget === undefined ? null : options.tokenBudget;
  const ordered = [];
  for (const stage of STAGES) {
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') {
        throw new TypeError('each entry must be an object');
      }
      if (!STAGES.includes(entry.stage)) {
        throw new Error(`unknown stage: ${String(entry.stage)}`);
      }
      if (entry.stage === stage) ordered.push(entry);
    }
  }
  const blocks = ordered.map((entry) => {
    const label = STAGE_LABEL[entry.stage];
    const body = typeof entry.text === 'string' ? entry.text : '';
    return `## ${label}\n${body}`;
  });
  const joined = blocks.join('\n\n');
  const { text, truncated } = clip(joined, tokenBudget);
  return { text, stageCount: ordered.length, truncated };
}

export function summarizeLedger(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array');
  }
  const counts = {};
  for (const stage of STAGES) counts[stage] = 0;
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') {
      throw new TypeError('each entry must be an object');
    }
    if (!STAGES.includes(entry.stage)) {
      throw new Error(`unknown stage: ${String(entry.stage)}`);
    }
    counts[entry.stage] += 1;
  }
  const missing = STAGES.filter((s) => counts[s] === 0);
  return { counts, missingStages: missing, total: entries.length };
}

function createLedger() {
  const entries = [];
  return {
    append(stage, text, meta) {
      if (!STAGES.includes(stage)) {
        throw new Error(`unknown stage: ${String(stage)}`);
      }
      if (typeof text !== 'string' || text.trim().length === 0) {
        throw new Error('entry text must be a non-empty string');
      }
      const record = {
        id: randomUUID(),
        stage,
        text,
        meta: meta && typeof meta === 'object' ? { ...meta } : {},
        seq: entries.length,
      };
      entries.push(record);
      return { ...record, meta: { ...record.meta } };
    },
    list() {
      return entries.map((e) => ({ ...e, meta: { ...e.meta } }));
    },
    clear() {
      entries.length = 0;
    },
    size() {
      return entries.length;
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const tokenBudget = config && config.tokenBudget !== undefined ? config.tokenBudget : null;
  if (tokenBudget !== null && (!Number.isInteger(tokenBudget) || tokenBudget < 0)) {
    throw new TypeError('config.tokenBudget must be a non-negative integer or null');
  }
  const ledger = createLedger();

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: [
      'Layered scientific context protocol (DrugMCTS-inspired, adapted):',
      '1. Scientific data: raw identifiers and structured records (SMILES, PDB ids, residue contacts, PMIDs).',
      '2. Hybrid scientific-general data: deterministic textual renderings of those records (property reports, pocket paragraphs, literature snippets).',
      '3. General data: the accumulated stage ledger passed downstream.',
      'Record each stage with the ledger service before relying on it. Never invent property values, pocket contacts, or citations; mark them unknown instead.',
    ].join('\n'),
  });

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    // The ledger is the mechanism itself, not optional deployment context.
    required: true,
    text: () => {
      const entries = ledger.list();
      if (entries.length === 0) {
        return 'Layered context ledger is empty; no stage records have been appended yet.';
      }
      const summary = summarizeLedger(entries);
      const composed = composeStageContext(entries, { tokenBudget });
      const header = `Layered context ledger: ${summary.total} record(s); stages present: ${STAGES.filter((s) => summary.counts[s] > 0).join(', ') || 'none'}; missing stages: ${summary.missingStages.join(', ') || 'none'}.`;
      return `${header}\n\n${composed.text}`;
    },
  });

  const service = {
    stages: [...STAGES],
    append(stage, text, meta) {
      return ledger.append(stage, text, meta);
    },
    appendMoleculeReport(stage, input, meta) {
      const report = buildMolecularPropertyReport(input);
      return ledger.append(stage, report.text, { ...meta, kind: 'molecule-report', smiles: report.smiles });
    },
    appendPocketParagraph(stage, input, meta) {
      const pocket = formatPocketParagraph(input);
      return ledger.append(stage, pocket.text, { ...meta, kind: 'pocket', proteinId: pocket.proteinId });
    },
    appendLiterature(stage, items, meta) {
      const lit = formatLiteratureSnippets(items);
      if (lit.count === 0) {
        throw new Error('no literature items to append');
      }
      return ledger.append(stage, lit.text, { ...meta, kind: 'literature', count: lit.count });
    },
    snapshot(options = {}) {
      const entries = ledger.list();
      return composeStageContext(entries, { tokenBudget: options.tokenBudget === undefined ? tokenBudget : options.tokenBudget });
    },
    summary() {
      return summarizeLedger(ledger.list());
    },
    entries() {
      return ledger.list();
    },
    clear() {
      ledger.clear();
    },
  };

  ctx.provide(SERVICE_NAME, service);
  return service;
}