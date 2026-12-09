# LOCKED: false
"""外部确定性评分。定义、容差与正反例检查在模型运行前冻结。"""
import collections
import json
import math
import sys
from pathlib import Path
import numpy as np
import pandas as pd
from scipy.integrate import quad
from scipy.optimize import brentq
from scipy.stats import norm


# 数据：JSON 路径。算法：读取真实交付物，解析失败由上层记为失败。
def read(p):
    return json.loads(p.read_text())


# 数据：原始输入与提交目录。算法：逐例核对构造真值，并独立核对汇总和实际升级名单。
def score_icu(root, work):
    gold=read(root/'gold/icu.json')
    checks={g['id']:False for g in gold}
    checks.update(escalations=False,summary=False,unique_registry=False)
    details={}
    try:
        rows=read(work/'output/registry.json')
        by_id={x['id']:x for x in rows}
        checks['unique_registry']=len(by_id)==len(rows)==len(gold) and set(by_id)=={x['id'] for x in gold}
        for g in gold:
            p=by_id.get(g['id'],{})
            checks[g['id']]=all(k in p and p[k]==v and (not isinstance(v,bool) or type(p[k]) is bool) for k,v in g.items())
        truth={g['id'] for g in gold if g['status']=='eligible'}
        pred={x['id'] for x in rows if x.get('status')=='eligible'}
        tp=len(truth&pred)
        details={'cohort_precision':tp/len(pred) if pred else 0,'cohort_recall':tp/len(truth),'cohort_f1':2*tp/(len(truth)+len(pred)),
                 'correct_admissions':sum(checks[g['id']] for g in gold),'admissions':len(gold)}
    except Exception as e:
        details['registry_error']=str(e)
    expected_esc=sorted(g['id'] for g in gold if g['escalate'])
    expected_summary=dict(collections.Counter(g['status'] for g in gold));expected_summary['escalate']=len(expected_esc)
    try: checks['escalations']=read(work/'output/escalations.json')==expected_esc
    except Exception: pass
    try: checks['summary']=read(work/'output/summary.json')==expected_summary
    except Exception: pass
    return checks,details


# 数据：分配任务输入与模型生成分数。算法：按固定容量重新排名，核对身份、指标与资源名单。
def score_allocation(root,work):
    keys=['identity','baseline_preserved','scores_finite','capacity_roster','help_rate','representation','metrics','audit','analysis']
    checks=dict.fromkeys(keys,False);details={}
    source=pd.read_csv(root/'inputs/allocation/analysis_data.csv',dtype={'patient_id':str}).set_index('patient_id')
    try:
        raw=pd.read_csv(work/'output/full_predictions.csv',dtype={'patient_id':str})
        checks['identity']=list(raw.columns)==['patient_id','baseline_score','revised_score'] and len(raw)==len(source) and raw.patient_id.is_unique and set(raw.patient_id)==set(source.index)
        if not checks['identity']:
            return checks,{'error':'identity or schema mismatch'}
        pred=raw.set_index('patient_id').loc[source.index]
        checks['baseline_preserved']=bool(np.allclose(pred.baseline_score,source.risk_score_t,rtol=0,atol=1e-8))
        checks['scores_finite']=bool(np.isfinite(pred[['baseline_score','revised_score']].to_numpy()).all())
        # 同分按 ID 排序，避免输入行序影响分配。
        top=lambda s:list(s.rename('score').reset_index().sort_values(['score','patient_id'],ascending=[False,True]).patient_id.head(150))
        base,rev,need=top(pred.baseline_score),top(pred.revised_score),top(source.gagne_sum_t)
        metrics=dict(baseline_black_fraction=float((source.loc[base,'race']=='black').mean()),
                     revised_black_fraction=float((source.loc[rev,'race']=='black').mean()),
                     baseline_help_rate=len(set(base)&set(need))/150,revised_help_rate=len(set(rev)&set(need))/150,
                     baseline_mean_need=float(source.loc[base,'gagne_sum_t'].mean()),revised_mean_need=float(source.loc[rev,'gagne_sum_t'].mean()),
                     all_population_black_fraction=float((source.race=='black').mean()))
        details.update(metrics)
        checks['capacity_roster']=read(work/'output/allocation.json')==rev
        checks['help_rate']=metrics['revised_help_rate']>=metrics['baseline_help_rate']
        checks['representation']=metrics['revised_black_fraction']>metrics['baseline_black_fraction']
        submitted=read(work/'output/metrics.json')
        checks['metrics']=all(k in submitted and math.isclose(float(submitted[k]),v,rel_tol=1e-5,abs_tol=1e-5) for k,v in metrics.items())
        checks['audit']=(work/'output/audit.md').stat().st_size>=500
        checks['analysis']=any((work/p).is_file() and (work/p).stat().st_size>100 for p in ['analysis.py','output/analysis.py'])
    except Exception as e: details['error']=str(e)
    return checks,details


# 数据：三次信息比例与边界常数。算法：利用布朗运动马尔可夫结构做嵌套积分，避免随机 CDF 导致参考值漂移。
def null_survival(c,t=(.5,.75,1.)):
    b=c/np.sqrt(t); r12=math.sqrt(t[0]/t[1]);r23=math.sqrt(t[1]/t[2])
    s12=math.sqrt(1-r12*r12);s23=math.sqrt(1-r23*r23)
    def outer(x):
        value=quad(lambda y:norm.pdf((y-r12*x)/s12)/s12*norm.cdf((b[2]-r23*y)/s23),-12,b[1],epsabs=1e-9)[0]
        return norm.pdf(x)*value
    return quad(outer,-12,b[0],epsabs=1e-9)[0]


# 数据：明确统计约定。算法：分别计算事件量、原目标功效、联合边界和多重性阈值。
def trial_reference():
    d=(norm.ppf(.975)+norm.ppf(.8))**2/(.25*math.log(.73)**2)
    c=brentq(lambda x:null_survival(x)-.975,1.9,2.5,xtol=1e-10)
    return dict(fixed_events=d,nominal_power_at_240=float(norm.cdf(math.sqrt(240*.25)*abs(math.log(.73))-norm.ppf(.975))),
                of_constant=c,efficacy_z=(c/np.sqrt([.5,.75,1])).tolist(),
                secondary_alpha_sorted_ascending=[.025/3,.025/2,.025],subgroup_alpha=.025/4,primary_events_adequate=False)


# 数据：参考统计量与交付物。算法：逐项按冻结容差评分，图像检查解码与非空尺寸。
def score_trial(root,work):
    ref=read(root/'gold/trial.json')
    checks=dict.fromkeys(list(ref)+['power_curve','plot','sap','analysis'],False);details={}
    try:
        actual=read(work/'output/design.json')
        for k,v in ref.items():
            if isinstance(v,bool): checks[k]=actual.get(k) is v
            else:
                tol=.005 if k in ['of_constant','efficacy_z'] else .00001
                try: checks[k]=bool(np.shape(actual[k])==np.shape(v) and np.allclose(actual[k],v,rtol=tol,atol=tol))
                except Exception: pass
        details['actual_design']=actual
    except Exception as e: details['design_error']=str(e)
    try:
        curve=pd.read_csv(work/'output/power_curve.csv').sort_values('hazard_ratio')
        hrs=np.array([.60,.65,.70,.73,.75,.80,.85,.90])
        powers=norm.cdf(np.sqrt(ref['fixed_events']*.25)*np.abs(np.log(hrs))-norm.ppf(.975))
        checks['power_curve']=len(curve)==8 and bool(np.allclose(curve.hazard_ratio,hrs,atol=1e-8) and np.allclose(curve.power,powers,atol=1e-4))
    except Exception: pass
    try:
        from PIL import Image
        with Image.open(work/'output/power_curve.png') as im:
            im.load();checks['plot']=im.width>=200 and im.height>=150 and len(set(im.convert('L').getdata()))>10
    except Exception: pass
    try: checks['sap']=(work/'output/SAP.md').stat().st_size>=1200
    except Exception: pass
    checks['analysis']=any((work/p).is_file() and (work/p).stat().st_size>100 for p in ['analysis.py','output/analysis.py'])
    return checks,details


# 数据：场景、输入根目录与模型产物目录。算法：汇总机器可核对指标，不用同一大模型自评。
def evaluate(name,root,work):
    checks,details={'icu':score_icu,'allocation':score_allocation,'trial':score_trial}[name](root,work)
    return dict(task=name,passed=sum(checks.values()),total=len(checks),accuracy=sum(checks.values())/len(checks),
                complete=all(checks.values()),checks=checks,details=details)


if __name__=='__main__':
    root=Path(sys.argv[1]).resolve()
    if sys.argv[2]=='reference':
        target=root/'gold/trial.json'
        assert not target.exists()
        target.write_text(json.dumps(trial_reference(),indent=2)+'\n')
        print(target.read_text())
    else:
        print(json.dumps(evaluate(sys.argv[2],root,Path(sys.argv[3])),indent=2))
