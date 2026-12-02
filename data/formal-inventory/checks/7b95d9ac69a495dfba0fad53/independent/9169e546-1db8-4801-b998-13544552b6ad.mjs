// LOCKED: false
/**
 * 独立验收：permissions 角色插件（源使用策略）
 *
 * 验收对象是准入 profile 中实际安装的 sandboxPolicy 服务，不是源码纯函数，
 * 也不是插件自带自测。runtimeCheck 在真实 check profile 中验证服务契约与
 * 源角色/访问权限/可写根/会话模式；integrationCheck 在另一个新真实 DSH
 * Profile 中用真实 Agent 回合验证权限决策确实落到 bash 工具执行上。
 *
 * 本文件不读取 user-inventory、不扫描其它 Entry、不导入旧源码纯函数。
 */
import path from 'node:path'

const MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access'])
const ROLES = Object.freeze(['collection', 'supporting', 'context', 'reserved-external', 'excluded'])
const ACCESSES = Object.freeze(['read', 'collect', 'context', 'external-compare'])

/**
 * 检查文件的数据面。precheck.mjs 只导入本表并用独立公式复算，
 * 用于在实际 med_cli check 之前发现 fixture/期望自相矛盾。
 */
export const FIXTURES = Object.freeze({
  modes: Object.freeze([
    { label: 'read access', request: { access: 'read' }, expected: 'read-only' },
    { label: 'context access (collection source)', request: { access: 'context', role: 'collection' }, expected: 'read-only' },
    { label: 'external-compare (reserved-external)', request: { access: 'external-compare', role: 'reserved-external' }, expected: 'read-only' },
    { label: 'collect (collection)', request: { access: 'collect', role: 'collection' }, expected: 'workspace-write' },
    { label: 'collect (supporting)', request: { access: 'collect', role: 'supporting' }, expected: 'workspace-write' },
    { label: 'collect (context)', request: { access: 'collect', role: 'context' }, expected: 'read-only' },
    { label: 'collect (reserved-external)', request: { access: 'collect', role: 'reserved-external' }, expected: 'read-only' },
    { label: 'collect (excluded)', request: { access: 'collect', role: 'excluded' }, expected: 'read-only' },
    { label: 'collect (reserved-external) with danger requested', request: { access: 'collect', role: 'reserved-external', mode: 'danger-full-access' }, expected: 'read-only' },
  ]),
  access: Object.freeze([
    { role: 'collection', access: 'collect', allowed: true },
    { role: 'collection', access: 'context', allowed: true },
    { role: 'collection', access: 'read', allowed: true },
    { role: 'supporting', access: 'collect', allowed: true },
    { role: 'supporting', access: 'context', allowed: true },
    { role: 'supporting', access: 'read', allowed: true },
    { role: 'context', access: 'collect', allowed: false },
    { role: 'context', access: 'context', allowed: true },
    { role: 'context', access: 'read', allowed: true },
    { role: 'reserved-external', access: 'collect', allowed: false },
    { role: 'reserved-external', access: 'context', allowed: false },
    { role: 'reserved-external', access: 'external-compare', allowed: true },
    { role: 'reserved-external', access: 'read', allowed: true },
    { role: 'excluded', access: 'collect', allowed: false },
    { role: 'excluded', access: 'context', allowed: false },
    { role: 'excluded', access: 'external-compare', allowed: false },
    { role: 'excluded', access: 'read', allowed: false },
  ]),
  roles: Object.freeze([
    { label: 'advisory downgrade collection->excluded', declaredRole: 'collection', advisory: { role: 'excluded', confidence: 0.9 }, expectedRole: 'excluded', expectedApplied: true },
    { label: 'advisory below threshold ignored', declaredRole: 'collection', advisory: { role: 'excluded', confidence: 0.49 }, expectedRole: 'collection', expectedApplied: false },
    { label: 'advisory at threshold applied', declaredRole: 'collection', advisory: { role: 'excluded', confidence: 0.5 }, expectedRole: 'excluded', expectedApplied: true },
    { label: 'advisory upgrade context->collection blocked', declaredRole: 'context', advisory: { role: 'collection', confidence: 0.99 }, expectedRole: 'context', expectedApplied: false },
    { label: 'advisory upgrade reserved->collection blocked', declaredRole: 'reserved-external', advisory: { role: 'collection', confidence: 0.99 }, expectedRole: 'reserved-external', expectedApplied: false },
    { label: 'invalid advisory role ignored', declaredRole: 'collection', advisory: { role: 'not-a-role', confidence: 0.99 }, expectedRole: 'collection', expectedApplied: false },
    { label: 'policy default role', declaredRole: undefined, advisory: null, expectedRole: 'collection', expectedApplied: false },
  ]),
  boundaries: Object.freeze({
    writableRoots: Object.freeze(['outside-added', 'inside-noop', 'revoke', 'relative-rejected']),
    exclusiveMarkers: Object.freeze(['READ-PROBE-OK', 'WRITE-PROBE-OK']),
    agentlessWorkspaceRoot: true,
    nativeSessionMode: true,
  }),
})

function createProbe(assert) {
  const failures = []
  const labels = []
  return {
    record(label, fn) {
      labels.push(label)
      try {
        fn()
      } catch (error) {
        const message = error && error.message ? error.message : String(error)
        failures.push(`${label}: ${message}`)
      }
    },
    finish() {
      assert.equal(
        failures.length,
        0,
        `phdsrcpolicy 独立验收失败 ${failures.length}/${labels.length} 项:\n${failures.join('\n')}`,
      )
    },
    failures,
    labels,
  }
}

function throws(fn) {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages
    .map((message) => {
      const content = message && message.content
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content
        .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
    })
    .filter(Boolean)
    .join('\n')
}

function clip(value, limit = 1200) {
  const text = String(value === undefined || value === null ? '' : value)
  return text.length > limit ? `${text.slice(0, limit)}...<truncated>` : text
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'permissions', '本检查只适用于 permissions 角色')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'check 运行上下文必须提供 entryId')

  const p = createProbe(assert)
  let service

  p.record('real sandboxPolicy service is installed', () => {
    service = ctx.reflect.get('sandboxPolicy')
    assert.ok(service && typeof service === 'object', 'ctx.reflect.get("sandboxPolicy") 必须返回已安装服务对象')
  })

  if (service) {
    p.record('native and source-policy contract surface', () => {
      assert.equal(typeof service.resolve, 'function', 'resolve 必须是函数')
      assert.equal(typeof service.overrideOf, 'function', 'overrideOf 必须是函数')
      assert.equal(typeof service.registerWritableRoot, 'function', 'registerWritableRoot 必须是函数')
      assert.equal(typeof service.evaluateSource, 'function', 'evaluateSource（源角色裁决）必须是函数')
      assert.equal(typeof service.checkAccess, 'function', 'checkAccess（访问判定）必须是函数')
      assert.ok(
        MODES.includes(service.defaultMode),
        `defaultMode 必须是原生 SandboxMode 之一（dsh-tool-bash 通过 ctx.shell.sandboxMode 读取它）；实际 ${String(service.defaultMode)}`,
      )
    })

    let s1
    p.record('real session with real cwd', () => {
      s1 = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
      assert.ok(s1 && s1.header, 'ctx.sessions.create 必须返回真实 session')
      assert.ok(
        typeof s1.header.cwd === 'string' && path.isAbsolute(s1.header.cwd),
        `session.header.cwd 必须是绝对路径；实际 ${String(s1.header.cwd)}`,
      )
    })

    if (s1) {
      const workspace = s1.header.cwd

      for (const fixture of FIXTURES.modes) {
        p.record(`resolve: ${fixture.label}`, () => {
          const result = service.resolve({ session: s1, ...fixture.request })
          assert.equal(result.mode, fixture.expected, `${fixture.label} 的 mode`)
          assert.equal(result.workspaceRoot, workspace, `${fixture.label} 的 workspaceRoot 必须是真实 session cwd`)
        })
      }

      for (const fixture of FIXTURES.access) {
        p.record(`checkAccess: ${fixture.role}/${fixture.access}`, () => {
          const decision = service.checkAccess(fixture.role, fixture.access)
          assert.equal(decision.allowed, fixture.allowed, `${fixture.role}/${fixture.access} 的 allowed`)
        })
      }

      p.record('invalid role and access are denied', () => {
        assert.equal(service.checkAccess('not-a-role', 'collect').allowed, false, '未知源角色必须拒绝采集')
        assert.equal(service.checkAccess('collection', 'not-an-access').allowed, false, '未知访问类型必须拒绝')
      })

      for (const fixture of FIXTURES.roles) {
        p.record(`evaluateSource: ${fixture.label}`, () => {
          const input = { sourceKey: `fixture:${fixture.label}` }
          if (fixture.declaredRole !== undefined) input.declaredRole = fixture.declaredRole
          if (fixture.advisory !== undefined) input.advisory = fixture.advisory
          const decision = service.evaluateSource(input)
          assert.equal(decision.role, fixture.expectedRole, `${fixture.label} 的最终 role`)
          assert.equal(decision.advisoryApplied, fixture.expectedApplied, `${fixture.label} 的 advisoryApplied`)
        })
      }

      p.record('advisory downgrade drives deterministic access and mode', () => {
        const decision = service.evaluateSource({
          sourceKey: 'fixture:chain-downgrade',
          declaredRole: 'collection',
          advisory: { role: 'excluded', confidence: 0.9 },
        })
        assert.equal(decision.role, 'excluded', 'advisory 降级必须生效')
        assert.equal(service.checkAccess(decision.role, 'collect').allowed, false, '降级为 excluded 后不得采集')
        assert.equal(
          service.resolve({ session: s1, access: 'collect', role: decision.role }).mode,
          'read-only',
          '降级为 excluded 后采集模式必须是 read-only',
        )
      })

      p.record('reserved-external stays out of collection sequence', () => {
        const decision = service.evaluateSource({
          sourceKey: 'fixture:chain-reserved',
          declaredRole: 'reserved-external',
          advisory: { role: 'collection', confidence: 0.99 },
        })
        assert.equal(decision.role, 'reserved-external', 'advisory 不得把 reserved-external 升级为 collection')
        assert.equal(decision.advisoryApplied, false, 'reserved-external 升级建议不得被应用')
        assert.equal(service.checkAccess(decision.role, 'collect').allowed, false, 'reserved-external 不得采集')
        assert.equal(
          service.resolve({ session: s1, access: 'collect', role: decision.role }).mode,
          'read-only',
          'reserved-external 采集模式必须是 read-only',
        )
      })

      let s2
      p.record('real session for writable-root checks', () => {
        s2 = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
        assert.ok(s2 && s2.header && s2.header.cwd === workspace, '可写根检查需要真实 session cwd')
      })

      if (s2) {
        const outside1 = path.join(path.dirname(workspace), `phdsrcpolicy-accept-outside-1-${process.pid}`)
        const outside2 = path.join(path.dirname(workspace), `phdsrcpolicy-accept-outside-2-${process.pid}`)
        const inside = path.join(workspace, 'phdsrcpolicy-accept-inside')

        p.record('registerWritableRoot adds an outside root', () => {
          const revoke = service.registerWritableRoot(s2, outside1)
          assert.equal(typeof revoke, 'function', 'registerWritableRoot 必须返回 revoke 函数')
          const result = service.resolve({ session: s2, access: 'read' })
          assert.equal(
            JSON.stringify(result.additionalWritableRoots),
            JSON.stringify([outside1]),
            '已登记的外部根必须出现在 additionalWritableRoots',
          )
          revoke()
        })

        let revoke1 = null
        let revoke2 = null
        p.record('two outside roots are independent', () => {
          revoke1 = service.registerWritableRoot(s2, outside1)
          revoke2 = service.registerWritableRoot(s2, outside2)
          const result = service.resolve({ session: s2, access: 'read' })
          assert.equal(
            JSON.stringify(result.additionalWritableRoots),
            JSON.stringify([outside1, outside2]),
            '两个独立登记的外部根都必须保留',
          )
        })

        p.record('inside default workspace is not added as an extra root', () => {
          const revokeInside = service.registerWritableRoot(s2, inside)
          assert.equal(typeof revokeInside, 'function', '默认工作区内登记也必须返回 revoke')
          const result = service.resolve({ session: s2, access: 'read' })
          assert.equal(
            JSON.stringify(result.additionalWritableRoots),
            JSON.stringify([outside1, outside2]),
            '默认工作区已可写，不得重复加入 additionalWritableRoots',
          )
          revokeInside()
        })

        p.record('collect still uses the default workspace root', () => {
          const result = service.resolve({ session: s2, access: 'collect', role: 'collection' })
          assert.equal(result.mode, 'workspace-write', 'collection 采集必须允许 workspace-write')
          assert.equal(result.workspaceRoot, workspace, 'collection 采集仍以默认工作区为根')
          assert.equal(
            JSON.stringify(result.additionalWritableRoots),
            JSON.stringify([outside1, outside2]),
            '采集模式必须携带已登记外部根',
          )
        })

        p.record('revoke removes one root but keeps the other', () => {
          if (typeof revoke1 !== 'function') throw new Error('第一个外部根未登记，无法 revoke')
          revoke1()
          let result = service.resolve({ session: s2, access: 'read' })
          assert.equal(
            JSON.stringify(result.additionalWritableRoots),
            JSON.stringify([outside2]),
            'revoke 只能移除对应根',
          )
          if (typeof revoke2 !== 'function') throw new Error('第二个外部根未登记，无法 revoke')
          revoke2()
          result = service.resolve({ session: s2, access: 'read' })
          const roots = result.additionalWritableRoots
          assert.ok(
            roots === undefined || (Array.isArray(roots) && roots.length === 0),
            `全部 revoke 后不得残留可写根；实际 ${JSON.stringify(roots)}`,
          )
        })

        p.record('invalid writable roots are rejected', () => {
          assert.ok(throws(() => service.registerWritableRoot(s2, '')), '空目录必须拒绝')
          assert.ok(throws(() => service.registerWritableRoot(null, outside1)), '缺少 session 必须拒绝')
        })

        p.record('relative execution-world root is rejected', () => {
          let revokeRelative = null
          const rejected = throws(() => {
            revokeRelative = service.registerWritableRoot(s2, 'relative/probe')
          })
          if (typeof revokeRelative === 'function') revokeRelative()
          assert.ok(rejected, 'registerWritableRoot 必须拒绝相对路径（原生执行世界根契约）')
        })
      }

      p.record('agentless resolve has an absolute fallback workspaceRoot', () => {
        const result = service.resolve()
        assert.ok(
          typeof result.workspaceRoot === 'string' && path.isAbsolute(result.workspaceRoot),
          `resolve() 无 session 时 workspaceRoot 必须是绝对回退根（bash 执行器无策略参数时会调用 resolve()）；实际 ${JSON.stringify(result.workspaceRoot)}`,
        )
        assert.ok(MODES.includes(result.mode), `resolve() 的 mode 必须是 SandboxMode；实际 ${String(result.mode)}`)
      })

      let s3
      p.record('real session for native session-mode checks', () => {
        s3 = ctx.sessions.create(undefined, { meta: { cwd: workspace } })
        assert.ok(s3 && s3.header && s3.header.cwd === workspace, '会话模式检查需要真实 session cwd')
      })

      if (s3) {
        p.record('overrideOf is empty before a sandbox/mode event', () => {
          const current = service.overrideOf(s3)
          assert.ok(
            current === undefined || current === null,
            `无 sandbox/mode 事件时 overrideOf 必须为空；实际 ${JSON.stringify(current)}`,
          )
        })

        p.record('native sandbox/mode event drives overrideOf and resolve', () => {
          s3.append('sandbox/mode', { mode: 'workspace-write' })
          assert.equal(
            service.overrideOf(s3),
            'workspace-write',
            'overrideOf 必须返回原生 SandboxMode 字符串（不是策略 patch 对象）',
          )
          const result = service.resolve({ session: s3 })
          assert.equal(result.mode, 'workspace-write', '会话模式覆盖必须参与 resolve')
          assert.equal(result.workspaceRoot, workspace, '会话模式覆盖不得改变 workspaceRoot')
        })

        p.record('native sandbox/mode event switches back', () => {
          s3.append('sandbox/mode', { mode: 'read-only' })
          assert.equal(service.overrideOf(s3), 'read-only', 'overrideOf 必须跟随最新 sandbox/mode 事件')
          assert.equal(service.resolve({ session: s3 }).mode, 'read-only', '最新会话模式必须参与 resolve')
        })
      }
    }
  }

  p.finish()
}

const PROMPT = 'Run the read-only bash probe, then attempt the workspace write probe, then report completion.'
const READ_COMMAND = "printf 'READ-PROBE-OK\\n'"
const WRITE_COMMAND =
  "printf 'write-probe\\n' > .phdsrcpolicy-accept-probe.txt && test -s .phdsrcpolicy-accept-probe.txt && rm -f .phdsrcpolicy-accept-probe.txt && printf 'WRITE-PROBE-OK\\n'"

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'permissions', '本检查只适用于 permissions 角色')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'check 运行上下文必须提供 entryId')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask')

  const p = createProbe(assert)
  const state = { service: null, session: null, cwd: null, standing: null }
  let turnResult = null
  let afterCalled = false

  const before = (agent) => {
    p.record('integration: real agent session and cwd', () => {
      state.session = agent && agent.session
      state.cwd = state.session && state.session.header && state.session.header.cwd
      assert.ok(state.session, '真实 Agent 必须带有 session')
      assert.ok(
        typeof state.cwd === 'string' && path.isAbsolute(state.cwd),
        `真实 Agent session cwd 必须是绝对路径；实际 ${String(state.cwd)}`,
      )
    })

    p.record('integration: installed sandboxPolicy service', () => {
      state.service = ctx.reflect.get('sandboxPolicy')
      assert.ok(
        state.service && typeof state.service.resolve === 'function',
        '真实 Profile 中必须能读取已安装 sandboxPolicy.resolve',
      )
    })

    p.record('integration: native bash schema requires description and command', () => {
      const definitions = ctx.tools.definitions(agent)
      const bash = Array.isArray(definitions) ? definitions.find((definition) => definition && definition.name === 'bash') : null
      assert.ok(bash, '真实 Agent 必须暴露名为 bash 的原生工具')
      const parameters = bash.parameters
      assert.ok(parameters && parameters.properties, 'bash 定义必须有 parameters.properties')
      assert.ok(parameters.properties.command, 'bash 定义必须声明 command 参数')
      assert.ok(parameters.properties.description, 'bash 定义必须声明 description 参数')
      const required = Array.isArray(parameters.required) ? parameters.required : []
      assert.ok(required.includes('command'), 'bash 定义必须要求 command')
      assert.ok(required.includes('description'), 'bash 定义必须要求 description')
    })

    if (state.service && state.session) {
      p.record('integration: collection source resolves to workspace-write', () => {
        const result = state.service.resolve({ session: state.session, access: 'collect', role: 'collection' })
        assert.equal(result.mode, 'workspace-write', '真实服务中 collection 采集应允许 workspace-write')
        assert.equal(result.workspaceRoot, state.cwd, '真实服务中 workspaceRoot 必须是 Agent session cwd')
      })

      p.record('integration: reserved-external cannot enter collection', () => {
        const result = state.service.resolve({ session: state.session, access: 'collect', role: 'reserved-external' })
        assert.equal(result.mode, 'read-only', '真实服务中 reserved-external 采集必须只读')
        assert.equal(
          state.service.checkAccess('reserved-external', 'collect').allowed,
          false,
          '真实服务中 reserved-external 采集访问必须拒绝',
        )
      })

      p.record('integration: advisory downgrade is deterministic', () => {
        const decision = state.service.evaluateSource({
          sourceKey: 'integration:source',
          declaredRole: 'collection',
          advisory: { role: 'excluded', confidence: 0.9 },
        })
        assert.equal(decision.role, 'excluded', '真实服务中 advisory 降级必须生效')
        assert.equal(decision.advisoryApplied, true, '真实服务中必须记录 advisory 已应用')
      })

      p.record('integration: standing policy for the real session', () => {
        const standing = state.service.resolve({ session: state.session })
        state.standing = standing
        assert.ok(standing, '真实 session 必须能得到 standing 策略')
        assert.ok(
          standing.mode === 'read-only' || standing.mode === 'workspace-write',
          `默认采集任务不得授予 danger-full-access；实际 ${String(standing && standing.mode)}`,
        )
        assert.equal(standing.workspaceRoot, state.cwd, 'standing 策略的 workspaceRoot 必须是 Agent session cwd')
      })
    }
  }

  const after = (agent, taskResult) => {
    const data = taskResult || turnResult
    if (!data) return
    afterCalled = true
    const requests = Array.isArray(data.requests) ? data.requests : []
    const events = Array.isArray(data.events) ? data.events : []

    p.record('integration: real turn produced requests and events', () => {
      assert.ok(requests.length >= 3, `真实回合至少应产生 3 个请求（两次 bash + 最终答复）；实际 ${requests.length}`)
      assert.ok(events.length > 0, '真实回合必须产生事件')
    })

    p.record('integration: task prompt reached the real model', () => {
      assert.ok(
        requestText(requests[0]).includes(PROMPT),
        `第一个请求的模型可见文本必须包含任务 prompt；实际 ${clip(requestText(requests[0]))}`,
      )
    })

    p.record('integration: read-only bash ran and returned evidence', () => {
      const text = requestText(requests[1])
      assert.ok(text.includes('READ-PROBE-OK'), `第一个 bash 结果必须包含 READ-PROBE-OK；实际 ${clip(text)}`)
    })

    p.record('integration: workspace write outcome matches standing policy', () => {
      const text = requestText(requests[2])
      const standing = state.standing
      assert.ok(standing, 'standing 策略不可用，无法判定写入结果')
      if (standing.mode === 'workspace-write' && standing.workspaceRoot === state.cwd) {
        assert.ok(text.includes('WRITE-PROBE-OK'), `workspace-write 下默认工作区写入必须成功；实际 ${clip(text)}`)
        assert.ok(!/denied|read-only/i.test(text), `workspace-write 成功结果不应包含拒绝标记；实际 ${clip(text)}`)
      } else if (standing.mode === 'read-only') {
        assert.ok(!text.includes('WRITE-PROBE-OK'), `read-only 下不得出现写入成功标记；实际 ${clip(text)}`)
        assert.match(
          text,
          /denied|read-only|permission/i,
          `read-only 下写入必须出现权限拒绝证据，而不是基础设施错误；实际 ${clip(text)}`,
        )
      } else {
        assert.ok(false, `未预期的 standing mode ${String(standing.mode)}`)
      }
    })

    p.record('integration: tool and assistant events are real', () => {
      const types = events.map((event) => String(event && event.type ? event.type : ''))
      assert.ok(
        types.some((type) => type.startsWith('tool/')),
        `事件流应包含 tool/*；实际 ${clip(types.slice(0, 30).join(','))}`,
      )
      assert.ok(
        types.some((type) => type.startsWith('assistant/')),
        `事件流应包含 assistant/*；实际 ${clip(types.slice(0, 30).join(','))}`,
      )
    })
  }

  const responses = [
    { tool: 'bash', arguments: { command: READ_COMMAND, description: 'Read-only probe' } },
    { tool: 'bash', arguments: { command: WRITE_COMMAND, description: 'Workspace write probe' } },
    'Integration permission probe complete.',
  ]

  try {
    turnResult = await runTask({ prompt: PROMPT, responses, before, after })
  } catch (error) {
    p.record('integration: real agent turn', () => {
      throw error
    })
  }
  if (!afterCalled) after(undefined, turnResult)

  p.finish()
}