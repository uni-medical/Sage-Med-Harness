// LOCKED: false
const uniqueId = () => globalThis.crypto.randomUUID();

export const name = 'orchestration';
export const inject = ['agents', 'sessionQuery'];

export const STATES = ['idle', 'brifing', 'decompose', 'dispach', 'review', 'done'];

// Parse structured reviews first. Empty arrays and negated findings do not request another round.
export function reviewState(text) {
  const raw=String(text ?? '').trim();
  const value=raw.replace(/^```(?:json)?\s*/i,'').replace(/```\s*$/,'');
  let parsed;
  try { parsed=JSON.parse(value); } catch {}
  const list=v=>Array.isArray(v)?v.filter(s=>s!==null&&s!==false&&String(s).trim()):typeof v==='string'&&v.trim()?[v]:[];
  if (parsed && typeof parsed==='object' && !Array.isArray(parsed) &&
      ['gaps','claims','unsubstantiatedClaims'].some(k=>Object.hasOwn(parsed,k))) {
    return {raw,gaps:list(parsed.gaps),claims:list(parsed.unsubstantiatedClaims??parsed.claims)};
  }
  const gaps=[],claims=[];
  for (const phrase of raw.split(/[.!?。！；;，\n]+/)) {
    const clause=phrase.trim();
    if(!clause || /\b(?:no|without|neither|resolved|none|free of|no longer)\b|(?:未发现|没有|不存在|已消除|均已解决)/i.test(clause))continue;
    if (/\bgaps?\b|(?:缺口|遗漏)/i.test(clause))gaps.push(clause);
    if (/\b(?:unsupported|unverified|unsubstantiated|unfounded)\s+(?:claims?|statements?|assertions?)\b|(?:未经验证|缺乏依据|缺乏证据)的?(?:断言|主张|结论)/i.test(clause))claims.push(clause);
  }
  return {raw,gaps,claims};
}

export function routedTasks(text, roles) {
  const assigned=new Map();
  let parsed;
  try {parsed=JSON.parse(String(text).replace(/^```(?:json)?\s*/i,'').replace(/```\s*$/,''));}catch {}
  const rows=Array.isArray(parsed)?parsed:parsed?.assignments;
  if(Array.isArray(rows))for(const row of rows){
    const task=row?.task ?? row?.subTask;
    if(!roles.includes(row?.role)||typeof task!=='string'||!task.trim())continue;
    const list=assigned.get(row.role)??[];
    list.push(task.trim());
    assigned.set(row.role,list);
  }
  return roles.filter(role=>!assigned.size||assigned.has(role)).map(role=>({role,subTask:assigned.get(role)?.join('\n')??'subtask-'+role}));
}

function userMessage(text) {
  return {id:uniqueId(),role:'user',content:[{type:'text',text}],source:{kind:'user'}};
}

function plain(content) {
  return Array.isArray(content)?content.filter(part=>part?.type==='text').map(part=>part.text).join('\n'):'';
}

export function apply(ctx, config = {}) {
  const cfg = {
    maxIterations:Number.isSafeInteger(config?.maxIterations)&&config.maxIterations>=0?config.maxIterations:3,
    capabilityTable:config?.capabilityTable??{},
  };
  const fallbackRoles = ['biologist', 'pharmacologist', 'clinician', 'data-scientist'];
  const sessions = new Map();
  const children = new Map();

  // Child agents have isolated history, with the route selected by the owning
  // agent for this step. No provider credentials or mutable parent state cross.
  async function runOne(role,prompt,sid) {
    const state=sessions.get(sid);
    if(!state?.selection)throw new Error('No active model selection for delegation');
    const {provider,model,reasoningEffort}=state.selection;
    const signal=state.signal;
    signal.throwIfAborted();
    const sessionId='orch-sub-'+uniqueId();
    const slot={text:'',ended:false};
    children.set(sessionId,slot);
    try {
      const handle=await ctx.agents.create({sessionId,signal,agentOptions:{provider,model,...(reasoningEffort?{reasoningEffort}:{})}});
      try {
        signal.throwIfAborted();
        const cancel=()=>handle.agent.cancel({kind:'parent'});
        signal.addEventListener('abort',cancel,{once:true});
        try {
          handle.agent.followup(userMessage(prompt));
          await handle.agent.whenIdle();
          signal.throwIfAborted();
          if(!slot.ended || !slot.text.trim())throw new Error('The delegated task did not return a complete text response for '+role);
          return slot.text;
        } finally {signal.removeEventListener('abort',cancel);}
      } finally {await handle.dispose();}
    } finally {children.delete(sessionId);}
  }

  async function runBriefingAndClarify(st,sid) {
    const values=await Promise.allSettled([
      runOne('briefing','Prepare a domain briefing for: '+st.queryText,sid),
      runOne('clarification','Ask clarifying follow-up questions for user intent if needed. User query: '+st.queryText,sid),
    ]);
    for(const item of values)if(item.status==='rejected')throw item.reason;
    st.briefing=values[0].value;
    st.clarify=values[1].value;
  }

  function capabilityRoles(table) {
    const list = [];
    if (Array.isArray(table)) {
      for (const item of table) {
        if (typeof item === 'string' && item) list.push(item);
        else if (item && typeof item === 'object') {
          const r = item.role ?? item.name;
          if (typeof r === 'string' && r) list.push(r);
        }
      }
    } else if (table && typeof table === 'object') {
      for (const key of Object.keys(table)) {
        if (key) list.push(key);
      }
    }
    return list;
  }

  function resolveRoles() {
    const configured = capabilityRoles(cfg.capabilityTable);
    const source = configured.length ? configured : fallbackRoles.slice();
    const seen = new Set();
    const out = [];
    for (const role of source) {
      const roleName = String(role).trim();
      if (!roleName || seen.has(roleName)) continue;
      seen.add(roleName);
      out.push(roleName);
    }
    return out.length ? out : fallbackRoles.slice();
  }

  function buildReviewPrompt(queryText, briefText, decomposition, results) {
    const parts = [
      'Evaluate completeness, methodology, and evidence support. Report gaps or unsubstantiated claims as JSON {gaps:[], claims:[]}.',
      'User query: ' + queryText,
      'Field briefing: ' + briefText,
      'Routing record: ' + decomposition,
      'Aggregated scientist results:',
    ];
    for (const item of results) {
      parts.push('[' + item.role + '] ' + item.result);
    }
    return parts.join('\n');
  }

  async function runInitialOrchestration(st, sid) {
    await runBriefingAndClarify(st, sid);
    const roles = resolveRoles();
    st.roles = roles;
    st.status = 'decompose';
    const decomposePrompt = [
      'Break the query into manageable sub-tasks and assign each to a scientist role from: ' + roles.join(', '),
      'User query: ' + st.queryText,
      'Field briefing: ' + st.briefing,
      'Clarified intent: ' + st.clarify,
    ].join('\n');
    const decomposition = await runOne('decompose', decomposePrompt, sid);
    st.decomposition = decomposition;
    st.route = routedTasks(decomposition,roles);
    st.status = 'dispach';
    const results = [];
    for (const {role,subTask} of st.route) {
      const prompt = [
        'Execute subtask-' + role + ' for the user query: ' + st.queryText,
        'Assignment: '+subTask,
        'Task decomposition: '+decomposition,
        'Field briefing: ' + st.briefing,
        'Clarified intent: ' + st.clarify,
      ].join('\n');
      const result = await runOne(role, prompt, sid);
      results.push({ role, result });
    }
    st.subresults = results;
    st.rounds = [{ feedback: null, results }];
    st.status = 'review';
  }

  async function runRefinementOrchestration(st, sid) {
    const latest = st.rounds.length ? st.rounds[st.rounds.length - 1].results : [];
    const feedback = st.currentReviewText || '';
    const refinedResults = [];
    for (const item of st.route) {
      const previous = latest.find((entry) => entry.role === item.role);
      const previousText = previous ? previous.result : '';
      const prompt = [
        'Execute subtask-' + item.role + ' for the user query: ' + st.queryText,
        'Assignment: '+item.subTask,
        'Reviewer feedback: ' + feedback,
        'Previous analysis: ' + previousText,
        'Refine the analysis to address the reviewer feedback.',
      ].join('\n');
      const refined = await runOne(item.role, prompt, sid);
      refinedResults.push({ role: item.role, result: refined });
    }
    st.rounds.push({ feedback, results: refinedResults });
    st.subresults = refinedResults;
    st.status = 'review';
  }

  function buildReport(st, finalReviewText) {
    const parts = [
      'Virtual Biotech Orchestration Report',
      'User query: ' + st.queryText,
      'Chief of Staff briefing: ' + st.briefing,
      'Clarified intent: ' + st.clarify,
      'Task decomposition and routing record: ' + st.decomposition,
    ];
    for (const item of st.route) {
      parts.push('Route: ' + item.role + ' -> ' + item.subTask);
    }
    for (let i = 0; i < st.rounds.length; i += 1) {
      const round = st.rounds[i];
      if (round.feedback) {
        parts.push('Scientific reviewer feedback (refinement round ' + i + '): ' + round.feedback);
      }
      for (const item of round.results) {
        parts.push('Scientist result [' + item.role + ']: ' + item.result);
      }
    }
    parts.push('Scientific review record: ' + finalReviewText);
    return parts.join('\n\n');
  }


  // Session notifications are observers. The host owns every append and
  // turns are scheduled only from the awaited stop boundary below.
  ctx.on('session/event',(session,event)=>{
    const child=children.get(session.id);
    if(child) {
      if(event.type==='assistant/message'&&!event.data?.interrupted)child.text=plain(event.data?.message?.content);
      if(event.type==='turn/end')child.ended=event.data?.reason?.kind==='completed';
    }else if(event.type==='turn/end')sessions.delete(session.id);
  },{global:true});
  ctx.on('agent/disposed',({agent})=>{sessions.delete(agent.id);},{global:true});
  ctx.on('agent/pre-step',({agent,messages,modelSelection,signal,turn},next)=>{
    if (children.has(agent.id))return next();
    let st=sessions.get(agent.id);
    if(!st || st.turn!==turn) {
      const queryText=messages.filter(m=>m.role==='user').map(m=>plain(m.content)).filter(Boolean).join('\n');
      if (!queryText)return next();
      st={turn,queryText,phase:'initial',iters:0,rounds:[],review:null,status:'idle'};
      sessions.set(agent.id,st);
    }
    st.selection=modelSelection;
    st.signal=signal;
    return next();
  },{global:true});

  // Let the host settle the original review stream and a visibly separate
  // orchestration record. Keep tool calls, provider output and accounting intact.
  ctx.on('llm/stream',async function* (options,next){
    const st=sessions.get(options.sessionId);
    if(!st || options.purpose || st.phase!=='review' || !options.messages.some(m=>m.id===st.reviewId)){
      yield* next();
      return;
    }
    let text='',index=0,hasCalls=false;
    for await(const chunk of next()){
      if(chunk.type==='block-start')index=Math.max(index,chunk.index+1);
      if(chunk.type==='block-end'){
        if(chunk.block.type==='text')text+=chunk.block.text;
        if(chunk.block.type==='tool-call')hasCalls=true;
      }
      if(!hasCalls && chunk.type==='finish' && chunk.reason.kind==='stop' && text.trim()){
        st.review=reviewState(text);
        st.decision=decideReview(st.review,{maxIterations:cfg.maxIterations,iters:st.iters});
        if(st.decision.action==='finish'){
          const note=st.review.gaps.length||st.review.claims.length?'\nUnresolved reviewer concerns remain at the iteration limit.':'';
          const record='\n\n[Orchestration record compiled from the delegated responses]\n'+buildReport(st,text)+note;
          yield {type:'block-start',index,blockType:'text'};
          yield {type:'text-delta',index,text:record};
          yield {type:'block-end',index,block:{type:'text',text:record}};
        }
      }
      yield chunk;
    }
  },{global:true});

  ctx.on('agent/turn-stopping',async({agent,signal,turn})=>{
    const st=sessions.get(agent.id);
    if(!st || st.turn!==turn || st.phase==='done' || st.phase==='busy')return;
    const initial=st.phase==='initial';
    if(!initial && !canDispatch(st))throw new Error('Cannot dispatch a follow-up outside an active routing phase');
    if(!initial && !st.decision)throw new Error('No complete review for the active routing round');
    if(!initial && st.decision.action==='finish'){
      st.phase='done';
      st.status='done';
      return;
    }
    st.phase='busy';
    st.signal=signal;
    if(initial){
      await runInitialOrchestration(st,agent.id);
    }else{
      st.iters=st.decision.iters;
      st.currentReviewText=st.review.raw;
      await runRefinementOrchestration(st,agent.id);
    }
    signal.throwIfAborted();
    const review=userMessage(buildReviewPrompt(st.queryText,st.briefing,st.decomposition,st.subresults));
    st.reviewId=review.id;
    st.review=null;
    st.decision=null;
    st.phase='review';
    agent.steer(review);
  },{global:true});

  ctx.effect(()=>()=>{sessions.clear();children.clear();});
}

export function textOf(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (err) { return raw; }
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw.events)) raw = raw.events;
  if (raw && typeof raw === 'object' && raw.type && raw.content) return textOf(raw.content);
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') return raw.text;
  if (Array.isArray(raw)) {
    const parts = [];
    for (const e of raw) {
      if (typeof e === 'string') { parts.push(e); continue; }
      const txt = textOf(e);
      if (txt) parts.push(txt);
    }
    return parts.join('\n');
  }
  return JSON.stringify(raw);
}

export function decideReview(review, options = {}) {
  const maxIterations = options?.maxIterations ?? 3;
  const iters = options?.iters ?? 0;
  const gaps = Array.isArray(review?.gaps) ? review.gaps : [];
  const claims = Array.isArray(review?.claims) ? review.claims : [];
  const blocked = gaps.length > 0 || claims.length > 0;
  if (blocked && iters < maxIterations) {
    return { action: 're-dispatch', iters: iters + 1 };
  }
  return { action: 'finish', iters };
}

export function canDispatch(state) {
  return Boolean(state) && (state.status === 'decompose' || state.status === 'dispach' || state.status === 'review');
}
