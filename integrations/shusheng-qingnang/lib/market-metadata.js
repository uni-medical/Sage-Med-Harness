/** Presentation facts only. Does not change catalog/install identities. */
import fs from 'node:fs'
import path from 'node:path'
import {readDataJson} from './data-file.js'
const repository=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const count=n=>Number.isSafeInteger(n)&&n>=0
const timestamp=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(s)&&Number.isFinite(Date.parse(s))?s:null
const expression=s=>typeof s==='string'&&s.trim()&&s.length<=512&&!/^(?:noassertion|unknown|none)$/i.test(s.trim())?s.trim():null
const unique=(rows,key)=>{const map=new Map(),seen=new Set();for(const r of rows){if(!r||typeof r!=='object'||Array.isArray(r))continue;const k=key(r);if(typeof k!=='string'||!k)continue;if(seen.has(k)){map.delete(k);continue}seen.add(k);map.set(k,r)}return map}
export function marketMetadata(dataDir){
 let data={}
 try{data=readDataJson(dataDir,'market-metadata.json')}catch{}
 if(!data||typeof data!=='object'||Array.isArray(data))data={}
 const repositories=unique(data.schemaVersion===1&&Array.isArray(data.repositories)?data.repositories:[],r=>typeof r.repo==='string'&&repository.test(r.repo)?r.repo.toLowerCase():null)
 const entries=unique(data.schemaVersion===1&&Array.isArray(data.entries)?data.entries:[],r=>r.id)
 return row=>{
  const repo=typeof row.repo==='string'&&repository.test(row.repo)?row.repo:null,r=repo?repositories.get(repo.toLowerCase()):null,e=entries.get(row.id)
  const stars=r&&count(r.stars)?r.stars:row.stars>0&&count(row.stars)?row.stars:null
  const observedAt=timestamp(r?.observedAt)
  const popularity=stars===null?null:r&&count(r.stars)?{source:typeof r.source==='string'?r.source:'repository snapshot',observedAt}:{source:'catalog snapshot',observedAt:null}
  let license={expression:null,scope:null,evidence:[]}
  const exact=!!repo&&typeof e?.repo==='string'&&e.repo.toLowerCase()===repo.toLowerCase()&&e.revision===row.revision
  // Component facts must match the installed catalog revision, not just a name.
  if(exact&&expression(e?.license?.expression))license={...e.license,expression:expression(e.license.expression)}
  else if(expression(row.license?.expression??row.license))license=typeof row.license==='object'?{...row.license,expression:expression(row.license.expression)}:{expression:expression(row.license),scope:'component',evidence:[]}
  else if(expression(r?.license))license={expression:expression(r.license),scope:'repository',source:typeof r.source==='string'?r.source:'repository snapshot',observedAt,evidence:[{url:'https://github.com/'+repo,path:'仓库许可声明（'+(observedAt?.slice(0,10)||'来源快照')+'）'}]}
  license={...license,observedAt:timestamp(license.observedAt)}
  const displayName=exact&&typeof e.displayName==='string'&&e.displayName.trim()?e.displayName.trim():null
  const displayDescription=exact&&typeof e.displayDescription==='string'&&e.displayDescription.trim()?e.displayDescription.trim():null
  return {stars,popularity,license,displayName,displayDescription,repositoryUrl:repo?'https://github.com/'+repo:null}
 }
}

export function materialScore(card){
 if(!card||!Array.isArray(card.quality))return null
 const keys=['safety_disclosure','completeness','static_executability','maintainability','cost'],scores=[]
 for(const key of keys){const xs=card.quality.filter(q=>q?.key===key),q=xs.length===1?xs[0]:null
  if(!q||!Number.isInteger(q.score)||q.score<1||q.score>5||!(key==='cost'?['rule v4','judge'].includes(q.source):q.source==='judge'))return null
  scores.push(q.score)
 }
 return scores.reduce((a,b)=>a+b,0)/scores.length
}
