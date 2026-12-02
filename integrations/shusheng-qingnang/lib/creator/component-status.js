const pendingReads=new WeakMap()
const unavailable=()=>({componentJobs:null,componentJobsError:{status:'unavailable',
  message:'Component preparation records cannot be read. Original records are preserved; inspect them before continuing preparation.'}})

/** Component-index failure must not discard the conversation/save summary.
 * null is deliberately distinct from a verified empty (and idle) job list. */
export async function readComponentStatus(ecosystem,{timeoutMs=5000}={}) {
  if (!ecosystem) return {componentJobs: []}
  let pending=pendingReads.get(ecosystem)
  if(!pending) {
    pending=Promise.resolve().then(()=>ecosystem.jobs.list()).then(componentJobs=>{
      if(!Array.isArray(componentJobs))throw new Error('Invalid component job list')
      return {componentJobs}
    }).catch(unavailable)
    pendingReads.set(ecosystem,pending)
    // A response deadline does not cancel the underlying read. Keep it shared
    // until it settles so polling cannot create concurrent directory scans.
    pending.then(()=>{if(pendingReads.get(ecosystem)===pending)pendingReads.delete(ecosystem)})
  }
  let timer
  try{return await Promise.race([pending,new Promise(resolve=>{timer=setTimeout(()=>resolve(unavailable()),timeoutMs)})])}
  finally{clearTimeout(timer)}
}
