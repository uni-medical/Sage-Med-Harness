const pendingReads=new WeakMap()
const displaySnapshots = new WeakMap()

// Only passive UI polling may reuse a recent terminal job list. Never use
// this display cache for composition checks, authorizations or tool calls.
export async function displayComponentStatus(ecosystem, polling = false) {
  if (!ecosystem) return {componentJobs:[]}
  const revision = ecosystem.jobs?.displayRevision?.()
  const previous = displaySnapshots.get(ecosystem)
  if (polling && revision != null && previous?.revision === revision && performance.now() < previous.expires) return previous.result
  const result = await readComponentStatus(ecosystem)
  if (revision != null && revision === ecosystem.jobs?.displayRevision?.() &&
      result.componentJobs?.every(job => ['completed','failed','binding-failed','cancelled'].includes(job.status))) {
    displaySnapshots.set(ecosystem,{revision, result, expires:performance.now()+20000})
  } else displaySnapshots.delete(ecosystem)
  return result
}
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
