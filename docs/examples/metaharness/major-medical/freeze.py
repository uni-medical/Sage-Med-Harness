# LOCKED: false
"""在开始模型运行前冻结协议、来源、输入、参考和代码。"""
import datetime
import hashlib
import json
import shutil
import sys
from pathlib import Path

root=Path(sys.argv[1]).resolve();code=Path(__file__).resolve().parent
prepared=json.loads((root/'prepared.json').read_text())
agentic=prepared.get('mode')=='agentic'
run_ids=prepared.get('runIds')
if run_ids is not None:
    valid={f'{task}-r{repeat}-{arm}' for task in ['icu','trial','allocation'] for repeat in [1,2] for arm in ['native','enhanced']}
    assert run_ids and len(set(run_ids))==len(run_ids) and set(run_ids)<=valid,'Invalid planned run IDs'
assert json.loads((root/'reference-audit.json').read_text())['status']=='passed'
assert all(x['positive']==1 and x['empty']==0 and x['negative']<1 for x in json.loads((root/'scorer-checks.json').read_text()))
assert not (root/'protocol.json').exists(),'Protocol already frozen'
assert not (root/'paired').exists(),'Models must not run before protocol freeze'
frozen=root/'frozen-source';frozen.mkdir()
hashes={}
for p in code.iterdir():
    if p.is_file():
        shutil.copy2(p,frozen/p.name);hashes[p.name]=hashlib.sha256(p.read_bytes()).hexdigest()
compiled_hashes={}
for name in ['runtime','plugin','cli','guidance','settings','manifest','store','review','feedback','generate']:
    p=code.parents[2]/'dist/metaharness'/f'{name}.js'
    assert p.is_file(),f'Build the CLI before freezing: missing {p}'
    shutil.copy2(p,frozen/f'compiled-{name}.js')
    compiled_hashes[f'dist/metaharness/{name}.js']=hashlib.sha256(p.read_bytes()).hexdigest()
p=code.parents[2]/'dist/process.js'
shutil.copy2(p,frozen/'compiled-process.js')
compiled_hashes['dist/process.js']=hashlib.sha256(p.read_bytes()).hexdigest()
protocol=dict(_locked=False,frozenAt=datetime.datetime.now(datetime.timezone.utc).isoformat(),kind='unlimited-time-followup' if prepared.get('followup') else 'adapted-workflow-pilot',
              settings=prepared['settings'],dsh='0.2.2-rc.2',repeats=2,tasks=list(prepared['tasks']),
              order='r1 native/enhanced, r2 enhanced/native; task order ICU, trial, allocation',
              wallClockMs=prepared['settings']['timeoutMs'],maxOutputTokensPerCall=prepared['settings']['maxTokens'],globalTokenCap=None,maxParallelToolCalls=2,
              intervention='DSH host uses med_cli to retrieve, choose, assemble, execute a child and record feedback' if agentic else 'One pinned Skill per task plus med_cli, otherwise identical native bundles and system patch',
              selection='Host model selects Entries autonomously during each isolated run; no preselected Entries' if agentic else 'Operator selects Entries from CLI retrieval before model results, then freezes them',
              usageScope='Parent + child sessions + direct generation API; reported usage is a lower bound, interrupted requests and rejected compactions may lack usage' if agentic else 'Top-level DSH session',
              outputLimitScope='Task replies; internal compaction uses DSH plugin settings',
              scoring='Deterministic check accuracy; ICU 147, trial 11, allocation 9; full pass means all specified checks pass',
              limitations=['Synthetic study-defined workflows, not official InclusionMed/ALE scores or clinical validation',
                           'Two repetitions of same inputs, no significance claim',
                           'Narrative existence/length is not expert clinical review',
                           'End-to-end ecosystem workflow and prompt intervention, not an isolated component causal effect' if agentic else 'Warm execution, no autonomous construction or feedback iteration',
                           'Per-run filesystem isolation, network egress not filtered'],
              sources=['https://arxiv.org/abs/2611.21218','https://github.com/rdi-berkeley/agents-last-exam'],
              aleDataRevision='e9a2674a62f7d8069f136e642c10e8d8e9979dbf',codeSha256=hashes,compiledCodeSha256=compiled_hashes,
              inputs=json.loads((root/'input-manifest.json').read_text()),
              referenceSha256={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in (root/'gold').glob('*.json')},
              selectionByTask={} if agentic else {k:v['selection'] for k,v in prepared['tasks'].items()},
              ecosystemMode='agentic' if agentic else 'fixed',childDeadline=('No overall deadline' if prepared['settings']['timeoutMs']==0 else f"Within the parent {prepared['settings']['timeoutMs']/1000:g}s end-to-end deadline") if agentic else None)
if run_ids is not None: protocol.update(runIds=run_ids,order=run_ids)
if prepared.get('followup'): protocol['followup']=prepared['followup']
if (root/'agentic-instructions.md').exists():
    shutil.copy2(root/'agentic-instructions.md',frozen/'agentic-instructions.md')
    hashes['agentic-instructions.md']=hashlib.sha256((root/'agentic-instructions.md').read_bytes()).hexdigest()
(root/'protocol.json').write_text(json.dumps(protocol,indent=2)+'\n')
(root/'.gitignore').write_text('# LOCKED: false\n**/.credentials.yaml\nharnesses/*/dsh-home/\nnative-*/\npreflight/\npaired/*/home/\npaired/*/search/\nreplays/*/home/\nreplays/*/search/\n**/__pycache__/\n')
print(json.dumps({'frozen':str(root),'at':protocol['frozenAt']}))
