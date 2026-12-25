// LOCKED: false
import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {loadSettings,saveSettings} from '../../commands/metaharness/settings.ts'

// Real DSH host with a local, scripted model. Reject unexpected HTTP requests
// and any attempt to bypass DSH when a proposal is required.
export async function scriptedDsh(tmp) {
  const s=await loadSettings()
  const env={DSH_MED_METAHARNESS_HOME:join(tmp,'settings'),DSH_HOME:join(tmp,'dsh'),P2C_SYNTHETIC:'synthetic'}
  await saveSettings({...s,model:'deepseek-fixture',home:env.DSH_HOME,baseUrl:'https://example.invalid/v1',keyEnv:'P2C_SYNTHETIC'},env.DSH_MED_METAHARNESS_HOME)
  const mock=join(tmp,'model.mjs')
  env.NODE_OPTIONS='--import='+pathToFileURL(mock).href
  await writeFile(mock,`import {appendFileSync,writeFileSync} from 'node:fs'
  globalThis.fetch=async(url,opts)=>{
   if(String(url)!=='https://example.invalid/v1/chat/completions')throw Error('unexpected network request')
   const dsh=Boolean(process.env.DSH_MED_DEPTH)
   if(!dsh && (['checks','revise','build'].some(cmd=>process.argv.includes(cmd)) ||
       ['<installation_feedback>','<reviewed_workflow>','<needs_and_choices>','<target_scope>','<skill_plan>'].some(tag=>opts.body.includes(tag))))
     throw Error('expected a DSH author')
   const request=JSON.parse(opts.body)
   if(process.env.P2C_SETTINGS_LOG) appendFileSync(process.env.P2C_SETTINGS_LOG,
     JSON.stringify({dsh,tools:request.tools?.map(t=>t.function.name)??[],model:request.model,maxTokens:request.max_tokens,thinking:request.thinking})+'\\n')
   const cursor=process.env.P2C_SEQUENCE_POSITION
   if(!cursor)throw Error('missing scripted response cursor')
   // Parallel DSH processes share this sequence. Claim one slot per call
   // atomically, including the simulated truncation before the third reply.
   let slot=0
   for(;;){
    try{writeFileSync(cursor+'.'+slot,'',{flag:'wx'});break}
    catch(error){if(error.code!=='EEXIST')throw error;slot++}
   }
   const truncated=process.env.P2C_TRUNCATION_LOG && slot===2
   const i=process.env.P2C_TRUNCATION_LOG && slot>2?slot-1:slot
   if(process.env.P2C_TRUNCATION_LOG){
    appendFileSync(process.env.P2C_TRUNCATION_LOG,JSON.stringify({dsh,truncated:Boolean(truncated),maxTokens:request.max_tokens})+'\\n')
   }
   let content=process.env.SYNTHETIC_SEQUENCE ? JSON.parse(process.env.SYNTHETIC_SEQUENCE)[i] : process.env.SYNTHETIC_REPLY || 'invalid json'
   if(process.env.P2C_PLUGIN_RETRY_LOG && opts.body.includes('<validation>')){
    const text=request.messages.map(m=>typeof m.content==='string'?m.content:(m.content??[]).map(c=>c.text).join('')).join(' ')
    const validation=JSON.parse(text.split('<validation>')[1].split('</validation>')[0])
    appendFileSync(process.env.P2C_PLUGIN_RETRY_LOG,JSON.stringify({dsh,mode:validation.outputMode,
      prior:validation.priorAttempts?.map(a=>[a.attempt,a.outputMode,a.retained,Boolean(a.error)]),
      blocks:[...text.matchAll(/^<answer id="([0-9]+)">$/gm)].map(m=>m[1]),
      json:text.includes('## 提交完整 JSON')})+'\\n')
   }
   if(process.env.P2C_EXPECT_CHECK_HISTORY && opts.body.includes('<plugin_artifacts>')){
    const text=request.messages.map(m=>typeof m.content==='string'?m.content:(m.content??[]).map(c=>c.text).join('')).join('')
    const history=JSON.parse(text.split('<prior_validation_history>')[1]?.split('</prior_validation_history>')[0]??'null')
    const expected=JSON.parse(process.env.P2C_EXPECT_CHECK_HISTORY)
    if(!dsh || !Array.isArray(history) || history.length!==expected.length ||
       !history.every((r,i)=>r.stage==='syntax' && r.attempt===i+1 && r.diagnostics.some(s=>s.includes(expected[i]))))
     throw Error('missing previous independent check diagnostics')
   }
   if(process.env.P2C_EXPECT_CASE_HISTORY && opts.body.includes('<field_budget>')){
    const value=request.messages.map(m=>typeof m.content==='string'?m.content:(m.content??[]).map(c=>c.text).join('')).join('')
    const history=JSON.parse(value.split('<prior_preparation_feedback>')[1]?.split('</prior_preparation_feedback>')[0]??'null')
    if(!dsh || !Array.isArray(history) || history.length!==Number(process.env.P2C_EXPECT_CASE_HISTORY) ||
       !history.every(r=>r.kind==='evidence') || value.includes('<inputs>'))throw Error('missing previous case preparation diagnostics')
   }
   if(opts.body.includes('<check_scenarios>')){
    if(!dsh || opts.body.includes('<plugin_artifacts>'))throw Error('unexpected independent scenario context')
    const text=request.messages.map(m=>typeof m.content==='string'?m.content:(m.content??[]).map(c=>c.text).join('')).join('')
    const effects=text.split('<required_effects>')[1]?.split('</required_effects>')[0]
    const lines=JSON.parse(text.split('<check_scenarios>')[1].split('</check_scenarios>')[0])
    const assertion=lines.find(row=>row.source.includes('assert.'))??lines.find(row=>row.source.trim())
    if(!process.env.P2C_SCRIPT_SCENARIOS)
     content=JSON.stringify({issues:[],...(effects?{coverage:JSON.parse(effects).map(({id})=>({id,assertions:[assertion.line],missing:[]}))}:{})})
   }
   if(process.env.P2C_PYTHON_CALLS && opts.body.includes('<python_contract>')){
    if(!dsh || opts.body.includes('PRIVATE_IMPLEMENTATION_MARKER'))throw Error('unexpected Python check author context')
    const text=request.messages.map(m=>typeof m.content==='string'?m.content:(m.content??[]).map(c=>c.text).join('')).join('')
    const raw=text.split('<inputs>\\n')[1]?.split('\\n</inputs>')[0]
    content=JSON.stringify(raw?{expected:JSON.parse(raw).map(c=>c.x+c.y)}:{inputs:[{x:5,y:2},{x:0,y:2}]})
   }
   if(dsh) {
    const send=(delta,finish_reason)=>'data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',model:'deepseek-fixture',created:1,
      choices:[{index:0,delta,finish_reason}]})+'\\n\\n'
    const skillName=process.env.P2C_EXPECT_SKILL_NAME||
      (request.tools?.some(tool=>tool.function.name==='skill')&&process.env.P2C_MIXED_SKILL_NAME)
    if(skillName&&!request.messages.some(message=>message.role==='tool')){
      const text=request.messages.map(m=>typeof m.content==='string'?m.content:(m.content??[]).map(c=>c.text).join('')).join('')
      const catalog=text.split('<available_skills>')[1]?.split('</available_skills>')[0]
      const rows=catalog?.trim().split('\\n').filter(Boolean)??[]
      const name=skillName,tick=String.fromCharCode(96)
      if(rows.length!==1||!rows[0].startsWith('- '+tick+name+tick+': '))throw Error('unexpected Skill catalog')
      const tool_calls=[{index:0,id:'fixture-load',type:'function',function:{name:'skill',arguments:JSON.stringify({name})}}]
      return new Response(send({role:'assistant',tool_calls},null)+send({},'tool_calls')+'data: [DONE]\\n\\n',
        {headers:{'content-type':'text/event-stream'}})
    }
    const usage=process.env.P2C_STREAM_USAGE?'data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',model:'deepseek-fixture',created:1,
      choices:[],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}})+'\\n\\n':''
    return new Response(send({role:'assistant',content:truncated?'{':content??'invalid json'},null)+send({},truncated?'length':'stop')+usage+'data: [DONE]\\n\\n',
      {headers:{'content-type':'text/event-stream'}})
   }
   return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},choices:[{message:{content},finish_reason:'stop'}]})
  }`)
  return {env,mock}
}
