import {dependencyDigest,type DependencyAnalysis,type ProposedDependency} from './dependency-inference.js'
import {dependencySemanticReviewNumberedPrompt,partitionDependencyNumberedReviews} from './dependency-review.js'
type Claim={analysis:DependencyAnalysis;dependency:ProposedDependency}
function aliases(claims:Claim[]){
 if(!claims.length||claims.some(c=>c.analysis.context.entry.id!==claims[0]!.analysis.context.entry.id||c.analysis.contextDigest!==claims[0]!.analysis.contextDigest||dependencyDigest(c.analysis.context.documents)!==dependencyDigest(claims[0]!.analysis.context.documents)))throw Error('compact review requires one exact Entry/source context')
 const documents=claims[0]!.analysis.context.documents,map=new Map(documents.map((d,i)=>[d.id,`D${String(i+1).padStart(3,'0')}`]))
 const projected=claims.map(({analysis:a,dependency:d})=>({analysis:{...a,contextDigest:'C001',context:{...a.context,documents:documents.map(doc=>({...doc,id:map.get(doc.id)!}))}},dependency:{...d,evidence:d.evidence.map(e=>({...e,documentId:map.get(e.documentId)!}))}}))
 return{documents,map,projected}
}
/** Alias only structured document identifiers; original source strings remain byte-identical. */
export function dependencyCompactReviewPrompt(claims:Claim[]):string{
 const {projected}=aliases(claims)
 return dependencySemanticReviewNumberedPrompt(projected)+'\nSOURCE POINTER PROTOCOL: documentId must be D001, D002, ... from this context. fragmentId is local to that document. The program restores immutable document/claim IDs; never copy digests.\n'
}
export function partitionDependencyCompactReviews(raw:unknown,claims:Claim[]){
 const {documents}=aliases(claims)
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).join(',')!=='reviews'||!Array.isArray((raw as {reviews:unknown}).reviews))throw Error('invalid compact review response')
 const mapped=(raw as {reviews:unknown[]}).reviews.map(value=>{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('invalid compact review record')
  const row=value as Record<string,unknown>
  if(!Array.isArray(row.evidence))return row
  return{...row,evidence:row.evidence.map(value=>{
   if(!value||typeof value!=='object'||Array.isArray(value))throw Error('invalid compact source pointer')
   const e=value as Record<string,unknown>,index=typeof e.documentId==='string'&&/^D\d{3}$/.test(e.documentId)?Number(e.documentId.slice(1))-1:-1,doc=documents[index]
   // Preserve the unknown alias for ordinary per-claim rejection; never guess a document.
   return{...e,documentId:doc?.id??`unknown-compact-document-ref:${String(e.documentId)}`}
  })}
 })
 return partitionDependencyNumberedReviews({reviews:mapped},claims)
}
