// LOCKED: false
import {maxPythonBytes} from './python-entries.js'
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import assert from 'node:assert/strict'
import {DOMParser, type Element, type Node} from '@xmldom/xmldom'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {assertShareableSource, githubHead, repositoryGet, repositoryTree, pinnedBlob, RepositoryCredentialError} from './github-snapshot.js'
import {defaultPythonSnapshotBytes,discoverPython,type PythonDiscoveryIndex,type PythonScan,type ScanTask} from './python-discovery.js'
import {object, text} from '../../metaharness/manifest.js'
import {loadSettings} from '../../metaharness/settings.js'
import {workflowHttpGet} from '../../../core/shared/workflow-http.js'
import {callHarnessModelResilient, extractJsonObject, type PaperMaterial} from './index.js'

import {pythonMetadataLimit,freezePythonCandidateBatches,type PythonProjects} from './python-project.js'
import {pythonPaths, type PythonEntry} from './python-entries.js'
import {detectRepoCliManifest, detectRepoComponentKinds, manifestPaths, readmePaths, repoCommands, safeRepoPath, type RepoComponentKinds} from './repo-manifests.js'
export {detectRepoCliManifest} from './repo-manifests.js'

const api = 'https://www.ebi.ac.uk/europepmc/webservices/rest/'
const ncbiEfetchApi = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi'
const pmcidPattern = /^PMC[1-9][0-9]{0,11}$/
const blockTags = new Set(['title', 'p', 'caption', 'list-item', 'tr', 'ref', 'disp-formula', 'sec', 'body', 'back', 'abstract'])

export function isPmcid(value: string): boolean {return pmcidPattern.test(value)}

export function parseDoiInput(value: string): string | undefined {
  const trimmed = value.trim().replace(/^doi:\s*/i, '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
  return /^10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+$/.test(trimmed) ? trimmed : undefined
}

export function parseArxivInput(value: string): string | undefined {
  const trimmed = value.trim()
  const direct = /^arxiv:\s*(\d{4}\.\d{4,5}(?:v\d+)?)$/i.exec(trimmed)
  if (direct?.[1]) return direct[1]
  const urlMatch = /^https?:\/\/arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?\/?$/i.exec(trimmed)
  return urlMatch?.[1]
}

export async function captureDoiOrArxivPaper(rawInput: string, get = workflowHttpGet): Promise<PaperMaterial> {
  const doi = parseDoiInput(rawInput)
  if (doi) {
    const lit = await searchLiterature(`DOI:"${doi}"`, 3, get).catch(() => ({candidates: [] as LiteratureCandidate[]}))
    const open = lit.candidates.find(c => c.pmcid && c.openFullText) ?? lit.candidates.find(c => c.pmcid)
    if (open?.pmcid) {
      try {return await captureOpenPaper(open.pmcid, get)} catch { /* fallback below */ }
    }
    const epmcUrl = new URL('search', api)
    epmcUrl.search = new URLSearchParams({query: `DOI:"${doi}"`, format: 'json', resultType: 'core', pageSize: '1'}).toString()
    const res = await get(epmcUrl.href, AbortSignal.timeout(15_000))
    const parsed = JSON.parse(res.bytes.toString('utf8')) as {resultList?: {result?: Array<{title?: string; abstractText?: string; journalTitle?: string; pubYear?: string}>}}
    const hit = parsed.resultList?.result?.[0]
    const body = [hit?.title ? `Title: ${hit.title}` : '', `DOI: ${doi}`, hit?.journalTitle ? `Venue: ${hit.journalTitle} (${hit.pubYear ?? ''})` : '', hit?.abstractText ? `\nAbstract:\n${hit.abstractText.replace(/<[^>]+>/g, ' ')}` : ''].filter(Boolean).join('\n')
    assert(hit?.title && body.length >= 40, `Could not resolve open full text or metadata for DOI ${doi}`)
    return {name: text(hit.title, 'paper title', 1000), sha256: intakeHash(Buffer.from(body, 'utf8')), text: text(body, 'paper text', 8 * 1024 * 1024), source: `https://doi.org/${doi}`}
  }
  const arxivId = parseArxivInput(rawInput)
  assert(arxivId, 'expected a valid DOI or arXiv identifier')
  try {
    const htmlRes = await get(`https://arxiv.org/html/${encodeURIComponent(arxivId)}`, AbortSignal.timeout(20_000))
    if (htmlRes.status === 200 && /text\/html/i.test(htmlRes.contentType)) {
      const cleaned = htmlRes.bytes.toString('utf8').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      if (cleaned.length >= 500) {
        return {name: `arXiv:${arxivId}`, sha256: intakeHash(htmlRes.bytes), text: text(cleaned, 'paper text', 8 * 1024 * 1024), source: `https://arxiv.org/abs/${arxivId}`}
      }
    }
  } catch { /* fallback to arXiv Atom API */ }
  const atomRes = await get(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`, AbortSignal.timeout(15_000))
  const xml = atomRes.bytes.toString('utf8')
  const entryBlock = /<entry>([\s\S]*?)<\/entry>/i.exec(xml)?.[1] ?? ''
  const title = /<title>([\s\S]*?)<\/title>/i.exec(entryBlock)?.[1]?.replace(/\s+/g, ' ').trim() ?? `arXiv:${arxivId}`
  const summary = /<summary>([\s\S]*?)<\/summary>/i.exec(entryBlock)?.[1]?.replace(/\s+/g, ' ').trim() ?? ''
  assert(summary.length >= 40, `arXiv:${arxivId} returned no abstract or HTML full text`)
  const plain = `Title: ${title}\narXiv: ${arxivId}\n\nAbstract:\n${summary}`
  return {name: text(title, 'paper title', 1000), sha256: intakeHash(Buffer.from(plain, 'utf8')), text: text(plain, 'paper text', 8 * 1024 * 1024), source: `https://arxiv.org/abs/${arxivId}`}
}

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

export interface GitHubRepoProbe extends ReturnType<typeof detectRepoCliManifest> {
  owner: string; repo: string; repository: string; revision: string | null; subdirectory: string
  readme: string; manifests: Record<string, string>; samples: Record<string, string>
  reads: Record<string, string>
  componentKinds?: RepoComponentKinds
  pythonEntries?: PythonEntry[]
  pythonFile?: string
  pythonProjects?: PythonProjects
  pythonScanIssue?: string
  pythonScan?: PythonScan
  pythonIndex?: PythonDiscoveryIndex
}

const gitSegment = (s: string) => /^[A-Za-z0-9_.-]+$/.test(s) && !/^\.+$/.test(s)

/** 只读探测 GitHub 仓库：优先用 git ls-remote 钉死 40 位不可变 commit（不消耗 GitHub REST 60 次/小时限额），读取 README 与打包清单。 */
export async function probeGitHubRepoReadOnly(owner: string, repo: string, get = workflowHttpGet, pin?: {revision: string; subdirectory: string; pythonPath?: string}, task:ScanTask={}): Promise<GitHubRepoProbe> {
  assert(gitSegment(owner) && gitSegment(repo), 'invalid GitHub repository path')
  const repository = `https://github.com/${owner}/${repo}`
  const subdirectory = pin?.subdirectory ?? ''
  assert(!pin || /^[0-9a-f]{40}$/.test(pin.revision) && (!subdirectory || safeRepoPath(subdirectory)), 'expected full commit SHA and a safe repository directory')
  let revision: string | null = pin?.revision ?? null
  if (!revision && get === workflowHttpGet) {
    revision=await githubHead(repository).catch(()=>null) ?? null
  }
  if (!revision) {
    try {
      const res = await repositoryGet(get,'https://api.github.com/repos/' + owner + '/' + repo + '/commits/HEAD')
      const sha = JSON.parse(res.bytes.toString('utf8'))?.sha
      if (res.status === 200 && typeof sha === 'string' && /^[a-f0-9]{40}$/i.test(sha)) revision = sha.toLowerCase()
    } catch { /* Do not read floating content after a failed pin. */ }
  }
  const manifests: Record<string, string> = {}, samples: Record<string, string> = {}, reads: Record<string, string> = {}
  let readme = ''
  let pythonEntries:PythonEntry[] = [], pythonScanIssue:string|undefined
  let pythonProjects:PythonProjects|undefined, pythonScan:PythonScan|undefined,pythonIndex:PythonDiscoveryIndex|undefined
  let tree:Awaited<ReturnType<typeof repositoryTree>>|undefined
  let withheldPython=false
  const blobs=new Map<string,{mode:string;type:string;sha?:string;size?:number}>()
  if (revision) {
    const prefix = subdirectory ? subdirectory + '/' : ''
    const base = 'https://raw.githubusercontent.com/' + owner + '/' + repo + '/' + revision + '/'
    const captured=new Map<string,{content:string;status:string;bytes:number}>()
    let cacheBytes=0
    const cacheLimit=8*1024*1024
    const read = async (path: string, limit: number, directory=prefix) => {
      assert(safeRepoPath(path), 'unsafe repository path')
      try {
        const key=directory+path
        const blob=blobs.get(key)
        if (tree && (!blob || blob.type!=='blob' || !['100644','100755'].includes(blob.mode))) return {status:'missing'}
        if (blob?.size!==undefined && blob.size>limit) return {status:'too-large'}
        const cached=captured.get(key)
        if(cached){
          if(cached.bytes>limit)return {status:'too-large'}
          captured.delete(key)
          captured.set(key,cached)
          return {status:cached.status,content:cached.content}
        }
        const fetch=async()=>{
          const res=await get(base+key,AbortSignal.timeout(10000))
          if (res.status!==200) throw Error('HTTP '+res.status)
          return res.bytes
        }
        const bytes=blob?.sha ? await pinnedBlob(blob.sha,fetch) : await fetch()
        if (bytes.length>limit) return {status:'too-large'}
        if (!blob?.sha) assertShareableSource(bytes)
        const content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
        const status=intakeHash(bytes)
        // The cache limits retained working bytes, never scan coverage.
        // All cached content has passed the same immutable source checks.
        if(blob?.sha && bytes.length<=cacheLimit){
          while(cacheBytes+bytes.length>cacheLimit && captured.size){
            const oldest=captured.keys().next().value!
            cacheBytes-=captured.get(oldest)!.bytes
            captured.delete(oldest)
          }
          const previous=captured.get(key)
          if(previous)cacheBytes-=previous.bytes
          captured.set(key,{status,content,bytes:bytes.length})
          cacheBytes+=bytes.length
        }
        return {status,content}
      } catch (error) {
        if (error instanceof RepositoryCredentialError && path.endsWith('.py')) withheldPython=true
        return {status: error instanceof Error && /^HTTP 404\b/.test(error.message) ? 'missing' : 'unavailable'}
      }
    }
    // Keep insertion order deterministic regardless of network completion order.
    const results = await Promise.all(manifestPaths.map(path => read(path, 64000)))
    for (const [index, path] of manifestPaths.entries()) {
      const result = results[index]!
      reads[path] = result.status
      if (result.content !== undefined) manifests[path] = result.content
    }
    for (const path of readmePaths) {
      const result = await read(path, 256000)
      reads[path] = result.status
      if (result.content) {readme = result.content; break}
    }
    // Give each declared command a chance before spending all eight slots on fallback paths.
    const commands = pin?.pythonPath ? [] : repoCommands(manifests)
    const entryPaths = new Set<string>()
    for (let i = 0; entryPaths.size < 8 && commands.some(c => c.paths[i]); i++) {
      for (const command of commands) {
        const path = command.paths[i]
        if (path) entryPaths.add(path)
        if (entryPaths.size === 8) break
      }
    }
    if (!commands.length) {
      if (pin?.pythonPath) assert(safeRepoPath(pin.pythonPath) && pin.pythonPath.endsWith('.py'))
      try {
        tree=await repositoryTree(repository,revision,get)
        for (const row of tree.tree) blobs.set(row.path,row)
      } catch {
        pythonScanIssue='未能核对固定提交的完整源码树。可指定 .py 文件，有导入依赖时需要重新读取源码树。'
      }
      const candidates=pin?.pythonPath ? [pin.pythonPath] : tree ? pythonPaths(tree,prefix) : []
      if (candidates.length) {
        const selected=await discoverPython(candidates,async path=>(await read(path,maxPythonBytes)).content,
          repository,subdirectory,task,async prompt=>{
            const reply=await callHarnessModelResilient(prompt,await loadSettings())
            return extractJsonObject(reply.content)
          })
        pythonIndex=selected.index
        if (selected.entries.length) {
          try {
            const files:Record<string,string>={}
            const folders=new Set([prefix,''])
            for (const entry of selected.entries) {
              const parts=(prefix+entry.path).split('/').slice(0,-1)
              // At most one enclosing dependency directory per selected entry.
              for (let n=parts.length;n>0;n--) {
                const dir=parts.slice(0,n).join('/')+'/'
                if (['pyproject.toml','setup.cfg','requirements.txt'].some(name=>blobs.has(dir+name))) {
                  folders.add(dir)
                  break
                }
              }
            }
            for (const folder of folders) {
              for (const name of ['pyproject.toml','setup.cfg','requirements.txt']) {
                const file=folder+name
                const data=folder===prefix && name!=='requirements.txt' ? manifests[name] : (await read(file,64000,'')).content
                if (data!==undefined) files[file]=data
              }
            }
            const frozen=await freezePythonCandidateBatches(tree,prefix,selected.entries,selected.samples,
              async path=>(await read(path,pythonMetadataLimit(path)??maxPythonBytes,'')).content,
              files,task.snapshotBytes??defaultPythonSnapshotBytes)
            for(const [path,content] of Object.entries(frozen.samples)){
              samples[path]=content
              reads[path]=intakeHash(content)
            }
            pythonEntries=frozen.entries
            pythonProjects=frozen.projects
            for(const item of pythonIndex.entries){
              const reason=frozen.deferred.get(item.path)
              if(item.frozen && reason){item.frozen=false;item.deferred=reason}
            }
          } catch {
            for(const item of pythonIndex.entries)if(item.frozen){item.frozen=false;item.deferred='project-unavailable'}
          }
        }
        pythonScan={...selected.scan,frozen:pythonEntries.length}
        const deferred=pythonIndex.entries.filter(item=>item.deferred).length
        if(pythonScan.skippedFiles || pythonScan.failedBatches || pythonScan.frozen!==pythonScan.discovered){
          pythonScanIssue=`Python 索引覆盖 ${pythonScan.scannedFiles}/${pythonScan.eligibleFiles} 个文件；已发现 ${pythonScan.discovered} 项，冻结 ${pythonScan.frozen} 项，${deferred} 项待补冻结，${pythonScan.failedBatches} 批模型预选失败。其余入口可从 pythonIndex 按固定版本和命令名继续选择。`
        }
      }
    }
    const paths = [...entryPaths]
    try {
      const examples=prefix+'examples/'
      const items:unknown=tree ? tree.tree.filter(r=>r.path.startsWith(examples) && r.type==='blob' && ['100644','100755'].includes(r.mode))
        .map(r=>({type:'file',name:r.path.slice(examples.length)})) :
        JSON.parse((await repositoryGet(get,'https://api.github.com/repos/'+owner+'/'+repo+'/contents/'+examples.slice(0,-1)+'?ref='+revision)).bytes.toString('utf8'))
      if (Array.isArray(items)) {
        const names = items.flatMap(row => row?.type === 'file' && typeof row.name === 'string' && gitSegment(row.name)
          && /\.(?:md|txt|py|js|mjs|rs|sh|json|ya?ml)$/i.test(row.name) ? ['examples/' + row.name] : [])
        paths.push(...names.sort().slice(0, 4))
      }
    } catch { /* Examples are optional and never serve as command declarations. */ }
    const unique = [...new Set(paths)].filter(path => !Object.hasOwn(reads, path))
    // Preserve the original aggregate source budget while supporting larger entry files.
    const extras = await Promise.all(unique.map(path => read(path, entryPaths.has(path) ? 128000 : 24000)))
    let remaining = 8 * 24000
    for (const [index, path] of unique.entries()) {
      const result = extras[index]!
      if (entryPaths.has(path) && result.content !== undefined) {
        const size = Buffer.byteLength(result.content)
        if (size > remaining) {reads[path] = 'too-large'; continue}
        remaining -= size
      }
      reads[path] = result.status
      if (result.content !== undefined) samples[path] = result.content
    }
  }
  const componentKinds = detectRepoComponentKinds(manifests, tree ? tree.tree.map(r => r.path) : [])
  if (withheldPython) pythonScanIssue=[pythonScanIssue,'已跳过疑似包含凭据的 Python 源文件。请核对上游清理后的固定提交。'].filter(Boolean).join(' ')
  return {owner, repo, repository, revision, subdirectory, ...detectRepoCliManifest(manifests), componentKinds, readme, manifests, samples, reads,
    ...(pythonScan ? {pythonScan} : {}), ...(pythonIndex?{pythonIndex}:{}), ...(pythonProjects ? {pythonProjects} : {}), ...(pin?.pythonPath ? {pythonFile: pin.pythonPath} : {}), ...(pythonEntries.length ? {pythonEntries} : {}), ...(pythonScanIssue ? {pythonScanIssue} : {})}
}

/** 抓取公开 GitHub 仓库元数据与 README（及打包清单摘要），或公开 HTTPS 网页正文（HTML/Markdown/纯文本），作为 create --from 的只读参考材料。 */
export async function captureWebOrRepoSource(rawUrl: string, get = workflowHttpGet, task:ScanTask={}): Promise<PaperMaterial> {
  assert(isPublicHttpsUrl(rawUrl), 'expected a public HTTPS URL without credentials')
  const url = new URL(rawUrl)
  const gh = url.hostname.toLowerCase() === 'github.com' ? url.pathname.replace(/^\/|\/$/g, '').replace(/\.git$/, '').split('/') : null
  if (gh && gh.length >= 2) {
    const owner = gh[0]!, repo = gh[1]!
    const file = gh[2]==='blob' && gh.slice(4).join('/').endsWith('.py')
    assert(gh.length === 2 || (gh[2] === 'tree' || file) && gh[3] && /^[0-9a-f]{40}$/.test(gh[3]), 'use a repository root, pinned tree or /blob/<full commit SHA>/<file.py>')
    const probe = await probeGitHubRepoReadOnly(owner, repo, get, gh[3] ? {revision: gh[3], subdirectory: file ? gh.slice(4,-1).join('/') : gh.slice(4).join('/'), ...(file ? {pythonPath:gh.at(-1)!}:{})} : undefined,task)
    assert(probe.revision, 'unable to pin GitHub commit')
    if (file) assert(probe.pythonEntries?.length, probe.pythonScanIssue ?? 'no supported Python entry in this file')
    assert(probe.readme || Object.keys(probe.manifests).length || probe.pythonEntries?.length, 'no readable README, package manifest or Python entry at pinned commit')
    const manifestBlocks = Object.entries({...probe.manifests, ...probe.samples}).map(([k, v]) => `\n--- ${k} ---\n${v.slice(0, 12000)}`).join('\n')
    const summary = [
      `Repository: ${owner}/${repo}`,
      `URL: ${probe.repository}`,
      probe.revision ? `Pinned Commit: ${probe.revision}` : '',
      `Packaging: ${probe.manifestKind}${probe.bins.length ? ` (bins: ${probe.bins.join(', ')})` : ''}`,
      probe.readme ? `\n--- README ---\n${probe.readme}` : '',
      probe.subdirectory ? 'Directory: ' + probe.subdirectory : '',
      probe.pythonScanIssue??'',
      ...(probe.pythonEntries?.map(e=>'Python: '+e.path+' '+(e.name ?? '__main__')+' '+e.description) ?? []),
      manifestBlocks,
    ].filter(Boolean).join('\n')
    assert(summary.trim().length > 0, 'GitHub repository has no readable metadata or README')
    return {name: `${owner}/${repo}`, sha256: intakeHash(Buffer.from(summary, 'utf8')), text: text(summary, 'repository text', 8 * 1024 * 1024), source: probe.repository, repoProbe: probe}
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

/** 用本地配置模型生成检索式，结合现有目录 + Europe PMC/GitHub 只读检索，完成纯自然语言需求的公开材料捕获。 */
export async function localFallbackResearch(query: string, existingEntries: Array<{id: string; name: string; type: string; description: string}>, get = workflowHttpGet): Promise<{summary: string; sources: Array<{kind: 'paper' | 'repository' | 'documentation'; title: string; url: string}>; materials: PaperMaterial[]}> {
  const settings = await loadSettings()
  const refined = await callHarnessModelResilient(
    section('request',{query:text(query, 'task query', 1200)}) + '\n' + paperPrompts['1-01'],
    settings,
  )
  let paperQuery = query, repoQuery = query
  try {
    const parsed = extractJsonObject(refined.content) as {paperQuery?: string; repoQuery?: string}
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
      materials.push({...mat, referenceOnly: true})
      sources.push({kind: 'repository', title: topRepo.full_name ?? mat.name, url: topRepo.html_url})
      notes.push(`已获取 GitHub 参考仓库 ${topRepo.full_name}（★${topRepo.stargazers_count ?? 0}）。`)
    }
  } catch { /* non-fatal */ }

  return {summary: notes.join(' ') || '已完成本地目录与公开文献/仓库检索。', sources, materials}
}

export async function literatureQuery(task: string): Promise<string> {
  const prompt = section('request',{task:text(task, 'paper task', 1200)}) + '\n' + paperPrompts['1-01-paper']
  const result = await callHarnessModelResilient(prompt, await loadSettings())
  return text(object(extractJsonObject(result.content), ['query']).query, 'Europe PMC query', 1000).trim()
}
