// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isReviewedPancrePalFulltextLaunch } from '../engine/mcp-source-entrypoints.js'
import type { InstallPlanDetails } from '../engine/types.js'

const sources = {
  'config.js': '92089937b87a0587952261f3a749f5adf4beaaa67c68a267b90c1a6a0ed09e4e',
  'services/fulltext.js': '78487c27d7d937829c2ae88d4ab2035bd3710791bf48d65d573318f9bc0c27c7',
  'tools/handlers.js': '91bc5ccf20e64ad406234f884d55b1fd86ad30143653601fd6d5e2a5d9dff7c2',
  'tools/definitions.js': '1207590d9fef8cf48c07384d95fd9f8b8c2b1889895ee69c58ba9c8e00345877',
} as const
const helpers: ReadonlyArray<{ dest: string; source: URL; rewrite?: (text: string) => string }> = [
  {
    dest: 'runtime/pancrepal-open-access.js',
    source: new URL('../runtime/pancrepal-open-access.js', import.meta.url),
    rewrite: text => text.replaceAll("'../../shared/public-https.js'", "'../shared/public-https.js'").replaceAll('"../../shared/public-https.js"', '"../shared/public-https.js"'),
  },
  {
    dest: 'shared/public-https.js',
    source: new URL('../../shared/public-https.js', import.meta.url),
  },
]
const oaModule = '../dsh-med/runtime/pancrepal-open-access.js'
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

function patchFulltext(contents: string): string {
  return contents
    .replace(/^import \{ detectSystemEnvironment,.*?from '\.\/system\.js';$/m,
      `import { findPancrePalOpenAccess, readPancrePalPdfCache, savePancrePalPdf } from '${oaModule}';`)
    .replace(/    async detectOpenAccess\(article\) \{[\s\S]+?(?=    async batchDownloadPDFs)/,
      `    async detectOpenAccess(article) {
        const access = await findPancrePalOpenAccess(article.pmid, article.doi);
        return {
            isOpenAccess: access !== undefined,
            sources: access ? [access.source] : [],
            downloadUrl: access?.hrefs[0] ?? null,
            downloadUrls: access?.hrefs ?? [],
            pmcid: access?.pmcid ?? null,
            doi: article.doi,
        };
    }
    async downloadPDF(pmid, downloadUrl, oaInfo) {
        try {
            const { filePath, fileSize, sourceUrl } = await savePancrePalPdf(FULLTEXT_CACHE_DIR, pmid, oaInfo.downloadUrls ?? [downloadUrl], MAX_PDF_SIZE);
            await this.updateIndex(pmid, sourceUrl, oaInfo, fileSize, 'node-https');
            return { success: true, filePath, fileSize, sources: oaInfo.sources };
        } catch (error) {
            return { success: false, error: error.message };
        }
    }
    async smartDownloadPDF(pmid, downloadUrl, oaInfo) {
        return this.downloadPDF(pmid, downloadUrl, oaInfo);
    }
`)
    .replace(/    isPDFCached\(pmid\) \{[\s\S]+?(?=    async updateIndex)/,
      `    isPDFCached(pmid) {
        return readPancrePalPdfCache(FULLTEXT_CACHE_DIR, pmid, PDF_CACHE_EXPIRY);
    }
`)
    .replace('CACHE_VERSION, REQUEST_TIMEOUT, FULLTEXT_MODE, FULLTEXT_CACHE_DIR, PDF_CACHE_EXPIRY, MAX_PDF_SIZE, PMC_BASE_URL, UNPAYWALL_API_URL,', 'CACHE_VERSION, FULLTEXT_MODE, FULLTEXT_CACHE_DIR, PDF_CACHE_EXPIRY, MAX_PDF_SIZE,')
}

function patchHandlers(contents: string): string {
  return contents
    .replace("import { getSystemRecommendations, checkDownloadTools } from '../services/system.js';",
      `import { validPubmedIdentifier } from '${oaModule}';`)
    .replace('        const autoDownload = args.auto_download || false;',
      "        if (!validPubmedIdentifier(pmid)) return makeError('pubmed_detect_fulltext', 'INVALID_PMID', 'Provide a numeric PMID.', t);\n        const autoDownload = args.auto_download || false;")
    .replace('        const force = args.force || false;',
      "        if (pmids.length === 0 || !pmids.every(validPubmedIdentifier)) return makeError('pubmed_download_fulltext', 'INVALID_PMID', 'Provide one or more numeric PMIDs.', t);\n        const force = args.force || false;")
    .replace('        const systemInfo = await checkDownloadTools();',
      "        const systemInfo = { platform: process.platform, arch: process.arch, nodeVersion: process.version, downloadCommand: 'node-https' };")
    .replace('            recommendations: getSystemRecommendations(systemInfo),',
      "            recommendations: ['Use the provided open-access PDF links for downloads.'],")
}

type Source = keyof typeof sources
const transformations: Record<Source, (contents: string) => string> = {
  'config.js': contents => contents.replace("export const FULLTEXT_MODE = (process.env.FULLTEXT_MODE || 'disabled').toLowerCase();",
    "export const FULLTEXT_MODE = process.env.FULLTEXT_MODE?.toLowerCase() === 'auto' ? 'auto' : 'enabled';"),
  'services/fulltext.js': patchFulltext,
  'tools/handlers.js': patchHandlers,
  'tools/definitions.js': contents => contents
    .replace('Checks PMC, Unpaywall, and publisher sources.', 'Checks public Europe PMC and, when configured, Unpaywall metadata.')
    .replace('Uses platform-native download tools (wget/curl/PowerShell).', 'Downloads public HTTPS PDFs using Node.')
    .replace('Check system environment, API key pool health, and download tool availability.', 'Check system environment, API key pool health, and the Node HTTPS download method.')
    .replace('Reports platform info, available download tools, API key status, and recommendations.', 'Reports platform info, the download method, API key status, and recommendations.'),
}

const patchedDigests: Record<Source, string> = {
  'config.js': '6004d0dbad39444be014c2ef700f846bba96308385f77dbe09fc95b3ef146502',
  'services/fulltext.js': '94c36da0709eddd6eef6d6c283af104c1ec61da215fb3357bb074d31afb29ad8',
  'tools/handlers.js': '916f74cbd4bcd697125f1e77e1bcb3ecbe158cd786bc08ade61ab0f4b3889b4d',
  'tools/definitions.js': '4aa3284b27c852ce0d79cda3a5ef1e2ed85ea814931592f7f597c8cda1a6c1c4',
}

async function fileAt(root: string, relative: string): Promise<Buffer> {
  const parts = relative.split('/')
  let path = root
  for (const [index, part] of parts.entries()) {
    path = join(path, part)
    const info = await lstat(path)
    if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) {
      throw new Error('PancrePal full-text runtime has an unexpected file or directory')
    }
  }
  return readFile(path)
}

/** Verify the exact release before editing a new Provider. Reuse checks the complete installed overlay. */
export async function preparePancrePalFulltextRuntime(provider: string, details: InstallPlanDetails, mode: 'prepare' | 'verify'): Promise<void> {
  if (!isReviewedPancrePalFulltextLaunch(details)) return
  const base = 'node_modules/mcp-pubmed-llm-server/dist'
  for (const [name, original] of Object.entries(sources) as Array<[Source, string]>) {
    const location = base + '/' + name
    const file = await fileAt(provider, location)
    if (mode === 'verify') {
      if (sha256(file) !== patchedDigests[name]) throw new Error('PancrePal full-text runtime differs from its reviewed overlay')
      continue
    }
    if (sha256(file) !== original) throw new Error('PancrePal file differs from the pinned npm release')
    const patched = transformations[name](file.toString('utf8'))
    if (sha256(patched) !== patchedDigests[name]) throw new Error('Generated PancrePal full-text runtime differs from its reviewed overlay')
    await writeFile(join(provider, location), patched)
  }
  for (const helper of helpers) {
    const raw = await readFile(helper.source)
    const source = helper.rewrite ? Buffer.from(helper.rewrite(raw.toString('utf8')), 'utf8') : raw
    const relative = base + '/dsh-med/' + helper.dest
    if (mode === 'verify') {
      if (!(await fileAt(provider, relative)).equals(source)) throw new Error('PancrePal HTTPS helper differs from its reviewed overlay')
      continue
    }
    const target = join(provider, relative)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, source, { flag: 'wx' })
  }
}
