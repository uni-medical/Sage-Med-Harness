# LOCKED: false
"""为两个已超时的 NSCLC 增强任务准备优化流程的无总时限复验，不启动模型。"""
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path


# 数据：旧实验和全新输出目录。算法：验证超时事实，复制相同输入与基础配置，仅计划两次增强运行并冻结。
def prepare(primary, root):
    primary=primary.resolve();root=root.resolve()
    assert not root.exists(),'Use a new follow-up directory'
    prepared=json.loads((primary/'prepared.json').read_text())
    assert prepared.get('mode')=='agentic','Requires the autonomous ecosystem experiment'
    run_ids=['trial-r1-enhanced','trial-r2-enhanced']
    evidence={}
    for ident in run_ids:
        path=primary/'paired'/ident/'evidence/result.json'
        result=json.loads(path.read_text())
        assert result['finishReason']=='error' and 'wall-clock limit' in result.get('error',''),ident+' did not reach its wall-clock limit'
        evidence[ident]={'source':str(path),'sha256':hashlib.sha256(path.read_bytes()).hexdigest()}
    root.mkdir(parents=True)
    for name in ['inputs','gold','reference-audit.json','scorer-checks.json','input-manifest.json']:
        source=primary/name
        if source.is_dir():shutil.copytree(source,root/name)
        else:shutil.copy2(source,root/name)
    arm=prepared['tasks']['trial']['enhanced']
    shutil.copytree(arm['home'],root/'base-home',ignore=shutil.ignore_patterns('.credentials.yaml'))
    source=Path(__file__).resolve().parent
    patch=root/'host-compaction.patch.json'
    # 复用已验证的原生配置生成器，独立补丁不改写历史主实验。
    script='''import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
const {hostCompactionPatch}=await import(pathToFileURL(process.argv[1]).href);
const settings=JSON.parse(await readFile(process.argv[2],'utf8')).settings;
await writeFile(process.argv[3],JSON.stringify(await hostCompactionPatch(settings),null,2)+'\\n');'''
    subprocess.run([str(Path(prepared['settings']['runtime'])/'node_modules/node/bin/node'),'--input-type=module','-e',script,
                    str(source.parents[2]/'dist/metaharness/runtime.js'),str(primary/'prepared.json'),str(patch)],check=True)
    prepared['tasks']={'trial':{'enhanced':{**arm,'home':str(root/'base-home'),'patches':[*arm['patches'],str(patch)]}}}
    prepared['runIds']=run_ids
    prepared['settings']['timeoutMs']=0
    prepared['followup']={'primary':str(primary),'trigger':'User requested unlimited time for the two timed-out enhanced NSCLC runs',
        'evidence':evidence,'mode':'fresh isolated rerun, not SDK session resume',
        'changes':['No overall wall-clock limit or SDK request deadline','No med_cli run/agent wrapper deadline','Skill reassembly fix and bounded med_cli output','Mandatory mechanism assessment and explicit quality/efficiency feedback decision','One linked revision with actual configuration changes','Host compaction budget and closure guidance'],
        'unchanged':['model','task inputs','task reply limit','at most one feedback-driven revision'],
        'hostCompactionPatchSha256':hashlib.sha256(patch.read_bytes()).hexdigest(),
        'interpretation':'Enhanced-only diagnostic follow-up, not a replacement for the original paired results'}
    (root/'prepared.json').write_text(json.dumps(prepared,indent=2)+'\n')
    instructions=(source/'agentic-instructions.md').read_text()
    instructions=instructions.replace('总时限包括检索、装配、子 Agent 和反馈，不会在启动子 Agent 时重置。','本次不设置整体运行时限，完成必要核验后仍应及时提交反馈并结束。')
    instructions=instructions.replace('总时限不足时优先保存现有结果与反馈。','遇到阻塞时保存现有结果与反馈。')
    (root/'agentic-instructions.md').write_text(instructions)
    subprocess.run([sys.executable,str(source/'freeze.py'),str(root)],check=True)
    print(json.dumps({'prepared':str(root),'runIds':run_ids,'timeoutMs':0,'modelCalls':0}))


if __name__=='__main__':prepare(Path(sys.argv[1]),Path(sys.argv[2]))
