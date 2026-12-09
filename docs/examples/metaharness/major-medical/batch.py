# LOCKED: false
"""顺序、隔离、可恢复的真实 DSH 对照运行。秘密只继承环境变量。"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from score import evaluate

root=Path(sys.argv[1]).resolve()
cli=Path(__file__).resolve().parents[3]
source=Path(__file__).resolve().parent
prepared=json.loads((root/'prepared.json').read_text())
node=Path(prepared['settings']['runtime'])/'node_modules/node/bin/node'
venv=cli/'.tmp/major-medical-venv'


# 数据：单组配置和本轮工作目录。算法：只挂载系统运行库、固定 CLI、选中 Profile 和该次输入，不暴露评分器及其他组结果。
def command(task,arm,run):
    arm_config=prepared['tasks'][task][arm]
    home=run/'home';shutil.copytree(arm_config['home'],home)
    work=run/'work';shutil.copytree(root/'inputs'/task,work)
    evidence=run/'evidence';evidence.mkdir()
    runner=run/'runner';runner.mkdir();shutil.copy2(source/'run-one.mjs',runner/'run-one.mjs')
    # 将外部补丁固定到已挂载的 runner，避免后续 CLI runs 绑定遮住其原路径。
    patches=[]
    for index,file in enumerate(arm_config['patches']):
        original=Path(file);local=runner/f'overlay-{index}{original.suffix}'
        shutil.copy2(original,local);patches.append(str(local))
    search=run/'search';search.mkdir()
    config=dict(settings=prepared['settings'],home=str(home),profile=arm_config['profile'],cwd=str(work),
                patches=patches,evidence=str(evidence),cli=str(cli))
    agentic=prepared.get('mode')=='agentic'
    if agentic:
        state=run/'ecosystem';state.mkdir()
        store=state/'harnesses';store.mkdir()
        inventory=state/'inventory';shutil.copytree(cli/'data/user-inventory',inventory)
        cli_runs=state/'cli-runs';cli_runs.mkdir()
        deployment={**prepared['settings'],'home':str(home),'profile':arm_config['profile']}
        (store/'_settings.json').write_text(json.dumps(deployment))
        if arm=='enhanced':
            patch=runner/'med-cli.patch.json'
            patch.write_text(json.dumps([{'insert':[{'id':'dsh-med-metaharness','name':(cli/'dist/metaharness/plugin.js').as_uri(),'config':{'root':str(store)}}]}]))
            config['patches']=[*config['patches'],str(patch)]
            prompt=runner/'agentic-prompt.txt'
            instructions=root/'agentic-instructions.md' if (root/'agentic-instructions.md').exists() else source/'agentic-instructions.md'
            prompt.write_text((work/'task.md').read_text()+'\n\n'+instructions.read_text())
            config['promptFile']=str(prompt)
    (runner/'config.json').write_text(json.dumps(config))
    args=['bwrap','--die-with-parent','--unshare-pid','--unshare-ipc','--unshare-uts','--new-session']
    for p in ['/usr','/lib','/lib64']:
        args+=['--ro-bind',p,p]
    args+=['--symlink','usr/bin','/bin','--symlink','usr/sbin','/sbin','--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/tmp/home']
    for p in ['/etc/resolv.conf','/etc/hosts','/etc/nsswitch.conf','/etc/ssl','/etc/passwd','/etc/group']:
        if Path(p).exists(): args+=['--ro-bind',p,p]
    mounts=[Path(prepared['settings']['runtime']),venv,cli/'dist',cli/'node_modules',cli/'data',cli/'schemas',cli/'package.json']
    if not agentic:mounts.append(Path(arm_config['home']))
    for p in mounts: args+=['--ro-bind',str(p),str(p)]
    if agentic:args+=['--bind',str(cli_runs),str(cli/'runs')]
    args+=['--ro-bind',str(runner),str(runner)]
    for p in [home,work,evidence]+([state] if agentic else []): args+=['--bind',str(p),str(p)]
    if agentic:
        args+=['--setenv','DSH_MED_METAHARNESS_HOME',str(store),'--setenv','DSH_MED_USER_INVENTORY',str(inventory),'--setenv','DSH_MED_ENTRY_POLICY',str(inventory/'edits.json')]
    else:args+=['--bind',str(search),str(cli/'runs/search')]
    for p in (root/'inputs'/task).iterdir():
        if p.is_file():args+=['--ro-bind',str(p),str(work/p.name)]
    args+=['--setenv','HOME','/tmp/home','--setenv','PATH',f'{venv}/bin:{node.parent}:/usr/bin:/bin',
           '--setenv','MPLCONFIGDIR','/tmp/matplotlib','--setenv','DSH_PERMISSION_MODE','danger-full-access',
           '--chdir',str(work),str(node),str(runner/'run-one.mjs'),str(runner/'config.json')]
    return args


# 数据：冻结后的两次重复与正反组序。算法：一轮一个进程，失败亦保存，不按成绩补跑。
def main():
    assert os.environ.get(prepared['settings']['keyEnv']), 'model key must be provided by environment'
    protocol=json.loads((root/'protocol.json').read_text())
    assert protocol.get('settings',prepared['settings'])==prepared['settings'],'settings changed after protocol freeze'
    planned=protocol.get('runIds')
    summary=[]
    only=sys.argv[2] if len(sys.argv)>2 else None
    for repeat in [1,2]:
        for task in ['icu','trial','allocation']:
            for arm in (['native','enhanced'] if repeat==1 else ['enhanced','native']):
                ident=f'{task}-r{repeat}-{arm}'
                if planned is not None and ident not in planned: continue
                if only and only!=ident: continue
                run=root/'paired'/ident
                if (run/'score.json').exists():
                    summary.append(json.loads((run/'summary.json').read_text()));continue
                assert not run.exists(), f'incomplete run requires explicit audit: {ident}'
                run.mkdir(parents=True)
                argv=command(task,arm,run)
                (run/'launch.json').write_text(json.dumps({'argv':argv,'model':prepared['settings']['model']},indent=2))
                print(json.dumps({'stage':'start','run':ident}),flush=True)
                with (run/'process.log').open('w') as log:
                    try:
                        timeout_ms=prepared['settings']['timeoutMs']
                        p=subprocess.run(argv,stdout=log,stderr=subprocess.STDOUT,timeout=None if timeout_ms==0 else timeout_ms/1000+60)
                        exitcode=p.returncode
                    except subprocess.TimeoutExpired:
                        exitcode=124
                resultfile=run/'evidence/result.json'
                result=json.loads(resultfile.read_text()) if resultfile.exists() else {'error':'no SDK result','usage':None}
                scored=evaluate(task,root,run/'work')
                (run/'score.json').write_text(json.dumps(scored,indent=2)+'\n')
                item=dict(run=ident,task=task,arm=arm,repeat=repeat,exitCode=exitcode,accuracy=scored['accuracy'],complete=scored['complete'],
                          usage=result.get('usage'),elapsedMs=result.get('elapsedMs'),finishReason=result.get('finishReason'),error=result.get('error'))
                (run/'summary.json').write_text(json.dumps(item,indent=2)+'\n');summary.append(item)
                print(json.dumps({'stage':'done',**item}),flush=True)
                assert result.get('usage',{}).get('modelCalls',0)>0,'No reported model call; stop and audit infrastructure before continuing the benchmark'
    (root/('summary-'+only+'.json' if only else 'summary.json')).write_text(json.dumps(summary,indent=2)+'\n')


if __name__=='__main__':main()
