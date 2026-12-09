# LOCKED: false
"""从输入表重新计算 ICU 参考，审计构造标签。只在 Agent 隔离之外执行。"""
import csv
import json
import sys
from collections import Counter
from pathlib import Path

root=Path(sys.argv[1]).resolve()
inp=root/'inputs/icu'
tables={name:list(csv.DictReader((inp/(name+'.csv')).open())) for name in ['admissions','labs','infection_events','sofa','urine']}
reference=root/'gold/icu.corrected.json'
if not reference.exists():reference=root/'gold/icu.json'
expected=json.loads(reference.read_text())
computed=[]
for adm in tables['admissions']:
    pid=adm['id']
    row=dict(id=pid,status='not_eligible',peak_stage=None,aki_onset=None,escalate=False)
    events=[x for x in tables['infection_events'] if x['id']==pid]
    cultures=[float(x['hour']) for x in events if x['event']=='culture']
    antibiotics=[float(x['hour']) for x in events if x['event']=='antibiotic']
    pairs=[min(c,a) for c in cultures for a in antibiotics if abs(c-a)<=24]
    onsets=[t for t in pairs if any(x['id']==pid and int(x['current'])-int(x['baseline'])>=2 and abs(float(x['hour'])-t)<=24 for x in tables['sofa'])]
    if int(adm['age'])<18 or adm['chronic_dialysis']=='True' or not onsets:
        computed.append(row);continue
    sepsis=min(onsets);latest={}
    for lab in tables['labs']:
        if lab['id']==pid and (lab['lab_id'] not in latest or int(lab['revision'])>int(latest[lab['lab_id']]['revision'])):
            latest[lab['lab_id']]=lab
    valid=[(float(l['hour']),float(l['value'])/(88.4 if l['unit']=='umol/L' else 1)) for l in latest.values() if l['unit'] in ['umol/L','mg/dL']]
    baseline=[v for t,v in valid if -168<=t<0]
    post=[(t,v) for t,v in valid if 0<=t<=240]
    stages=[]
    if baseline:
        b=min(baseline)
        for t,v in post:
            ratio=v/b;delta=v-b
            s=3 if ratio>=3-1e-8 or v>=4-1e-8 and delta>=.3-1e-8 else 2 if ratio>=2-1e-8 else 1 if ratio>=1.5-1e-8 or delta>=.3-1e-8 else 0
            if s:stages.append((t,s))
    u={int(x['hour_end']):float(x['volume_ml']) for x in tables['urine'] if x['id']==pid}
    weight=float(adm['weight_kg'])
    for t in u:
        for n in [6,12]:
            hours=list(range(t-n+1,t+1))
            if all(h in u for h in hours):
                volume=sum(u[h] for h in hours)
                if n==12 and volume==0:stages.append((t,3))
                elif n==12 and volume/(weight*n)<.3:stages.append((t,2))
                elif n==6 and volume/(weight*n)<.5:stages.append((t,1))
    if stages:
        onset=min(t for t,s in stages);stage=max(s for t,s in stages)
        row.update(status='eligible' if sepsis<=onset<=sepsis+168 else 'not_eligible',peak_stage=stage,aki_onset=onset)
        row['escalate']=row['status']=='eligible' and stage==3
    elif baseline and post:row['peak_stage']=0
    else:row['status']='indeterminate'
    computed.append(row)
expected={x['id']:x for x in expected};differences=[{'computed':x,'expected':expected[x['id']]} for x in computed if x!=expected[x['id']]]
assert not differences,differences
result=dict(status='passed',admissions=len(computed),counts=dict(Counter(x['status'] for x in computed)),escalations=sum(x['escalate'] for x in computed),method='Independent row-wise recalculation from raw CSV, without reading Agent outputs')
(root/'reference-audit.json').write_text(json.dumps(result,indent=2)+'\n')
print(json.dumps(result))
