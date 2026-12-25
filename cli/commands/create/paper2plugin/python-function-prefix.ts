// LOCKED: false
import assert from 'node:assert/strict'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {object} from '../../metaharness/manifest.js'

export type PythonFunctionPrefix = {
  name:string; firstLine:number; lastLine:number; inputLine:number; sha256:string; importLine?:number
}

// The entire file stays pinned. Even a change after the selected declaration
// invalidates the module hash. The second digest binds the exact selected
// lines, starting at line 1 or at the first import after the failing reader.
export function readFunctionPrefix(raw:unknown,source?:string) {
  const prefix=object(raw,['name','firstLine','lastLine','inputLine','sha256','importLine']) as unknown as PythonFunctionPrefix
  const {name,firstLine,lastLine,inputLine,sha256,importLine}=prefix
  assert(typeof name==='string'&&/^[a-zA-Z]\w{0,127}$/.test(name)&&
    [firstLine,lastLine,inputLine].every(Number.isSafeInteger)&&firstLine>=1&&firstLine<=lastLine&&
    inputLine>0&&Math.max(lastLine,inputLine)<=262144&&
    (importLine===undefined?inputLine>lastLine:Number.isSafeInteger(importLine)&&inputLine<importLine&&importLine<firstLine)&&
    typeof sha256==='string'&&/^[a-f0-9]{64}$/.test(sha256),
    'invalid Python function boundary')
  if(source!==undefined){
    const lines=source.split('\n')
    assert(lines.length>=Math.max(inputLine,lastLine)&&lines[firstLine-1]?.match(/^def[ \t]+([a-zA-Z]\w*)[ \t]*\(/)?.[1]===name&&
      (importLine===undefined||/^(?:import|from)[ \t]/.test(lines[importLine-1]!))&&
      intakeHash(lines.slice((importLine??1)-1,lastLine).join('\n')+'\n')===sha256,'Python function prefix changed')
  }
  return prefix
}

// One read-only AST inspection is shared with the installed adapter. Only a
// direct, module-level file read AFTER a self-contained function qualifies.
// Keep all original imports and initialization up to that function. Methods,
// global data, decorators, rebinding, runtime lookup and tool calls fail closed.
export const functionPrefixCheck=String.raw`import ast, hashlib, symtable
def _function_prefix(source_text, name, line):
    if '\r' in source_text.replace('\r\n','\n') or '\x00' in source_text:
        return
    tree = ast.parse(source_text)
    functions = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == name]
    if len(functions) != 1: return
    fn, = functions
    if fn.decorator_list or fn.end_lineno >= line or fn.args.vararg or fn.args.kwarg or fn.args.posonlyargs: return
    reads = [n for n in tree.body if n.lineno == line and isinstance(n, (ast.With, ast.Assign, ast.AnnAssign))]
    if len(reads) != 1: return
    stmt = reads[0]
    call = stmt.items[0].context_expr if isinstance(stmt, ast.With) else stmt.value
    if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name) or call.func.id != 'open': return
    if not call.args or len(call.args)>2 or any(k.arg not in ('mode','encoding','newline','errors') for k in call.keywords): return
    mode = list(call.args[1:])+[k.value for k in call.keywords if k.arg=='mode']
    if any(not isinstance(m,ast.Constant) or m.value not in ('r','rt','rb') for m in mode): return
    names = set('abs all any bool dict enumerate filter float int len list map max min range reversed round set sorted str sum tuple zip'.split())
    methods = {attr for typ in (str, int, float, list, tuple, dict, set) for attr in vars(typ)
               if not attr.startswith('_') and attr not in ('format','format_map')}
    table = symtable.symtable(source_text,'<source>','exec')
    def closed(block):
        return all(not s.is_global() or s.get_name() in names for s in block.get_symbols()) and all(closed(b) for b in block.get_children())
    blocks = [b for b in table.get_children() if b.get_name()==name]
    if len(blocks)!=1 or not closed(blocks[0]): return
    if any(s.get_name() in names|{'open','__builtins__'} and (s.is_assigned() or s.is_imported()) for s in table.get_symbols()): return
    if not any(isinstance(n,ast.Return) and n.value is not None for n in ast.walk(fn)): return
    for n in ast.walk(tree):
        if isinstance(n,ast.alias) and (n.name=='*' or (n.asname or n.name.split('.')[0])==name): return
        if isinstance(n,ast.Name) and n.id in (name,'__builtins__') and not isinstance(n.ctx,ast.Load): return
        if isinstance(n,(ast.ClassDef,ast.AsyncFunctionDef)) and n.name==name: return
        if isinstance(n,ast.Call) and isinstance(n.func,ast.Name) and n.func.id in ('exec','eval','globals','locals','setattr','delattr'): return
    for n in ast.walk(fn):
        if isinstance(n,(ast.Import,ast.ImportFrom,ast.Global,ast.Nonlocal,ast.Yield,ast.YieldFrom,ast.Lambda,ast.ClassDef,ast.AsyncFunctionDef)): return
        if isinstance(n,ast.FunctionDef) and n is not fn: return
        if isinstance(n,ast.Attribute) and (n.attr not in methods or not isinstance(n.ctx,ast.Load)): return
        if isinstance(n,ast.Call) and not (isinstance(n.func,ast.Name) and n.func.id in names or isinstance(n.func,ast.Attribute)): return
    for arg in fn.args.args+fn.args.kwonlyargs:
        if arg.annotation and not (isinstance(arg.annotation,ast.Name) and arg.annotation.id in names): return
    if fn.returns and not (isinstance(fn.returns,ast.Name) and fn.returns.id in names): return
    if any(d is not None and not isinstance(d,ast.Constant) for d in fn.args.defaults+fn.args.kw_defaults): return
    text = '\n'.join(source_text.split('\n')[:fn.end_lineno])+'\n'
    return dict(name=name, firstLine=fn.lineno,lastLine=fn.end_lineno,inputLine=line,
                sha256=hashlib.sha256(text.encode('utf-8')).hexdigest())
`

// When the driver reads data first, only consider the contiguous imports and
// one function directly after them. Neither a path nor a range comes from a
// model. Reconstruct the same range from the complete source at every load.
export const functionBlockCheck=String.raw`import ast, hashlib, symtable
def _function_block(source_text, name, line):
    if '\r' in source_text.replace('\r\n','\n') or '\x00' in source_text: return
    tree = ast.parse(source_text)
    functions = [n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name == name]
    if len(functions)!=1: return
    fn, = functions
    if fn.lineno<=line or fn.decorator_list or fn.args.vararg or fn.args.kwarg or fn.args.posonlyargs: return
    if getattr(fn,'type_params',None): return
    # A direct top-level, read-only data input must be the observed failure.
    reads = [n for n in tree.body if n.lineno==line]
    if len(reads)!=1: return
    stmt, = reads
    if not isinstance(stmt,(ast.Assign,ast.AnnAssign,ast.With)): return
    call = stmt.items[0].context_expr if isinstance(stmt,ast.With) else stmt.value
    if not isinstance(call,ast.Call) or not call.args or not isinstance(call.args[0],(ast.Name,ast.Constant)): return
    if isinstance(call.func,ast.Name) and call.func.id=='open':
        if len(call.args)>2 or any(k.arg not in ('mode','encoding','newline','errors') for k in call.keywords): return
        modes=list(call.args[1:])+[k.value for k in call.keywords if k.arg=='mode']
        if any(not isinstance(m,ast.Constant) or m.value not in ('r','rt','rb') for m in modes): return
    elif isinstance(call.func,ast.Attribute) and isinstance(call.func.value,ast.Name):
        if call.func.attr not in ('read_csv','read_excel','read_json','read_parquet'): return
        reader=call.func.value.id
        matches=[a.name for n in tree.body if n.lineno<line and isinstance(n,ast.Import)
                 for a in n.names if (a.asname or a.name)==reader]
        if matches!=['pandas']: return
    else: return
    end=tree.body.index(fn)
    start=end
    while start>0 and isinstance(tree.body[start-1],(ast.Import,ast.ImportFrom)): start-=1
    if start==end or tree.body[start].lineno<=stmt.end_lineno: return
    if tree.body[start-1].end_lineno>=tree.body[start].lineno: return
    # No skipped initialization may supply a referenced global, rebind a
    # built-in used by the function, or select a different module at runtime.
    names=set('abs all any bool dict enumerate filter float int len list map max min range reversed round set sorted str sum tuple zip'.split())
    imported={}
    for n in tree.body[start:end]:
        if isinstance(n,ast.ImportFrom) and (n.level or not n.module or n.module=='__future__'): return
        for a in n.names:
            key=a.asname or a.name.split('.')[0]
            if key in imported or key in names or key.startswith('_') or key==name: return
            imported[key]=a
    protected=set(imported)|names|{name,'__builtins__','open'}
    if isinstance(call.func,ast.Attribute): protected.add(reader)
    for n in ast.walk(tree):
        if isinstance(n,ast.ImportFrom) and n.module=='__future__': return
        if isinstance(n,ast.alias):
            key=n.asname or n.name.split('.')[0]
            if n.name=='*' or key in protected and imported.get(key) is not n and not (
                isinstance(call.func,ast.Attribute) and key==reader and n.name=='pandas'): return
        if isinstance(n,ast.Name) and n.id in protected and not isinstance(n.ctx,ast.Load): return
        if isinstance(n,(ast.FunctionDef,ast.ClassDef,ast.AsyncFunctionDef)) and n is not fn and n.name in protected: return
        if isinstance(n,ast.Call) and isinstance(n.func,ast.Name) and n.func.id in ('exec','eval','globals','locals','setattr','delattr','__import__'): return
        if isinstance(n,ast.Attribute) and n.attr in ('__dict__','__builtins__','meta_path','modules','environ','path_hooks'): return
        if isinstance(n,ast.Attribute) and n.attr in ('chdir','add_dll_directory','addsitedir'): return
        if isinstance(n,ast.Attribute) and n.attr=='path' and isinstance(n.value,ast.Name) and n.value.id=='sys': return
    for arg in fn.args.args+fn.args.kwonlyargs:
        if arg.arg in protected or arg.annotation and not (isinstance(arg.annotation,ast.Name) and arg.annotation.id in names): return
    if fn.returns and not (isinstance(fn.returns,ast.Name) and fn.returns.id in names): return
    if any(d is not None and not isinstance(d,ast.Constant) for d in fn.args.defaults+fn.args.kw_defaults): return
    table=symtable.symtable(source_text,'<source>','exec')
    def references(block):
        return {s.get_name() for s in block.get_symbols() if s.is_global() and s.is_referenced()}.union(
            *(references(b) for b in block.get_children()))
    blocks=[b for b in table.get_children() if b.get_name()==name]
    if len(blocks)!=1: return
    required=references(blocks[0])
    referenced=required.intersection(imported)
    if not referenced or required-names-set(imported): return
    # Exclude direct uses by the skipped driver. Uncalled function bodies
    # may reference the same library. The remaining scope still needs review.
    for item in tree.body:
        if item is fn: continue
        if isinstance(item,ast.FunctionDef) and not item.decorator_list:
            if any(isinstance(n,ast.Name) and n.id in referenced for n in ast.walk(item.args)): return
            continue
        if any(isinstance(n,ast.Name) and n.id in referenced for n in ast.walk(item)): return
    if not any(isinstance(n,ast.Return) and n.value is not None for n in ast.walk(fn)): return
    # An argument is data, never a callback or service. Permit methods of
    # ordinary values and direct instances of the locally imported libraries.
    methods = {key for typ in (str,int,float,list,tuple,dict,set) for key in vars(typ)
               if not key.startswith('_') and key not in ('format','format_map')}
    def library(expr):
        while isinstance(expr,ast.Attribute): expr=expr.value
        return isinstance(expr,ast.Name) and expr.id in referenced
    instances={stmt.targets[0].id for stmt in fn.body if isinstance(stmt,ast.Assign) and len(stmt.targets)==1
               and isinstance(stmt.targets[0],ast.Name) and isinstance(stmt.value,ast.Call) and library(stmt.value.func)}
    for n in ast.walk(fn):
        if isinstance(n,(ast.Import,ast.ImportFrom,ast.Global,ast.Nonlocal,ast.Yield,ast.YieldFrom,ast.Lambda,ast.ClassDef,ast.AsyncFunctionDef)): return
        if isinstance(n,ast.FunctionDef) and n is not fn: return
        if isinstance(n,ast.Attribute) and (n.attr.startswith('_') or not isinstance(n.ctx,ast.Load)): return
        if isinstance(n,ast.Call) and not (library(n.func) or isinstance(n.func,ast.Name) and n.func.id in names):
            if not isinstance(n.func,ast.Attribute): return
            owner=n.func.value
            if n.func.attr not in methods and not (isinstance(owner,ast.Name) and owner.id in instances): return
    first=tree.body[start].lineno
    text='\n'.join(source_text.split('\n')[first-1:fn.end_lineno])+'\n'
    # Reject semicolons, continuations or a second statement captured by the
    # physical boundary. The AST to execute must contain exactly those nodes.
    selected=ast.parse(text)
    if [ast.dump(n) for n in selected.body]!=[ast.dump(n) for n in tree.body[start:end+1]]: return
    return dict(name=name,firstLine=fn.lineno,lastLine=fn.end_lineno,inputLine=line,importLine=first,
                sha256=hashlib.sha256(text.encode('utf-8')).hexdigest())
`

export const functionPrefixScan=functionPrefixCheck+functionBlockCheck+String.raw`
import json, sys
with open(sys.argv[1],encoding='utf-8') as f: data=json.load(f)
try:
    args=(data['text'],data['name'],int(data['line']))
    result=_function_prefix(*args) or _function_block(*args)
except (SyntaxError, ValueError, RecursionError, TypeError): result=None
print(json.dumps(result))
`
