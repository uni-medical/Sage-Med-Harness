// LOCKED: false
import assert from 'node:assert/strict'
import {createDirectoryAgentTools, parseDirectoryAgentAction} from '../../core/graph/directory-agent-tools.js'
import {parseDirectoryJson, parseDirectoryTaskSpec, readDirectoryJson} from '../../core/graph/directory-task-spec.js'
import {neighborsHelp, neighborsFullHelp} from '../../bin/cli-routing.js'
import type {DirectoryActionPage, DirectoryPageOptions} from '../../core/graph/directory-action-page.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'

/** 数据：只读分页函数与结果上限；算法：核对快照并重组完整记录，到达数量上限即停止，不向普通调用暴露游标或分片。 */
export async function collectNeighborResults(read: (options: DirectoryPageOptions) => Promise<DirectoryActionPage>, maximum = 50): Promise<DirectoryActionPage> {
  assert(Number.isSafeInteger(maximum) && maximum >= 1 && maximum <= 50, 'neighbors limit must be 1..50')
  const rows: unknown[] = []
  let first: DirectoryActionPage | undefined, cursor: DirectoryActionPage['next'] = null
  let fragment: {index: number; text: string; characters: number; total: number; digest: string} | undefined
  while (true) {
    const page = await read({limit: maximum - rows.length, maxBytes: 32768, ...cursor})
    first ??= page
    assert(page.snapshotId === first.snapshotId && page.total === first.total, 'neighbors snapshot changed during collection')
    assert(Number.isSafeInteger(first.total) && first.total >= 0, 'invalid advertised neighbor result count')
    const expected = Math.min(maximum, first.total)
    for (const item of page.items) {
      assert(rows.length < first.total, 'neighbors returned more than its advertised result count')
      assert(item.index === rows.length, 'neighbors record order changed')
      if (item.kind === 'record') {
        assert(!fragment, 'neighbors fragment is incomplete'); rows.push(item.value)
      } else {
        assert(Number.isSafeInteger(item.totalCharacters) && Number.isSafeInteger(item.start) && Number.isSafeInteger(item.length) &&
          item.start >= 0 && item.length > 0 && item.start + item.length <= item.totalCharacters, 'invalid neighbor fragment range')
        fragment ??= {index: item.index, text: '', characters: 0, total: item.totalCharacters, digest: item.itemSha256}
        assert(item.index === fragment.index && item.start === fragment.characters && item.totalCharacters === fragment.total && item.itemSha256 === fragment.digest && item.offsetUnit === 'unicode-code-point', 'neighbors fragment changed')
        assert(Array.from(item.content).length === item.length, 'neighbors fragment length mismatch')
        fragment.text += item.content; fragment.characters += item.length
        if (fragment.characters === fragment.total) {
          const value: unknown = JSON.parse(fragment.text); assert(snapshotDigest(value) === fragment.digest, 'neighbors fragment digest mismatch')
          rows.push(value); fragment = undefined
        }
      }
      if (rows.length === maximum) break
    }
    if (rows.length === expected || !page.next) {
      assert(!fragment, 'neighbors fragment is incomplete')
      assert(rows.length === expected, 'neighbors ended before the advertised result count')
      break
    }
    assert(page.items.length > 0 && page.next.offset === rows.length && page.next.itemOffset === (fragment?.characters ?? 0) &&
      page.next.snapshotId === first.snapshotId, 'neighbors continuation does not match the current result position')
    cursor = page.next
  }
  assert(first, 'neighbors returned no page')
  return {...first, items: rows.map((value, index) => ({kind: 'record' as const, index, value})), total: rows.length, next: null,
    context: {...first.context, resultLimit: maximum, availableRecords: first.total, resultsTruncated: rows.length < first.total}}
}

/** 数据：neighbors 命令参数；算法：解析依赖/上下游/替代/互补/关系模式并执行图查询。 */
export async function neighborsCommand(args: string[]): Promise<void> {
  if (args.length === 0 || args.length === 1 && ['--help', '-h', '--help-all'].includes(args[0]!)) {
    process.stdout.write(args[0] === '--help-all' ? neighborsFullHelp : neighborsHelp); return
  }
  const options = new Map<string, string>(), positional: string[] = []
  const allowed = ['--id', '--query', '--task-spec', '--mode', '--depth', '--limit', '--max-bytes', '--next']
  for (let n = 0; n < args.length; n++) {
    const value = args[n]!
    if (value === '--json') continue
    if (!value.startsWith('--')) {positional.push(value); continue}
    if (!allowed.includes(value) || options.has(value)) throw Error('unknown or duplicate option: ' + value)
    const next = args[++n]; if (!next || next.startsWith('--')) throw Error(value + ' requires a value')
    options.set(value, next)
  }
  if (options.has('--id')) {
    if (positional.length > 0) throw Error('provide either positional Entry ID or --id, not both')
    positional.push(options.get('--id')!)
    options.delete('--id')
  }
  const {resolveNativeEntryId} = await import('../../core/catalog/dsh-native-entries.js')
  if (positional.length === 1) positional[0] = resolveNativeEntryId(positional[0]!)
  if (positional.length !== 1) throw Error('neighbors requires one quoted query or Entry ID')
  const id = positional[0]!
  if (options.has('--query') && options.has('--task-spec')) throw Error('use --query or --task-spec, not both')
  const view = process.env.SAGEMED_DIRECTORY_VIEW === 'compact' ? 'compact' : undefined
  const collectResults = !view && !options.has('--next') && !options.has('--max-bytes')
  const maximum = Number(options.get('--limit') ?? 50)
  if (collectResults && (!/^\d+$/.test(options.get('--limit') ?? '50') || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 50)) {
    throw Error('neighbors limit must be 1..50')
  }
  if (options.get('--mode') === 'relations') {
    if (options.size !== 1) throw Error('neighbors --mode relations 只接受一个 Entry ID')
    const {capabilityCommand} = await import('../../core/graph/capability-cli.js')
    await capabilityCommand('relations', [id, '--json'])
    return
  }
  if (options.has('--depth') && ((options.get('--mode') ?? 'dependencies') !== 'dependencies' || !/^[1-3]$/.test(options.get('--depth')!))) {
    throw Error('--depth is supported only for dependencies and must be 1..3')
  }
  const taskSpec = options.get('--task-spec')
  const task = parseDirectoryTaskSpec(taskSpec ? await readDirectoryJson(taskSpec) : options.get('--query') ?? id)
  const raw: Record<string, unknown> = {kind: 'neighbors', entryId: id, mode: options.get('--mode') ?? 'dependencies'}
  if (raw.mode === 'dependencies') raw.depth = Number(options.get('--depth') ?? 1)
  for (const [key, field] of [['--limit', 'limit'], ['--max-bytes', 'maxBytes']]) if (options.has(key!)) {
    const text = options.get(key!)!; if (!/^\d+$/.test(text)) throw Error(key + ' must be an integer'); raw[field!] = Number(text)
  }
  if (options.has('--next')) {
    const next = await parseDirectoryJson(options.get('--next')!)
    if (!next || typeof next !== 'object' || Array.isArray(next) || Object.keys(next).some(key => !['offset', 'itemOffset', 'snapshotId'].includes(key))) throw Error('invalid continuation cursor')
    if (Object.keys(next).length !== 3) throw Error('incomplete continuation cursor')
    Object.assign(raw, next)
  }
  const action = parseDirectoryAgentAction(raw)
  const tools = await createDirectoryAgentTools({includeGenerated: true, includeRuntimeControls: true, ...(view ? {view} : {})})
  try {
    const result = collectResults ? await collectNeighborResults(page => tools.act(task, {...action, ...page}), maximum) : await tools.act(task, action)
    process.stdout.write(JSON.stringify(result) + '\n')
  }
  finally {await tools.close()}
}
