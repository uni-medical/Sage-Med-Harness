// LOCKED: false
import {maxPythonBytes,pathSettingEvidence} from './python-entries.js'
import {safeRepoPath} from './repo-manifests.js'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {assertIntakePath, readIntakeFile,intakeHash} from '../../../core/shared/fs-lock.js'
import {run} from '../../../core/shared/process.js'
import {githubRepositoryGet, workflowHttpGet} from '../../../core/shared/workflow-http.js'
import {parseUnambiguousJson, object} from '../../metaharness/manifest.js'

const limit=8*1024*1024
const gitEnv={PATH:process.env.PATH, ...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{}),
  GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
  GIT_ALLOW_PROTOCOL:'https',GIT_LFS_SKIP_SMUDGE:'1',GIT_TEMPLATE_DIR:''}

async function git(args:string[],cwd:string) {
  const r=await run(['git','-c','credential.helper=','-c','http.followRedirects=false',...args],
    {env:gitEnv,cwd,timeoutMs:30000,maxOutputBytes:limit})
  assert(r.exitCode===0,'unable to read pinned Git objects')
  return r.stdout
}
export async function githubHead(repository:string) {
  const refs=await git(['ls-remote',repository+'.git','HEAD'],tmpdir())
  return /^([0-9a-f]{40})\s+HEAD\s*$/.exec(refs)?.[1]
}

// Fetch only commit and tree objects. No checkout, submodules or repository hooks.
export async function gitTree(repository:string,revision:string) {
  assert(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repository) && /^[a-f0-9]{40}$/.test(revision))
  const dir=await mkdtemp(join(tmpdir(),'paper-tree-'))
  try {
    await git(['init','--bare','--template=','.'],dir)
    await git(['fetch','--quiet','--no-tags','--no-recurse-submodules','--depth=1','--filter=blob:none',repository+'.git',revision],dir)
    assert((await git(['rev-parse','--verify','FETCH_HEAD^{commit}'],dir)).trim()===revision,'Git revision mismatch')
    const raw=await git(['ls-tree','-rz',revision],dir)
    assert(!raw || raw.endsWith('\0'),'incomplete tree')
    return {sha:revision,truncated:false,tree:raw.split('\0').slice(0,-1).map(record=>{
      const m=/^([0-7]{6}) (blob|commit) ([a-f0-9]{40})\t(.+)$/s.exec(record)
      assert(m,'invalid ls-tree record')
      return {mode:m[1]!,type:m[2]!,sha:m[3]!,path:m[4]!}
    })}
  } finally {await rm(dir,{force:true,recursive:true})}
}

export function repositoryGet(get:typeof workflowHttpGet,url:string) {
  const signal=AbortSignal.timeout(15000)
  return get===workflowHttpGet ? githubRepositoryGet(url,signal) : get(url,signal)
}

interface FileRow {path:string;mode:string;type:string;sha?:string;size?:number}
function checkTree(raw:unknown,revision:string,requireHash:boolean) {
  const data=object(raw)
  assert(data.sha===revision && data.truncated===false && Array.isArray(data.tree) && data.tree.length<=100000,
    'incomplete or mismatched repository tree')
  const names=new Set<string>()
  for (const row of data.tree) {
    assert(row && typeof row.path==='string' && !names.has(row.path) && !row.path.includes('\0') &&
      ['blob','tree','commit'].includes(row.type) && typeof row.mode==='string' &&
      (row.size===undefined || Number.isSafeInteger(row.size) && row.size>=0) &&
      (!requireHash && row.sha===undefined || typeof row.sha==='string' && /^[0-9a-f]{40}$/.test(row.sha)),
    'invalid repository tree record')
    names.add(row.path)
  }
  return {truncated:false as const,tree:data.tree as FileRow[]}
}

const listings=new Map<string,ReturnType<typeof checkTree>>()
export async function repositoryTree(repository:string,revision:string,get:typeof workflowHttpGet) {
  const url='https://api.github.com/repos/'+repository.slice('https://github.com/'.length)+'/git/trees/'+revision+'?recursive=1'
  const live=get===workflowHttpGet
  const cached=live && listings.get(url)
  if (cached) return cached
  let listing
  try {
    const reply=await repositoryGet(get,url)
    assert(reply.status===200 && reply.bytes.length<=limit)
    listing=checkTree(parseUnambiguousJson(reply.bytes.toString('utf8')),revision,live)
  } catch(error) {
    if (!live) throw error
    listing=checkTree(await gitTree(repository,revision),revision,true)
  }
  if (live) {
    if (listings.size>=6) listings.delete(listings.keys().next().value!)
    listings.set(url,listing)
  }
  return listing
}

export class RepositoryCredentialError extends Error {
  constructor() {super('repository file withheld because it may contain a credential. Review a clean pinned revision before continuing. Do not copy or use the suspected value.')}
}

// A Git digest proves identity, not suitability for prompts or local storage.
// Never rewrite a pinned source to remove a secret and keep the original ID.
export function assertPublicSource(source: string | Buffer) {
  const value=typeof source==='string' ? source : source.toString('utf8')
  if (/(?:^|[^A-Za-z0-9_])(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})|-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/.test(value))
    throw new RepositoryCredentialError()
}

// Old audit records still need to be readable to check their identities.
// Apply current disclosure checks before caching, reusing or executing code.
// A literal value on a sensitive field can lack a provider-specific prefix.
export function assertShareableSource(source:string|Buffer) {
  assertPublicSource(source)
  const text=typeof source==='string'?source:source.toString('utf8')
  const fields=/(?:^|[^a-z0-9_])(?:[a-z0-9]{1,32}[_-]){0,6}(?:api[_-]?key|access[_-]?(?:token|key(?:[_-]?id)?)|secret[_-]?(?:access[_-]?)?key|client[_-]?secret|private[_-]?key|auth[_-]?token|password)["']?[ \t]*\]?[ \t]*[:=][ \t]*(?:[br])?(["'])([a-z0-9_+=./-]{16,256})\1/gi
  for(const match of text.matchAll(fields)){
    const literal=match[2]!
    if(/^your(?:[_-][a-z0-9]{1,16}){1,6}$/i.test(literal))continue
    throw new RepositoryCredentialError()
  }
}

const blobId=(bytes:Buffer)=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')

// A package frame is a locator, never a path to open. Reconstruct it from
// one reviewed public tree and a regular, content-addressed Git blob only.
export async function cachedPathSetting(root:string,repo:string,revision:string,frame:{sha256:string;line:number}) {
  assert(/^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(repo) &&
    /^[a-f0-9]{40}$/.test(revision) && /^[a-f0-9]{64}$/.test(frame.sha256) &&
    Number.isSafeInteger(frame.line) && frame.line>0 && frame.line<=999999999,'invalid source locator')
  const tree=await readIntakeFile(join(resolve(root),'trees',revision+'.json'),true,limit)
  if(!tree)return
  const raw=object(parseUnambiguousJson(tree.toString('utf8')))
  assert(raw.url==='https://api.github.com/repos/'+repo+'/git/trees/'+revision,'source repository changed')
  const files=checkTree(raw,revision,true).tree
  const matches=files.filter(row=>{
    if(!safeRepoPath(row.path) || !/^(?:[A-Za-z_]\w*\/)*[A-Za-z_]\w*\.py$/.test(row.path))return false
    return intakeHash(row.path)===frame.sha256 ||
      row.path.startsWith('src/') && intakeHash(row.path.slice(4))===frame.sha256
  })
  const [entry]=matches
  if(matches.length!==1 || !entry)return
  async function readModule(path:string) {
    const item=files.find(row=>row.path===path)
    if(!item?.sha || item.type!=='blob' || !['100644','100755'].includes(item.mode) ||
        !item.size || item.size>maxPythonBytes || files.some(row=>row.path===path.slice(0,-3)+'/__init__.py'))return
    const bytes=await readIntakeFile(join(resolve(root),'repositories',item.sha),true,maxPythonBytes)
    if(!bytes)return
    assert(bytes.length===item.size && blobId(bytes)===item.sha,'cached Python source changed')
    assertShareableSource(bytes)
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
  }
  const text=await readModule(entry.path)
  if(!text)return
  const hint=await pathSettingEvidence({files:[{path:entry.path,sha256:intakeHash(text)}]},
    {[entry.path]:text},entry.path+'#L'+frame.line,readModule)
  if(hint)return {repositoryRevision:revision,treeSha256:intakeHash(tree),...hint}
}

// A disk cache is optional. Neither a path nor a cached digest is trusted as evidence.
export async function pinnedBlob(sha:string,fetch:()=>Promise<Buffer>,directory=process.env.DSH_MED_REPO_CACHE) {
  assert(/^[0-9a-f]{40}$/.test(sha))
  const path=directory ? join(resolve(directory),sha) : undefined
  if (path) {
    const prior=await readIntakeFile(path,true,maxPythonBytes)
    if (prior && blobId(prior)===sha) {
      assertShareableSource(prior)
      return prior
    }
  }
  const bytes=await fetch()
  assert(blobId(bytes)===sha,'Git blob mismatch')
  assertShareableSource(bytes)
  if (path && bytes.length<=maxPythonBytes) {
    await assertIntakePath(resolve(directory!))
    await mkdir(resolve(directory!),{mode:0o700,recursive:true})
    await assertIntakePath(path)
    await writeFile(path,bytes,{flag:'wx',mode:0o600}).catch(e=>{if(e.code!=='EEXIST') throw e})
  }
  return bytes
}
