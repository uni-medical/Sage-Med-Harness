const invalid=()=>Object.assign(new Error('Tool output contains non-JSON data; inspect its producer and existing receipts before retrying the operation.'),{code:'CREATOR_TOOL_OUTPUT_INVALID'})

/** Native Tools validates execute() before render(). Omit only optional own
 * object fields whose value is undefined; reject every other lossy value.
 * Work iteratively, without invoking getters, toJSON or coercion hooks. */
export function normalizeToolJson(value){
 let root
 const ancestors=new Set(),pending=[{value,assign:item=>{root=item}}]
 try{
  while(pending.length){
   const step=pending.pop()
   if(step.exit){ancestors.delete(step.value);continue}
   const current=step.value,type=typeof current
   if(current===null||type==='string'||type==='boolean'){step.assign(current);continue}
   if(type==='number'){if(!Number.isFinite(current)||Object.is(current,-0))throw invalid();step.assign(current);continue}
   if(type!=='object'||ancestors.has(current))throw invalid()
   const array=Array.isArray(current),prototype=Object.getPrototypeOf(current)
   if(array?prototype!==Array.prototype:prototype!==Object.prototype&&prototype!==null)throw invalid()
   const keys=Reflect.ownKeys(current),entries=[]
   if(array){
    const length=Object.getOwnPropertyDescriptor(current,'length')
    if(!length||!Object.hasOwn(length,'value')||!Number.isSafeInteger(length.value)||length.value<0||keys.length!==length.value+1)throw invalid()
    for(let index=0;index<length.value;index++){
     const descriptor=Object.getOwnPropertyDescriptor(current,String(index))
     if(!descriptor?.enumerable||!Object.hasOwn(descriptor,'value')||descriptor.value===undefined)throw invalid()
     entries.push([String(index),descriptor.value])
    }
   }else for(const key of keys){
    if(typeof key!=='string')throw invalid()
    const descriptor=Object.getOwnPropertyDescriptor(current,key)
    if(!descriptor?.enumerable||!Object.hasOwn(descriptor,'value'))throw invalid()
    if(descriptor.value!==undefined)entries.push([key,descriptor.value])
   }
   const target=array?[]:{}
   step.assign(target);ancestors.add(current);pending.push({value:current,exit:true})
   for(let index=entries.length-1;index>=0;index--){
    const[key,item]=entries[index]
    pending.push({value:item,assign:child=>Object.defineProperty(target,key,{value:child,enumerable:true,writable:true,configurable:true})})
   }
  }
  return root
 }catch{throw invalid()}
}
