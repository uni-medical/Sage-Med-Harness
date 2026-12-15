import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js'

test('CreatorService workspace selection preserves storage workspaceRoot while updating activeWorkspaceRoot', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-ws-root-'))
  const projA = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-ws-a-'))
  const projB = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-ws-b-'))
  const fileOnly = path.join(projA, 'cohort.csv')
  await fs.writeFile(fileOnly, 'id,age\n1,65\n')
  try {
    const svc = new CreatorService({}, {root, runtime: {capabilities: () => ({missing: {}})}})
    const initial = svc.summary()
    assert.equal(initial.workspaceRoot, root)
    assert.equal(initial.activeWorkspaceRoot, path.resolve(root))
    assert.equal(initial.isCustomWorkspace, false)
    assert.deepEqual(initial.recentWorkspaces, [])

    const resA = svc.setWorkspace({path: projA})
    assert.equal(resA.workspaceRoot, root)
    assert.equal(resA.activeWorkspaceRoot, path.resolve(projA))
    assert.equal(resA.isCustomWorkspace, true)
    assert.deepEqual(resA.recentWorkspaces, [path.resolve(projA)])

    const resB = svc.setWorkspace({path: projB})
    assert.equal(resB.activeWorkspaceRoot, path.resolve(projB))
    assert.deepEqual(resB.recentWorkspaces, [path.resolve(projB), path.resolve(projA)])

    // Non-existent path or file path must be rejected
    assert.throws(() => svc.setWorkspace({path: path.join(root, 'does-not-exist-xyz')}), /不存在/)
    assert.throws(() => svc.setWorkspace({path: fileOnly}), /不是文件夹/)

    // Resetting to null restores default sandbox while retaining recentWorkspaces
    const reset = svc.setWorkspace({path: null})
    assert.equal(reset.workspaceRoot, root)
    assert.equal(reset.activeWorkspaceRoot, path.resolve(root))
    assert.equal(reset.isCustomWorkspace, false)
    assert.deepEqual(reset.recentWorkspaces, [path.resolve(projB), path.resolve(projA)])
  } finally {
    await fs.rm(root, {recursive: true, force: true})
    await fs.rm(projA, {recursive: true, force: true})
    await fs.rm(projB, {recursive: true, force: true})
  }
})

test('CreatorService conversation management supports pin, rename, single/batch hide, and cwd persistence', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-conv-mgmt-'))
  const customCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-conv-cwd-'))
  try {
    const svc = new CreatorService({}, {root, runtime: {capabilities: () => ({missing: {}})}})
    const CREATOR_ID = svc.summary().creatorPresetId
    svc.rememberConversation({sessionId: 'sess-a', presetId: CREATOR_ID, name: '医学创造', cwd: customCwd})
    svc.rememberConversation({sessionId: 'sess-b', presetId: CREATOR_ID, name: '医学创造'})
    svc.rememberConversation({sessionId: 'sess-c', presetId: CREATOR_ID, name: '医学创造'})

    // Pin sess-a and rename it
    const pinRes = svc.manageConversations({action: 'pin', sessionId: 'sess-a'})
    assert.deepEqual(pinRes.pinnedSessionIds, ['sess-a'])
    assert.equal(pinRes.conversations[0].sessionId, 'sess-a')
    assert.equal(pinRes.conversations[0].pinned, true)
    assert.equal(pinRes.conversations[0].cwd, customCwd)

    const renRes = svc.manageConversations({action: 'rename', sessionId: 'sess-a', title: 'NSCLC 一线队列荟萃分析'})
    assert.equal(renRes.conversationTitles['sess-a'], 'NSCLC 一线队列荟萃分析')
    assert.equal(renRes.conversations[0].title, 'NSCLC 一线队列荟萃分析')

    // Subsequent rememberConversation preserves custom title and cwd
    svc.rememberConversation({sessionId: 'sess-a', presetId: CREATOR_ID, name: '医学创造'})
    const afterRemember = svc.conversations().find(c => c.sessionId === 'sess-a')
    assert.equal(afterRemember.title, 'NSCLC 一线队列荟萃分析')
    assert.equal(afterRemember.cwd, customCwd)

    // Batch hide unpinned sessions (sess-b, sess-c)
    const hideRes = svc.manageConversations({action: 'hide', sessionIds: ['sess-b', 'sess-c']})
    assert.equal(hideRes.conversations.length, 1)
    assert.equal(hideRes.conversations[0].sessionId, 'sess-a')
    assert.deepEqual(hideRes.hiddenSessionIds.sort(), ['sess-b', 'sess-c'])

    // Passive rememberConversation must NOT resurrect a hidden session
    const passive = svc.rememberConversation({sessionId: 'sess-b', presetId: CREATOR_ID, name: '医学创造'})
    assert.equal(passive.hidden, true)
    assert.equal(svc.conversations().some(c => c.sessionId === 'sess-b'), false)

    // Explicit unhide restores visibility
    svc.rememberConversation({sessionId: 'sess-b', presetId: CREATOR_ID, name: '医学创造', unhide: true})
    assert.equal(svc.conversations().some(c => c.sessionId === 'sess-b'), true)
  } finally {
    await fs.rm(root, {recursive: true, force: true})
    await fs.rm(customCwd, {recursive: true, force: true})
  }
})

test('market UI removes basket / planbar markup and code', async () => {
  const dir = fileURLToPath(new URL('../../integrations/shusheng-qingnang', import.meta.url))
  const html = await fs.readFile(path.join(dir, 'market-ui.html'), 'utf8')
  const js = await fs.readFile(path.join(dir, 'market-ui.js'), 'utf8')
  assert.doesNotMatch(html, /class="planbar"|带入医学创造/)
  assert.doesNotMatch(js, /planButtonHTML|data-add=|加入方案|qingnang-market-host/)
})

test('server.js /creator/workspace/reveal enforces directory existence and allowed workspace boundary, and ui-locale translates new workspace/chat copy', async () => {
  const dir = fileURLToPath(new URL('../../integrations/shusheng-qingnang', import.meta.url))
  const serverSrc = await fs.readFile(path.join(dir, 'lib', 'server.js'), 'utf8')
  assert.match(serverSrc, /\/creator\/workspace\/reveal/)
  assert.match(serverSrc, /statSync\(target\)\.isDirectory\(\)/)
  assert.match(serverSrc, /Directory is not an active or recent workspace/)

  const localeSrc = await fs.readFile(path.join(dir, 'ui-locale.js'), 'utf8')
  const patternPos = localeSrc.indexOf('const pattern=new RegExp(')
  const dictEndPos = localeSrc.indexOf("'所选路径不是文件夹'")
  assert.ok(dictEndPos > 0 && patternPos > dictEndPos, 'ui-locale pattern must compile after all dictionary entries are assigned')
})

test('CreatorService session optimizationPreferences persist, validate strictly, clear cleanly, and UI avoids composer JSON dump with full EN i18n', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-opt-prefs-'))
  try {
    const svc = new CreatorService({}, {root, runtime: {capabilities: () => ({missing: {}})}})
    assert.deepEqual(svc.summary().optimizationPreferences, {})

    const saved = svc.setOptimizationPreferences({
      sessionId: 'sess-opt-1',
      preferences: {
        maxRounds: 4,
        patience: 2,
        timeoutMs: 300000,
        repetitions: 3,
        qualityFloor: 0.8,
        minGain: 0.02,
        acceptancePolicy: 'quality-first',
        allowedChanges: ['prompts', 'domain-resources'],
        focus: '优先复用绿灯生态组件，缩短无效重试',
      },
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.preferences.maxRounds, 4)
    assert.equal(saved.preferences.patience, 2)
    assert.equal(saved.preferences.timeoutMs, 300000)
    assert.equal(saved.preferences.repetitions, 3)
    assert.equal(saved.preferences.qualityFloor, 0.8)
    assert.equal(saved.preferences.minGain, 0.02)
    assert.deepEqual(saved.preferences.allowedChanges, ['prompts', 'domain-resources'])
    assert.equal(saved.preferences.focus, '优先复用绿灯生态组件，缩短无效重试')
    assert.ok(typeof saved.preferences.updatedAt === 'string')

    // Persists across service reload
    const reloaded = new CreatorService({}, {root, runtime: {capabilities: () => ({missing: {}})}})
    assert.equal(reloaded.summary().optimizationPreferences['sess-opt-1'].maxRounds, 4)
    assert.equal(reloaded.summary().optimizationPreferences['sess-opt-1'].timeoutMs, 300000)

    // Strict 400 validation for invalid fields/bounds
    assert.throws(() => reloaded.setOptimizationPreferences({sessionId: '', preferences: {maxRounds: 2}}), err => err.status === 400)
    assert.throws(() => reloaded.setOptimizationPreferences({sessionId: 'sess-opt-1', preferences: {maxRounds: 99}}), err => err.status === 400)
    assert.throws(() => reloaded.setOptimizationPreferences({sessionId: 'sess-opt-1', preferences: {repetitions: 1}}), err => err.status === 400)
    assert.throws(() => reloaded.setOptimizationPreferences({sessionId: 'sess-opt-1', preferences: {timeoutMs: 5000}}), err => err.status === 400)
    assert.throws(() => reloaded.setOptimizationPreferences({sessionId: 'sess-opt-1', preferences: {unknownField: 1}}), err => err.status === 400)
    assert.throws(() => reloaded.setOptimizationPreferences({sessionId: 'sess-opt-1', preferences: {allowedChanges: []}}), err => err.status === 400)

    // Unlimited rounds + unlimited time are accepted cleanly
    const unlimited = reloaded.setOptimizationPreferences({
      sessionId: 'sess-opt-1',
      preferences: {maxRounds: null, patience: 1, timeoutMs: null, repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first'},
    })
    assert.equal(unlimited.preferences.maxRounds, null)
    assert.equal(unlimited.preferences.timeoutMs, null)

    // Clearing removes session preference
    const cleared = reloaded.setOptimizationPreferences({sessionId: 'sess-opt-1', preferences: null})
    assert.equal(cleared.preferences, null)
    assert.deepEqual(reloaded.summary().optimizationPreferences, {})

    // Verify server route, UI clean pill (no composer JSON dump), and 100% EN coverage
    const dir = fileURLToPath(new URL('../../integrations/shusheng-qingnang', import.meta.url))
    const serverSrc = await fs.readFile(path.join(dir, 'lib', 'server.js'), 'utf8')
    const clientSrc = await fs.readFile(path.join(dir, 'client.js'), 'utf8')
    const localeSrc = await fs.readFile(path.join(dir, 'ui-locale.js'), 'utf8')
    assert.match(serverSrc, /\/creator\/optimization-preferences/)
    assert.match(serverSrc, /creator\.setOptimizationPreferences/)
    assert.match(clientSrc, /\/creator\/optimization-preferences/)
    assert.match(clientSrc, /qnc-opt-pill/)
    assert.match(clientSrc, /qnc-ws-hero/)
    assert.doesNotMatch(clientSrc, /appendNativeInput\([^)]*优化偏好/)
    assert.doesNotMatch(clientSrc, /加入草稿/)

    // Execute ui-locale.js in a lightweight sandbox and confirm every newly added UI copy translates to EN
    const vm = await import('node:vm')
    const sandbox = {
      window: {
        localStorage: {getItem: () => 'en', setItem: () => {}},
        document: {readyState: 'complete', querySelectorAll: () => [], body: null},
        location: {origin: 'http://localhost'},
        addEventListener: () => {},
      },
    }
    sandbox.window.parent = sandbox.window
    vm.runInNewContext(localeSrc, sandbox)
    const tr = sandbox.window.QingnangLocale.text
    for (const zh of [
      '工作区', '打开', '恢复默认', '自定义', '默认', '当前对话仍在旧目录', '新建任务',
      '应用', '清除优化偏好', '已生效 · 无需写入输入框', '{n} 分钟', '不限时',
      '重复 {n} 次', '已设重点', '已限范围', '应用后自动在后台生效，不会写入输入框。',
      '单任务时限（分钟）', '每例重复',
    ]) {
      const en = tr(zh)
      assert.notEqual(en, zh, `Missing EN translation in ui-locale.js for: ${zh}`)
      assert.doesNotMatch(en, /[\u4e00-\u9fff]/, `Partial/untranslated CJK left in EN translation for ${zh}: ${en}`)
    }
  } finally {
    await fs.rm(root, {recursive: true, force: true})
  }
})
