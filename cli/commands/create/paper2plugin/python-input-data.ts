// LOCKED: false
import assert from 'node:assert/strict'
import {readRequiredResources} from '../../../core/catalog/required-resources.js'
import {object} from '../../metaharness/manifest.js'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {safeRepoPath} from './repo-manifests.js'
import type {PythonEntry} from './python-entries.js'

type CollectionField={
  argument:string
  key:string
  collection:'set'|'frozenset'
  elements:('str'|'int'|'bool')[]
  nullable:boolean
}

// A directory mentioned in a repository README may belong to the full
// experiment. Review the selected function and its direct local helpers as
// a unit. This cannot prove that module initialization works. A revised
// artifact must still pass the normal isolated install and invocation checks.
export type InputDataset = {
  name:string
  previousConfigRef:string
  arguments:string[]
  functionLines:number[]
  helpers?:{path:string;sha256:string;functionLines:number[]}[]
  fields?:CollectionField[]
}

export function priorDataset(binding:InputDataset) {
  return readRequiredResources([{type:'dataset',name:binding.name,required:true,configRef:binding.previousConfigRef}])[0]!
}
function functionLocations(lines:number[],source:string) {
  const text=source.split('\n')
  assert(Array.isArray(lines)&&lines.length>0&&lines.length<=text.length&&lines.every((n,i)=>
    Number.isSafeInteger(n)&&n>(i?lines[i-1]!:0)&&n<=text.length&&/^def\s+\w+/.test(text[n-1]!)),
    'invalid function locations in dataset review')
  return text
}
export function readInputDataset(value:unknown,entry:PythonEntry,source:string,modules?:Record<string,string>) {
  const binding=object(value,['name','previousConfigRef','arguments','functionLines','helpers','fields']) as unknown as InputDataset
  priorDataset(binding)
  const lines=binding.functionLines,text=functionLocations(lines,source)
  assert(entry.name&&!entry.method&&entry.parameters.length&&entry.parameters.every(p=>p.required&&/^[A-Za-z]\w{0,127}$/.test(p.name))&&
    lines.some(line=>/^def\s+(\w+)/.exec(text[line-1]!)?.[1]===entry.name),'invalid function locations in dataset review')
  assert.deepEqual(binding.arguments,entry.parameters.map(p=>p.name),'dataset arguments changed')
  if(modules||binding.helpers!==undefined) {
    assert(modules&&Array.isArray(binding.helpers)&&binding.helpers.length>0&&binding.helpers.length<=16,
      'missing Python dataset helper')
    assert.deepEqual(binding.helpers.map(f=>f.path),Object.keys(modules).sort(),'different Python dataset helpers')
    for(const helper of binding.helpers){
      object(helper,['path','sha256','functionLines'])
      const {path,sha256,functionLines}=helper
      assert(typeof path==='string'&&safeRepoPath(path)&&path.endsWith('.py')&&Object.hasOwn(modules,path)&&
        typeof modules[path]==='string'&&intakeHash(modules[path]!)===sha256,'unverified Python dataset helper')
      functionLocations(functionLines,modules[path]!)
    }
  }
  if(binding.fields!==undefined) {
    assert(Array.isArray(binding.fields)&&binding.fields.length>0&&binding.fields.length<=64,'invalid dataset fields')
    const seen=new Set<string>()
    for(const field of binding.fields){
      object(field,['argument','key','collection','elements','nullable'])
      const {argument,key,collection,elements,nullable}=field
      assert(entry.parameters.some(p=>p.name===argument&&p.annotation==='dict[str, Any]')&&
        typeof key==='string'&&/^[a-zA-Z]\w{0,39}$/.test(key)&&!/^(?:sk_|hf_|gh[pousr]_|github_pat_|constructor$|prototype$)/i.test(key)&&
        !seen.has(argument+'/'+key)&&['set','frozenset'].includes(collection)&&typeof nullable==='boolean'&&
        Array.isArray(elements)&&elements.length>=1&&elements.length<=8&&elements.every(t=>['str','int','bool'].includes(t)),
        'invalid Python collection field')
      seen.add(argument+'/'+key)
    }
  }
  return binding
}

// No imports of the inspected file, evaluation of annotations or disclosure
// of literal values. Unknown calls, runtime dispatch, global state and
// rebinding leave the external dataset requirement in place.
export const datasetArgumentScan=String.raw`
import ast, json, sys, symtable, posixpath, re
safe=set('abs all any bool dict enumerate filter float int isinstance len list map max min range reversed round set frozenset sorted str sum tuple zip'.split())
methods=set('add append capitalize casefold clear copy count difference discard endswith extend find get index intersection isalnum isalpha isdigit issubset items join keys lower lstrip pop remove replace reverse rstrip setdefault sort split splitlines startswith strip union update upper values'.split())
pure={'itertools.combinations','collections.Counter','collections.defaultdict'}
def ident(n):
    return n.id if isinstance(n,ast.Name) else None
def target(n):
    if isinstance(n,ast.Assign) and len(n.targets)==1: return ident(n.targets[0])
    if isinstance(n,ast.AnnAssign): return ident(n.target)
def literal(n):
    return n.value if isinstance(n,ast.Constant) and type(n.value)==str else None
def called(n,s,count):
    return isinstance(n,ast.Call) and ast.unparse(n.func)==s and len(n.args)==count and not n.keywords
def needed(scope):
    names={s.get_name() for s in scope.get_symbols() if s.is_referenced() and s.is_global()}
    for child in scope.get_children(): names.update(needed(child))
    return names
def require(condition):
    if not condition: raise ValueError()

def module(path,source):
    tree=ast.parse(source)
    top=symtable.symtable(source,'<entry>','exec')
    blocks={}
    for child in top.get_children(): blocks.setdefault(child.get_name(),[]).append(child)
    defs={n.name:n for n in tree.body if isinstance(n,ast.FunctionDef)}
    imports={}
    constants=set()
    for stmt in tree.body:
        if isinstance(stmt,(ast.Import,ast.ImportFrom)):
            require(not getattr(stmt,'level',0))
            for item in stmt.names:
                full=(stmt.module+'.' if isinstance(stmt,ast.ImportFrom) else '')+item.name
                require(full.split('.')[0] in getattr(sys,'stdlib_module_names',()) and item.name!='*')
                alias=item.asname or item.name
                require(alias not in imports and alias not in safe)
                imports[alias]=full
        if target(stmt):
            try: ast.literal_eval(stmt.value)
            except (TypeError,ValueError): continue
            constants.add(target(stmt))
    require(not any(s.get_name() in safe and (s.is_assigned() or s.is_imported()) for s in top.get_symbols()))
    for s in top.get_symbols():
        if s.is_imported() and s.is_assigned(): raise ValueError()
    # A reassigned literal elsewhere in the driver cannot be used as a
    # constant by any function on the calculation path.
    writes={}
    for n in ast.walk(tree):
        if isinstance(n,ast.Name) and not isinstance(n.ctx,ast.Load):
            writes[n.id]=writes.get(n.id,0)+1
    constants={key for key in constants if writes.get(key)==1 and key not in defs}
    return dict(path=path,tree=tree,blocks=blocks,defs=defs,imports=imports,constants=constants,
                links={},loaders=set(),seen=set())

def link_files(unit,units):
    # Recognize only a complete, literal local file loader. Do not resolve
    # paths or import code on disk. Every participant must be frozen.
    stmts=unit['tree'].body
    for i,n in enumerate(stmts):
        base=target(n)
        if not base or ast.unparse(n.value) not in ('Path(__file__).resolve().parent','Path(__file__).parent'): continue
        require(unit['imports'].get('Path')=='pathlib.Path' and unit['imports'].get('importlib.util')=='importlib.util')
        require(i+3<len(stmts))
        init,make,load=stmts[i+1:i+4]
        spec,alias=target(init),target(make)
        require(spec and alias and len({spec,base,alias})==3)
        require(called(init.value,'importlib.util.spec_from_file_location',2) and literal(init.value.args[0]))
        rhs=init.value.args[1]
        require(isinstance(rhs,ast.BinOp) and isinstance(rhs.op,ast.Div) and ident(rhs.left)==base)
        basename=literal(rhs.right)
        require(basename and re.fullmatch('[A-Za-z_][A-Za-z0-9_]*[.]py',basename) and basename!='__init__.py')
        other=posixpath.join(posixpath.dirname(unit['path']),basename)
        require(other in units and other!=unit['path'] and alias not in unit['links'])
        require(basename[:-3] not in getattr(sys,'stdlib_module_names',()))
        require(called(make.value,'importlib.util.module_from_spec',1) and ident(make.value.args[0])==spec)
        require(isinstance(load,ast.Expr) and called(load.value,spec+'.loader.exec_module',1) and ident(load.value.args[0])==alias)
        unit['links'][alias]=units[other]
        unit['loaders'].update(stmts[i:i+4])
        for node in ast.walk(unit['tree']):
            if ident(node) in ('Path','__file__','importlib') and not isinstance(node.ctx,ast.Load): raise ValueError()
            if isinstance(node,ast.Attribute) and not isinstance(node.ctx,ast.Load): raise ValueError()
        for key in (base,spec,alias):
            require(len([s for s in ast.walk(unit['tree']) if ident(s)==key and not isinstance(s.ctx,ast.Load)])==1)
            require(not any(isinstance(s,ast.arg) and s.arg==key or isinstance(s,ast.alias) and (s.asname or s.name.split('.')[0])==key or
                            isinstance(s,(ast.FunctionDef,ast.ClassDef,ast.AsyncFunctionDef)) and s.name==key for s in ast.walk(unit['tree'])))

def allowed_signature(n):
    args=n.args
    require(not (getattr(n,'decorator_list',[]) or args.vararg or args.kwarg or args.posonlyargs))
    require(all(v is None or isinstance(v,ast.Constant) for v in args.defaults+args.kw_defaults))

def follow(unit,name):
    if name in unit['seen']: return
    node=unit['defs'][name]
    scopes=unit['blocks'][name]
    require(len(scopes)==1 and scopes[0].get_lineno()==node.lineno)
    unit['seen'].add(name)
    globals_used=needed(scopes[0])
    for key in globals_used-safe:
        if key in unit['links'] or key in unit['constants'] or unit['imports'].get(key) in pure: continue
        follow(unit,key)
    nested={n.name for n in node.body if isinstance(n,ast.FunctionDef)}
    for n in ast.walk(node):
        if isinstance(n,(ast.Import,ast.ImportFrom,ast.Global,ast.Nonlocal,ast.Yield,ast.YieldFrom,ast.ClassDef,
                         ast.AsyncFunctionDef,ast.With,ast.Try,ast.Await)): raise ValueError()
        if isinstance(n,ast.FunctionDef):
            require(n is node or n.name in nested and n in node.body)
            allowed_signature(n)
        if isinstance(n,ast.Lambda): allowed_signature(n)
        if isinstance(n,ast.Attribute):
            require(isinstance(n.ctx,ast.Load))
            alias=ident(n.value)
            if alias in unit['links']:
                require(alias in globals_used)
                follow(unit['links'][alias],n.attr)
            else: require(n.attr in methods)
        if isinstance(n,ast.Call) and not isinstance(n.func,ast.Attribute):
            require(ident(n.func) in globals_used|nested)

def check_startup(unit,ref):
    # Unrelated command drivers do not run when a module is imported.
    tree=unit['tree']
    imports=unit['imports']
    protected=unit['seen']|safe|{'__builtins__','__name__','__file__'}
    for n in ast.walk(tree):
        if isinstance(n,ast.alias) and (n.name=='*' or (n.asname or n.name.split('.')[0]) in protected): raise ValueError()
        if isinstance(n,(ast.Global,ast.Nonlocal)) and protected.intersection(n.names): raise ValueError()
        if isinstance(n,(ast.ClassDef,ast.AsyncFunctionDef,ast.FunctionDef)) and n.name in protected and unit['defs'].get(n.name) is not n: raise ValueError()
        if isinstance(n,ast.Name) and n.id in protected and not isinstance(n.ctx,ast.Load): raise ValueError()
        if isinstance(n,ast.Call) and ident(n.func) in ('globals','locals','exec','eval','setattr','delattr'): raise ValueError()
        if isinstance(n,ast.Attribute) and not isinstance(n.ctx,ast.Load): raise ValueError()
    for n in tree.body:
        if n in unit['loaders'] or isinstance(n,(ast.Import,ast.ImportFrom)): continue
        if isinstance(n,ast.If) and not n.orelse and ast.unparse(n.test)=="__name__ == '__main__'": continue
        if isinstance(n,ast.ClassDef):
            require(not n.decorator_list and not n.keywords and all(ident(b) in ('Exception','ValueError','RuntimeError') for b in n.bases))
            require(all(isinstance(v,ast.Pass) or isinstance(v,ast.Expr) and isinstance(v.value,ast.Constant) for v in n.body))
            continue
        roots=[n]
        if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)):
            require(not n.decorator_list)
            roots=[n.args]+([n.returns] if n.returns else [])
        else: require(isinstance(n,(ast.Assign,ast.AnnAssign,ast.Expr)))
        for root in roots:
            for c in ast.walk(root):
                require(literal(c)!=ref)
                if not isinstance(c,ast.Call): continue
                name=ident(c.func)
                if name in safe|unit['seen'] or imports.get(name) in ('threading.Lock','threading.RLock'): continue
                if isinstance(c.func,ast.Attribute) and c.func.attr=='getenv' and imports.get(ident(c.func.value))=='os':
                    if c.args and literal(c.args[0]): continue
                raise ValueError()

def shape(annotation):
    # Never evaluate annotations. Limit nested conversions to literal keys
    # passed directly to a typed parameter, including fixed-length tuples.
    nullable=False
    if isinstance(annotation,ast.BinOp) and isinstance(annotation.op,ast.BitOr) and isinstance(annotation.right,ast.Constant) and annotation.right.value is None:
        nullable=True
        annotation=annotation.left
    if not isinstance(annotation,ast.Subscript) or ident(annotation.value) not in ('set','frozenset'): return
    item=annotation.slice
    if isinstance(item,ast.Subscript) and ident(item.value)=='tuple' and isinstance(item.slice,ast.Tuple):
        items=list(map(ident,item.slice.elts))
        require(2<=len(items)<=8)
    else: items=[ident(item)]
    require(all(t in ('str','int','bool') for t in items))
    return dict(collection=ident(annotation.value),elements=items,nullable=nullable)

def forwarded(unit,fn,arg):
    todo=[(unit,fn,arg)]
    seen=set()
    shapes={}
    indirect=False
    required=set()
    while todo:
        unit,fn,param=todo.pop()
        if (fn,param) in seen: continue
        seen.add((fn,param))
        parent={child:n for n in ast.walk(fn) for child in ast.iter_child_nodes(n)}
        for ref,use in parent.items():
            if isinstance(ref,ast.arg) and ref.arg==param and ref not in fn.args.args+fn.args.kwonlyargs: indirect=True
            if ident(ref)!=param: continue
            value=ref
            key=None
            if isinstance(use,ast.Subscript) and use.value==ref:
                value=use
                key=literal(value.slice)
                required.add(key)
            elif isinstance(use,ast.Attribute) and use.attr=='get' and isinstance(parent[use],ast.Call):
                value=parent[use]
                if len(value.args)==1 and not value.keywords: key=literal(value.args[0])
            if value is not ref and not key: indirect=True; continue
            p=parent[value]
            if not isinstance(p,ast.Call) or value not in p.args: indirect=True; continue
            other=unit
            name=ident(p.func)
            if isinstance(p.func,ast.Attribute):
                other=unit['links'].get(ident(p.func.value))
                name=p.func.attr
            if not other or name not in other['seen']: indirect=True; continue
            helper=other['defs'][name]
            param2=helper.args.args[p.args.index(value)]
            if key is None and param2.annotation and ast.unparse(param2.annotation)=='dict[str, Any]':
                todo.append((other,helper,param2.arg))
                continue
            spec=shape(param2.annotation)
            if not key or not spec: indirect=True; continue
            require(re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,39}',key) and not re.match('sk_|hf_|gh[pousr]_|github_pat_|constructor$|prototype$',key,re.I))
            require(shapes.setdefault(key,spec)==spec)
    if shapes: require(not indirect and set(shapes)<=required)
    return [dict(argument=arg,key=key,**shapes[key]) for key in sorted(shapes)]

def scan(data):
    path,name,ref=data['entry'],data['name'],data['resource']
    expected=data['parameters'].split(',')
    units={p:module(p,text) for p,text in data['files'].items()}
    unit=units[path]
    if len(units)>1: link_files(unit,units)
    fn=unit['defs'][name]
    params=fn.args.args+fn.args.kwonlyargs
    require([a.arg for a in params]==expected and not fn.args.defaults and not any(d is not None for d in fn.args.kw_defaults))
    follow(unit,name)
    scope=unit['blocks'][name][0]
    require(all(scope.lookup(p).is_referenced() and not scope.lookup(p).is_assigned() for p in expected))
    lines={}
    for file,u in units.items():
        require(u['seen'])
        for key in u['seen']: require(ref not in ast.unparse(u['defs'][key]))
        check_startup(u,ref)
        lines[file]=sorted(u['defs'][key].lineno for key in u['seen'])
    fields=[]
    for p in params:
        if p.annotation and ast.unparse(p.annotation)=='dict[str, Any]':
            fields.extend(forwarded(unit,fn,p.arg))
    return [lines,fields]
with open(sys.argv[1],encoding='utf-8') as f: params,files=json.load(f)
data=dict(zip(('entry','name','resource','parameters'),params),files=files)
try: result=scan(data)
except (SyntaxError,ValueError,RecursionError,TypeError,KeyError,IndexError,AttributeError): result=None
print(json.dumps(result))
`
