// LOCKED: false
import assert from 'node:assert/strict'
import {availableParallelism,freemem,loadavg,totalmem} from 'node:os'

export function localJobs(value:unknown) {
  assert((typeof value==='string'||typeof value==='number') && /^(?:[1-9]\d?|100)$/.test(String(value)),
    'local jobs must be an integer from 1 to 100')
  return Number(value)
}

export function localResourcePressure(error:unknown) {
  // A startup wrapper can retain the OS error as its cause. Ignore text
  // from a component and bound the walk even if an error points to itself.
  for(let i=0;i<4 && error instanceof Error;i++){
    if(['EMFILE','ENFILE','ENOMEM','EAGAIN','ENOSPC'].includes((error as NodeJS.ErrnoException).code??''))return true
    error=error.cause
  }
  return false
}

function localLoad(){
  const free=Math.min(freemem(),process.availableMemory?.()??Infinity)
  const reserve=Math.min(1024**3,totalmem()/100)
  return {usable:Math.max(0,free-reserve),overloaded:(loadavg()[0]??0)>availableParallelism()*1.5 || free<reserve}
}

// Share the admission limit, not retry semantics. Running an installer
// twice has side effects. Only its caller knows whether a retry is valid.
export function localCapacity(maximum:number,bytesPerJob=0,observe=localLoad) {
  localJobs(maximum)
  assert(Number.isSafeInteger(bytesPerJob)&&bytesPerJob>=0,'invalid memory allowance')
  let limit=maximum,last=-1,pressure=false
  function backoff(){pressure=true}
  function capacity(now=performance.now()){
    if(pressure || last<0 || now-last>=1000){
      const {usable,overloaded}=observe()
      const ceiling=bytesPerJob>0?Math.max(1,Math.floor(usable/bytesPerJob)):maximum
      limit=Math.min(ceiling,pressure || overloaded ? Math.max(1,Math.floor(limit/2)) : Math.min(maximum,limit+Math.ceil(maximum/10)))
      pressure=false
      last=now
    }
    return limit
  }
  return {capacity,backoff}
}

// Run independent operations only. A lower live limit stops new dispatch
// without cancelling ongoing writes. Always drain started work on error.
export async function settleLimited<T,U>(
  items:readonly T[], run:(item:T,index:number)=>Promise<U>, maximum:number,
  available?:()=>number|Promise<number>, serialize?:(item:T,index:number)=>boolean
):Promise<PromiseSettledResult<U>[]> {
  assert(Number.isSafeInteger(maximum) && maximum>=1 && maximum<=100,'invalid batch concurrency')
  const answers:PromiseSettledResult<U>[]=new Array(items.length)
  const running=new Set<Promise<void>>()
  // At most one storage-intensive job at a time. Keep its waiting list
  // outside the active pool, so a long run of large items never occupies
  // the slots needed by independent, lightweight checks behind them.
  const waiting:number[]=[]
  let cursor=0,head=0,busy=false
  const pending=()=>cursor<items.length || head<waiting.length
  try {
    while(pending()) {
      const capacity=available ? await available() : maximum
      assert(Number.isSafeInteger(capacity) && capacity>0,'invalid active concurrency')
      const limit=Math.min(capacity,maximum)
      while(pending() && running.size<limit) {
        const queued=!busy && head<waiting.length
        if(!queued && cursor===items.length)break
        const index=queued?waiting[head++]!:cursor++
        const exclusive=queued || serialize?.(items[index]!,index)
        if(exclusive && busy){waiting.push(index);continue}
        if(exclusive)busy=true
        const task=(async()=>{
          try{answers[index]={status:'fulfilled',value:await run(items[index]!,index)}}
          catch(reason){answers[index]={status:'rejected',reason}}
        })()
        running.add(task)
        void task.then(()=>{
          running.delete(task)
          if(exclusive)busy=false
        })
      }
      if(running.size) await Promise.race(running)
    }
  } finally {
    await Promise.all(running)
  }
  return answers
}
