// LOCKED: false
// A selected module can be loaded at its own root only if it has no
// package-relative state. Read syntax alone. Do not import the package,
// resolve a module on the maintainer's machine or evaluate a default.
export const standaloneModuleScan=String.raw`
import ast, json, sys, symtable
def check():
    (entry,fn,package,init,sibling,missing),files=json.load(open(sys.argv[1],encoding="utf8"))
    def parse(path):
        tree=ast.parse(files[path])
        return tree.body[1:] if ast.get_docstring(tree) is not None else tree.body
    def no_effects(node):
        return all(not isinstance(n,(ast.Call,ast.Lambda,ast.NamedExpr,ast.comprehension,ast.Await)) for n in ast.walk(node))
    # Only an explicit re-export of this function followed by an unrelated
    # module is eligible. Reject eager initialization or mutation.
    exposed=False
    chain=False
    leaf=entry.rsplit('/',1)[-1][:-3]
    other=sibling.rsplit('/',1)[-1][:-3]
    for s in parse(init):
        if isinstance(s,ast.ImportFrom):
            if s.level==1 and s.module==leaf and any(n.name in (fn,'*') and n.asname is None for n in s.names):
                if exposed or any(n.asname==fn for n in s.names):return False
                exposed=True
            elif any((n.asname or n.name) in (fn,'*') for n in s.names):return False
            if exposed and s.level==1 and s.module==other: chain=True
        elif isinstance(s,ast.Import):
            if any((n.asname or n.name.split('.')[0])==fn for n in s.names):return False
        elif isinstance(s,ast.Assign):
            if not isinstance(s.value,ast.Constant) or not all(isinstance(t,ast.Name) and t.id!=fn for t in s.targets):return False
        elif isinstance(s,ast.ClassDef):
            if s.name==fn or s.decorator_list or s.keywords or not all(isinstance(b,ast.Name) and b.id!=fn for b in s.bases):return False
            if any(not isinstance(t,(ast.FunctionDef,ast.AsyncFunctionDef,ast.Pass)) or
                   getattr(t,'decorator_list',[]) or hasattr(t,'args') and not no_effects(t.args) or
                   getattr(t,'returns',None) and not no_effects(t.returns) for t in s.body):return False
        else: return False
    if not chain:return False
    # importRefs already checks that the missing dependency is direct. Reject
    # eager code in the sibling, even when it also has a genuine bad import.
    literals={}
    for s in parse(sibling):
        if isinstance(s,(ast.Import,ast.ImportFrom)):continue
        if isinstance(s,(ast.FunctionDef,ast.AsyncFunctionDef)):
            if s.decorator_list or not no_effects(s.args) or s.returns and not no_effects(s.returns):return False
            continue
        if not isinstance(s,ast.Assign) or len(s.targets)!=1 or not isinstance(s.targets[0],ast.Name):return False
        key,value=s.targets[0].id,s.value
        if key==fn or key in literals:return False
        if isinstance(value,ast.Constant):literals[key]=value.value
        elif (isinstance(value,ast.Call) and not value.keywords and len(value.args)==1 and
              isinstance(value.func,ast.Attribute) and value.func.attr=='import_module' and
              isinstance(value.func.value,ast.Name) and value.func.value.id=='importlib'):
            arg=value.args[0]
            if (arg.value if isinstance(arg,ast.Constant) else literals.get(getattr(arg,'id',None)))!=missing:return False
        else:return False
    parts=init.split('/')
    for i in range(1,len(parts)-1):
        ancestor='/'.join(parts[:i]+['__init__.py'])
        if ancestor in files and parse(ancestor):return False
    definitions=set()
    imports=set()
    root=package.split('.')[0]
    denied={'__import__','eval','exec','getattr','setattr','globals','locals','vars','open','compile',
            'importlib','inspect','sys','pkgutil','runpy','builtins','os','pathlib','site','pkg_resources'}
    names=set('abs all any bool bytes dict enumerate filter float int isinstance len list map max min range reversed round set sorted str sum tuple zip Exception ValueError KeyError IndexError RuntimeError TypeError'.split())
    for s in parse(entry):
        if isinstance(s,ast.Import):
            for n in s.names:
                if '.' in n.name or n.name in denied or n.name in (root,leaf):return False
                imports.add(n.asname or n.name)
            continue
        if not isinstance(s,ast.FunctionDef) or s.name in definitions or s.decorator_list:return False
        if any(d is not None and not isinstance(d,ast.Constant) for d in s.args.defaults+s.args.kw_defaults):return False
        if not no_effects(s.args) or (s.returns and not no_effects(s.returns)):return False
        for n in ast.walk(s):
            if isinstance(n,(ast.Import,ast.ImportFrom,ast.Global,ast.Nonlocal,ast.ClassDef)):return False
            if isinstance(n,ast.Name) and (n.id in denied or n.id.startswith('__')):return False
            if isinstance(n,ast.Attribute) and (n.attr.startswith('__') or n.attr in denied or
                    n.attr in ('import_module','load_module','find_spec') or not isinstance(n.ctx,ast.Load)):return False
        definitions.add(s.name)
    if fn not in definitions or definitions & imports:return False
    def closed(block):
        return all(not n.is_global() or not n.is_referenced() or n.get_name() in names|definitions|imports
                   for n in block.get_symbols()) and all(closed(c) for c in block.get_children())
    return closed(symtable.symtable(files[entry],'<entry>','exec'))
try: print(json.dumps(check()))
except (SyntaxError,ValueError,RecursionError,KeyError):print("false")
`

// Static call hints only. Follow named methods of the same class. Never
// evaluate an expression, infer a provider, or serialize argument values.
export const serviceCallScanner=String.raw`
import ast,json,sys
entry,files=json.load(open(sys.argv[1],encoding="utf8"))
def select(scope,kind,name):
    found=[n for n in scope.body if isinstance(n,kind) and n.name==name]
    return found[0] if len(found)==1 else None
def chain(n):
    path=[]
    while isinstance(n,ast.Attribute) and len(path)<7:
        path.append(n.attr)
        n=n.value
    if isinstance(n,ast.Name): return (n.id,*reversed(path))
    return ()
def body(scope):
    pending=list(scope.body)
    while pending:
        n=pending.pop()
        if isinstance(n,(ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef,ast.Lambda,ast.GeneratorExp,ast.ListComp,ast.DictComp,ast.SetComp)):continue
        pending.extend(ast.iter_child_nodes(n))
        yield n
def configured(scope):
    clients={}
    writes={}
    for stmt in body(scope):
        if isinstance(stmt,(ast.Name,ast.Attribute)) and isinstance(stmt.ctx,(ast.Store,ast.Del)):
            name=chain(stmt)
            writes[name]=writes.get(name,0)+1
        if isinstance(stmt,ast.Assign) and len(stmt.targets)==1: target=stmt.targets[0]
        elif isinstance(stmt,ast.AnnAssign): target=stmt.target
        else: continue
        name=chain(target)
        if len(name)!=1 and not(len(name)==2 and name[0]=='self'):continue
        call=stmt.value
        if isinstance(call,ast.Call) and chain(call.func) and any(
            k.arg in ('api_key','api_base','base_url','endpoint','api_token','access_token') for k in call.keywords):
            clients[name]=stmt.lineno
    return {k:v for k,v in clients.items() if writes.get(k)==1},writes
def calls():
    tree=ast.parse(next(iter(files.values())))
    cls,_,method=entry.rpartition('.')
    scope=select(tree,ast.ClassDef,cls) if cls else tree
    if not scope:return
    fn=select(scope,ast.FunctionDef,method)
    if not fn:return
    init=select(scope,ast.FunctionDef,'__init__') if cls else None
    clients={k for k in configured(tree)[0] if len(k)==1}
    if init: clients.update(k for k in configured(init)[0] if len(k)==2)
    seen=set()
    queue=[fn]
    while queue and len(seen)<64:
        current=queue.pop()
        if current in seen:continue
        seen.add(current)
        local,writes=configured(current)
        shadow={(a.arg,) for a in ast.walk(current.args) if isinstance(a,ast.arg)}
        for n in body(current):
            if not isinstance(n,ast.Call): continue
            path=chain(n.func)
            if cls and len(path)==2 and path[0]=='self' and path not in writes:
                helper=select(scope,ast.FunctionDef,path[1])
                if helper and helper not in seen: queue.append(helper)
            key=path[:2] if path[:1]==('self',) else path[:1]
            if not key or key in shadow:continue
            if key in local:
                if n.lineno<=local[key]:continue
            elif key not in clients or key in writes or key[:1] in writes:continue
            names=path[len(key):]
            if not 1<=len(names)<=4:continue
            if any(not part.isascii() or part.startswith('_') or len(part)>24 or
                   any(word in part.lower() for word in ('secret','password','token','api_key','sk_')) for part in names):continue
            yield n.lineno,'.'.join(names)
try: print(json.dumps(sorted(set(calls()))[:8]))
except (ValueError,SyntaxError,RecursionError): print('[]')
`

// A literal read may be in an unused branch. Only report its shape and
// position. Never evaluate a fallback, an environment value or an import.
export const environmentScanner=String.raw`
import ast,json,sys
options,files=json.load(open(sys.argv[1],encoding="utf8"))
target,*names=options
names=set(names)
sites={}
review=sys.argv[2]=="resource-review"
indirect=[]
unbound=[]
def missing_calls(tree,source,target):
    # Follow explicit calls to functions in the same module. An external
    # host may inject bindings. Never infer a package or a runtime grant.
    import builtins,re,symtable
    dynamic={'globals','locals','exec','eval','setattr','vars','__import__'}
    for node in ast.walk(tree):
        if isinstance(node,ast.ImportFrom) and any(a.name=='*' for a in node.names): return []
        if isinstance(node,ast.Name) and node.id in dynamic: return []
    try: table=symtable.symtable(source,'<review>','exec')
    except (ValueError,RecursionError,SyntaxError): return []
    bound={s.get_name() for s in table.get_symbols() if s.is_assigned() or s.is_imported() or s.is_namespace() or s.is_declared_global()}
    def body(root):
        stack=list(root.body)
        while stack:
            node=stack.pop()
            if isinstance(node,(ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef,ast.Lambda,ast.ListComp,ast.SetComp,ast.DictComp,ast.GeneratorExp)): continue
            yield node
            stack.extend(ast.iter_child_nodes(node))
    assigned={n.id for n in body(tree) if isinstance(n,ast.Name) and isinstance(n.ctx,(ast.Store,ast.Del))}
    helpers={}
    for fn in tree.body:
        if not isinstance(fn,(ast.FunctionDef,ast.AsyncFunctionDef)) or fn.decorator_list or fn.name in assigned: continue
        symbol=table.lookup(fn.name)
        if not symbol.is_imported() and len(symbol.get_namespaces())==1:
            helpers[fn.name]=(fn,symbol.get_namespace())
    owner=tree
    for part in target.split('.'):
        candidates=[n for n in owner.body if isinstance(n,(ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef)) and n.name==part]
        if len(candidates)!=1: return []
        owner=candidates[0]
        tables=[t for t in table.get_children() if t.get_name()==part and t.get_lineno()==owner.lineno]
        if len(tables)!=1: return []
        table=tables[0]
    if not isinstance(owner,(ast.FunctionDef,ast.AsyncFunctionDef)): return []
    seen={}
    visited={owner}
    pending=[(owner,table,())]
    available=bound|set(vars(builtins))
    for fn,scope,via in pending:
        names={s.get_name() for s in scope.get_symbols() if s.is_global() and s.is_referenced()}
        calls=sorted((n.lineno,n.func.id) for n in body(fn) if isinstance(n,ast.Call) and isinstance(n.func,ast.Name) and n.func.id in names)
        for line,key in calls:
            route=via+(line,)
            if key in helpers:
                child,local=helpers[key]
                if child not in visited and len(route)<=8:
                    pending.append((child,local,route))
                    visited.add(child)
            elif key not in available and re.fullmatch('[a-zA-Z][a-zA-Z_0-9]{0,47}',key) and not re.search('password|secret|token|api_key|(?:^|_)sk_|sk_\w{20}|ghp_|github_pat_|[a-z0-9]{25}',key,re.I):
                seen[key]=min(route,seen.get(key,route))
    return sorted((path,key) for key,path in seen.items())[:8]
def parameter(key):
    # Only a public argument read directly in its defining function. A
    # nested scope, another binding or a computed expression stays unnamed.
    if not isinstance(key,ast.Name): return ('','')
    fn=key
    while fn is not None and not isinstance(fn,ast.FunctionDef):
        if isinstance(fn,(ast.ClassDef,ast.AsyncFunctionDef,ast.Lambda,ast.comprehension,ast.ListComp,ast.SetComp,ast.DictComp,ast.GeneratorExp,ast.arguments)): return ('','')
        child,fn=fn,parents.get(fn)
    if not fn or child not in fn.body or key.id not in {a.arg for a in fn.args.args+fn.args.kwonlyargs}: return ('','')
    owner=parents.get(fn)
    if owner is tree: name=fn.name
    elif isinstance(owner,ast.ClassDef) and parents.get(owner) is tree: name=owner.name+'.'+fn.name
    else: return ('','')
    if not name.isascii() or not key.id.isascii() or max(len(name),len(key.id))>256: return ('','')
    for n in ast.walk(fn):
        if isinstance(n,ast.arg) and n.arg=='os': return ('','')
        if isinstance(n,ast.Name) and isinstance(n.ctx,(ast.Store,ast.Del)) and n.id in (key.id,'os'): return ('','')
        if isinstance(n,ast.alias) and (n.asname or n.name.split('.')[0]) in (key.id,'os'): return ('','')
        if getattr(n,'name',None) in (key.id,'os') or getattr(n,'rest',None) in (key.id,'os'): return ('','')
    return (name,key.id)
for index,(path,source) in enumerate(files.items()):
    try: tree=ast.parse(source)
    except (SyntaxError,ValueError,RecursionError):
        if review and not any(name in source for name in names): continue
        print("null")
        sys.exit(0)
    if review and index==0 and target:
        unbound=missing_calls(tree,source,target)
    for n in ast.walk(tree):
        if isinstance(n,ast.ImportFrom):
            for alias in n.names:
                bound=alias.asname or alias.name
                if bound in names:
                    result=(bound,'module-import',False,None)
                    sites[result]=min((index,n.lineno),sites.get(result,(index,n.lineno)))
    if not any(isinstance(n,ast.Import) and any(a.name=='os' and not a.asname for a in n.names) for n in tree.body):
        continue
    parents={child:p for p in ast.walk(tree) for child in ast.iter_child_nodes(p)}
    def attr(node,name):
        return isinstance(node,ast.Attribute) and node.attr==name
    def os_name(node):
        return isinstance(node,ast.Name) and node.id=='os'
    def environ(node):
        return attr(node,'environ') and os_name(node.value)
    locations={}
    for node,parent in parents.items():
        if isinstance(node,ast.Call) and node.args and not node.keywords and len(node.args)<=2:
            f=node.func
            if attr(f,'getenv') and os_name(f.value): reader='getenv'
            elif attr(f,'get') and environ(f.value): reader='environ.get'
            else: continue
            key=node.args[0]
            fallback=len(node.args)>1
        elif isinstance(node,ast.Subscript) and isinstance(node.ctx,(ast.Load,ast.Store)) and environ(node.value):
            reader='environ[]' if isinstance(node.ctx,ast.Load) else 'environ-write'
            key=node.slice
            if hasattr(ast,'Index') and isinstance(key,ast.Index): key=key.value
            fallback=False
        else: continue
        if not isinstance(key,ast.Constant):
            # Diagnostic locations only. Never resolve a computed name, emit
            # its expression/default, or bind it to a requested credential.
            if review and len(indirect)<8 and reader!='environ-write' and isinstance(key,(ast.Name,ast.Attribute,ast.Subscript,ast.Call,ast.JoinedStr,ast.BinOp)):
                loc=(node.lineno,reader)
                locations[loc]=None if loc in locations else key
            continue
        if key.value not in names: continue
        conversion=None
        if isinstance(parent,ast.Call) and isinstance(parent.func,ast.Name) and parent.args and parent.args[0] is node:
            if parent.func.id in ('int','float'): conversion=parent.func.id
        if isinstance(parent,ast.BoolOp) and isinstance(parent.op,ast.Or) and node is not parent.values[-1]:
            fallback=True
        # Keep distinct kinds, not a list of every occurrence in a loop.
        result=(key.value,reader,fallback,conversion)
        sites[result]=min((index,node.lineno),sites.get(result,(index,node.lineno)))
    for (line,reader),key in sorted(locations.items())[:8-len(indirect)]:
        indirect.append((index,line,reader,*parameter(key)))
print(json.dumps([[[*k,*v] for k,v in sites.items()],indirect,unbound]))
`

// Select one literal absolute import per observed missing module. Prefer
// a direct statement, then project entry, path and line. An import site
// does not establish that this code path ran or identify a distribution.
export const importSiteScanner=String.raw`
import ast, json, sys
names,files=json.load(open(sys.argv[1],encoding="utf8"))
best={}
# Pair only unambiguous top-level imports with direct constructor calls.
# A binding reused even in a nested scope is inconclusive. Never expose
# arguments, infer a model ID, or import any of the scanned modules.
def pretrained_calls(tree):
    bindings={}
    changed=set()
    imported_at={}
    calls=[]
    def bind(name):
        if name: changed.add(name)
    for node in ast.walk(tree):
        if isinstance(node,(ast.Import,ast.ImportFrom)):
            for alias in node.names:
                if alias.name=="*": return {}
                name=alias.asname or alias.name.split('.')[0]
                if isinstance(node,ast.Import) and '.' in alias.name and not alias.asname: bind(name)
                if name in bindings: bind(name)
                bindings[name]=alias
                imported_at[alias]=node.lineno
        elif isinstance(node,ast.Name) and isinstance(node.ctx,(ast.Del,ast.Store)): bind(node.id)
        elif isinstance(node,ast.Attribute) and isinstance(node.ctx,(ast.Del,ast.Store)):
            owner=node.value
            while isinstance(owner,ast.Attribute): owner=owner.value
            if isinstance(owner,ast.Name): bind(owner.id)
        elif isinstance(node,ast.arg): bind(node.arg)
        elif isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef,ast.ExceptHandler)): bind(node.name)
        elif isinstance(node,(ast.Global,ast.Nonlocal)):
            for name in node.names: bind(name)
        elif type(node).__name__ in ('MatchAs','MatchStar','TypeVar','ParamSpec','TypeVarTuple'): bind(node.name)
        elif type(node).__name__=='MatchMapping': bind(node.rest)
        elif isinstance(node,ast.Call) and isinstance(node.func,ast.Attribute) and node.func.attr=='from_pretrained':
            owner=node.func.value
            while isinstance(owner,ast.Attribute): owner=owner.value
            if isinstance(owner,ast.Name): calls.append((owner.id,node.lineno))
    hits={}
    for name,line in sorted(calls,key=lambda item:item[1]):
        alias=bindings.get(name)
        if alias and name not in changed and imported_at[alias]<line:
            hits.setdefault(alias,line)
    return hits
for position,(path,source) in enumerate(files.items()):
    try: tree=ast.parse(source)
    except (SyntaxError,ValueError,RecursionError): continue
    direct=set(tree.body)
    loaders=pretrained_calls(tree) if 'from_pretrained' in source else {}
    for node in ast.walk(tree):
        members=None
        if isinstance(node,ast.Import):
            imports=[(alias.name,loaders.get(alias)) for alias in node.names]
        elif isinstance(node,ast.ImportFrom) and not node.level and node.module:
            line=min((loaders[a] for a in node.names if a in loaders),default=None)
            imports=[(node.module,line)]
            # Keep a complete literal list for this statement or no list.
            # Local aliases and attribute reads are not provider exports.
            selected=list(dict.fromkeys(a.name for a in node.names))
            if len(selected)<=16 and all(n.isascii() and n.isidentifier() and len(n)<=80 for n in selected):
                members=selected
        else: continue
        for ref,line in imports:
            if not ref.isascii() or len(ref)>240: continue
            for name in names:
                if ref!=name and not ref.startswith(name+"."): continue
                rank=(node not in direct,position,node.lineno,ref)
                if name not in best or rank<best[name][0]:
                    best[name]=(rank,[name,path,node.lineno,ref,node in direct,line if node in direct else None,members])
print(json.dumps([best[name][1] for name in names if name in best]))
`

// Inspect only the public expression covering the observed source
// line. No import, evaluation, repository lookup or cache access.
export const startupScanner=String.raw`
import ast, json, re, sys, symtable
from collections import Counter
def inspect():
    line,files=json.load(open(sys.argv[1],encoding="utf8"))
    try: tree=ast.parse(next(iter(files.values())))
    except (SyntaxError,ValueError,RecursionError): return
    line=int(line)
    def spelling(expr):
        if isinstance(expr,ast.Name): return [expr.id]
        if isinstance(expr,ast.Attribute):
            prefix=spelling(expr.value)
            if prefix: return prefix+[expr.attr]
    imported={}
    rebound=Counter()
    wildcard=False
    constants={}
    for n in ast.walk(tree):
        if isinstance(n,ast.Name) and isinstance(n.ctx,(ast.Store,ast.Del)):
            rebound[n.id]+=1
        elif isinstance(n,ast.arg): rebound[n.arg]+=1
        elif isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)): rebound[n.name]+=1
        elif isinstance(n,(ast.Import,ast.ImportFrom)):
            for a in n.names:
                if a.name=='*': wildcard=True
                local=a.asname or a.name.split('.')[0]
                if n not in tree.body or n.lineno>=line or local in imported or getattr(n,'level',0):
                    rebound[local]+=1
                else:
                    imported[local]=([n.module] if isinstance(n,ast.ImportFrom) else [])+[a.name]
    if sys.argv[2]=='environment-guard':
        # The traceback selects a single failed branch. Inspect the reads,
        # never the exception message or values in the caller's environment.
        if wildcard or imported.get('os')!=['os'] or rebound['os']: return
        guards=[n for n in tree.body if isinstance(n,ast.If) and len(n.body)==1 and
            not n.orelse and isinstance(n.body[0],ast.Raise) and n.body[0].lineno==line]
        if len(guards)!=1: return
        guard=guards[0]
        failure=guard.body[0]
        exc=failure.exc
        if failure.cause or not isinstance(exc,ast.Call) or not isinstance(exc.func,ast.Name) or \
           exc.func.id not in ('ValueError','RuntimeError') or rebound[exc.func.id] or exc.func.id in imported or \
           exc.keywords or len(exc.args)>1 or (exc.args and not isinstance(exc.args[0],ast.Constant)): return
        test=guard.test
        terms=test.values if isinstance(test,ast.BoolOp) else [test]
        # not a OR not b fails on either missing value (both are required).
        # not a AND not b permits either value to satisfy this guard.
        any_of=isinstance(test,ast.BoolOp) and isinstance(test.op,ast.And)
        if len(terms)>8 or (any_of and len(terms)!=2): return
        sites={}
        start=tree.body.index(guard)-len(terms)
        if start<0: return
        reads=tree.body[start:start+len(terms)]
        if not any(isinstance(n,ast.Import) and any(a.name=='os' and not a.asname for a in n.names)
                   for n in tree.body[:start]): return
        for n in ast.walk(tree):
            if isinstance(n,ast.Attribute) and not isinstance(n.ctx,ast.Load) and \
               (spelling(n) or [])[:1]==['os']: return
            if isinstance(n,ast.ExceptHandler) and n.name: rebound[n.name]+=1
            if type(n).__name__ in ('MatchAs','MatchStar','MatchMapping'):
                rebound[getattr(n,'name',None) or getattr(n,'rest',None)]+=1
        if rebound['os'] or rebound[exc.func.id]: return
        for term in terms:
            if isinstance(term,ast.UnaryOp) and isinstance(term.op,ast.Not): name=term.operand
            elif isinstance(term,ast.Compare) and len(term.ops)==1 and isinstance(term.ops[0],ast.Is) and \
                 isinstance(term.comparators[0],ast.Constant) and term.comparators[0].value is None: name=term.left
            else: return
            if not isinstance(name,ast.Name) or rebound[name.id]!=1 or name.id in imported: return
            options=[n for n in reads if isinstance(n,ast.Assign) and len(n.targets)==1 and
                     isinstance(n.targets[0],ast.Name) and n.targets[0].id==name.id]
            if len(options)!=1: return
            read=options[0].value
            if not isinstance(read,ast.Call) or spelling(read.func) not in (['os','getenv'],['os','environ','get']) or \
               read.keywords or len(read.args)!=1 or not isinstance(read.args[0],ast.Constant): return
            ref=read.args[0].value
            if not isinstance(ref,str) or ref in sites or not re.fullmatch('[A-Z][A-Z0-9_]{1,127}',ref): return
            sites[ref]=read.lineno
        return {'error':exc.func.id,'anyOf':any_of,'reads':sites}
    if sys.argv[2]=='settings-fields':
        # A Pydantic field is not always an environment variable of the
        # same name. Recognize a direct, no-argument V2 settings instance
        # with a literal configuration and its required string fields.
        if wildcard: return
        def origin(expr):
            parts=spelling(expr)
            if parts and parts[0] in imported and not rebound[parts[0]]:
                return '.'.join(imported[parts[0]]+parts[1:])
        classes={n.name:n for n in tree.body if isinstance(n,ast.ClassDef) and
            n.end_lineno<line and not n.decorator_list and not n.keywords and
            len(n.bases)==1 and origin(n.bases[0])=='pydantic_settings.BaseSettings' and
            rebound[n.name]==1 and n.name not in imported}
        calls=[n for n in ast.walk(tree) if isinstance(n,ast.Call) and n.lineno<=line<=n.end_lineno and
            isinstance(n.func,ast.Name) and n.func.id in classes and not n.args and not n.keywords]
        if len(calls)!=1: return
        cls=classes[calls[0].func.id]
        bindings=Counter(target.id for n in cls.body for target in
            (n.targets if isinstance(n,ast.Assign) else [n.target] if isinstance(n,ast.AnnAssign) else [])
            if isinstance(target,ast.Name))
        if any(isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)) and
               n.name in ('__init__','settings_customise_sources','model_post_init') for n in cls.body): return
        if any(bindings[name] for name in ('__init__','settings_customise_sources','model_post_init','model_fields')): return
        # A class-level rebinding or mutation would make the literal config
        # ambiguous. Do not infer an environment name in that case.
        if any(isinstance(n,ast.Attribute) and n.attr in ('model_config','model_fields') and
               cls.name in (spelling(n.value) or []) for n in ast.walk(tree)): return
        config=[n.value for n in cls.body if isinstance(n,ast.Assign) and
            len(n.targets)==1 and isinstance(n.targets[0],ast.Name) and n.targets[0].id=='model_config']
        if bindings['model_config']!=1 or len(config)!=1 or not isinstance(config[0],ast.Call) or config[0].args or origin(config[0].func)!='pydantic_settings.SettingsConfigDict': return
        allowed={'case_sensitive','env_prefix','env_file','env_file_encoding','extra','validate_default','env_ignore_empty','frozen'}
        if any(k.arg not in allowed or not isinstance(k.value,ast.Constant) for k in config[0].keywords): return
        settings={k.arg:k.value.value for k in config[0].keywords}
        sensitive=settings.get('case_sensitive',False)
        prefix=settings.get('env_prefix','')
        if len(settings)!=len(config[0].keywords) or type(sensitive) is not bool or not isinstance(prefix,str): return
        fields={}
        pattern=r'[A-Z][A-Z0-9_]{0,39}_(API_KEY|AD_TOKEN|ACCESS_TOKEN|API_TOKEN|ENDPOINT|BASE_URL|API_VERSION)'
        for field in cls.body:
            if not isinstance(field,ast.AnnAssign) or not isinstance(field.target,ast.Name): continue
            if bindings[field.target.id]!=1: continue
            if not ((isinstance(field.annotation,ast.Name) and field.annotation.id=='str' and not rebound['str'] and 'str' not in imported) or
                    origin(field.annotation)=='pydantic.SecretStr'): continue
            name=field.target.id
            label=name
            ref=prefix+name
            if field.value is not None:
                value=field.value
                if not isinstance(value,ast.Call) or origin(value.func)!='pydantic.Field' or len(value.args)!=1 or not isinstance(value.args[0],ast.Constant) or value.args[0].value is not Ellipsis: continue
                if any(k.arg not in ('alias','validation_alias','description','title') or not isinstance(k.value,ast.Constant) for k in value.keywords): continue
                aliases={k.arg:k.value.value for k in value.keywords}
                label=aliases.get('validation_alias',aliases.get('alias',name))
                if not isinstance(label,str): continue
                if 'validation_alias' in aliases or 'alias' in aliases: ref=label
            if not ref.isascii(): continue
            ref=ref if sensitive else ref.upper()
            if re.fullmatch(pattern,ref) and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,79}',label):
                if label in fields: return
                fields[label]=ref
        if fields: return {'model':cls.name,'fields':fields}
        return
    if sys.argv[2]=='input-binding':
        # Record only the syntax at the failed frame. The name may be
        # shadowed. Never attribute, read or grant a path from this clue.
        def script(stmt):
            if not isinstance(stmt,(ast.Assign,ast.AnnAssign,ast.Expr)): return
            call=stmt.value
            if not isinstance(call,ast.Call) or call.lineno!=stmt.lineno or len(call.args)!=1 or call.keywords: return
            parts=spelling(call.func)
            if not parts or len(parts)<2 or parts[-1] not in ('load','load_file','load_script','run_path'): return
            arg=call.args[0]
            if not isinstance(arg,ast.Constant) or not isinstance(arg.value,str) or len(arg.value)>360: return
            if re.fullmatch(r'(?:\./)?(?:[A-Za-z0-9_][A-Za-z0-9_-]*/)*[A-Za-z_][A-Za-z0-9_]*\.py',arg.value):
                return parts
        statements=[(i,n) for i,n in enumerate(tree.body) if n.lineno==line]
        if len(statements)==1:
            start,stmt=statements[0]
            method=script(stmt)
            if method:
                lines=[line]
                for other in tree.body[start+1:start+32]:
                    if other.lineno<=lines[-1] or script(other)!=method: break
                    lines.append(other.lineno)
                return {'reader':'relative-python','argumentLines':lines}
        # Report only the expression and a unique binding location. Never
        # read a path value, evaluate an assignment or open the input.
        if wildcard: return
        def reader(n):
            if not isinstance(n,ast.Call) or not n.lineno<=line<=n.end_lineno or not n.args: return
            ref=spelling(n.func)
            if not ref or rebound[ref[0]]: return
            name='.'.join(imported.get(ref[0],ref[:1])+ref[1:])
            if ref[0] not in imported and name!='open': return
            if name=='open':
                if ref[0] in imported: return
                mode=[k.value for k in n.keywords if k.arg=='mode']
                if len(n.args)>1: mode.append(n.args[1])
                if any(k.arg is None for k in n.keywords) or len(mode)>1: return
                if mode and (not isinstance(mode[0],ast.Constant) or mode[0].value not in ('r','rb','rt')): return
            elif name not in ('pandas.read_csv','pandas.read_excel','pandas.read_json','pandas.read_parquet'): return
            return name,n.args[0]
        calls=[c for n in ast.walk(tree) if (c:=reader(n))]
        if len(calls)!=1: return
        loader,arg=calls[0]
        if isinstance(arg,ast.Constant) and isinstance(arg.value,str): return {'reader':loader}
        if not isinstance(arg,ast.Name): return
        key=arg.id
        imports=[(n,a) for n in tree.body if isinstance(n,ast.ImportFrom) and n.lineno<line
            for a in n.names if (a.asname or a.name)==key]
        if imports:
            if len(imports)!=1: return
            n,a=imports[0]
            if not n.module or n.level>1 or rebound[key]!=(1 if n.level else 0): return
            if n.level and key in imported: return
            if len(files)==1:
                return {'reader':loader,'settingsModule':{'name':n.module,'relative':bool(n.level)}}
            try: module=ast.parse(list(files.values())[1])
            except (ValueError,SyntaxError,RecursionError): return
            key=a.name
        else:
            if key in imported or rebound[key]!=1: return
            module=tree
        # A source reference describes a declaration, never a resolved
        # filesystem path or an instruction to make a file available.
        # An explicit argument to vars selects an object. Exclude the
        # implicit namespace form, aliases and argument unpacking.
        attributes={c.func for c in ast.walk(module) if isinstance(c,ast.Call)
            and isinstance(c.func,ast.Name) and c.func.id=='vars' and not c.keywords
            and len(c.args)==1 and isinstance(c.args[0],(ast.Name,ast.Call))}
        for item in ast.walk(module):
            if isinstance(item,ast.alias) and (item.name=='*' or (item.asname or item.name.split('.')[0])==key): return
            if isinstance(item,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)) and item.name==key: return
            if isinstance(item,ast.Name) and item.id in ('globals','exec','eval','locals','vars') and item not in attributes: return
        writes=[x for x in ast.walk(module) if isinstance(x,ast.Name) and x.id==key and not isinstance(x.ctx,ast.Load)]
        if len(writes)!=1: return
        declarations=[x for x in module.body if (isinstance(x,ast.Assign) and x.targets==writes) or
            (isinstance(x,ast.AnnAssign) and x.value and x.target is writes[0])]
        if len(declarations)!=1 or (not imports and declarations[0].end_lineno>=line): return
        return {'reader':loader,'symbol':key,'line':declarations[0].lineno}
    if sys.argv[2]=='path-setting':
        used=set()
        def origin(func):
            parts=spelling(func)
            if parts and parts[0] in imported and parts[0] not in rebound:
                used.add(parts[0])
                return '.'.join(imported[parts[0]]+parts[1:])
        # Require one failing path expression. Only one argument can be
        # nonliteral, and its binding must be visible in this same block.
        calls=[n for n in ast.walk(tree) if isinstance(n,ast.Call)
            and n.lineno<=line<=n.end_lineno and origin(n.func) in
            ('os.path.join','os.path.abspath','os.path.dirname','os.fspath','pathlib.Path')]
        if len(calls)!=1 or calls[0].keywords: return
        args=[x for x in calls[0].args if not isinstance(x,ast.Constant) or not isinstance(x.value,str)]
        if len(args)!=1: return
        value=args[0]
        if not isinstance(value,ast.Call):
            path=spelling(value)
            if not path or len(path)>2: return
            scope=[n for n in ast.walk(tree) if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)) and n.lineno<=line<=n.end_lineno]
            if len(scope)>1: return
            block=scope[0] if scope else tree
            if len(path)==2:
                if not scope: return
                params=block.args.posonlyargs+block.args.args
                if not params or path[0]!=params[0].arg: return
                if any(isinstance(n,ast.Name) and n.id==path[0] and not isinstance(n.ctx,ast.Load) for n in ast.walk(block)): return
            elif path[0] in imported or rebound[path[0]]!=1: return
            refs=[n for n in ast.walk(block) if isinstance(n,(ast.Attribute,ast.Name)) and
                not isinstance(n.ctx,ast.Load) and spelling(n)==path]
            if len(refs)!=1: return
            bindings=[n for n in block.body if isinstance(n,ast.Assign) and n.targets==refs and n.end_lineno<line]
            if len(bindings)!=1: return
            value=bindings[0].value
        if not isinstance(value,ast.Call) or origin(value.func) not in ('os.getenv','os.environ.get'): return
        if value.keywords or len(value.args)!=1 or not isinstance(value.args[0],ast.Constant): return
        key=value.args[0].value
        if not isinstance(key,str) or not re.fullmatch('[A-Z][A-Z_0-9]{0,62}_(DIR|PATH|ROOT|HOME)',key): return
        if wildcard:
            # A wildcard can replace the imported path or setting function.
            # Only accept one statically non-overlapping local export set.
            stars=[n for n in ast.walk(tree) if isinstance(n,ast.ImportFrom) and any(a.name=='*' for a in n.names)]
            if len(stars)!=1 or stars[0] not in tree.body or stars[0].level or not stars[0].module: return
            if len(files)==1: return {'inspectImport':stars[0].module}
            other=list(files.values())[1]
            try:
                names=symtable.symtable(other,'<import>','exec').get_identifiers()
                extra=ast.parse(other)
            except (SyntaxError,ValueError,RecursionError): return
            if (used|{'__all__','__getattr__','__dir__'}).intersection(names): return
            for n in ast.walk(extra):
                if isinstance(n,ast.alias) and n.name=='*': return
                if isinstance(n,ast.Name) and n.id in ('exec','eval','globals','locals','vars','__import__'): return
                if isinstance(n,ast.Call) and spelling(n.func) in (['setattr'],['delattr']):
                    if not n.args or spelling(n.args[0])!=['self']: return
        return {'configRef':key,'line':value.lineno}
    # Follow only single, literal module bindings, never a call, lookup or
    # environment variable. Dynamic selectors are deliberately left unnamed.
    for n in tree.body:
        if isinstance(n,ast.Assign) and len(n.targets)==1 and n.lineno<line and isinstance(n.targets[0],ast.Name):
            key=n.targets[0].id
            if not wildcard and key not in imported and rebound[key]==1:
                constants[key]=n.value
    # Only a single direct binding from a reviewed literal-only module is a
    # source hint. Resolve its location in the caller, never via sys.path.
    def from_settings(selector,loader,hint):
        path=spelling(selector)
        if not path or len(path)>2: return
        key=path[0]
        if any(isinstance(n,ast.Name) and isinstance(n.ctx,(ast.Store,ast.Del)) and n.id==key
               or isinstance(n,ast.arg) and n.arg==key
               or isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef,ast.ExceptHandler)) and n.name==key
               or isinstance(n,ast.Name) and n.id in ('exec','eval','locals','globals','vars','__import__')
               for n in ast.walk(tree)): return
        matches=[(n,a) for n in ast.walk(tree) if isinstance(n,(ast.ImportFrom,ast.Import)) for a in n.names
                 if a.name=='*' or (a.asname or a.name.split('.')[0])==key]
        if len(matches)!=1: return
        node,alias=matches[0]
        if node not in tree.body or node.end_lineno>=line: return
        if isinstance(node,ast.ImportFrom) and len(path)==1:
            if not node.module or node.level>1: return
            module,relative=node.module,node.level==1
            symbol=key if alias.name=='*' else alias.name
        elif isinstance(node,ast.Import) and len(path)==2 and (alias.asname or '.' not in alias.name):
            module,relative,symbol=alias.name,False,path[1]
        else: return
        if not re.fullmatch('[A-Z][A-Z0-9_]{0,79}',symbol) or re.search('SECRET|PASSWORD|TOKEN|API_?KEY|CREDENTIAL',symbol): return
        if len(files)==1:
            hint['settingsModule']={'name':module,'relative':relative}
            return
        try: settings=ast.parse(list(files.values())[1])
        except (SyntaxError,ValueError,RecursionError): return
        values={}
        for statement in settings.body:
            if isinstance(statement,ast.Expr) and isinstance(statement.value,ast.Constant) and isinstance(statement.value.value,str): continue
            if isinstance(statement,ast.Assign) and len(statement.targets)==1: name=statement.targets[0]
            elif isinstance(statement,ast.AnnAssign) and isinstance(statement.annotation,ast.Name) and statement.annotation.id=='str':
                name=statement.target
            else: return
            if not isinstance(name,ast.Name) or name.id.startswith('__') or name.id in values or not statement.value: return
            if any(not isinstance(n,(ast.Constant,ast.List,ast.Tuple,ast.Set,ast.Dict,ast.Load,ast.UnaryOp,ast.USub,ast.UAdd))
                   for n in ast.walk(statement.value)): return
            values[name.id]=statement
        if alias.name=='*' and loader in values: return
        if symbol not in values or not isinstance(values[symbol].value,ast.Constant): return
        hint['settingsLine']=values[symbol].lineno
        return values[symbol].value
    result=[]
    for call in ast.walk(tree):
        if not isinstance(call,ast.Call) or not call.lineno<=line<=call.end_lineno: continue
        parts=spelling(call.func)
        if not parts or parts[0] not in imported or parts[0] in rebound: continue
        name=imported[parts[0]]+parts[1:]
        if name==['sentence_transformers','SentenceTransformer']:
            loader='sentence_transformers.SentenceTransformer'
            params=('model_name_or_path',)
        elif '.'.join(name) in ('sentence_transformers.CrossEncoder','sentence_transformers.cross_encoder.CrossEncoder',
                                 'sentence_transformers.cross_encoder.CrossEncoder.CrossEncoder'):
            loader='sentence_transformers.CrossEncoder'
            params=('model_name','model_name_or_path')
        elif len(name)==3 and name[0]=='transformers' and name[1][:1].isupper() and name[2]=='from_pretrained':
            loader='transformers.from_pretrained'
            params=('pretrained_model_name_or_path',)
        else: continue
        values=[kw.value for kw in call.keywords if kw.arg in params]
        if call.args: values.append(call.args[0])
        if len(values)!=1: return
        selector=values[0]
        if isinstance(selector,ast.Name) and selector.id in constants: selector=constants[selector.id]
        hint={'loader':loader}
        if isinstance(selector,(ast.Name,ast.Attribute)): selector=from_settings(selector,parts[0],hint)
        if isinstance(selector,ast.Constant) and isinstance(selector.value,str):
            label=selector.value
            if len(label)<=193 and re.fullmatch(r'(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}/)?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}',label):
                hint['literal']=label
        for kw in call.keywords:
            if kw.arg=='revision' and isinstance(kw.value,ast.Constant) and isinstance(kw.value.value,str):
                if re.fullmatch(r'[a-f0-9]{40}',kw.value.value): hint['revision']=kw.value.value
            if kw.arg is None: hint['reviewCode']=True
            if kw.arg=='trust_remote_code' and not (isinstance(kw.value,ast.Constant) and kw.value.value is False):
                hint['reviewCode']=True
        result.append(hint)
    if len(result)==1: return result[0]
print(json.dumps(inspect()))
`

// A traceback may be printed by arbitrary code. Require a matching import
// at the recorded line, then inspect only the other module's top-level
// declarations. This never imports either file or evaluates its decorators.
export const importScanner=String.raw`
import ast, json, sys, symtable
def inspect():
    data=json.load(open(sys.argv[1],encoding='utf8'))
    name=data['symbol']
    line=int(data['line'])
    try:
        caller=ast.parse(data['caller'])
        source=ast.parse(data['source'])
        symbols=symtable.symtable(data['source'],'<source>','exec')
    except (SyntaxError,ValueError,RecursionError,OverflowError): return
    imports=[node for node in ast.walk(caller) if isinstance(node,ast.ImportFrom)
             and not node.level and node.module==data['module'] and node.lineno<=line<=node.end_lineno
             and any(a.name==name for a in node.names)]
    if len(imports)!=1: return
    # A missing literal definition is only an observation. A wildcard,
    # conditional binding or dynamic export requires a separate review.
    dynamic=False
    for node in source.body:
        if isinstance(node,(ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef)):
            if node.name==name: return 'declared'
            if node.name=='__getattr__': dynamic=True
        elif isinstance(node,(ast.ImportFrom,ast.Import)):
            for alias in node.names:
                if alias.name=='*': dynamic=True
                if (alias.asname or alias.name.split('.')[0])==name: return 'declared'
        elif isinstance(node,(ast.Assign,ast.AnnAssign)):
            targets=node.targets if isinstance(node,ast.Assign) else [node.target]
            if node.value and any(isinstance(x,ast.Name) and x.id==name for x in targets):
                return 'declared'
    for token in (name,'__getattr__','globals','exec','setattr','locals','vars'):
        if token in symbols.get_identifiers(): dynamic=True
    return 'indirect' if dynamic else 'unseen'
print(json.dumps(inspect()))
`
