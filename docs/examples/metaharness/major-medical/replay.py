# LOCKED: false
"""将已经完成会话提交的 analysis.py 在干净输出目录中重放，不调用模型。"""
import json
import shutil
import subprocess
import sys
from pathlib import Path
from batch import command, root, venv
from score import evaluate

reference=root/'corrected-reference'
(reference/'gold').mkdir(parents=True,exist_ok=True)
if not (reference/'inputs').exists():(reference/'inputs').symlink_to('../inputs',target_is_directory=True)
g=root/'gold/icu.corrected.json'
shutil.copy2(g if g.exists() else root/'gold/icu.json',reference/'gold/icu.json')
shutil.copy2(root/'gold/trial.json',reference/'gold/trial.json')
records=[]
retry_policy=root/'transport-retries.json'
retry_runs=json.loads(retry_policy.read_text())['runs'] if retry_policy.exists() else {}
for original in sorted((root/'paired').iterdir()):
    if not (original/'summary.json').exists():continue
    if original.name in retry_runs:
        original=(root/retry_runs[original.name]).resolve()
        assert original.is_relative_to(root)
    summary=json.loads((original/'summary.json').read_text())
    destination=root/'replays'/original.name
    if (destination/'result.json').exists():
        records.append(json.loads((destination/'result.json').read_text()));continue
    candidates=[p for p in ['analysis.py','output/analysis.py'] if (original/'work'/p).is_file()]
    if not candidates:
        records.append(dict(run=original.name,status='missing-analysis',modelCalls=0));continue
    script=candidates[0];destination.mkdir(parents=True)
    args=command(summary['task'],summary['arm'],destination)
    work=destination/'work'
    shutil.copytree(original/'work',work,dirs_exist_ok=True)
    script_bytes=(work/script).read_bytes()
    if (work/'output').exists():shutil.rmtree(work/'output')
    (work/'output').mkdir()
    (work/script).write_bytes(script_bytes)
    args[-3:]=[str(venv/'bin/python'),str(work/script)]
    with (destination/'process.log').open('w') as log:
        try:exitcode=subprocess.run(args,stdout=log,stderr=subprocess.STDOUT,timeout=120).returncode
        except subprocess.TimeoutExpired:exitcode=124
    score=evaluate(summary['task'],reference,work)
    result=dict(run=original.name,status='passed' if exitcode==0 and score['complete'] else 'failed',exitCode=exitcode,
                accuracy=score['accuracy'],modelCalls=0,score=score)
    (destination/'result.json').write_text(json.dumps(result,indent=2)+'\n');records.append(result)
(root/'replay-results.json').write_text(json.dumps(records,indent=2)+'\n')
print(json.dumps([dict(run=r['run'],status=r['status']) for r in records]))
