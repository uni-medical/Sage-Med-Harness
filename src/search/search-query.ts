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
]
export function expandSearchQuery(query: string): string {
  if (/^(?:skill|mcp|cli|dsh-plugin|cap):/.test(query.trim())) return query
  const additions = HINTS.filter(([phrase]) => query.includes(phrase)).map(([, expansion]) => expansion)
  return [query, ...new Set(additions)].join(' ')
}
