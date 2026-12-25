// LOCKED: false
import assert from 'node:assert/strict'
import {safeRepoPath} from './repo-manifests.js'
import {object} from '../../metaharness/manifest.js'

// A group must be a single idempotent directory operation over a finite
// list. Only the caller can grant installation after checking the whole
// file tree. A helper call never authorizes a new path by itself.
export const groupScanner=String.raw`
import ast,json,re,sys
entry,files=json.load(open(sys.argv[1],encoding="utf-8"))
trees={}
for path,src in files.items():
    try: trees[path]=ast.parse(src,filename=path)
    except (ValueError,SyntaxError,RecursionError): pass

def name(n):
    return n.id if isinstance(n,ast.Name) else None
def value(n):
    return n.value if isinstance(n,ast.Constant) and isinstance(n.value,str) else None
def target(n):
    return name(n.targets[0]) if isinstance(n,ast.Assign) and len(n.targets)==1 else None
def invocation(n,fn,arity):
    if not isinstance(n,ast.Call) or n.keywords or len(n.args)!=arity: return False
    obj=n.func
    parts=fn.split(".")
    for part in reversed(parts[1:]):
        if not isinstance(obj,ast.Attribute) or obj.attr!=part: return False
        obj=obj.value
    return name(obj)==parts[0]
def safe(s):
    return bool(s and re.fullmatch(r"\.?(?!__)[A-Za-z_]\w{0,63}",s,re.ASCII))
def mkdir(n):
    if not isinstance(n,ast.Expr) or not isinstance(n.value,ast.Call): return
    c=n.value
    if not (isinstance(c.func,ast.Attribute) and name(c.func.value)=="os" and
            c.func.attr=="makedirs" and len(c.args)==1 and len(c.keywords)==1): return
    k=c.keywords[0]
    if k.arg=="exist_ok" and isinstance(k.value,ast.Constant) and k.value.value is True: return c.args[0]

def bindings(tree):
    assigned={}
    for n in ast.walk(tree):
        key=None
        if isinstance(n,ast.Name) and isinstance(n.ctx,(ast.Store,ast.Del)): key=n.id
        if isinstance(n,ast.arg): key=n.arg
        if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef,ast.ExceptHandler)): key=n.name
        if isinstance(n,ast.alias): key=n.asname or n.name.split(".")[0]
        if key: assigned.setdefault(key,[]).append(n)
    return assigned
def module_ok(tree,assigned,lib):
    nodes=assigned.get(lib,[])
    allowed={a for n in tree.body if isinstance(n,ast.Import) for a in n.names
             if not a.asname and (a.name==lib or lib=="logging" and a.name=="logging.handlers")}
    return bool(nodes and set(nodes)==allowed and "*" not in assigned and "__file__" not in assigned)
def single_param(fn):
    a=fn.args
    return not (fn.decorator_list or a.posonlyargs or a.kwonlyargs or a.kwarg or a.vararg or a.defaults) and len(a.args)==1

# A pure, one-argument wrapper may join a default segment to a fixed root.
# Never read an environment variable, invoke the wrapper or follow overrides.
def fallback(call,functions):
    if not isinstance(call,ast.Call) or call.keywords or len(call.args)!=1: return
    fn=functions.get(name(call.func))
    arg=call.args[0]
    if not fn or not single_param(fn) or not invocation(arg,"os.getenv",2): return
    if not value(arg.args[0]) or not safe(value(arg.args[1])): return
    body=fn.body
    if isinstance(body[0],ast.Expr) and value(body[0].value): body=body[1:]
    if len(body)!=1 or not isinstance(body[0],ast.Return): return
    r=body[0].value
    if invocation(r,"os.path.abspath",1): r=r.args[0]
    if not invocation(r,"os.path.join",2): return
    base,child=r.args
    if invocation(child,"os.path.expanduser",1): child=child.args[0]
    if name(child)==fn.args.args[0].arg and name(base) and name(base)!=name(child):
        return base,value(arg.args[1])

def anchored(expr,path,aliases,functions):
    up=0
    parts=[]
    for _ in range(16):
        if len(parts)>4: return
        key=name(expr)
        if key=="__file__":
            here=path.split("/")
            if 1<=up<=len(here) and parts: return "/".join(here[:-up]+parts)
            return
        if key in aliases:
            expr=aliases[key]
            continue
        if invocation(expr,"os.path.dirname",1):
            up+=1
            expr=expr.args[0]
        elif invocation(expr,"os.path.abspath",1): expr=expr.args[0]
        elif not up and any(invocation(expr,"os.path.join",i) for i in range(2,6)):
            more=[value(aliases.get(name(e),e)) for e in expr.args[1:]]
            if not all(map(safe,more)): return
            parts=more+parts
            expr=expr.args[0]
        elif not up:
            default=fallback(expr,functions)
            if not default: return
            expr,leaf=default
            parts.insert(0,leaf)
        else: return

groups=[]
def declarations(path,collect):
    tree=trees.get(path)
    if tree is None: return {}
    assigned=bindings(tree)
    if not module_ok(tree,assigned,"os"): return {}
    aliases={}
    functions={}
    roots={}
    imported=False
    for stmt in tree.body:
        if isinstance(stmt,ast.Import) and any(i.name=="os" and not i.asname for i in stmt.names): imported=True
        if not imported: continue
        key=target(stmt)
        if key and len(assigned[key])==1:
            aliases[key]=stmt.value
            roots[key]=anchored(stmt.value,path,aliases,functions)
        if isinstance(stmt,ast.FunctionDef) and len(assigned[stmt.name])==1: functions[stmt.name]=stmt
        if not (collect and isinstance(stmt,ast.For) and not stmt.orelse and len(stmt.body)==1 and name(stmt.target)
                and isinstance(stmt.iter,(ast.Tuple,ast.List)) and 1<=len(stmt.iter.elts)<=8
                and name(mkdir(stmt.body[0]))==name(stmt.target)): continue
        paths=[anchored(expr,path,aliases,functions) for expr in stmt.iter.elts]
        if not all(paths) or len(set(paths))!=len(paths): continue
        leaves=sorted(p for p in paths if not any(other.startswith(p+"/") for other in paths))
        groups.append(dict(file=path,line=stmt.body[0].lineno,paths=leaves))
    return roots

for path in trees:
    if "makedirs" in files[path]: declarations(path,True)

# A file logger in a directly imported helper can confirm a diagnostic
# leaf already declared above. Require a unique local module at each hop.
def imported(tree,key,before,guarded=False):
    choices=[]
    for n in tree.body:
        if n.lineno>=before: break
        for node in (n.body if guarded and isinstance(n,ast.Try) else [n]):
            if not isinstance(node,ast.ImportFrom) or node.level or not node.module: continue
            for a in node.names:
                if key==(a.asname or a.name):
                    path=node.module.replace(".","/")+".py"
                    if not path in trees or any(f.endswith("/"+path) or f==path[:-3]+"/__init__.py" for f in files): return
                    choices.append((path,a))
    if len(choices)!=1: return
    path,a=choices[0]
    others=[n for n in bindings(tree).get(key,[]) if n is not a]
    if others and not (guarded and len(others)==1 and isinstance(others[0],ast.FunctionDef) and
        any(isinstance(n,ast.Try) and any(isinstance(s,ast.ImportFrom) and a in s.names for s in n.body)
            and any(others[0] in h.body for h in n.handlers) for n in tree.body)): return
    return path,a.name

def logger_root(path,func,index,arity):
    tree=trees[path]
    assigned=bindings(tree)
    if not all(module_ok(tree,assigned,k) for k in ("os","logging")): return
    defs=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name==func]
    if len(defs)!=1 or len(assigned[func])!=1: return
    fn=defs[0]
    if fn.decorator_list or len(fn.args.args)!=arity or fn.args.posonlyargs: return
    param=fn.args.args[index].arg
    local=bindings(fn)
    if len(local[param])!=1: return
    for i,n in enumerate(fn.body[:-2]):
        filename=target(n)
        if not filename or len(local[filename])!=1 or not invocation(n.value,"os.path.join",2): continue
        base,relative=n.value.args
        if not name(base) or name(relative)!=param: continue
        parent=mkdir(fn.body[i+1])
        if not invocation(parent,"os.path.dirname",1) or name(parent.args[0])!=filename: continue
        sink=fn.body[i+2]
        if not isinstance(sink,(ast.Assign,ast.Expr)) or not isinstance(sink.value,ast.Call): continue
        call=sink.value
        if not call.args or name(call.args[0])!=filename: continue
        if not any(invocation(ast.Call(func=call.func,args=call.args,keywords=[]),method,len(call.args)) for method in (
             "logging.FileHandler","logging.handlers.RotatingFileHandler","logging.handlers.TimedRotatingFileHandler")): continue
        root=imported(tree,name(base),fn.lineno)
        if root: return declarations(root[0],False).get(root[1])

def diagnostics():
    tree=trees.get(entry)
    if tree is None or not module_ok(tree,bindings(tree),"os"): return
    for n in tree.body:
        if not target(n) or not isinstance(n.value,ast.Call): continue
        c=n.value
        if not name(c.func) or c.keywords or not 1<=len(c.args)<=4: continue
        for i,arg in enumerate(c.args):
            if not any(invocation(arg,"os.path.join",j) for j in range(2,5)): continue
            parts=[value(a) for a in arg.args]
            if not all(map(safe,parts[:-1])) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}\.(?:log|txt)",parts[-1] or ""): continue
            helper=imported(tree,name(c.func),n.lineno,True)
            if helper:
                base=logger_root(*helper,i,len(c.args))
                if base: yield "/".join([base]+parts[:-1])

logs=set(diagnostics()) if groups else set()
for group in groups: group["logs"]=sorted(logs.intersection(group["paths"]))
print(json.dumps(groups if len(groups)<=64 else []))
`

export interface StartupGroup {file:string;line:number;paths:string[];logs:string[]}

export function startupPathPart(part:string,hidden=false) {
  return (hidden?/^\.?(?!__)[A-Za-z_]\w{0,63}$/:/^(?!__)[A-Za-z_]\w{0,63}$/).test(part) &&
    !/^(?:\.(?:git|hg|svn|ssh|aws|config|env|venv|github)|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(part)
}

export function parseStartupGroups(value:unknown,files:Record<string,string>):StartupGroup[] {
  assert(Array.isArray(value) && value.length<=64,'invalid Python startup groups')
  const groups:StartupGroup[]=[]
  for (const group of value) {
    object(group,['file','line','paths','logs'])
    const {file,line,paths,logs}=group
    assert(typeof file==='string' && Object.hasOwn(files,file) && typeof line==='number' && Number.isSafeInteger(line) && line>0 &&
      Array.isArray(paths) && paths.length>=1 && paths.length<=8 && paths.every(p=>typeof p==='string') &&
      Array.isArray(logs) && logs.length<=paths.length && logs.every(p=>paths.includes(p)), 'invalid Python startup declaration')
    if (paths.every(p=>safeRepoPath(p) && p.split('/').every((s:string,i:number,a:string[])=>
          startupPathPart(s,i>0 && i===a.length-1 && !logs.includes(p))))) groups.push({file,line,paths,logs})
  }
  return groups.sort((a,b)=>a.file===b.file?a.line-b.line:a.file<b.file?-1:1)
}

// Validate the recorded locations and the exact distinction between empty
// and temporary writable leaves even when only graph metadata is available.
export function checkStartupGroups(project:{files:{path:string}[];startupGroups?:StartupGroup[];startupDirectories?:string[];startupLogDirectories?:string[]}) {
  if (project.startupGroups===undefined) return
  const files=Object.fromEntries(project.files.filter(f=>f.path.endsWith('.py')).map(f=>[f.path,'']))
  const groups=parseStartupGroups(project.startupGroups,files)
  assert(groups.length>0 && groups.length===project.startupGroups.length && groups.every((g,i)=>
    g.file===project.startupGroups![i]!.file && g.line===project.startupGroups![i]!.line && (i===0 || groups[i-1]!.file!==g.file || groups[i-1]!.line<g.line) &&
    new Set(g.logs).size===g.logs.length && new Set(g.paths).size===g.paths.length &&
    g.paths.every(p=>(g.logs.includes(p)?project.startupLogDirectories:project.startupDirectories)?.includes(p))),
  'invalid Python startup group metadata')
}
