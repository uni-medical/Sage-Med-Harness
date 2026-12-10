import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {CreatorService} from '../integrations/shusheng-qingnang/lib/creator/service.js'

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
  const dir = fileURLToPath(new URL('../integrations/shusheng-qingnang', import.meta.url))
  const html = await fs.readFile(path.join(dir, 'market-ui.html'), 'utf8')
  const js = await fs.readFile(path.join(dir, 'market-ui.js'), 'utf8')
  assert.doesNotMatch(html, /class="planbar"|带入医学创造/)
  assert.doesNotMatch(js, /planButtonHTML|data-add=|加入方案|qingnang-market-host/)
})

test('server.js /creator/workspace/reveal enforces directory existence and allowed workspace boundary, and ui-locale translates new workspace/chat copy', async () => {
  const dir = fileURLToPath(new URL('../integrations/shusheng-qingnang', import.meta.url))
  const serverSrc = await fs.readFile(path.join(dir, 'lib', 'server.js'), 'utf8')
  assert.match(serverSrc, /\/creator\/workspace\/reveal/)
  assert.match(serverSrc, /statSync\(target\)\.isDirectory\(\)/)
  assert.match(serverSrc, /Directory is not an active or recent workspace/)

  const localeSrc = await fs.readFile(path.join(dir, 'ui-locale.js'), 'utf8')
  const patternPos = localeSrc.indexOf('const pattern=new RegExp(')
  const dictEndPos = localeSrc.indexOf("'所选路径不是文件夹'")
  assert.ok(dictEndPos > 0 && patternPos > dictEndPos, 'ui-locale pattern must compile after all dictionary entries are assigned')
})
