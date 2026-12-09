export const SEMANTIC_QUALITY_RULES = [
  '-Source Qualification Rules-',
  'Preserve explicit implementation status. If a Status section, frontmatter status, or How To Search heading says Planned or not yet implemented, explicitly say planned in the description. Incidental planned experiments are not implementation status. Do not override immutable callable metadata or imply runtime verification.',
  'Preserve roles and restrictions of named services: distinguish primary search from DOI lookup, metadata enrichment, retrieval, and local analysis. A service listed in a workflow is not necessarily a search engine.',
  'Use optional format only for an explicitly documented concrete file format, serialization, notation, or named in-memory data object such as fasta, json, smiles or anndata. Omit format for unknown representations; report, vector, table, numeric, bibliography and result categories belong in type, not format. Do not invent a format from the fact that a service is an API.',
  'Preserve alternatives, prerequisites and conditional outputs in the description when they change applicability. Semantic inputs and outputs do not replace the source API schema or its required parameters.',
  'If a source excerpt ends mid-section or mid-sentence, extract only supported content; do not claim exhaustive coverage or fill the missing text from memory.',
  '',
]
