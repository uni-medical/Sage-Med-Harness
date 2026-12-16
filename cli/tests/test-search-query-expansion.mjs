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

test('capability ranking reuses corpus weights and preserves field scores under filtering',async()=>{
  const {buildCapabilityRetrievalIndex,retrieveCapabilities}=await import('../commands/search/capability-retrieval.ts')
  const entries=['alpha','beta','gamma'].map(name=>({id:'skill:test/'+name,type:'skill',name,
    description:'sample',tags:[],source:{repository:'test',revision:'a'.repeat(40)}}))
  const index=buildCapabilityRetrievalIndex({implementations:entries,capabilities:entries.map(({id},i)=>({
    id:'cap:'+i,implementationId:id,task:i===0?'zebroid':'sample',domain:'general',subdomain:'method',
    inputs:[],outputs:[],database:[]}))})
  const idf=Math.log(1+(3-1+0.5)/(1+0.5))
  for(const query of ['zebroid','zebroid zebroid','zebroid ghxztq']){
    const {hits}=retrieveCapabilities(index,query,{baseline:[],excludedEntryIds:['skill:test/gamma']})
    assert.deepEqual(hits.map(h=>h.entryId),['skill:test/alpha'])
    assert.deepEqual(hits[0].channels,[
      {channel:'capability-lexical',rank:1,rawScore:5*idf*2.2/2.2},
      {channel:'ontology-facets',rank:1,rawScore:4*idf*2.2/2.2},
    ])
  }
  assert.deepEqual(retrieveCapabilities(index,'ghxztq',{baseline:[]}).hits,[])
  assert.deepEqual(retrieveCapabilities(index,'zebroid',{baseline:[],excludedEntryIds:['skill:test/alpha']}).hits,[])
})
