// LOCKED: false
import assert from 'node:assert/strict'
import test from 'node:test'
import {caseFieldDescription,paperFields,readCaseField} from '../commands/create/paper2plugin/skill-case-fields.ts'
import {caseRevisionFields,compareSkillResults,confirmProbeIssue,diagnoseCoverageInputs,preservedInputFailure,derivePaperCases,executionFeedback,failedCaseFields,
  isPaperCasePair,paperCaseAssertions,reviewFrozenAnswers,skillTaskPrompt} from '../commands/create/paper2plugin/skill-cases.ts'
import {readMeasurements} from '../commands/create/paper2plugin/skill-output.ts'
import {snapshotDigest} from '../core/shared/snapshot-digest.ts'
import {intakeHash} from '../core/shared/fs-lock.ts'

test('generated probes and independent checks distinguish an unspecified branch from a required stop',async()=>{
  const {paperPrompts}=await import('../commands/create/paper2plugin/prompt-text.ts')
  const {readPaperPrompts}=await import('../scripts/sync-paper-prompts.mjs')
  assert.deepEqual(paperPrompts,readPaperPrompts())
  assert.match(paperPrompts['4-01'],/原文怎样处理条件不成立.*在适用范围内/)
  assert.match(paperPrompts['4-02'],/不推断反向规则/)
  assert.match(paperPrompts['5-03-rule-design'],/适用范围外.*unavailable.*inputIssues/)
  for(const key of ['5-03-rule-delivery','5-03-rule-deliver-one'])
    assert.match(paperPrompts[key],/条件未满足、相关事实缺失/)
  assert.match(paperPrompts['5-03-rule-measure'],/停止理由与输入矛盾时判 failed/)
})

test('a historical coverage gap requires matching input defects from two fresh independent readers',async()=>{
  const inputs=['first public probe','second public probe']
  const criteria=[{id:1,text:'already tested'},{id:2,text:'public success requirement'}]
  const source={basis:'paper passages',inputs,criteria}
  const coverage={inputsSha256:snapshotDigest(inputs),criteriaSha256:snapshotDigest(criteria),
    assignments:[{id:1,missing:[]},{id:2,missing:['private rationale']}]}
  const review=async(a,b,proof=coverage)=>diagnoseCoverageInputs(source,proof,async(prompt,parse)=>{
    assert.match(prompt,/public success requirement/)
    assert.doesNotMatch(prompt,/private rationale|already tested/)
    return parse(prompt.indexOf(inputs[0])<prompt.indexOf(inputs[1])?a:b)
  })
  const missing={inputIssue:{rule_2:'missing-input'}}
  assert.deepEqual(await review(missing,missing),missing.inputIssue)
  for(const reply of [{status:'adequate'},{status:'insufficient-rule'},{inputIssue:{rule_2:'conflicting-input'}}])
    assert.equal(await review(missing,reply),undefined)
  for(const code of ['no-contrast','empty-field']){
    const reply={inputIssue:{rule_2:code}}
    assert.equal(await review(reply,reply),undefined)
  }
  await assert.rejects(review({inputIssue:{rule_1:'missing-input'}},missing),/inputIssue/)
  await assert.rejects(review(missing,missing,{...coverage,inputsSha256:'0'.repeat(64)}),/original public/)
  await assert.rejects(review(missing,missing,{...coverage,assignments:[...coverage.assignments].reverse()}),/original public/)
})

test('when the original pair is locked, expose only public field names and diagnostic codes',()=>{
  const failure=preservedInputFailure([{total:'missing-input'},{flag:'conflicting-input',total:'missing-input'}])
  assert.deepEqual(failure.feedback,{kind:'input',issues:['inputIssue'],affectedFields:['flag','total']})
  assert.match(failure.message,/flag \(conflicting-input\).*total \(missing-input\)/)
  assert.doesNotMatch(preservedInputFailure([{'bad key':'private','flag':'private'}]).message,/bad key|private/)
})

test('retaining both paper inputs is only available for independently prepared paper cases',async()=>{
  const {collectCreateChecks}=await import('../commands/create/create-cli.ts')
  const args=['--draft','a-'+'0'.repeat(20),'--cases','pair.json','--out','check.mjs','--keep-inputs']
  for(const extra of [[],['--repair'],['--paper-cases'],['--repair','--paper-cases',
    '--previous','previous.json','--feedback','Verify the fixed result']]){
    await assert.rejects(collectCreateChecks([...args,...extra]),/--keep-inputs requires --paper-cases --repair/)
  }
  const {preparePaperCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  for(const [repair,revision] of [[false,undefined],[true,{file:'old.json',feedback:['review']}]]){
    await assert.rejects(preparePaperCases({}, {},'unused.json',repair,revision,undefined,{keepInputs:true}),
      /preserving the current inputs requires/)
  }
})

test('independent rows distinguish an unused nullable field from an invalid answer before freezing',async()=>{
  const schema={fields:{score:{type:'number',description:'optional rate when applicable',nullable:true},
    rows:{type:'array',items:{type:'number',description:'item score',nullable:false},nullable:false,description:'all items'}},
    ruleIds:{score:[0],rows:[0]}}
  const index=[{sourceRef:'paper:1',quote:'Record each score and report the rate when applicable.'}]
  for(const scenario of ['empty','identical','conflict']){
    const identical=scenario==='identical',audit=[]
    const rows=[{score:identical?7:null,rows:[17]},{score:identical?7:null,rows:[identical?17:23]}]
    await assert.rejects(derivePaperCases('source',['A','B'],true,stage=>async(prompt,parse)=>{
      if(stage==='5-03-cases'){
        if(prompt.includes('<proposed_fields>'))return parse({review:{score:'ok',rows:'ok'}})
        return parse(schema)
      }
      const {order,rowId}=JSON.parse(prompt.split('<verification>')[1].split('</verification>')[0])
      if(rowId)return parse({rowId,order,expected:rows[rowId-1]})
      assert.match(prompt,/<contrast_field>\s*score|<contrast_field>\s*"score"/)
      assert.doesNotMatch(prompt,/\[17\]|\[23\]/)
      audit.push(order)
      const observations=structuredClone(rows)
      if(scenario==='conflict'&&order==='reverse')observations[0].score=9
      return parse({observations:order==='reverse'?observations.reverse():observations})
    },undefined,index),error=>{
      assert.equal(audit.length,2)
      assert.deepEqual(new Set(audit),new Set(['forward','reverse']))
      if(scenario==='conflict'){
        assert.equal(error.feedback.kind,'calculation')
        assert.deepEqual(error.feedback.affectedFields,['score'])
        assert.equal(error.inputIssues,undefined)
      }else assert.deepEqual(error.inputIssues,[{score:identical?'no-contrast':'empty-field'}])
      return true
    })
  }
})

test('public field errors identify the nesting and coverage position without echoing an invented value',async()=>{
  const {readCoverage}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const field={type:'array',nullable:false,description:'public rows',items:{
    type:'object',nullable:false,description:'public row',properties:{amount:'private-value'}}}
  assert.throws(()=>readCaseField(field,'fields.rows'),e=>/fields\.rows\.items\.properties\.amount.*type/.test(e.message)&&
    !e.message.includes('private-value'))
  const coverage=fields=>readCoverage({coverage:[{id:3,fields,missing:[]}]},[{id:3,text:'Amount'}],{rows:'public',total:'public'})
  assert.throws(()=>coverage(['rows','private-value']),e=>/第 3 行 fields 第 2 项.*rows、total/.test(e.message)&&
    !e.message.includes('private-value'))
  assert.throws(()=>coverage(['total','total']),/第 2 项 重复/)
})

test('a field review can send a public nested location and a closed reason only to the editor',async()=>{
  const schema={rows:{type:'array',nullable:false,description:'rows',items:{type:'object',nullable:false,description:'row',
    properties:{amount:{type:'number',nullable:false,description:'null if absent'}}}}}
  const location={path:'rows[].amount',aspect:'nullable'}
  let edited=false
  await assert.rejects(derivePaperCases('source',['UNSEEN A','UNSEEN B'],true,()=>async(prompt,parse)=>{
    assert.doesNotMatch(prompt,/UNSEEN/)
    if(prompt.includes('<field_issues>')){
      assert.deepEqual(JSON.parse(prompt.split('<field_diagnostics>')[1].split('</field_diagnostics>')[0]),{rows:location})
      edited=true
      return parse({unavailable:'No direct rule available.'},true)
    }
    if(prompt.includes('<proposed_fields>')){
      const reply={review:{rows:'format'},locations:{rows:location}}
      assert.throws(()=>parse({...reply,review:{rows:'ok'}},true))
      assert.throws(()=>parse({...reply,locations:{other:location}},true))
      for(const invalid of [{path:'rows.amount'},{path:'rows[].extra'},{aspect:'units'},{aspect:'private text'},{answer:42}])
        assert.throws(()=>parse({...reply,locations:{rows:{...location,...invalid}}},true))
      return parse(reply,true)
    }
    return parse({fields:schema,ruleIds:{rows:[0]}},true)
  },undefined,[{sourceRef:'paper:1',quote:'Count every amount.'}]),error=>{
    assert.equal(edited,true)
    assert.deepEqual(error.feedback.affectedFields,['rows'])
    return true
  })
})

test('one new nested defect can be repaired, without looping or disclosing the test to field reviewers',async()=>{
  for(const scenario of ['changed','repeat','untouched','renamed']){
    let edits=0,reviews=0
    const definition=(first,second)=>({type:'object',nullable:false,description:'two counts',properties:{
      left:{type:'number',nullable:first,description:'left count'},
      right:{type:'number',nullable:second,description:'right count'}
    }})
    const contract=value=>({fields:{counts:value},ruleIds:{counts:[0]}})
    const initial=definition(true,true)
    await assert.rejects(derivePaperCases('public evidence',['PRIVATE_1','PRIVATE_2'],true,()=>async(prompt,parse)=>{
      assert.doesNotMatch(prompt,/PRIVATE_/)
      if(prompt.includes('<field_issues>')){
        edits++
        if(edits===2){
          const previous=JSON.parse(prompt.split('<previous_field_diagnostics>')[1].split('</previous_field_diagnostics>')[0])
          assert.deepEqual(previous,{counts:{path:'counts.left',aspect:'nullable'}})
        }
        const next=definition(scenario==='untouched',edits===1&&scenario!=='untouched')
        if(scenario==='renamed'){
          next.properties.extra=next.properties.right
          delete next.properties.right
        }
        return parse(contract(next),true)
      }
      if(prompt.includes('<proposed_fields>')){
        assert.doesNotMatch(prompt,/<previous_field_diagnostics>/)
        const name=++reviews===1||scenario==='repeat'?'left':scenario==='renamed'?'extra':'right'
        return parse({review:{counts:'format'},locations:{counts:{path:'counts.'+name,aspect:'nullable'}}},true)
      }
      return parse(contract(initial),true)
    },undefined,[{sourceRef:'paper:1',quote:'Report both counts.'}]),/公开字段复核仍有分歧/)
    assert.equal(edits,scenario==='changed'?2:1)
    assert.equal(reviews,edits+1)
  }
})

test('two fixed readers can point to the same source without sharing a proposed answer with the field author',async()=>{
  const {readSourceRuleDesign,sharedFixedPassages}=await import('../commands/create/paper2plugin/skill-rule-contract.ts')
  const criteria=[{id:1,needId:'counts',source:'output',text:'Report counts.'}]
  const visible=new Set([0,1,2,3,4,5,6])
  const read=passageIds=>readSourceRuleDesign({status:'fixed',reason:'private verdict',passageIds},criteria,visible,true)
  for(const bad of [[],[0,0],[0,'1'],[2.5],[8],[0,1,2,3,4,5,6]])assert.throws(()=>read(bad),/passageIds/)
  assert.throws(()=>readSourceRuleDesign({status:'unavailable',reason:'missing',passageIds:[0]},criteria,visible))
  const a=read([2,1,0]),b=read([0,2,3])
  const sharedIds=sharedFixedPassages([a,b])
  assert.deepEqual(sharedIds,[0,2])
  assert.deepEqual(sharedFixedPassages([b,a]),sharedIds)
  assert.deepEqual(a.passageIds,[2,1,0])
  for(const pair of [[a],[a,read([4])],[a,{status:'fixed',reason:'no source'}],[a,{status:'unavailable'}]])
    assert.deepEqual(sharedFixedPassages(pair),[])
  const index=Array.from(visible,id=>({sourceRef:'paper:1',quote:'Source passage '+id}))
  const requests=[]
  await assert.rejects(derivePaperCases('Public requirements',['private A','private B'],true,stage=>async(prompt,parse)=>{
    assert.equal(stage,'5-03-cases')
    assert.doesNotMatch(prompt,/private|<inputs>|<expected>|<review_focus>/)
    requests.push(prompt)
    return parse({unavailable:'Missing definition.'},true)
  },undefined,index,undefined,{criteria,sharedIds}),/Missing definition/)
  assert.match(requests[0],/<focus_rule_ids>\n\[0,2\]\n<\/focus_rule_ids>/)
  assert.equal(requests.length,1)
})

test('rule review retries require one complete answer from each reader, including previously checked IDs',async()=>{
  const {reviewSourceRules}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {structuredReply}=await import('../commands/create/paper2plugin/plan.ts')
  const criteria=[{id:1,needId:'edit',source:'output',text:'Summarize the supplied records.'},
    {id:2,needId:'edit',source:'success',text:'Keep the facts traceable.'}]
  const inputs=['record A','record B']
  const counts=[]
  const review=await reviewSourceRules({basis:'Source rules.',index:[{sourceRef:'paper:1',quote:'Summarize records.'}],inputs,criteria},
    (request,parse,reasoning,guidance)=>{
      let count=0
      return structuredReply(request,parse,async message=>{
        const section=tag=>JSON.parse(message.split('<'+tag+'>\n')[1].split('\n</'+tag+'>')[0])
        const order=section('required_results').map(row=>row.id)
        const rows=order.map(id=>({id,passageIds:[0],openReason:'The summary allows different formulations.',
          probes:section('inputs').map((quote,index)=>({inputId:index+1,mode:'perform',quote,operation:'Summarize this record.'}))}))
        count++
        if(count===1)assert.doesNotMatch(message,/<previous_checked_rows>\n/)
        else {
          const prior=section('previous_checked_rows')
          assert.deepEqual(prior.returnIds,order)
          assert.deepEqual(prior.remainingIds,count===2?order.slice(1):[])
          assert.deepEqual(prior.rows,rows.slice(0,count-1))
          assert.match(message,/每项只写一个 id 字段/)
          assert.doesNotMatch(message,/已由程序保存的内容不要重复输出/)
        }
        if(count===3)counts.push(count)
        // Two individually valid halves still cannot be combined into a verdict.
        return {content:JSON.stringify({status:'supported',criteria:count===3?rows:[rows[count-1]]})}
      },undefined,guidance)
    })
  assert.deepEqual(counts,[3,3])
  assert(review.evidence&&review.decisions.every(row=>row.criteria.length===2))
})

test('source eligibility rereads public field names without exposing previous conclusions',async()=>{
  const {reviewSourceRules}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const criteria=[{id:1,needId:'count',source:'output',text:'Count every record.'},
    {id:2,needId:'count',source:'success',text:'Report the exact count.'}]
  const inputs=['first public input','second public input']
  const seen=[]
  const originalRequest={query:'Extract the published method.',deriveFromMaterials:true}
  const review=await reviewSourceRules({basis:'Source rules.',index:[{sourceRef:'paper:1',quote:'Count every record.'}],inputs,criteria,originalRequest},
    async(request,parse)=>{
      const prompt=typeof request==='function'?request():request
      const sectionValue=tag=>JSON.parse(prompt.split('<'+tag+'>\n')[1].split('\n</'+tag+'>')[0])
      assert.deepEqual(sectionValue('review_focus'),{requirementIds:[2],affectedFields:['rows'],affectedPaths:['rows[].count']})
      assert.deepEqual(sectionValue('original_request'),originalRequest)
      assert.doesNotMatch(prompt,/<(?:prior_preparation_feedback|expected|previous_checked_rows)>\n/)
      seen.push(sectionValue('required_results').map(row=>row.id))
      return parse({status:'fixed',reason:'The source specifies an exact count.'})
    },undefined,{requirementIds:[2],affectedFields:['rows'],affectedPaths:['rows[].count']})
  assert.deepEqual(seen.sort((a,b)=>a[0]-b[0]),[[1,2],[2,1]])
  assert(review.decisions.every(decision=>decision.status==='fixed'))
  assert.equal(review.evidence,undefined)

  const unavailable={status:'unavailable',reason:'The input omits the records.',
    inputIssues:[{id:1,code:'missing-input',passageIds:[0]}]}
  const fixed={status:'fixed',reason:'The source specifies an exact count.'}
  const attempts={forward:0,reverse:0}
  const mixed=await reviewSourceRules({basis:'Source rules.',index:[{sourceRef:'paper:1',quote:'Count every record.'}],inputs,criteria},
    async(request,parse)=>{
      const prompt=typeof request==='function'?request():request
      const ordered=JSON.parse(prompt.split('<required_results>\n')[1].split('\n</required_results>')[0])
      assert.doesNotMatch(prompt,/<(?:expected|prior_preparation_feedback)>\n/)
      const direction=ordered[0].id===1?'forward':'reverse'
      const first=attempts[direction]++===0
      return parse(first===(direction==='forward')?unavailable:fixed)
    })
  assert.deepEqual(attempts,{forward:2,reverse:2})
  assert.deepEqual(mixed.decisions,[fixed,unavailable])
  assert.deepEqual(mixed.inputDiagnosis,[unavailable,unavailable])
  assert.equal(mixed.evidence,undefined)
})

test('open paper cases bind every source criterion and require agreement on the actual deliveries',async()=>{
  const {parseSkillCases,sourceRuleSupport,sourceRuleFallback}=await import('../commands/create/paper2plugin/skill-cases.ts')
  for(const feedback of [{kind:'evidence'},{kind:'coverage'},
    {kind:'input',issues:['inputIssue']},
    {kind:'validation',issues:['invalid'],fieldIssues:['format']},{kind:'validation',issues:['invalid']},
    {kind:'calculation',issues:['disagreement']}])assert.equal(sourceRuleFallback(feedback),true)
  for(const feedback of [{kind:'validation',issues:['invalid'],fieldIssues:['invariant']},
    {kind:'calculation'},{kind:'input'},{kind:'entrypoint'},{kind:'interrupted'}])
    assert.equal(sourceRuleFallback(feedback),false)
  const {sourceRuleInput,sourceRuleExpected,readSourceRuleDesign,matchSourceRuleAuthors,sourceRuleProbeModes,
    agreedSourceInputIssues,readSourceProbeRevision}=await import('../commands/create/paper2plugin/skill-rule-contract.ts')
  const {readRuleMeasurements,ruleMeasurementPrompt,ruleMeasurementResults,needsRuleAdjudication,verifySourceRuleTask,ruleEvidenceSpans}=await import('../commands/create/paper2plugin/skill-output.ts')
  const criteria=[{id:1,needId:'summary',source:'output',text:'Summarize each record with its identifier.'},
    {id:2,needId:'summary',source:'success',text:'Preserve every identifier and its meaning.'}]
  const inputs=['a: a small software log','b: an empty work queue']
  const index=[{sourceRef:'paper:1',quote:'Summarize each record.'},{sourceRef:'paper:1',quote:'Preserve every identifier.'}]
  const forward={status:'supported',criteria:criteria.map(({id})=>({id,passageIds:[id-1]}))}
  const reverse={status:'supported',criteria:[...forward.criteria].reverse()}
  const decisions=[readSourceRuleDesign(forward,criteria,new Set([0,1])),readSourceRuleDesign(reverse,[...criteria].reverse(),new Set([0,1]))]
  const matchingAuthors=[
    {stage:'5-03-cases',sessionId:'forward-source',promptSha256:'first',jsonSha256:snapshotDigest(forward)},
    {stage:'5-03-cases',sessionId:'reverse-source',promptSha256:'second',jsonSha256:snapshotDigest(forward)},
  ]
  assert.deepEqual(matchSourceRuleAuthors([forward,forward],matchingAuthors),matchingAuthors)
  assert.throws(()=>matchSourceRuleAuthors([forward,forward],[matchingAuthors[0],matchingAuthors[0]]))
  // The independent session may return its criteria sorted by ID even
  // when the request presents the source requirements in reverse order.
  assert.deepEqual(readSourceRuleDesign(forward,[...criteria].reverse(),new Set([0,1])),forward)
  assert.throws(()=>readSourceRuleDesign({status:'supported',criteria:[forward.criteria[0],forward.criteria[0]]},criteria,new Set([0,1])))
  assert.throws(()=>readSourceRuleDesign(forward,criteria,new Set([0,1]),true),/open core result justification/)
  const explained={status:'supported',criteria:forward.criteria.map(row=>({...row,
    openReason:'The source permits selecting different details to describe the same record while preserving its identifier.',
    probes:[{inputId:1,mode:'perform',quote:inputs[0],operation:'Summarize the supplied log.'},
      {inputId:2,mode:'stop',quote:inputs[1],operation:'Report the empty queue.'}]}))}
  assert.deepEqual(readSourceRuleDesign(explained,criteria,new Set([0,1]),true,inputs),explained)
  // A malformed eligibility answer can retain the valid row for a
  // follow-up prompt, but is never a complete independent decision.
  let checkedRows=[]
  const keep=rows=>{checkedRows=rows}
  assert.throws(()=>readSourceRuleDesign({...explained,criteria:[explained.criteria[0]]},
    criteria,new Set([0,1]),true,inputs,keep),/缺失或有误的要求 ID 2/)
  assert.deepEqual(checkedRows,[explained.criteria[0]])
  assert.throws(()=>readSourceRuleDesign({...explained,criteria:[explained.criteria[0],
    {...explained.criteria[1],probes:[{...explained.criteria[1].probes[0],quote:'missing input fragment'},explained.criteria[1].probes[1]]}]},
    criteria,new Set([0,1]),true,inputs,keep),/要求 ID 2/)
  assert.deepEqual(checkedRows,[explained.criteria[0]])
  assert.throws(()=>readSourceRuleDesign({...explained,criteria:[explained.criteria[0],explained.criteria[0],explained.criteria[1]]},
    criteria,new Set([0,1]),true,inputs,keep),/要求 ID 1/)
  assert.deepEqual(checkedRows,[explained.criteria[1]])
  assert.deepEqual(readSourceRuleDesign(explained,criteria,new Set([0,1]),true,inputs,keep),explained)
  assert.throws(()=>readSourceRuleDesign({...explained,criteria:[{...explained.criteria[0],openReason:' '},explained.criteria[1]]},
    criteria,new Set([0,1]),true,inputs))
  const reversed={...explained,criteria:explained.criteria.map(row=>({...row,
    probes:row.probes.slice().reverse().map(probe=>({...probe,inputId:3-probe.inputId}))}))}
  assert.deepEqual(readSourceRuleDesign(reversed,criteria,new Set([0,1]),true,[...inputs].reverse()),reversed)
  const modes=sourceRuleProbeModes([explained,reversed],criteria)
  assert.deepEqual(modes,{rule_1:['perform','stop'],rule_2:['perform','stop']})
  for(const bad of [{...explained.criteria[0],probes:explained.criteria[0].probes.map(probe=>({...probe,mode:'stop'}))},
    {...explained.criteria[0],probes:[{...explained.criteria[0].probes[0],quote:'Invented data'},explained.criteria[0].probes[1]]}]){
    assert.throws(()=>readSourceRuleDesign({...explained,criteria:[bad,explained.criteria[1]]},criteria,new Set([0,1]),true,inputs))
  }
  assert.equal(sourceRuleProbeModes([explained,explained],criteria),undefined)
  const insufficient={status:'unavailable',reason:'Both inputs lack a complete set of records.',
    inputIssues:[{id:1,code:'missing-input',passageIds:[0]}]}
  const parsedInsufficient=readSourceRuleDesign(insufficient,criteria,new Set([0,1]),true,inputs)
  assert.deepEqual(agreedSourceInputIssues([parsedInsufficient,parsedInsufficient]),{rule_1:'missing-input'})
  assert.equal(agreedSourceInputIssues([parsedInsufficient,{status:'unavailable',reason:'Rule absent'}]),undefined)
  assert.throws(()=>readSourceRuleDesign({...insufficient,inputIssues:[{id:1,code:'missing-input',passageIds:[99]}]},
    criteria,new Set([0,1])))
  const revision={parentDraftId:'a-'+'a'.repeat(20),reason:'inputIssue',ruleDesign:[insufficient,insufficient]}
  const revisionAuthors=[
    ...matchingAuthors.map(author=>({...author,jsonSha256:snapshotDigest(insufficient)})),
    ...['4-01','4-02','4-03'].map(stage=>({stage,sessionId:stage})),
  ]
  assert.deepEqual(readSourceProbeRevision(revision,criteria,new Set([0,1]),revisionAuthors),revision)
  assert.throws(()=>readSourceProbeRevision(revision,criteria,new Set([0,1]),revisionAuthors.slice(1)))
  assert.deepEqual(readSourceRuleDesign({status:'fixed',reason:'The set of results is uniquely determined.'},criteria,new Set([0,1]),true),
    {status:'fixed',reason:'The set of results is uniquely determined.'})
  const evidence=sourceRuleSupport(decisions,criteria,index)
  assert.equal(evidence.rule_1[0].sha256,intakeHash(index[0].quote))
  assert.equal(sourceRuleSupport([forward,{status:'fixed',reason:'A numeric total is required.'}],criteria,index),undefined)
  const acceptance={kind:'source-rules',sourceDraftId:'a-'+'1'.repeat(20),criteria,
    criteriaSha256:snapshotDigest(criteria),inputsSha256:snapshotDigest(inputs)}
  const raw={input:sourceRuleInput(criteria,inputs),expected:sourceRuleExpected(criteria),ruleEvidence:evidence,acceptance}
  const cases=parseSkillCases(JSON.stringify(raw))
  assert.deepEqual(parseSkillCases(JSON.stringify({...raw,acceptance:{...acceptance,probeModes:modes}})).acceptance.probeModes,modes)
  assert.throws(()=>parseSkillCases(JSON.stringify({...raw,acceptance:{...acceptance,probeModes:{...modes,rule_1:['stop','stop']}}})))
  assert(isPaperCasePair(cases,inputs))
  // Each independent reader has a bounded citation list. The complete
  // receipt keeps both lists when their directly cited passages differ.
  const wideIndex=Array.from({length:12},(_,i)=>({sourceRef:'paper:1',quote:'Source passage '+i}))
  const wideDecisions=[
    {status:'supported',criteria:criteria.map(({id})=>({id,passageIds:[0,1,2,3,4,5]}))},
    {status:'supported',criteria:criteria.map(({id})=>({id,passageIds:[6,7,8,9,10,11]}))},
  ].map(d=>readSourceRuleDesign(d,criteria,new Set(wideIndex.keys())))
  const wideEvidence=sourceRuleSupport(wideDecisions,criteria,wideIndex)
  assert.equal(wideEvidence.rule_1.length,12)
  assert.deepEqual(parseSkillCases(JSON.stringify({...raw,ruleEvidence:wideEvidence})).ruleEvidence,wideEvidence)
  assert.throws(()=>parseSkillCases(JSON.stringify({...raw,acceptance:undefined,ruleEvidence:wideEvidence})),/rule evidence/)
  assert.throws(()=>parseSkillCases(JSON.stringify({...raw,expected:[{rule_1:false,rule_2:true},raw.expected[1]]})))
  assert.throws(()=>parseSkillCases(JSON.stringify({...raw,ruleEvidence:undefined})))
  const records=inputs.map((input,i)=>({input,deliverable:['a: log summarized','b: queue empty'][i]}))
  for(const [i,record] of records.entries()){
    const prompt=ruleMeasurementPrompt({basis:'source',criteria,inputs},[record])
    assert.deepEqual(JSON.parse(prompt.split('<records>')[1].split('</records>')[0]),[record])
    assert.equal(prompt.includes(records[1-i].input),false)
    assert.equal(prompt.includes(records[1-i].deliverable),false)
    assert.match(prompt,/"observationCount":1,"checksPerObservation":2/)
  }
  const contract=ruleMeasurementPrompt({basis:'source',criteria},records)
  assert.match(contract,/<response_contract>\n\{"observationCount":2,"checksPerObservation":2,"requiredIds":\[1,2\]\}/)
  assert.deepEqual(JSON.parse(contract.split('<evidence_index>\n')[1].split('\n</evidence_index>')[0]),
    records.map(({input,deliverable})=>({input:ruleEvidenceSpans(input),deliverable:ruleEvidenceSpans(deliverable)})))
  assert.throws(()=>readRuleMeasurements({observations:[{checks:[]}]},records,criteria),/需要 2 条 observations，收到 1/)
  const measure=ordered=>readRuleMeasurements({observations:ordered.map(record=>({checks:criteria.map(({id})=>
    ({id,verdict:'satisfied',quote:record.deliverable,reason:'The supplied record is represented.'}))}))},ordered,criteria)
  const second=measure([...records].reverse())
  for(const row of second.observations)row.checks.reverse()
  assert.deepEqual(readRuleMeasurements(second,[...records].reverse(),criteria),second)
  const duplicate=structuredClone(second)
  duplicate.observations[0].checks[1].id=duplicate.observations[0].checks[0].id
  assert.throws(()=>readRuleMeasurements(duplicate,[...records].reverse(),criteria))
  const verdicts=[measure(records),second]
  assert.deepEqual(ruleMeasurementResults(verdicts,criteria,modes),[{rule_1:true,rule_2:true},{rule_1:false,rule_2:false}])
  const reviews=verdicts.map((result,i)=>({result,sessions:[{stage:'5-03-measure',profile:'fixture',model:'fixture',
    sessionId:'judge'+i,attempts:1,promptSha256:String(i+1).repeat(64),responseSha256:String(i+3).repeat(64),jsonSha256:snapshotDigest(result)}]}))
  const task={sessionId:'execution',profile:'fixture',model:'fixture',criteriaSha256:acceptance.criteriaSha256,
    deliverables:records.map(r=>r.deliverable),results:ruleMeasurementResults(verdicts,criteria),
    deliverySha256:snapshotDigest(records.map(r=>r.deliverable)),ruleVerification:{acceptanceSha256:snapshotDigest(acceptance),reviews}}
  assert.deepEqual(verifySourceRuleTask(cases,task),cases.expected)
  {
    const {reviewedDeliveryBranches}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
    const runWithAudit=(decisions,probeModes=sourceRuleProbeModes(decisions,criteria))=>{
      const sessions=decisions.map((decision,i)=>({...reviews[i].sessions[0],stage:'5-03-cases',
        sessionId:'audit'+i,jsonSha256:snapshotDigest(decision)}))
      const casesSha256='e'.repeat(64)
      const caseAudit={mode:'source-rules',status:'consistent',computations:0,casesSha256,probeModes,
        sourceDraftId:acceptance.sourceDraftId,acceptanceSha256:snapshotDigest(acceptance),ruleDesign:decisions,sessions}
      const ruleObservation=structuredClone(task)
      delete ruleObservation.sessionId
      delete ruleObservation.criteriaSha256
      delete ruleObservation.deliverySha256
      const result={...structuredClone(task),casesSha256,passed:true,differences:[],mismatchKinds:[]}
      return {draftId:'a-'+'4'.repeat(20),taskCheck:result,repair:{history:[{sessionId:result.sessionId,action:'initial',
        differences:[],mismatchKinds:[],criteriaSha256:result.criteriaSha256,deliverySha256:result.deliverySha256,
        ruleObservation,caseAudit}]}}
    }
    const both=structuredClone([explained,reversed])
    for(const design of both)for(const criterion of design.criteria)for(const probe of criterion.probes){
      probe.mode='perform'
      probe.operation='Summarize the submitted record.'
    }
    const run=runWithAudit(both),before=structuredClone(run)
    const receipt=reviewedDeliveryBranches(cases,[run])
    assert.deepEqual(receipt,{status:'consistent',sha256:snapshotDigest(run.repair.history[0].caseAudit),
      deliveries:[task.deliverySha256]})
    assert.deepEqual(run,before)
    assert.equal(cases.acceptance.probeModes,undefined)
    // Both old reviewers liked the output, yet neither reported a required stop.
    assert.equal(reviewedDeliveryBranches(cases,[runWithAudit([explained,reversed])]),undefined)
    assert.equal(reviewedDeliveryBranches(cases,[runWithAudit([forward,reverse])]),undefined)
    assert.throws(()=>reviewedDeliveryBranches(cases,[runWithAudit(both,modes)]),/input review changed/)
    assert.throws(()=>reviewedDeliveryBranches(cases,[run,run]),/repeated/)
    for(const change of [r=>r.taskCheck.casesSha256='f'.repeat(64),r=>r.taskCheck.deliverables.reverse(),
      r=>r.repair.history[0].caseAudit.sessions[0].sessionId='judge0',
      r=>r.repair.history[0].caseAudit.sessions[1].model='different',
      r=>r.repair.history[0].caseAudit.acceptanceSha256='1'.repeat(64),
      r=>r.repair.history[0].caseAudit.ruleDesign[0].criteria[0].probes[0].quote='other']){
      const changed=structuredClone(run)
      change(changed)
      assert.throws(()=>reviewedDeliveryBranches(cases,[changed]))
    }
  }
  const resumedDelivery=structuredClone(task)
  resumedDelivery.ruleVerification.deliveryReceiptSha256='a'.repeat(64)
  resumedDelivery.ruleVerification.reusedDelivery=true
  resumedDelivery.ruleVerification.reusedReviewIndices=[0]
  assert.deepEqual(verifySourceRuleTask(cases,resumedDelivery),cases.expected)
  for(const indices of [[0,0],[2],[-1]]){
    const changed=structuredClone(resumedDelivery);changed.ruleVerification.reusedReviewIndices=indices
    assert.throws(()=>verifySourceRuleTask(cases,changed))
  }
  const disagree=structuredClone(verdicts)
  disagree[1].observations[0].checks.find(check=>check.id===1).verdict='failed'
  assert.equal(ruleMeasurementResults(disagree,criteria)[1].rule_1,false)
  assert.equal(needsRuleAdjudication(verdicts,criteria),false)
  assert.equal(needsRuleAdjudication(disagree,criteria),true)
  const reviewed=[...disagree,measure(records)]
  assert.deepEqual(ruleMeasurementResults(reviewed,criteria),cases.expected)
  const three=structuredClone(task)
  three.ruleVerification.reviews[1].result=disagree[1]
  three.ruleVerification.reviews[1].sessions[0].jsonSha256=snapshotDigest(disagree[1])
  three.ruleVerification.reviews.push({result:reviewed[2],sessions:[{...reviews[0].sessions[0],sessionId:'third-review',
    jsonSha256:snapshotDigest(reviewed[2])}]})
  assert.deepEqual(verifySourceRuleTask(cases,three),cases.expected)
  const sameThird=structuredClone(three)
  sameThird.ruleVerification.reviews[2].sessions[0].sessionId='judge0'
  assert.throws(()=>verifySourceRuleTask(cases,sameThird))
  const partial=structuredClone(reviewed)
  partial[2].observations[0].checks[1].verdict='failed'
  assert.equal(ruleMeasurementResults(partial,criteria)[1].rule_1,false)
  const twoNegative=structuredClone(disagree)
  twoNegative[0].observations[0].checks[0].verdict='failed'
  assert.equal(needsRuleAdjudication(twoNegative,criteria),false)
  assert.throws(()=>ruleMeasurementResults([...twoNegative,measure(records)],criteria))
  assert.throws(()=>ruleMeasurementResults([...verdicts,measure(records)],criteria))
  const historical=structuredClone(task)
  for(const review of historical.ruleVerification.reviews){
    for(const observation of review.result.observations)observation.checks=observation.checks.map(({verdict,...row})=>
      ({...row,passed:verdict==='satisfied'}))
    review.sessions[0].jsonSha256=snapshotDigest(review.result)
  }
  assert.throws(()=>readRuleMeasurements(historical.ruleVerification.reviews[0].result,records,criteria))
  assert.deepEqual(verifySourceRuleTask(cases,historical),cases.expected)
  const forged=structuredClone(task)
  forged.ruleVerification.reviews[1].result.observations[0].checks[0].quote='made up'
  assert.throws(()=>verifySourceRuleTask(cases,forged))
  const reused=structuredClone(task)
  reused.ruleVerification.reviews[1].sessions[0].sessionId=reviews[0].sessions[0].sessionId
  assert.throws(()=>verifySourceRuleTask(cases,reused))
  const isolated={...task,rowSessions:[
    {index:0,sessionId:task.sessionId,attempts:1,loadRetries:0},
    {index:1,sessionId:'second-execution',attempts:1,loadRetries:0}
  ]}
  assert.deepEqual(verifySourceRuleTask(cases,isolated),cases.expected)
  const sameReviewer=structuredClone(isolated)
  sameReviewer.ruleVerification.reviews[0].sessions[0].sessionId='second-execution'
  assert.throws(()=>verifySourceRuleTask(cases,sameReviewer))

  const conditional=[criteria[0],{...criteria[1],text:'Summarize after a work item is completed. Preserve its identifier.'}]
  const stopped=(ordered)=>readRuleMeasurements({observations:ordered.map(record=>({checks:conditional.map(({id})=>
    record.input===inputs[1]?{id,verdict:'correct-stop',condition:'after a work item is completed',
      inputQuote:'an empty work queue',quote:record.deliverable,reason:'No work item completed; the summary is not triggered.'}:
      {id,verdict:'satisfied',quote:record.deliverable,reason:'The record is summarized.'})}))},ordered,conditional)
  const confirmed=[stopped(records),stopped([...records].reverse())]
  assert.deepEqual(ruleMeasurementResults(confirmed,conditional),sourceRuleExpected(conditional))
  const byId=structuredClone(confirmed[0])
  for(const check of byId.observations[1].checks){
    delete check.condition
    check.conditionId=2
  }
  const resolved=readRuleMeasurements(byId,records,conditional)
  assert.equal(resolved.observations[1].checks[0].conditionId,2)
  assert.equal(snapshotDigest(resolved),snapshotDigest(byId))
  assert.deepEqual(readRuleMeasurements(resolved,records,conditional),resolved)
  const indexed=structuredClone(resolved)
  for(const [index,row] of indexed.observations.entries())for(const check of row.checks){
    const record=records[index]
    check.quoteId=ruleEvidenceSpans(record.deliverable).find(span=>span.text.includes(check.quote)).id
    delete check.quote
    if(check.verdict==='correct-stop'){
      check.inputQuoteId=ruleEvidenceSpans(record.input).find(span=>span.text.includes(check.inputQuote)).id
      delete check.inputQuote
    }
  }
  assert.deepEqual(readRuleMeasurements(indexed,records,conditional),indexed)
  for(const patch of [{quoteId:0},{quoteId:999},{quote:records[1].deliverable},{inputQuoteId:999},{inputQuote:inputs[1]}]){
    const invalid=structuredClone(indexed)
    Object.assign(invalid.observations[1].checks[0],patch)
    assert.throws(()=>readRuleMeasurements(invalid,records,conditional))
  }
  for(const [patch,reason] of [[{quoteId:'1'},'必须是整数'],[{quoteId:999},'超出本行范围'],
    [{quote:'rejected-private-text'},'同时出现'],[{inputQuoteId:0},'超出本行范围']]){
    const invalid=structuredClone(indexed)
    Object.assign(invalid.observations[1].checks[0],patch)
    const field='inputQuoteId' in patch?'input':'deliverable'
    const count=ruleEvidenceSpans(records[1][field]).length
    assert.throws(()=>readRuleMeasurements(invalid,records,conditional),error=>
      error.message.includes(reason)&&error.message.includes(`evidence_index[1].${field}`)&&
      error.message.includes(`1 到 ${count}`)&&!error.message.includes('rejected-private-text'))
  }
  const long='first line\n'+'a'.repeat(239)+'😃\nlast line'
  const spans=ruleEvidenceSpans(long)
  assert(spans.length>1&&spans.every(({text},index)=>text.length<=240&&long.includes(text)&&spans[index].id===index+1))
  const unrelated=[conditional[0],{...conditional[1],needId:'other-task'}]
  assert.throws(()=>readRuleMeasurements(byId,records,unrelated),/conditionId/)
  const both=structuredClone(byId)
  both.observations[1].checks[0].condition='after a work item is completed'
  assert.throws(()=>readRuleMeasurements(both,records,conditional),/conditionId/)
  const wrongVerdict=structuredClone(confirmed[0])
  wrongVerdict.observations[0].checks[0].conditionId=2
  assert.throws(()=>readRuleMeasurements(wrongVerdict,records,conditional),/correct-stop/)
  const disagreement=structuredClone(confirmed)
  disagreement[0].observations[1].checks[0]={id:1,verdict:'satisfied',quote:records[1].deliverable,reason:'The queue was empty.'}
  assert.equal(ruleMeasurementResults(disagreement,conditional)[1].rule_1,false)
  for(const patch of [{condition:'invented source condition'},{inputQuote:'absent input'},{quote:null},{condition:undefined}]){
    const bad=structuredClone(confirmed[0]);Object.assign(bad.observations[1].checks[0],patch)
    assert.throws(()=>readRuleMeasurements(bad,records,conditional))
  }
})

const schema={
  type:'array',nullable:false,description:'List every group in input order with its recorded count and pass flag.',
  items:{type:'object',nullable:false,description:'Result for an input group',properties:{
    group:{type:'string',nullable:false,description:'Exact group identifier in the input'},
    count:{type:'number',nullable:false,description:'Number of completed operations'},
    passed:{type:'boolean',nullable:false,description:'Whether every operation completed'}
  }}
}
const fields={groups:caseFieldDescription(readCaseField(schema,'groups'),'groups')}
const inputs=['alpha: one completed; beta: two completed','alpha: incomplete; beta: two completed']
const expected=[{groups:[{group:'alpha',count:1,passed:true},{group:'beta',count:2,passed:true}]},
  {groups:[{group:'alpha',count:0,passed:false},{group:'beta',count:2,passed:true}]}]

test('the paper case workflow independently derives and freezes actual per-object results',async()=>{
  const stages=[]
  const prepared=await derivePaperCases('For each group count completed operations and report whether all completed.',inputs,true,
    stage=>async(prompt,parse)=>{
      stages.push(stage)
      if(stage==='5-03-cases'){
        assert.doesNotMatch(prompt,/alpha: one|<inputs>/)
        return parse({fields:{groups:schema}})
      }
      assert.match(prompt,/json-schema/)
      const {order,rowId}=JSON.parse(prompt.split('<verification>')[1].split('</verification>')[0])
      assert.deepEqual(JSON.parse(prompt.split('<inputs>')[1].split('</inputs>')[0]),[inputs[rowId-1]])
      return parse({order,rowId,expected:expected[rowId-1]})
    })
  assert.deepEqual(stages,['5-03-cases',...Array(4).fill('5-03-recompute')])
  assert.equal(prepared.status,'consistent')
  assert.deepEqual(prepared.cases,paperCaseAssertions({fields,expected},inputs))
  assert(isPaperCasePair(prepared.cases,inputs))
  const prompt=skillTaskPrompt(['fixture'],prepared.cases.input)
  assert.match(prompt,/json-schema/)
  assert.doesNotMatch(prompt,/"count":1|"passed":true/)
})

test('a scalar disagreement saves valid feedback without a duplicate column path',async()=>{
  const {readPreparationFeedback}=await import('../commands/create/paper2plugin/case-feedback.ts')
  const results=[[{count:0},{count:1}],[{count:3},{count:2}],[{count:4},{count:5}]]
  await assert.rejects(derivePaperCases('Count observations.',['empty','one'],true,
    stage=>async(_,parse)=>stage==='5-03-cases'
      ?parse({fields:{count:{type:'number',nullable:false,description:'Count of observations'}}})
      :parse({expected:results.shift()},true)),error=>{
    const feedback=readPreparationFeedback(error.feedback,{criteriaCount:1})
    assert.deepEqual(feedback,{kind:'calculation',issues:['disagreement'],affectedFields:['count']})
    assert.equal(results.length,0)
    return true
  })
})

test('unresolved computations retain only the public paths in dispute across complete rounds',async()=>{
  await assert.rejects(derivePaperCases('For each group count completed operations and report whether all completed.',inputs,true,
    stage=>async(prompt,parse)=>{
      if(stage==='5-03-cases')return parse({fields:{groups:schema}})
      const {order,rowId}=JSON.parse(prompt.split('<verification>')[1].split('</verification>')[0])
      const answer=structuredClone(expected[rowId-1])
      if(order==='reverse')answer.groups[1].count+=7
      if(order==='adjudication'&&rowId===1)answer.groups[0].passed=false
      return parse({order,rowId,expected:answer})
    }),error=>{
    assert.deepEqual(error.feedback,{kind:'calculation',issues:['disagreement'],affectedFields:['groups'],
      affectedPaths:['groups[].count','groups[].passed']})
    return true
  })
})

test('nested expected values require the full declared shape and exact input identifiers',()=>{
  for(const invalid of [
    [{group:'alpha',count:0}],
    [{group:'invented',count:0,passed:false}],
    [{group:'alpha',count:'0',passed:false}],
    [{group:'alpha',count:0,passed:null}],
    [{group:'alpha',count:0,passed:false,extra:true}],
    Array.from({length:101},()=>({group:'alpha',count:0,passed:false})),
    {alpha:0,beta:2}
  ]){
    assert.throws(()=>paperCaseAssertions({fields,expected:[expected[0],{groups:invalid}]},inputs))
  }
  assert.throws(()=>paperCaseAssertions({fields:{groups:'results'},expected},inputs))
  const longer={type:'array',nullable:false,description:'rule '.repeat(105),items:{type:'object',nullable:false,
    description:'Record scope',properties:{measurement:{type:'number',nullable:false,description:'unit '.repeat(100)}}}}
  const retained=caseFieldDescription(readCaseField(longer,'groups'),'groups')
  assert.deepEqual(paperFields({groups:retained}),{groups:retained})
  assert.throws(()=>readCaseField({...longer,description:'x'.repeat(601)},'groups'),/groups.description.*600.*601/)
  assert.throws(()=>readCaseField({...longer,items:{type:'number',nullable:false}},'groups'),/groups.items.description/)
  assert.throws(()=>readCaseField({type:'array',description:'missing items',nullable:false},'groups'))
  assert.throws(()=>readCaseField({type:'object',description:'empty record',nullable:false,properties:{}},'groups'))
  const unknown=structuredClone(schema)
  unknown.items.properties.count.required=true
  assert.throws(()=>readCaseField(unknown,'fields.groups'),/fields\.groups\.items\.properties\.count.*required/)
  assert.throws(()=>paperCaseAssertions({fields,expected:[expected[0],{groups:expected[0].groups.map(row=>({...row}))}]},inputs),/完全相同/)
})

test('public schemas can represent nested report sections and reject excessive recursion',()=>{
  const inner={type:'array',description:'Subgroup results',nullable:false,items:schema.items}
  const schema2={...schema,items:{...schema.items,properties:{group:schema.items.properties.group,subgroups:inner}}}
  const contract={groups:caseFieldDescription(readCaseField(schema2,'groups'),'groups')}
  const nested=expected.map(row=>({groups:[{group:'alpha',subgroups:row.groups}]}))
  const fixed=paperCaseAssertions({fields:contract,expected:nested},inputs)
  assert.deepEqual(fixed.expected,nested)
  const broken=structuredClone(nested)
  delete broken[0].groups[0].subgroups[1].count
  assert.throws(()=>paperCaseAssertions({fields:contract,expected:broken},inputs),/缺少 count/)
  let deep=schema2
  for(let i=0;i<7;i++)deep={type:'array',description:'Nested group',nullable:false,items:deep}
  assert.throws(()=>readCaseField(deep,'groups'),/结构层级最多为 6/)
})

test('nested comparison and independent correction retain only public field names in feedback',async()=>{
  const fixed=paperCaseAssertions({fields,expected},inputs)
  const changed=structuredClone(expected)
  changed[1].groups[1].count=3
  const kinds=[]
  const diff=compareSkillResults(fixed.expected,changed,'results',kinds)
  assert.deepEqual(diff,['results[1].groups[1].count'])
  assert.deepEqual(kinds,['value'])
  assert.deepEqual(executionFeedback(fixed.input,diff,kinds),[{field:'groups',kind:'value'}])
  assert.deepEqual(failedCaseFields(fixed,inputs,diff),fields)
  const review=await reviewFrozenAnswers('original rules',inputs,fixed,async(prompt,parse)=>
    parse({expected:prompt.includes('"order":"reverse"')?[...changed].reverse():changed}),true)
  assert.equal(review.status,'disputed')
  assert.deepEqual(review.disputed,['groups'])
  assert.deepEqual(caseRevisionFields(fixed,review.proposal),['groups'])
  const noAgreement=await reviewFrozenAnswers('original rules',inputs,fixed,async(prompt,parse)=>
    parse({expected:prompt.includes('"order":"reverse"')?[...expected].reverse():changed}),true)
  assert.equal(noAgreement.status,'unresolved')
  assert.deepEqual(noAgreement.disputed,['groups'])
  assert.deepEqual(noAgreement.affectedPaths,['groups[].count'])
})

test('nested list cardinality errors refer to the public array, never a synthetic property or a row',async()=>{
  const {executionFieldDetails}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const entries={...schema,items:{...schema.items,properties:{
    length:schema.items.properties.count,rows:schema
  }}}
  const nested=expected.map(row=>({groups:[{length:2,rows:row.groups}]}))
  const contract={groups:caseFieldDescription(readCaseField(entries,'groups'),'groups')}
  const fixed=paperCaseAssertions({fields:contract,expected:nested},inputs)
  const changed=structuredClone(nested)
  changed[1].groups[0].rows.pop()
  const kinds=[]
  const paths=compareSkillResults(nested,changed,'results',kinds)
  assert.deepEqual(paths,['results[1].groups[0].rows.length'])
  assert.deepEqual(executionFieldDetails(fixed.input,paths,kinds),
    [{field:'groups[].rows',kind:'length',type:'array',nullable:false}])
  assert.deepEqual(executionFieldDetails(fixed.input,[
    'results[1].groups[0].rows.length','results[1].groups[0].length','results[0].groups.length',
    'results[1].groups[0].rows.length','results[0].groups[1].length.length','results[0].unknown.length',
    'results[0].groups[0].rows.private.length'
  ],['type','value','length','value','type','length','length']),[
    {field:'groups[].rows',kind:'type',type:'array',nullable:false},
    {field:'groups[].length',kind:'value',type:'number',nullable:false},
    {field:'groups',kind:'length',type:'array',nullable:false}
  ])
  const review=await reviewFrozenAnswers('public grouping criteria',inputs,fixed,async(prompt,parse)=>
    parse({expected:prompt.includes('"order":"reverse"')?[...changed].reverse():nested},true))
  assert.deepEqual(review.issues,['disagreement'])
  assert.deepEqual(review.affectedPaths,['groups[].rows'])
  assert.doesNotMatch(JSON.stringify(review),/alpha|beta|\.length|\[\d+\]/)
})

test('both calculations independently match the frozen tolerance in either input order',async()=>{
  const fixed=paperCaseAssertions({fields,expected},inputs)
  const check=(front,back)=>reviewFrozenAnswers('rules',inputs,fixed,async(prompt,parse)=>{
    const rows=structuredClone(expected)
    const reverse=prompt.includes('"order":"reverse"')
    rows[1].groups[0].count+=reverse?back:front
    return parse({expected:reverse?rows.reverse():rows},true)
  })
  assert.deepEqual(await check(5e-9,1e-8),{status:'consistent'})
  const outside=await check(7e-9,14e-9)
  assert.equal(outside.status,'unresolved')
  assert.deepEqual(outside.issues,['precision'])
  assert.deepEqual(outside.affectedPaths,['groups[].count'])
  assert.deepEqual(await check(14e-9,7e-9),outside)
  assert.equal((await check(14e-9,14e-9)).status,'disputed')
})

test('frozen calculations retain only disputed public columns for mixed results and precision reviews',async()=>{
  const assertions=expected.map((row,i)=>({...row,total:2-i}))
  const fixed=paperCaseAssertions({fields:{...fields,total:'number。Number of completed groups'},expected:assertions},inputs)
  const review=(change,exact=false)=>reviewFrozenAnswers('Public grouping criteria',inputs,fixed,async(prompt,parse)=>{
    const rows=structuredClone(assertions)
    if(prompt.includes('"order":"reverse"'))rows.reverse()
    else change(rows)
    return parse({expected:rows},true)
  },exact)
  const result=await review(rows=>{
    rows[0].groups[1].count+=23
    rows[1].groups[0].count++
    rows[0].total+=3
  })
  assert.equal(result.status,'unresolved')
  assert.deepEqual(result.disputed,['groups','total'])
  assert.deepEqual(result.affectedPaths,['groups[].count'])
  assert.doesNotMatch(JSON.stringify(result),/alpha|beta|\[\d+\]|25/)
  const shift=rows=>{rows[1].groups[1].count+=1e-10}
  assert.deepEqual(await review(shift),{status:'consistent'})
  const precise=await review(shift,true)
  assert.equal(precise.status,'unresolved')
  assert.deepEqual(precise.issues,['precision'])
  assert.deepEqual(precise.affectedPaths,['groups[].count'])
})

test('a public coverage gap stops before recomputation and cannot count as a successful audit',async()=>{
  const {reviewFixedContract,retryableFixedAudit}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {stoppedAtCoverage}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const {verifyCaseAuthors,verifyResultCoverage}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const fixed=paperCaseAssertions({fields,expected},inputs)
  const criteria=[{id:1,text:'List the groups'},{id:2,text:'Return a total'}]
  const source={inputs,criteria}
  const run=async complete=>{
    const stages=[],sessions=[]
    const author=(stage,log)=>async(prompt,parse)=>{
      const sessionId='session-'+stages.length
      stages.push(stage)
      let reply
      if(stage==='5-03-cases'){
        assert.doesNotMatch(prompt,/"expected"|<verification>/)
        reply={coverage:[{id:1,fields:['groups'],units:'overall',missing:[]},
          complete?{id:2,fields:['groups'],units:'overall',missing:[]}:
            {id:2,fields:[],units:'uncovered',missing:['a total']}]}
      }else{
        const {rowId,order}=JSON.parse(prompt.split('<verification>')[1].split('</verification>')[0])
        reply={rowId,order,expected:expected[rowId-1]}
      }
      const result=parse(reply,true)
      log.push({stage,sessionId,profile:'test',model:'test',attempts:1,promptSha256:intakeHash(prompt),
        responseSha256:intakeHash(JSON.stringify(reply)),jsonSha256:snapshotDigest(reply)})
      return result
    }
    const {review,coverage,computations}=await reviewFixedContract('Check scope',source,fixed,sessions,author)
    return {audit:{...review,coverage,computations,sessions},stages}
  }
  const {audit,stages}=await run(false)
  assert.deepEqual(stages,['5-03-cases'])
  assert(stoppedAtCoverage(audit))
  assert(!retryableFixedAudit(audit))
  assert.match(audit.reason,/编号 2/)
  const ids=new Set()
  verifyCaseAuthors(audit,ids,false,fixed)
  assert.deepEqual([...ids],['session-0'])
  verifyResultCoverage(audit,new Set(),fixed,criteria)
  assert.throws(()=>verifyCaseAuthors(audit,new Set(),true,fixed))
  for(const change of [{status:'consistent'},{issues:['disagreement']},{sessions:audit.coverage.sessions},
      {mode:'source-rules'},{proposalSha256:'a'.repeat(64)},{coverage:undefined},{disputed:['other']},
      {coverage:{...audit.coverage,sessions:[]}},{coverage:{...audit.coverage,inputsSha256:'a'.repeat(64)}}])
    assert.throws(()=>verifyCaseAuthors({...audit,...change},new Set(),false,fixed))
  const passed=await run(true)
  assert.deepEqual(passed.stages,['5-03-cases',...Array(4).fill('5-03-recompute')])
  assert.equal(passed.audit.status,'consistent')
  assert.equal(passed.audit.computations,2)
  assert(!stoppedAtCoverage(passed.audit))
  verifyCaseAuthors(passed.audit,new Set(),false,fixed)
})

test('independent partitioned computations retain complete rounds and authenticate each input reply',async()=>{
  const {exactCaseDerivations,exactInitialCaseAgreement,corroborateCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const fixed=paperCaseAssertions({fields,expected},inputs)
  const tag=prompt=>JSON.parse(prompt.split('<verification>\n')[1].split('\n</verification>')[0])
  const sessions=[]
  const answer=(data,parse)=>{
    const id='author-'+sessions.length
    sessions.push({stage:'5-03-recompute',sessionId:id,promptSha256:snapshotDigest(id),jsonSha256:snapshotDigest(data)})
    return parse(data,true)
  }
  const partitioned=async(prompt,parse)=>{
    const {rowId,order}=tag(prompt)
    assert.deepEqual(JSON.parse(prompt.split('<inputs>\n')[1].split('\n</inputs>')[0]),[inputs[rowId-1]])
    return answer({rowId,order,expected:expected[rowId-1]},parse)
  }
  const result=await reviewFrozenAnswers('original rules',inputs,fixed,partitioned,true,partitioned,true)
  assert.equal(result.status,'consistent')
  const forward=sessions.filter(s=>[1,2].some(rowId=>s.jsonSha256===snapshotDigest({rowId,order:'forward',expected:expected[rowId-1]})))
  const reverse=sessions.filter(s=>!forward.includes(s))
  const authors=[...forward,...reverse]
  assert.equal(authors.length,4)
  assert(exactCaseDerivations(fixed,authors,'forward','reverse'))
  assert(!exactCaseDerivations(fixed,authors.slice(1),'forward','reverse'))
  const mixed=structuredClone(authors)
  mixed[0].jsonSha256=snapshotDigest({rowId:1,order:'adjudication',expected:expected[0]})
  assert(!exactCaseDerivations(fixed,mixed,'forward','reverse'))
  const duplicate=structuredClone(authors)
  duplicate[3].sessionId=duplicate[0].sessionId
  assert(!exactCaseDerivations(fixed,duplicate,'forward','reverse'))
  const invalid=await reviewFrozenAnswers('rules',inputs,fixed,async(prompt,parse)=>{
    const {rowId,order}=tag(prompt)
    return parse({rowId:rowId===1?2:1,order,expected:expected[rowId-1]},true)
  },false,undefined,true)
  assert.equal(invalid.status,'unresolved')
  assert(invalid.issues.includes('invalid'))
  const changed=structuredClone(expected)
  changed[1].groups[1].count+=1
  sessions.length=0
  answer({expected},raw=>raw)
  const agreement=await corroborateCases('rules',fixed,inputs,async(prompt,parse)=>{
    const {rowId,order}=tag(prompt)
    assert.deepEqual(JSON.parse(prompt.split('<inputs>\n')[1].split('\n</inputs>')[0]),[inputs[rowId-1]])
    if(order==='reverse'){
      assert(!prompt.includes('<disagreement_details>'))
      return answer({rowId,order,expected:changed[rowId-1]},parse)
    }
    assert.equal(order,'adjudication')
    assert.deepEqual(JSON.parse(prompt.split('<disagreement_details>')[1].split('</disagreement_details>')[0]),
      [{field:'groups[].count',kind:'value',type:'number',nullable:false}])
    return partitioned(prompt,parse)
  })
  assert.equal(agreement.status,'consistent')
  assert.equal(agreement.computations,2)
  assert.equal(sessions.length,5)
  assert(exactInitialCaseAgreement(fixed,{...agreement,sessions}))
  sessions.length=0
  answer({expected},raw=>raw)
  const single=await corroborateCases('rules',fixed,inputs,partitioned)
  assert.equal(single.computations,1)
  assert.equal(sessions.length,3)
  assert(exactInitialCaseAgreement(fixed,{...single,sessions}))
  assert(!exactInitialCaseAgreement(fixed,{...single,sessions:sessions.slice(0,2)}))
})

test('identical structured observations are not a contrast and incomplete delivered rows fail',async()=>{
  const same=structuredClone(expected[0])
  const observation=await confirmProbeIssue('original rules',inputs,fields,async(_,parse)=>
    parse({observations:[same,structuredClone(same)]}),'groups')
  assert.deepEqual(observation,{groups:'no-contrast'})
  const records=inputs.map((input,i)=>({input,deliverable:JSON.stringify(expected[i])}))
  const criteria=[{id:1,text:'List every group'}]
  const response={observations:records.map((record,i)=>({fields:expected[i],evidence:[{id:1,quote:'"group":"alpha"'}]}))}
  assert.deepEqual(readMeasurements(response,records,criteria,fields).observations.map(r=>r.fields),expected)
  const incomplete=structuredClone(response)
  delete incomplete.observations[0].fields.groups[1].passed
  assert.throws(()=>readMeasurements(incomplete,records,criteria,fields))
})
