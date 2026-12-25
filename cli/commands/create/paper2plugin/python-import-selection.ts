// LOCKED: false
import assert from 'node:assert/strict'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {object} from '../../metaharness/manifest.js'

// This describes a derived adapter view. Every file in the source manifest,
// including the caller, retains its original digest. The adapter can never
// supply replacement code, substitute a symbol, or omit an entire import.
export interface PythonImportSelection {
  caller:string; provider:string; module:string; line:number; omitted:string[]; sha256:string
}

type Scope={
  root:string; entry:string; files:{path:string}[]; missing?:string[]; guardedMissing?:string[];
  functionPrefix?:unknown; startupLogDirectories?:string[]; startupDirectories?:string[];
  supportRoots?:string[]; srcRoot?:string; importOutputDirectories?:string[]; importArgumentReaders?:string[]
}

export function readImportSelection(raw:unknown,project:Scope,files?:Record<string,string>) {
  const info=object(raw,['caller','provider','module','line','omitted','sha256']) as unknown as PythonImportSelection
  const {caller,provider,module,line,omitted,sha256}=info
  const name=(s:unknown)=>typeof s==='string' && /^[A-Za-z][A-Za-z0-9_]{0,119}$/.test(s)
  assert(typeof module==='string' && module.length<=240 && module.split('.').every(name) &&
    typeof caller==='string' && typeof provider==='string' && caller!==provider &&
    Number.isSafeInteger(line) && line>0 && line<=262144 && Array.isArray(omitted) &&
    omitted.length>0 && omitted.length<=32 && new Set(omitted).size===omitted.length && omitted.every(name) &&
    typeof sha256==='string' && /^[a-f0-9]{64}$/.test(sha256),'invalid Python import selection')
  const root=project.root?project.root+'/':''
  assert(!project.functionPrefix && !project.startupLogDirectories && !project.startupDirectories &&
    !project.importOutputDirectories && !project.importArgumentReaders && !project.missing?.length &&
    !project.guardedMissing && !project.supportRoots && !project.srcRoot &&
    project.files.length>=2 && project.files.every(f=>f.path.startsWith(root) && f.path.endsWith('.py')) &&
    project.files.filter(f=>f.path===caller || f.path===provider).length===2 &&
    provider===root+module.replaceAll('.','/')+'.py' && provider!==project.entry,
    'expected a complete local Python import in one pinned root')
  if(files){
    const callerSource=files[caller]
    assert(typeof callerSource==='string' && typeof files[provider]==='string','missing Python import source')
    const rows=callerSource.split('\n')
    const row=rows[line-1]??''
    const prefix='from '+module+' import '
    const symbols=row.slice(prefix.length).split(', ')
    const kept=symbols.filter(s=>!omitted.includes(s))
    assert(row.startsWith(prefix) && row.length<=2048 && symbols.every(name) &&
      new Set(symbols).size===symbols.length && kept.length>0 &&
      symbols.filter(s=>omitted.includes(s)).join(',')===omitted.join(','),
      'Python import selection does not match the pinned statement')
    rows[line-1]=prefix+kept.join(', ')
    assert(intakeHash(rows.join('\n'))===sha256,'Python import selection digest changed')
  }
  return info
}

// This exact routine runs in the isolated read-only scanner and again before
// the adapter loads code. It knows no repository, symbol or task names.
export const importSelectionCheck=String.raw`import ast, re
def _import_selection(texts, caller, provider, module, line):
    if caller not in texts or provider not in texts or caller==provider or type(line)!=int or line<1: return
    if not re.fullmatch(r'[A-Za-z]\w*(?:\.[A-Za-z]\w*)*',module,re.ASCII): return
    roots={}
    reflective={'__all__','globals','locals','eval','exec','vars','dir','inspect','importlib',
                'getattr','setattr','delattr','__import__','__builtins__','__dict__','modules',
                '__getattribute__','__getattr__','__setattr__','__globals__','_getframe',
                'f_globals','f_locals','currentframe','__loader__','__spec__','builtins'}
    for path,text in texts.items():
        if not path.endswith('.py') or '\r' in text or '\f' in text: return
        for header in text.split('\n',2)[:2]:
            encoding=re.match(r'^[ \t]*#.*?coding[:=][ \t]*([-\w.]+)',header,re.ASCII)
            if encoding and encoding.group(1).lower() not in ('utf-8','utf8','utf_8'): return
        try: tree=ast.parse(text)
        except (SyntaxError,ValueError,OverflowError,RecursionError): return
        # Do not reason about wildcard exports, reflective lookup, module
        # replacement, runtime namespace mutation or dynamic code loading.
        for node in ast.walk(tree):
            if isinstance(node,ast.alias) and (node.name=='*' or node.asname in reflective or reflective.intersection(node.name.split('.'))): return
            if isinstance(node,ast.ImportFrom) and node.module and reflective.intersection(node.module.split('.')): return
            if isinstance(node,ast.Name) and node.id in reflective: return
            if isinstance(node,ast.Attribute) and node.attr in reflective: return
            if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef)) and node.name=='__getattr__': return
        roots[path]=tree
    src=texts[caller].split('\n')
    candidates=[n for n in roots[caller].body if isinstance(n,ast.ImportFrom) and n.lineno==line and n.end_lineno==line and n.module==module and not n.level]
    if len(candidates)!=1 or line>len(src) or len(src[line-1])>2048: return
    named=candidates[0].names
    if any(a.asname or not re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,119}',a.name) for a in named): return
    names=[a.name for a in named]
    prefix='from '+module+' import '
    if len(set(names))!=len(names) or src[line-1]!=prefix+', '.join(names): return
    defined=set()
    for n in roots[provider].body:
        if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)):
            defined.add(n.name)
        elif isinstance(n,ast.Assign) and all(isinstance(t,ast.Name) for t in n.targets):
            defined.update(t.id for t in n.targets)
        elif isinstance(n,ast.Assign) and len(n.targets)==1 and isinstance(n.targets[0],ast.Subscript):
            # A write to a literal mapping key leaves the module's set of
            # local bindings unchanged. Preserve the statement and its effect.
            target=n.targets[0]
            if not isinstance(target.slice,ast.Constant) or not isinstance(n.value,ast.Constant): return
            owner=target.value
            if isinstance(owner,ast.Attribute): owner=owner.value
            if not isinstance(owner,ast.Name): return
        elif isinstance(n,ast.AnnAssign) and isinstance(n.target,ast.Name) and n.value is not None:
            defined.add(n.target.id)
        elif isinstance(n,(ast.Import,ast.ImportFrom)):
            defined.update(a.asname or a.name.split('.')[0] for a in n.names)
        elif not (isinstance(n,ast.Expr) and isinstance(n.value,ast.Constant) and isinstance(n.value.value,str)):
            return
    omitted=[s for s in names if s not in defined]
    kept=[s for s in names if s in defined]
    if not kept or not 1<=len(omitted)<=32: return
    # Even a mention in a string, comment or another captured module is
    # enough to decline. The whole original statement is matched above.
    if any(sum(text.count(s) for text in texts.values())!=1 for s in omitted): return
    # Python normalizes identifiers and decodes escapes before lookup.
    for tree in roots.values():
        for n in ast.walk(tree):
            if isinstance(n,ast.Name) and n.id in omitted: return
            if isinstance(n,ast.Attribute) and n.attr in omitted: return
            if isinstance(n,ast.Constant) and isinstance(n.value,str) and any(s in n.value for s in omitted): return
    src[line-1]=prefix+', '.join(kept)
    derived='\n'.join(src)
    receipt=dict(caller=caller,provider=provider,module=module,line=line,omitted=omitted,
                 sha256=hashlib.sha256(derived.encode('utf-8')).hexdigest())
    return receipt,derived
`

export const importSelectionScan=importSelectionCheck+String.raw`import sys,json,hashlib
with open(sys.argv[1],encoding='utf-8') as handle:
    args,texts=json.load(handle)
caller,provider,module,raw_line=args
review=_import_selection(texts,caller,provider,module,int(raw_line))
print(json.dumps(review[0] if review else None))
`
