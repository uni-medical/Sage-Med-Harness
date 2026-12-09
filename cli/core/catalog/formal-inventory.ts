// LOCKED: false
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir, unlink} from 'node:fs/promises'
import {basename, dirname, join, resolve} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {readIntakeFile, assertIntakePath} from '../shared/fs-lock.js'
import {atomicWrite} from '../../commands/metaharness/store.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {materializeUserPlugin} from '../../commands/create/user-plugin-files.js'
import {generatedPluginArtifact} from '../../commands/create/generated-plugin-install.js'
import {generatedSkillArtifact} from '../../commands/create/generated-skill-install.js'
import {generatedMcpArtifact} from '../../commands/create/generated-mcp-install.js'
import type {UserEntry, UserInventory, UserInventoryReadOptions} from './user-inventory.js'

/** 数据：候选目录与显式部署配置；算法：正式集合与候选集合同层级，各测试/部署目录保持隔离。 */
export function formalInventoryRoot(root: string, options: UserInventoryReadOptions = {}): string {
  if (options.formalRoot !== undefined) assert(typeof options.formalRoot === 'string' && options.formalRoot.trim().length > 0 && !options.formalRoot.includes('\0'), 'invalid explicit Formal inventory root')
  return resolve(options.formalRoot ?? process.env.DSH_MED_FORMAL_INVENTORY ?? (basename(root) === 'user-inventory' ? join(dirname(root), 'formal-inventory') : root + '-formal'))
}
export const isFormalAdmission = (row: UserEntry): boolean => row.entry.trust === 'formal' && row.installationCheck?.admissionVersion === 2 && row.installationCheck.status === 'passed'

/** 数据：两个集合及可能中断的短事务；算法：读取同一提交快照，避免晋级中途丢失或重复 Entry。 */
export async function readInventoryStores(root: string, options: UserInventoryReadOptions = {}): Promise<Array<{root: string; value: unknown; formal: boolean}>> {
  const formal = formalInventoryRoot(root, options)
  assert(formal !== resolve(root), 'candidate and Formal inventory directories must differ')
  const transaction = async () => {
  const pending = await readIntakeFile(join(root, '.inventory-transaction.json'), true, 512 * 1024 * 1024)
  if (pending) {
    const value = JSON.parse(pending.toString())
    assert(value.schemaVersion === 1 && value.formalRoot === formal && value.digest === snapshotDigest({candidate:value.candidate, formal:value.formal}), 'invalid inventory transaction')
    return [{root,value:value.candidate,formal:false},{root:formal,value:value.formal,formal:true}]
  }
  }
  // 每次提交都会改写候选文件的唯一提交标记，即使候选项未变化，也能识别交错读取。
  for(let attempt=0;attempt<5;attempt++) {
    const pending=await transaction();if(pending)return pending
    const before=await readIntakeFile(join(root,'index.json'),true,256*1024*1024)
    const formalBytes=await readIntakeFile(join(formal,'index.json'),true,256*1024*1024)
    const current=await transaction();if(current)return current
    // 事务可能在读取日志时完成并移除日志，最后读取候选索引才能识别该次提交。
    const after=await readIntakeFile(join(root,'index.json'),true,256*1024*1024)
    if(before?.equals(after??Buffer.alloc(0)) || !before&&!after)return [{root,value:before?JSON.parse(before.toString()):undefined,formal:false},{root:formal,value:formalBytes?JSON.parse(formalBytes.toString()):undefined,formal:true}]
  }
  throw Error('inventory changed repeatedly while reading; retry after the current writer finishes')
}

/** 数据：通过三层检查的固定版本；算法：复制可移植检查证据与源码，不复制虚拟环境，不依赖旧机器绝对路径。 */
async function prepareFormal(row: UserEntry, root: string, formal: string): Promise<void> {
  const check=row.installationCheck!
  const existing=await readIntakeFile(join(formal,check.report),true,16*1024*1024)
  if (!existing) {
    const bytes=(await readIntakeFile(join(root,check.report),false,16*1024*1024))!, report=JSON.parse(bytes.toString())
    assert(report.admissionVersion===2 && report.receiptFile==='receipt.json' && report.independentCheck?.integration?.passed, 'Formal export requires portable three-layer evidence')
    const parent=join('checks',row.id.split('/').at(-1)!)
    const files=[check.report,join(dirname(check.report),'receipt.json'),join(parent,report.independentCheck.policy.file)]
    for(const file of files){const data=(await readIntakeFile(join(root,file),false,16*1024*1024))!;const target=join(formal,file);await assertIntakePath(target);await mkdir(dirname(target),{recursive:true});await atomicWrite(target,data.toString())}
  }
  await materializeUserPlugin(row,formal)
  const artifact=row.entry.type==='dsh-plugin'?generatedPluginArtifact(row):row.entry.type==='skill'?generatedSkillArtifact(row):generatedMcpArtifact(row)
  const target=join(formal,'artifacts',row.id.split('/').at(-1)!,row.version+'.json')
  const bytes=JSON.stringify(artifact,null,2)+'\n', previous=await readIntakeFile(target,true,32*1024*1024)
  if(previous)assert(previous.toString()===bytes,'Formal artifact changed')
  else{await assertIntakePath(target);await mkdir(dirname(target),{recursive:true});await atomicWrite(target,bytes)}
}

/** 数据：完整视图；算法：先冻结晋级制品，再以可恢复事务将通过项移入正式索引，其余留在候选索引。 */
export async function writeInventoryStores(inventory: Pick<UserInventory, '_locked' | 'entries'>, root: string, assertOwned: () => Promise<void>): Promise<void> {
  await assertOwned()
  const formalRoot=formalInventoryRoot(root)
  const commit=randomUUID()
  const document=(entries:UserEntry[]):UserInventory & {_commit:string}=>({_locked:inventory._locked,_commit:commit,schemaVersion:1,kind:'dsh-med-user-inventory',entries,digest:snapshotDigest({schemaVersion:1,kind:'dsh-med-user-inventory',entries})})
  const formal=document(inventory.entries.filter(isFormalAdmission)), candidate=document(inventory.entries.filter(row=>!isFormalAdmission(row)))
  // 各 Entry 的固定制品与证据路径互不重叠，可并行核对。失败时等待已启动任务结束，再释放写锁。
  let cursor=0
  const failures:unknown[]=[]
  await Promise.all(Array.from({length:Math.min(8,formal.entries.length)},async()=>{
    while(cursor<formal.entries.length&&!failures.length){
      const row=formal.entries[cursor++]!
      try{await assertOwned();await prepareFormal(row,root,formalRoot)}catch(error){failures.push(error)}
    }
  }))
  if(failures.length)throw failures[0]
  const bytes=(value:unknown)=>{const text=JSON.stringify(value,null,2)+'\n';assert(Buffer.byteLength(text)<=256*1024*1024,'inventory exceeds 256 MiB');return text}
  const formalBytes=bytes(formal),candidateBytes=bytes(candidate)
  const installBytes=JSON.stringify({_locked:false,schemaVersion:1,kind:'dsh-med-formal-install',inventoryDigest:formal.digest,entries:formal.entries.map(row=>({entryId:row.id,entryVersion:row.version,type:row.entry.type,source:row.entry.install!.source,artifact:'artifacts/'+row.id.split('/').at(-1)!+'/'+row.version+'.json',evidence:row.installationCheck!.report}))},null,2)+'\n'
  await assertIntakePath(formalRoot);await mkdir(formalRoot,{recursive:true})
  const pending=join(root,'.inventory-transaction.json')
  // 全部制品仍已核对。正式内容及安装清单均未变化且没有中断事务时，只需原子提交候选索引。
  const previousFormal=await readIntakeFile(join(formalRoot,'index.json'),true,256*1024*1024)
  const previousInstall=await readIntakeFile(join(formalRoot,'install.json'),true,16*1024*1024)
  if(previousFormal&&previousInstall?.equals(Buffer.from(installBytes))&&!await readIntakeFile(pending,true,512*1024*1024)){
    const {_commit:previousCommit,...previousBody}=JSON.parse(previousFormal.toString())
    const {_commit:nextCommit,...nextBody}=formal
    if(typeof previousCommit==='string'&&isDeepStrictEqual(previousBody,nextBody)){
      await atomicWrite(join(root,'index.json'),candidateBytes,assertOwned)
      return
    }
  }
  await atomicWrite(pending,JSON.stringify({schemaVersion:1,formalRoot,candidate,formal,digest:snapshotDigest({candidate,formal})})+'\n',assertOwned)
  await atomicWrite(join(formalRoot,'index.json'),formalBytes,assertOwned)
  await atomicWrite(join(formalRoot,'install.json'),installBytes,assertOwned)
  await atomicWrite(join(root,'index.json'),candidateBytes,assertOwned)
  await assertOwned()
  await unlink(pending)
}
