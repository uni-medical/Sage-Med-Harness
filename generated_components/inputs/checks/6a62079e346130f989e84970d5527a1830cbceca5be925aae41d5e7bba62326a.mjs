// LOCKED: false
const name = "long-term-identity-drift-detection";
const expectedDigest = "418c48de275499046ad76f673847c7a5b51b61bf730da300142d1cf4d858c90c";

async function instructions(ctx, assert) {
  const loaded = await ctx.skills.get(name, {});
  assert.ok(loaded && loaded.name === name && typeof loaded.content === 'string', 'expected the reviewed Skill');
  const bytes = new TextEncoder().encode(loaded.content.trim());
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  assert.equal(Array.from(hash, n => n.toString(16).padStart(2,'0')).join(''), expectedDigest, 'Skill instructions differ from reviewed draft');
  return loaded.content.trim();
}

export async function runtimeCheck(ctx, assert) {
  const listed = await ctx.skills.list({});
  assert.ok(listed.some(s => s.name === name), 'Skill not discoverable');
  await instructions(ctx, assert);
}

export async function integrationCheck(ctx, assert, {runTask}) {
  const body = await instructions(ctx, assert);
  const turn = await runTask({prompt:'Load the instructions of ' + name,
    responses:[{tool:'skill', arguments:{name}}, 'Done']});
  const call = turn.events.find(e => e.type === 'tool/call' && e.data.name === 'skill');
  assert.ok(call && call.data.callId, 'agent did not call the skill tool');
  const result = turn.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data.message;
  assert.ok(result && !result.isError && result.content.some(b => b.type === 'text' && b.text.includes(body)), 'agent did not receive the reviewed instructions');
}
