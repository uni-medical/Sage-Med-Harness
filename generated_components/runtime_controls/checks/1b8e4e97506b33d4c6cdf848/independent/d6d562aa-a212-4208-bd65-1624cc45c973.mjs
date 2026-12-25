function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function normalizeGoal(goal) {
  return goal.trim().toLowerCase().replace(/\s+/g, ' ');
}

function makeRender() {
  return (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];
}

function collectAgentMessages(agent) {
  const messages = [];
  const orig = agent.followup;
  agent.followup = function patchedFollowup(message, ...rest) {
    messages.push({ message, at: Date.now() });
    return orig.call(this, message, ...rest);
  };
  return { messages, restore: () => { agent.followup = orig; } };
}

async function getHostSessionSnapshot(ctx, sessionId) {
  return await ctx.sessionQuery.readSession(sessionId);
}

export async function runtimeCheck(ctx, assert, { role }) {
  const uid = globalThis.crypto.randomUUID();
  const key = uid.replace(/[^a-zA-Z0-9]/g, '_');
  const echoName = 'probe_echo_' + key;
  const otherName = 'probe_other_' + key;
  const dupName = 'probe_dup_' + key;
  const echoGoal = 'synthetic echo purpose ' + key;
  const otherGoal = 'synthetic other purpose ' + key;
  const render = makeRender();

  let echoCalls = 0;
  let otherCalls = 0;
  let dupCalls = 0;

  ctx.tools.register({
    name: echoName,
    description: echoGoal,
    parameters: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
    output: { schema: {}, render },
    execute: async (args) => { echoCalls += 1; return { echoed: args.token, tool: echoName }; }
  });
  ctx.tools.register({
    name: otherName,
    description: otherGoal,
    parameters: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
    output: { schema: {}, render },
    execute: async (args) => { otherCalls += 1; return { echoed: args.token, tool: otherName }; }
  });
  ctx.tools.register({
    name: dupName,
    purpose: echoGoal,
    parameters: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
    output: { schema: {}, render },
    execute: async (args) => { dupCalls += 1; return { echoed: args.token, dup: true }; }
  });

  const callTool = async (toolName, toolArgs) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(toolArgs) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'missing result for ' + toolName);
    return hit.result;
  };

  let previousSwitch = true;
  try {
    let result = await callTool('agent_tool_dispatch_control', { action: 'status' });
    assert.equal(result.isError, false, result.error?.message);
    previousSwitch = result.value.switchOn;

    // enable
    result = await callTool('agent_tool_dispatch_control', { action: 'enable' });
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.switchOn, true);

    // positive: matching multiple tools (exact purpose match ignoring case/whitespace)
    result = await callTool('agent_tool_dispatch', {
      step: { goal: '  SYNTHETIC   Echo   Purpose ' + key, arguments: { token: 'tok-' + key } }
    });
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.enabled, true);
    assert.equal(result.value.reason, 'matched');
    assert.equal(result.value.calls.length, 2);
    assert.equal(result.value.calls[0].name, echoName);
    assert.equal(result.value.calls[1].name, dupName);
    assert.equal(result.value.observations.length, 2);
    assert.equal(JSON.parse(result.value.calls[0].arguments).token, 'tok-' + key);
    assert.equal(result.value.observations[0].found, true);
    assert.equal(result.value.observations[0].result.value.echoed, 'tok-' + key);
    assert.equal(result.value.observations[1].found, true);
    assert.equal(result.value.observations[1].result.value.dup, true);
    assert.equal(echoCalls, 1);
    assert.equal(dupCalls, 1);
    assert.equal(otherCalls, 0);

    // negative: no match goal
    result = await callTool('agent_tool_dispatch', {
      step: { goal: 'nonexistent goal ' + key, arguments: { token: 'x' } }
    });
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.enabled, true);
    assert.equal(result.value.reason, 'no_match');
    assert.equal(result.value.calls.length, 0);
    assert.equal(result.value.observations.length, 0);
    assert.equal(echoCalls, 1);

    // invalid schema: missing step
    result = await callTool('agent_tool_dispatch', {});
    assert.equal(result.isError, true);

    // disable then dispatch
    result = await callTool('agent_tool_dispatch_control', { action: 'disable' });
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.switchOn, false);
    result = await callTool('agent_tool_dispatch', {
      step: { goal: echoGoal, arguments: { token: 'after-disable' } }
    });
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.enabled, false);
    assert.equal(result.value.reason, 'disabled');
    assert.equal(result.value.calls.length, 0);
    assert.equal(result.value.observations.length, 0);
    assert.equal(echoCalls, 1);
    assert.equal(dupCalls, 1);
    assert.equal(otherCalls, 0);
  } finally {
    try { await callTool('agent_tool_dispatch_control', { action: previousSwitch ? 'enable' : 'disable' }); } catch (error) { }
  }
  return;
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  const uid = globalThis.crypto.randomUUID();
  const key = uid.replace(/[^a-zA-Z0-9]/g, '_');
  const toolName = 'probe_auto_' + key;
  const goal = 'auto purpose ' + key;
  const render = makeRender();
  let autoCalls = 0;

  ctx.tools.register({
    name: toolName,
    description: goal,
    parameters: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
    output: { schema: {}, render },
    execute: async (args) => { autoCalls += 1; return { auto: args.token, tool: toolName }; }
  });

  // Observe the tool receiver. An internal tool call need not be a root turn event.
  let unrelated = 0;
  const unmatched = 'other_auto_' + key;
  ctx.tools.register({
    name: unmatched, description: 'different purpose ' + key,
    parameters: { type: 'object', properties: {} }, output: { schema: {}, render },
    execute: async () => { unrelated += 1; return {unexpected: true}; }
  });
  const seen = [];
  const stop = ctx.on('tools/result', (exec,res) => {
    if (exec.name===toolName || exec.name===unmatched) seen.push({exec,res});
  }, {global:true});
  const invoke = async (name, args) => {
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{type:'tool-call', id, name, arguments: JSON.stringify(args)}],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(item=>item.callId===id);
    assert.ok(hit);
    assert.equal(hit.result.isError,false);
    return hit.result.value;
  };
  const control = action => invoke('agent_tool_dispatch_control', {action});
  const token = 'auto-' + key;
  const stepText = JSON.stringify({goal,arguments:{token}});
  const task = () => runTask({prompt:stepText, responses:['completed']});
  const completed = result => {
    assert.ok(result.events.some(event => event.type==='turn/end' && event.data?.reason?.kind==='completed'));
    assert.ok(result.initialMessageId && typeof result.initialMessageId==='string');
    assert.ok(result.requests.length>=1);
  };
  const messages = result => result.requests.flatMap(request=>request.messages).flatMap(message=>
    Array.isArray(message.content) ? message.content.map(part=>part.text) : [message.content]
  ).filter(value=>typeof value==='string');
  const on = (await control('status')).switchOn;
  try {
    assert.equal((await control('enable')).switchOn,true);
    const result = await task();
    completed(result);
    assert.equal(autoCalls,1,'dispatch exactly once');
    assert.equal(unrelated,0);
    assert.equal(seen.length,1);
    const {exec,res}=seen[0];
    assert.equal(exec.name,toolName);
    assert.equal(exec.arguments.token,token);
    assert.equal(res.isError,false);
    assert.equal(res.value.auto,token);
    assert.equal(res.value.tool,toolName);
    const observations=messages(result).flatMap(text=>text.split('\n')).flatMap(line=>{
      try { const data=JSON.parse(line); return data.type==='agent-tool-observation' ? [data] : []; }
      catch { return []; }
    });
    assert.equal(observations.length,1,'downstream model must receive dispatch result');
    const recorded=observations[0].observations;
    assert.equal(recorded.length,1);
    assert.equal(recorded[0].toolName,toolName);
    assert.ok(recorded[0].callId);
    assert.equal(recorded[0].toolArguments.token,token);
    assert.equal(recorded[0].found,true);
    assert.equal(recorded[0].result.value.auto,token);
    assert.equal(recorded[0].result.value.tool,toolName);
    assert.equal((await control('disable')).switchOn,false);
    const baseline=await task();
    completed(baseline);
    assert.equal(autoCalls,1);
    assert.equal(unrelated,0);
    assert.equal(seen.length,1);
    assert.ok(messages(baseline).every(text=>!text.includes('agent-tool-observation')));
    const unloaded=await runBaselineTask({prompt:stepText,responses:['completed']});
    completed(unloaded);
    assert.ok(messages(unloaded).every(text=>!text.includes('agent-tool-observation')));
    assert.equal(autoCalls,1);
    assert.equal(unrelated,0);
    const direct=await invoke(toolName,{token:'explicit-'+key});
    assert.equal(direct.auto,'explicit-'+key);
    assert.equal(autoCalls,2);
    assert.equal(unrelated,0);
  } finally {
    stop();
    await control(on?'enable':'disable');
  }
}
