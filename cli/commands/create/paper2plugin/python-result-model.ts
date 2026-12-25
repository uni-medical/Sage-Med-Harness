// LOCKED: false
import assert from 'node:assert/strict'
import {object} from '../../metaharness/manifest.js'
import type {PythonEntry} from './python-entries.js'

export interface PythonResultModel {
  kind:'pydantic'
  fields:{name:string;annotation:'str'|'int'|'float'|'bool';quote:string}[]
}

// Only ordinary local models with public scalar fields. No imports from the
// project, evaluation of annotations, Field descriptions or default values.
export const resultModelScanner=String.raw`
def binding_counts(tree):
    bindings={}
    for n in ast.walk(tree):
        name=None
        if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef,ast.ExceptHandler)): name=n.name
        elif isinstance(n,ast.Name) and isinstance(n.ctx,(ast.Store,ast.Del)): name=n.id
        elif isinstance(n,ast.alias):
            if n.name=="*": return {}
            name=n.asname or n.name.split(".")[0]
        elif type(n).__name__ in ("MatchAs","MatchStar"): name=n.name
        elif type(n).__name__=="MatchMapping": name=n.rest
        if name: bindings[name]=bindings.get(name,0)+1
    return bindings
def plain_result_models(tree,lines,bindings):
    import re
    imports={}
    for n in tree.body:
        if isinstance(n,ast.Import):
            for a in n.names:
                if a.name=="pydantic": imports[a.asname or a.name]=("pydantic",n.lineno)
        elif isinstance(n,ast.ImportFrom) and not n.level and n.module=="pydantic":
            for a in n.names:
                if a.name in ("BaseModel","Field"): imports[a.asname or a.name]=(a.name,n.lineno)
    def imported(n,member):
        dotted=isinstance(n,ast.Attribute) and n.attr==member
        ref=n.value if dotted else n
        if not isinstance(ref,ast.Name) or bindings.get(ref.id)!=1: return False
        kind,line=imports.get(ref.id,(None,0))
        return line<n.lineno and kind==("pydantic" if dotted else member)
    def fields(cls):
        out=[]
        seen=set()
        for i,n in enumerate(cls.body):
            if i==0 and isinstance(n,ast.Expr) and isinstance(n.value,ast.Constant) and isinstance(n.value.value,str): continue
            if not isinstance(n,ast.AnnAssign) or not n.simple or not isinstance(n.target,ast.Name): return
            name=n.target.id
            if not name.isascii() or name.startswith("_") or len(name)>128 or name in seen or name in ("constructor","prototype","model_config"): return
            a=n.annotation
            if not isinstance(a,ast.Name) or a.id not in ("str","int","float","bool") or bindings.get(a.id) or a.lineno!=n.lineno: return
            value=n.value
            if value is not None:
                if not isinstance(value,ast.Call) or not imported(value.func,"Field") or value.args: return
                if any(k.arg not in ("title","description") or not isinstance(k.value,ast.Constant) or type(k.value.value) is not str for k in value.keywords): return
            quote=lines[n.lineno-1].encode("utf-8")[n.col_offset:a.end_col_offset].decode("utf-8")
            if len(quote)>192 or not re.fullmatch(name+r"[ \t]*:[ \t]*"+a.id,quote): return
            seen.add(name)
            out.append(dict(name=name,annotation=a.id,quote=quote))
            if len(out)>32: return
        if out: return dict(kind="pydantic",fields=out)
    models={}
    for c in tree.body:
        if not isinstance(c,ast.ClassDef) or c.keywords or c.decorator_list or len(c.bases)!=1 or not imported(c.bases[0],"BaseModel"): continue
        if not c.name.isascii() or c.name.startswith("_") or len(c.name)>128 or bindings.get(c.name)!=1: continue
        info=fields(c)
        if info: models[c.name]=info
    return models
`

export function validateResultModel(entry:PythonEntry) {
  const model=entry.resultModel
  if(model===undefined)return
  object(model,['kind','fields'])
  assert(entry.name && typeof entry.returns==='string' && /^[a-zA-Z]\w{0,127}$/.test(entry.returns) &&
    model.kind==='pydantic' && Array.isArray(model.fields) && model.fields.length>0 && model.fields.length<=32,
    'invalid Python result model')
  const seen=new Set<string>()
  for(const f of model.fields){
    object(f,['name','annotation','quote'])
    assert(typeof f.name==='string' && /^[a-zA-Z]\w{0,127}$/.test(f.name) &&
      !['constructor','prototype','model_config'].includes(f.name) && !seen.has(f.name) &&
      ['str','int','float','bool'].includes(f.annotation) && typeof f.quote==='string' &&
      f.quote.length<=192 && /^[A-Za-z]\w*[ \t]*:[ \t]*(str|int|float|bool)$/.test(f.quote) &&
      f.quote.replace(/[ \t]/g,'')===f.name+':'+f.annotation,'invalid Python result field')
    seen.add(f.name)
  }
}

// Never dispatch a custom encoder or stringify an arbitrary object.
export const resultModelConversion=String.raw`
        from pydantic import BaseModel
        model = func.__globals__.get(spec["returns"])
        if (BaseModel.__module__ != "pydantic.main" or type(result) is not model or
                model.__name__ != spec["returns"] or model.__bases__ != (BaseModel,) or
                not (signature.return_annotation is model or signature.return_annotation == spec["returns"])):
            raise TypeError("result differs from reviewed Python model")
        schema = {f["name"]:f["annotation"] for f in spec["resultModel"]["fields"]}
        values = vars(result)
        if set(values) != set(schema):
            raise TypeError("result fields differ from reviewed Python model")
        for key, annotation in schema.items():
            v = values[key]
            if type(v) is not {"str":str, "int":int, "float":float, "bool":bool}[annotation] or (type(v) is int and abs(v)>9007199254740991):
                raise TypeError("result field differs from reviewed type: "+key)
        result = {key:values[key] for key in schema}`
