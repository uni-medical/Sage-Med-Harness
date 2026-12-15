// LOCKED: false
import {cp, mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {delimiter, join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {run} from '../../core/shared/process.js'
import type assert from 'node:assert/strict'
import type {EntryHarness} from './entry-harness.js'
import {integrationTasks} from './entry-integration-task.js'

/** 数据：工厂返回值与真实注册表；算法：核对 SDK 使用的 Agent 公共契约，拒绝仅有自定义 run 的伪兼容句柄。 */
export async function assertNativeAgentHandle(value: any, registry: any, assertion: typeof assert): Promise<void> {
  assertion(value && typeof value.dispose === 'function', 'AgentFactory must return {agent, dispose}')
  const agent = value.agent
  assertion(agent && typeof agent.id === 'string' && agent.id, 'AgentFactory must return a session-backed Agent')
  for (const name of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) assertion.equal(typeof agent[name], 'function', 'AgentFactory is not DSH SDK compatible: missing agent.' + name)
  for (const name of ['ctx', 'options', 'model', 'inbox']) assertion(agent[name] && typeof agent[name] === 'object', 'AgentFactory is not DSH SDK compatible: missing agent.' + name)
  assertion(agent.session && agent.session.id === agent.id && typeof agent.session.append === 'function', 'AgentFactory must own a real session with the Agent identity')
  assertion.equal(registry.get(agent.id)?.id, agent.id, 'AgentFactory must publish the created Agent in the host registry')
  assertion(['idle', 'running'].includes(agent.status), 'AgentFactory must expose a valid lifecycle status')
  assertion(Array.isArray(agent.inbox.nextTurn) && Array.isArray(agent.inbox.nextStep), 'AgentFactory must expose both input queues')
  // 只探测无待处理输入的新空闲句柄。在 maintenance 中提交并取消，避免启动模型或破坏已有任务。
  if (agent.status === 'idle' && !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length) {
    let maintained = false
    const id = 'dsh-med-contract-' + globalThis.crypto.randomUUID()
    const message = {id, role: 'user', content: [{type: 'text', text: 'DSH input contract probe'}], source: {kind: 'user'}}
    await agent.runMaintenance(async () => {
      maintained = true
      try {
        agent.followup(message)
        assertion(agent.inbox.nextTurn.some((m: any) => m.id === id), 'AgentFactory followup must enqueue input with wakeup=true')
        agent.steer({...message, id: id + '-steer'})
        assertion(agent.inbox.nextStep.some((m: any) => m.id === id + '-steer'), 'AgentFactory steer must enqueue step input with wakeup=true')
      } finally {agent.cancel({kind: 'user'})}
    })
    assertion(maintained, 'AgentFactory runMaintenance must execute its callback')
    await agent.whenIdle()
    assertion.equal(agent.status, 'idle', 'AgentFactory cancellation must converge to idle')
    assertion.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0, 'AgentFactory cancel must clear pending inputs')
    // 原生协议：唤醒后即使输入在 step 前被移除，也须打开并结束回合。空回合不请求模型。
    const events: string[] = []
    const stop = agent.ctx.on('session/event', (session: any, event: any) => {if (session.id === agent.id) events.push(event.type)}, {global: true})
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      agent.followup({...message, id: id + '-wake'})
      agent.inbox.remove(id + '-wake')
      await Promise.race([agent.whenIdle(), new Promise((_, reject) => {timer = setTimeout(() => reject(Error('AgentFactory wakeup did not settle an empty turn')), 10000)})])
      assertion(events.includes('turn/start') && events.includes('turn/end'), 'AgentFactory wakeup=true must open and settle a real DSH turn, not only queue input')
    } finally {clearTimeout(timer);agent.cancel({kind: 'user'});stop()}
  }
}

/** 数据：固定插件与原生运行时；算法：独立启动真实 DSH Profile，以实际服务执行机制断言，始终清理临时宿主。 */
export async function probeGeneratedMechanism(directory: string, modules: string, independent?: {path: string; entryId: string; role: string; phase?: 'runtime' | 'integration'; commandPaths?: string[]; type?: 'dsh-plugin' | 'skill' | 'mcp'}, harness?: EntryHarness) {
  const home = await mkdtemp(join(tmpdir(), 'med-mechanism-'))
  try {
    const profile = join(home, 'profiles', 'probe')
    await mkdir(profile, {recursive: true})
    await writeFile(join(profile, 'package.json'), JSON.stringify({name: 'mechanism-probe', private: true, dsh: {profile: {bundles: ['@deepseek-ai/dsh-base']}}}))
    await writeFile(join(profile, 'cordis.patch.yml'), '# LOCKED: false\n- id: session-title-llm\n  disabled: true\n- id: hmr\n  disabled: true\n')
    if (independent?.type === 'skill') await cp(directory, join(home, 'skills', 'installed-entry'), {recursive:true, dereference:false})
    const moduleUrl = (name: string) => pathToFileURL(join(modules, '@deepseek-ai', name, 'lib', 'index.js')).href
    const script = `
      import assert from 'node:assert/strict';
      import {readFileSync} from 'node:fs';
      const {runProfile} = await import(${JSON.stringify(pathToFileURL(join(modules, '@deepseek-ai/dsh/lib/profile-boot.js')).href)});
      const {createLaunchEnvironmentSnapshot} = await import(${JSON.stringify(moduleUrl('dsh-launch-environment'))});
      const app = await runProfile({environment:createLaunchEnvironmentSnapshot([{source:'process',values:process.env}]), profile:'probe', patchFiles:${JSON.stringify(independent?.type === 'skill' ? [] : [independent?.type==='mcp'?directory:join(directory, 'cordis.patch.yml')])}, args:[]});
      let count = 0;
      const hostCalls = [];
      const agentContractFailures = [];
      // tsx preserves names with this helper when the serialized functions run in source tests.
      const __name = (value, name) => Object.defineProperty(value, 'name', {value:name, configurable:true});
      const assertNativeAgentHandle = ${assertNativeAgentHandle.toString()};
      const integrationTasks = ${integrationTasks.toString()};
      // A separate facade preserves frozen service methods while forwarding calls with their real receiver.
      const observe = (target, path = '') => new Proxy(Object.create(target), {get(_facade, key) {
        const value = Reflect.get(target, key, target), label = path ? path + '.' + String(key) : String(key);
        if (typeof value === 'function') return (...args) => {
          hostCalls.push(label);
          const result = Reflect.apply(value, target, args);
          if (label !== 'agents.create' && label !== 'agents.resume') return result;
          return Promise.resolve(result).then(async handle => {
            try {await assertNativeAgentHandle(handle, target, assert);return handle}
            catch (error) {agentContractFailures.push(String(error));if (typeof handle?.dispose === 'function') await Promise.resolve().then(()=>handle.dispose()).catch(()=>{});throw error}
          });
        };
        return value && typeof value === 'object' && !path ? observe(value, label) : value;
      }});
      // 经 Proxy 转发的 assert.ok 无消息时，Node 只能显示 Reflect.apply(...)。补充检查文件中实际失败的断言源码行，供修复诊断。
      const annotate = (error) => {
        try {
          if (!error || error.code !== 'ERR_ASSERTION' || error.dshMedAnnotated) return error;
          error.dshMedAnnotated = true;
          for (const line of String(error.stack || '').split('\\n')) {
            if (line.includes('[eval') || line.includes('node:')) continue;
            const m = /(file:[^\\s)]+?):(\\d+):(\\d+)/.exec(line);
            if (!m) continue;
            const source = readFileSync(new URL(m[1]), 'utf8').split('\\n')[Number(m[2]) - 1];
            if (source !== undefined) {
              const note = '\\n    failing check line ' + m[2] + ': ' + source.trim().slice(0, 300);
              error.message += note;
              if (typeof error.stack === 'string') error.stack = error.stack.replace(/\\n    at /, note + '\\n    at ');
            }
            break;
          }
        } catch {}
        return error;
      };
      const guarded = (fn, self, args) => {
        count++;
        try {
          const out = Reflect.apply(fn, self, args);
          return out && typeof out.then === 'function' ? out.catch(error => {throw annotate(error)}) : out;
        } catch (error) {throw annotate(error)}
      };
      const check = new Proxy(assert, {apply(target,self,args){return guarded(target,self,args)},get(target,key){const value=Reflect.get(target,key);return typeof value==='function'? (...args)=>guarded(value,target,args):value}});
      let exitCode = 0;
      try {
        ${harness?.replaces?.includes('@deepseek-ai/dsh-agent-loop') ? `
        // SDK 只传原生创建选项。不能靠独立检查注入非标准函数才能创建替换工厂。
        let startup;
        try {
          startup = await observe(app.ctx).agents.create({sessionId:globalThis.crypto.randomUUID(),meta:{cwd:process.cwd()}});
        } catch(error) {throw new Error('AgentFactory native SDK startup failed: ' + String(error), {cause:error})}
        finally {if (startup) await startup.dispose()}
        ` : ''}
        const tests = await import(${JSON.stringify(pathToFileURL(independent?.path ?? join(directory, 'tests.mjs')).href)});
        const phase = ${JSON.stringify(independent?.phase ?? 'runtime')};
        const method = phase === 'integration' ? 'integrationCheck' : 'runtimeCheck';
        assert.equal(typeof tests[method], 'function', 'independent checks must export ' + method + '(ctx, assert, helpers)');
        const tasks = integrationTasks(app.ctx, (await import(${JSON.stringify(moduleUrl('dsh-llm'))})).LlmAdapter, assert);
        const replayIds = new Set();
        const stopReplay = phase === 'integration' ? app.ctx.on('session/event', (session,event) => {if(event.type === 'request/header')replayIds.add(session.id)}, {global:true}) : undefined;
        await tests[method](${independent ? 'observe(app.ctx)' : 'app.ctx'}, check, {...${JSON.stringify(independent ? {entryId: independent.entryId, role: independent.role} : {})}, ...(phase === 'integration' ? {runTask: tasks.runTask} : {})});
        stopReplay?.();
        // runTask uses the real host directly. A completed turn is observable even for checks using only this helper.
        if (phase === 'integration' && tasks.completed.length > 0) hostCalls.push('runTask');
        assert(count > 0, 'runtimeCheck must assert actual mechanism behavior');
        assert.equal(agentContractFailures.length, 0, 'DSH AgentFactory contract violations: ' + agentContractFailures.join('; '));
        ${independent ? "assert(hostCalls.length > 0, 'independent runtimeCheck must call real DSH host services, not only mocks');" : ''}
        let sessionReplay;
        if (phase === 'integration') {
          assert(tasks.completed.length > 0, 'integrationCheck must complete a real Agent task using runTask');
          assert.equal(tasks.failures.length, 0, 'integration task failures cannot be swallowed: ' + tasks.failures.join('; '));
          assert(replayIds.size > 0, 'integration model turns must have native request headers');
          const {validateStoredEvents} = await import(${JSON.stringify(moduleUrl('dsh-session-persistence'))});
          let replayedEvents = 0;
          for (const id of replayIds) {
            const snapshot = await app.ctx.sessionQuery.readSession(id);
            const decoded = JSON.parse(JSON.stringify(snapshot.events));
            assert.deepEqual(decoded, snapshot.events, 'integration session events must round-trip losslessly through JSON');
            replayedEvents += validateStoredEvents(snapshot.session, decoded).length;
          }
          sessionReplay = {validated:true,sessions:replayIds.size,events:replayedEvents};
        }
        console.log('DSH_MED_PROBE:'+JSON.stringify({toolNames:[], runtimeAssertions:count, nativeProfile:true, hotReload:!!app.ctx.reflect.get('hmr'), phase, ...( ${Boolean(independent)} ? {hostCalls:[...new Set(hostCalls)]} : {}), ...(phase === 'integration' ? {tasks:tasks.completed, modelMode:'deterministic-adapter', sessionReplay} : {})}));
      } catch(error) {exitCode=1; process.exitCode=1; console.error(error)}
      finally {await app.shutdown.shutdown(exitCode)}
    `
    const electronNode = process.env.ELECTRON_RUN_AS_NODE === '1' || 'electron' in process.versions ? {ELECTRON_RUN_AS_NODE: '1'} : {}
    return await run([process.execPath, '--input-type=module', '-e', script], {cwd: home, env: {PATH: [...independent?.commandPaths ?? [], process.env.PATH].filter(Boolean).join(delimiter), LANG: 'C.UTF-8', DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', ...electronNode}, timeoutMs: 120000, maxOutputBytes: 2 * 1024 * 1024})
  } finally {await rm(home, {recursive: true, force: true})}
}
