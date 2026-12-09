/** Deterministic metadata search. No embedding/model or external request. */
import {QUERY_ALIASES,QUERY_EQUIVALENT_CONCEPTS} from './market-query-aliases.js'

export const MARKET_SEARCH_WEIGHTS=Object.freeze({stars:2,quality:5,origin:1.8})
export const MARKET_SEARCH_DIVERSITY=Object.freeze({window:24,recent:4,perRepeat:0.5,maxPenalty:1,titleRecent:3,perTitleRepeat:1.5,maxTitlePenalty:3,titleSpacingAfter:2,titleSpacingPenalty:22})
const AGGREGATE_REPO_TOKENS=new Set(['awesome','catalog','collection','collections','marketplace','registry','plugins','plugin','skills','skill','kosmos','scienceclaw','openclaw','labclaw','vitaclaw','autoresearchclaw','bioclaw','operon','tings','kit','hub','library'])
export function repoOriginAffinity(row){
 const repo=String(row?.repo??'').trim().toLowerCase(),repoSlug=repo.split('/').pop()??''
 if(!repoSlug)return 0
 const slugNorm=normalizeMarketSearchText(repoSlug),repoTokens=new Set(slugNorm.split(' ').filter(Boolean))
 const rawTitle=String(row?.name_en||row?.name||row?.displayName||'').trim(),titleNorm=normalizeMarketSearchText(rawTitle)
 const titleTokens=titleNorm.split(' ').filter(t=>t.length>=2&&!['mcp','cli','skill','server','tool','tools','database','integration'].includes(t))
 const isAggregate=[...repoTokens].some(t=>AGGREGATE_REPO_TOKENS.has(t))
 let score=isAggregate?0:0.4
 if(titleNorm&&(slugNorm===titleNorm||slugNorm===`${titleNorm} skill`||slugNorm===`${titleNorm} skills`||slugNorm===`${titleNorm} mcp`||slugNorm===`mcp ${titleNorm}`))score+=1.4
 else if(titleTokens.length&&titleTokens.every(t=>repoTokens.has(t))&&!isAggregate)score+=0.9
 else if(titleTokens[0]&&repoTokens.has(titleTokens[0])&&!isAggregate)score+=0.5
 return score
}
const han=/\p{Script=Han}/u,onlyHan=/^\p{Script=Han}+$/u
export const normalizeMarketSearchText=value=>String(value??'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/\s+/g,' ')
const normalize=normalizeMarketSearchText
const escape=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
const keys=Object.keys(QUERY_ALIASES).sort((a,b)=>b.length-a.length)
const connectors=new Set(['的','与','和','及','以及','相关'])
const concepts=new Map(keys.map(key=>[key,{key,variants:[key,...QUERY_ALIASES[key]]}]))
for(const group of QUERY_EQUIVALENT_CONCEPTS){const concept={key:group[0],variants:[...new Set(group.flatMap(key=>[key,...QUERY_ALIASES[key]]))]};for(const key of group)concepts.set(key,concept)}
const reverse=new Map()
for(const key of keys)for(const alias of QUERY_ALIASES[key]){
 const normalized=normalize(alias)
 if(!reverse.has(normalized))reverse.set(normalized,new Set())
 reverse.get(normalized).add(concepts.get(key).key)
}
// Expand an English phrase back to Chinese only when its concept is unambiguous.
const reversePhrases=[...reverse].filter(([,matches])=>matches.size===1).map(([phrase,matches])=>({words:phrase.split(' '),key:[...matches][0]})).sort((a,b)=>b.words.length-a.words.length)
const groupPatterns=new WeakMap(),queryPatterns=new WeakMap()
function wordSource(word){
 if(!/^[a-z]{4,}$/.test(word))return escape(word)
 if(word==='orchestrat')return 'orchestrat(?:e|es|ed|ing|ion|ions|or|ors)?'
 const roots=new Set([word])
 if(word.endsWith('ies'))roots.add(word.slice(0,-3)+'y')
 else if(word.endsWith('s')&&!/(ss|is|us)$/.test(word)){roots.add(word.slice(0,-1));if(word.endsWith('es'))roots.add(word.slice(0,-2))}
 const forms=new Set(roots)
 for(const root of roots){forms.add(root+'s');forms.add(root+'es');forms.add(root+'ed');forms.add(root+'ing');if(root.endsWith('e')){forms.add(root+'d');forms.add(root.slice(0,-1)+'ing')}}
 return '(?:'+[...forms].map(escape).join('|')+')'
}
function variantSource(variant){
 const normalized=normalize(variant)
 if(onlyHan.test(normalized))return escape(normalized)
 return normalized.split(' ').map(word=>han.test(word)?escape(word):'(?<![a-z0-9])'+wordSource(word)+'(?![a-z0-9])').join('\\s+')
}
function groupSource(group){return '(?:'+group.map(variantSource).join('|')+')'}
function makeGroup(variants){const group=[...new Set(variants.map(normalize).filter(Boolean))];groupPatterns.set(group,new RegExp(groupSource(group),'u'));return group}
function fromChinese(text,groups){
 let pending=''
 const flush=()=>{if(pending&&!connectors.has(pending))groups.push(makeGroup([pending]));pending=''}
 for(let i=0;i<text.length;){
  const key=keys.find(key=>text.startsWith(key,i))
  if(key){flush();groups.push(makeGroup(concepts.get(key).variants));i+=key.length}
  else pending+=text[i++]
 }
 flush()
}
function fromEnglish(text,groups){
 const words=normalize(text).split(' ').filter(Boolean)
 for(let i=0;i<words.length;){
  const phrase=reversePhrases.find(p=>p.words.every((word,j)=>word===words[i+j]))
  if(phrase){groups.push(makeGroup(concepts.get(phrase.key).variants));i+=phrase.words.length}
  else groups.push(makeGroup([words[i++]]))
 }
}
export function compileMarketQuery(query){
 const groups=[]
 for(const block of String(query??'').normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[^\p{Script=Han}]+/gu)??[])onlyHan.test(block)?fromChinese(block,groups):fromEnglish(block,groups)
 return groups
}
export function matchesMarketQuery(text,compiled,{normalized=false}={}){
 const content=normalized?text:normalize(text)
 return compiled.every(group=>{if(!groupPatterns.has(group))groupPatterns.set(group,new RegExp(groupSource(group),'u'));return groupPatterns.get(group).test(content)})
}
function phrases(compiled){
 if(!queryPatterns.has(compiled)){const source=compiled.map(groupSource).join('\\s*');queryPatterns.set(compiled,{exact:new RegExp('^'+source+'$','u'),prefix:new RegExp('^'+source,'u'),contains:new RegExp(source,'u')})}
 return queryPatterns.get(compiled)
}
const knownStars=stars=>Number.isSafeInteger(stars)&&stars>=0
export function marketSearchScore(row,query,{compiled=compileMarketQuery(query),maxStars=1}={}){
 const q=String(query??'').trim().normalize('NFKC').toLowerCase(),names=[row.name,row.name_zh,row.name_en,row.short_title_zh,row.short_title_en].filter(value=>typeof value==='string'&&value.trim()).map(normalize)
 const exactId=!!q&&[row.id,row.nativeEntryId].some(id=>typeof id==='string'&&id.toLowerCase()===q)
 const phrase=phrases(compiled)
 // Translations are alternate views of one component, not extra relevance votes.
 const relevance=exactId?120:!compiled.length?0:names.some(name=>phrase.exact.test(name))?100:names.some(name=>phrase.prefix.test(name))?80:names.some(name=>phrase.contains.test(name))?60:names.some(name=>matchesMarketQuery(name,compiled))?45:[row.desc,row.description_zh,row.description_en].some(value=>typeof value==='string'&&matchesMarketQuery(value,compiled))?30:15
 const starsBoost=knownStars(row.stars)?MARKET_SEARCH_WEIGHTS.stars*Math.min(1,Math.log1p(row.stars)/Math.log1p(Math.max(1,maxStars))):0
 const quality=row.materialScore,qualityBoost=typeof quality==='number'&&Number.isFinite(quality)&&quality>=1&&quality<=5?MARKET_SEARCH_WEIGHTS.quality*(quality-1)/4:0
 const originBoost=repoOriginAffinity(row)*(MARKET_SEARCH_WEIGHTS.origin/1.8)
 return {exactId,relevance,starsBoost,qualityBoost,originBoost,total:relevance+starsBoost+qualityBoost+originBoost}
}
export function rankMarketSearch(rows,query,options={}){
 const compiled=options.compiled??compileMarketQuery(query)
 const pending=rows.map((row,index)=>({row,index,score:marketSearchScore(row,query,{...options,compiled})})).sort((a,b)=>b.score.total-a.score.total||a.index-b.index)
 const result=[],recent=[],recentTitles=[],titleCounts=new Map(),seenClones=new Set(),cfg=MARKET_SEARCH_DIVERSITY
 const source=item=>typeof item.row.repo==='string'&&item.row.repo.trim()?item.row.repo.trim().toLowerCase():item.index
 const titleKey=item=>{const t=normalize(item.row.displayName||item.row.name||'');return t?`${item.row.type??''}|${t}`:''}
 const spacingPenalty=item=>{const tk=titleKey(item);return tk&&(titleCounts.get(tk)??0)>=cfg.titleSpacingAfter&&recentTitles.includes(tk)?cfg.titleSpacingPenalty:0}
 const penalty=item=>{
  if(item.row.cloneGroup&&seenClones.has(item.row.cloneGroup))return 0
  const repoPen=Math.min(cfg.maxPenalty,recent.filter(repo=>repo===source(item)).length*cfg.perRepeat)
  const tk=titleKey(item),titlePen=tk?Math.min(cfg.maxTitlePenalty,recentTitles.filter(k=>k===tk).length*cfg.perTitleRepeat):0
  return repoPen+titlePen+spacingPenalty(item)
 }
 let cursor=0
 while(result.length<pending.length){
  while(!pending[cursor])cursor++
  const head=pending[cursor],headPen=penalty(head),headSpaced=spacingPenalty(head)>0;let chosen=cursor,best=head.score.total-headPen,seen=0
  if(!head.score.exactId&&headPen>0)for(let i=cursor+1;i<pending.length&&seen<cfg.window-1;i++){
   const item=pending[i];if(!item)continue
   if(!item.row.cloneGroup||!seenClones.has(item.row.cloneGroup))seen++
   if((!headSpaced&&item.score.relevance!==head.score.relevance)||head.score.total-item.score.total>headPen)break
   const adjusted=item.score.total-penalty(item)
   if(adjusted>best+1e-9){chosen=i;best=adjusted}
  }
  const item=pending[chosen];pending[chosen]=null;result.push(item.row)
  const cg=item.row.cloneGroup
  if(!cg||!seenClones.has(cg)){
   if(cg)seenClones.add(cg)
   recent.push(source(item));if(recent.length>cfg.recent)recent.shift()
   const tk=titleKey(item)
   if(tk){recentTitles.push(tk);if(recentTitles.length>cfg.titleRecent)recentTitles.shift();titleCounts.set(tk,(titleCounts.get(tk)??0)+1)}
  }
 }
 return result
}
export function rankMarketBrowse(rows,{maxStars=1}={}){
 const scoreOf=r=>{
  const quality=typeof r.materialScore==='number'&&Number.isFinite(r.materialScore)&&r.materialScore>=1&&r.materialScore<=5?MARKET_SEARCH_WEIGHTS.quality*(r.materialScore-1)/4:0
  const stars=knownStars(r.stars)?2.5*Math.min(1,Math.log1p(r.stars)/Math.log1p(Math.max(1,maxStars))):0
  const risk=r.risk==='green'?1.0:r.risk==='amber'?0.2:r.risk==='red'?-2.5:0
  const usable=r.integrable==='ready'?4.0:r.integrable==='configure'?1.2:r.integrable==='native'?0.5:r.integrable==='unsupported'?-3.5:r.sourceOnly?-0.8:(r.type==='skill'||r.type==='mcp'||r.type==='dsh-plugin')?0.4:0
  const domain=Array.isArray(r.domains)&&r.domains.some(d=>d&&d!=='general')?0.6:0
  return quality+stars+risk+usable+domain
 }
 const ranked=rows.map((row,index)=>({row,index,base:scoreOf(row)})).sort((a,b)=>b.base-a.base||a.index-b.index)
 const seen=new Map()
 for(const item of ranked){
  const repo=typeof item.row.repo==='string'&&item.row.repo.trim()?item.row.repo.trim().toLowerCase():item.row.id
  const count=seen.get(repo)||0
  seen.set(repo,count+1)
  item.final=item.base-Math.min(3.5,count*1.15)
 }
 ranked.sort((a,b)=>b.final-a.final||a.index-b.index)
 return ranked.map(item=>item.row)
}
