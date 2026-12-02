// LOCKED: false
import {createHash} from 'node:crypto'
import {lstat,readFile,writeFile,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {reviewedBiomcpArtifact} from './biomcp-analysis-runtime.js'

export const BIOMCP_BED_RUNTIME_POLICY = 'biomcp-bed-jaccard-label-v1'
export const BIOMCP_BED_BUNDLES = {
  'bundle.js': ['7a19b6e35713a7ba5d9809d854f9b3b463b339a661a4bfd509a8d10d3ea337a9','e340d4de007b3436e36a416227213a601a823e8dbee90b1f2e516c823cef559b'],
  'cli.js': ['13cc271fd6a94e3cfa4fe596698752d692625d7de5eb25a28f15fb14be15642c','271f1653824ac0ecd1128ddc81f4de544f6d7f3924053242326eb15c5dbf6272'],
  'remote.js': ['85f0cba46e8e31860bc0afbff3b1a513f1f79279182c42d22c436cd924df7284','23ce4001e939f1cb28baac751aa3195832729caa37805437e11a99ca1a45523e'],
  'biowasm.js': ['fa795f598ed360fd921b2e4a9a2ec8682393d5c8027c90c9eda26e6c98e375fb','237811b1629ee69ac6888fd8728ba8bdad949d36e1992027f6829a8539ee455d'],
} as const

type Identity = {packageName?:string;version?:string;bin?:string;integrity?:string}
const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex')

// 数据：固定制品及显式Biowasm开关；算法：只对该构件启用Jaccard字段名修正，不影响未启用功能的旧Provider。
export function biomcpBedRuntimePolicy(identity:Identity,env:NodeJS.ProcessEnv):string|undefined {
  const enabled=env.ANALYSIS_BIOWASM
  return reviewedBiomcpArtifact(identity)&&enabled!==undefined&&enabled!==''&&enabled!=='0'&&enabled.toLowerCase()!=='false'
    ?BIOMCP_BED_RUNTIME_POLICY:undefined
}

// 数据：修正配方和完整原/新摘要；算法：配方字节参与缓存身份，修正变化不会误用旧Provider。
export function biomcpBedRuntimeIdentity(policy:string|undefined):string {
  if(policy===undefined)return ''
  if(policy!==BIOMCP_BED_RUNTIME_POLICY)throw new Error('BioMCP bed runtime identity has an unknown policy')
  return hash(JSON.stringify({policyId:policy,files:BIOMCP_BED_BUNDLES}))
}

// 数据：已核对包内路径；算法：拒绝链接和非常规文件后读取，目录及原文不会通过不可信路径替换。
async function safeRead(root:string,path:string):Promise<Buffer> {
  const parts=path.split('/');let current=root
  for(let i=0;i<parts.length;i++){
    current=join(current,parts[i]!);const info=await lstat(current)
    if(info.isSymbolicLink()||(i===parts.length-1?!info.isFile():!info.isDirectory()))throw new Error('BioMCP bed runtime contains an unsafe path')
  }
  return await readFile(current)
}

// 数据：四个固定原bundle、原文备份及适配账本；算法：新装仅改一个标注字符串，复用只核对既有账本/原文/产物，未知改动拒绝。
export async function prepareBiomcpBedRuntime(root:string,identity:Identity,policy:string|undefined,mode:'install'|'verify'):Promise<void>{
  if(policy===undefined)return
  if(policy!==BIOMCP_BED_RUNTIME_POLICY||!reviewedBiomcpArtifact(identity))throw new Error('BioMCP bed runtime policy does not match the reviewed artifact')
  const ledgerName='dsh-med-biomcp-bed-runtime.json',backup='dsh-med-biomcp-original'
  const ledger={schemaVersion:1,policyId:policy,files:BIOMCP_BED_BUNDLES}
  const existing=await lstat(join(root,ledgerName)).catch(()=>undefined)
  if(existing!==undefined){
    if(JSON.stringify(JSON.parse((await safeRead(root,ledgerName)).toString()))!==JSON.stringify(ledger))throw new Error('BioMCP bed runtime ledger differs from its reviewed policy')
    for(const[name,[before,after]]of Object.entries(BIOMCP_BED_BUNDLES)){
      const original=await safeRead(root,backup+'/'+name),actual=await safeRead(root,'node_modules/biomcp/dist/'+name)
      if(hash(original)!==before||hash(actual)!==after||original.toString().replace('"n contigs"','"n intersections"')!==actual.toString())throw new Error('BioMCP bed runtime original or adapted bundle changed')
    }
    return
  }
  if(mode==='verify')throw new Error('BioMCP bed runtime ledger is missing')
  const originals=new Map<string,Buffer>()
  for(const[name,[before,after]]of Object.entries(BIOMCP_BED_BUNDLES)){
    const original=await safeRead(root,'node_modules/biomcp/dist/'+name)
    if(hash(original)!==before||hash(original.toString().replace('"n contigs"','"n intersections"'))!==after)throw new Error('BioMCP bed runtime original bundle differs from the reviewed artifact')
    originals.set(name,original)
  }
  await mkdir(join(root,backup))
  for(const[name,original]of originals){
    await writeFile(join(root,backup,name),original,{flag:'wx'})
    await writeFile(join(root,'node_modules/biomcp/dist',name),original.toString().replace('"n contigs"','"n intersections"'))
  }
  await writeFile(join(root,ledgerName),JSON.stringify(ledger,null,2)+'\n',{flag:'wx'})
}
