// LOCKED: false
/**
 * 独立验收：Biomni 式 contextMemory（资源子集上下文 + 可复现产物记忆）。
 *
 * 只通过当前真实 DSH ctx 服务与真实 Agent 回合验证；不导入插件源码、自测、旧 Entry
 * 路径或旧 hash。runtimeCheck 在一个全新 Profile 检查真实 systemPrompt 组装与服务状态；
 * integrationCheck 在另一个全新 Profile 用确定性模型驱动真实回合，断言机制实际进入模型
 * 请求。两阶段都同时覆盖两项核心机制：资源子集选择与产物记忆。
 */

const SERVICE_NAME = 'biomniCtxMemService'
const RESOURCE_HEADER = /Selected resources \((\d+) of (\d+)\)/
const ARTIFACT_HEADER = /Recorded artifacts \((\d+) of (\d+)\)/

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 只读取所选请求 messages[].content 中的文本块；不递归收集其它字符串字段。 */
function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  return request.messages.map((message) => textOfContent(message && message.content)).join('\n')
}

function contextText(assembly, pattern) {
  const found = (assembly && assembly.contexts ? assembly.contexts : []).find((entry) => pattern.test(String(entry.name || '')))
  return found ? String(found.text || '') : ''
}

function countOf(haystack, needle) {
  if (!needle) return 0
  return haystack.split(needle).length - 1
}

function parseResourceLines(text) {
  const out = []
  for (const line of String(text).split('\n')) {
    const match = line.match(/^\s*-\s*\[([^\]]+)\]\s+(\S+)/)
    if (match) out.push({ kind: match[1].trim(), id: match[2].trim() })
  }
  return out
}

function parseArtifactLines(text) {
  const out = []
  for (const line of String(text).split('\n')) {
    const match = line.match(/^\s*-\s+(\S+)\s*(?:\(.*\))?\s*$/)
    if (match) out.push(match[1])
  }
  return out
}

/** 数据：真实 Profile 的 systemPrompt 与服务；算法：状态变化与提示组装必须同步。 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory', 'entry role must be contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided by the host')
  const systemPrompt = ctx.systemPrompt
  assert.ok(systemPrompt && typeof systemPrompt.assemble === 'function', 'real systemPrompt.assemble is required')

  const problems = []
  const expect = async (label, fn) => {
    try {
      await fn()
    } catch (error) {
      problems.push(label + ': ' + (error && error.message ? error.message : String(error)))
    }
  }

  const initial = await systemPrompt.assemble({})
  const names = (initial.contexts || []).map((entry) => String((entry && entry.name) || ''))
  const resourceName = names.find((name) => /resource/i.test(name))
  const artifactName = names.find((name) => /artifact/i.test(name))

  await expect('two prefixed prompt contexts', async () => {
    assert.ok(resourceName, 'resource subset context is not registered in the real assembly')
    assert.ok(artifactName, 'artifact ledger context is not registered in the real assembly')
    assert.notEqual(resourceName, artifactName, 'resource and artifact contexts must be distinct')
    assert.match(resourceName, /^biomni/i, 'context name must carry the plugin prefix: ' + resourceName)
    assert.match(artifactName, /^biomni/i, 'context name must carry the plugin prefix: ' + artifactName)
    assert.equal(contextText(initial, /resource/i), '', 'no resource may be injected before a query')
    assert.equal(contextText(initial, /artifact/i), '', 'no artifact may be injected before a record')
  })

  const service = ctx.reflect.get(SERVICE_NAME) ?? ctx.reflect.get(SERVICE_NAME, false)
  await expect('contextMemory service contract', async () => {
    assert.ok(service && typeof service === 'object', `service ${SERVICE_NAME} must be provided by the plugin`)
    for (const method of ['setQuery', 'select', 'recordArtifact', 'listArtifacts', 'artifactCount']) {
      assert.equal(typeof service[method], 'function', `service.${method} must be callable`)
    }
  })

  // 机制 (1)：注册表按当前查询确定性选子集，只有子集进入 prompt。
  const broadQuery = 'atac peak calling single cell rna clustering variant primer'
  if (service && typeof service.setQuery === 'function') {
    await expect('query-driven subset selection', async () => {
      const selected = await service.setQuery(broadQuery)
      assert.ok(Array.isArray(selected), 'setQuery must return the selected subset')
      assert.ok(
        selected.length >= 1,
        'resource registry is empty for a common biomedical query; the host install passes no config, so the plugin must own a default registry or a host-reachable registration path',
      )
      for (const entry of selected) {
        assert.ok(typeof entry.id === 'string' && entry.id, 'selected entry needs a stable id')
        assert.ok(typeof entry.kind === 'string' && entry.kind, 'selected entry needs a category')
        assert.ok(typeof entry.score === 'number' && entry.score > 0, 'selected entry needs a positive score')
      }
      assert.ok(selected.length <= 64, 'selection must respect the hard cap (64)')

      const again = await service.setQuery(broadQuery)
      assert.deepEqual(again, selected, 'selection must be deterministic for identical queries')

      const limited = await service.select(broadQuery, { limit: 1 })
      assert.equal(limited.length, 1, 'explicit limit must cap the subset')

      const resourceText = contextText(await systemPrompt.assemble({}), /resource/i)
      assert.match(resourceText, RESOURCE_HEADER, 'selected subset must be rendered into the assembled prompt')
      const header = resourceText.match(RESOURCE_HEADER)
      const rendered = parseResourceLines(resourceText)
      assert.equal(Number(header[1]), rendered.length, 'header count must equal rendered lines')
      assert.ok(Number(header[2]) >= Math.max(2, rendered.length), 'registry total must be counted independently of the subset')
      assert.ok(rendered.length <= Number(header[2]), 'rendered subset cannot exceed the registry total')
      const selectedIds = new Set(selected.map((entry) => entry.id))
      for (const line of rendered) {
        assert.ok(selectedIds.has(line.id), 'rendered entry must belong to the selected subset: ' + line.id)
      }
    })

    await expect('unselected resources stay out of context', async () => {
      const empty = await service.setQuery('zzqx unrelatedtoken')
      assert.deepEqual(empty, [], 'a query with no registry term must select nothing')
      const resourceText = contextText(await systemPrompt.assemble({}), /resource/i)
      assert.equal(resourceText, '', 'a stale selection must not leak into the next assembly')
    })
  }

  // 机制 (2)：产物按阶段登记，路径稳定，汇总进入第二个 prompt context。
  const recordedPaths = []
  if (service && typeof service.recordArtifact === 'function') {
    await expect('artifact ledger produces reproducible paths', async () => {
      const beforeCount = await service.artifactCount()
      const code = await service.recordArtifact({ stage: 'acceptance-step', kind: 'code', label: 'load', content: 'import scanpy as sc' })
      const figure = await service.recordArtifact({ stage: 'acceptance-step', kind: 'figure', content: 'png-bytes' })
      const log = await service.recordArtifact({ stage: 'acceptance-stage2', kind: 'log', content: 'done' })
      recordedPaths.push(code.path, figure.path, log.path)

      assert.match(code.path, /^acceptance-step\/001-code-[0-9a-f]{8}\.py$/, 'code artifact path is not stable: ' + code.path)
      assert.match(figure.path, /^acceptance-step\/002-figure-[0-9a-f]{8}\.png$/, 'figure artifact path is not stable: ' + figure.path)
      assert.match(log.path, /^acceptance-stage2\/001-log-[0-9a-f]{8}\.log$/, 'per-stage numbering must restart: ' + log.path)
      assert.equal(code.path, `acceptance-step/001-code-${code.digest}.py`, 'path must embed its own digest')
      for (const artifactPath of recordedPaths) {
        assert.ok(!artifactPath.startsWith('/'), 'artifact path must be relative: ' + artifactPath)
        assert.ok(!artifactPath.split('/').includes('..'), 'artifact path must not traverse: ' + artifactPath)
      }

      const listed = await service.listArtifacts({ stage: 'acceptance-step' })
      assert.equal(listed.length, 2, 'stage filter must return the recorded stage entries')
      const figures = await service.listArtifacts({ kind: 'figure' })
      assert.equal(figures.length, 1, 'kind filter must return the recorded figure entry')
      assert.equal(await service.artifactCount(), beforeCount + 3, 'artifact count must track the ledger')

      const dup1 = await service.recordArtifact({ stage: 'acceptance-dup', kind: 'code', label: 'same', content: 'identical body' })
      const dup2 = await service.recordArtifact({ stage: 'acceptance-dup', kind: 'code', label: 'same', content: 'identical body' })
      assert.equal(dup1.digest, dup2.digest, 'identical artifact input must hash identically')
      assert.match(dup1.path, /^acceptance-dup\/001-code-[0-9a-f]{8}\.py$/, 'first duplicate path is wrong: ' + dup1.path)
      assert.match(dup2.path, /^acceptance-dup\/002-code-[0-9a-f]{8}\.py$/, 'second duplicate must advance the stage counter: ' + dup2.path)
    })

    await expect('artifact context renders recorded paths', async () => {
      const text = contextText(await systemPrompt.assemble({}), /artifact/i)
      assert.match(text, ARTIFACT_HEADER, 'recorded artifacts must be summarised in the assembled prompt')
      const header = text.match(ARTIFACT_HEADER)
      const rendered = parseArtifactLines(text)
      assert.equal(Number(header[1]), rendered.length, 'artifact header count must equal rendered lines')
      assert.ok(Number(header[2]) >= recordedPaths.length, 'artifact total must include the recorded entries')
      for (const artifactPath of recordedPaths) {
        assert.ok(text.includes(artifactPath), 'recorded artifact path missing from prompt context: ' + artifactPath)
      }
    })

    await expect('invalid inputs are rejected', async () => {
      let rejectedKind = null
      try {
        await service.recordArtifact({ stage: 'acceptance-step', kind: 'video' })
      } catch (error) {
        rejectedKind = error
      }
      assert.ok(rejectedKind && rejectedKind.name === 'RangeError', 'unsupported artifact kind must raise RangeError')

      let rejectedTraversal = null
      try {
        await service.recordArtifact({ stage: '../etc', kind: 'code' })
      } catch (error) {
        rejectedTraversal = error
      }
      assert.ok(rejectedTraversal && rejectedTraversal.name === 'TypeError', 'path traversal stage must be rejected')

      let rejectedQuery = null
      try {
        await service.setQuery(123)
      } catch (error) {
        rejectedQuery = error
      }
      assert.ok(rejectedQuery && rejectedQuery.name === 'TypeError', 'non-string query must be rejected')
    })
  }

  assert.equal(problems.length, 0, 'contextMemory runtime defects: ' + problems.join(' | '))
}

/** 数据：全新 Profile 的真实 Agent 与确定性响应；算法：服务写入必须改变模型可见上下文。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory', 'entry role must be contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided by the host')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real runTask helper')

  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(
    (assembled.contexts || []).some((entry) => /resource/i.test(String((entry && entry.name) || ''))),
    'resource subset context is not registered in the fresh integration profile',
  )
  assert.ok(
    (assembled.contexts || []).some((entry) => /artifact/i.test(String((entry && entry.name) || ''))),
    'artifact ledger context is not registered in the fresh integration profile',
  )

  const problems = []
  const capture = async (label, fn) => {
    try {
      await fn()
    } catch (error) {
      problems.push(label + ': ' + (error && error.message ? error.message : String(error)))
    }
  }

  // 基线：没有任何查询或产物时，两个 context 都必须为空。
  await capture('empty state must not inject context', async () => {
    const control = await runTask({ prompt: 'Reply with the single word OK.', responses: ['OK.'] })
    const text = requestText(control.requests[0])
    assert.ok(!ARTIFACT_HEADER.test(text), 'artifact context was injected without any recorded artifact')
    assert.ok(!RESOURCE_HEADER.test(text), 'resource subset was injected without a matching query')
  })

  // 机制 (2)：真实服务写产物 -> 下一个真实回合的请求正文出现该路径。
  await capture('artifact service drives the model context', async () => {
    let markerPath = ''
    const result = await runTask({
      prompt: 'Record this analysis step and continue.',
      responses: ['Recorded the step.'],
      before(agent) {
        const service = agent.ctx.reflect.get(SERVICE_NAME)
        assert.ok(service && typeof service.recordArtifact === 'function', 'artifact service is missing inside the real Agent session')
        const record = service.recordArtifact({ stage: 'acceptance-turn', kind: 'log', label: 'turn-probe', content: 'acceptance integration marker' })
        markerPath = record.path
      },
      after(agent, { requests }) {
        const text = requestText(requests[0])
        assert.match(text, ARTIFACT_HEADER, 'recorded artifact context is missing from the real model request')
        assert.ok(markerPath, 'artifact marker path was not produced')
        assert.ok(text.includes(markerPath), 'artifact path is not model visible: ' + markerPath)
        assert.equal(countOf(text, markerPath), 1, 'artifact path must be injected exactly once in a single request')
        const service = agent.ctx.reflect.get(SERVICE_NAME)
        assert.equal(service.listArtifacts({ stage: 'acceptance-turn' }).length, 1, 'service ledger must match the injected context')
      },
    })
    assert.ok(result.requests.length >= 1, 'artifact task made no model request')
  })

  // 机制 (1)：用户查询本身决定资源子集；未选中的条目不得出现。
  await capture('current query drives the resource subset', async () => {
    const prompt = 'Use ATAC peak calling and single-cell RNA-seq clustering on this dataset.'
    const result = await runTask({
      prompt,
      responses: ['Done.'],
      after(agent, { requests }) {
        const text = requestText(requests[0])
        assert.match(text, RESOURCE_HEADER, 'no query-driven resource subset reached the model request')
        const header = text.match(RESOURCE_HEADER)
        const rendered = parseResourceLines(text)
        assert.equal(Number(header[1]), rendered.length, 'resource header count must equal rendered lines')
        assert.ok(rendered.length >= 1, 'resource subset is empty for a matching query')
        assert.ok(Number(header[2]) >= 2, 'registry total is too small for the declared subset selection')
        const service = agent.ctx.reflect.get(SERVICE_NAME)
        const selection = service.select(prompt, { limit: 64 })
        assert.ok(selection.length >= 1, 'service selection disagrees with the injected subset')
        const allowed = new Set(selection.map((entry) => entry.id))
        const renderedIds = new Set(rendered.map((line) => line.id))
        for (const id of renderedIds) {
          assert.ok(allowed.has(id), 'injected entry was not selected for the current query: ' + id)
        }
        const alt = service.select('clinical variant interpretation drug repurposing', { limit: 64 })
        for (const entry of alt) {
          if (allowed.has(entry.id)) continue
          assert.ok(!renderedIds.has(entry.id), 'unselected registry entry leaked into context: ' + entry.id)
        }
        assert.equal(countOf(text, 'Selected resources ('), 1, 'resource subset must be injected exactly once in a single request')
      },
    })
    assert.ok(result.requests.length >= 1, 'resource task made no model request')
  })

  assert.equal(problems.length, 0, 'contextMemory integration defects: ' + problems.join(' | '))
}