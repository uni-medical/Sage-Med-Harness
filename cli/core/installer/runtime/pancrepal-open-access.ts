// LOCKED: false
import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, openSync, readSync } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { publicHttpsGet } from '../../shared/public-https.js'

interface PublicPdf {
  pmcid: string | null
  hrefs: string[]
  source: 'Europe PMC' | 'Unpaywall'
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function validPubmedIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 12 && /^[1-9]/.test(value) && !/\D/.test(value)
}

function pdfUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096) return undefined
  const parsed = URL.parse(value)
  if (parsed?.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.hash && !parsed.port) return parsed.href
}

async function readMetadata(url: URL, signal: AbortSignal): Promise<unknown> {
  const response = await publicHttpsGet(url.href, { signal, maxBytes: 3_000_000, accept: 'application/json' })
  if (response.status < 200 || response.status >= 300) return undefined
  return JSON.parse(response.bytes.toString('utf8'))
}

export async function findPancrePalOpenAccess(pmid: unknown, doi: unknown): Promise<PublicPdf | undefined> {
  if (!validPubmedIdentifier(pmid)) return undefined
  const signal = AbortSignal.timeout(30_000)
  const search = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search')
  search.search = new URLSearchParams({ query: `EXT_ID:${pmid} AND SRC:MED`, resultType: 'core', format: 'json', pageSize: '1' }).toString()
  try {
    const paperList = record(record(await readMetadata(search, signal))?.resultList)?.result
    const paper = Array.isArray(paperList) ? record(paperList[0]) : undefined
    if (paper?.pmid === pmid) {
      const links = record(paper.fullTextUrlList)?.fullTextUrl
      const hrefs = Array.isArray(links) ? links.flatMap(value => {
        const link = record(value)
        if (link?.availabilityCode !== 'OA' || link.documentStyle !== 'pdf') return []
        const href = pdfUrl(link.url)
        return href === undefined ? [] : [href]
      }) : []
      if (hrefs.length > 0) return {
        pmcid: typeof paper.pmcid === 'string' && validPubmedIdentifier(paper.pmcid.slice(3)) && paper.pmcid.startsWith('PMC') ? paper.pmcid : null,
        hrefs: [...new Set(hrefs)].slice(0, 4),
        source: 'Europe PMC',
      }
    }
  } catch {
    // A second public index is available when a contact email is configured.
  }
  const email = process.env.PUBMED_EMAIL?.trim()
  if (!email || typeof doi !== 'string' || !/^10\.\d{4,9}\/[^\s]+$/.test(doi) || signal.aborted) return undefined
  try {
    const lookup = new URL('https://api.unpaywall.org/v2/' + doi.split('/').map(encodeURIComponent).join('/'))
    lookup.searchParams.set('email', email)
    const result = record(await readMetadata(lookup, signal))
    const href = pdfUrl(record(result?.best_oa_location)?.url_for_pdf)
    if (result?.is_oa === true && href !== undefined) return { pmcid: null, hrefs: [href], source: 'Unpaywall' }
  } catch {
    // A failed metadata lookup cannot confirm open access.
  }
}

function pancrePalPdfPath(directory: string, pmid: string): string {
  if (!validPubmedIdentifier(pmid)) throw new Error('A numeric PMID is required')
  for (const parent of [dirname(directory), directory]) {
    if (!lstatSync(parent).isDirectory()) throw new Error('The local PDF cache must be a regular directory')
  }
  return join(directory, pmid + '.pdf')
}

export function readPancrePalPdfCache(directory: string, pmid: string, maxAge: number):
  { cached: false } | { cached: true; filePath: string; fileSize: number; age: number } {
  try {
    const filePath = pancrePalPdfPath(directory, pmid)
    const file = lstatSync(filePath)
    const age = Date.now() - file.mtimeMs
    if (file.isFile() && age < maxAge) {
      const handle = openSync(filePath, 'r')
      try {
        const magic = Buffer.alloc(5)
        if (readSync(handle, magic) === 5 && magic.toString('ascii') === '%PDF-') {
          return { cached: true, filePath, fileSize: file.size, age }
        }
      } finally { closeSync(handle) }
    }
  } catch {
    // Treat missing and invalid cache files alike. Downloads replace them atomically.
  }
  return { cached: false }
}

export async function savePancrePalPdf(directory: string, pmid: string, urls: string[], maxBytes: number):
  Promise<{ filePath: string; fileSize: number; sourceUrl: string }> {
  const filePath = pancrePalPdfPath(directory, pmid)
  const signal = AbortSignal.timeout(60_000)
  for (const url of urls.slice(0, 4)) {
    let reply
    try { reply = await publicHttpsGet(url, { signal, maxBytes, accept: 'application/pdf' }) }
    catch { if (signal.aborted) break; continue }
    if (reply.status < 200 || reply.status >= 300 || reply.bytes.subarray(0, 5).toString('ascii') !== '%PDF-') continue
    const staging = join(directory, randomUUID() + '.pdf.tmp')
    const handle = await open(staging, 'wx', 0o600)
    try {
      await handle.writeFile(reply.bytes)
      await handle.close()
      await rename(staging, filePath)
    } finally {
      await handle.close().catch(() => {})
      await rm(staging, { force: true })
    }
    return { filePath, fileSize: reply.bytes.length, sourceUrl: reply.url }
  }
  throw new Error('The open-access links did not return a usable PDF')
}
