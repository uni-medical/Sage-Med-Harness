// LOCKED: false
import assert from 'node:assert/strict'
import {DOMParser, type Element, type Node} from '@xmldom/xmldom'
import {intakeHash} from '../entry/entry-intake-state.js'
import {object, text} from '../metaharness/manifest.js'
import {callHarnessModel, loadSettings} from '../metaharness/settings.js'
import {workflowHttpGet} from '../workflow/workflow-http.js'
import type {PaperMaterial} from './index.js'

const api = 'https://www.ebi.ac.uk/europepmc/webservices/rest/'
const ncbiEfetchApi = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi'
const pmcidPattern = /^PMC[1-9][0-9]{0,11}$/
const blockTags = new Set(['title', 'p', 'caption', 'list-item', 'tr', 'ref', 'disp-formula', 'sec', 'body', 'back', 'abstract'])

export function isPmcid(value: string): boolean {return pmcidPattern.test(value)}

export interface LiteratureCandidate {
  id: string; database: string; title: string; doi: string | null; pmcid: string | null; openFullText: boolean
}

export async function searchLiterature(query: string, limit: number, get = workflowHttpGet) {
  const url = new URL('search', api)
  url.search = new URLSearchParams({query: text(query, 'Europe PMC query', 1000), format: 'json', resultType: 'lite', pageSize: String(limit)}).toString()
  assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 25, '--limit must be between 1 and 25')
  const response = await get(url.href)
  assert(/^application\/json\b/i.test(response.contentType), 'Europe PMC search returned an unexpected content type')
  const raw: unknown = JSON.parse(response.bytes.toString('utf8'))
  assert(raw && typeof raw === 'object' && 'resultList' in raw && raw.resultList && typeof raw.resultList === 'object' &&
    'result' in raw.resultList && Array.isArray(raw.resultList.result) && raw.resultList.result.length <= limit, 'invalid Europe PMC search results')
  const candidates: LiteratureCandidate[] = []
  const identities = new Set<string>()
  for (const value of raw.resultList.result) {
    assert(value && typeof value === 'object' && !Array.isArray(value), 'invalid Europe PMC record')
    const row = value as Record<string, unknown>
    const id = text(row.id, 'paper record ID', 160), database = text(row.source, 'paper database', 32)
    const pmcid = typeof row.pmcid === 'string' && isPmcid(row.pmcid) ? row.pmcid : null
    const identity = pmcid ?? database + ':' + id
    if (identities.has(identity)) continue
    identities.add(identity)
    candidates.push({id, database, title: text(row.title, 'paper title', 1000), doi: typeof row.doi === 'string' ? text(row.doi, 'DOI', 300) : null,
      pmcid, openFullText: Boolean(pmcid && row.isOpenAccess === 'Y' && row.inEPMC === 'Y')})
  }
  return {provider: 'Europe PMC', query, url: response.url, candidates}
}

function sectionText(root: Element | undefined): string {
  if (!root) return ''
  const chunks: string[] = [], pending: Array<{node: Node; closing?: true}> = [{node: root}]
  while (pending.length) {
    const {node, closing} = pending.pop()!
    if (node.nodeType === 3 || node.nodeType === 4) chunks.push(node.nodeValue ?? '')
    if (node.nodeType !== 1) continue
    const element = node as Element, localName = element.localName ?? element.tagName
    if (blockTags.has(localName)) chunks.push('\n')
    if (closing) {
      if (localName === 'td' || localName === 'th') chunks.push(' ')
      continue
    }
    pending.push({node, closing: true})
    for (let child = node.lastChild; child; child = child.previousSibling) pending.push({node: child})
  }
  return chunks.join('').replace(/[^\S\r\n]+/g, ' ').replace(/ *[\r\n][\r\n ]*/g, '\n').trim()
}

/** 只提取 JATS 原文中的文本。支持 Europe PMC (<article>) 与 NCBI PMC (<pmc-articleset><article>)，DOM 解析不加载外部 DTD。 */
export function extractArticle(xml: string) {
  const root = new DOMParser({onError: (_level, message) => {throw Error(message)}}).parseFromString(xml, 'application/xml').documentElement
  const children = (parent: Element | undefined, name: string) => Array.from(parent?.childNodes ?? []).filter((node): node is Element => node.nodeType === 1 && (node as Element).localName === name)
  const article = root?.localName === 'article' ? root
    : root?.localName === 'pmc-articleset' ? children(root, 'article')[0]
    : undefined
  assert(article?.localName === 'article', 'Open full text must be a JATS article')
  const meta = children(children(article, 'front')[0], 'article-meta')[0]
  const title = sectionText(children(children(meta, 'title-group')[0], 'article-title')[0])
  const body = sectionText(children(article, 'body')[0])
  assert(body, 'Open article has no extractable full-text body')
  const abstract = children(meta, 'abstract').map(sectionText)
  const back = sectionText(children(article, 'back')[0])
  return {title, plainText: [title, ...abstract, body, back].filter(Boolean).join('\n\n')}
}

export async function captureOpenPaper(pmcid: string, get = workflowHttpGet): Promise<PaperMaterial> {
  assert(isPmcid(pmcid), 'expected a PMCID such as PMC1234567')
  const sources = [
    {label: 'Europe PMC', url: new URL(pmcid + '/fullTextXML', api).href, timeoutMs: 12_000},
    {label: 'NCBI PMC', url: `${ncbiEfetchApi}?db=pmc&id=${encodeURIComponent(pmcid)}&retmode=xml`, timeoutMs: 25_000},
  ]
  const errors: string[] = []
  for (const source of sources) {
    try {
      const response = await get(source.url, AbortSignal.timeout(source.timeoutMs))
      assert(/^(application|text)\/xml\b/i.test(response.contentType), `${source.label} full text returned an unexpected content type`)
      const article = extractArticle(new TextDecoder('utf-8', {fatal: true}).decode(response.bytes))
      return {name: text(article.title || pmcid, 'paper title', 1000), sha256: intakeHash(response.bytes), text: text(article.plainText, 'paper text', 4 * 1024 * 1024), source: response.url}
    } catch (error) {
      errors.push(`${source.label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`Failed to fetch open full text for ${pmcid} (${errors.join('; ')})`)
}

export async function literatureQuery(task: string): Promise<string> {
  const result = await callHarnessModel('把下列组件需求改写为一条可直接交给 Europe PMC 的简短英文文献检索式。聚焦具体方法，用通用学术术语。只输出 JSON {"query":"检索式"}，不得编造论文或引用。\n需求：' + text(task, 'paper task', 1200), await loadSettings())
  return text(object(JSON.parse(result.content.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')), ['query']).query, 'Europe PMC query', 1000).trim()
}
