// LOCKED: false
import assert from 'node:assert/strict'
import {modelScope} from './plan-review.js'
import {readNeeds} from './routing.js'
import type {MaterialWindow} from './evidence.js'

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
  const passages: Array<{sourceRef:string; quote:string}> = []
  for (const {sourceRef,ranges} of windows) {
    const source = sources.get(sourceRef)!
    for (const {start,end} of ranges) {
      for (let left=start;left<end;) {
        let right = Math.min(left+360,end)
        if (right<end) {
          const part = source.slice(left,right)
          const boundary = Math.max(part.lastIndexOf('. '),part.lastIndexOf('。'),part.lastIndexOf('\n'))
          if (boundary>=160) right=left+boundary+1
          if (/[\uD800-\uDBFF]/.test(source[right-1]!)) right--
        }
        const quote = source.slice(left,right).trim()
        if (quote.length>=12) passages.push({sourceRef,quote})
        left=right
      }
    }
  }
  return passages
}

export function readMethodNeeds(raw: Record<string, unknown>, passages: ReturnType<typeof methodPassages>, sources: Map<string,string>,
  range = {left:0,right:passages.length}) {
  assert(Object.keys(raw).length===1 && Array.isArray(raw.needs), '仅返回 needs 数组')
  assert(raw.needs.length>0,'材料中没有可定位的运行方法。请提供包含输入、操作、输出的原文或实现。')
  assert(raw.needs.length<=40,'请合并同一流程中的内部步骤，最多 40 个独立功能')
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
