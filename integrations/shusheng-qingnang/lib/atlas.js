/** Decode the source-bound tuple snapshot once on the Host; no synthetic edges. */
import { gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'

function unpack(packed) {
  if (packed.encoding !== 'gzip-base64') throw new Error('Unsupported atlas encoding')
  const bytes = gunzipSync(Buffer.from(packed.data, 'base64'))
  if (bytes.length !== packed.jsonBytes || createHash('sha256').update(bytes).digest('hex') !== packed.sha256) throw new Error('Atlas payload integrity mismatch')
  return JSON.parse(bytes.toString('utf8'))
}
export function decodeAtlas(raw) {
  if (raw.schemaVersion !== 1) throw new Error('Unsupported atlas schema')
  const table = unpack(raw.strings)
  const s = i => i == null ? null : raw.stringPrefixes[table[i][0]] + table[i][1]
  const entries = raw.entries.map(r => ({ id:s(r[0]), name:s(r[1]), type:s(r[2]), repository:s(r[3]), revision:s(r[4]), kind:'entry' }))
  const capabilities = raw.capabilities.map(r => ({ id:s(r[0]), kind:'capability', implementationId:entries[r[1]]?.id, domain:s(r[2]), subdomain:s(r[3]), task:s(r[4]), name:s(r[4]), database:r[5].map(s), inputs:r[6].map(v=>v.map(s)), outputs:r[7].map(v=>v.map(s)), contractDigest:s(r[8]) }))
  const nodes = [...entries,...capabilities]
  const evidence = unpack(raw.evidence).map(r=>({kind:s(r[0]),source:s(r[1]),locator:s(r[2]),quote:s(r[3]),contentSha256:s(r[4]),quoteTruncated:r[5]}))
  const edges = raw.relations.map(r=>({id:s(r[0]),type:s(r[1]),from:nodes[r[2]]?.id,to:nodes[r[3]]?.id,evidence:evidence[r[4]] ?? null,evidenceQuote:evidence[r[4]]?.quote ?? null,condition:s(r[5]),observed:r[6],runtimeVerified:r[7],verification:s(r[8]),source:s(r[9])}))
  if (edges.some(e=>!e.from || !e.to)) throw new Error('Atlas has unresolved endpoints')
  return {schemaVersion:1,meta:raw.meta,nodes,edges}
}
