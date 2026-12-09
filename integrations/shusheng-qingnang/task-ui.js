/* Read-only retrieval and bundled relation snapshot; no installation or execution. */
(async () => {
  'use strict';
  const uiText = source => window.QingnangLocale?.text(source) ?? source;
  const searchMessage=value=>String(value||'').split(' · ').map(uiText).join(' · ');
  const $ = id => document.getElementById(id);
  function focusControl(node) {
    if (!node?.focus || node.disabled || node.closest?.('[hidden]') || node.checkVisibility?.() === false) return false;
    node.focus();
    return document.activeElement === node;
  }
  async function retryWithFocus(button, run, destination, isCurrent) {
    const requested=document.activeElement===button;
    let moved=false;
    const onFocus=event=>{if(event.target!==button&&event.target!==document.body)moved=true;};
    if(requested)document.addEventListener('focusin',onFocus,true);
    try { await run(); }
    finally {
      if(requested)document.removeEventListener?.('focusin',onFocus,true);
      const active=document.activeElement;
      if(requested&&!moved&&isCurrent()&&(!active||active===document.body||active===button))focusControl(destination());
    }
  }
  const safe = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const notify = (status, message) => {
    document.body.dataset.taskStatus = status;
    window.parent.postMessage({type:'qingnang-task-ui', status, message}, window.location.origin);
  };
  const DEFAULT_QUERY = '检索神经肿瘤相关论文，读取摘要并追踪引用';
  const optionalText = value => value == null || typeof value === 'string';
  const recordId = value => typeof value === 'string' && value.trim().length > 0;
  function validRecord(record) {
    if (!record || typeof record !== 'object' || !recordId(record.entryId) || ![record.name,record.type,record.description].every(optionalText)) return false;
    const source=record.source;
    return source == null || (typeof source === 'object' && !Array.isArray(source) && [source.repository,source.revision].every(optionalText));
  }
  const NEIGHBOR_LIMIT = 6, CANDIDATE_STEP = 12;
  const state = { candidates:[], selected:null, visible:CANDIDATE_STEP, tab:'relations', view:'graph', neighbors:[], total:0, neighborStatus:'idle', basket:new Map(), relation:null, loading:false, expanded:new Set(), detail:null, attributes:null, attributeStatus:'idle', capabilityId:null };
  const byId = new Map();
  const snapshotIds = new Set();
  let searchVersion = 0, neighborVersion = 0, searchController = null, neighborController = null;
  let pendingHashFocus = false;
  const neighborCache = new Map();
  const attributeCache=new Map();
  let attributeVersion=0,attributeController=null;
  const ATTRIBUTE_LABELS={belongs_to:'所属分类',has_input:'输入',has_output:'输出'};
  const language=()=>window.QingnangLocale?.get()==='en'?'en':'zh';
  const displayFields=['name_zh','name_en','short_title_zh','short_title_en','description_zh','description_en','domains','disambiguated_zh','disambiguated_en'];
  function sourceName(node){const name=node.name||node.id;return name.includes(':')?name.split(':').slice(1).join(':').split('/').filter(Boolean).pop():name;}
  function shortName(node){const lang=language(),disamb=node?.['disambiguated_'+lang];if(typeof disamb==='string'&&disamb.trim())return disamb.trim();const raw=sourceName(node);return lang==='en'&&/[\u4e00-\u9fff]/.test(raw)&&typeof node.name_en==='string'&&node.name_en.trim()?node.name_en:raw;}
  function description(node){return node?.['description_'+language()]||node?.desc||'';}
  function retrievedNode(previous,record,id){const node={...previous,id,name:record.name,type:record.type,desc:record.description,repository:record.source?.repository,revision:record.source?.revision};for(const key of displayFields){delete node[key];if(Object.hasOwn(record,key))node[key]=record[key];}return node;}
  const RELATION_TYPES = new Set(['uses', 'requires', 'composes_with', 'alternative_to', 'contains']);
  function relationLabel(edge) { return edge.type; }
  function selectedCapability(){return state.attributes?.capabilities?.find(cap=>cap.id===state.capabilityId)||state.attributes?.capabilities?.[0];}
  function attributeGroups(){
    const cap=selectedCapability();if(!cap)return [];
    const io=values=>(values||[]).map(value=>value.type+(value.format?' · '+value.format:''));
    return [{type:'belongs_to',values:[cap.domain,cap.subdomain].filter(Boolean)}, {type:'has_input',values:io(cap.inputs)}, {type:'has_output',values:io(cap.outputs)}].filter(group=>group.values.length);
  }
  function attributesControls(){
    if(state.attributeStatus==='loading')return uiText('<p class="relations-caption" role="status">正在读取标准化属性…</p>');
    if(state.attributeStatus==='error')return uiText('<p class="relations-caption" role="alert">标准化属性暂不可用 <button class="attribute-retry" id="retry-attributes">重试</button></p>');
    const caps=state.attributes?.capabilities||[];
    if(!caps.length)return uiText('<p class="relations-caption">当前来源版本暂无可绑定的标准化属性</p>');
    const cap=selectedCapability();
    return (uiText("<div class=\"attribute-controls\"><span>来源声明</span>") + (caps.length>1?(uiText("<label>能力 <select id=\"attribute-capability\" aria-label=\"选择当前来源的能力\">") + (caps.map((item,index)=>`<option value="${safe(item.id)}"${item.id===cap.id?' selected':''}>${index+1} · ${safe(item.task||item.subdomain||item.id)}</option>`).join('')) + "</select></label>"):`<strong>${safe(cap.task||uiText('能力属性'))}</strong>`) + "<small>" + (safe(state.attributes.repository)) + " · " + (safe(String(state.attributes.revision||'').slice(0,12))) + "</small></div>");
  }
  async function openAttributes(id){
    const version=++attributeVersion,search=searchVersion;attributeController?.abort();
    state.attributes=null;state.capabilityId=null;
    if(!snapshotIds.has(id)){state.attributeStatus='unavailable';return;}
    const node=byId.get(id),key=JSON.stringify([id,node?.repository||node?.repo,node?.revision]);
    const apply=body=>{state.attributes=body;state.capabilityId=body.capabilities[0]?.id||null;state.attributeStatus='ready';};
    if(attributeCache.has(key)){apply(attributeCache.get(key));return;}
    state.attributeStatus='loading';const controller=new AbortController();attributeController=controller;
    try{
      const response=await fetch('/api/qingnang-creator/task/attributes?id='+encodeURIComponent(id),{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(12000)])});
      if(!response.ok)throw Error('attribute request failed');const body=await response.json();
      if(version!==attributeVersion||search!==searchVersion||state.selected!==id)return;
      const normalize=value=>String(value||'').replace(/^https?:\/\/(?:www\.)?github\.com\//i,'').replace(/\.git\/?$/,'').replace(/\/$/,'').toLowerCase();
      if(body.entryId!==id||body.source!=='bundled-standardized-attributes'||!Array.isArray(body.capabilities)||normalize(body.repository)!==normalize(node.repository||node.repo)||body.revision!==node.revision)throw Error('Attribute identity mismatch');
      apply(body);attributeCache.set(key,body);renderContent();
    }catch{if(version!==attributeVersion||search!==searchVersion||state.selected!==id)return;state.attributeStatus='error';renderContent();}
  }
  function invalidateNeighbors() { ++neighborVersion; neighborController?.abort(); neighborController=null; }
  function repoLabel(node) {
    const raw=String(node.repository||node.repo||'');
    const match=raw.match(/^(?:https?:\/\/(?:www\.)?github\.com\/)?([\w.-]+)\/[\w.-]+/i);
    return match?match[1]:uiText('来源未记录');
  }
  function displayGroupKey(node) { return ((node?.type||'')+':'+shortName(node).trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g,' ').trim()) || node.id; }
  function candidateGroups() {
    const groups=new Map();
    for(const node of state.candidates){
      const key=displayGroupKey(node);
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(node);
    }
    return [...groups.entries()].map(([key,items])=>({key,items}));
  }
  function relatedGroups(n) {
    const groups=candidateGroups(),key=displayGroupKey(n);
    const center=groups.find(group=>group.key===key)||{key,items:[]};
    if(!center.items.some(item=>item.id===n.id))center.items=[n,...center.items];
    return {center,others:groups.filter(group=>group.key!==key)};
  }
  function sourceOptions(group) {
    if(group.items.length<2)return '';
    return ("<details class=\"related-sources\"><summary>" + (safe(shortName(group.items[0]))) + " · " + (group.items.length) + uiText(" 条来源记录</summary>") + (group.items.map(item=>`<div class="related-source"><button data-pick="${safe(item.id)}" aria-pressed="${item.id===state.selected}">${safe(repoLabel(item))} · ${safe(item.type)}</button><code>${safe(item.id)}</code><small>${safe(item.repository||item.repo||uiText('来源未记录'))} · ${safe(item.revision||uiText('版本未记录'))}</small></div>`).join('')) + "</details>");
  }
  function renderCandidates() {
    const groups=candidateGroups();
    $('candidate-count').textContent=String(state.candidates.length);
    let budget=state.visible;const shown=[];
    for(const group of groups){if(budget<=0)break;budget-=group.items.length;shown.push(group);}
    $('candidate-list').innerHTML=shown.map((group,index)=>{
      const top=group.items[0], many=group.items.length>1;
      const expanded=state.expanded.has(group.key);
      const selected=group.items.some(item=>item.id===state.selected);
      const owners=[...new Set(group.items.map(repoLabel).filter(Boolean))];
      const ownerText=owners.slice(0,3).join(' · '),sourceId=`candidate-sources-${index}`;
      const sourceCount=owners.length>3?`+${owners.length-3}`:("" + (group.items.length) + uiText(" 个来源"));
      const sourceControl=many?("<button class=\"candidate-more\" data-expand=\"" + (safe(group.key)) + "\" aria-expanded=\"" + (expanded) + "\" aria-controls=\"" + (sourceId) + "\" aria-label=\"" + (expanded?uiText('收起'):uiText('展开')) + " " + (safe(shortName(top))) + uiText(" 的 ") + (group.items.length) + uiText(" 条来源记录\"><span class=\"candidate-owners\">") + (safe(ownerText)) + "</span><span class=\"candidate-source-count\">" + (safe(sourceCount)) + "</span><span class=\"candidate-source-chevron\" aria-hidden=\"true\">▾</span></button>"):`<span class="candidate-owners">${safe(ownerText)}</span>`;
      const sources=many?`<div class="source-list" id="${sourceId}"${expanded?'':' hidden'}>${expanded?group.items.map(item=>{
        const repository=String(item.repository||item.repo||repoLabel(item)||item.type).replace(/^https?:\/\/(?:www\.)?github\.com\//i,'').replace(/\/$/,'');
        return ("<div class=\"source-row\"><button data-pick=\"" + (safe(item.id)) + "\" aria-pressed=\"" + (item.id===state.selected) + "\"><span>" + (safe(repository)) + "</span><small>" + (safe(item.type)) + "" + (item.revision?' · '+safe(item.revision.slice(0,12)):'') + "</small></button><button class=\"source-add\" data-add=\"" + (safe(item.id)) + uiText("\" aria-label=\"加入 ") + (safe(repository)) + uiText(" 到研究方案\">") + (state.basket.has(item.id)?'✓':'＋') + "</button></div>");
      }).join(''):''}</div>`:'';
      return ("<article class=\"candidate " + (selected?'selected':'') + "\"><button class=\"candidate-main\" data-pick=\"" + (safe(top.id)) + "\" aria-pressed=\"" + (selected) + "\"><strong>" + (safe(shortName(top))) + "" + (many?`<span class="multi">×${group.items.length}</span>`:'') + "</strong>" + (description(top)?`<p>${safe(description(top))}</p>`:'') + "</button><button class=\"candidate-add\" data-add=\"" + (safe(top.id)) + uiText("\" aria-label=\"加入 ") + (safe(shortName(top))) + uiText(" 到研究方案\">") + (state.basket.has(top.id)?'✓':'＋') + "</button><div class=\"candidate-meta\"><span class=\"candidate-type\">" + (safe(top.type)) + "</span>" + (sourceControl) + "</div>" + (sources) + "</article>");
    }).join('')||`<p class="empty" role="${state.searchError?'alert':'status'}">${state.loading?'<span class="spinner" aria-hidden="true"></span>':safe(searchMessage(state.searchError)||uiText('没有找到匹配组件'))}</p>${state.searchError?uiText('<button class="outline" id="retry-search">重试</button>'):''}`;
    $('search-notice').textContent=searchMessage(state.searchNotice);
    $('search-notice').hidden=!state.searchNotice;
    $('load-more-candidates').hidden=shown.reduce((sum,group)=>sum+group.items.length,0)>=state.candidates.length;
  }
  function renderBasket() {
    $('plan-count').textContent=String(state.basket.size);
    $('plan-basket').innerHTML=[...state.basket.values()].map(n=>'<button data-remove="'+safe(n.id)+'" aria-label="'+safe(uiText('从方案移除 {name}').replace('{name}',shortName(n)))+'">'+safe(shortName(n))+' ×</button>').join('');
    $('add-selected').disabled=!state.selected||state.loading;
    $('add-selected').textContent=state.basket.has(state.selected)?'✓':uiText('加入');
  }
  function renderOverview(n) {
    const groups=attributeGroups();
    return ("<section class=\"overview\"><p>" + (safe(description(n))) + "</p><dl><dt>ID</dt><dd>" + (safe(n.id)) + uiText("</dd><dt>类型</dt><dd>") + (safe(n.type)) + uiText("</dd><dt>来源</dt><dd>") + (safe(n.repository||n.repo||'—')) + "</dd><dt>Revision</dt><dd>" + (safe(n.revision||'—')) + "</dd></dl><div class=\"overview-contract\">" + (attributesControls()) + "" + (groups.length?`<div class="attribute-list">${groups.map(group=>`<div><b>${uiText(ATTRIBUTE_LABELS[group.type])}</b><span>${safe(group.values.join('；'))}</span></div>`).join('')}</div>`:'') + "</div>" + (sourceOptions(relatedGroups(n).center)) + "</section>");
  }
  // Deterministic rings keep the map stable while browsing; no force simulation or new runtime dependency.
  const GRAPH_W=1000,GRAPH_H=650,CENTER={x:500,y:325},CENTER_R=68;
  const graphPos=new Map(),graphPan=new Map();
  const posKey=(root,id)=>root+'\u0001'+id;
  const edgeColors={uses:'#a7793a',requires:'#b77b34',composes_with:'#5d83a2',alternative_to:'#9a709a',contains:'#729070'};
  function repositoryKey(node){
    const raw=String(node.repository||node.repo||'').trim().replace(/\.git\/?$/,'').replace(/\/$/,'');
    const match=raw.match(/^(?:https?:\/\/(?:www\.)?github\.com\/)?([\w.-]+\/[\w.-]+)$/i);
    return match?match[1].toLowerCase():'';
  }
  const stopWords=new Set('a an the and or to of for in on with by from as is are this that it its be using use tool tools skill search query data database'.split(' '));
  function vocabulary(node){return new Set((String(node.name||'')+' '+String(node.desc||'').slice(0,1800)).toLowerCase().match(/[a-z][a-z0-9-]{2,}/g)?.filter(word=>!stopWords.has(word))||[]);}
  function sharedWords(a,b){const other=vocabulary(b);return [...vocabulary(a)].filter(word=>other.has(word)).slice(0,5);}
  function directedLabel(edge,root){return edge.to===root?'← '+edge.type:edge.type+' →';}
  function constellation(n){
    const {center,others}=relatedGroups(n),known=new Set(state.neighbors.map(row=>displayGroupKey(row.node)));
    const allCatalogue=state.neighbors.map((row,i)=>({...row,key:'c'+i,kind:'catalogue',count:1})),catalogue=allCatalogue.slice(0,NEIGHBOR_LIMIT);
    const allCandidates=others.filter(group=>!known.has(group.key)).map((group,i)=>{
      // Every line refers to this concrete source, never to an assumed equivalence across grouped implementations.
      const rootRepo=repositoryKey(n),node=group.items.find(item=>rootRepo&&repositoryKey(item)===rootRepo)||group.items[0];
      return {node,group,key:'q'+i,kind:'retrieval',count:group.items.length,relations:[],repository:rootRepo&&repositoryKey(node)===rootRepo?rootRepo:'',shared:sharedWords(n,node)};
    });
    return {center,catalogue,allCatalogue,candidates:allCandidates.slice(0,9),allCandidates,candidateTotal:allCandidates.length};
  }
  function wrapLabel(value,limit=19){
    const width=text=>Array.from(text).reduce((sum,char)=>sum+(char.charCodeAt(0)>255?1.8:1),0),lines=[];let current='';
    for(const word of String(value).replace(/[_-]+/g,' ').trim().split(/\s+/)){
      if(current&&width(current+' '+word)>limit){lines.push(current);current='';}
      if(width(word)<=limit){current=current?current+' '+word:word;continue;}
      for(const char of Array.from(word)){if(current&&width(current+char)>limit){lines.push(current);current='';}current+=char;}
    }
    if(current)lines.push(current);
    return lines.length>2?[lines[0],Array.from(lines[1]).slice(0,-1).join('')+'…']:lines;
  }
  function radius(row){return 11+Math.min(11,Math.log2(Math.max(1,row.count))*3.2);}
  function graphLayout(n,model){
    const inner=model.catalogue,outer=model.candidates,rows=[...inner,...outer];
    const root=graphPos.get(posKey(n.id,n.id))||{x:CENTER.x,y:CENTER.y};graphPos.set(posKey(n.id,n.id),root);
    for(const [items,ring]of [[inner,'inner'],[outer,'outer']])items.forEach((row,i)=>{
      const angle=-Math.PI/2+2*Math.PI*i/Math.max(items.length,1)+(ring==='inner'&&items.length>1?Math.PI/items.length:0);
      row.r=radius(row);row.ring=ring;
      row.position=graphPos.get(posKey(n.id,row.node.id))||{x:CENTER.x+Math.cos(angle)*(ring==='inner'?155:270),y:CENTER.y+Math.sin(angle)*(ring==='inner'?155:235)};
      graphPos.set(posKey(n.id,row.node.id),row.position);
    });
    return {root,rows};
  }
  function trimLine(from,to,fromR,toR){const dx=to.x-from.x,dy=to.y-from.y,length=Math.hypot(dx,dy)||1;return {x1:from.x+dx*(fromR+4)/length,y1:from.y+dy*(fromR+4)/length,x2:to.x-dx*(toR+4)/length,y2:to.y-dy*(toR+4)/length};}
  const coordinates=line=>Object.entries(line).map(([key,value])=>`${key}="${Number(value).toFixed(2)}"`).join(' ');
  function graphMarkup(n,model){
    const {root,rows}=graphLayout(n,model),pan=graphPan.get(n.id)||{x:0,y:0};graphPan.set(n.id,pan);
    const markers=Object.entries(edgeColors).map(([type,color])=>`<marker id="arrow-${type}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="${color}"/></marker>`).join('');
    const links=[];
    for(let i=0;i<model.candidates.length;i++)for(let j=i+1;j<model.candidates.length&&links.length<10;j++){
      const a=model.candidates[i],b=model.candidates[j],repo=repositoryKey(a.node);if(repo&&repo===repositoryKey(b.node))links.push({a,b});
    }
    const cross=links.map(({a,b})=>("<line class=\"constellation-cross\" data-cross-from=\"" + (a.key) + "\" data-cross-to=\"" + (b.key) + "\" data-focus-a=\"" + (a.key) + "\" data-focus-b=\"" + (b.key) + "\" " + (coordinates(trimLine(a.position,b.position,a.r,b.r))) + uiText("><title>同源关系：") + (safe(repositoryKey(a.node))) + "</title></line>")).join('');
    const wires=rows.map(row=>{
      const line=trimLine(root,row.position,CENTER_R,row.r),points=coordinates(line);
      if(!row.relations.length)return `<line class="related-wire${row.repository?' is-repository':''}" data-graph-wire="${row.key}" data-focus-a="${row.key}" ${points}/>`;
      const primary=row.relations[0],outgoing=row.relations.some(edge=>edge.from===n.id),incoming=row.relations.some(edge=>edge.to===n.id);
      return `<line class="wire ${primary.type}" data-graph-wire="${row.key}" data-focus-a="${row.key}" ${points} ${outgoing?`marker-end="url(#arrow-${primary.type})"`:''} ${incoming?`marker-start="url(#arrow-${primary.type})"`:''}/>`;
    }).join('');
    const nodes=rows.map(row=>{
      const inside=row.ring==='inner',right=row.position.x>=CENTER.x,anchor=inside?'middle':right?'start':'end',x=inside?0:(right?row.r+10:-row.r-10);
      const lines=wrapLabel(shortName(row.node),inside?18:21),firstY=inside?row.r+17:-(lines.length-1)*8+3;
      const duplicate=row.relations.length&&rows.filter(other=>other.kind==='catalogue'&&displayGroupKey(other.node)===displayGroupKey(row.node)).length>1;
      const subtitle=duplicate?row.node.repository||row.node.repo||row.node.type:row.count>1?row.count+uiText(' 条来源记录'):'';
      return `<g class="${row.kind==='catalogue'?'neighbor-node':'related-node'}" ${row.kind==='catalogue'?`data-node="${safe(row.node.id)}"`:`data-pick="${safe(row.node.id)}"`} data-graph-node="${row.key}" data-focus-a="${row.key}" data-kind="${row.kind}"${row.repository?' data-repository="true"':''} role="button" tabindex="0" aria-label="${safe(shortName(row.node))}${row.relations.length?' · '+safe(row.relations.map(edge=>directedLabel(edge,n.id)).join(' / ')):''}" transform="translate(${row.position.x} ${row.position.y})"><title>${safe(shortName(row.node))} · ${safe(row.node.repository||row.node.repo||row.node.id)}</title><circle class="graph-node-hit" r="${row.r+9}"/><circle class="graph-node-dot" r="${row.r}"${row.relations.length?` data-relation-type="${safe(row.relations[0].type)}"`:''}/>${lines.map((line,i)=>`<text class="graph-node-label" x="${x}" y="${firstY+i*16}" text-anchor="${anchor}">${safe(line)}</text>`).join('')}${subtitle?`<text class="related-count" x="${x}" y="${firstY+lines.length*16}" text-anchor="${anchor}">${safe(subtitle.length>25?subtitle.slice(0,24)+'…':subtitle)}</text>`:''}</g>`;
    }).join('');
    const centerLines=wrapLabel(shortName(n),20),centerMarkup=("<g class=\"root-node\" data-root-node=\"true\" transform=\"translate(" + (root.x) + " " + (root.y) + ")\"><title>" + (safe(shortName(n))) + "</title><circle r=\"" + (CENTER_R) + "\"/>" + (centerLines.map((line,i)=>`<text y="${-16-(centerLines.length-1)*9+i*18}" text-anchor="middle">${safe(line)}</text>`).join('')) + "<text class=\"node-sub\" y=\"24\" text-anchor=\"middle\">" + (safe(n.type)) + "</text><text class=\"related-count\" y=\"43\" text-anchor=\"middle\">" + (model.center.items.length) + uiText(" 条来源记录</text></g>"));
    const typed=[...new Set(['requires','composes_with','alternative_to',...model.catalogue.flatMap(row=>row.relations.map(edge=>edge.type))])];
    const legend=("<div class=\"graph-legend\">" + (typed.map(type=>`<span><i class="legend-arrow" data-relation-type="${safe(type)}"></i><code>${safe(type)}</code></span>`).join('')) + uiText("<span><i class=\"legend-repository\"></i>同源关系</span><span><i class=\"legend-candidate\"></i>共现关系</span></div>"));
    return ("<div class=\"graph constellation" + (model.catalogue.length?'':' related') + "\"><svg id=\"task-graph\" viewBox=\"0 0 " + (GRAPH_W) + " " + (GRAPH_H) + "\" role=\"group\" aria-label=\"" + (safe(shortName(n))) + uiText(" 的组件关系与检索候选；虚线为共现关系\"><defs>") + (markers) + "</defs><g data-viewport transform=\"translate(" + (pan.x) + " " + (pan.y) + ")\"><circle class=\"graph-halo\" cx=\"" + (CENTER.x) + "\" cy=\"" + (CENTER.y) + "\" r=\"282\"/><circle class=\"graph-ring\" cx=\"" + (CENTER.x) + "\" cy=\"" + (CENTER.y) + "\" r=\"155\"/>" + (cross) + "" + (wires) + "" + (centerMarkup) + "" + (nodes) + "</g></svg></div><div class=\"graph-footer\"><p id=\"graph-explain\" class=\"graph-explain\" role=\"status\" hidden></p>" + (legend) + "</div>" + (!rows.length?uiText('<p class="muted">暂无已记录的关联组件</p>'):'') + "");
  }
  function attachGraphHandlers(n,model){
    const svg=document.getElementById('task-graph');if(!svg||!svg.createSVGPoint)return;
    const viewport=svg.querySelector('[data-viewport]'),{root,rows}=graphLayout(n,model),byKey=new Map(rows.map(row=>[row.key,row]));
    const toSvg=event=>{const point=svg.createSVGPoint();point.x=event.clientX;point.y=event.clientY;return point.matrixTransform(svg.getScreenCTM().inverse());};
    function activate(key){
      const row=byKey.get(key);viewport.querySelectorAll('[data-focus-a]').forEach(element=>{const match=element.dataset.focusA===key||element.dataset.focusB===key;element.classList.toggle('is-dimmed',!!row&&!match);element.classList.toggle('is-active',!!row&&match);});
      const explain=$('graph-explain');explain.hidden=!row;if(!row){explain.textContent='';return;}
      const details=[shortName(row.node)];
      if(row.relations.length){details.push(row.relations.map(edge=>directedLabel(edge,n.id)).join(' / '));const quote=row.relations.find(edge=>edge.evidence?.quote||edge.evidenceQuote);if(quote)details.push(uiText('依据：')+String(quote.evidence?.quote||quote.evidenceQuote).replace(/\s+/g,' ').slice(0,180));details.push(row.relations.every(edge=>edge.runtimeVerified===true)?uiText('运行验证已记录'):uiText('目录记录 · 未经运行验证'));}
      else {details.push(row.repository?uiText('同源关系：')+row.repository:uiText('共现关系'));if(row.shared.length)details.push(uiText('共享词：')+row.shared.join(' · '));}
      explain.textContent=details.join(' · ');
    }
    svg.addEventListener('pointerover',event=>{const g=event.target.closest('[data-graph-node]');if(g)activate(g.dataset.graphNode);});
    svg.addEventListener('pointerout',event=>{const g=event.target.closest('[data-graph-node]');if(g&&!g.contains(event.relatedTarget))activate(null);});
    svg.addEventListener('pointerleave',()=>activate(null));
    svg.addEventListener('focusin',event=>{const g=event.target.closest('[data-graph-node]');if(g)activate(g.dataset.graphNode);});
    svg.addEventListener('focusout',()=>activate(null));
    let gesture=null,suppressClick=false;
    function redraw(){
      viewport.querySelector('[data-root-node]').setAttribute('transform',`translate(${root.x} ${root.y})`);
      for(const row of rows){viewport.querySelector(`[data-graph-node="${row.key}"]`).setAttribute('transform',`translate(${row.position.x} ${row.position.y})`);const wire=viewport.querySelector(`[data-graph-wire="${row.key}"]`),line=trimLine(root,row.position,CENTER_R,row.r);for(const [key,value]of Object.entries(line))wire.setAttribute(key,value);}
      viewport.querySelectorAll('[data-cross-from]').forEach(line=>{const a=byKey.get(line.dataset.crossFrom),b=byKey.get(line.dataset.crossTo);for(const [key,value]of Object.entries(trimLine(a.position,b.position,a.r,b.r)))line.setAttribute(key,value);});
    }
    svg.addEventListener('pointerdown',event=>{
      if(event.button!==0||event.pointerType==='touch')return; // Touch keeps page scrolling and native tap activation.
      const target=event.target.closest('[data-graph-node]'),center=event.target.closest('[data-root-node]'),point=toSvg(event),position=target?byKey.get(target.dataset.graphNode).position:center?root:graphPan.get(n.id);
      gesture={row:target?.dataset.graphNode,kind:target||center?'node':'pan',position,start:point,original:{...position},moved:false};suppressClick=false;svg.setPointerCapture(event.pointerId);event.preventDefault();
    });
    svg.addEventListener('pointermove',event=>{if(!gesture)return;const point=toSvg(event),dx=point.x-gesture.start.x,dy=point.y-gesture.start.y;if(Math.abs(dx)+Math.abs(dy)>4)gesture.moved=true;if(!gesture.moved)return;Object.assign(gesture.position,{x:gesture.original.x+dx,y:gesture.original.y+dy});if(gesture.kind==='pan')viewport.setAttribute('transform',`translate(${gesture.position.x} ${gesture.position.y})`);else redraw();});
    svg.addEventListener('pointerup',()=>{const finished=gesture;gesture=null;suppressClick=!!finished?.moved;if(finished&&!finished.moved&&finished.row){const row=byKey.get(finished.row);if(row.kind==='catalogue')showNodeDetail(row.node.id);else pick(row.node.id);}});
    svg.addEventListener('pointercancel',()=>{gesture=null;suppressClick=false;});
    svg.addEventListener('click',event=>{if(suppressClick){event.preventDefault();event.stopPropagation();suppressClick=false;}else{const target=event.target.closest('[data-node]');if(target)showNodeDetail(target.dataset.node);}});
    svg.addEventListener('keydown',event=>{const target=event.target.closest('[data-node]');if(target&&['Enter',' '].includes(event.key)){event.preventDefault();showNodeDetail(target.dataset.node);}});
  }

  function showNodeDetail(id) {
    const node = byId.get(id);
    if (!node) return;
    state.detail = id;
    const detail = document.getElementById('node-detail');
    if (!detail) return;
    detail.hidden = false;
    detail.innerHTML = (uiText("<button class=\"detail-close\" id=\"close-node-detail\" aria-label=\"关闭\">×</button><h3>") + (safe(shortName(node))) + "</h3>" + (description(node) ? `<p>${safe(description(node))}</p>` : '') + "<dl><dt>ID</dt><dd>" + (safe(node.id)) + "</dd><dt>Type</dt><dd>" + (safe(node.type)) + "</dd><dt>Source</dt><dd>" + (safe(node.repository || node.repo || '—')) + "</dd><dt>Revision</dt><dd>" + (safe(node.revision || '—')) + "</dd></dl><div class=\"detail-actions\"><button data-pick=\"" + (safe(node.id)) + uiText("\">设为中心</button><button data-add=\"") + (safe(node.id)) + "\">" + (state.basket.has(node.id) ? uiText('✓ 已加入') : uiText('＋ 加入方案')) + "</button></div>");
    detail.querySelector('.detail-close').onclick = () => {
      state.detail = null; detail.hidden = true;
      const origin=[...document.querySelectorAll('#task-graph [data-node]')].find(node=>node.dataset.node===id);
      if(!focusControl(origin))focusControl($('add-selected'));
    };
  }
  function renderRelations(n) {
    if(state.neighborStatus==='loading')return '<p class="empty" role="status"><span class="spinner" aria-hidden="true"></span></p>';
    if(state.neighborStatus==='error')return ("<p class=\"empty\" role=\"alert\">" + (safe(state.neighborError)) + uiText("</p><button class=\"outline\" id=\"retry-neighbors\">重试</button>"));
    const coverage=state.neighborStatus==='not-indexed'?uiText('<p class="relations-caption" role="status">该组件未收录于当前目录关系快照。</p>'):'';
    const model=constellation(n),caption=`<div class="relations-caption">${state.neighbors.length?(uiText("目录关系 ") + (state.view==='list'?model.allCatalogue.length:model.catalogue.length) + " / " + (state.total) + ""):''}${state.neighbors.length&&model.candidateTotal?' · ':''}${model.candidateTotal?(uiText("共现关系 ") + (state.view==='list'?model.candidateTotal:model.candidates.length) + " / " + (model.candidateTotal) + uiText(" 组")):''}</div>`;
    if(state.view==='graph')return coverage+caption+graphMarkup(n,model)+sourceOptions(model.center);
    const rows=[...model.allCatalogue,...model.allCandidates];
    return coverage+caption+'<div class="relation-list">'+rows.map(row=>`<article class="relation-row"><button data-pick="${safe(row.node.id)}">${safe(shortName(row.node))}</button><span class="relation-owner">${safe(row.relations.length?row.relations.map(e=>directedLabel(e,n.id)).join(' / '):row.repository?uiText('同源关系'):uiText('共现关系'))}</span></article>${row.group?sourceOptions(row.group):''}`).join('')+'</div>'+sourceOptions(model.center);
  }
  function renderContent() {
    const n=byId.get(state.selected);
    $('component-name').textContent=n?shortName(n):'';
    $('component-description').textContent=description(n);
    document.querySelectorAll('[data-tab]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.tab===state.tab)));
    document.querySelectorAll('[data-view]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.view===state.view)));
    document.querySelector('.view-switch').hidden=state.tab!=='relations';
    $('component-content').innerHTML=n?(state.tab==='overview'?renderOverview(n):renderRelations(n)):`<p class="empty">${state.loading?uiText('正在查找相关组件…'):state.searchError?uiText('检索未完成，请重试。'):uiText('没有找到匹配组件，试试更具体的任务或工具名称。')}</p>`;
    const detail=document.getElementById('node-detail');if(detail&&!state.detail)detail.hidden=true;
    if(state.tab==='relations'&&state.view==='graph'&&n){attachGraphHandlers(n,constellation(n));if(state.detail&&byId.has(state.detail))showNodeDetail(state.detail);else{const d=document.getElementById('node-detail');if(d)d.hidden=true;}}
    renderBasket();
  }
  async function openNeighbors(id) {
    if(!snapshotIds.has(id)){
      invalidateNeighbors();state.neighbors=[];state.total=0;state.truncated=false;state.neighborStatus='not-indexed';renderContent();return;
    }
    const cached=neighborCache.get(id);
    if(cached){state.selected=id;state.neighbors=cached.rows;state.total=cached.total;state.truncated=cached.truncated;state.neighborStatus='ready';renderCandidates();renderContent();return;}
    invalidateNeighbors(); const version=neighborVersion, search=searchVersion;
    const controller=new AbortController(); neighborController=controller;
    state.neighborStatus='loading';state.neighbors=[];state.total=0; renderContent();
    try {
      const response=await fetch('/api/qingnang-creator/task/neighbors?id='+encodeURIComponent(id),{signal:controller.signal});
      const body=await response.json().catch(error=>{if(!response.ok)throw Error((uiText("关联组件读取失败（HTTP ") + (response.status) + uiText("），请重试")));throw error;});
      if(version!==neighborVersion||search!==searchVersion||state.selected!==id)return;
      if(!response.ok)throw Error(`${body.error||uiText('关联组件读取失败')}（HTTP ${response.status}）`);
      if(body.entryId!==id||body.source!=='bundled-relation-snapshot'||!Array.isArray(body.neighbors)||!Number.isInteger(body.total)||body.total<0)throw Error(uiText('目录关系快照响应不匹配'));
      const unique=new Map();
      for(const row of body.neighbors){
        if(!row.node?.id||row.node.id===id||!Array.isArray(row.relations))continue;
        const relations=row.relations.filter(e=>RELATION_TYPES.has(e.type)&&((e.from===id&&e.to===row.node.id)||(e.to===id&&e.from===row.node.id)));
        if(!relations.length||unique.has(row.node.id))continue;
        // Preserve retrieval identity and descriptions; snapshot supplements missing fields only.
        const node={...row.node,...byId.get(row.node.id)};byId.set(node.id,node);unique.set(node.id,{node,relations});
      }
      state.neighbors=[...unique.values()];state.total=body.total;state.truncated=!!body.truncated;state.neighborStatus='ready';neighborCache.set(id,{rows:state.neighbors,total:state.total,truncated:state.truncated});renderContent();
    }catch(error){if(version!==neighborVersion||search!==searchVersion||state.selected!==id)return;state.neighborStatus='error';state.neighborError=error.name==='TypeError'?uiText('无法连接关联组件服务，请重试'):error.name==='TimeoutError'?uiText('关联组件读取超时，请重试'):error.name==='SyntaxError'?uiText('关联组件响应不完整，请重试'):error.message;renderContent();}
  }
  function pick(id) { if(state.loading||!byId.has(id))return;state.selected=id;state.detail=null;++attributeVersion;attributeController?.abort();state.attributes=null;state.attributeStatus='idle';state.capabilityId=null;renderCandidates();if(state.tab==='overview')openAttributes(id);openNeighbors(id); }
  function focusFromHash() {
    if(state.loading){pendingHashFocus=true;return false;}
    pendingHashFocus=false;
    const id=new URLSearchParams((window.location.hash||'').slice(1)).get('focus');
    if(!id||!byId.has(id))return false;
    pick(id);return true;
  }
  window.addEventListener?.('hashchange',focusFromHash);
  async function search(query) {
    const version=++searchVersion;searchController?.abort();invalidateNeighbors();
    ++attributeVersion;attributeController?.abort();state.attributes=null;state.attributeStatus='idle';attributeCache.clear();
    graphPos.clear();graphPan.clear();
    const controller=new AbortController();searchController=controller;
    state.loading=true;state.selected=null;state.detail=null;state.neighbors=[];state.candidates=[];state.visible=CANDIDATE_STEP;state.searchError='';state.searchNotice='';state.expanded.clear();neighborCache.clear();
    document.body.dataset.retrievalStatus='loading';
    $('task-form').setAttribute('aria-busy','true');$('search-button').innerHTML='<span class="spinner" aria-hidden="true"></span>';renderCandidates();renderContent();
    try{
      const original=String(query).trim();
      let queries=[original];
      // The directory RRF ranker matches poorly on long natural-language sentences; the planner
      // rewrites the task into short retrieval queries first. Fall back to the original text.
      try{
        const planResponse=await fetch('/api/qingnang-creator/task/plan?q='+encodeURIComponent(original),{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(8000)])});
        if(version!==searchVersion)return;
        if(planResponse.ok){const plan=await planResponse.json();const rewritten=(Array.isArray(plan.steps)?plan.steps:[]).filter(step=>step?.id!=='unresolved-task').map(step=>step&&typeof step.query==='string'?step.query.trim():'').filter(Boolean);if(rewritten.length)queries=[...new Set([original,...rewritten])].slice(0,5);}
      }catch{if(version!==searchVersion)return;}
      const records=new Map(), seen=new Set(), hits=[], failures=[], notices=new Set();
      async function retrieve(current){
        if(version!==searchVersion)return;
        const batch={hits:[],records:new Map()},ids=new Set();
        try{
          const response=await fetch('/api/qingnang-creator/task/retrieval?q='+encodeURIComponent(current)+'&limit=40',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)])});
          const body=await response.json().catch(error=>{if(!response.ok&&response.status>=500)throw Error('检索服务暂不可用，请重试');throw error;});
          if(version!==searchVersion)return;
          if(!response.ok&&body.code==='DSH_MED_CLI_UNAVAILABLE')throw Error('DSH-Med CLI 尚未就绪。请在插件配置中设置 catalogDir / ecosystemDir，指向包含 dist/dsh-med.js 的 DSH-Med 目录；安装依赖并构建后重试。组件生态的内嵌目录仍可浏览。');
          if(!response.ok&&response.status>=500)throw Error('检索服务暂不可用，请重试');
          if(!response.ok)throw Error(body.error||'检索失败');
          if(!['dsh-med-capability-rrf-v1','dsh-med-native-search-v1'].includes(body?.protocol)||!Array.isArray(body.hits)||!Array.isArray(body.records))throw Error('检索响应不完整，请重试');
          if(!optionalText(body.diagnostics?.notice))throw Error('检索响应不完整，请重试');
          batch.notice=body.diagnostics?.notice;
          for(const record of body.records){if(!validRecord(record)||batch.records.has(record.entryId))throw Error('检索响应不完整，请重试');batch.records.set(record.entryId,record);}
          for(const hit of body.hits.slice(0,40)){if(!recordId(hit?.entryId))throw Error('检索响应不完整，请重试');if(ids.has(hit.entryId))continue;if(!batch.records.has(hit.entryId)&&!byId.has(hit.entryId))throw Error('检索结果缺少组件信息，请重试');ids.add(hit.entryId);batch.hits.push(hit);}
          return batch;
        }catch(error){
          if(version!==searchVersion)return;
          return {hits:[],records:new Map(),error:error.name==='TimeoutError'?'检索超时，请重试':error.name==='SyntaxError'?'检索响应不完整，请重试':error.name==='TypeError'?'无法连接检索服务，请重试':error.message};
        }
      }
      // Two workers bound load. Store by query position so network completion
      // order cannot decide which component or source record survives.
      const batches=new Array(queries.length);let nextQuery=0;
      await Promise.all(Array.from({length:Math.min(2,queries.length)},async()=>{
        while(version===searchVersion&&nextQuery<queries.length){const slot=nextQuery++;batches[slot]=await retrieve(queries[slot]);}
      }));
      if(version!==searchVersion)return;
      // A rewritten query failing or finding nothing must not suppress the user's query.
      if(!batches.some(batch=>batch?.hits.length)&&!queries.includes(original))batches.push(await retrieve(original));
      if(version!==searchVersion)return;
      for(const batch of batches){if(batch.error)failures.push(batch.error);if(batch.notice)notices.add(batch.notice);}
      // Give every task step a place before truncating. Native rank order is
      // consumed unchanged within each batch; this is not a new score/ranker.
      const depth=Math.max(0,...batches.map(batch=>batch.hits.length));
      for(let rank=0;rank<depth&&hits.length<40;rank++)for(const batch of batches){
        if(hits.length>=40)break;
        const hit=batch.hits[rank];if(!hit||seen.has(hit.entryId))continue;
        seen.add(hit.entryId);hits.push(hit);
        if(batch.records.has(hit.entryId))records.set(hit.entryId,batch.records.get(hit.entryId));
      }
      if(!hits.length&&failures.length)throw Error(failures[0]);
      if(failures.length)notices.add('部分检索未完成，可重试');
      state.searchNotice=[...notices].join(' · ');
      state.candidates=hits.slice(0,40).map(hit=>{
        const record=records.get(hit.entryId), previous=byId.get(hit.entryId);
        if(!record&&!previous)return null;
        const node=record?retrievedNode(previous,record,hit.entryId):{...previous};
        node.score=typeof hit.score==='number'?hit.score:0;
        byId.set(node.id,node);return node;
      }).filter(Boolean);
    }catch(error){if(version!==searchVersion)return;state.searchError=error.message;}
    if(version!==searchVersion)return;
    state.loading=false;$('task-form').setAttribute('aria-busy','false');$('search-button').textContent=uiText('探索');renderCandidates();renderContent();
    if(!(pendingHashFocus&&focusFromHash())&&state.candidates[0])pick(state.candidates[0].id);
    document.body.dataset.retrievalStatus=state.searchError?'error':state.candidates.length?'ready':'empty';
    // The UI is usable even when a search fails. Keep the parent loading overlay
    // out of the way so users can edit their query or retry in this page.
    notify('ready');
  }
  function add(id){const node=byId.get(id);if(node){state.basket.set(id,node);renderBasket();renderCandidates();}}
  document.addEventListener('click',event=>{
    const pickButton=event.target.closest('[data-pick]');if(pickButton){const id=pickButton.dataset.pick,tag=pickButton.tagName;pick(id);[...document.querySelectorAll('[data-pick]')].find(button=>button.dataset.pick===id&&button.tagName===tag)?.focus();return;}
    const expandButton=event.target.closest('[data-expand]');if(expandButton){const key=expandButton.dataset.expand;if(state.expanded.has(key))state.expanded.delete(key);else state.expanded.add(key);renderCandidates();[...document.querySelectorAll('[data-expand]')].find(button=>button.dataset.expand===key)?.focus();return;}
    const addButton=event.target.closest('[data-add]');if(addButton){const id=addButton.dataset.add,candidate=!!addButton.closest('.candidate'),source=addButton.classList.contains('source-add');add(id);[...document.querySelectorAll('[data-add]')].find(button=>button.dataset.add===id&&!!button.closest('.candidate')===candidate&&button.classList.contains('source-add')===source)?.focus({preventScroll:true});return;}
    const remove=event.target.closest('[data-remove]');if(remove){
      const id=remove.dataset.remove,index=[...document.querySelectorAll('#plan-basket [data-remove]')].indexOf(remove);
      state.basket.delete(id);renderBasket();renderCandidates();
      const remaining=[...document.querySelectorAll('#plan-basket [data-remove]')];
      if(!focusControl(remaining[Math.min(Math.max(index,0),remaining.length-1)])&&![...document.querySelectorAll('[data-add]')].some(button=>button.dataset.add===id&&focusControl(button)))
        if(!focusControl($('add-selected')))focusControl($('review-plan'));
      return;
    }
    const tab=event.target.closest('[data-tab]');if(tab){state.tab=tab.dataset.tab;if(state.tab==='overview'&&state.selected&&state.attributeStatus==='idle')openAttributes(state.selected);renderContent();return;}
    const view=event.target.closest('[data-view]');if(view){state.view=view.dataset.view;renderContent();return;}
    const retryNeighbors=event.target.closest('#retry-neighbors');
    if(retryNeighbors&&state.selected){
      const id=state.selected,search=searchVersion,version=neighborVersion+1;
      retryWithFocus(retryNeighbors,()=>openNeighbors(id),()=>$('retry-neighbors')||document.querySelector('[data-tab="relations"]'),()=>searchVersion===search&&neighborVersion===version&&state.selected===id);
    }
    const retrySearch=event.target.closest('#retry-search');
    if(retrySearch){
      const version=searchVersion+1;
      retryWithFocus(retrySearch,()=>search($('task-query').value),()=>$('retry-search')||document.querySelector('.candidate-main')||$('task-query'),()=>searchVersion===version);
    }
    const retryAttributes=event.target.closest('#retry-attributes');
    if(retryAttributes&&state.selected){
      const id=state.selected,search=searchVersion,version=attributeVersion+1;
      retryWithFocus(retryAttributes,()=>{const request=openAttributes(id);renderContent();return request;},()=>$('retry-attributes')||$('attribute-capability')||document.querySelector('[data-tab="overview"]'),()=>searchVersion===search&&attributeVersion===version&&state.selected===id);
    }
  });
  document.addEventListener('change',event=>{if(event.target.id==='attribute-capability'&&state.attributes?.capabilities.some(cap=>cap.id===event.target.value)){state.capabilityId=event.target.value;renderContent();$('attribute-capability')?.focus();}});
  document.addEventListener('keydown',event=>{const target=event.target.closest('g[data-pick]');if(target&&['Enter',' '].includes(event.key)){event.preventDefault();target.dispatchEvent(new MouseEvent('click',{bubbles:true}));}});
  $('task-form').addEventListener('submit',event=>{event.preventDefault();search($('task-query').value);});
  $('task-query').addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();$('task-form').requestSubmit();}});
  $('load-more-candidates').onclick=()=>{state.visible+=CANDIDATE_STEP;renderCandidates();};
  $('add-selected').onclick=()=>add(state.selected);
  function renderPlanSummary(){$('plan-summary').innerHTML=[...state.basket.values()].map(n=>`<article><h3>${safe(shortName(n))}</h3><p>${safe(description(n))}</p><code>${safe(n.id)}</code></article>`).join('')||'<p class="empty"></p>';}
  $('review-plan').onclick=()=>{renderPlanSummary();$('plan-dialog').showModal();};
  $('close-plan').onclick=()=>$('plan-dialog').close();
  $('plan-dialog').addEventListener('close',()=>focusControl($('review-plan')));
  window.QingnangLocale?.subscribe(() => {
    const active=document.activeElement,position=active?.selectionStart,scroll=document.querySelector('.candidates-panel')?.scrollTop;
    const opened=[...document.querySelectorAll('#component-content details')].map(node=>node.open);
    const focusId=active?.id,focusAttrs=['data-pick','data-add','data-expand','data-remove','data-graph-node'].filter(key=>active?.hasAttribute(key)).map(key=>[key,active.getAttribute(key)]);
    window.QingnangLocale.applyStatic();renderCandidates();renderContent();renderBasket();if($('plan-dialog').open)renderPlanSummary();
    document.querySelectorAll('#component-content details').forEach((node,index)=>node.open=opened[index]||false);
    if(!state.loading)$('search-button').textContent=uiText('探索');
    if(scroll!==undefined)document.querySelector('.candidates-panel').scrollTop=scroll;
    const target=active?.isConnected?active:focusId?document.getElementById(focusId):focusAttrs.length?[...document.querySelectorAll('button,[data-graph-node]')].find(node=>focusAttrs.every(([key,value])=>node.getAttribute(key)===value)):null;
    if(target){target.focus({preventScroll:true});if(typeof position==='number'&&typeof target.setSelectionRange==='function')target.setSelectionRange(position,position);}
  });
  let source;
  try{
    const response=await fetch('/api/qingnang-creator/task/catalog',{headers:{Accept:'application/json'}});if(!response.ok)throw Error(`目录读取失败（HTTP ${response.status}）`);source=await response.json();
    if(!Array.isArray(source.nodes)||source.source!=='bundled-relation-snapshot')throw Error('目录关系快照响应不完整');
    source.nodes.filter(n=>n.kind==='entry').forEach(n=>{byId.set(n.id,n);snapshotIds.add(n.id);});
    $('task-boot').hidden=true;document.querySelector('.workspace').hidden=false;$('task-query').value=uiText(DEFAULT_QUERY);notify('ready');search($('task-query').value).then(()=>focusFromHash()).catch(()=>{});
  }catch(error){$('task-boot').textContent=error.message;const retry=document.createElement('button');retry.textContent=uiText('重试');retry.onclick=()=>window.location.reload();$('task-boot').append(retry);notify('error',error.message);}
})();
