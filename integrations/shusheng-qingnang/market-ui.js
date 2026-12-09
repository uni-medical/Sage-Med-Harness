'use strict';const uiText=source=>globalThis.window?.QingnangLocale?.text(source)??source;const $=id=>document.getElementById(id);const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const translations={},tr=s=>domainLabels[s]?.[locale()]??(Object.hasOwn(translations,s)?uiText(translations[s]):s),locale=()=>globalThis.window?.QingnangLocale?.get()==='en'?'en':'zh',localized=(n,key)=>typeof n[key+'_'+locale()]==='string'?n[key+'_'+locale()]:'',display=n=>{const dis=localized(n,'disambiguated').trim();if(dis)return dis;const raw=String(n.displayName||n.name||n.id);return locale()==='en'&&/[\u4e00-\u9fff]/.test(raw)&&typeof n.name_en==='string'&&n.name_en.trim()?n.name_en:raw;};let selected=null;
const domainLabels={general:{zh:'通用',en:'General'},bioinformatics:{zh:'生物信息学',en:'Bioinformatics'},'clinical-medicine':{zh:'临床医学',en:'Clinical medicine'},'clinical-research':{zh:'临床研究',en:'Clinical research'},genomics:{zh:'基因组学',en:'Genomics'},'health-data':{zh:'健康数据',en:'Health data'},literature:{zh:'文献',en:'Literature'},'medical-imaging':{zh:'医学影像',en:'Medical imaging'},metabolomics:{zh:'代谢组学',en:'Metabolomics'},'molecular-biology':{zh:'分子生物学',en:'Molecular biology'},pharmacology:{zh:'药理学',en:'Pharmacology'},proteomics:{zh:'蛋白质组学',en:'Proteomics'},'public-health':{zh:'公共卫生',en:'Public health'},transcriptomics:{zh:'转录组学',en:'Transcriptomics'}};
function displayMetadataRows(n){if(!n.displayMetadata)return '';const en=locale()==='en';return '<dt>'+esc(en?'Standardized domains':'标准化领域')+'</dt><dd>'+esc(n.domains?.length?n.domains.map(tr).join(' · '):(en?'Unclassified':'未分类'))+'</dd><dt>'+esc(en?'Metadata source':'元数据来源')+'</dt><dd>'+esc(n.displayMetadata.method)+' · '+esc(n.displayMetadata.sourceHash)+'</dd>'}
/* MARKET_V4_PURE_START */
Object.assign(translations,{'deep-research':'深度调研','research':'研究','study-retrieval':'研究记录检索','trial-search':'临床试验检索','patient-trial-matching':'患者与试验匹配','clinical-trials':'临床试验','study-identifier':'研究标识符','study-details-and-results':'研究详情与结果','trial-search-criteria':'试验检索条件','clinical-trial-search-results':'临床试验检索结果','patient-information':'患者信息','eligible-trials':'符合条件的试验','clinicaltrials.gov':'ClinicalTrials.gov'});
const unique=xs=>[...new Set(xs.filter(x=>x!==null&&x!==undefined&&String(x).trim()))];
const typeName=n=>n.native?uiText('DSH 原生机制'):n.mechanism?uiText('机制插件'):({skill:'Skill',mcp:'MCP',cli:'CLI','dsh-plugin':uiText('插件')}[n.type]||n.type);
function meaningfulDescription(n){const d=String(localized(n,'description')||n.desc||'').trim();const norm=s=>String(s||'').toLowerCase().replace(/[\s_\-:/\.]+/g,'');return d&&![n.name,display(n),n.id].some(x=>norm(x)===norm(d))?d:''}
function ioText(xs){return unique((xs||[]).map(x=>[tr(x.type||''),x.format?String(x.format):''].filter(Boolean).join(' · '))).join('、')}
function capabilityHTML(c){if(!c)return uiText('<p class="capempty">暂无用途与数据记录</p>');const heading=c.task?'<h4>'+esc(tr(c.task))+'</h4>':'';const hierarchy=unique([c.domain,c.subdomain]).filter(x=>x!==c.task).map(tr).join(' / ');const input=ioText(c.inputs),output=ioText(c.outputs),db=unique(c.database||[]);return heading+(hierarchy?'<div class="hierarchy">'+esc(hierarchy)+'</div>':'')+(input||output?'<dl class="io">'+(input?uiText('<dt>输入</dt><dd>')+esc(input)+'</dd>':'')+(output?uiText('<dt>输出</dt><dd>')+esc(output)+'</dd>':'')+'</dl>':'')+(db.length?uiText('<div class="sources"><label>数据库</label><div class="pills">')+db.map(x=>'<span class="pill">'+esc(tr(x))+'</span>').join('')+'</div>':'')}
/* MARKET_V5_PURE_START */
Object.assign(translations,{'clinical-data':'临床数据','drug-discovery':'药物发现','single-cell':'单细胞','research':'研究','clinical-trials':'临床试验','academic-literature':'学术文献','electronic-health-records':'电子健康记录','health-monitoring':'健康监测','protein-structure':'蛋白质结构','molecular-docking':'分子对接','sequence-analysis':'序列分析','literature-review':'文献综述'});
const judgeDimensions=[['safety_disclosure','披露','风险披露'],['completeness','完整','完整性'],['static_executability','静态执行','静态可执行性'],['maintainability','维护','可维护性'],['cost_awareness','成本','成本意识'],['medical_relevance','医学','医学相关性']];
function cardPurpose(n){if(n.native)return uiText('DSH 固定版本的原生机制；替代关系仅在所列 Profile 条件下适用。');const d=meaningfulDescription(n);if(d)return d;const caps=n.capabilities||[],tasks=unique(caps.map(c=>c.task)).slice(0,3),domains=unique(caps.map(c=>c.domain));return tasks.length?(domains.length===1&&domains[0]!=='general'?tr(domains[0])+'：':'')+tasks.map(tr).join('、'):domains.map(tr).join('、')}
function cardKeywords(n){return n.mechanism?unique([uiText(layerDefinitions[n.mechanism]?.label||n.mechanism),...(n.domains||[]),...(n.paper?.label?[n.paper.label]:[])]):unique([...(n.capabilities||[]).map(c=>c.subdomain),...(n.domains||[])].filter(x=>typeof x==='string'&&x.trim()).map(x=>x.trim()))}
function keywordsHTML(n){const keys=cardKeywords(n);return keys.slice(0,3).map(x=>'<span class="keyword" title="'+esc(x)+'">'+esc(tr(x))+'</span>').join('')+(keys.length>3?'<span class="keywordmore" title="'+esc(keys.slice(3).join('、'))+'">+'+(keys.length-3)+'</span>':'')}
function starsHTML(n){return typeof n.stars==='number'&&Number.isSafeInteger(n.stars)&&n.stars>=0?'<span class="stars" title="'+esc(uiText('GitHub 仓库 Stars · ')+(n.popularity?.observedAt||uiText('目录快照，非实时'))+uiText('；不是质量评分'))+'">☆ '+n.stars.toLocaleString()+'</span>':''}
function materialScoreHTML(n){return typeof n.materialScore==='number'&&Number.isFinite(n.materialScore)&&n.materialScore>=1&&n.materialScore<=5?'<span class="material-score" title="'+esc(uiText('五维材料评估平均分，不代表运行效果'))+'">'+esc(uiText('材料'))+' '+n.materialScore.toFixed(1)+'/5</span>':''}
function safeWebURL(value){if(typeof value!=='string'||!/^https?:\/\//i.test(value)||/[\u0000-\u0020]/.test(value))return '';try{const u=new URL(value);return u.username||u.password?'':u.href}catch{return ''}}
function licenseBadgeHTML(n){return '<span class="license-badge" title="'+esc(n.license?.expression?uiText('来源声明的许可证，适用范围见详情'):uiText('目录未记录许可证，请查看上游许可声明'))+'">'+esc(n.license?.expression||uiText('协议未记录'))+'</span>'}
function judgeValue(value){return typeof value==='number'&&Number.isInteger(value)&&value>=1&&value<=5?value:null}
function judgeBinding(n){const j=n.quality?.judge;if(!j)return '';return j.scoredRevision&&n.revision&&j.scoredRevision===n.revision?uiText('LLM 材料评级 · Judge 记录绑定当前来源版本'):uiText('LLM 材料评级 · 来源记录，未核对当前版本')}
/* MARKET_V6_PURE_START */
function sourceLabel(n){const base=n.mechanism&&n.paper?.label?n.paper.label:n.repo||n.provider||'';return n.subcomponent&&base?base+' · '+n.subcomponent:base}
function titleHTML(n){const full=display(n),idx=full.indexOf(' · ');return idx>0&&localized(n,'disambiguated')?esc(full.slice(0,idx))+'<span class="title-qual"> · '+esc(full.slice(idx+3))+'</span>':esc(full)}
function variantBadgeHTML(n){if(!(Number.isSafeInteger(n.variantCount)&&n.variantCount>0))return '';const en=locale()==='en';return '<span class="variant-badge" title="'+esc(en?'Content-verified mirror copies exist in other repositories. Open details to switch sources.':'其他仓库收录了内容一致的镜像副本，点开详情可切换来源')+'">'+esc(en?'+'+n.variantCount+(n.variantCount===1?' mirror':' mirrors'):'另有 '+n.variantCount+' 个镜像')+'</span>'}
function statusBadgeHTML(n){if(n.native)return '<span class="native-badge">'+esc(uiText('原生机制'))+'</span>';if(n.sourceOnly)return '<span class="native-badge" title="'+esc(uiText('仅有评估资料，尚未接入可执行组件'))+'">'+esc(uiText('仅评估'))+'</span>';return ''}
function cardHTML(n){const purpose=cardPurpose(n),source=sourceLabel(n);return '<article class="card"><button class="cardmain" data-open="'+esc(n.id)+'" aria-label="'+esc(uiText('查看 ')+display(n))+'"><h3 title="'+esc(display(n))+'">'+titleHTML(n)+'</h3><div class="repo" title="'+esc(typeName(n)+' · '+source)+'">'+esc(typeName(n)+' · '+source)+'</div><p title="'+esc(purpose)+'">'+esc(purpose)+'</p></button><div class="cardkeywords">'+keywordsHTML(n)+'</div><div class="cardfoot"><div class="card-meta">'+starsHTML(n)+materialScoreHTML(n)+licenseBadgeHTML(n)+variantBadgeHTML(n)+'</div>'+riskBadgeHTML(n)+statusBadgeHTML(n)+'</div></article>'}

const layerDefinitions={
 capability:{label:'能力环境',description:'Skill 加载、MCP 接入、CLI 执行及医学原生工具',provides:'医学任务所需的工具、数据、知识和技能',split:'Preset 选择智能体能力；Profile 配置共享依赖服务'},
 orchestration:{label:'执行编排',description:'控制逻辑、工具调度、多智能体协作、停止条件、预算与失败恢复',provides:'驱动器、工具调度、子智能体与流程控制',split:'局部规则放在 Preset；Profile 装配共享驱动器与子智能体后端'},
 contextMemory:{label:'上下文与记忆',description:'指令与信息组织、上下文压缩、记忆读写、状态保存',provides:'提示词组装、压缩、记忆策略与持久化',split:'局部提示与信息策略放在 Preset；Profile 装配共享存储'},
 permissions:{label:'权限治理',description:'访问控制、授权审批、执行隔离与约束检查',provides:'检查规则、授权与隔离机制',split:'Preset 可挂局部约束；Profile 配置执行约束的共享服务'},
 evaluationFeedback:{label:'评价反馈',description:'轨迹观测、结果验证、成本统计与反馈输出',provides:'轨迹采集、检查器与反馈接口',split:'Preset 挂局部检查器；Profile 配置共享记录与遥测服务'}
};
const riskLabels={green:'暂未发现风险',amber:'需确认',red:'不建议安装',grey:'尚未评估',none:'暂无评估'};
function riskBadgeHTML(n){return Object.hasOwn(riskLabels,n.risk)?'<span class="risk-badge risk-'+n.risk+'" title="'+esc(uiText('材料评估记录，不代表运行或医学验证'))+'">'+esc((n.assessmentStatus==='historical'?(locale()==='en'?'Historical · ':'历史评估 · '):'')+uiText(riskLabels[n.risk]))+'</span>':''}
function coverageHTML(counts,active){return Object.entries(layerDefinitions).map(([key,d])=>'<button type="button" class="coverage-cell" data-layer="'+key+'" aria-pressed="'+(active===key)+'"><span>'+esc(uiText(d.label))+'</span><strong>'+(Number.isSafeInteger(counts?.[key])?counts[key].toLocaleString():'—')+'</strong><p>'+esc(uiText(d.description))+'</p></button>').join('')}
function adaptationHTML(){return Object.entries(layerDefinitions).map(([key,d])=>'<div class="adaptation-cell" data-layer="'+key+'"><h3>'+esc(uiText(d.label))+'</h3><label>'+esc(uiText('插件提供'))+'</label><p>'+esc(uiText(d.provides))+'</p><label>'+esc(uiText('Preset 与 Profile 分工'))+'</label><p>'+esc(uiText(d.split))+'</p></div>').join('')}
function mechanismHTML(n){if(!n.mechanism)return '';const d=layerDefinitions[n.mechanism],paper=safeWebURL(n.paper?.url),source=safeWebURL(n.sourceUrl);return '<section class="mechanism-summary"><div class="mechanism-heading"><span class="layer-tag">'+esc(uiText(d?.label||n.mechanism))+'</span><span class="availability">'+esc(uiText(n.native?'原生机制 · 版本待核对':n.localAvailability==='inventory-required'?'正式集合 · 待接入':'目录已收录'))+'</span></div><dl class="recordrows"><dt>'+esc(uiText('来源论文'))+'</dt><dd>'+(paper?'<a href="'+esc(paper)+'" target="_blank" rel="noopener noreferrer">'+esc(n.paper.title||n.paper.label)+' ↗</a>':esc(n.paper?.label||uiText('未记录')))+'</dd><dt>'+esc(uiText('适配方式'))+'</dt><dd>'+esc(uiText(d?.split||''))+'</dd>'+(source?'<dt>'+esc(uiText('插件源码'))+'</dt><dd><a href="'+esc(source)+'" target="_blank" rel="noopener noreferrer">'+esc(uiText('查看固定版本源码'))+' ↗</a></dd>':'')+'</dl>'+(n.install?.formalInventory?'<p class="bindingnote">'+esc(uiText(n.localAvailability==='catalogued'?'已找到对应版本的正式制品。可用 create install 安装到指定的 Profile。':'导入对应版本的正式制品后，可用 create install 安装到指定的 Profile。'))+'</p>':'')+'</section>'}
function variantsHTML(n){if(!n.sourceVariants?.length)return '';const en=locale()==='en';return '<section class="source-license source-variants"><h3>'+esc(en?'Other mirror sources':'其他镜像来源')+' <small>'+n.sourceVariants.length+'</small></h3><div class="related-list">'+n.sourceVariants.map(v=>'<div class="related-row variant-row"><button data-open="'+esc(v.id)+'">'+esc(v.repo||v.id)+(v.subcomponent?' · '+esc(v.subcomponent):'')+'</button><span class="variant-meta">'+[starsHTML(v),materialScoreHTML(v),riskBadgeHTML(v)].filter(Boolean).join(' ')+'</span></div>').join('')+'</div><p class="bindingnote">'+esc(en?'Content-verified mirror copies from other repositories. Select any source to view its details.':'其他仓库中内容一致的镜像副本，点击可切换查看对应来源详情。')+'</p></section>'}
function relationsHTML(n){if(!n.relations?.length)return '';const labels={requires:['依赖','被依赖'],'declared-use':['调用','被调用'],'data-flow':['输出数据给','接收数据自'],precedes:['先于','后于'],'shared-input':['共享输入','共享输入'],wrapper:['封装','被封装'],composes_with:['协作','协作'],contains:['包含','属于'],alternative_to:['可替换为','可替代']};return '<section class="source-license related-components"><h3>'+esc(uiText('关联组件'))+' <small>'+n.relations.length+'</small></h3><div class="related-list">'+n.relations.map(r=>'<div class="related-row"><span>'+esc(uiText(labels[r.type]?.[r.direction==='in'?1:0]||r.type))+'</span><button data-open="'+esc(r.otherId)+'">'+esc(display(r))+'</button>'+(r.condition?'<p>'+esc(r.condition)+'</p>':'')+'</div>').join('')+'</div><p class="bindingnote">'+esc(uiText('来源声明的组合与替代关系，接入前仍需核对实际配置。'))+'</p></section>'}

/** Pure user-card rendering. Text is data, never markup. */
const qualityAxes=[['safety_disclosure','风险披露'],['completeness','文档完备'],['static_executability','接口一致'],['maintainability','可维护性'],['cost','成本透明']];
function currentCard(n){const c=n.userCard,b=c?.binding,k=b?.current;return c&&c.classification==='current'&&b?.verified===true&&k?.entryId===n.id&&k.repo===n.repo&&k.revision===n.revision?c:null}
function assessmentCard(n){const current=currentCard(n);if(current)return current;const c=n.userCard,b=c?.binding,k=b?.current;return c?.classification==='historical'&&b?.verified===false&&c.provenance?.source==='public-market-snapshot'&&k?.entryId===n.id&&k.repo===n.repo&&k.revision===n.revision?c:null}
function assessmentNoticeHTML(n){const c=assessmentCard(n);if(!c)return '';const en=locale()==='en';const message=c.classification==='historical'?(en?'Historical assessment · Current version not verified':'历史评估 · 当前版本未核验'):c.binding.verificationScope==='published-source'?(en?'Source version checked':'来源版本已核对'):'';return message?'<p class="bindingnote assessment-status">'+esc(message)+'</p>':''}
function assessmentSourceRows(c){if(c?.provenance?.source!=='public-market-snapshot')return '';const en=locale()==='en';return '<dt>'+esc(en?'Evaluated source revision':'评估来源版本')+'</dt><dd>'+esc(c.binding.source.revision||(en?'Not recorded':'未记录'))+'</dd><dt>'+esc(en?'Version verification scope':'版本核对范围')+'</dt><dd>'+esc(c.binding.verificationScope)+'</dd><dt>'+esc(en?'Assessment use':'评估使用范围')+'</dt><dd>'+esc(c.classification==='historical'?(en?'Excluded from current material-score ranking':'不计入当前材料评分排序'):(en?'Published-source version checked; the complete artifact hash was not recomputed':'核对已发布源码版本；未重算完整制品哈希'))+'</dd>'}
function reviewStatus(c){return c?.review?.valid===false?uiText('<p class="bindingnote review-status">含未通过证据核对的说法</p>'):''}
function qualityValues(c){return qualityAxes.map(([key])=>{const xs=(Array.isArray(c?.quality)?c.quality:[]).filter(v=>v?.key===key);const q=xs.length===1?xs[0]:null;return q&&judgeValue(q.score)!==null&&(key==='cost'?['rule v4','judge'].includes(q.source):q.source==='judge')?q:null})}
function textList(xs,cls='card-notes'){return Array.isArray(xs)&&xs.length?'<ul class="'+cls+'">'+xs.map(x=>'<li>'+esc(typeof x==='string'?x:JSON.stringify(x))+'</li>').join('')+'</ul>':''}
function historicalVerificationHTML(n,c){
 const card=c?.compatibility, observation=n.quality?.installObservation, cur=n.currentVerification;
 const footer=c?.provenance?.cardFooter;
 if(!cur&&!card?.label&&!observation&&!footer?.length)return '';
 const en=locale()==='en';
 const stateMap={installed:en?'Passed':'已通过',configure:en?'Configuration required':'需配置',failed:en?'Failed':'失败',passed:en?'Passed':'通过','not-applicable':en?'N/A':'不适用',unverified:en?'Unverified':'未验证'};
 const fmt=v=>typeof v==='string'&&Object.hasOwn(stateMap,v)?stateMap[v]:v;
 const curRows=cur?[
  [en?'Catalog status':'系统层状态',cur.trust==='formal'?(en?'Formal':'Formal（官方正式）'):cur.trust==='candidate'?(en?'Candidate':'Candidate（官方候选）'):null],
  [en?'Latest QA':'最新验收',fmt(cur.qaStatus)],
  [en?'Installation':'安装',fmt(cur.installation)],
  [en?'Startup':'启动',fmt(cur.startup)],
  [en?'Tested platforms':'已测平台',cur.testedPlatforms?.length?cur.testedPlatforms.join(', '):null],
  [en?'Checked at':'验收时间',typeof cur.observedAt==='string'?cur.observedAt.slice(0,10):null]
 ].filter(([,v])=>typeof v==='string'&&v.trim()):[];
 const curBlock=curRows.length?'<details class="technical" open><summary>'+esc(en?'Current verification':'当前验收记录')+'</summary><dl class="recordrows">'+curRows.map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+esc(v)+'</dd>').join('')+'</dl></details>':'';
 const rows=[
  [en?'Card snapshot':'旧卡片快照',card?.label],
  [en?'Observed at':'观察时间',observation?.observedAt],
  [en?'Environment':'环境',observation?.environment??card?.environment],
  [en?'Verification mode':'验证方式',observation?.verificationMode],
  [en?'Installation':'安装',observation?.installation],
  [en?'Startup':'启动',observation?.startup]
 ].filter(([,v])=>typeof v==='string'&&v.trim());
 const histBlock=rows.length||footer?.length?'<details class="technical"><summary>'+esc(en?'Historical snapshot (archive)':'历史快照（旧审计卡）')+'</summary><dl class="recordrows">'+rows.map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+esc(v)+'</dd>').join('')+'</dl>'+textList(footer)+'</details>':'';
 return curBlock+histBlock;
}
function preflightHTML(n){
 if(n.sourceOnly||n.native||n.nativeEntryId===null)return '';
 return '<section class="source-license"><button type="button" class="outline" id="market-preflight">'+esc(locale()==='en'?'Check current setup':'核对当前接入')+'</button><p class="bindingnote" id="market-preflight-result" role="status"></p><ul id="market-preflight-tools" class="card-notes" hidden></ul></section>';
}
const preflightLabels={
 checking:['正在核对安装计划…','Checking the installation plan…'],
 planned:['安装计划可准备','Installation plan ready for preparation'],
 'check-configuration':['接入前需核对运行配置','Check runtime configuration before preparation'],
 'requires-configuration':['需配置','Configuration required'],
 'requires-profile':['替换命令中的 PROFILE_NAME 后，将插件安装到指定 DSH Profile。','Replace PROFILE_NAME in the command to install the plugin into that DSH Profile.'],
 'select-mcp-tool':['此命令启动 MCP 服务。请选择要装配的工具。','This command starts an MCP server. Select the tool to add to your preset.'],
 'requires-native-adapter':['不支持当前接入','Current integration unsupported'],
 'platform-unsupported':['当前系统暂不支持（需 Linux x86-64 / WSL2）','Unsupported on this OS (requires Linux x86-64 / WSL2)'],
 unavailable:['当前接入暂无法核对','Current setup check unavailable']
};
function scopeHTML(c){return c?.binding?.normalizedScope==='component-shared'?uiText('<p class="bindingnote shared-scope">所属组件共享画像，不是逐工具测评</p>'):''}
function medicalRejectionHTML(m){if(!m?.rejected_all)return '';const reasons={subject_gate:uiText('摘录未明确写出对应对象'),quote_mismatch:uiText('摘录与原文不符或证据片段不足')};return uiText('<p class="review-status">医学相关内容未通过证据核对</p><p class="bindingnote">这不表示组件没有医学用途。</p><details class="technical"><summary>被剔除的说法</summary>')+textList((m.rejected||[]).map(item=>[item.code,item.label,reasons[item.reason]||item.reason].filter(Boolean).join(' · ')))+'</details>'}
function riskHTML(n){const c=assessmentCard(n);if(!c)return uiText('<p class="bindingnote">暂无绑定当前版本且审核有效的用户卡风险记录。</p>');const r=c.risk||{},tone=['green','amber','red','grey'].includes(r.level)?' is-'+r.level:'';return reviewStatus(c)+scopeHTML(c)+'<p class="risk-verdict'+tone+'">'+esc(Object.values(riskLabels).includes(r.verdict)?uiText(r.verdict):r.verdict||uiText('未提供风险结论'))+'</p>'+(r.subcategory?'<p>'+esc(r.subcategory)+'</p>':'')+textList(r.lines)+textList((r.threats||[]).map(t=>[t.type,...(t.sub_labels||[])].filter(Boolean).join(' · ')))+uiText('<p class="bindingnote">用户卡材料审核结论，非安全保证。</p>')}
function functionHTML(n){const c=assessmentCard(n),f=c?.function;let h='';if(f)h='<div class="function-primary">'+esc(f.primary||'')+'</div><div class="pills">'+[f.secondary,...(f.sub_labels||[])].filter(Boolean).map(x=>'<span class="pill">'+esc(x)+'</span>').join('')+'</div>';else h='<p>'+esc(meaningfulDescription(n)||uiText('暂无有效功能画像'))+'</p>';if(c?.behaviour)h+='<dl class="recordrows behaviour">'+Object.entries(c.behaviour).map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+esc(Array.isArray(v)?v.join(' · '):v)+'</dd>').join('')+'</dl>';return (f&&localized(n,'description')?'<p class="component-purpose">'+esc(meaningfulDescription(n))+'</p>':'')+h}
function radarHTML(c){const qs=qualityValues(c),complete=qs.every(Boolean),cx=155,cy=139,r=88;const point=(i,f)=>{const a=-Math.PI/2+i*2*Math.PI/5;return [(cx+Math.cos(a)*r*f).toFixed(2),(cy+Math.sin(a)*r*f).toFixed(2)]};const pts=f=>qualityAxes.map((_,i)=>point(i,f).join(',')).join(' ');let h='<svg class="quality-radar" viewBox="0 0 310 275" role="img" aria-label="'+esc(complete?uiText('用户卡五轴，依次 ')+qs.map(q=>q.score).join('、')+uiText('，满分5'):uiText('用户卡五轴记录不完整，不绘制完整多边形'))+'">';for(let j=1;j<=5;j++)h+='<polygon class="radar-grid" points="'+pts(j/5)+'"/>';qualityAxes.forEach(([,label],i)=>{const p=point(i,1),labelP=point(i,1.34);h+='<line class="radar-grid" x1="'+cx+'" y1="'+cy+'" x2="'+p[0]+'" y2="'+p[1]+'"/><text x="'+labelP[0]+'" y="'+labelP[1]+'" text-anchor="middle">'+esc(uiText(label))+' '+(qs[i]?qs[i].score:'—')+'</text>'});if(complete)h+='<polygon class="radar-value" data-scores="'+qs.map(q=>q.score).join(',')+'" points="'+qs.map((q,i)=>point(i,q.score/5).join(',')).join(' ')+'"/>';h+='<text class="radar-scale" x="160" y="72">5</text><text class="radar-scale" x="160" y="125">1</text></svg>';return h}
function qualityDetailHTML(n,key){const c=assessmentCard(n),i=qualityAxes.findIndex(([k])=>k===key),q=qualityValues(c)[i],label=qualityAxes[i]?.[1]||uiText('质量维度');if(!q)return '<h4>'+esc(uiText(label))+uiText(' · —</h4><p>未提供有效评分与评审理由。</p>');return '<h4>'+esc(uiText(label))+' · '+q.score+' / 5</h4><p class="quality-reason">'+esc(q.reason||uiText('原记录未提供此项评审理由。'))+'</p><p class="bindingnote">'+esc(q.source==='judge'?uiText('AI 材料评审'):uiText('成本规则 · ')+q.source)+'</p>'+textList(q.drivers)+textList(q.notes)+(q.evidence?.length?uiText('<details class="technical"><summary>评审依据</summary>')+textList(q.evidence)+'</details>':'')}
function userQualityHTML(n){const c=assessmentCard(n);if(!c)return uiText('<p class="bindingnote pending-score">评分待关联</p>');const qs=qualityValues(c);return reviewStatus(c)+'<div class="quality-wrap">'+radarHTML(c)+uiText('<div class="quality-copy"><div class="quality-tabs" role="group" aria-label="质量维度">')+qualityAxes.map(([key,label],i)=>'<button type="button" data-quality-axis="'+key+'" aria-pressed="'+(i===0)+'" aria-controls="quality-detail">'+uiText(label)+' <b>'+(qs[i]?qs[i].score:'—')+'</b></button>').join('')+'</div><div id="quality-detail" aria-live="polite">'+qualityDetailHTML(n,qualityAxes[0][0])+uiText('</div></div></div><p class="bindingnote">1–5 分 · 前四项为 AI 材料评审，成本沿用独立记录；不代表运行效果。</p>')}
function licenseDetailHTML(n){const l=n.license||{},repoURL=safeWebURL(n.repositoryUrl),evidence=(Array.isArray(l.evidence)?l.evidence:[]).map(e=>{const href=safeWebURL(e?.url),label=e?.path||e?.url||'';return href?'<a href="'+esc(href)+'" target="_blank" rel="noopener noreferrer">'+esc(label)+'</a>':esc(label)}).filter(Boolean);return uiText('<section class="source-license"><h3>来源与许可</h3><dl class="recordrows"><dt>源码仓库</dt><dd>')+(repoURL?'<a href="'+esc(repoURL)+'" target="_blank" rel="noopener noreferrer">'+esc(n.repo||repoURL)+' ↗</a>':esc(n.repo||uiText('未记录')))+uiText('</dd><dt>许可证</dt><dd>')+esc(l.expression||uiText('未记录'))+(l.expression?'<small>'+esc(l.scope==='component'?uiText('组件来源声明'):l.scope==='repository'?uiText('仓库声明 · ')+(l.observedAt?.slice(0,10)||uiText('来源快照'))+uiText('；组件可能另有约定'):uiText('来源声明'))+'</small>':'')+'</dd>'+(l.rawDeclaration?.expression?uiText('<dt>原始许可记录</dt><dd>')+esc(l.rawDeclaration.expression)+'</dd>':'')+(evidence.length?uiText('<dt>许可来源</dt><dd>')+evidence.join('<br>')+'</dd>':'')+uiText('</dl><p class="bindingnote">各组件沿用上游许可，目录自身的许可证不替代组件许可；来源声明不等同于已确认可商用。</p></section>')}
const medicalTerms={'drug-information-retrieval':'药物信息检索','drug-query':'药物问题','drug-information-summary':'药物信息摘要','pharmacology':'药理学','drug-discovery':'药物发现','academic-literature':'学术文献','clinical-trials':'临床试验','database-records':'数据库记录','licensing-transaction-documents':'许可交易文件','patents':'专利','literature':'文献研究','academic-research':'学术研究','research-question':'研究问题','literature-review':'文献综述','systematic-review':'系统综述','meta-analysis':'荟萃分析','general':'通用','research':'研究','deep-research':'深度研究','text':'文本','json':'JSON','pubmed':'PubMed','arxiv':'arXiv','biorxiv':'bioRxiv','semantic-scholar':'Semantic Scholar','academic-writing':'学术写作','manuscript-writing-and-revision':'论文写作与修订','manuscript':'稿件','reviewer-comments':'审稿意见','paper-draft':'论文草稿','abstract':'摘要','revision-roadmap':'修订路线','citation-check':'引文核查','research-methodology':'研究方法','experiment-planning':'实验规划','research-problem':'研究问题','experiment-specification':'实验要求','experiment-plan':'实验方案','study-protocol':'研究方案','statistical-interpretation':'统计解释','reproducibility-validation':'可复现性验证','academic-publishing':'学术出版','paper-review':'论文评审','peer-review':'同行评审','editorial-decision':'编辑决策','reviewer-calibration':'评审校准'};
function medicalTerm(v){return '<span title="'+esc(v)+'">'+esc(Object.hasOwn(medicalTerms,v)?uiText(medicalTerms[v]):tr(v))+'</span>'}
function cleanValues(xs){return unique((Array.isArray(xs)?xs:[]).filter(x=>typeof x==='string'&&x.trim()).map(x=>x.trim()))}
function contractIO(xs){return (Array.isArray(xs)?xs:[]).filter(x=>x&&((typeof x.type==='string'&&x.type.trim())||(typeof x.format==='string'&&x.format.trim()))).map(x=>'<span class="contract-item">'+[x.type?medicalTerm(x.type):'',x.format?'<small>'+medicalTerm(x.format)+'</small>':''].filter(Boolean).join(' · ')+'</span>').join('')}
function medicalCapabilityHTML(cap){if(!cap)return '';const input=contractIO(cap.inputs),output=contractIO(cap.outputs),db=cleanValues(cap.database),scope=cleanValues([cap.domain,cap.subdomain]);return '<div class="research-contract">'+(cap.task?'<h4 class="research-task">'+medicalTerm(cap.task)+'</h4>':'')+(scope.length?'<div class="research-scope">'+scope.map(medicalTerm).join(' / ')+'</div>':'')+(input||output?'<div class="research-io">'+(input?uiText('<div><label>输入材料</label>')+input+'</div>':'')+(input&&output?'<span class="io-arrow" aria-hidden="true">→</span>':'')+(output?uiText('<div><label>输出结果</label>')+output+'</div>':'')+'</div>':'')+(db.length?uiText('<div class="research-resources"><label>目录声明资源</label><div class="pills">')+db.slice(0,6).map(x=>'<span class="pill">'+medicalTerm(x)+'</span>').join('')+'</div>'+(db.length>6?uiText('<details class="resource-more"><summary>另 ')+(db.length-6)+uiText(' 项</summary><div class="pills">')+db.slice(6).map(x=>'<span class="pill">'+medicalTerm(x)+'</span>').join('')+'</div></details>':'')+'</div>':'')+uiText('<details class="technical raw-contract"><summary>原始标准化字段</summary><pre>')+esc(JSON.stringify(cap,null,2))+'</pre></details></div>'}
function medicalHTML(n){const c=assessmentCard(n),m=c?.medical;let h=medicalRejectionHTML(m);if(m){if(m.no_medical_content&&m.none_reason)h+='<p>'+esc(m.none_reason)+'</p>';for(const [label,items]of Object.entries(m.groups||{}))h+='<div class="medical-review"><h4>'+esc(label)+'</h4>'+items.map(x=>'<p>'+esc(x.text||x.label||'')+'</p>').join('')+'</div>';if(m.audience)h+=uiText('<p class="bindingnote">面向 ')+esc(m.audience)+'</p>';if(m.author_statements?.length)h+=uiText('<details class="technical"><summary>作者自述</summary>')+textList(m.author_statements.map(x=>typeof x==='string'?x:x?.text).filter(x=>typeof x==='string'&&x.trim()))+'</details>';if(m.expert_review===true)h+=uiText('<p class="bindingnote">需专家复核</p>')}const caps=n.capabilities||[];if(caps.length)h+='<div class="medical-contracts">'+(caps.length>1?uiText('<select id="capability-select" class="capselect" aria-label="选择研究任务">')+caps.map((x,i)=>'<option value="'+i+'">'+(i+1)+' / '+caps.length+' · '+esc(Object.hasOwn(medicalTerms,x.task)?uiText(medicalTerms[x.task]):tr(x.task||x.subdomain||x.domain||x.id))+'</option>').join('')+'</select>':'')+'<div id="capability-content">'+medicalCapabilityHTML(caps[0])+'</div></div>';if(m?.undetermined)h+=uiText('<details class="technical medical-boundary"><summary>尚未明确</summary><p class="bindingnote">')+esc(m.undetermined)+'</p></details>';return h}
function detailHTML(n){const c=assessmentCard(n),medicalTitle=c?.medical?.no_medical_content===false&&(Object.keys(c.medical.groups||{}).length||c.medical.rejected_all)?uiText('医学相关内容'):uiText('用途与数据');return '<div class="modalhead"><div><h2>'+titleHTML(n)+'</h2><p>'+esc(typeName(n))+' · '+esc(sourceLabel(n))+(n.sourceOnly?uiText(' · 仅评估资料'):'')+'</p></div><div class="modalactions">'+(n.sourceOnly||n.mechanism||n.catalogOnly||n.nativeEntryId===null?'':uiText('<button class="outline" id="locate">星图 ↗</button>'))+statusBadgeHTML(n)+uiText('<button class="close" id="close" aria-label="关闭详情">×</button></div></div><div class="modalbody">')+preflightHTML(n)+assessmentNoticeHTML(n)+mechanismHTML(n)+uiText('<div class="detailgrid user-card-grid"><section class="panel risk-panel"><h3>安全风险</h3>')+riskHTML(n)+uiText('</section><section class="panel function-panel"><h3>它会做什么</h3>')+functionHTML(n)+uiText('</section><section class="panel quality-panel"><h3>质量画像</h3>')+userQualityHTML(n)+'</section><section class="panel medical-panel"><h3>'+medicalTitle+'</h3>'+medicalHTML(n)+'</section></div>'+variantsHTML(n)+relationsHTML(n)+licenseDetailHTML(n)+uiText('<details class="technical"><summary>来源身份</summary><dl><dt>目录 ID</dt><dd>')+esc(n.id)+uiText('</dd><dt>来源 Revision</dt><dd>')+esc(n.revision||uiText('未记录'))+'</dd>'+displayMetadataRows(n)+assessmentSourceRows(c)+(c?uiText('<dt>画像范围</dt><dd>')+esc(c.binding.normalizedScope)+' · '+esc(c.binding.source.unitId)+uiText('</dd><dt>Judge 模型</dt><dd>')+esc(c.provenance?.profileJudge?.model||uiText('未记录'))+uiText('</dd><dt>卡片审核模型</dt><dd>')+esc(c.review?.model||uiText('未记录'))+'</dd>':'')+'</dl></details>'+historicalVerificationHTML(n,c)+'</div>'}

const entryById=new Map();let page=0,detailRequest=0,returnFocus=null,returnScroll=0,listRequest=0,currentDetail=null;const state={q:'',type:'all',domain:'all',subdomain:'all',theme:'all',sort:'default',layer:'all',risk:'all',function:'all'};let facets=[],coverageCounts={},themeCounts={};
function captureFocus(){const node=document.activeElement;if(!node)return null;return {node,id:node.id,inDetail:!!node.closest?.('#detail'),keys:{open:node.dataset?.open,qualityAxis:node.dataset?.qualityAxis,layer:node.dataset?.layer}}}
function restoreFocus(saved){
 if(!saved)return false;
 let target=saved.node?.isConnected?saved.node:saved.id?document.getElementById(saved.id):null;
 if(!target){const scope=saved.inDetail?$('detail'):document;for(const[key,value]of Object.entries(saved.keys)){if(typeof value!=='string')continue;const attr=key.replace(/[A-Z]/g,c=>'-'+c.toLowerCase());target=[...(scope.querySelectorAll?.('[data-'+attr+']')||[])].find(node=>node.dataset[key]===value&&!!node.closest?.('#detail')===saved.inDetail);if(target)break}}
 if(!target||target.disabled)return false;
 target.focus({preventScroll:true});return true;
}
function catalogHttpError(status,kind,detail){return Object.assign(new Error('Catalog HTTP '+status),{catalogHttp:{status,kind,detail}})}
function catalogErrorText(error){const http=error.catalogHttp;if(http)return http.kind==='unreadable'?uiText('目录读取失败（HTTP ')+http.status+uiText('），请重试'):(http.detail||uiText('目录暂不可用'))+' (HTTP '+http.status+')';return error.name==='TypeError'?uiText('无法连接目录服务，请重试'):error.name==='TimeoutError'?uiText('目录读取超时，请重试'):error.name==='SyntaxError'?uiText('目录响应不完整，请重试'):error.message}
const api=async p=>{const r=await fetch('/api/qingnang-creator'+p);const d=await r.json().catch(error=>{if(!r.ok)throw catalogHttpError(r.status,'unreadable');throw error});if(!r.ok)throw catalogHttpError(r.status,'unavailable',typeof d?.error==='string'?d.error:undefined);return d};
function announce(t){$('toast').textContent=t;$('toast').classList.remove('hidden');clearTimeout(announce.timer);announce.timer=setTimeout(()=>$('toast').classList.add('hidden'),3500)}
let lastList=null,listFailure=null;
function paintFailure(){const focus=captureFocus();const {error,retry,retrying}=listFailure,box=document.createElement('div'),message=document.createElement('p'),button=document.createElement('button');box.className='empty';box.setAttribute('role','alert');message.textContent=uiText('目录加载失败：')+catalogErrorText(error);button.type='button';button.id='market-retry';button.className='outline';button.textContent=uiText('重试');button.disabled=!!retrying;button.onclick=()=>{listFailure.retrying=true;button.disabled=true;retry({navigate:true})};box.append(message,button);$('grid').replaceChildren(box);$('count').textContent='';const pager=$('pager');if(pager){pager.hidden=true;pager.innerHTML=''}document.body.dataset.marketStatus='error';restoreFocus(focus)}
function loadError(error,retry){lastList=null;listFailure={error,retry,retrying:false};paintFailure()}
function pageTokens(current,total){
 if(total<=7)return Array.from({length:total},(_,i)=>i);
 const out=[0];
 const start=Math.max(1,Math.min(current-1,total-4)),end=Math.min(total-2,Math.max(current+1,3));
 if(start>1)out.push('…');
 for(let i=start;i<=end;i++)out.push(i);
 if(end<total-2)out.push('…');
 out.push(total-1);
 return out;
}
function paintPager(data){
 const pager=$('pager'),en=locale()==='en',total=Math.max(1,data.pages);
 pager.hidden=false;
 const nums=pageTokens(page,total).map(t=>t==='…'?'<span class="pager-ellipsis" aria-hidden="true">…</span>':'<button type="button" class="pager-num'+(t===page?' is-current':'')+'" data-page="'+t+'"'+(t===page?' aria-current="page"':'')+'>'+(t+1)+'</button>').join('');
 const jump=total>1?'<form id="page-jump" class="pager-jump"><label for="page-input">'+esc(en?'Go to':'跳至')+'</label><input id="page-input" type="number" min="1" max="'+total+'" value="'+(page+1)+'" inputmode="numeric" aria-label="'+esc(en?'Go to page number':'跳转到指定页码')+'" />'+(en?'':'<span>页</span>')+'<button type="submit">'+esc(en?'Go':'跳转')+'</button></form>':'';
 pager.innerHTML='<div class="pager-nav"><button type="button" id="prev" '+(page===0?'disabled':'')+'>'+esc(en?'Previous':'上一页')+'</button><div class="pager-pages" role="navigation" aria-label="'+esc(en?'Pagination':'页码导航')+'">'+nums+'</div><button type="button" id="nextpage" '+(page===total-1?'disabled':'')+'>'+esc(en?'Next':'下一页')+'</button></div>'+jump;
 $('prev').onclick=()=>navigatePage(data.page-1);
 $('nextpage').onclick=()=>navigatePage(data.page+1);
 pager.querySelectorAll('[data-page]').forEach(btn=>btn.onclick=()=>navigatePage(Number(btn.dataset.page)));
 const form=$('page-jump');
 if(form)form.onsubmit=e=>{e.preventDefault();const raw=Number($('page-input').value);if(Number.isFinite(raw)&&raw>=1)navigatePage(Math.trunc(raw)-1)};
}
function paintList(data,{navigate=false}={}){const focus=captureFocus();listFailure=null;data.entries.forEach(n=>entryById.set(n.id,n));$('count').textContent=data.total.toLocaleString()+uiText(' 个组件');paintCoverage(data);$('grid').innerHTML=data.entries.map(cardHTML).join('')||uiText('<div class="empty">没有匹配组件</div>');paintPager(data);document.body.dataset.marketStatus='ready';const heading=document.querySelector?.('.sectionhead h2');heading?.setAttribute('tabindex','-1');heading?.setAttribute('aria-label',uiText('探索组件')+' · '+(page+1)+' / '+data.pages);if(navigate){heading?.focus({preventScroll:true});heading?.scrollIntoView?.({block:'start',behavior:'instant'})}else restoreFocus(focus)}
function navigatePage(target){const next=Math.max(0,Math.min(target,(lastList?.pages||1)-1));if(next===page)return;page=next;render({navigate:true})}
async function render(options={}){const request=++listRequest;try{const data=await api('/market/list?'+new URLSearchParams({...state,page,lang:locale()}));if(request!==listRequest)return;page=data.page;lastList=data;paintList(data,options)}catch(e){if(request!==listRequest)return;loadError(e,(retryOptions={})=>render({...options,...retryOptions}))}}
function drawDetail(n,id){
 const same=selected===id&&$('detail').open,focus=captureFocus(),previous=same&&$('capability-select')?Number($('capability-select').value):0;
 const axis=same?$('detailcontent').querySelector('[data-quality-axis][aria-pressed="true"]')?.dataset.qualityAxis:null,expanded=same?[...$('detailcontent').querySelectorAll('details')].map(node=>node.open):[],scroll=same?$('detail').scrollTop:0;
 selected=id;if(!same||currentDetail.record.revision!==n.revision)currentDetail={id,record:n};else currentDetail.record=n;const caps=n.capabilities||[];$('detailcontent').innerHTML=detailHTML(n);const title=$('detailcontent').querySelector('h2');title?.setAttribute('id','market-detail-title');title?.setAttribute('tabindex','-1');$('detail').setAttribute('aria-labelledby','market-detail-title');$('close').onclick=()=>$('detail').close();
 if($('locate'))$('locate').onclick=()=>parent.postMessage({type:'qingnang-market-ui',action:'map',id},location.origin);
 const preflight=$('market-preflight');
 if(preflight){
  const paint=()=>{
   const status=currentDetail?.preflight, list=$('market-preflight-tools'), u=currentDetail?.userStatus, en=locale()==='en';
   const baseLabel=preflightLabels[status]?.[en?1:0]||'';
   const userTag=u&&!u.stale?(u.status==='formal'?(en?' · Local: verified (formal)':' · 本机记录：已实测可用 (formal)'):(en?' · Local: failed previously (candidate)':' · 本机记录：上次未装通 (candidate)')):'';
   $('market-preflight-result').textContent=baseLabel+userTag;
   preflight.disabled=status==='checking';
   const tools=status==='select-mcp-tool'?(currentDetail.preflightTools??[]):[];
   list.replaceChildren(...tools.map(({id,listed})=>{
    const row=document.createElement('li'), label=document.createElement(listed?'button':'code');
    label.textContent=id;
    if(listed){label.type='button';label.className='outline';label.dataset.open=id}
    row.append(label);return row;
   }));
   const command=status==='requires-profile'?currentDetail.preflightCommand:null;
   if(command){
    const row=document.createElement('li'), code=document.createElement('code');
    code.textContent=command.join(' ');row.append(code);list.append(row);
    const activation=currentDetail.preflightActivation?.[locale()];
    if(typeof activation==='string'){
     const note=document.createElement('li');
     note.textContent=activation;list.append(note);
    }
   }
   list.hidden=list.children.length===0;
  };
  preflight.onclick=async()=>{
   const detail=currentDetail;
   detail.preflight='checking';detail.userStatus=null;paint();
   try{
    const result=await api('/market/preflight?id='+encodeURIComponent(id));
    detail.preflight=Object.hasOwn(preflightLabels,result.status)&&result.status!=='checking'?result.status:'unavailable';
    detail.userStatus=result.userStatus&&typeof result.userStatus==='object'?result.userStatus:null;
    detail.preflightTools=Array.isArray(result.tools)?result.tools.filter(tool=>tool&&typeof tool.id==='string'):[];
    detail.preflightCommand=Array.isArray(result.command)&&result.command.every(arg=>typeof arg==='string')?result.command:null;
    detail.preflightActivation=result.activation;
   }
   catch{detail.preflight='unavailable';detail.userStatus=null}
   if(currentDetail===detail&&$('detail').open)drawDetail(detail.record,id);
  };
  paint();
 }
 $('detailcontent').querySelectorAll('[data-quality-axis]').forEach(button=>button.onclick=()=>{const key=button.dataset.qualityAxis;$('detailcontent').querySelectorAll('[data-quality-axis]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));$('quality-detail').innerHTML=qualityDetailHTML(n,key)});
 if($('capability-select')){$('capability-select').value=String(Math.min(previous,caps.length-1));$('capability-content').innerHTML=medicalCapabilityHTML(caps[Number($('capability-select').value)]);$('capability-select').onchange=()=>{$('capability-content').innerHTML=medicalCapabilityHTML(caps[Number($('capability-select').value)])}}
 if(!$('detail').open){returnFocus=focus;returnScroll=window.scrollY;$('detail').showModal()}
 if(axis)$('detailcontent').querySelector('[data-quality-axis="'+axis+'"]')?.click();$('detailcontent').querySelectorAll('details').forEach((node,index)=>node.open=expanded[index]||false);
 if(same)restoreFocus(focus);else title?.focus({preventScroll:true});$('detail').scrollTop=scroll;
}
async function open(id){const request=++detailRequest;let n;try{n=await api('/market/entry?id='+encodeURIComponent(id)+'&lang='+encodeURIComponent(locale()))}catch(e){if(request===detailRequest)announce(catalogErrorText(e));return}if(request!==detailRequest)return;entryById.set(id,n);drawDetail(n,id)};

$('detail').addEventListener('close',()=>{detailRequest++;if(!restoreFocus(returnFocus))$('query').focus({preventScroll:true});window.scrollTo(0,returnScroll)});
$('detail').addEventListener('click',e=>{if(e.target===$('detail')){const r=$('detail').getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)$('detail').close()}});
document.addEventListener('click',e=>{const item=e.target.closest('[data-open]');if(item)open(item.dataset.open)});
function paintCoverage(data){
 const activeLayer=document.activeElement?.getAttribute?.('data-layer');
 if(data.coverage)coverageCounts=data.coverage;
 if(data.themes)themeCounts=data.themes;
 const grid=$('coverage-grid');if(grid){grid.innerHTML=coverageHTML(coverageCounts,state.layer);grid.querySelectorAll('[data-layer]').forEach(button=>button.onclick=()=>{state.layer=state.layer===button.dataset.layer?'all':button.dataset.layer;page=0;render()});if(Object.hasOwn(layerDefinitions,activeLayer))grid.querySelector('[data-layer="'+activeLayer+'"]')?.focus({preventScroll:true})}
 for(const button of document.querySelectorAll?.('[data-theme]')||[]){const key=button.dataset.theme,label=themeLabels[key];button.innerHTML=esc(uiText(label))+(key!=='all'&&Number.isSafeInteger(themeCounts[key])?' <small>'+themeCounts[key].toLocaleString()+'</small>':'');button.setAttribute('aria-pressed',String(state.theme===key))}
}
const themeLabels={all:'全部',literature:'文献与证据',omics:'组学分析',drug:'药物研究',clinical:'临床与健康',imaging:'影像与信号',research:'通用与科研工具'};
async function init(options={}){const d=await api('/market/facets');if(!Array.isArray(d.domains))throw Error(uiText('目录筛选数据不完整，请重试'));facets=d.domains;coverageCounts=d.coverage||{};themeCounts=d.themes||{};state.q=$('query').value;
 $('filters').innerHTML=uiText('<button class="filter active" data-kind="all">全部类型</button>')+['skill','mcp','cli','dsh-plugin'].map(k=>'<button class="filter" data-kind="'+k+'">'+({skill:'Skill',mcp:'MCP',cli:'CLI','dsh-plugin':uiText('插件')}[k])+'</button>').join('')+uiText('<select id="sort" aria-label="排序"><option value="default">综合排序</option><option value="stars">GitHub Stars</option><option value="quality">材料评分</option><option value="name">名称 A–Z</option></select>');
 const search=document.querySelector('.search'),wrap=document.createElement('div');wrap.className='marketsearch';search.before(wrap);wrap.append(search);
 const toggle=document.createElement('button');toggle.className='filtertoggle';toggle.textContent=uiText('筛选 ⌄');toggle.setAttribute('aria-expanded','false');wrap.append(toggle);
 const panel=document.createElement('section');panel.className='filterpanel';panel.hidden=true;wrap.after(panel);panel.append($('filters'));
 const bar=document.createElement('div');bar.className='domainbar';bar.innerHTML=uiText('<select id="domain" aria-label="领域"><option value="all">全部领域 · ')+facets.length+'</option>'+facets.map(d=>'<option value="'+esc(d.domain)+'">'+esc(tr(d.domain))+'</option>').join('')+uiText('</select><select id="subdomain" aria-label="子领域"><option value="all">全部子领域</option></select>')+'<select id="risk" aria-label="'+esc(uiText('安全风险'))+'"><option value="all">'+esc(uiText('全部风险'))+'</option>'+Object.entries(riskLabels).map(([key,label])=>'<option value="'+key+'">'+esc(uiText(label))+'</option>').join('')+'</select><select id="function" aria-label="'+esc(uiText('功能'))+'"><option value="all">'+esc(uiText('全部功能'))+'</option>'+(d.functions||[]).map(label=>'<option value="'+esc(label)+'">'+esc(label)+'</option>').join('')+'</select>';panel.append(bar);
 toggle.onclick=()=>{panel.hidden=!panel.hidden;toggle.setAttribute('aria-expanded',String(!panel.hidden))};
 const coverage=document.createElement('section');coverage.className='harness-coverage';coverage.setAttribute('aria-label',uiText('覆盖范围'));coverage.innerHTML='<p class="coverage-heading"><b>'+esc(uiText('覆盖范围'))+'</b><span>'+esc(uiText('能力环境提供医学任务所需的工具、数据、知识和技能；运行机制归并为四类，插件由论文生成。'))+'</span></p><div id="coverage-grid" class="coverage-grid"></div><details class="harness-adaptation"><summary>'+esc(uiText('查看适配方式'))+'</summary><div class="adaptation-grid">'+adaptationHTML()+'</div></details>';panel.after(coverage);
 const themes=document.createElement('div');themes.className='themebar';coverage.after(themes);themes.innerHTML=Object.entries(themeLabels).map(([k,v])=>'<button data-theme="'+k+'" aria-pressed="'+(k==='all')+'">'+esc(uiText(v))+'</button>').join('');themes.querySelectorAll('button').forEach(b=>b.onclick=()=>{state.theme=b.dataset.theme;page=0;render()});
 const heading=document.createElement('div');heading.className='pageheading';heading.innerHTML=uiText('<h1>组件生态</h1><button id="resetfilters">重置筛选</button>');wrap.before(heading);
 $('resetfilters').onclick=()=>{Object.assign(state,{q:'',type:'all',domain:'all',subdomain:'all',theme:'all',sort:'default',layer:'all',risk:'all',function:'all'});page=0;$('query').value='';for(const key of ['domain','risk','function'])$(key).value='all';$('subdomain').innerHTML=uiText('<option value="all">全部子领域</option>');$('sort').value='default';$('filters').querySelectorAll('[data-kind]').forEach(b=>b.classList.toggle('active',b.dataset.kind==='all'));render()};
 const pager=document.createElement('div');pager.id='pager';pager.className='pager';$('grid').after(pager);
 $('domain').onchange=()=>{state.domain=$('domain').value;state.subdomain='all';page=0;$('subdomain').innerHTML=uiText('<option value="all">全部子领域</option>')+(facets.find(d=>d.domain===state.domain)?.subdomains||[]).map(x=>'<option value="'+esc(x)+'">'+esc(tr(x))+'</option>').join('');render()};
 for(const key of ['subdomain','risk','function'])$(key).onchange=()=>{state[key]=$(key).value;page=0;render()};
 $('filters').querySelectorAll('[data-kind]').forEach(b=>b.onclick=()=>{state.type=b.dataset.kind;page=0;$('filters').querySelectorAll('[data-kind]').forEach(x=>x.classList.toggle('active',x===b));render()});
 $('query').placeholder=uiText('搜索组件、医学任务或数据库');let timer;$('query').oninput=()=>{state.q=$('query').value;page=0;clearTimeout(timer);timer=setTimeout(render,120)};$('sort').onchange=()=>{state.sort=$('sort').value;page=0;render()};$('clear').onclick=()=>{$('query').value='';state.q='';page=0;render()};paintCoverage(d);markControls();window.QingnangLocale?.applyStatic();await render(options)
}
// Stable authored keys, never reverse translated text or user/catalog content.
function markControls(){
 if(typeof document.querySelectorAll!=='function')return;
 const labels={'.pageheading h1':'组件生态','#resetfilters':'重置筛选','.filtertoggle':'筛选 ⌄','#clear':'清除','[data-kind="all"]':'全部类型','[data-kind="dsh-plugin"]':'插件'};
 for(const [selector,label]of Object.entries(labels)){const node=document.querySelector(selector);if(node)node.dataset.i18n=label;}
 const themes={all:'全部',literature:'文献与证据',omics:'组学分析',drug:'药物研究',clinical:'临床与健康',imaging:'影像与信号',research:'通用与科研工具'};
 for(const node of document.querySelectorAll('[data-theme]'))node.dataset.i18n=themes[node.dataset.theme];
 const sorts={default:'综合排序',quality:'材料评分',name:'名称 A–Z'};
 for(const node of document.querySelectorAll('#sort option'))if(sorts[node.value])node.dataset.i18n=sorts[node.value];
 const sort=$('sort');if(sort){sort.setAttribute('data-i18n-title','综合排序：相关性优先，Stars 与五维材料评分小幅加权。');sort.setAttribute('title',uiText('综合排序：相关性优先，Stars 与五维材料评分小幅加权。'))}
 const cover=document.querySelector('.harness-coverage');if(cover){cover.setAttribute('aria-label',uiText('覆盖范围'));const heading=cover.querySelector('.coverage-heading b'),hint=cover.querySelector('.coverage-heading span'),summary=cover.querySelector('.harness-adaptation summary'),adapt=cover.querySelector('.adaptation-grid');if(heading)heading.textContent=uiText('覆盖范围');if(hint)hint.textContent=uiText('能力环境提供医学任务所需的工具、数据、知识和技能；运行机制归并为四类，插件由论文生成。');if(summary)summary.textContent=uiText('查看适配方式');if(adapt)adapt.innerHTML=adaptationHTML()}
 for(const node of document.querySelectorAll('#risk option'))node.textContent=uiText(node.value==='all'?'全部风险':riskLabels[node.value]||node.value);
 const allFunction=document.querySelector('#function option[value="all"]');if(allFunction)allFunction.textContent=uiText('全部功能');
 for(const [selector,attr,label]of [['#query','placeholder','搜索组件、医学任务或数据库'],['#query','aria-label','搜索组件'],['#sort','aria-label','排序'],['#domain','aria-label','领域'],['#subdomain','aria-label','子领域'],['#risk','aria-label','安全风险'],['#function','aria-label','功能']]){
  const node=document.querySelector(selector);if(node)node.setAttribute('data-i18n-'+attr,label);
 }
 window.QingnangLocale?.applyStatic();
 for(const node of document.querySelectorAll('#domain option,#subdomain option'))node.textContent=node.value==='all'?uiText(node.parentElement.id==='domain'?'全部领域':'全部子领域')+(node.parentElement.id==='domain'?' · '+facets.length:''):tr(node.value);
}
window.QingnangLocale?.subscribe(()=>{
 const scroll=window.scrollY,focus=captureFocus();window.QingnangLocale.applyStatic();
 if(lastList){if(state.sort==='name')render();else paintList(lastList);}else if(listFailure){paintFailure();paintCoverage({});}
 if($('detail').open&&currentDetail?.id===selected)open(selected);
 markControls();
 restoreFocus(focus);
 window.scrollTo(0,scroll);
});
function start(options={}){init(options).catch(e=>loadError(e,start))}start();
