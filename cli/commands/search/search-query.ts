/** Bilingual retrieval glossary aligned with the public capability map, not an ontology or evidence for capability equivalence. */
const HINTS: Array<[string, string]> = [
  ['药物相互作用', 'drug interaction ddi'], ['空间转录组', 'spatial transcriptomics spatial'],
  ['基因集富集', 'gene set enrichment gsea'], ['蛋白质结构', 'protein structure pdb alphafold'],
  ['基因组组装', 'genome assembly'], ['生物标志物', 'biomarker'], ['评价反馈', 'evaluation feedback'],
  ['工具调用', 'tool call'], ['历史摘要', 'history summary'], ['知识图谱', 'knowledge graph'],
  ['电子病历', 'ehr electronic health record fhir'], ['医学影像', 'medical imaging dicom radiology'],
  ['生存分析', 'survival analysis survival'], ['不良反应', 'adverse event adverse reaction faers'],
  ['药物发现', 'drug discovery'], ['临床试验', 'clinical trial clinicaltrials'],
  ['神经肿瘤', 'neuro-oncology glioma brain tumor'], ['参考文献', 'reference citation bibliography'],
  ['文献检索', 'literature search pubmed'], ['文献搜索', 'literature search pubmed'],
  ['论文检索', 'paper search pubmed'], ['差异表达', 'differential expression deseq'],
  ['功能富集', 'functional enrichment gsea'], ['蛋白结构', 'protein structure pdb alphafold'],
  ['蛋白互作', 'protein interaction'], ['变异注释', 'variant annotation'],
  ['结构变异', 'structural variant'], ['分子对接', 'docking molecular docking'],
  ['结合口袋', 'binding pocket'], ['引文管理', 'citation management'],
  ['睡眠分析', 'sleep analysis'], ['序列比对', 'sequence alignment'],
  ['生物活性', 'bioactivity'], ['公共卫生', 'public health epidemiology'],
  ['生物信息', 'bioinformatics'], ['细胞类型', 'cell type'],
  ['单细胞', 'single-cell scrna single cell'], ['转录组', 'transcriptomics rna-seq expression'],
  ['基因组', 'genome genomics'], ['蛋白质', 'protein proteomics uniprot'],
  ['多组学', 'multi-omics multiomics'], ['微生物', 'microbiome microbial 16s'],
  ['知识库', 'knowledge base knowledgebase'], ['标识符', 'identifier'],
  ['可视化', 'visualization plot'], ['工作流', 'workflow pipeline'],
  ['智能体', 'agent'], ['上下文', 'context'], ['胶质瘤', 'glioma glioblastoma'],
  ['心血管', 'cardiovascular cardiology heart'], ['糖尿病', 'diabetes'],
  ['流行病', 'epidemiology'], ['化合物', 'compound molecule chemical'],
  ['细胞系', 'cell line cellosaurus'], ['罕见病', 'rare disease orphanet'],
  ['全切片', 'whole slide wsi'], ['相似性', 'similarity'],
  ['致病性', 'pathogenicity clinvar'], ['长读长', 'long read'],
  ['文献', 'literature paper pubmed'], ['论文', 'paper literature article pubmed'],
  ['摘要', 'abstract summary'], ['全文', 'full text fulltext'],
  ['引用', 'citation cite reference'], ['综述', 'review literature review'],
  ['检索', 'search query retrieve'], ['搜索', 'search'], ['查询', 'query lookup search'],
  ['证据', 'evidence'], ['指南', 'guideline'], ['临床', 'clinical'],
  ['患者', 'patient'], ['病历', 'medical record ehr clinical note'],
  ['诊断', 'diagnosis diagnostic'], ['疾病', 'disease'],
  ['症状', 'symptom phenotype'], ['表型', 'phenotype hpo'],
  ['肿瘤', 'tumor cancer oncology'], ['癌症', 'cancer oncology tumor'],
  ['神经', 'neuro neuroscience brain'], ['心脏', 'cardiac heart cardiology'],
  ['感染', 'infection infectious'], ['免疫', 'immune immunology'],
  ['精神', 'mental health psychiatry'], ['药物', 'drug pharmacology compound'],
  ['靶点', 'target drug target'], ['分子', 'molecule molecular'],
  ['毒性', 'toxicity admet'], ['基因', 'gene genomics'],
  ['变异', 'variant mutation vcf'], ['突变', 'mutation variant'],
  ['测序', 'sequencing ngs fastq'], ['细胞', 'cell'],
  ['抗体', 'antibody'], ['疫苗', 'vaccine'], ['预后', 'prognosis survival'],
  ['注释', 'annotation annotate'], ['蛋白', 'protein proteomics'],
  ['结构', 'structure pdb alphafold'], ['代谢', 'metabolomics metabolite metabolic'],
  ['通路', 'pathway kegg reactome'], ['富集', 'enrichment gsea'],
  ['组学', 'omics genomics transcriptomics proteomics'], ['表观', 'epigenomics methylation chip-seq'],
  ['影像', 'imaging image radiology'], ['图像', 'image imaging'],
  ['分割', 'segmentation segment'], ['病理', 'pathology histology whole slide'],
  ['放射', 'radiology'], ['超声', 'ultrasound'],
  ['心电', 'ecg electrocardiogram'], ['脑电', 'eeg'], ['信号', 'signal'],
  ['数据库', 'database db'], ['本体', 'ontology'], ['术语', 'terminology ontology vocabulary'],
  ['统计', 'statistics statistical'], ['写作', 'writing manuscript'],
  ['报告', 'report reporting'], ['翻译', 'translation translate'],
  ['下载', 'download'], ['批量', 'batch'], ['预测', 'prediction predict'],
  ['分类', 'classification classify'], ['模型', 'model'],
  ['流程', 'pipeline workflow'], ['追踪', 'track trace citation'],
  ['读取', 'read fetch parse'], ['记忆', 'memory'],
  ['编排', 'orchestration'], ['评测', 'evaluation benchmark'],
  ['反馈', 'feedback'], ['权限', 'permission'], ['治理', 'governance permission'],
  ['表格', 'table'],
]
export function expandSearchQuery(query: string): string {
  if (/^(?:skill|mcp|cli|dsh-plugin|cap):/.test(query.trim())) return query
  const seen = new Set<string>()
  const additions: string[] = []
  for (const [phrase, expansion] of HINTS) {
    if (!query.includes(phrase)) continue
    for (const term of expansion.split(/\s+/)) {
      const key = term.toLowerCase()
      if (key && !seen.has(key)) { seen.add(key); additions.push(term) }
    }
  }
  return additions.length ? `${query} ${additions.join(' ')}` : query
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
