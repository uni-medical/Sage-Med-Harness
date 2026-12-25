// LOCKED: false
import assert from 'node:assert/strict'
import {constants} from 'node:fs'
import {lstat,open} from 'node:fs/promises'
import {isAbsolute,join} from 'node:path'
import {assertIntakePath,readIntakeFile} from '../../core/shared/fs-lock.js'
import {defaultFetch} from '../../core/installer/engine/shared.js'
import {downloadReviewedPythonArtifact,writeVerifiedArtifact} from '../../core/installer/runtime/reviewed-python-wheels.js'
import {object,parseUnambiguousJson} from '../metaharness/manifest.js'
import type {WheelLock} from './python-wheels.js'

type Release={releaseCommit:string;assetPath:string}
export type ExtensionSpec={
  repository:string;revision:string;module:string
  setupSha256:string;sourceSha256:string;buildLockSha256:string
}

// A bundled artifact is deliberately not a download location. The source
// hashes identify what was reviewed, not an instruction to run a build.
export function extensionSpec(raw:unknown):ExtensionSpec {
  const {repository,revision,module,setupSha256,sourceSha256,buildLockSha256}=
    object(raw,['repository','revision','module','setupSha256','sourceSha256','buildLockSha256'])
  const digest=(s:unknown):s is string=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
  assert(typeof repository==='string' && /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/.test(repository) &&
    typeof revision==='string' && /^[a-f0-9]{40}$/.test(revision) &&
    typeof module==='string' && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(module) && module.length<=80 &&
    digest(setupSha256) && digest(sourceSha256) && digest(buildLockSha256),
    'expected an immutable extension source and a reviewed build lock')
  return {repository,revision,module,setupSha256,sourceSha256,buildLockSha256}
}

type WheelFacts={filename:string; sha256:string; bytes:number; imports?:string[]
  project:string;version:string;wheelTag:string}
type RegistrySource=WheelFacts & {url:string;indexUrl:string;build?:never} & (Release | {releaseCommit?:never;assetPath?:never})
type Source=RegistrySource | (WheelFacts & {build:ExtensionSpec;url?:never;indexUrl?:never})
type Wheel=Pick<WheelLock['wheels'][number],'name'|'sha256'>
export const regularWheelLimit=256*1024**2
export const recordedWheelLimit=3*1024**3

// Reserved coordinates for the offline single-module builds. Never send a
// missing pinned source module name or repository revision to an index.
export function isBundledWheel(filename:string) {
  return /^[a-z][a-z0-9_]{0,79}-0\+g[a-f0-9]{40}-(cp31[0-3])-\1-linux_x86_64\.whl$/i.test(filename)
}

// A location can only recover the exact bytes already authorized by the lock.
// Registry URLs must resolve directly. A reviewed release additionally fixes
// the source revision and the exact public asset path, never a signed URL.
const assetPath=/^\/github-production-release-asset\/[1-9][0-9]{0,15}\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
function checkedSource(raw:unknown):Source {
  const row=object(raw,['filename','sha256','bytes','url','imports','project','version','indexUrl','wheelTag','releaseCommit','assetPath','build'])
  const {filename,sha256,bytes,url,imports}=row
  assert(typeof filename==='string' && /^[a-zA-Z0-9][\w.]*-[0-9][\w.+]*-[\w.+-]+\.whl$/.test(filename) && filename.length<=220 &&
    typeof sha256==='string' && /^[a-f0-9]{64}$/.test(sha256) &&
    typeof bytes==='number' && Number.isSafeInteger(bytes) && bytes>0 && bytes<=recordedWheelLimit,'invalid recorded wheel')
  // Parse the wheel's distribution and compatibility tags, including its
  // optional numeric build tag. These values never authorize a new artifact.
  const parts=filename.slice(0,-4).split('-')
  const name=parts[0]!.toLowerCase().replace(/[._]+/g,'-'),version=parts[1]!
  assert((parts.length===5 || parts.length===6 && /^[0-9][\w.]*$/.test(parts[2]!)) &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name) && /^[0-9][\w.+]*$/.test(version) &&
    parts.slice(-3).every(v=>/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/.test(v)),'invalid recorded wheel filename')
  if(Object.hasOwn(row,'build')) {
    const build=extensionSpec(row.build)
    const abi=parts[2]
    assert(isBundledWheel(filename) && !['url','indexUrl','releaseCommit','assetPath'].some(k=>Object.hasOwn(row,k)) &&
      bytes<=16*1024**2 && parts.length===5 && parts[0]===build.module && version==='0+g'+build.revision &&
      abi && /^cp31[0-3]$/.test(abi) && abi===parts[3] && parts[4]==='linux_x86_64' &&
      Array.isArray(imports) && imports.length===1 && imports[0]===build.module,
      'unexpected bundled Python extension')
    const identity={project:name,version,wheelTag:parts.slice(-3).join('-')}
    for(const [k,v] of Object.entries(identity)) assert(row[k]===undefined || row[k]===v,'extension identity changed')
    return {...identity,build,filename,sha256,bytes,imports:[build.module]}
  }
  assert(!isBundledWheel(filename),'missing bundled extension provenance')
  assert(typeof url==='string' && url.length<=480,'invalid recorded wheel')
  const path=url.slice(0,url.lastIndexOf('/')+1)
  const leaf=url.slice(path.length)
  const release=/^(https:\/\/github\.com\/[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}\/releases\/)download\/([a-zA-Z0-9][a-zA-Z0-9_.+-]{0,159})\/$/.exec(path)
  let pin:Release|undefined
  if (release) {
    const {releaseCommit,assetPath:path}=row
    // One public release may carry distinct PEP 440 local builds. Compare
    // the public part only with the tag. The URL leaf, recorded version,
    // commit, release asset ID and wheel digest still pin one exact build.
    const local=/^([0-9]+(?:\.[0-9]+)*(?:(?:a|b|rc)[0-9]+)?(?:\.post[0-9]+)?(?:\.dev[0-9]+)?)\+[a-z0-9]+(?:\.[a-z0-9]+)*$/.exec(version)
    const matches=(v:string)=>release[2]===parts[0]+'-'+v || release[2]==='v'+v || release[2]===v
    assert((matches(version) || local && matches(local[1]!)) &&
      typeof releaseCommit==='string' && /^[a-f0-9]{40}$/.test(releaseCommit) &&
      typeof path==='string' && assetPath.test(path),'expected a pinned versioned release asset')
    pin={releaseCommit,assetPath:path}
  } else assert(!Object.hasOwn(row,'assetPath') && !Object.hasOwn(row,'releaseCommit'),'unexpected wheel release fields')
  const pypi=/^https:\/\/files\.pythonhosted\.org\/packages\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{60}\/$/.test(path)
  const channel=/^https:\/\/download(?:-r2)?\.pytorch\.org\/whl\/(cpu|cu[1-9][0-9]{2})\/$/.exec(path)?.[1]
  if(channel && (channel!=='cpu' || version.includes('+')))
    assert(version.endsWith('+'+channel),'recorded wheel build differs from the registry channel')
  assert(bytes<=regularWheelLimit || pypi || channel,'large wheels require a direct registry URL')
  assert((release || pypi || channel ||
    ['www','archive1'].some(host=>path==='https://'+host+'.piwheels.org/simple/'+name+'/')) &&
    (leaf===filename || leaf===encodeURIComponent(filename)), 'unexpected recorded wheel URL')
  const indexUrl=release ? release[1]! : path.startsWith('https://files.pythonhosted.org/') ? 'https://pypi.org/simple/' :
    channel ? 'https://download.pytorch.org/whl/'+channel+'/' : 'https://www.piwheels.org/simple/'
  const identity={project:name,version,indexUrl,wheelTag:parts.slice(-3).join('-')}
  for (const [k,v] of Object.entries(identity)) {
    assert(!Object.hasOwn(row,k) || row[k]===v,'recorded wheel identity changed')
  }
  // Optional top-level names from the verified ZIP directory rank locks.
  // They never grant download permission or count as a successful import.
  assert(imports===undefined || (Array.isArray(imports) && imports.length<=256 &&
    imports.every((v,i)=>typeof v==='string' && /^[A-Za-z_][A-Za-z0-9_]{0,119}$/.test(v) &&
      (!i || imports[i-1]<v))),'invalid recorded wheel imports')
  return {...identity,filename,sha256,bytes,url,...(pin??{}),...(imports?{imports}:{})}
}

export async function readWheelSources(file:string) {
  assert(isAbsolute(file),'use an absolute wheel source manifest')
  const bytes=await readIntakeFile(file,false,4*1024*1024)
  return parseWheelSources(bytes!)
}

export function parseWheelSources(bytes:Buffer) {
  assert(bytes.length<=4*1024*1024,'wheel source manifest too large')
  const {schemaVersion,wheels}=object(parseUnambiguousJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes)),['schemaVersion','wheels'])
  assert(schemaVersion===1 && Array.isArray(wheels) && wheels.length>0 && wheels.length<=8192,'invalid wheel source manifest')
  const sources=new Map<string,Source>()
  for (const raw of wheels) {
    const item=checkedSource(raw)
    const key=item.filename.toLowerCase()
    assert(!sources.has(key),'duplicate recorded wheel')
    sources.set(key,item)
  }
  return sources
}

export function recordedWheel(sources:ReadonlyMap<string,Source>,wheel:Wheel) {
  const item=sources.get(wheel.name.toLowerCase())
  assert(item?.filename===wheel.name && item.sha256===wheel.sha256,'missing or changed wheel source for '+wheel.name)
  return item
}

// Only a complete recorded set may use the larger archive and disk limits.
// Local locks without a reviewed source manifest retain their original caps.
export function recordedWheelBudget(sources:ReadonlyMap<string,Source>,wheels:readonly Wheel[]) {
  const records=wheels.map(w=>recordedWheel(sources,w))
  const large=records.some(w=>w.bytes>regularWheelLimit)
  const total=records.reduce((n,w)=>n+w.bytes,0)
  assert(total<=(large?6:1)*1024**3,'reviewed Python wheel set exceeds size limit')
  return {large,total,records}
}

// A pinned native wheel can exceed the largest Node Buffer. Stream from
// the opened regular file into a private, exclusively created staging file.
export async function stageRecordedWheel(file:string,stage:string,wheel:Wheel,sources:ReadonlyMap<string,Source>) {
  const {bytes,sha256,filename}=recordedWheel(sources,wheel)
  assert(isAbsolute(file) && isAbsolute(stage) && /^[A-Za-z0-9][\w.+-]*\.whl$/.test(filename))
  await assertIntakePath(file)
  await assertIntakePath(stage)
  const before=await lstat(file)
  assert(before.isFile() && before.size===bytes && bytes<=recordedWheelLimit,'recorded wheel size changed')
  const handle=await open(file,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0))
  try {
    const opened=await handle.stat()
    assert(opened.isFile() && opened.dev===before.dev && opened.ino===before.ino && opened.size===bytes,
      'recorded wheel changed while opening')
    async function* chunks() {
      let offset=0
      while(offset<bytes) {
        const buffer=Buffer.allocUnsafe(Math.min(1024*1024,bytes-offset))
        const {bytesRead}=await handle.read(buffer,0,buffer.length,offset)
        assert(bytesRead>0,'truncated recorded wheel')
        offset+=bytesRead
        yield buffer.subarray(0,bytesRead)
      }
      const end=await handle.stat()
      assert(end.size===bytes && end.mtimeMs===opened.mtimeMs,'recorded wheel changed while reading')
    }
    await writeVerifiedArtifact(chunks(),{filename,integrity:'sha256:'+sha256},join(stage,filename))
  } finally {await handle.close()}
}

export async function fetchRecordedWheel(wheel:Wheel,sources:ReadonlyMap<string,Source>,stage:string,fetcher=defaultFetch()) {
  const source=checkedSource(recordedWheel(sources,wheel))
  assert(!source.build,'missing bundled extension wheel. Restore the reviewed file alongside the lock')
  const {filename,sha256,bytes,url}=source
  if (source.assetPath) {
    const pinned='https://release-assets.githubusercontent.com'+source.assetPath
    // Only this download may use the release service. Never pass the
    // transient URL to the writer, an error, a subprocess or another origin.
    const request=fetcher
    fetcher=async (input,init)=>{
      assert(input===url && init?.redirect==='error','unexpected release request')
      const reply=await request(url,{redirect:'manual',signal:init.signal??null,credentials:'omit'})
      await reply.body?.cancel()
      const next=reply.headers.get('location')
      assert(reply.status===302 && next && next.length<=8192 && next.startsWith(pinned+'?') &&
        /^[!-~]+$/.test(next) && !next.includes('#') && !next.includes('\\'),'unexpected wheel release destination')
      try {return await request(next,{redirect:'error',signal:init.signal??null,credentials:'omit'})}
      catch {throw new Error('reviewed release asset unavailable')}
    }
  }
  const parts=bytes>regularWheelLimit ? Math.min(16,Math.ceil(bytes/(64*1024**2))) : undefined
  return downloadReviewedPythonArtifact({filename,integrity:'sha256:'+sha256,bytes,url,
    ...(parts?{downloadParts:parts,downloadTimeoutMs:Math.max(600_000,Math.ceil(bytes/1024))}:{})},stage,fetcher)
}
