import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js'

test('workbench only offers agent versions and components, with no tabs for just one view', async () => {
  const src=await fs.readFile(new URL('../../integrations/shusheng-qingnang/client.js',import.meta.url),'utf8')
  const records=src.slice(src.indexOf('function taskReviewLabel('),src.indexOf('// Native session input owns'))
  const render=Function('uiText','h','React','useState','CreatorIcon','creatorStatus','creatorStopMessage',records+';return CreatorRecords')(
    s=>s,(type,props,...children)=>({type,props,children}),{Fragment:'fragment'},()=>[null],()=>{},s=>s,()=>null)
  function check(experiments,drawerTab,showComponentsTab=true) {
    const tree=render({data:{experiments},sessionId:'chat',showComponentsTab,drawerTab})
    const tabs=[]
    function walk(node) {
      if (node?.props?.role==='tab') tabs.push([node.children[0],node.props['aria-selected']])
      node?.children?.forEach(walk)
    }
    walk(tree)
    return {title:tree.props['aria-label'],tabs}
  }
  const agent=[{id:'a',versions:[{id:'v1'}]}]
  for (const sessions of [[],[{id:'a',versions:[]}]])
    assert.deepEqual(check(sessions,'versions'),{title:'组件状态',tabs:[]})
  assert.deepEqual(check(agent,'versions'),{title:'版本与组件',tabs:[['版本',true],['组件',false]]})
  assert.deepEqual(check(agent,'components').tabs,[['版本',false],['组件',true]])
  assert.deepEqual(check(agent,'versions',false),{title:'版本记录',tabs:[]})
  const v1={id:'v1',status:'running',bundle:{spec:{tools:['files','web'],mcps:[{entryId:'catalog/test/mcp-one'},{entryId:'catalog/test/mcp-two'}],customPlugins:[{name:'$bundle',phase:'agent'}]}}}
  const detail={id:'a',mode:'optimize',currentVersionId:null,versions:[v1],attempts:[],baseline:{candidateId:'v1',status:'running'}}
  const drawer=drawerTab=>JSON.stringify(render({data:{experiments:agent},detail,drawerTab,showComponentsTab:true,onSaveVersion(){}}))
  assert.match(drawer('versions'),/v1 · running/)
  assert.doesNotMatch(drawer('versions'),/答复已复核/)
  const reviewed=render({data:{experiments:agent},detail,drawerTab:'versions',showComponentsTab:true,
    reviewForVersion:version=>version.id==='v1'?{round:0,toolFailures:true}:null})
  assert.match(JSON.stringify(reviewed),/答复已复核，未修订 · 有工具报错/)
  assert.doesNotMatch(drawer('versions'),/尚无版本|此候选未被接受/)
  const components=drawer('components')
  for (const id of ['files','web','mcp-one','mcp-two','$bundle']) assert.ok(components.includes(id))
  assert.doesNotMatch(components,/暂无组件|已调用|已连接/)
  const notice = fields => {
    const version = {...v1,status:'ready',application:'applied',compatibility:{issues:['startup-recheck-needed']},...fields}
    return JSON.stringify(render({data:{experiments:agent},detail:{...detail,versions:[version]},
      currentVersion:version,drawerTab:'components',showComponentsTab:true,onRecheck(){}}))
  }
  for (const fields of [{status:'staged'}, {application:'not-installed'}]) {
    const staged = notice(fields)
    assert.match(staged,/待安装/)
    assert.match(staged,/已配置/)
    assert.doesNotMatch(staged,/已装配|启动检查未通过|复检启动配置/)
  }
  assert.match(notice({}),/启动待检查/)
  assert.match(notice({preflight:{status:'passed'}}),/启动需复检.*复检启动配置/)
  assert.doesNotMatch(notice({preflight:{status:'passed'},compatibility:{issues:[]}}),/启动需复检|启动检查未通过|复检启动配置/)
  assert.match(notice({preflight:{status:'failed',error:'reason'},activation:{status:'failed'}}),/启动检查未通过.*复检启动配置.*reason/)
  assert.match(notice({application:'temporary',preflight:{status:'deferred'}}),/启动检查已暂缓/)
  for (const fields of [{preflight:{status:'deferred'}},{status:'checking'},{status:'running'},{quarantine:true}])
    assert.doesNotMatch(notice(fields),/复检启动配置/)
  detail.currentVersionId='v1'
  detail.versions.push({id:'v2',status:'running',bundle:{spec:{tools:['pending-tool']}}})
  assert.doesNotMatch(drawer('components'),/pending-tool/)
})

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
    assert.doesNotMatch(clientSrc, /qnc-session-ver-pill|qnc-opt-pill-clear|activeOptParts|成果核验 \{round\}/)
    assert.match(clientSrc, /'aria-pressed': Boolean\(activeOpt\)/)
    assert.match(clientSrc, /onClick: clearOptimization/)
    assert.match(clientSrc, /qnc-opt-tiers/)
    assert.match(clientSrc, /unlimitedTime:\s*true/)
    assert.match(clientSrc, /qnc-rail/)
    assert.match(clientSrc, /qnc-ws-search/)
    assert.match(clientSrc, /qnc-drawer-tabs/)
    assert.match(clientSrc, /qnc-composer-shell/)
    assert.doesNotMatch(clientSrc, /qnc-saved-strip/)
    assert.doesNotMatch(clientSrc, /qnc-composer-head/)
    assert.match(clientSrc, /qnc-whisper-row/)
    assert.match(clientSrc, /qnc-lib-more/)
    assert.match(clientSrc, /qnc-drafts-toggle/)
    assert.doesNotMatch(clientSrc, /function StudioRecent/)
    assert.doesNotMatch(clientSrc, /function StudioConversationHistory/)
    assert.match(clientSrc, /qnc-starter-grid/)
    assert.match(clientSrc, /版本与组件/)
    assert.match(clientSrc,/const showRecordsBtn = sessionStarted \|\|/)
    assert.doesNotMatch(clientSrc,/本会话每次答复都会复核一轮/)
    const label=Function('uiText','refinement',clientSrc.slice(clientSrc.indexOf('const verification = refinement?.verification'),clientSrc.indexOf('const optTiers = ['))+';return reviewLabel')
    for(const status of ['patience','round-limit','delivered'])
      assert.equal(label(x=>x,{round:1,bestRevision:0,status,verification:{structure:'incomplete'}}),'核验未通过')
    assert.equal(label(x=>x,{round:0,bestRevision:0,verification:{independentReview:'passed'}}),'独立评审通过')
    assert.match(clientSrc,/\/creator\/answer-history/)
    assert.match(serverSrc,/\/creator\/answer-history/)
    const target=Function('uiText','CREATOR_PRESET_ID','STANDARD_PRESET_ID',
      clientSrc.slice(clientSrc.indexOf('function workbenchTarget('),clientSrc.indexOf('function studioRecordsScope('))+';return workbenchTarget')(x=>x,'creator-id','legacy-id')
    for(const route of ['workbench','creator']) assert.equal(target(route).presetId,'creator-id')
    assert.equal(target('standard').presetId,'legacy-id')
    assert.equal(target('agent',{presetId:'saved'}).presetId,'saved')
    assert.doesNotMatch(clientSrc,/standardSupported|effectiveStandardPresetId/)
    assert.match(clientSrc,/library \|\| target.kind === 'creator' \? \{\s*onSaveVersion: saveLibraryVersion/)
    const helpers=clientSrc.slice(clientSrc.indexOf('function versionComponents('),clientSrc.indexOf('function startupNotice('))
    assert.doesNotMatch(clientSrc,/答复版本|AnswerHistory|onViewHistory|qnc-answer-history|openDrawer\('answers'\)/)
    const versionComponents=Function('uiText',helpers+';return versionComponents')(text=>text)
    const config=versionComponents({bundle:{spec:{tools:['builtin'],mcps:[{entryId:'catalog/a'}]}},
      componentReview:{entries:[{entryId:'catalog/a',status:'bound-in-spec'},{entryId:'catalog/b',status:'source-only'}]}})
    assert.deepEqual(config.get('entry:catalog/a').kinds,['MCP'])
    assert.equal(config.get('entry:catalog/b').status,'source-only')
    assert.deepEqual(config.get('tool:builtin').kinds,['DSH'])
    const renderComponents=Function('uiText','h','React',helpers+';return VersionComponents')(
      text=>text,(_tag,_props,...children)=>children.flat(Infinity).join(' '),{Fragment:'fragment'})
    const parent={id:'v1',componentReview:{entries:[{entryId:'prev',status:'bound-in-spec'},{entryId:'source',status:'source-only'}]}}
    const version={id:'v3',componentReview:{entries:[{entryId:'new',status:'bound-in-spec'},{entryId:'source',status:'bound-in-spec'}]}}
    const rendered=renderComponents({version,parent})
    assert.match(renderComponents({version:{...version,application:'not-installed'}}),/已配置/)
    assert.match(rendered,/对比父版\s+v1/)
    assert.match(rendered,/\+ new · 已装配/)
    assert.match(rendered,/− prev/)
    assert.match(rendered,/source · 仅作来源 → 已装配/)
    assert.doesNotMatch(renderComponents({version}),/对比父版|与父版相同|已调用/)
    assert.match(renderComponents({version,parent:version}),/与父版相同/)
    const withConfig=config=>({bundle:{spec:{tools:['builtin'],toolConfigs:{builtin:config}}}})
    const configDiff=renderComponents({parent:withConfig({name:'internal-value'}),version:withConfig({name:'different-value'})})
    assert.match(configDiff,/配置已变更/)
    assert.doesNotMatch(configDiff,/internal-value|different-value/)
    assert.match(renderComponents({parent:withConfig({a:1,b:2}),version:withConfig({b:2,a:1})}),/与父版相同/)
    assert.doesNotMatch(clientSrc, /qnc-ws-hero/)
    assert.doesNotMatch(clientSrc, /青囊内置/)
    assert.doesNotMatch(clientSrc, /临床数据与绘图/)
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
      '启动检查中', '启动待检查', '启动检查已暂缓', '启动需复检', '待安装', '已配置', '优化', '无法解析工作台状态响应',
      '工作区', '打开', '恢复默认', '自定义', '默认', '当前对话仍在旧目录', '新建任务',
      '应用', '清除优化偏好', '已生效 · 无需写入输入框', '{n} 分钟', '不限时',
      '重复 {n} 次', '已设重点', '已限范围', '应用后自动在后台生效，不会写入输入框。',
      '单任务时限（分钟）', '每例重复',
      '版本与组件', '工作区与对话', '青囊内置目录', '青囊内置',
      '开启后，可能增加用时和模型用量。','查看初稿','修订说明','组件清单','与父版相同',
      '搜索工作区，或粘贴路径回车切换…', '切换到此路径', '未找到匹配工作区，可直接粘贴路径回车',
      '搜索目录或对话…', '暂无对话', '添加本地工作区…', '展开侧栏', '收起侧栏',
      '自动优化', '自动验证并多轮择优，默认关闭。', '单次完成', '1 轮', '快速复盘', '3 轮', '直到收敛',
      '高级参数', '无提升停止（轮）', '单任务时限（分）', '最小提升（%）', '修改范围',
      '可以帮你做哪些事？', '文献调研', '检索指南文献，核对来源', '药物与靶点', '查询机制、变异与试验', '创建医学智能体', '装配课题工具，自动优化',
      '第 {n} 轮', '尚无版本', '初始版', '证据通过', '证据未通过', '已接入', '待接入', '交付检查', '显示全部 ({n})', '常用智能体',
      '新建智能体', '更多操作', '旧版 Profile 兼容视图', '搜索…', '没有匹配的智能体',
      '试试更换关键词或清空筛选条件', '点右上方「新建智能体」或在工作台直接描述课题',
      '清空筛选', '更新时间', '技术信息', '返回详情', '删除未保存记录',
      '帮我梳理相关医学文献与证据。', '帮我分析药物靶点与临床进展。', '帮我定制一个专属医学智能体。',
      '已有匹配智能体：', '返回工作台', '查看检查',
    ]) {
      const en = tr(zh)
      assert.notEqual(en, zh, `Missing EN translation in ui-locale.js for: ${zh}`)
      assert.doesNotMatch(en, /[\u4e00-\u9fff]/, `Partial/untranslated CJK left in EN translation for ${zh}: ${en}`)
    }
  } finally {
    await fs.rm(root, {recursive: true, force: true})
  }
})

test('the sidebar waits for the first DSH list and the matching local history before grouping conversations', async () => {
  const src = await fs.readFile(new URL('../../integrations/shusheng-qingnang/client.js', import.meta.url), 'utf8')
  const section = (start, end, from = 0) => {
    const i = src.indexOf(start, from), j = src.indexOf(end, i)
    assert.ok(i >= 0 && j > i, start)
    return src.slice(i, j)
  }
  const client = [
    section('function createCreatorBridge(', 'function CreatorFixedChatViews('),
    section('function folderLabel(', 'function Stars('),
    section('function StudioWorkspaceRail(', 'const trialStatusLabels'),
  ].join('\n')
  const railProps = section('defaultRoot: defaultWorkspace,', 'currentSessionId,', src.indexOf('h(StudioWorkspaceRail,'))
  const {createCreatorBridge, render} = Function('h', 'uiText', 'useState', 'useMemo', client + `
    const CREATOR_SERVICES = ['sessions'], CREATOR_PRESET_ID = 'creator', STANDARD_PRESET_ID = 'standard'
    const React = {Fragment: 'fragment'}, CreatorIcon = () => {}
    const defaultWorkspace = '/default', activeWorkspace = '/project', storagePrefix = 'profile'
    function render(native, data, loadedPrefix = storagePrefix, onRetryHistory) {
      const conversations = studioConversations(data.conversations, [], native.sessionRows, [])
      return StudioWorkspaceRail({onRetryHistory, ${railProps}})
    }
    return {createCreatorBridge, render}
  `)((type, props, ...children) => ({type, props, children}), s => s, initial => [initial], get => get())

  let inject, publish, list = {phase: 'pending', byId: {}}
  const bridge = createCreatorBridge({slots: {}, inject: (_, start) => { inject = start }})
  const attach = () => inject({sessions: {async refresh() {}, list: {
    getSnapshot: () => list, subscribe(fn) { publish = fn; return () => { publish = null } },
  }}})
  const saved = {conversations: Array.from({length: 56}, (_, i) => ({
    sessionId: String(i), presetId: i === 1 ? 'standard' : 'creator', name: i === 1 ? '标准研究' : '工作台',
  }))}
  const view = (data = saved, profile) => JSON.stringify(render(bridge.source.getSnapshot(), data, profile))
  function checkPending(text) {
    assert.match(text, /加载中…/)
    assert.doesNotMatch(text, /暂无对话|工作台|标准研究|显示全部|对话标题/)
  }
  checkPending(view())
  const detach = attach()
  checkPending(view())
  const retry = JSON.stringify(render(bridge.source.getSnapshot(), saved, 'profile', () => {}))
  assert.match(retry, /重新加载对话/)
  assert.doesNotMatch(retry, /加载中…|工作台|显示全部/)
  for (const byId of [null, undefined, [], false]) {
    list = {phase: 'ready', byId}
    publish()
    checkPending(view())
    await assert.rejects(bridge.refreshHistory(), /会话列表/)
  }
  list = {phase: 'pending', byId: {0: {title: '对话标题'}}}
  publish()
  checkPending(view())
  list = {phase: 'ready', byId: Object.fromEntries(saved.conversations.map(({sessionId}, i) =>
    [sessionId, {title: '对话标题' + i, cwd: i < 7 ? '/default' : '/project', blank: i > 8}]))}
  await bridge.refreshHistory()
  checkPending(view(saved, 'previous-profile'))
  const ready = view()
  assert.match(ready, /显示全部 \(7\)/)
  assert.match(ready, /对话标题7/)
  const confirm={ownerSessionId:'7',status:'pending'}
  const pending=view({...saved,pendingAuthorizations:[confirm,confirm,{...confirm,ownerSessionId:'hidden'}]})
  assert.equal(pending.match(/待确认/g)?.length,1)
  assert.match(pending,/待确认[^]*?对话标题7/)
  assert.doesNotMatch(view({...saved,pendingAuthorizations:[{...confirm,status:'approved'}]}),/待确认/)
  assert.doesNotMatch(ready,/待确认/)
  assert.doesNotMatch(ready, /加载中…|工作台|标准研究|显示全部 \(56\)/)
  detach()
  checkPending(view())
  list = {phase: 'ready', byId: {}}
  const stop = attach()
  const empty = view({conversations: []})
  assert.match(empty, /暂无对话/)
  assert.doesNotMatch(empty, /加载中…|显示全部/)
  stop()
  bridge.dispose()
})

test('a sidebar retry clears its own error and ignores obsolete connections', async () => {
  const src = await fs.readFile(new URL('../../integrations/shusheng-qingnang/client.js', import.meta.url), 'utf8')
  const start = src.indexOf('const retryHistory = async')
  const code = src.slice(start,src.indexOf('useEffect(',start))
  const connected = {}, connectedRef = {current:connected}, alive = {current:true}
  const errors = [], props = {async creatorRefreshHistory() {throw new Error('unavailable')}}
  const retry = Function('connected','connectedRef','alive','currentSessionId','props','errorText','setHistoryError',
    code+';return retryHistory')(connected,connectedRef,alive,'chat',props,e=>e.message,e=>errors.push(e))
  await retry()
  assert.deepEqual(errors,[{sessionId:'chat',message:'unavailable'}])
  props.creatorRefreshHistory = async () => {}
  await retry()
  assert.equal(errors[1],null)
  const pending = retry()
  connectedRef.current = {}
  await pending
  connectedRef.current = connected
  alive.current = false
  await retry()
  assert.equal(errors.length,2)
})

test('summary reads distinguish timeout during body consumption, invalid JSON, bad schema and HTTP failure', async () => {
  const src = await fs.readFile(new URL('../../integrations/shusheng-qingnang/client.js', import.meta.url), 'utf8')
  const code = src.slice(src.indexOf('async function api(path, opts)'),src.indexOf('// A skipped write'))
  const read = Function('fetch','uiText',code+';return api')
  const controller = new AbortController()
  const timeout = new DOMException('deadline','TimeoutError')
  const get = (json,status=200) => read(async () => ({ok:status===200,status,json}),s=>s)
  const aborted = get(async () => {
    controller.abort(timeout)
    throw new DOMException('body aborted','AbortError')
  })
  await assert.rejects(aborted('/creator',{signal:controller.signal}), e=>e===timeout)
  const invalid = async () => JSON.parse('{')
  await assert.rejects(get(invalid)('/creator'),/无法解析工作台状态响应/)
  await assert.rejects(get(invalid,503)('/creator'),/HTTP 503/)
  await assert.rejects(get(async () => ({agents:[]}))('/creator'),/创造状态格式不完整/)
  const valid = {agents:[],experiments:[]}
  assert.equal(await get(async () => valid)('/creator'),valid)
})

test('a failed initial list pull cannot replace a remembered session, and retry restores it', async () => {
  const {runInNewContext} = await import('node:vm')
  const src = (await fs.readFile(new URL('../../integrations/shusheng-qingnang/client.js', import.meta.url), 'utf8')).replaceAll('\r\n', '\n')
  const active = {key:'workbench', sessionId:'saved', presetId:'research', kind:'creator'}
  let list = {phase:'pending', byId:{}}, error, created = 0
  const remembered = []
  const sessions = {
    refresh: async () => {}, // DSH also resolves refresh() when the initial RPC reports an error.
    list: {getSnapshot: () => list},
    create: async () => { created++; return 'new' },
    refreshProjections: async () => {},
    scope: () => ({get: () => ({send() {}, cancel() {}})}),
    retain: sessionId => ({sessionId, ready:Promise.resolve(), binding:{session:{
      getSnapshot: () => ({openState:'open'}),
      projections:{faceOf: () => ({getSnapshot: () => active.presetId})},
    }}}),
  }
  const start = src.indexOf('function isSessionListReady(')
  const creatorOpen = runInNewContext(src.slice(start, src.indexOf('      return {\n        source,',start)) + ';openPreset', {
    services:new Map([['sessions',sessions]]), publish() {}, snapshot:{available:true}, generation:1,
    disposed:false, references:new Set(), createdSessionId:id=>id, uiText:s=>s,
  })
  const open = runInNewContext(src.slice(src.indexOf('const open = async ({ key = sessionKey'), src.indexOf('const handledHomeReset')) + ';open', {
    creatorOpen, target:active, sessionKey:active.key, commonMissing:[], creatorMissing:[],
    data:{workspaceRoot:'/synthetic'}, storagePrefix:'profile', explicitRestore:{current:null},
    retained:{current:new Map()}, attempted:{current:new Set()}, native:{generation:1}, AbortController,
    pending:{current:null}, setBusy() {}, setError(value) {error=value}, errorText:e=>e,
    preferences:{current:{active}}, activeWorkspace:'/synthetic', alive:{current:true}, sequence:{current:0},
    setConnections() {}, remember:async row=>remembered.push(row.sessionId),
  })
  for (const snapshot of [{phase:'pending',byId:{}}, {phase:'pending',byId:{saved:{}}}, {phase:'ready',byId:null}]) {
    list = snapshot
    await open()
    assert.match(error?.message ?? '', /会话列表/)
    assert.equal(created,0)
    assert.deepEqual(remembered,[])
  }
  await assert.rejects(creatorOpen({sessionId:'saved',presetId:'research'}), /会话列表/)
  list = {phase:'ready',byId:{saved:{origin:'subagent'}}}
  await open()
  assert.equal(error.code,'subagent-session')
  assert.equal(created,0)
  list = {phase:'ready',byId:{saved:{}}}
  await open()
  assert.equal(error,null)
  assert.deepEqual(remembered,['saved'])
  assert.equal(created,0)
  list = {phase:'ready',byId:{}}
  await assert.rejects(creatorOpen({sessionId:'saved',presetId:'research'}), {code:'missing-session'})
})

test('agent history keeps each experiment’s own version, component configuration and task evidence', async () => {
  const src = await fs.readFile(new URL('../../integrations/shusheng-qingnang/client.js', import.meta.url), 'utf8')
  const code = src.slice(src.indexOf('const creatorLatestVersion ='), src.indexOf('const creatorDraftStatus =')) +
    src.slice(src.indexOf('function studioRecordsScope('), src.indexOf('// Native session input owns'))
  const {scope, render, latestVersionTask} = Function('uiText','h','React','useState','CreatorIcon','creatorStatus','creatorStopMessage',
    code+';return {scope:studioRecordsScope,render:CreatorRecords,latestVersionTask}')(
    s=>s,(type,props,...children)=>({type,props,children}),{Fragment:'fragment'},()=>[null],()=>{},s=>s,()=>null)
  const experiment = (id, currentVersionId, updatedAt) => ({
    id,name:id,mode:'optimize',ownerSessionId:'chat',currentVersionId,updatedAt,
    versions:['v1','v2'].map(v=>({id:v,application:'applied',bundle:{spec:{tools:[id+'-'+v]}}})),
  })
  const data = {experiments:[experiment('A','v2','2026-11-02'),experiment('B','v1','2026-11-01')]}
  const duplicates = ['A','B','C'].map(id => ({...experiment(id,'v1'),name:'同名实验',versions:[{id:'v1'}],mode:id==='A'?'build':'optimize'}))
  for (const drawerTab of ['versions','components']) {
    const labels = {}
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit)
      if (node?.props?.title==='同名实验') labels[node.props.key] = node.children[0]
      node?.children?.forEach(visit)
    }
    visit(render({data:{experiments:duplicates},drawerTab,showComponentsTab:true}))
    assert.deepEqual(labels,{A:'创建 · v1',B:'优化 1 · v1',C:'优化 2 · v1'})
    duplicates.reverse()
  }
  data.taskRuns = [
    {ownerSessionId:'chat',experimentId:'A',versionId:'v2',startedAt:'2026-11-02'},
    {ownerSessionId:'chat',experimentId:'A',versionId:'v1',startedAt:'2026-11-02'},
    {ownerSessionId:'chat',experimentId:'B',versionId:'v1',startedAt:'2026-11-01'},
  ]
  for (const detail of data.experiments) {
    const props = scope(data,{selectedId:detail.id, sessionId:'chat', kind:'agent', presetId:'agent'})
    assert.equal(props.activeVersionId,detail.currentVersionId)
    const version = detail.versions.find(v=>v.id===props.activeVersionId)
    assert.equal(latestVersionTask(data,'chat',detail,version)?.experimentId,detail.id)
    assert.equal(latestVersionTask(data,'other',detail,version),null)
    const drawer = drawerTab => JSON.stringify(render({...props,detail,drawerTab,showComponentsTab:true}))
    assert.match(drawer('versions'),/A · v2/)
    assert.match(drawer('versions'),/B · v1/)
    assert.ok(drawer('components').includes(detail.id+'-'+detail.currentVersionId))
  }
})

test('new and resumed workbench sessions retain the native conversation and release mismatched presets', async () => {
  const {runInNewContext} = await import('node:vm')
  const src = (await fs.readFile(new URL('../../integrations/shusheng-qingnang/client.js', import.meta.url), 'utf8')).replaceAll('\r\n', '\n')
  const start = src.indexOf('function isSessionListReady(')
  const end = src.indexOf('      return {\n        source,', start)
  assert.ok(start >= 0 && end > start)
  const signal = new AbortController().signal
  const references = new Set()
  const sessions = {
    create: async () => 'new',
    refresh: async () => {},
    list: {getSnapshot: () => ({phase:'ready', byId: {existing: {}}})},
    refreshProjections: async () => {},
    scope: () => ({get: () => ({send() {}, cancel() {}})}),
    retain(sessionId, options) {
      assert.equal(options.facets?.conversation, true)
      assert.equal(options.signal, signal)
      return {sessionId, ready: Promise.resolve(), binding: {session: {
        getSnapshot: () => ({openState: 'open'}),
        projections: {faceOf: () => ({getSnapshot: () => 'research'})},
      }}}
    },
  }
  const open = runInNewContext(src.slice(start, end) + ';openPreset', {
    services: new Map([['sessions', sessions]]), publish() {}, snapshot: {available: true},
    generation: 1, disposed: false, references, createdSessionId: id => id, uiText: s => s,
    release: ref => references.delete(ref),
  })
  for (const sessionId of [undefined, 'existing']) {
    const ref = await open({sessionId, cwd: '/synthetic', presetId: 'research', signal})
    assert.equal(ref.sessionId, sessionId ?? 'new')
    assert.ok(references.delete(ref))
  }
  await assert.rejects(open({sessionId: 'existing', presetId: 'other', signal}), {code: 'wrong-preset'})
  assert.equal(references.size, 0)
})
