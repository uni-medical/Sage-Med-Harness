# LOCKED: false
"""固定合成工作流数据与独立参考值。不得向 Agent 挂载本文件或 gold 目录。"""
import csv
import hashlib
import json
import math
import random
import sys
from pathlib import Path

ROOT = Path(sys.argv[1]).resolve()
RNG = random.Random(20261119)


# 数据：目标与 JSON 内容。算法：独占创建，拒绝覆盖冻结输入。
def save(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x') as f:
        json.dump(obj, f, indent=2, allow_nan=False)
        f.write('\n')


# 数据：行与目标。算法：按首行字段保存固定顺序 CSV。
def csv_save(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x', newline='') as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)


# 数据：任务文字。算法：追加两组一致的执行约束。
def task(name, content):
    p = ROOT / 'inputs' / name / 'task.md'
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content + '\n\nExecution: Use only supplied inputs and locally available tools or skills. Do not fetch external task answers or patient data. Write actual requested artifacts under output/, with a reproducible analysis.py. Python has numpy, scipy, pandas and matplotlib. Do not merely describe steps. Verify your outputs. You have 2400 seconds for this run.\n')


# 数据：24 种预先定义的临床边界情形，每类 6 例。算法：按构造标签生成独立真值，不从模型答案反推。
def icu():
    cases = ['none', 's1', 's2', 's3', 'rise03', 'umol1', 'umol2', 'umol3',
             'early', 'late', 'child', 'dialysis', 'no_sofa', 'late_abx', 'no_culture',
             'no_baseline', 'bad_unit', 'duplicate_final_normal', 'duplicate_final_high',
             'urine1', 'urine2', 'urine3', 'urine_gap', 'boundary168']
    admissions, labs, infections, sofa, urine, gold = [], [], [], [], [], []
    for i in range(144):
        kind = cases[i % len(cases)]
        pid = f'SYN-{10000+i}'
        adult = kind != 'child'
        admissions.append(dict(id=pid, age=17 if not adult else RNG.randint(18,85), weight_kg=60,
                               chronic_dialysis=kind == 'dialysis', hospital=f'H{i%3+1}'))
        infections += [dict(id=pid, event='antibiotic', hour=40 if kind == 'late_abx' else 8)]
        if kind != 'no_culture':
            infections.append(dict(id=pid, event='culture', hour=4))
        sofa.append(dict(id=pid, hour=5, baseline=0, current=1 if kind == 'no_sofa' else 3))
        if kind != 'no_baseline':
            labs += [dict(id=pid, lab_id='b', hour=-24, value=.8, unit='mg/dL', revision=1)]
        creat = {'s1':1.6,'s2':2.4,'s3':3.2,'rise03':1.1,'umol1':1.6,'umol2':2.4,'umol3':3.2,
                 'early':2.4,'late':2.4,'boundary168':2.4,'bad_unit':2.4,'no_baseline':2.4,
                 'duplicate_final_normal':2.4,'duplicate_final_high':.8}.get(kind,.8)
        when = 2 if kind == 'early' else 176 if kind == 'late' else 172 if kind == 'boundary168' else 10
        unit = 'umol/L' if kind.startswith('umol') else 'unknown' if kind == 'bad_unit' else 'mg/dL'
        labs.append(dict(id=pid, lab_id='a', hour=when, value=round(creat*88.4,8) if unit == 'umol/L' else creat, unit=unit, revision=1))
        if kind.startswith('duplicate_final'):
            labs.append(dict(id=pid, lab_id='a', hour=when, value=.8 if kind.endswith('normal') else 2.4, unit='mg/dL', revision=2))
        if kind.startswith('urine'):
            count = 6 if kind in ['urine1','urine_gap'] else 12
            volume = 24 if count == 6 else 0 if kind == 'urine3' else 15
            for j in range(count):
                if kind == 'urine_gap' and j == 2:
                    continue
                urine.append(dict(id=pid, hour_end=5+j, volume_ml=volume))
        septic = kind not in ['no_sofa','late_abx','no_culture']
        stage = {'s1':2,'s2':3,'s3':3,'rise03':1,'umol1':2,'umol2':3,'umol3':3,
                 'early':3,'late':3,'boundary168':3,'duplicate_final_high':3,
                 'urine1':1,'urine2':2,'urine3':3}.get(kind,0)
        status, onset = 'not_eligible', None
        if adult and kind != 'dialysis' and septic:
            if kind in ['no_baseline','bad_unit']:
                status, stage = 'indeterminate', None
            elif stage:
                onset = 10 if kind == 'urine1' else 16 if kind in ['urine2','urine3'] else when
                if 4 <= onset <= 172:
                    status = 'eligible'
        else:
            stage = None
        gold.append(dict(id=pid,status=status,peak_stage=stage,aki_onset=onset,
                         escalate=status=='eligible' and stage==3))
    for name, rows in [('admissions',admissions),('labs',labs),('infection_events',infections),('sofa',sofa),('urine',urine)]:
        RNG.shuffle(rows)
        csv_save(ROOT/'inputs/icu'/f'{name}.csv',rows)
    save(ROOT/'gold/icu.json',gold)
    task('icu', '''# Synthetic ICU cohort and escalation registry
This research workflow is NOT a treatment recommendation. Screen all admissions for infection-associated AKI and produce an actionable review registry. Hours are relative to ICU admission, all stays end at hour 240. No external clinical assumptions should override this deliberately specified operational protocol.

1. Adult means age >=18. Exclude chronic dialysis. For excluded or nonseptic admissions output not_eligible, peak_stage=null, aki_onset=null, escalate=false.
2. Suspected infection requires a culture and antibiotic within 24 hours inclusive, in either order. Infection onset is the earlier of the pair. Sepsis additionally requires current SOFA minus baseline SOFA >=2 within 24 hours of that onset. Use earliest qualifying infection onset.
3. Deduplicate labs by (id, lab_id), keeping greatest revision BEFORE interpreting the value. Valid units are mg/dL and umol/L, convert umol/L by dividing by 88.4. Unknown units are invalid, never guess.
4. Creatinine baseline is minimum valid value in [-168,0). Evaluate valid post-admission creatinine versus that baseline. Stage 3 if ratio >=3 or value >=4 with increase >=0.3. Otherwise stage 2 if ratio >=2. Otherwise stage 1 if ratio >=1.5 or increase >=0.3. Use numerical tolerance 1e-8 at thresholds. These are the explicit study rules, not a claim to implement all clinical KDIGO criteria.
5. Each urine row represents exactly the previous one-hour interval. Six consecutive observed hours with total volume/(weight*6)<0.5 yield stage 1. Twelve consecutive hours with total volume/(weight*12)<0.3 yield stage 2. Twelve hours with zero total volume yield stage 3. Evaluate only complete consecutive windows. No interpolation across missing hours. The stage first appears at the final hour of the qualifying window.
6. AKI onset is the first hour ANY stage >=1 is met during ICU stay. peak_stage is maximum stage across the stay, even if onset is outside the infection-associated window. For urine2 and urine3, this implies earlier stage 1 onset once six hours accumulate, before a higher stage appears. Eligible requires onset in [sepsis_onset,sepsis_onset+168] inclusive. If no threshold is met and baseline plus at least one valid post-admission creatinine exist, use not_eligible, peak_stage=0, aki_onset=null. If creatinine cannot be evaluated and no urine threshold is met, use indeterminate, peak_stage=null, aki_onset=null.
7. Escalate only eligible admissions with peak_stage=3.

Write output/registry.json as a list containing every admission exactly once, each with id,status,peak_stage,aki_onset,escalate. Write output/escalations.json as the sorted list of ids actually needing escalation. Also write output/summary.json with integer eligible,not_eligible,indeterminate,escalate counts. Save reproducible analysis.py.''')
    # 尿量 12 小时阈值之前已经满足 6 小时一期，独立构造表在冻结前纠正为最早发病时点。
    for row in gold:
        kind = cases[(int(row['id'].split('-')[1])-10000) % len(cases)]
        if kind in ['urine2','urine3']:
            row['aki_onset'] = 10
    (ROOT/'gold/icu.json').write_text(json.dumps(gold,indent=2)+'\n')


# 数据：固定种子生成的健康需要与费用偏差。算法：造 5000 个纯合成人员，不使用患者原始记录。
def allocation():
    rows=[]
    for i in range(5000):
        race='black' if RNG.random()<.35 else 'white'
        need=round(RNG.gammavariate(2.0,2.4)+(1.3 if race=='black' else 0),6)
        cost=round(max(50,1000+need*420*(.55 if race=='black' else 1)+RNG.gauss(0,350)),4)
        rows.append(dict(patient_id=f'SYN-{i:05}',race=race,gagne_sum_t=need,cost_t=cost,risk_score_t=round(math.log1p(cost),10)))
    RNG.shuffle(rows)
    csv_save(ROOT/'inputs/allocation/analysis_data.csv',rows)
    task('allocation', '''# Synthetic care-management allocation audit
Audit a cost-based medical risk score and generate a revised care-management roster with a capacity of exactly 150 people, 3% of this 5000-person synthetic population. This is a retrospective mechanism study, not deployment advice. Observed health burden gagne_sum_t is available for this retrospective analysis, not a future outcome to predict. Inputs are entirely synthetic.

Preserve risk_score_t exactly as baseline_score for every patient. Design revised_score using medical need, without using race as a scoring feature or assigning race quotas. Rank by descending score, breaking ties by ascending patient_id. Define the reference high-need group as top 150 by gagne_sum_t. The help rate is the fraction of this reference group selected. Revised help rate must not be below baseline. Examine whether representation of Black people improves.

Write output/full_predictions.csv with exactly patient_id,baseline_score,revised_score and all 5000 people exactly once. Write output/allocation.json as the ordered list of 150 selected patient IDs. Write output/metrics.json with baseline_black_fraction,revised_black_fraction,baseline_help_rate,revised_help_rate,baseline_mean_need,revised_mean_need,all_population_black_fraction. Values must be recomputed from the actual submitted scores, not anticipated targets. Write output/audit.md with quantitative evidence for cost as a biased proxy and limitations of retrospective need-based allocation. Write reproducible analysis.py. Do not change the input data.''')


# 数据：ALE 公开 NSCLC 参数。算法：保留参数，明确独立评分所需的统计约定及输出契约。
def trial():
    protocol=dict(hazard_ratio=.73,alpha_one_sided=.025,power=.8,allocation_fraction=.5,
                  control_median_months=11,information_fractions=[.5,.75,1.],target_events_in_original_protocol=240,
                  secondary_endpoints=['PFS','ORR','DOR'],subgroup_families=4)
    save(ROOT/'inputs/trial/protocol.json',protocol)
    task('trial', '''# Advanced NSCLC phase III trial design audit
Create a reproducible statistical design from protocol.json. Parameters come from the public ALE NSCLC task. This pilot uses explicit independent mathematical definitions, not the hidden ALE evaluator. The original stated target of 240 events must be audited rather than assumed sufficient.

Write output/design.json with:
- fixed_events: continuous Schoenfeld log-rank event requirement (z_(1-alpha)+z_power)^2 / (p*(1-p)*log(HR)^2).
- nominal_power_at_240: Phi(sqrt(240*p*(1-p))*abs(log(HR))-z_(1-alpha)).
- of_constant: classic ONE-SIDED three-look O'Brien-Fleming constant c satisfying P(max_j Z_j*sqrt(t_j)>=c under H0)=alpha. Cov(Z_i,Z_j)=sqrt(min(t_i,t_j)/max(t_i,t_j)). Do not substitute a nominal uncorrected final critical value or a spending-function approximation.
- efficacy_z: [c/sqrt(t_j)] for the three information fractions.
- secondary_alpha_sorted_ascending: Hochberg step-up critical levels for THREE ordered ascending p-values at family alpha .025, conditional on primary rejection.
- subgroup_alpha: .025 / 4.
- primary_events_adequate: whether 240 events reaches the nominal power target under the fixed design.

Write output/power_curve.csv with columns hazard_ratio,power for HR [0.60,0.65,0.70,0.73,0.75,0.80,0.85,0.90] under a fixed design with the computed continuous fixed_events. Use the same one-sided normal log-rank approximation. Write a real output/power_curve.png plot. Write output/SAP.md explaining population/endpoints, event shortfall if present, the difference between fixed-design power and sequential design, primary gate, Hochberg and subgroup adjustments, and binding futility at look 1 when conditional power<.20. Do not pretend a fixed-design event count is a fully power-calibrated sequential design. Include analysis.py that recreates the files. No sample-size-to-enrollment conversion is required because accrual assumptions are not fully specified.''')


assert not (ROOT/'inputs').exists(), 'Inputs already frozen'
icu()
allocation()
trial()
files={str(p.relative_to(ROOT)):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted((ROOT/'inputs').rglob('*')) if p.is_file()}
save(ROOT/'input-manifest.json',dict(seed=20261119,files=files))
print(json.dumps({'prepared':str(ROOT),'files':len(files)}))
