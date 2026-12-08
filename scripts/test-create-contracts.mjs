import assert from 'node:assert/strict'
import {test} from 'node:test'
import {gzipSync} from 'node:zlib'
import {extractJsonObject, validateGeneratedPluginImports} from '../src/paper2plugin/index.ts'
import {captureOpenPaper, captureWebOrRepoSource, extractArticle, isPublicHttpsUrl} from '../src/paper2plugin/literature.ts'
import {decompressIfGz} from '../src/shared/data-file.ts'

test('extractJsonObject handles direct JSON, fenced blocks, and trailing text', () => {
  assert.deepEqual(extractJsonObject('{"a":1}'), {a: 1})
  assert.deepEqual(extractJsonObject('Here is the result:\n```json\n{"a":2,"b":"{x}"}\n```\nDone!'), {a: 2, b: '{x}'})
  assert.deepEqual(extractJsonObject('{"a":3}\nNote: extra explanation after JSON.'), {a: 3})
  assert.throws(() => extractJsonObject('no json here'), /valid JSON object/)
})

test('validateGeneratedPluginImports allows node:* and rejects host/relative imports in index.mjs', () => {
  validateGeneratedPluginImports(
    "import assert from 'node:assert/strict'\nexport const name = 'ok'\n",
    "import {test} from 'node:test'\nimport * as mod from './index.mjs'\n",
  )
  assert.throws(
    () => validateGeneratedPluginImports("import {x} from '@deepseek-ai/dsh-session'\n", "import './index.mjs'\n"),
    /Forbidden import\(s\) in index\.mjs: @deepseek-ai\/dsh-session/,
  )
  assert.throws(
    () => validateGeneratedPluginImports("import {calc} from './logic.mjs'\n", "import './index.mjs'\n"),
    /Forbidden import\(s\) in index\.mjs: \.\/logic\.mjs/,
  )
  assert.throws(
    () => validateGeneratedPluginImports("export const name = 'ok'\n", "import {x} from './other.mjs'\n"),
    /Forbidden import\(s\) in tests\.mjs: \.\/other\.mjs/,
  )
})

test('extractArticle supports both Europe PMC <article> and NCBI <pmc-articleset><article>', () => {
  const epmc = '<article><front><article-meta><title-group><article-title>Sample Title</article-title></title-group></article-meta></front><body><p>Body text.</p></body></article>'
  const ncbi = `<pmc-articleset>${epmc}</pmc-articleset>`
  assert.equal(extractArticle(epmc).title, 'Sample Title')
  assert.equal(extractArticle(ncbi).title, 'Sample Title')
  assert.match(extractArticle(ncbi).plainText, /Body text\./)
})

test('captureOpenPaper falls back to NCBI PMC when Europe PMC times out', async () => {
  const seen = []
  const ncbiXml = '<pmc-articleset><article><front><article-meta><title-group><article-title>Fallback Paper</article-title></title-group></article-meta></front><body><p>Methods section.</p></body></article></pmc-articleset>'
  const material = await captureOpenPaper('PMC7094941', async url => {
    seen.push(url)
    if (url.includes('ebi.ac.uk')) throw new Error('The operation was aborted due to timeout')
    return {
      url, status: 200, contentType: 'text/xml; charset=utf-8',
      bytes: Buffer.from(ncbiXml, 'utf8'), transport: 'mock', attempts: [],
    }
  })
  assert.equal(seen.length, 2)
  assert.match(seen[0], /ebi\.ac\.uk/)
  assert.match(seen[1], /eutils\.ncbi\.nlm\.nih\.gov/)
  assert.equal(material.name, 'Fallback Paper')
  assert.match(material.text, /Methods section\./)
})

test('captureWebOrRepoSource extracts GitHub repo metadata + README and plain HTML text', async () => {
  assert.equal(isPublicHttpsUrl('https://github.com/uni-medical/Sage-Med-Harness'), true)
  assert.equal(isPublicHttpsUrl('http://example.com'), false)
  const repoMat = await captureWebOrRepoSource('https://github.com/example/biomed-tool', async url => {
    if (url.includes('api.github.com/repos/example/biomed-tool')) {
      return {
        url, status: 200, contentType: 'application/json',
        bytes: Buffer.from(JSON.stringify({full_name: 'example/biomed-tool', description: 'Biomed CLI', default_branch: 'main', html_url: 'https://github.com/example/biomed-tool', topics: ['biomedical']}), 'utf8'),
        transport: 'mock', attempts: [],
      }
    }
    return {
      url, status: 200, contentType: 'text/plain',
      bytes: Buffer.from('# Biomed Tool\nExtracts clinical trial tables.', 'utf8'),
      transport: 'mock', attempts: [],
    }
  })
  assert.equal(repoMat.name, 'example/biomed-tool')
  assert.match(repoMat.text, /Extracts clinical trial tables/)
  assert.equal(repoMat.source, 'https://github.com/example/biomed-tool')

  const webMat = await captureWebOrRepoSource('https://docs.example.org/guide', async url => ({
    url, status: 200, contentType: 'text/html; charset=utf-8',
    bytes: Buffer.from('<html><head><style>body{}</style></head><body><h1>Guide</h1><p>Use JSON output.</p></body></html>', 'utf8'),
    transport: 'mock', attempts: [],
  }))
  assert.match(webMat.text, /Guide/)
  assert.match(webMat.text, /Use JSON output/)
  assert.doesNotMatch(webMat.text, /<body>/)
})

test('decompressIfGz decompresses .gz paths and passes plain paths through unchanged', () => {
  const plain = Buffer.from('{"ok":true}', 'utf8')
  const compressed = gzipSync(plain)
  assert.deepEqual(decompressIfGz('data/index.json.gz', compressed), plain)
  assert.deepEqual(decompressIfGz('data/index.json', plain), plain)
})
