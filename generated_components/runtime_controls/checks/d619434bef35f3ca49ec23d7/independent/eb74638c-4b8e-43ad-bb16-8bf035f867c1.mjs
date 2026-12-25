export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
}
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  if (role !== 'orchestration') assert.fail('unexpected role: ' + role);
  const result = await runTask({ prompt: 'step orchestration probe', responses: ['done'] });
  assert.ok(result.requests.length >= 1);
}
