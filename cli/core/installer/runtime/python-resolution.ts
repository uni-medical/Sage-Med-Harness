// LOCKED: false
import {createHash} from 'node:crypto'
// Only compare the small set of dependency facts already extracted from pip.
// Never reflect a package name, URL, path or a build log in an action hint.
const resolution='github-pypi installation failed: ERROR: ResolutionImpossible '
const same=resolution+'(matching pins).'
const conflict=resolution+'(conflicting dependencies).'

export const missingPathArgument='TypeError: expected str, bytes or os.PathLike object, not NoneType'
export const sourceSmokePrefix='source CLI smoke check failed: '
const missingPathReport=sourceSmokePrefix+'TypeError (missing path argument)'

// Emit a one-way file locator for comparison with a reviewed tree. Never
// open a filename from a traceback or forward a local path to an author.
function lastPackageFrame(trace:string) {
  const frames=trace.matchAll(/\bFile "([^"\r\n]{1,4096})", line ([1-9][0-9]{0,8})\b/g)
  let result
  for(const [,file,line] of frames) {
    // Ignore standard-library glue such as <frozen posixpath>, but never
    // attribute an error in an unrelated Python file to an earlier module.
    if(file!.endsWith('.py'))result=undefined
    const match=/\/(?:site|dist)-packages\/((?:[A-Za-z_]\w*\/)*[A-Za-z_]\w*\.py)$/.exec(file!.replaceAll('\\','/'))
    if(match && match[1]!.length<=360)
      result={sha256:createHash('sha256').update(match[1]!).digest('hex'),line:Number(line)}
  }
  return result
}

// A missing path value can come from a setting, an argument, or a project
// default. The exception alone cannot identify a variable, grant or path.
export function sourcePythonStartup(reason:unknown) {
  if(typeof reason!=='string' || !reason.startsWith(sourceSmokePrefix))return
  let frame
  if(reason.startsWith(missingPathReport)){
    const extra=reason.slice(missingPathReport.length)
    if(extra){
      const match=/^ frame=([0-9a-f]{64})#L([1-9][0-9]{0,8})$/.exec(extra)
      if(!match)return
      frame={sha256:match[1]!,line:Number(match[2])}
    }
  }else{
    const start=reason.lastIndexOf('Traceback (most recent call last):')
    if(start<sourceSmokePrefix.length || !reason.trimEnd().endsWith(missingPathArgument))return
    const last=reason.trimEnd().slice(0,-missingPathArgument.length)
    if(!/\s$/.test(last) || /\b\w+(?:Error|Exception):\s*$/.test(last) ||
        !/\bFile "[^"\r\n]{1,4096}", line [1-9][0-9]{0,8}\b/.test(last.slice(start)))return
    frame=lastPackageFrame(last.slice(start))
  }
  const report=missingPathReport+(frame?' frame='+frame.sha256+'#L'+frame.line:'')
  return {action:'review-startup',error:'TypeError',condition:'unset-path',report,...(frame?{frame}:{}),
    hint:'命令启动时路径参数为空。核对固定版本中该路径的来源、必填配置及工作目录，补齐后在隔离环境重验。'} as const
}

export function matchingPythonPins(lines:readonly string[]) {
  if(lines.length<2 || lines.length>6)return false
  const pins=new Set<string>()
  let dependency=false,constraint=false
  for(const line of lines){
    if(line.length>180)return false
    const match=/^(The user requested (?:\(constraint\) )?|[a-z0-9][a-z0-9._-]* [0-9][a-z0-9.!+*-]* depends on )([a-z0-9][a-z0-9._-]*)(\[[a-z0-9._,-]+\])?==([0-9][a-z0-9.!+-]*)$/i.exec(line)
    if(!match)return false
    dependency ||= match[1]!.endsWith(' depends on ')
    constraint ||= match[1]==='The user requested (constraint) '
    pins.add(match[2]!.toLowerCase().replace(/[-_.]+/g,'-')+(match[3]??'')+'=='+match[4])
  }
  return dependency && constraint && pins.size===1
}

export function pythonPackagingProblem(reason:unknown) {
  if(typeof reason!=='string')return
  if(reason.startsWith('github-pypi installation failed: invalid pyproject.toml metadata, '))
    return {action:'review-source',hint:'核对固定提交的项目元数据，向上游确认有效版本。'} as const
  if(reason.startsWith('source-python-component: direct Git dependency in pyproject.toml requires a public HTTPS URL and full 40-character commit.'))
    return {action:'review-source',hint:'核对直接 Git 依赖的公开 HTTPS 地址和完整提交号，重新审阅后再安装。'} as const
  // Some resolver summaries call two identical pins a conflict. Compare the
  // actual constraints before recommending changes to the project.
  if(reason.startsWith(same) || reason.startsWith(conflict+' ') && reason.length<=1400 &&
    matchingPythonPins(reason.slice(conflict.length+1).split(' | ')))
    return {action:'review-platform',hint:'依赖与约束指定的版本一致。核对索引是否提供该版本，以及包是否匹配当前 Python 和平台。可用 DSH_MED_PYTHON 指定满足项目要求的解释器绝对路径后重验，保留原版本约束。'} as const
  if(reason.startsWith(conflict))
    return {action:'review-constraints',hint:'对照项目的直接依赖与安装约束，核对冲突的版本范围和来源。'} as const
}
