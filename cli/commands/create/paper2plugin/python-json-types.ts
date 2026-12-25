// LOCKED: false
import assert from 'node:assert/strict'
import type {PythonEntry} from './python-entries.js'

// Only use names resolved to direct imports in the pinned module. No local
// packages or type hints are evaluated during discovery or case design.
export type PythonJsonType='pandas.DataFrame'|'pathlib.Path'
export interface TypeImport {annotation:string;type:PythonJsonType}

export const jsonTypeScanner=String.raw`
def json_type_imports(tree,bindings):
    members={"pandas":"DataFrame","pathlib":"Path"}
    aliases={}
    def add(name,member,package,line):
        if name.isascii() and len(name)<=128 and bindings.get(name)==1:
            aliases[name+member]=(package+"."+members[package],line)
    for n in tree.body:
        if isinstance(n,ast.Import):
            for a in n.names:
                package=a.name
                if package in members: add(a.asname or package,"."+members[package],package,n.lineno)
        elif isinstance(n,ast.ImportFrom) and not n.level and n.module in members:
            for a in n.names:
                if a.name==members[n.module]: add(a.asname or a.name,"",n.module,n.lineno)
    return aliases
def resolved_types(n,params,method):
    used={}
    for p in (method[2] if method else [])+params:
        used[p[1]]=True
    result=annotation(n.returns)
    if aliases.get(result,(None,))[0]=="pandas.DataFrame": used[result]=True
    return [dict(annotation=key,type=aliases[key][0]) for key in used if key in aliases and aliases[key][1]<n.lineno]
`

export function validateTypeImports(entry:PythonEntry) {
  const imports=entry.typeImports
  if(imports===undefined)return
  assert(entry.name && Array.isArray(imports) && imports.length>0 && imports.length<=65,'invalid Python type imports')
  const used=new Set([...entry.parameters,...entry.method?.constructorParameters??[]].map(p=>p.annotation))
  const names=new Set<string>()
  for(const row of imports){
    assert(row && typeof row.annotation==='string' && /^[A-Za-z_]\w{0,127}(?:\.\w+)?$/.test(row.annotation) &&
      Object.keys(row).length===2 && !names.has(row.annotation) &&
      (row.type==='pandas.DataFrame'||row.type==='pathlib.Path') &&
      (!row.annotation.includes('.')||row.annotation.split('.')[1]===row.type.split('.')[1]) &&
      (used.has(row.annotation)||row.type==='pandas.DataFrame'&&row.annotation===entry.returns),
      'invalid or unused Python type import')
    names.add(row.annotation)
  }
  assert(!entry.resultModel||!returnsRecords(entry),'conflicting JSON result types')
}

export function returnsRecords(entry:PythonEntry){
  return !!entry.typeImports?.some(row=>row.type==='pandas.DataFrame'&&row.annotation===entry.returns)
}

export function checkNativeInput(type:PythonJsonType,value:unknown,label:string,output=false){
  if(type==='pathlib.Path'){
    assert(typeof value==='string' && value && !/[\\:\x00-\x1f\x7f]/.test(value) &&
      value.split('/').every(x=>x&&x!=='.'&&x!=='..'),label+' requires a relative path within the working directory')
    return
  }
  assert(Array.isArray(value) && (output||value.length),label+' requires an array of records')
  let columns:string[]|undefined
  for(const row of value){
    assert(row&&typeof row==='object'&&!Array.isArray(row),label+' requires objects as rows')
    const names=Object.keys(row).sort()
    assert(names.length && names.every(k=>k.trim()),label+' requires named columns')
    if(!columns)columns=names
    assert(names.length===columns.length&&names.every((k,i)=>k===columns![i]),label+' requires the same columns in every row')
    assert(Object.values(row).every(v=>v===null||typeof v==='string'||typeof v==='boolean'||
      typeof v==='number'&&Number.isFinite(v)&&(!Number.isInteger(v)||Number.isSafeInteger(v))),label+' requires scalar JSON cells')
  }
}

// Shared by the launcher and its result checks. The launcher is emitted
// only for an artifact that committed to these resolved imports.
export const nativeConversions=String.raw`
    def resolved_class(target, annotation, expected):
        if expected=="pathlib.Path":
            actual=pathlib.Path
        else:
            pandas=sys.modules.get("pandas")
            actual=inspect.getattr_static(pandas,"DataFrame",None)
            if not isinstance(actual,type) or not actual.__module__.startswith("pandas."):
                raise TypeError("missing imported pandas.DataFrame")
        if type(annotation) is str:
            name, _, member=annotation.partition(".")
            binding=target.__globals__.get(name)
            annotation=inspect.getattr_static(binding,member,None) if member else binding
        if annotation is not actual:
            raise TypeError("expected the reviewed "+expected+" annotation at runtime")
        return actual

    def check_records(rows,output=False):
        if type(rows) is not list or not (output or rows):
            raise ValueError("expected a nonempty array of records")
        columns=None
        for row in rows:
            if type(row) is not dict or not row or any(type(k) is not str or not k.strip() for k in row):
                raise ValueError("expected named data frame columns")
            if columns is None: columns=row.keys()
            if row.keys()!=columns:
                raise ValueError("every record must have the same columns")
            for x in row.values():
                if x is None or type(x) in (str,bool): continue
                if type(x) in (int,float) and -float("inf")<x<float("inf") and (abs(x)<=9007199254740991 or int(x)!=x): continue
                raise ValueError("expected finite JSON scalar cells with safe integers")

    def json_rows(frame):
        # pandas represents a missing number as NaN. Keep the cell and
        # encode that missing value as JSON null. Infinities stay invalid.
        rows=frame.to_dict(orient="records")
        if len(rows)!=len(frame): raise ValueError("data frame row count changed")
        for row in rows:
            for k,x in row.items():
                if type(x) is float and x!=x: row[k]=None
        check_records(rows,True)
        return rows

    def convert_native(value,target,name,expected):
        cls=resolved_class(target,inspect.signature(target).parameters[name].annotation,expected)
        if expected=="pathlib.Path":
            if type(value) is not str or any(ord(c)<32 or ord(c)==127 or c in "\\:" for c in value) or any(p in ("",".","..") for p in value.split("/")):
                raise ValueError(name+" requires a relative path within the working directory")
            if pathlib.Path.cwd()!=_call_root:
                raise ValueError("working directory changed during import")
            current=_call_root
            for part in value.split("/"):
                current=current/part
                if current.is_symlink() or not (current.is_dir() or current.is_file()):
                    raise ValueError(name+" requires an existing path without symbolic links")
            return cls(value)
        check_records(value)
        frame=cls.from_records(value)
        checked=json_rows(frame)
        if checked!=value or any((type(x) is bool)!=(type(b[k]) is bool) for a,b in zip(value,checked) for k,x in a.items()):
            raise ValueError(name+" loses data when converted to a data frame")
        return frame
`

export const frameResultConversion=String.raw`
        frame_type=resolved_class(func,signature.return_annotation,"pandas.DataFrame")
        if type(result) is not frame_type or not result.columns.is_unique or any(type(k) is not str or not k.strip() for k in result.columns):
            raise ValueError("expected a data frame with distinct string columns")
        default=sys.modules["pandas"].RangeIndex
        if type(result.index) is not default or result.index.name is not None or result.columns.name is not None or not result.index.equals(default(len(result))):
            raise ValueError("cannot discard a non-default data frame index")
        result=json_rows(result)`

