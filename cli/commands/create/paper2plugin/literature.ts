// LOCKED: false
import assert from 'node:assert/strict'
import {DOMParser, type Element, type Node} from '@xmldom/xmldom'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {object, text} from '../../metaharness/manifest.js'
import {callHarnessModel, loadSettings} from '../../metaharness/settings.js'
import {workflowHttpGet} from '../../../core/shared/workflow-http.js'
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

export function isPublicHttpsUrl(value: string): boolean {
  try {
    const u = new URL(value)
    return u.protocol === 'https:' && !u.username && !u.password && !u.hash && (!u.port || u.port === '443')
  } catch { return false }
}

/** 抓取公开 GitHub 仓库元数据与 README，或公开 HTTPS 网页正文（HTML/Markdown/纯文本），作为 create --from 的只读参考材料。 */
export async function captureWebOrRepoSource(rawUrl: string, get = workflowHttpGet): Promise<PaperMaterial> {
  assert(isPublicHttpsUrl(rawUrl), 'expected a public HTTPS URL without credentials')
  const url = new URL(rawUrl)
  const gh = url.hostname.toLowerCase() === 'github.com' ? url.pathname.replace(/^\/|\/$/g, '').replace(/\.git$/, '').split('/') : null
  if (gh && gh.length >= 2) {
    const owner = gh[0]!, repo = gh[1]!
    assert(/^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(repo), 'invalid GitHub repository path')
    const metaUrl = `https://api.github.com/repos/${owner}/${repo}`
    const metaRes = await get(metaUrl, AbortSignal.timeout(15_000))
    const meta = JSON.parse(metaRes.bytes.toString('utf8')) as {full_name?: string; description?: string; default_branch?: string; html_url?: string; topics?: string[]}
    const branch = meta.default_branch || 'main'
    let readmeText = ''
    for (const candidate of ['README.md', 'readme.md', 'README.rst', 'README.txt']) {
      try {
        const rmRes = await get(`https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(branch)}/${candidate}`, AbortSignal.timeout(15_000))
        readmeText = rmRes.bytes.toString('utf8')
        break
      } catch { /* try next */ }
    }
    const summary = [
      `Repository: ${meta.full_name ?? `${owner}/${repo}`}`,
      `URL: ${meta.html_url ?? `https://github.com/${owner}/${repo}`}`,
      `Default Branch: ${branch}`,
      meta.description ? `Description: ${meta.description}` : '',
      meta.topics?.length ? `Topics: ${meta.topics.join(', ')}` : '',
      readmeText ? `\n--- README ---\n${readmeText}` : '',
    ].filter(Boolean).join('\n')
    assert(summary.trim().length > 0, 'GitHub repository has no readable metadata or README')
    return {name: meta.full_name ?? `${owner}/${repo}`, sha256: intakeHash(Buffer.from(summary, 'utf8')), text: text(summary, 'repository text', 4 * 1024 * 1024), source: meta.html_url ?? url.href}
  }
  const response = await get(url.href, AbortSignal.timeout(20_000))
  assert(!/application\/pdf|octet-stream|image\//i.test(response.contentType), 'web source requires HTML, Markdown, or plain text (use local file for PDF)')
  let body = response.bytes.toString('utf8')
  if (/text\/html/i.test(response.contentType) || /^\s*<!doctype\s+html/i.test(body) || /<html[\s>]/i.test(body)) {
    body = body.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  }
  assert(body.trim().length > 0, 'web page has no extractable text')
  return {name: url.hostname + url.pathname.slice(0, 80), sha256: intakeHash(response.bytes), text: text(body, 'web text', 4 * 1024 * 1024), source: response.url}
}

/** 用本地配置模型生成检索式，结合现有目录 + Europe PMC/GitHub 只读检索，在无 entry-service 时兜底完成自然语言研究。 */
export async function localFallbackResearch(query: string, existingEntries: Array<{id: string; name: string; type: string; description: string}>, get = workflowHttpGet): Promise<{summary: string; sources: Array<{kind: 'paper' | 'repository' | 'documentation'; title: string; url: string}>; materials: PaperMaterial[]}> {
  const settings = await loadSettings()
  const refined = await callHarnessModel(
    `你是医学组件调研助手。请把用户需求拆解为：\n1) 一条简短英文学术文献检索式（用于 Europe PMC）\n2) 一条简短英文开源仓库/工具关键词（用于 GitHub 搜索）\n只输出 JSON {"paperQuery":"...","repoQuery":"..."}。\n需求：${text(query, 'task query', 1200)}`,
    settings,
  )
  let paperQuery = query, repoQuery = query
  try {
    const parsed = JSON.parse(refined.content.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')) as {paperQuery?: string; repoQuery?: string}
    if (typeof parsed.paperQuery === 'string' && parsed.paperQuery.trim()) paperQuery = parsed.paperQuery.trim()
    if (typeof parsed.repoQuery === 'string' && parsed.repoQuery.trim()) repoQuery = parsed.repoQuery.trim()
  } catch { /* fallback to original query */ }

  const sources: Array<{kind: 'paper' | 'repository' | 'documentation'; title: string; url: string}> = []
  const materials: PaperMaterial[] = []
  const notes: string[] = []

  if (existingEntries.length) {
    notes.push(`本地目录检索命中 ${existingEntries.length} 个候选（前 3 项：${existingEntries.slice(0, 3).map(e => `${e.id} (${e.name})`).join('；')}）。`)
  }

  // 1. Europe PMC open full-text search
  try {
    const lit = await searchLiterature(paperQuery, 5, get)
    const open = lit.candidates.find(c => c.openFullText && c.pmcid)
    if (open?.pmcid) {
      const mat = await captureOpenPaper(open.pmcid, get)
      materials.push(mat)
      sources.push({kind: 'paper', title: open.title, url: mat.source})
      notes.push(`已获取开放全文论文 ${open.pmcid}《${open.title}》。`)
    } else if (lit.candidates.length) {
      const top = lit.candidates[0]!
      sources.push({kind: 'paper', title: top.title, url: top.pmcid ? `https://europepmc.org/article/PMC/${top.pmcid.replace(/^PMC/, '')}` : `https://europepmc.org/search?query=${encodeURIComponent(paperQuery)}`})
      notes.push(`检索到论文《${top.title}》（无开放 XML 全文）。`)
    }
  } catch { /* non-fatal */ }

  // 2. GitHub public repository search (top 1 README)
  try {
    const ghUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(repoQuery)}&sort=stars&per_page=3`
    const ghRes = await get(ghUrl, AbortSignal.timeout(15_000))
    const ghData = JSON.parse(ghRes.bytes.toString('utf8')) as {items?: Array<{full_name?: string; html_url?: string; description?: string; stargazers_count?: number}>}
    const topRepo = ghData.items?.[0]
    if (topRepo?.html_url) {
      const mat = await captureWebOrRepoSource(topRepo.html_url, get)
      materials.push(mat)
      sources.push({kind: 'repository', title: topRepo.full_name ?? mat.name, url: topRepo.html_url})
      notes.push(`已获取 GitHub 参考仓库 ${topRepo.full_name}（★${topRepo.stargazers_count ?? 0}）。`)
    }
  } catch { /* non-fatal */ }

  return {summary: notes.join(' ') || '已完成本地目录与公开文献/仓库检索。', sources, materials}
}

export async function literatureQuery(task: string): Promise<string> {
  const result = await callHarnessModel('把下列组件需求改写为一条可直接交给 Europe PMC 的简短英文文献检索式。聚焦具体方法，用通用学术术语。只输出 JSON {"query":"检索式"}，不得编造论文或引用。\n需求：' + text(task, 'paper task', 1200), await loadSettings())
  return text(object(JSON.parse(result.content.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')), ['query']).query, 'Europe PMC query', 1000).trim()
}
