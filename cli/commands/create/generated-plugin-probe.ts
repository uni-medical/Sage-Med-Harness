// LOCKED: false
import {cp, mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {delimiter, isAbsolute, join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {globalDshEntry, run} from '../../core/shared/process.js'
import assert from 'node:assert/strict'
import type {EntryHarness} from './entry-harness.js'
import {integrationTasks} from './entry-integration-task.js'
import {parseUnambiguousJson} from '../metaharness/manifest.js'
import {syntheticSessionEvent} from './paper2plugin/tool-contract.js'

// A failed asynchronous handle check can be caught by the caller (e.g. a
// negative test). Resolve the direct check frame before crossing the await.
// Retain only coordinates, never the file URL, arguments or session id.
export function checkFrame(stack:unknown,checkUrl:string) {
  if(typeof stack!=='string' || !checkUrl.startsWith('file:'))return
  for(const line of stack.split('\n')){
    if(!line.trimStart().startsWith('at '))continue
    const frame=/(?:^|\s|\()(file:[^\s]+):([1-9]\d{0,8}):([1-9]\d{0,8})\)?$/.exec(line)
    if(frame?.[1]===checkUrl)return {line:Number(frame[2]),column:Number(frame[3])}
  }
}

// Runs inside the probe. Report positions in the public schema, never
// keys or values. Failed lookups and ambiguous calls have no diagnostic.
export function missingToolArguments(
  request:{calls?:{id?:unknown;name?:unknown;arguments?:unknown}[]}|undefined,
  callId:unknown,
  required:(tool:string)=>unknown,
  parse:(text:string)=>unknown,
):number[] {
  try {
    if(typeof callId!=='string'||!callId||!Array.isArray(request?.calls))return []
    const calls=request.calls.filter(call=>call?.id===callId)
    const [call]=calls
    if(calls.length!==1 || typeof call?.name!=='string' || !call.name ||
      typeof call.arguments!=='string'||call.arguments.length>256*1024)return []
    const input=parse(call.arguments)
    if(!input || typeof input!=='object'||Array.isArray(input))return []
    const keys=required(call.name)
    if(!Array.isArray(keys)||keys.length>1024||!keys.every(k=>typeof k==='string')||
      new Set(keys).size!==keys.length)return []
    const positions:number[]=[]
    for(const [index,key] of keys.entries()){
      if(!Object.hasOwn(input,key))positions.push(index+1)
      if(positions.length===8)break
    }
    return positions
  } catch {return []}
}

/** A named Profile needs a compatible local SDK even when no model is configured. */
export async function probeRuntime(cwd: string) {
  const {loadOptionalSettings} = await import('../metaharness/settings.js')
  const configured = await loadOptionalSettings()
  if (configured !== undefined) return {runtime: configured.runtime}
  const entry = process.env.DSH_FORGE_DSH_ENTRY ?? await globalDshEntry(cwd).catch(cause => {
    throw new Error('Installation checks require a local DSH CLI and SDK. Configure sagemed-cli metaharness setup or set DSH_FORGE_DSH_ENTRY to the installed @deepseek-ai/dsh/lib/bin.js.', {cause})
  })
  const runtime = resolve(entry, '../../../../..')
  assert(isAbsolute(entry) && resolve(entry) === join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    'DSH_FORGE_DSH_ENTRY must identify the installed @deepseek-ai/dsh/lib/bin.js')
  return {runtime}
}
/** 数据：工厂返回值与真实注册表；算法：核对 SDK 使用的 Agent 公共契约，拒绝仅有自定义 run 的伪兼容句柄。 */
export async function assertNativeAgentHandle(value: any, registry: any, assertion: typeof assert): Promise<void> {
  assertion(value && typeof value.dispose === 'function', 'AgentFactory must return {agent, dispose}')
  const agent = value.agent
  assertion(agent && typeof agent.id === 'string' && agent.id, 'AgentFactory must return a session-backed Agent with a non-empty string id')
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
    const profileManifest=JSON.stringify({name:'mechanism-probe',private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base']}}})
    const profilePatch='# LOCKED: false\n- id: session-title-llm\n  disabled: true\n- id: hmr\n  disabled: true\n'
    await writeFile(join(profile,'package.json'),profileManifest)
    await writeFile(join(profile,'cordis.patch.yml'),profilePatch)
    if (independent?.type === 'skill') await cp(directory, join(home, 'skills', 'installed-entry'), {recursive:true, dereference:false})
    const moduleUrl = (name: string) => pathToFileURL(join(modules, '@deepseek-ai', name, 'lib', 'index.js')).href
    const checkUrl = pathToFileURL(independent?.path ?? join(directory, 'tests.mjs')).href
    // Both paths boot the same local SDK and deterministic task adapter.
    // The comparison process has its own DSH home and no component patch.
    const hostPrelude=`
      import assert from 'node:assert/strict';
      import {readFileSync} from 'node:fs';
      const {runProfile}=await import(${JSON.stringify(pathToFileURL(join(modules,'@deepseek-ai/dsh/lib/profile-boot.js')).href)});
      const {createLaunchEnvironmentSnapshot}=await import(${JSON.stringify(moduleUrl('dsh-launch-environment'))});
      const {LlmAdapter}=await import(${JSON.stringify(moduleUrl('dsh-llm'))});
      const boot=patchFiles=>runProfile({environment:createLaunchEnvironmentSnapshot([{source:'process',values:process.env}]),profile:'probe',patchFiles,args:[]});
      const __name=(value,name)=>Object.defineProperty(value,'name',{value:name,configurable:true});
      const integrationTasks=${integrationTasks.toString()};
      const parseResult=${parseUnambiguousJson.toString()};
      async function replayEvents(ctx,ids) {
        const {validateStoredEvents}=await import(${JSON.stringify(moduleUrl('dsh-session-persistence'))});
        let events=0;
        for(const id of ids){
          const snapshot=await ctx.sessionQuery.readSession(id);
          const decoded=JSON.parse(JSON.stringify(snapshot.events));
          assert.deepEqual(decoded,snapshot.events,'integration session events must round-trip losslessly through JSON');
          events+=validateStoredEvents(snapshot.session,decoded).length;
        }
        return {validated:true,sessions:ids.size,events};
      }
    `;
    const baselineScript=`${hostPrelude}
      const options=JSON.parse(readFileSync(0,'utf8'));
      const app=await boot([]);
      let exitCode=0;
      try{
        const tasks=integrationTasks(app.ctx,LlmAdapter,assert,parseResult);
        const result=await tasks.runTask(options);
        assert.equal(tasks.completed.length,1);
        assert.equal(tasks.failures.length,0);
        const task=tasks.completed[0];
        const replay=await replayEvents(app.ctx,new Set([task.sessionId]));
        console.log('DSH_MED_BASELINE:'+JSON.stringify({result,task,sessionReplay:replay}));
      }catch(error){exitCode=1;process.exitCode=1;console.error(error)}
      finally{await app.shutdown.shutdown(exitCode)}
    `;
    const baselineRunner=join(home,'baseline-runner.mjs')
    const baselineAvailable=independent?.phase==='integration'&&independent.type!=='skill'&&independent.type!=='mcp'
    if(baselineAvailable)await writeFile(baselineRunner,baselineScript)
    const script = `${hostPrelude}
      const app=await boot(${JSON.stringify(independent?.type === 'skill' ? [] : [independent?.type==='mcp'?directory:join(directory,'cordis.patch.yml')])});
      const checkUrl = ${JSON.stringify(checkUrl)};
      let count = 0;
      let lastToolFailure;
      // Keep only the latest error, never arguments, rendered content or successful values.
      const missingToolArguments = ${missingToolArguments.toString()};
      function noteBatch(batch, tools, request) {
        const hit = batch.results.find(item => item.result.isError);
        const failure = hit?.result.error;
        lastToolFailure = failure && String(failure.info?.code ?? 'tool error').slice(0,64) + ': ' +
          String(failure.message).split(/\\r?\\n/,1)[0].replace(/(?:sk-|gh[pousr]_|github_pat_)[a-z0-9_-]+|bearer\\s+\\S+/gi, '[redacted]').slice(0,240);
        if(failure?.info?.code==='INVALID_TOOL_OUTPUT'||failure?.info?.code==='INVALID_ARGS'){
          const positions=missingToolArguments(request, hit.callId, name =>
            tools.executable(name, request.agent, request.toolSet)?.parameters?.required, parseResult);
          if(positions.length)lastToolFailure+=' [missing top-level parameters.required positions (1-based): '+positions.join(',')+']';
        }
        return batch;
      }
      const hostCalls = [];
      const agentContractFailures = [];
      const checkFrame = ${checkFrame.toString()};
      const agentErrors = new WeakMap();
      function agentCall(label) {
        let site;
        try {site=checkFrame(new Error().stack,checkUrl)} catch {}
        const position=label+(site?' at check line '+site.line+', column '+site.column:'');
        const options=label==='agents.resume'?'resumeSessionId for a persisted session':'sessionId for a new session';
        return {position,reject(error){
          if(error instanceof Error)agentErrors.set(error,position+' (check '+options+')');
          throw error;
        }};
      }
      let syntheticEvent = false;
      const assertNativeAgentHandle = ${assertNativeAgentHandle.toString()};
      const baselineTasks=[],baselineFailures=[];
      async function runBaselineTask(options) {
        const {mkdtemp,mkdir,writeFile,rm}=await import('node:fs/promises');
        const {join}=await import('node:path');
        const {execFile}=await import('node:child_process');
        let home;
        try{
          assert(options&&typeof options==='object'&&!Array.isArray(options)&&
            Object.keys(options).every(key=>['prompt','responses'].includes(key)),
            'runBaselineTask accepts {prompt,responses} only; provide the same harmless task input without component-specific callbacks');
          const input=JSON.stringify(options);
          assert(Buffer.byteLength(input)<=256*1024,'baseline task input exceeds 256 KiB');
          home=await mkdtemp(join(process.cwd(),'baseline-'));
          const profile=join(home,'profiles','probe');
          await mkdir(profile,{recursive:true});
          await writeFile(join(profile,'package.json'),${JSON.stringify(profileManifest)});
          await writeFile(join(profile,'cordis.patch.yml'),${JSON.stringify(profilePatch)});
          const stdout=await new Promise((resolve,reject)=>{
            const child=execFile(process.execPath,[${JSON.stringify(baselineRunner)}],
              {cwd:home,env:{...process.env,DSH_HOME:home},timeout:60000,maxBuffer:2*1024*1024,windowsHide:true},
              (error,stdout,stderr)=>{
                if(error){
                  const actual=stderr.split('\\n').findLast(line=>line.startsWith('DSH_MED_TASK_FAILURE:')) ??
                    stderr.split('\\n').find(line=>/Error:|AssertionError/.test(line));
                  reject(new Error('disabled-profile task failed'+(actual?': '+actual.slice(0,800):' (exit '+String(error.code??error.signal)+')')));
                }else resolve(stdout);
              });
            child.stdin.on('error',()=>{});
            child.stdin.end(input);
          });
          const markers=stdout.split('\\n').filter(line=>line.startsWith('DSH_MED_BASELINE:'));
          assert.equal(markers.length,1,'missing unique disabled-profile observation');
          const {result,task,sessionReplay}=JSON.parse(markers[0].slice('DSH_MED_BASELINE:'.length));
          assert(task.sessionId&&task.modelRequests>0&&task.eventTypes.includes('turn/start')&&task.eventTypes.includes('turn/end')&&
            sessionReplay.validated===true&&sessionReplay.sessions===1&&sessionReplay.events>0,'incomplete disabled-profile task');
          baselineTasks.push({...task,sessionReplay});
          return result;
        }catch(error){baselineFailures.push(String(error));throw error}
        finally{if(home)await rm(home,{recursive:true,force:true})}
      }
      // A separate facade preserves frozen service methods while forwarding calls with their real receiver.
      const observe = (target, path = '', onlyTools = false) => new Proxy(Object.create(target), {get(_facade, key) {
        const value = Reflect.get(target, key, target), label = path ? path + '.' + String(key) : String(key);
        if (label === 'emit' && typeof value === 'function') return (...args) => {
          if (args[0] === 'session/event') {
            syntheticEvent = true;
            throw new Error(${JSON.stringify(syntheticSessionEvent)});
          }
          if (!onlyTools) hostCalls.push(label);
          return Reflect.apply(value, target, args);
        };
        if (onlyTools && label !== 'tools' && label !== 'tools.execute') return typeof value === 'function' ? value.bind(target) : value;
        if (typeof value === 'function') return (...args) => {
          hostCalls.push(label);
          const call=label==='agents.create' || label==='agents.resume' ? agentCall(label) : undefined;
          let result;
          try {result=Reflect.apply(value, target, args)}
          catch(error) {if(call)call.reject(error);throw error}
          if (label === 'tools.execute') return Promise.resolve(result).then(batch => noteBatch(batch, target, args[0]));
          if (!call) return result;
          return Promise.resolve(result).then(async handle => {
            try {await assertNativeAgentHandle(handle, target, assert);return handle}
            catch (error) {
              agentContractFailures.push(call.position+': '+String(error));
              if (typeof handle?.dispose === 'function') await Promise.resolve().then(()=>handle.dispose()).catch(()=>{});
              call.reject(error);
            }
          },call.reject);
        };
        return value && typeof value === 'object' && !path ? observe(value, label, onlyTools) : value;
      }});
      // 经 Proxy 转发的 assert.ok 无消息时，Node 只能显示 Reflect.apply(...)。补充检查文件中实际失败的断言源码行，供修复诊断。
      const annotate = (error) => {
        try {
          if (!(error instanceof Error) || error.dshMedAnnotated) return error;
          error.dshMedAnnotated = true;
          const frame=checkFrame(error.stack,checkUrl);
          if (frame) {
            const source = readFileSync(new URL(checkUrl), 'utf8').split('\\n')[frame.line - 1];
            if (source !== undefined) {
              const note = '\\n    failing check line ' + frame.line + ': ' + source.trim().slice(0, 300);
              error.message += note;
              if (typeof error.stack === 'string') error.stack = error.stack.replace(/\\n    at /, note + '\\n    at ');
            }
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
        const tests = await import(checkUrl);
        const phase = ${JSON.stringify(independent?.phase ?? 'runtime')};
        const method = phase === 'integration' ? 'integrationCheck' : 'runtimeCheck';
        assert.equal(typeof tests[method], 'function', 'independent checks must export ' + method + '(ctx, assert, helpers)');
        const tasks = integrationTasks(app.ctx,LlmAdapter,assert,parseResult);
        const replayIds = new Set();
        const stopReplay = phase === 'integration' ? app.ctx.on('session/event', (session,event) => {if(event.type === 'request/header')replayIds.add(session.id)}, {global:true}) : undefined;
        try {
          await tests[method](observe(app.ctx, '', ${!independent}), check, {...${JSON.stringify(independent ? {entryId: independent.entryId, role: independent.role} : {})}, ...(phase === 'integration' ? {runTask:tasks.runTask,${baselineAvailable?'runBaselineTask':''}} : {})});
        } catch (error) {
          const progress=tasks.afterTasks();
          if(progress) console.error('DSH_MED_AFTER_TASK:'+JSON.stringify(progress));
          throw error;
        } finally {stopReplay?.()}
        assert(!syntheticEvent, ${JSON.stringify(syntheticSessionEvent)});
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
          assert.equal(baselineFailures.length,0,'disabled-profile task failures cannot be swallowed: '+baselineFailures.join('; '));
          sessionReplay=await replayEvents(app.ctx,replayIds);
        }
        console.log('DSH_MED_PROBE:'+JSON.stringify({toolNames:[], runtimeAssertions:count, nativeProfile:true, hotReload:!!app.ctx.reflect.get('hmr'), phase, ...( ${Boolean(independent)} ? {hostCalls:[...new Set(hostCalls)]} : {}), ...(phase === 'integration' ? {tasks:tasks.completed, modelMode:'deterministic-adapter',sessionReplay,...(baselineTasks.length?{baselineTasks}:{})} : {})}));
      } catch(error) {
        exitCode=1; process.exitCode=1;
        if (agentErrors.has(error)) console.error(agentErrors.get(error));
        if (lastToolFailure) console.error('Latest ctx.tools.execute returned isError=true (may be expected by a negative test): ' + lastToolFailure);
        console.error(annotate(error));
      }
      finally {await app.shutdown.shutdown(exitCode)}
    `
    const electronNode = process.env.ELECTRON_RUN_AS_NODE === '1' || 'electron' in process.versions ? {ELECTRON_RUN_AS_NODE: '1'} : {}
    const runner=join(home,'probe.mjs')
    await writeFile(runner,script)
    return await run([process.execPath,runner], {cwd: home, env: {PATH: [...independent?.commandPaths ?? [], process.env.PATH].filter(Boolean).join(delimiter), LANG: 'C.UTF-8', DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', ...electronNode}, timeoutMs: 120000, maxOutputBytes: 2 * 1024 * 1024})
  } finally {await rm(home, {recursive: true, force: true})}
}
