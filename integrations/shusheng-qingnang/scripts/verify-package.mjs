import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const filename = `${manifest.name.replace(/^@/, '').replaceAll('/', '-')}-${manifest.version}.tgz`
const delivery = path.join(root, 'deliveries', filename)
const archive = process.argv[2] ? path.resolve(process.argv[2]) : fs.existsSync(delivery) ? delivery : path.join(root, filename)
const compressed = fs.readFileSync(archive)
const tar = gunzipSync(compressed)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const text = bytes => bytes.toString('utf8').replace(/\0.*$/s, '')
const expected = new Set(['package.json'])
const forbidden = /(?:^|\/)(?:\.[^/]+|node_modules|profiles?|sessions?|logs?|deliveries|backups?)(?:\/|$)|(?:\.tgz|\.zip|\.bak|\.key|\.pem)$|(?:^|\/)(?:credentials?|secrets?|tokens?)(?:\.|\/|$)/i
function addContract(relative) {
  const clean=relative.replace(/\/$/,'')
  assert.ok(clean && !clean.includes('..') && !path.isAbsolute(clean) && !clean.includes('\\'), `Invalid files contract: ${relative}`)
  assert.ok(!forbidden.test(clean), `Sensitive files contract: ${clean}`)
  const absolute=path.join(root,clean), stat=fs.lstatSync(absolute)
  assert.ok(!stat.isSymbolicLink(), `Symlinks not permitted: ${clean}`)
  if(stat.isDirectory())for(const name of fs.readdirSync(absolute))addContract(`${clean}/${name}`)
  else {assert.ok(stat.isFile(), `Not a regular file: ${clean}`);expected.add(clean)}
}
assert.ok(Array.isArray(manifest.files)&&manifest.files.length,'Explicit package.files contract required')
for(const item of manifest.files)addContract(item)
// npm automatically includes standard package documentation/license files.
for(const name of fs.readdirSync(root))if(/^(?:readme|licen[cs]e|copying|notice)(?:\..*)?$/i.test(name)&&fs.lstatSync(path.join(root,name)).isFile())expected.add(name)
const names=new Set(), fileHashes={}
for(let offset=0;offset+512<=tar.length;){
  const header=tar.subarray(offset,offset+512)
  if(header.every(b=>b===0))break
  const prefix=text(header.subarray(345,500)), base=text(header.subarray(0,100)), name=prefix?`${prefix}/${base}`:base
  const size=parseInt(text(header.subarray(124,136)).trim(),8)||0, type=String.fromCharCode(header[156])
  assert.ok(type==='0'||type==='\0',`Unsupported TAR type ${type}: ${name}`)
  assert.ok(name.startsWith('package/')&&!name.includes('..')&&!name.includes('\\'),`Invalid package path: ${name}`)
  const relative=name.slice('package/'.length)
  assert.ok(!forbidden.test(relative),`Sensitive archive path: ${relative}`)
  assert.ok(expected.has(relative),`Outside package.files contract: ${relative}`)
  assert.ok(!names.has(relative),`Duplicate package entry: ${relative}`)
  assert.ok(offset+512+size<=tar.length,`Truncated TAR entry: ${relative}`)
  names.add(relative)
  const content=tar.subarray(offset+512,offset+512+size)
  const actualHash=hash(content)
  assert.equal(actualHash,hash(fs.readFileSync(path.join(root,relative))),`Stale package file: ${relative}`)
  fileHashes[relative]=actualHash
  if(relative==='package.json'){const packed=JSON.parse(content.toString('utf8'));assert.equal(packed.version,manifest.version);assert.equal(packed.name,manifest.name)}
  offset+=512+Math.ceil(size/512)*512
}
assert.deepEqual([...names].sort(),[...expected].sort(),'Archive must exactly match manifest contract and npm automatic metadata')
for(const required of ['market-ui.html','market-ui.js','market-ui.css','lib/market.js','data/market-v6-capabilities.json','data/market-user-cards.json','data/market-user-cards.en.json.gz','task-ui.html','task-ui.js','task-ui.css','lib/task-retrieval.js','client.js','index.js','lib/atlas.js','data/atlas.json','locale/en.json','locale/zh.json','icon.svg','cordis.patch.yml'])assert.ok(names.has(required),required)
console.log(JSON.stringify({archive,version:manifest.version,packageName:manifest.name,files:names.size,bytes:compressed.length,sha256:hash(compressed),verifiedAgainst:'package.files + npm automatic package.json/readme/license metadata',fileHashes},null,2))
