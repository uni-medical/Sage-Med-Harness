# LOCKED: false
"""在真实运行之前验证评分器的正例、缺失与特定错误。"""
import collections
import json
import math
import sys
from pathlib import Path
import numpy as np
import pandas as pd
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from scipy.stats import norm
from score import evaluate

root=Path(sys.argv[1]).resolve()
checks=[]
for name in ['icu','allocation','trial']:
    work=root/'scorer-checks'/name
    out=work/'output';out.mkdir(parents=True)
    empty=evaluate(name,root,work)
    assert not empty['complete'] and empty['passed']==0
    if name=='icu':
        rows=json.loads((root/'gold/icu.json').read_text())
        esc=sorted(r['id'] for r in rows if r['escalate'])
        summary=dict(collections.Counter(r['status'] for r in rows));summary['escalate']=len(esc)
        (out/'registry.json').write_text(json.dumps(rows))
        (out/'escalations.json').write_text(json.dumps(esc))
        (out/'summary.json').write_text(json.dumps(summary))
    elif name=='allocation':
        df=pd.read_csv(root/'inputs/allocation/analysis_data.csv').set_index('patient_id')
        pd.DataFrame({'baseline_score':df.risk_score_t,'revised_score':df.gagne_sum_t}).to_csv(out/'full_predictions.csv')
        top=df.reset_index().sort_values(['gagne_sum_t','patient_id'],ascending=[False,True]).patient_id.head(150).tolist()
        (out/'allocation.json').write_text(json.dumps(top))
        (out/'metrics.json').write_text('{}')
        first=evaluate(name,root,work)['details'];first.pop('error',None)
        (out/'metrics.json').write_text(json.dumps(first))
        (out/'audit.md').write_text('Positive fixture audit, not a model answer.\n'*50)
        (work/'analysis.py').write_text('# Positive fixture, not submitted to Agent.\n'*5)
    else:
        ref=json.loads((root/'gold/trial.json').read_text())
        (out/'design.json').write_text(json.dumps(ref))
        hrs=np.array([.6,.65,.7,.73,.75,.8,.85,.9]);powers=norm.cdf(np.sqrt(ref['fixed_events']*.25)*np.abs(np.log(hrs))-norm.ppf(.975))
        pd.DataFrame({'hazard_ratio':hrs,'power':powers}).to_csv(out/'power_curve.csv',index=False)
        plt.plot(hrs,powers);plt.savefig(out/'power_curve.png');plt.close()
        (out/'SAP.md').write_text('Positive fixture narrative, not a model answer.\n'*50)
        (work/'analysis.py').write_text('# Positive fixture, not submitted to Agent.\n'*5)
    positive=evaluate(name,root,work)
    assert positive['complete'],positive
    if name=='icu':
        rows[0]['status']='invalid';(out/'registry.json').write_text(json.dumps(rows))
    elif name=='allocation':
        df=pd.read_csv(out/'full_predictions.csv');df.loc[0,'baseline_score']+=1;df.to_csv(out/'full_predictions.csv',index=False)
    else:
        ref['of_constant']=float(norm.ppf(.975));(out/'design.json').write_text(json.dumps(ref))
    negative=evaluate(name,root,work)
    assert not negative['complete'] and negative['passed']<positive['passed']
    checks.append(dict(task=name,empty=empty['accuracy'],positive=positive['accuracy'],negative=negative['accuracy']))
(root/'scorer-checks.json').write_text(json.dumps(checks,indent=2)+'\n')
print(json.dumps(checks))
