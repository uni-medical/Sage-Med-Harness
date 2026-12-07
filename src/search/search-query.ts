/** Small bilingual retrieval hints, not an ontology or evidence for capability equivalence. */
const HINTS: Array<[string, string]> = [
  ['文献检索', 'literature search'], ['文献搜索', 'literature search'], ['论文检索', 'paper search'],
  ['单细胞', 'single cell'], ['差异表达', 'differential expression'], ['基因集富集', 'gene set enrichment'],
  ['功能富集', 'functional enrichment'], ['蛋白质结构', 'protein structure'], ['蛋白结构', 'protein structure'],
  ['蛋白互作', 'protein interaction'], ['变异注释', 'variant annotation'], ['结构变异', 'structural variant'],
  ['基因组组装', 'genome assembly'], ['空间转录组', 'spatial transcriptomics'], ['临床试验', 'clinical trials'],
  ['分子对接', 'molecular docking'], ['结合口袋', 'binding pocket'], ['引文管理', 'citation management'],
  ['睡眠分析', 'sleep analysis'], ['长读长', 'long read'], ['序列比对', 'sequence alignment'],
  ['化合物', 'compound molecule'], ['靶点', 'target'], ['生物活性', 'bioactivity'],
  ['摘要', 'abstract'], ['表格', 'table'],
]
export function expandSearchQuery(query: string): string {
  if (/^(?:skill|mcp|cli|dsh-plugin|cap):/.test(query.trim())) return query
  const additions = HINTS.filter(([phrase]) => query.includes(phrase)).map(([, expansion]) => expansion)
  return [query, ...new Set(additions)].join(' ')
}

const OUTPUT_DELIMITER = /\b(?:returns?|outputs?|delivers?|produces?|exports?|saves?|writes?)\b|返回|输出|生成|导出|保存/i
const FORMATS = /\b(?:csv|tsv|jsonl?|xlsx|parquet|pdf|nifti|dicom|markdown|xml|fasta|fastq|vcf|png|jpeg|svg)\b/gi
const SEARCH_ACTION = /\b(?:search|find|query|look up|retrieve)\b|检索|搜索|查找/i
const LOOKUP_BY_ID = /\b(?:by|from|using|with|given)\s+(?:the\s+)?(?:pmids?|dois?|ids?|identifiers?|accession)\b|(?:按|根据|使用|给定)\s*(?:pmid|doi|id|编号)/i
const requestedArtifact = /\b(?:tables?|tabular)\b|表格/i
const WORDS = /[a-z0-9]+/g
const STOP = new Set(['a','an','and','as','each','file','files','for','in','into','of','on','or','the','them','to','with'])
const normalizeWord = (word: string) => word === 'summaries' ? 'summary' : word.endsWith('s') && !word.endsWith('ss') ? word.slice(0,-1) : word
export function directionTerms(value: string) {
  const text = /\p{Script=Han}/u.test(value) ? expandSearchQuery(value) : value
  return (text.toLowerCase().match(WORDS) ?? []).filter(word => !STOP.has(word)).map(normalizeWord)
}

/** An explicit deliverable supplies a directional preference for catalog I/O. */
export function queryDirection(query: string) {
  if (/^(?:skill|mcp|cli|dsh-plugin|cap):/.test(query)) return undefined
  const delimiter = OUTPUT_DELIMITER.exec(query)
  const direction = delimiter ?? /\b(?:as|to|into)\s+(?=(?:csv|tsv|jsonl?|xlsx|parquet|pdf|nifti|dicom|markdown|xml|fasta|fastq|vcf|png|jpeg|svg)\b)/i.exec(query)
  if (!direction) return undefined
  const input = query.slice(0, direction.index)
  const output = query.slice(direction.index + direction[0].length)
  const table = requestedArtifact.test(input) && /\bextract\b|提取|抽取/i.test(input)
  const outputTerms = new Set(directionTerms(output).slice(0, 16))
  if (table) outputTerms.add('table')
  if (!outputTerms.size) return undefined
  const inputFormats = [...new Set((input.toLowerCase().match(FORMATS) ?? []).map(normalizeWord))]
  return {outputTerms:[...outputTerms],inputFormats,queryInput:SEARCH_ACTION.test(input) && !LOOKUP_BY_ID.test(input),table}
}
