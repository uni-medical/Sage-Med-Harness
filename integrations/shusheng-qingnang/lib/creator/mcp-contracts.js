// Public names include a bundle namespace; service aliases bind frozen source,
// configuration and artifacts instead. Never compare names across generations.
export function selectedMcpContracts(bindings, evidence, run) {
  const selected=(evidence.mcps??[]).flatMap(row=>row.publicTools??[]).map(name=>bindings.aliases[name]).filter(Boolean)
  const observed=(run.evidence?.discoveredMcpContracts??[]).map(row=>({id:bindings.aliases[row.name],contractFingerprint:row.contractFingerprint})).filter(row=>row.id)
  return {selected:[...new Set(selected)],observed}
}
export function checkCohortMcpContracts(parent,candidate) {
  const seen=new Map()
  for(const row of [...parent,...candidate])for(const contract of row.mcpContracts?.observed??[]){
    if(!/^[a-f0-9]{64}$/.test(contract.contractFingerprint??''))return {valid:false,reason:'Invalid runtime MCP schema evidence'}
    if(seen.has(contract.id)&&seen.get(contract.id)!==contract.contractFingerprint)return {valid:false,reason:'A frozen MCP component changed its discovered schema across cohort executions'}
    seen.set(contract.id,contract.contractFingerprint)
  }
  for(const p of parent){
    const c=candidate.find(row=>row.taskId===p.taskId)
    if(!c)continue
    const common=(p.mcpContracts?.selected??[]).filter(id=>(c.mcpContracts?.selected??[]).includes(id))
    for(const id of common){
      const po=p.mcpContracts.observed.find(row=>row.id===id),co=c.mcpContracts.observed.find(row=>row.id===id)
      if(Boolean(po)!==Boolean(co))return {valid:false,reason:'A shared MCP used in one branch lacks matching runtime schema evidence in the other branch'}
    }
  }
  return {valid:true,observedComponents:seen.size,evidence:'Runtime-discovered schemas only; unconnected components remain unverified'}
}
