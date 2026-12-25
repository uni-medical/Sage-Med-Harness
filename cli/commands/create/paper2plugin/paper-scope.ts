// LOCKED: false
import assert from 'node:assert/strict'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {modelScope} from './plan-review.js'
import {readNeeds,type Need} from './routing.js'
import {mergeExtracted} from './planning-batches.js'
import {object} from '../../metaharness/manifest.js'
import type {MaterialWindow} from './evidence.js'

// An explicit empty extraction is a request for new source material.
// Replaying the identical frozen input cannot supply that evidence.
export const noMethodEvidence = '材料中没有可定位的运行方法。请提供包含输入、操作、输出的原文或实现。'
export const noRevisionEvidence = '本次修订没有提取到符合反馈范围且有原文依据的功能。原稿仍可用。请核对原稿已覆盖的操作和本次需要改变的行为。'
export const evidenceGap=(error?:string)=>error===noMethodEvidence || error===noRevisionEvidence

export const defaultAutoQuery = '实现原文提出的核心方法，让使用者能在新的输入上得到方法本身的结果。保留真实运行条件、外部依赖和可独立验收的功能。'

export const methodScope =
  '从材料推导实际运行需求。材料是方法依据，不能把本次读论文、列功能清单、查询组件目录、报告缺口或生成组件的工作交给未来用户。' +
  '先问实际使用者在新任务中提供什么，原方法怎样处理，使用者能拿到什么结果或观察到什么运行行为。' +
  '以作者提出的核心方法为主，保留运行必需的数据、模型、软件、工具接口、持久状态和自动触发条件。缺少条件时明确记录，不能假设用户已经提供中间结果。' +
  '保留必要的训练、检索和外部执行环节，按原文区分训练、推理与评测。禁止用模拟结果、论文中的固定数值或便于计算的指标替代方法。' +
  '只做一个不可拆的流程时列一项。仅在有独立使用价值、输入和可观察结果时拆分。内部步骤、不同角色和不同输出字段通常属于同一个流程。'

// Apply the same boundary at selection, planning and independent preflight.
export const executionScope =
  modelScope +
  '逐步核对三件事。① 输入从哪里来？只承认用户确实持有或前一步实际能产出的数据。不可把尚未得到的中间结果交给用户补做。' +
  '② 从这些输入到输出的规则是否明确？必需条件、判据或参数没有依据时，写明缺少的规则，不得编造，也不要把信息缺口说成缺少工具。' +
  '③ 该步骤是否必须访问输入以外的对象或改变外部状态？使用者已经提供了可直接阅读的完整材料且规则明确时，可以在材料内查找、筛选、计数、比较或推理。' +
  '原文中的步骤名称、示例脚本、服务配置或实验品牌都不能单独证明存在这项依赖。必须获取外部结果、运行指定程序、使用专用权重或隔离环境、持久化状态时，逐一核对实际可用入口。' +
  '先核对实现和接口，再判断本机是否已配置。已核实的入口只缺模型文件、数据、服务配置或软件时保留选项，列出依据和配置名，交给 CLI 验收。缺算法、规则或入口时保留缺口。'

export const requestedScope =
  '以用户明确指定的输入、输出与边界为准，材料提供做法。不要重算用户已给的中间值，或额外增加未请求的上游工作、数据、外部依赖和训练。' +
  '若用户仅要求实现材料中的方法，则从原文推导方法实际需要的输入、处理、运行条件和交付结果。不能把本次规划工作本身列为功能。'

// The model selects an excerpt. Only the original source slice may enter a saved need.
// Batches share one numbering for the selected material. Saved proposals contain source text only.
export function methodPassages(windows: MaterialWindow[], sources: Map<string,string>) {
  return methodPassageSpans(windows,sources).map(({sourceRef,quote})=>({sourceRef,quote}))
}

// Keep offsets in the original string. Consecutive passage numbers can
// belong to different visible ranges and must never bridge a hidden gap.
export function methodPassageSpans(windows:MaterialWindow[],sources:Map<string,string>) {
  const passages: Array<{sourceRef:string; quote:string; start:number;end:number;range:number}> = []
  let range=0
  for (const {sourceRef,ranges} of windows) {
    const source = sources.get(sourceRef)!
    for (const {start,end} of ranges) {
      range++
      for (let left=start;left<end;) {
        let right = Math.min(left+360,end)
        if (right<end) {
          const part = source.slice(left,right)
          const boundary = Math.max(part.lastIndexOf('. '),part.lastIndexOf('。'),part.lastIndexOf('\n'))
          if (boundary>=160) right=left+boundary+1
          if (/[\uD800-\uDBFF]/.test(source[right-1]!)) right--
        }
        const part=source.slice(left,right),quote=part.trim()
        if (quote.length>=12) {
          const offset=left+part.indexOf(quote)
          passages.push({sourceRef,quote,start:offset,end:offset+quote.length,range})
        }
        left=right
      }
    }
  }
  return passages
}

// Both readers must point at the trigger and the resulting action in one source.
// Passage numbers belong to the current request. Never accept model-written text.
export function controlPair(passages:ReturnType<typeof methodPassages>, whenId:unknown, changeId:unknown) {
  const lookup=(id:unknown)=>{
    assert(typeof id==='number' && Number.isSafeInteger(id) && id>=0 && id<passages.length,
      'trace must cite an existing passageId')
    return passages[id]!
  }
  const when=lookup(whenId),change=lookup(changeId)
  assert(when.sourceRef===change.sourceRef,'a trace cannot join different sources')
  return {when,change}
}

// A parallel reading adds only ordinary needs. It cannot select a type, add
// a role, or bypass the original grouping, catalog search and proposal checks.
export const maxNeedsPerResponse=40
export const controlFindingsPerRead=12
export function readControlNeeds(raw:Record<string,unknown>,passages:ReturnType<typeof methodPassages>,sources:Map<string,string>,
  scope?:{visible:ReadonlySet<number>;core:ReadonlySet<number>}) {
  const {needs}=object(raw,['needs'])
  assert(Array.isArray(needs) && needs.length<=maxNeedsPerResponse,'只返回当前窗口有原文依据的独立运行控制。没有时返回 {"needs":[]}')
  if (!needs.length) return []
  const items=needs.map(value=>{
    const {whenId,changeId,...rest}=object(value,['id','input','operation','output','success','constraints','whenId','changeId'])
    const {when}=controlPair(passages,whenId,changeId)
    assert(when.sourceRef.startsWith('paper:'),'control requires the original paper')
    if(scope)assert(typeof whenId==='number' && typeof changeId==='number' &&
      scope.visible.has(whenId) && scope.visible.has(changeId) && scope.core.has(changeId),
      '运行控制的 whenId 必须来自本次可见原文，changeId 必须属于本批 changePassageIds。')
    return {...rest,passageIds:[...new Set([whenId,changeId])]}
  })
  return readMethodNeeds({needs:items},passages,sources)
}

export type ControlReading = {
  draftId:string; reviewDigest:string; source:string; jsonSha256:string; needs:unknown; selectedNeedIds?:readonly string[]
}

// Selections are made only over the authenticated original answer. The
// original order remains stable and omitted findings cannot enter planning.
export function selectControlNeeds<T extends Pick<Need,'id'>>(needs:readonly T[],selected?:readonly string[]):T[] {
  if(selected===undefined)return [...needs]
  assert(Array.isArray(selected)&&selected.length>0&&new Set(selected).size===selected.length&&
    selected.every(id=>typeof id==='string'&&needs.some(need=>need.id===id)),
    'control selection must contain distinct original function IDs')
  const chosen=new Set(selected)
  return needs.filter(need=>chosen.has(need.id))
}

// An independent reading can outlive its planning process. Recover only the
// exact 1-02 answer from the same passage numbers, then run the normal parser.
// Ambiguous or stale positions have to be read again, never guessed.
export function restoreControlNeeds(reading:ControlReading,passages:ReturnType<typeof methodPassages>,sources:Map<string,string>) {
  const items=reading.needs
  assert(Array.isArray(items)&&items.length>0&&items.length<=maxNeedsPerResponse,'expected a complete control reading within the function schema')
  const position=(raw:unknown)=>{
    const {sourceRef,quote}=object(raw,['sourceRef','quote'])
    assert(sourceRef==='paper:1'&&typeof quote==='string'&&quote.trim(),'expected one original source')
    const ids=passages.flatMap((p,i)=>p.sourceRef===sourceRef&&p.quote===quote?[i]:[])
    assert(ids.length===1,'missing or ambiguous control passage')
    return ids[0]!
  }
  const needs=items.map(value=>{
    const {evidence,supplementaryEvidence=[],...rest}=object(value,
      ['id','input','operation','output','success','constraints','evidence','supplementaryEvidence'])
    assert(Array.isArray(supplementaryEvidence)&&supplementaryEvidence.length<=1,'unexpected extra control evidence')
    const whenId=position(evidence)
    return {...rest,whenId,changeId:supplementaryEvidence.length?position(supplementaryEvidence[0]):whenId}
  })
  assert(snapshotDigest({needs})===reading.jsonSha256,'changed control reading or passage numbering')
  const recovered=readControlNeeds({needs},passages,sources)
  assert.deepEqual(recovered,items,'control reading does not round trip')
  return selectControlNeeds(recovered,reading.selectedNeedIds)
}

// Restore each answer against the original paper and its own digest. Keep
// every distinct finding from earlier windows and repeated independent reads.
export function restoreControlReadings(readings:readonly ControlReading[],passages:ReturnType<typeof methodPassages>,sources:Map<string,string>) {
  assert(readings.length,'expected at least one control reading')
  const first=readings[0]!
  assert(readings.every(r=>r.draftId===first.draftId && r.reviewDigest===first.reviewDigest && r.source===first.source),
    'control readings must be bound to the same original review')
  return mergeExtracted(readings.flatMap(r=>restoreControlNeeds(r,passages,sources)))
}

export function readMethodNeeds(raw: Record<string, unknown>, passages: ReturnType<typeof methodPassages>, sources: Map<string,string>,
  range = {left:0,right:passages.length}) {
  assert(Object.keys(raw).length===1 && Array.isArray(raw.needs), '顶层对象只含一个数组字段，格式为 {"needs":[...]}。每项功能放在 needs 内。')
  assert(raw.needs.length>0,noMethodEvidence)
  assert(raw.needs.length<=maxNeedsPerResponse,'请合并同一流程中的内部步骤，最多 40 个独立功能')
  const evidence = raw.needs.map((item: unknown, index: number) => {
    assert(item && typeof item==='object' && !Array.isArray(item),'每个功能必须是对象')
    const {passageId, passageIds, ...rest} = item as Record<string,unknown>
    const ids = Object.hasOwn(item,'passageIds') ? passageIds : [passageId]
    assert(!Object.hasOwn(rest,'evidence') && !(Object.hasOwn(item,'passageIds') && Object.hasOwn(item,'passageId')) &&
      Array.isArray(ids) && ids.length >= 1 && ids.length <= passages.length && new Set(ids).size === ids.length,
      'needs[' + index + '].passageIds 仅填 1 到 4 个互异编号，不另填 passageId 或 evidence。请同步检查其余项')
    const proofs = ids.map(id => {
      assert(Number.isSafeInteger(id) && id>=range.left && id<range.right && passages[id], 'needs[' + index + '].passageIds 只能选本批原文编号 ' + range.left + ' 到 ' + (range.right-1))
      return passages[id]!
    })
    // IDs are ranked by the model. Validate the entire list, then retain only
    // the four highest-ranked passages. Never repair an unknown or duplicate ID.
    return {rest, proofs:proofs.slice(0,4)}
  })
  const needs = readNeeds({needs:evidence.map(({rest,proofs}) => ({...rest,evidence:proofs[0]}))}, sources)
  for (const [i,need] of needs.entries()) {
    const extra = evidence[i]!.proofs.slice(1)
    if (extra.length) need.supplementaryEvidence = extra.map(proof =>
      readNeeds({needs:[{...need,evidence:proof}]}, sources)[0]!.evidence)
  }
  return needs
}
