// LOCKED: false
// The installer and its report reader share the same non-sensitive labels.
// Never infer a grant, model identifier, package or file path from stderr.
export const reservedPythonEnvironment=/^(?:PATH$|HOME$|USER$|SHELL$|IFS$|SYSTEMROOT$|COMSPEC$|PATHEXT$|TEMP$|TMP(?:DIR)?$|PYTHON|VIRTUAL_ENV|CONDA|PIP_|UV_|DSH_|SAGEMED_|NODE_|NPM_|(?:DY)?LD_|BASH|ENV$|GIT_|SSH_|XDG_|SSL_|OPENSSL_|CURL_|REQUESTS_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/
export function startupServiceRef(ref:string) {
  return /^(?:[A-Z][A-Z0-9_]{0,39}_)?(?:API_KEY|AD_TOKEN|ACCESS_TOKEN|API_TOKEN|ENDPOINT|BASE_URL|API_VERSION)$/.test(ref) &&
    !reservedPythonEnvironment.test(ref) && !/[A-Z0-9]{25}/.test(ref)
}

export const startupMessages={
  readOnly:{condition:'read-only-write',error:'',text:'隔离启动时尝试写入只读路径'},
  readPath:{condition:'input-file',error:'FileNotFoundError',text:'启动时按相对路径读取输入失败'},
  readTable:{condition:'input-file',error:'FileNotFoundError',text:'启动时读取数据表失败'},
  readDocument:{condition:'input-file',error:'FileNotFoundError',text:'启动时读取结构化文件失败'},
  scriptArgument:{condition:'input-file',error:'FileNotFoundError',text:'启动报错行包含 Python 脚本相对路径参数'},
  writePath:{condition:'output-directory',error:'FileNotFoundError',text:'启动时按相对路径写入输出失败'},
  offlineModel:{condition:'model-assets',error:'OSError',text:'断网启动时无法从本地加载模型或配套文件'},
  missingModelCache:{condition:'model-assets',error:'LocalEntryNotFoundError',text:'断网启动时无法从本地加载模型或配套文件'},
  remoteModel:{condition:'model-assets',error:'ConnectionError',text:'加载模型或配套文件时连接失败'},
  connection:{condition:'offline-connection',error:'ConnectionError',text:'隔离启动时报告连接错误'},
  settings:{condition:'settings-field',error:'ValidationError',text:'缺少必填配置字段'},
  missingPath:{condition:'unset-path',error:'TypeError',text:'启动时路径参数为空'},
  dependencyMember:{condition:'dependency-attribute',error:'AttributeError',text:'导入已锁定的依赖时发生属性错误'},
} as const
export type PythonStartupCondition=(typeof startupMessages)[keyof typeof startupMessages]['condition']

// The project can call an ordinary helper which loads a pretrained model.
// Require the loader and cache frames in that order in the same traceback,
// after a location matched to the pinned source. A message mentioning the
// library or a cache lookup by another client is not enough.
export function nestedModelCacheFailure(trace:string) {
  if(trace.length>65536)return false
  let loader=false,cache=false
  for(const line of trace.split(/\r?\n/)){
    if(line==='Traceback (most recent call last):')return false
    if(/^  File "[^"\r\n]+\/(?:site|dist)-packages\/transformers\/(?:[A-Za-z0-9_]+\/)*[A-Za-z0-9_]+\.py", line [1-9][0-9]{0,8}, in from_pretrained$/.test(line))
      loader=true
    if(loader && /^  File "[^"\r\n]+\/(?:site|dist)-packages\/(?:transformers\/utils\/hub|huggingface_hub\/file_download)\.py", line [1-9][0-9]{0,8}, in (?:cached_files?|hf_hub_download)$/.test(line))
      cache=true
    if(/^[A-Za-z_][\w.]*(?::|$)/.test(line))
      return cache && /^(?:OSError|huggingface_hub\.(?:utils\._errors|errors)\.LocalEntryNotFoundError):/.test(line)
  }
  return false
}

export function pythonStartupError(reason:unknown) {
  if (typeof reason!=='string') return
  return /^Python adapter startup failed \((ModuleResolutionError|FileNotFoundError|PermissionError|NotADirectoryError|IsADirectoryError|ImportError|AttributeError|TypeError|ValueError|ValidationError|KeyError|IndexError|RuntimeError|SyntaxError|OSError|LocalEntryNotFoundError|ConnectionError|TimeoutError), /.exec(reason)?.[1]
}

// A read-only filesystem failure can include the source line without an
// exception class. Never copy the rest of stderr or an absolute host path.
export function pythonStartupLocation(reason:unknown) {
  if (typeof reason!=='string') return
  const type=pythonStartupError(reason)
  const prefix='Python adapter startup failed ('+(type?type+', ':'')
  if (!reason.startsWith(prefix)) return
  const location=/^((?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.py#L[1-9][0-9]{0,8})\)(?:。|$)/.exec(reason.slice(prefix.length,prefix.length+403))?.[1]
  return location && location.length<=400 ? location : undefined
}

export function pythonStartupCondition(reason:unknown):PythonStartupCondition|undefined {
  const location=pythonStartupLocation(reason)
  if (!location || typeof reason!=='string') return
  const type=pythonStartupError(reason) ?? ''
  const message=reason.slice(reason.indexOf(')。')+2)
  for(const item of Object.values(startupMessages))
    if (type===item.error && message.startsWith(item.text+(item.condition==='settings-field'?' ':'。'))) return item.condition
}
