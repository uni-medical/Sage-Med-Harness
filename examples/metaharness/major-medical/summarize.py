# LOCKED: false
"""在全部会话结束后统一修正评分，并从 SDK 事件统计实际组件使用。"""
import collections
import hashlib
import json
import shutil
import statistics
import sys
from pathlib import Path
from score import evaluate

root=Path(sys.argv[1]).resolve()
paired=root/'paired'
protocol=json.loads((root/'protocol.json').read_text())
tasks=protocol.get('tasks',['icu','trial','allocation'])
expected_runs=len(protocol['runIds']) if protocol.get('runIds') else 2*protocol.get('repeats',2)*len(tasks)
assert len(list(paired.glob('*/summary.json')))==expected_runs,'All pre-specified runs must finish before final scoring'
if protocol.get('runIds'):assert {p.parent.name for p in paired.glob('*/summary.json')}==set(protocol['runIds']),'Unexpected run IDs'
assert json.loads((root/'reference-audit.json').read_text())['status']=='passed'
corrected=root/'corrected-reference'
(corrected/'gold').mkdir(parents=True,exist_ok=True)
if not (corrected/'inputs').exists():(corrected/'inputs').symlink_to('../inputs',target_is_directory=True)
icu_reference=root/'gold/icu.corrected.json'
if not icu_reference.exists():icu_reference=root/'gold/icu.json'
shutil.copy2(icu_reference,corrected/'gold/icu.json')
shutil.copy2(root/'gold/trial.json',corrected/'gold/trial.json')
results=[]
retry_policy=root/'transport-retries.json'
retry_runs=json.loads(retry_policy.read_text())['runs'] if retry_policy.exists() else {}

# 数据：一个实际 DSH 会话事件。算法：合计回复和模型压缩，不把缓存、事件副本重复计入。
def sdk_usage(events):
    messages=[e.get('data',{}) for e in events if e.get('type') in ['assistant/message','compaction/summary']]
    values=[m['usage'] for m in messages if isinstance(m.get('usage'),dict)]
    cached=sum(v.get('cacheReadTokens',0)+v.get('cacheWriteTokens',0) for v in values)
    reported_compactions={e['data']['compactionId'] for e in events if e.get('type')=='compaction/summary' and isinstance(e['data'].get('usage'),dict)}
    unreported_failed_compactions=sum(e.get('type')=='compaction/end' and bool(e.get('data',{}).get('error')) and e['data']['compactionId'] not in reported_compactions for e in events)
    return dict(inputTokens=sum(v.get('inputTokens',0) for v in values)+cached,outputTokens=sum(v.get('outputTokens',0) for v in values),
                totalTokens=sum(v.get('totalTokens',v.get('inputTokens',0)+v.get('outputTokens',0)+v.get('cacheReadTokens',0)+v.get('cacheWriteTokens',0)) for v in values),
                cachedInputTokens=cached,modelCalls=len(values),messagesWithoutUsage=len(messages)-len(values),
                compactionModelCalls=sum(e.get('type')=='compaction/summary' and isinstance(e.get('data',{}).get('usage'),dict) for e in events),
                compactionTokens=sum(e['data']['usage'].get('totalTokens',0) for e in events if e.get('type')=='compaction/summary' and isinstance(e.get('data',{}).get('usage'),dict)),
                unreportedFailedCompactions=unreported_failed_compactions)


# 数据：子会话的完整事件或中断前通知。算法：完整事件优先，尾部未写完的通知不计入已上报用量。
def child_events(directory):
    complete=directory/'events.json'
    if complete.exists():return json.loads(complete.read_text()),'events.json'
    stream=directory/'notifications.jsonl';events=[]
    if stream.exists():
        for line in stream.read_text().splitlines():
            try:n=json.loads(line)
            except json.JSONDecodeError:continue
            if n.get('method')=='session.event':events.append(n['params']['event'])
    return events,'notifications.jsonl'


for run in sorted(paired.iterdir()):
    if not (run/'summary.json').exists():continue
    initial=run
    if run.name in retry_runs:
        prior=json.loads((run/'evidence/result.json').read_text())['events']
        assert not any(e.get('type') in ['assistant/message','tool/call'] for e in prior),'Only transport failures before task execution may be retried'
        endings=[e['data']['reason'] for e in prior if e.get('type')=='turn/end']
        assert endings and endings[-1].get('error',{}).get('code')=='TIMEOUT'
        run=(root/retry_runs[run.name]).resolve()
        assert run.is_relative_to(root) and (run/'summary.json').exists(),'Documented retry must have finished'
    summary=json.loads((run/'summary.json').read_text())
    prior_elapsed=json.loads((initial/'summary.json').read_text()).get('elapsedMs') if initial!=run else 0
    scored=evaluate(summary['task'],corrected,run/'work')
    (run/'score.corrected.json').write_text(json.dumps(scored,indent=2)+'\n')
    result_path=run/'evidence/result.json'
    result=json.loads(result_path.read_text()) if result_path.exists() else {'events':[]}
    events=result['events'];calls=[x['data'] for x in events if x.get('type')=='tool/call']
    tool_counts=dict(collections.Counter(x['name'] for x in calls))
    chosen=[{'tool':x['name'],'arguments':x.get('arguments')} for x in calls if x['name'] in ['skill','med_cli']]
    reported_usage=[x['data']['usage'] for x in events if x.get('type') in ['assistant/message','compaction/summary'] and 'usage' in x['data']]
    main_usage=[x['data']['usage'] for x in events if x.get('type')=='assistant/message' and 'usage' in x['data']]
    usage=summary['usage']
    if usage:
        # 兼容旧回执漏计压缩的情况，保留原回执并按完整事件重算，不估算未返回用量。
        assert usage['totalTokens'] in [sum(x['totalTokens'] for x in main_usage),sum(x['totalTokens'] for x in reported_usage)],'Token accounting inconsistent with SDK totals'
        cached=sum(x.get('cacheReadTokens',0)+x.get('cacheWriteTokens',0) for x in reported_usage)
        usage={**usage,'inputTokens':sum(x.get('inputTokens',0) for x in reported_usage)+cached,
               'outputTokens':sum(x.get('outputTokens',0) for x in reported_usage),'cachedInputTokens':cached,
               'totalTokens':sum(x['totalTokens'] for x in reported_usage),'modelCalls':len(reported_usage),
               'conversationModelCalls':len(main_usage),'compactionModelCalls':len(reported_usage)-len(main_usage),
               'compactionTokens':sum(x['totalTokens'] for x in reported_usage)-sum(x['totalTokens'] for x in main_usage)}
    headers=[x['data']['header'] for x in events if x.get('type')=='request/header']
    visible_tools=[]
    if headers:
        value=headers[0].get('tools',[])
        visible_tools=[t.get('name',t.get('function',{}).get('name')) for t in value] if isinstance(value,list) else list(value)
    body='\n'.join(json.dumps(x) for x in events if x.get('type')=='user/message')
    skill={'icu':'defining-cohort-phenotypes','trial':'group-sequential-design','allocation':'analyze-stats'}[summary['task']]
    observations=dict(toolCalls=tool_counts,selectedToolCalls=chosen,selectedSkillVisible=skill in body,medCliVisible='med_cli' in visible_tools,
                      explicitToolErrors=sum(bool(x.get('data',{}).get('message',{}).get('isError')) for x in events if x.get('type')=='tool/result'))
    endings=[e['data'].get('reason') for e in events if e.get('type')=='turn/end']
    observations['lastTurnReason']=endings[-1] if endings else None
    breakdown=[]
    if protocol.get('ecosystemMode')=='agentic':
        store=run/'ecosystem/harnesses'
        breakdown=[dict(kind='parent',path='evidence/result.json',usage=sdk_usage(events))]
        child_calls=[]
        for directory in sorted(store.glob('*/runs/run-*')):
            child,source=child_events(directory)
            breakdown.append(dict(kind='child',path=str((directory/source).relative_to(run)),usage=sdk_usage(child),resultAvailable=(directory/'result.json').exists()))
            child_calls.extend(e['data'] for e in child if e.get('type')=='tool/call')
        for file in sorted((store/'_model-calls').glob('*.json')):
            call=json.loads(file.read_text());u=call['usage']
            breakdown.append(dict(kind='generation-api',path=str(file.relative_to(run)),usage={**u,'modelCalls':1,'messagesWithoutUsage':0}))
        usage={key:sum(item['usage'].get(key,0) or 0 for item in breakdown) for key in ['inputTokens','outputTokens','totalTokens','cachedInputTokens','modelCalls','messagesWithoutUsage','compactionModelCalls','compactionTokens','unreportedFailedCompactions']}
        usage.update(accounting='reported',scope='parent+children+generation-api',isLowerBound=True,unknownInterruptedUsageNotEstimated=True,unknownFailedCompactionUsageNotEstimated=True)
        workflow=[]
        for call in calls:
            if call['name']!='med_cli':continue
            try:
                args=json.loads(call['arguments']) if isinstance(call['arguments'],str) else call['arguments']
                workflow.append(args['args'])
            except (json.JSONDecodeError,KeyError,TypeError):continue
        observations.update(workflowCalls=workflow,childToolCalls=dict(collections.Counter(c['name'] for c in child_calls)),
                            childSkillCalls=[c.get('arguments') for c in child_calls if c['name']=='skill'],
                            harnesses=len(list(store.glob('*/metaharness.yaml'))),assemblies=len(list(store.glob('*/assembly.json'))),
                            childSessions=sum(b['kind']=='child' for b in breakdown),
                            feedbackRecords=len({json.loads(p.read_text())['id'] for p in store.glob('*/feedback/*.json')}),
                            usageScope=usage['scope'])
    rows={**summary,'originalUsage':summary['usage'],'usage':usage,'accuracy':scored['accuracy'],'complete':scored['complete'],'checksPassed':scored['passed'],'checksTotal':scored['total'],
          'details':scored['details'],'observations':observations,'reference':'corrected-reference',
          'attemptDirectory':str(run.relative_to(root)),**({'initialTransportFailure':str(initial.relative_to(root))} if initial!=run else {}),
          'initialAttemptElapsedMs':prior_elapsed,'totalAttemptElapsedMs':(summary.get('elapsedMs') or 0)+(prior_elapsed or 0),
          **({'usageBreakdown':breakdown} if breakdown else {})}
    results.append(rows)
aggregates=[]
for task in tasks:
    group={arm:[r for r in results if r['task']==task and r['arm']==arm] for arm in ['native','enhanced']}
    summary={'task':task}
    for arm,rs in group.items():
        if not rs: continue
        summary[arm]={'meanAccuracy':statistics.mean(x['accuracy'] for x in rs),'fullPasses':sum(x['complete'] for x in rs),
                      'meanTotalTokens':statistics.mean(x['usage']['totalTokens'] for x in rs) if all(x['usage'] for x in rs) else None,
                      'meanSeconds':statistics.mean(x['elapsedMs']/1000 for x in rs) if all(x['elapsedMs'] for x in rs) else None,
                      'meanSecondsIncludingTransportAttempts':statistics.mean(x['totalAttemptElapsedMs']/1000 for x in rs) if all(x['elapsedMs'] for x in rs) else None}
    if summary.get('native',{}).get('meanTotalTokens') and summary.get('enhanced',{}).get('meanTotalTokens'):
        summary['tokenChangePercent']=(summary['enhanced']['meanTotalTokens']/summary['native']['meanTotalTokens']-1)*100
    aggregates.append(summary)
correction=root/'scoring-correction.json'
output={'_locked':False,'runs':results,'aggregate':aggregates,'scoringCorrection':json.loads(correction.read_text()) if correction.exists() else None,
        'transportRetries':json.loads(retry_policy.read_text()) if retry_policy.exists() else None}
(root/'results.json').write_text(json.dumps(output,indent=2)+'\n')
print(json.dumps(aggregates,indent=2))
