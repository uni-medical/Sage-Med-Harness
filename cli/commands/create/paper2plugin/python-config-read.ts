// LOCKED: false
// Follow one failed, read-only JSON load in frozen Python. Only literal
// subscript paths qualify. Stop at a rebind, dynamic key or unknown reader.
// The configuration itself, including defaults, is never read or executed.
export const configReadScanner=String.raw`
import ast, json, posixpath, re, sys
(path,line,filename),sources=json.load(open(sys.argv[1],encoding='utf8'))

def assign(n):
    if isinstance(n,ast.Assign) and len(n.targets)==1: return n.targets[0]
    if isinstance(n,ast.AnnAssign): return n.target
def var(n):
    return n.id if isinstance(n,ast.Name) else None
def attr(n):
    return n.attr if isinstance(n,ast.Attribute) and var(n.value)=='self' else None
def literal(n):
    return n.value if isinstance(n,ast.Constant) and isinstance(n.value,str) else None
def call(n):
    return isinstance(n,ast.Call) and not (n.args or n.keywords)
def writes(root,key):
    for n in ast.walk(root):
        if var(n)==key and not isinstance(n.ctx,ast.Load): yield n
        if isinstance(n,ast.arg) and n.arg==key: yield n
        if isinstance(n,(ast.FunctionDef,ast.ClassDef,ast.AsyncFunctionDef)) and n.name==key: yield n
        if isinstance(n,ast.alias) and (n.name=='*' or (n.asname or n.name.split('.')[0])==key): yield n
        if isinstance(n,ast.ExceptHandler) and n.name==key: yield n
def module_import(tree,name,package=None):
    matches=[]
    for n in tree.body:
        if not (isinstance(n,ast.Import) and not package or isinstance(n,ast.ImportFrom) and not n.level and n.module==package): continue
        matches.extend(a for a in n.names if a.name==name and not a.asname)
    return len(matches)==1 and list(writes(tree,name))==matches

def reads(body,key,start,where):
    # Ignore nested scopes and calls on the mapping. They do not establish
    # a required field. Never infer a schema from a dict literal or a value.
    for stmt in body[start:]:
        if not isinstance(stmt,(ast.Assign,ast.AnnAssign,ast.Expr,ast.Return)): break
        if any(writes(stmt,key)): break
        value=stmt.value
        if value is None: break
        nodes=list(ast.walk(value))
        if any(isinstance(n,(ast.Lambda,ast.ListComp,ast.SetComp,ast.DictComp,ast.GeneratorExp,ast.NamedExpr)) for n in nodes): break
        # Passing the whole object to another function, keeping an alias, or
        # changing any subscript ends the unambiguous observation window.
        roots={n.value for n in nodes if isinstance(n,ast.Subscript)}
        if any(var(n)==key and n not in roots for n in ast.walk(stmt)): break
        for n in nodes:
            if not isinstance(n,ast.Subscript) or n in roots: continue
            fields=[]
            ref=n
            while isinstance(ref,ast.Subscript):
                field=literal(ref.slice)
                if not field or not re.fullmatch('[a-zA-Z_][a-zA-Z0-9_]{0,39}',field): break
                fields.insert(0,field)
                ref=ref.value
            if var(ref)==key and 0<len(fields)<=8:
                yield ['.'.join(fields),where,n.lineno]
        if isinstance(stmt,ast.Return): break

def plain_method(cls,fn):
    if not isinstance(fn,ast.FunctionDef) or fn.decorator_list or list(writes(cls,fn.name))!=[fn]: return False
    args=fn.args
    if args.vararg or args.kwarg or args.kwonlyargs or args.defaults: return False
    if [a.arg for a in args.posonlyargs+args.args]!=['self']: return False
    return len(list(writes(fn,'self')))==1 and not any(attr(n)==fn.name and not isinstance(n.ctx,ast.Load) for n in ast.walk(cls))

def getters(cls,loader):
    # Trace a loader returned through a single attribute of the same class.
    attrs=set()
    if cls.decorator_list or cls.bases or cls.keywords or not plain_method(cls,loader): return
    if any(isinstance(n,ast.FunctionDef) and n.name in ('__getattribute__','__setattr__') for n in cls.body): return
    for n in ast.walk(cls):
        if attr(n) and not isinstance(n.ctx,ast.Load): attrs.add(n.attr)
    for field in attrs:
        stores=[n for n in ast.walk(cls) if attr(n)==field and not isinstance(n.ctx,ast.Load)]
        links=[assign(n) for n in ast.walk(cls) if attr(assign(n))==field and call(n.value) and attr(n.value.func)==loader.name]
        if not links or set(links)!=set(stores): continue
        for fn in cls.body:
            if not plain_method(cls,fn): continue
            returned=[n.value for n in ast.walk(fn) if isinstance(n,ast.Return)]
            if len(returned)!=1 or not isinstance(fn.body[-1],ast.Return): continue
            value=returned[0]
            if isinstance(value,ast.BoolOp) and isinstance(value.op,ast.Or) and len(value.values)==2 and isinstance(value.values[1],ast.Dict) and not value.values[1].keys:
                value=value.values[0]
            if attr(value)==field: yield fn.name

def consumers(trees,cls,method):
    for caller,tree in trees.items():
        if caller==path or posixpath.dirname(path)!=posixpath.dirname(caller): continue
        module=posixpath.basename(path)[:-3]
        if sum(p.endswith('/'+module+'.py') or p==module+'.py' for p in sources)!=1: continue
        if not module_import(tree,cls.name,module): continue
        for i,stmt in enumerate(tree.body):
            key=var(assign(stmt))
            if not key: continue
            c=stmt.value
            if not call(c) or not isinstance(c.func,ast.Attribute) or c.func.attr!=method: continue
            if call(c.func.value) and var(c.func.value.func)==cls.name:
                yield from reads(tree.body,key,i+1,caller)

def scan():
    trees={p:ast.parse(s) for p,s in sources.items()}
    if any(posixpath.basename(p) in ('json.py','pathlib.py') or p.endswith(('json/__init__.py','pathlib/__init__.py')) for p in sources): return
    tree=trees[path]
    if not module_import(tree,'json') or any(writes(tree,'open')): return
    frames=[n for n in ast.walk(tree) if isinstance(n,ast.With) and n.lineno==int(line)]
    if len(frames)!=1: return
    frame=frames[0]
    if len(frame.items)!=1 or len(frame.body)!=1: return
    stream=var(frame.items[0].optional_vars)
    opened=frame.items[0].context_expr
    stmt=frame.body[0]
    if not stream or stream in ('open','json') or not isinstance(opened,ast.Call) or var(opened.func)!='open' or not (1<=len(opened.args)<=2): return
    if len(opened.args)==2 and any(k.arg=='mode' for k in opened.keywords): return
    if len(opened.args)==2 and literal(opened.args[1]) not in ('r','rb','rt'): return
    if any(k.arg not in ('encoding','mode') or not literal(k.value) or k.arg=='mode' and literal(k.value) not in ('r','rb','rt') for k in opened.keywords): return
    if not (assign(stmt) or isinstance(stmt,ast.Return)): return
    load=stmt.value
    if not isinstance(load,ast.Call) or not isinstance(load.func,ast.Attribute) or var(load.func.value)!='json' or load.func.attr!='load': return
    if len(load.args)!=1 or var(load.args[0])!=stream or load.keywords: return
    scopes=[s for s in ast.walk(tree) if isinstance(s,(ast.Module,ast.FunctionDef)) and frame in s.body]
    if len(scopes)!=1: return
    scope=scopes[0]
    index=scope.body.index(frame)
    arg=opened.args[0]
    if var(arg):
        defs=[s for s in scope.body[:index] if var(assign(s))==arg.id]
        if len(defs)!=1 or list(writes(scope,arg.id))!=[assign(defs[0])]: return
        arg=defs[0].value
    mode='working-directory'
    if literal(arg)!=filename:
        if not module_import(tree,'Path','pathlib') or any(writes(tree,'__file__')): return
        if not isinstance(arg,ast.BinOp) or not isinstance(arg.op,ast.Div) or not isinstance(arg.left,ast.Attribute) or arg.left.attr!='parent': return
        left=arg.left.value
        if not isinstance(left,ast.Call) or var(left.func)!='Path' or len(left.args)!=1 or var(left.args[0])!='__file__' or left.keywords: return
        base=literal(arg.right)
        if not base or '/' in base or posixpath.join(posixpath.dirname(path),base)!=filename: return
        mode='module-directory'
    rows=[]
    key=var(assign(stmt))
    if key: rows.extend(reads(scope.body,key,index+1,path))
    if isinstance(stmt,ast.Return) and isinstance(scope,ast.FunctionDef) and sum(isinstance(s,ast.Return) for s in ast.walk(scope))==1:
        for cls in tree.body:
            if not isinstance(cls,ast.ClassDef) or scope not in cls.body or len(list(writes(tree,cls.name)))!=1: continue
            for getter in getters(cls,scope): rows.extend(consumers(trees,cls,getter))
    if rows: return [mode,sorted(rows)]
try: result=scan()
except (SyntaxError,RecursionError,KeyError,TypeError,ValueError): result=None
print(json.dumps(result))
`
