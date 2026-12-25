// LOCKED: false
import type assert from 'node:assert/strict'

/** 数据：真实 DSH 上下文与独立验收；算法：以确定性模型响应驱动真实 Agent 回合，保存请求和事件，不伪装真实模型实验。 */
export function integrationTasks(ctx: any, Adapter: any, assertion: typeof assert,parseResult?:(source:string)=>unknown) {
  const completed: Array<{sessionId: string; modelRequests: number; eventTypes: string[]}> = []
  const failures: string[] = []
  let issued=0, released=0, tasksWithReentry=0, tasksWithLateQueue=0
  type TaskBoundary={
    queuedAfterEnd?:number;blockUserMessages?:number;dispatchesWithoutCall?:number
    stepEnds?:number;blockAssistantMessages?:number
    matchedToolResults?:number;blockToolResults?:number;textToolResults?:number;toolErrors?:number
  }
  let lastBoundary:TaskBoundary|undefined
  type DispatchCode='UNKNOWN_TOOL'|'INVALID_ARGS'|'INVALID_TOOL_OUTPUT'|'TOOL_ACTIVATION_FAILED'
  type DispatchCounts={dispatches:number;dispatchErrors:number;dispatchErrorCodes?:Partial<Record<DispatchCode,number>>}
  let lastDispatch:DispatchCounts|undefined
  let lastInput:{initialRequest:number;lastUserIsRuntimeContext?:true}|undefined
  type ResultBinding={response:number;call:number;field:string}
  type ToolCall={tool:string;arguments:Record<string,unknown>;resultBindings?:Record<string,ResultBinding>}
  const runTask = async (options: {
    prompt: string
    responses: Array<string | ToolCall | {tools:ToolCall[]}>
    before?: (agent: any, context:{probeTool?:string}) => unknown
    after?: (agent: any, result: {requests: any[]; events: any[]; initialMessageId: string;probeTool?:string}) => unknown
  }) => {
    assertion(options && typeof options.prompt === 'string' && options.prompt.trim(), 'integration task needs a real input')
    assertion(Array.isArray(options.responses) && options.responses.length > 0 && options.responses.length <= 256, 'provide 1..256 deterministic model responses')
    const responses=Array.from(options.responses,(response,index):string|ToolCall[]=>{
      if(typeof response==='string')return response
      const value=response&&typeof response==='object'&&!Array.isArray(response)?response:undefined
      const message='deterministic response '+(index+1)+
        ' must be a plain string, {tool: nonempty string, arguments: object}, or {tools: [tool calls]} with 1..256 calls; {text: ...} is not supported'
      assertion(value,message)
      let calls:unknown[]=[value]
      if('tools' in value){
        assertion(Object.keys(value).length===1&&Array.isArray(value.tools),message)
        calls=value.tools
      }
      assertion(calls.length>0&&calls.length<=256,message)
      return Array.from(calls,(call,position)=>{
        const row=call&&typeof call==='object'&&!Array.isArray(call)?call as Record<string,unknown>:undefined
        assertion(row&&typeof row.tool==='string'&&row.tool.trim()&&row.arguments&&typeof row.arguments==='object'&&!Array.isArray(row.arguments),
          message+'; invalid call '+(position+1))
        const args=row.arguments as Record<string,unknown>
        if(!Object.hasOwn(row,'resultBindings'))return {tool:row.tool,arguments:args}
        const bind=row.resultBindings
        const label='invalid resultBindings in response '+(index+1)+', call '+(position+1)
        assertion(parseResult&&Object.keys(row).sort().join(',')==='arguments,resultBindings,tool'&&
          !('toJSON' in args)&&bind&&typeof bind==='object'&&!Array.isArray(bind)&&
          Object.keys(bind).length>0&&Object.keys(bind).length<=16,label)
        // Snapshot the literal part before running any hooks. A later change
        // to the caller's arguments must not supply or shadow a bound field.
        let literal:Record<string,unknown>
        try{literal=JSON.parse(JSON.stringify(args))}catch{assertion.fail(label)}
        // Bind an explicit identifier returned by an earlier call, never a
        // tool name, command, path, arbitrary text, expected value or policy.
        const identifier=(name:unknown)=>typeof name==='string'&&
          /^(?:id|[a-zA-Z][a-zA-Z0-9_]{0,60}(?:Id|ID|_id))$/.test(name)
        const resultBindings:Record<string,ResultBinding>=Object.create(null)
        for(const [key,source] of Object.entries(bind)){
          assertion(identifier(key)&&!Object.hasOwn(args,key)&&!Object.hasOwn(literal,key)&&source&&typeof source==='object'&&
            !Array.isArray(source)&&Object.keys(source).sort().join(',')==='call,field,response',label)
          const {response,call,field}=source as ResultBinding
          assertion(Number.isSafeInteger(response)&&response>0&&response<=index&&Number.isSafeInteger(call)&&
            call>0&&identifier(field),label)
          const previous=options.responses[response-1]
          assertion(previous&&typeof previous==='object'&&call<=('tools' in previous?previous.tools.length:1),label)
          resultBindings[key]={response,call,field}
        }
        return {tool:row.tool,arguments:literal,resultBindings}
      })
    })
    const provider = 'entry-check-' + globalThis.crypto.randomUUID(), requests: any[] = [], events: any[] = []
    // Mechanism checks may require a real tool result even if the component
    // itself registers no tools. The alias is resolved only in this adapter.
    // The actual registered tool performs a bounded, deterministic operation.
    const probeAlias='__med_probe__'
    const probeTool=responses.some(r=>typeof r!=='string' && r.some(call=>call.tool===probeAlias))?
      'med_check_probe_'+globalThis.crypto.randomUUID().replaceAll('-',''):undefined
    const callsByResponse=new Map<number,Array<{id:string;name:string}>>()
    let bindingFailure:string|undefined
    const fromResult=(binding:ResultBinding)=>{
      const {response,call,field}=binding
      const source=callsByResponse.get(response)?.[call-1]
      const label='resultBindings requires one successful tool result for response '+response+', call '+call+', field '+field
      assertion(source,label)
      const calls=events.filter(e=>e.type==='tool/call'&&e.data?.callId===source.id)
      const matches=events.filter(e=>e.type==='tool/result'&&e.data?.message?.toolCallId===source.id)
      assertion(calls.length===1&&calls[0].data.name===source.name&&matches.length===1&&
        events.indexOf(matches[0])>events.indexOf(calls[0]),label)
      const message=matches[0].data.message
      assertion(message.role==='tool'&&message.isError===false&&message.source?.kind==='tool'&&message.source.callId===source.id&&
        Array.isArray(message.content)&&message.content.length===1&&message.content[0]?.type==='text',label)
      const text=message.content[0].text
      assertion(typeof text==='string'&&text.length<=65536,label)
      let payload:unknown
      try{payload=parseResult!(text)}catch{assertion.fail(label+' (invalid JSON)')}
      assertion(payload&&typeof payload==='object'&&!Array.isArray(payload)&&Object.hasOwn(payload,field),label)
      const value=(payload as Record<string,unknown>)[field]
      assertion(typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value)||
        typeof value==='number'&&Number.isSafeInteger(value)&&value>=0,label+' (invalid identifier)')
      return value
    }
    let beforeRequests=0, firstUnanswered:number|undefined
    let inputOrder:typeof lastInput
    let initialMessageId:string|undefined,seenInput=false
    // The first unanswered request may itself carry the initial input.
    // Observe it at dispatch without recording a request that did not run.
    const locateInput=(messages:any[],ordinal:number)=>{
      if(seenInput||initialMessageId===undefined||!Array.isArray(messages))return
      const matches=messages.filter(m=>m?.id===initialMessageId)
      if(!matches.length)return
      seenInput=true
      const input=matches[0]
      if(matches.length!==1||input?.role!=='user'||input.source?.kind!=='user')return
      const later=messages.slice(messages.indexOf(input)+1).filter(m=>m?.role==='user')
      const context=later.length>0&&later.every(m=>m.source?.kind==='runtime-context')
      if(ordinal>1||context)
        inputOrder={initialRequest:ordinal,...(context?{lastUserIsRuntimeContext:true as const}:{})}
    }
    const adapter = new class extends Adapter {
      async *stream(request: any) {
        assertion(!request.signal?.aborted, 'integration model request was aborted')
        if(phase==='run'&&firstUnanswered===undefined)locateInput(request.messages,requests.length+1)
        const response = responses[requests.length]
        if (response===undefined) {
          firstUnanswered??=requests.length+1
          // Do not copy model messages or tool arguments into the failure.
          assertion.fail('integration task exceeded its declared response sequence at request '+firstUnanswered+
            ' (declared '+options.responses.length+'). Check additional turns from before, followups and tool results.')
        }
        requests.push(JSON.parse(JSON.stringify({messages: request.messages, tools: request.tools ?? []})))
        if (typeof response === 'string') {
          yield {type: 'block-start', index: 0, blockType: 'text'}
          yield {type: 'text-delta', index: 0, text: response}
          yield {type: 'block-end', index: 0, block: {type: 'text', text: response}}
          yield {type: 'finish', reason: {kind: 'stop'}}
        } else {
          // Resolve the whole batch before yielding the first call. A
          // missing result must not leave a partially executed next step.
          const resolved=response.map(call=>{
            if(!call.resultBindings)return JSON.stringify(call.arguments)
            try{
              const args={...call.arguments}
              for(const [key,source] of Object.entries(call.resultBindings)){
                assertion(!Object.hasOwn(args,key),'resultBindings cannot replace a supplied argument')
                args[key]=fromResult(source)
              }
              return JSON.stringify(args)
            }catch(error){
              bindingFailure=String(error).slice(0,220)
              throw error
            }
          })
          const issuedCalls:Array<{id:string;name:string}>=[]
          callsByResponse.set(requests.length,issuedCalls)
          for(const [index,call] of response.entries()){
            const id=globalThis.crypto.randomUUID(),args=resolved[index]!
            const name=call.tool===probeAlias?probeTool!:call.tool
            issuedCalls.push({id,name})
            yield {type:'block-start',index,blockType:'tool-call'}
            yield {type:'tool-call-delta',index,id,name,argumentsDelta:args}
            yield {type:'block-end',index,block:{type:'tool-call',id,name,arguments:args}}
          }
          yield {type: 'finish', reason: {kind: 'tool-calls'}}
        }
      }
    }()
    const registration = ctx.llm.registerAdapter([provider], adapter)
    let handle: any, stop: (() => void) | undefined, disposeProbe:(()=>void)|undefined, timer: ReturnType<typeof setTimeout> | undefined
    let unwatch: (()=>void)|undefined,stopDispatch:(()=>void)|undefined,sessionReentry=false
    let dispatches=0,dispatchErrors=0
    const codes:Partial<Record<DispatchCode,number>>={}
    const serviceSummary=():DispatchCounts|undefined=>dispatches?{dispatches,dispatchErrors,
      ...(Object.keys(codes).length?{dispatchErrorCodes:{...codes}}:{})}:undefined
    const serviceCalls:string[]=[]
    let boundary:TaskBoundary|undefined
    issued++
    let phase: 'create'|'before'|'run'|'completion'|'after'='create'
    // Identify a call only when both sides are unique and in order in this
    // session. Never copy IDs, names, arguments or returned data into samples.
    const toolSnapshot=()=>{
      const calls=new Map<string,{ordinal:number;index:number}|null>()
      const seen=new Set<string>(),duplicates=new Set<string>()
      const results:{index:number;message:any}[]=[]
      let callCount=0
      for(const [index,event] of events.entries()){
        if(event.type==='tool/call'){
          callCount++
          const id=event.data?.callId
          if(typeof id==='string'&&id)calls.set(id,calls.has(id)?null:{ordinal:callCount,index})
        }
        if(event.type==='tool/result'){
          const message=event.data?.message,id=message?.toolCallId
          if(seen.has(id))duplicates.add(id)
          if(typeof id==='string'&&id)seen.add(id)
          results.push({index,message})
        }
      }
      let matchedToolResults=0,blockToolResults=0,textToolResults=0,toolErrors=0
      const toolResults=[]
      for(const [i,{index,message}] of results.entries()){
        const id=message?.toolCallId,source=calls.get(id)
        const call=source&&source.index<index&&!duplicates.has(id)?source.ordinal:null
        if(call!==null)matchedToolResults++
        const content=message?.content
        const format=Array.isArray(content)?'blocks':typeof content==='string'?'text':'other'
        if(format==='blocks')blockToolResults++
        if(format==='text')textToolResults++
        if(message?.isError===true)toolErrors++
        if(!bindingFailure&&i>=results.length-3)toolResults.push({ordinal:i+1,call,format,
          isError:typeof message?.isError==='boolean'?message.isError:null,
          ...(Array.isArray(content)?{textBlocks:content.filter(b=>b?.type==='text'&&typeof b.text==='string').length}:{})})
      }
      const toolCalls=bindingFailure?[]:Array.from({length:Math.min(3,callCount)},(_,i)=>({ordinal:Math.max(0,callCount-3)+i+1}))
      return {calls:callCount,results:results.length,toolErrors,
        counts:results.length?{matchedToolResults,blockToolResults,textToolResults,toolErrors}:{},
        samples:{toolCalls,toolResults}}
    }
    // The check receives mutable arrays. Measure the host before exposing
    // them and use the same snapshot if the after hook itself throws.
    const observe=()=>{
      const eventTypes=events.map(e=>e.type)
      const ended=events.filter(e=>e.type==='turn/end')
      const kind=ended.at(-1)?.data?.reason?.kind
      const tools=toolSnapshot()
      return {modelRequests:requests.length,eventTypes,dispatch:serviceSummary(),samples:tools.samples,counts:tools.counts,
        progress:{declaredResponses:responses.length,...boundary,...inputOrder,
          ...(sessionReentry?{sessionReentry:true}:{}),
          ...(firstUnanswered===undefined?{}:{firstUnanswered,beforeRequests:phase==='before'?requests.length:beforeRequests}),
          startedTurns:eventTypes.filter(t=>t==='turn/start').length,endedTurns:ended.length,
          lastEnd:typeof kind==='string' && /^[a-z][a-z0-9_-]{0,39}$/i.test(kind)?kind:null,
          calls:tools.calls,results:tools.results,toolErrors:tools.toolErrors,...tools.counts}}
    }
    let measured:ReturnType<typeof observe>|undefined
    try {
      if(probeTool)disposeProbe=ctx.tools.register({name:probeTool,description:'Synthetic observation for this independent mechanism check',
        parameters:{type:'object',properties:{value:{type:'string',maxLength:4096},fail:{type:'boolean'}},required:['value'],additionalProperties:false},
        output:{schema:{type:'object',properties:{observation:{type:'string'}},required:['observation'],additionalProperties:false},
          render:(_args:unknown,value:unknown)=>[{type:'text',text:JSON.stringify(value)}]},
        execute:(args:{value:string;fail?:boolean})=>{
          assertion(typeof args.value==='string' && args.value.length<=4096 && (args.fail===undefined||typeof args.fail==='boolean'),
            'invalid deterministic observation')
          if(args.fail)throw Error('deterministic observation failure')
          return {observation:args.value}
        }})
      handle = await ctx.agents.create({sessionId: globalThis.crypto.randomUUID(), meta: {cwd: process.cwd()}, agentOptions: {provider, model: 'deterministic-integration', maxTokens: 1024}})
      stop = ctx.on('session/event', (session: any, event: any) => {if (session.id === handle.agent.id) events.push(JSON.parse(JSON.stringify(event)))}, {global: true})
      // The session store contains listener exceptions and continues the
      // turn. Observe only its exact warning for this task. Never serialize
      // log messages, listener payloads or the session identifier here.
      const sessionId=handle.agent.id
      // Nested dispatch may finish without a separate session log entry.
      // Keep only the counts. These are neither additional model calls
      // nor evidence that a particular tool satisfied a requirement.
      stopDispatch=ctx.on('tools/result',(exec:any,result:any)=>{
        if(exec?.agent?.id!==sessionId)return
        dispatches++
        if(typeof exec.callId==='string' && exec.callId)serviceCalls.push(exec.callId)
        if(result?.isError!==true)return
        dispatchErrors++
        const code:unknown=result.error?.info?.code
        if(code==='UNKNOWN_TOOL'||code==='INVALID_ARGS'||code==='INVALID_TOOL_OUTPUT'||code==='TOOL_ACTIVATION_FAILED')
          codes[code]=(codes[code]??0)+1
      },{global:true})
      const reentry=': Error: session append cannot reenter while another append is being published'
      unwatch=ctx.logger?.exporter?.({export(message:any){
        if(sessionReentry || message?.type!=='warn' || !Array.isArray(message.args) || message.args.length!==1)return
        const prefix='session "'+sessionId+'": session/event listener '
        if(message.args[0]===prefix+'threw'+reentry || message.args[0]===prefix+'rejected'+reentry){
          sessionReentry=true
          tasksWithReentry++
        }
      }})
      phase='before'
      await options.before?.(handle.agent,probeTool?{probeTool}:{})
      beforeRequests=requests.length
      phase='run'
      // A before hook may observe both this host submission and later
      // plugin actions. Expose an exact key, never a positional heuristic.
      initialMessageId=globalThis.crypto.randomUUID()
      handle.agent.followup({id: initialMessageId, role: 'user', content: [{type: 'text', text: options.prompt}], source: {kind: 'user'}})
      await Promise.race([handle.agent.whenIdle(), new Promise((_, reject) => {timer = setTimeout(() => reject(Error('integration Agent did not settle')), 20000)})])
      phase='completion'
      // A host that catches an adapter error cannot turn that run into a pass.
      assertion(bindingFailure===undefined,bindingFailure)
      assertion(firstUnanswered===undefined,'integration task exceeded its declared response sequence at request '+firstUnanswered)
      assertion(requests.length > 0, 'integration task made no model request')
      assertion(events.some(e => e.type === 'turn/start') && events.some(e => e.type === 'turn/end'), 'integration task has no complete real Agent turn')
      const end = events.findLast(e => e.type === 'turn/end')
      assertion(end?.data?.reason?.kind === 'completed', 'integration task did not finish successfully')
      // Snapshot host observations before the check's after() and cleanup.
      // A late enqueue can be removed or superseded. It does not establish
      // delivery, and a service result alone cannot prove a nested action.
      let queuedAfterEnd=0,blockUserMessages=0,afterEnd=false
      let stepEnds=0,blockAssistantMessages=0
      const calls=new Set<string>()
      for(const event of events){
        const data=event.data
        if(event.type==='tool/call' && typeof data?.callId==='string')calls.add(data.callId)
        if(event.type==='user/message' && Array.isArray(data?.content))blockUserMessages++
        if(event.type==='assistant/message' && Array.isArray(data?.message?.content))blockAssistantMessages++
        if(event.type==='step/end')stepEnds++
        if(event.type==='turn/start'||event.type==='turn/end'){
          afterEnd=event.type==='turn/end'
          queuedAfterEnd=0
        }
        if(afterEnd && event.type==='agent/inbox/spliced' && data?.target==='next-turn' && Array.isArray(data.inserted))
          queuedAfterEnd+=data.inserted.length
      }
      const dispatchesWithoutCall=serviceCalls.filter(id=>!calls.has(id)).length
      boundary={
        ...(queuedAfterEnd?{queuedAfterEnd}:{}),
        ...(blockUserMessages?{blockUserMessages}:{}),
        ...(blockAssistantMessages?{blockAssistantMessages}:{}),
        ...(stepEnds?{stepEnds}:{}),
        ...(dispatchesWithoutCall?{dispatchesWithoutCall}:{}),
      }
      const result = {requests, events, initialMessageId,...(probeTool?{probeTool}:{})}
      measured=observe()
      phase='after'
      await options.after?.(handle.agent, result)
      lastBoundary={...boundary,...measured.counts}
      if(queuedAfterEnd)tasksWithLateQueue++
      lastDispatch=measured.dispatch
      lastInput=inputOrder
      completed.push({sessionId,modelRequests:measured.modelRequests,eventTypes:measured.eventTypes})
      return result
    } catch (error) {
      failures.push(String(error))
      // Samples describe the shape of the last calls. A matching result
      // does not prove the plugin read it or produced the required effect.
      const snapshot=measured??observe()
      const progress={phase,...snapshot.progress,...snapshot.dispatch}
      const diagnostic = {progress,error:String(error).slice(0,500),
        modelRequests:snapshot.modelRequests,...snapshot.samples,eventTypes:[...new Set(snapshot.eventTypes)]}
      console.error('DSH_MED_TASK_FAILURE:' + JSON.stringify(diagnostic))
      throw error
    }
    finally {
      clearTimeout(timer)
      try {
        try {
          try {stopDispatch?.()} finally {try {unwatch?.()} finally {stop?.()}}
        } finally {
          if (handle) {
            try {handle.agent.cancel({kind:'user'})} finally {await handle.dispose()}
            released++
          }
        }
      } finally {try {disposeProbe?.()} finally {registration()}}
    }
  }
  // A check can fail after awaiting runTask. Avoid reporting that failure
  // as a failed turn or including the prompt, outputs or a live agent.
  const afterTasks=()=>{
    if (!issued || issued!==completed.length || issued!==released || failures.length) return
    const last=completed.at(-1)!
    return {phase:'post-task',completed:completed.length,cleanedUp:released,
      ...(tasksWithReentry?{tasksWithReentry}:{}),
      ...(tasksWithLateQueue?{tasksWithLateQueue}:{}),last:{
      modelRequests:last.modelRequests,calls:last.eventTypes.filter(t=>t==='tool/call').length,
      results:last.eventTypes.filter(t=>t==='tool/result').length,...lastDispatch,...lastInput,...lastBoundary}}
  }
  return {runTask, completed, failures, afterTasks}
}
