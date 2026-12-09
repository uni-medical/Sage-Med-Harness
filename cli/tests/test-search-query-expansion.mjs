import assert from 'node:assert/strict'
import {test} from 'node:test'
import {expandSearchQuery} from '../commands/search/search-query.ts'

test('expandSearchQuery aligns ZH-EN glossary with public capability map and deduplicates terms', () => {
  const expanded = expandSearchQuery('检索神经肿瘤相关论文，读取摘要并追踪引用')
  for (const term of ['neuro-oncology', 'glioma', 'paper', 'pubmed', 'abstract', 'citation', 'search', 'track', 'read']) {
    assert.ok(expanded.toLowerCase().includes(term), `expected "${term}" in "${expanded}"`)
  }
  const tokens = expanded.split(/\s+/).slice(1).map(t => t.toLowerCase())
  assert.equal(tokens.length, new Set(tokens).size, 'expanded English tokens should be deduplicated')

  // Direct IDs must remain untouched
  assert.equal(expandSearchQuery('mcp:foo/bar/baz'), 'mcp:foo/bar/baz')
})
