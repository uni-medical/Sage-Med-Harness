const SERVICE_NAME = 'runtimeSchemaPromptInjection';
const HEADER_MARK = 'Runtime workspace schema context';

function promptText(value, seen = new Set()) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return '';
  if (seen.has(value)) return '';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => promptText(item, seen)).join('\n');
  }
  if (typeof value === 'object') {
    return Object.keys(value).map((key) => promptText(value[key], seen)).join('\n');
  }
  return '';
}

function collectSessionIds(agent) {
  const ids = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0 && !seen.has(value)) {
      seen.add(value);
      ids.push(value);
    }
  };
  if (agent !== null && typeof agent === 'object') {
    add(agent.sessionId);
    add(agent.session);
    add(agent.id);
    if (agent.session !== null && typeof agent.session === 'object') {
      add(agent.session.id);
      add(agent.session.sessionId);
    }
    if (agent.context !== null && typeof agent.context === 'object') {
      add(agent.context.sessionId);
    }
  }
  return ids;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'runtimeSchemaPromptInjection service is not registered');
  assert.ok(typeof service.setNodeContext === 'function', 'setNodeContext service method must exist');
  assert.ok(typeof service.setSchemaInjection === 'function', 'setSchemaInjection service method must exist');
  assert.ok(typeof service.clear === 'function', 'clear service method must exist');

  const runId = globalThis.crypto.randomUUID();
  const fileId = `ws_up_${runId}.rds`;
  const xptId = `ws_ae_${runId}.xpt`;
  const columnId = `SUBJID_${runId}`;
  const typeId = `type_${runId}`;
  const xptColumnId = `AESEQ_${runId}`;
  const promptId = `Fixed node prompt ${runId}`;
  const specId = `Fixed node spec ${runId}`;
  const workspaceFiles = [
    { name: fileId, format: 'rds', columns: [{ name: columnId, type: typeId }] },
    { name: xptId, format: 'xpt', columns: [xptColumnId] },
  ];

  try {
    service.clear();
    const emptyText = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(emptyText.includes(fileId) === false, 'workspace file must not appear before node context');
    assert.ok(emptyText.includes(columnId) === false, 'workspace column must not appear before node context');

    service.setNodeContext({
      fixedPrompt: promptId,
      fixedSpec: specId,
      workspaceFiles,
      schemaInjection: true,
    });
    const onText = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(onText.includes(promptId), 'fixed prompt missing when schema injection is on');
    assert.ok(onText.includes(specId), 'fixed spec missing when schema injection is on');
    assert.ok(onText.includes(HEADER_MARK), 'schema context header missing when schema injection is on');
    assert.ok(onText.includes(`- ${fileId} (rds)`), 'rds file schema line missing when schema injection is on');
    assert.ok(onText.includes(`  - ${columnId}: ${typeId}`), 'rds column name/type missing when schema injection is on');
    assert.ok(onText.includes(`- ${xptId} (xpt)`), 'xpt file schema line missing when schema injection is on');
    assert.ok(onText.includes(`  - ${xptColumnId}`), 'xpt column name missing when schema injection is on');
    assert.ok(onText.indexOf(HEADER_MARK) > onText.indexOf(specId), 'schema context must appear after fixed spec');
    assert.ok(onText.indexOf(columnId) > onText.indexOf(HEADER_MARK), 'column details must appear after schema header');

    service.setSchemaInjection({ schemaInjection: false });
    const offText = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(offText.includes(promptId), 'fixed prompt missing when schema injection is off');
    assert.ok(offText.includes(specId), 'fixed spec missing when schema injection is off');
    assert.ok(offText.includes(fileId) === false, 'workspace file leaked when schema injection is off');
    assert.ok(offText.includes(xptId) === false, 'workspace xpt file leaked when schema injection is off');
    assert.ok(offText.includes(columnId) === false, 'workspace column leaked when schema injection is off');
    assert.ok(offText.includes(xptColumnId) === false, 'workspace xpt column leaked when schema injection is off');
    assert.ok(offText.includes(HEADER_MARK) === false, 'schema header leaked when schema injection is off');

    service.setSchemaInjection({ schemaInjection: true });
    const restoredText = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(restoredText.includes(columnId), 'schema column not restored after switching injection on');
    assert.ok(restoredText.includes(typeId), 'schema column type not restored after switching injection on');

    assert.throws(() => service.setNodeContext({
      fixedPrompt: promptId,
      fixedSpec: specId,
      workspaceFiles,
      schemaInjection: 'yes',
    }));
    assert.throws(() => service.setNodeContext({
      fixedPrompt: promptId,
      fixedSpec: specId,
      workspaceFiles: [{ name: `bad_${runId}.pdf`, format: 'pdf', columns: [] }],
      schemaInjection: true,
    }));

    const cannotRead = new Proxy([], {
      get() {
        throw new Error('workspace must not be read when schema injection is off');
      },
    });
    service.setNodeContext({
      fixedPrompt: promptId,
      fixedSpec: specId,
      workspaceFiles: cannotRead,
      schemaInjection: false,
    });
    const offProxyText = promptText(await ctx.systemPrompt.assemble({}));
    assert.ok(offProxyText.includes(promptId), 'fixed prompt missing for schema-off baseline');
    assert.ok(offProxyText.includes(specId), 'fixed spec missing for schema-off baseline');
    assert.ok(offProxyText.includes(columnId) === false, 'workspace column must not appear in schema-off baseline');
    assert.ok(offProxyText.includes(HEADER_MARK) === false, 'schema header must not appear in schema-off baseline');
  } finally {
    service.clear();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'runtimeSchemaPromptInjection service is not registered');
  assert.ok(typeof runTask === 'function', 'runTask must be provided');

  const runId = globalThis.crypto.randomUUID();
  const fileId = `real_up_${runId}.rds`;
  const columnId = `REALSUBJ_${runId}`;
  const typeId = `realtype_${runId}`;
  const promptId = `Real turn fixed prompt ${runId}`;
  const specId = `Real turn fixed spec ${runId}`;
  const workspaceFiles = [
    { name: fileId, format: 'rds', columns: [{ name: columnId, type: typeId }] },
  ];
  const usedSessionIds = [];

  const configureForAgent = (agent) => {
    const ids = collectSessionIds(agent);
    ids.push(undefined);
    for (const sid of ids) {
      const input = {
        fixedPrompt: promptId,
        fixedSpec: specId,
        workspaceFiles,
        schemaInjection: true,
      };
      if (sid !== undefined) input.sessionId = sid;
      service.setNodeContext(input);
      usedSessionIds.push(sid);
    }
  };

  try {
    service.clear();
    service.setNodeContext({
      fixedPrompt: promptId,
      fixedSpec: specId,
      workspaceFiles,
      schemaInjection: true,
    });
    usedSessionIds.push(undefined);

    const result = await runTask({
      prompt: `Confirm that the runtime schema for ${runId} is available while composing the node response.`,
      responses: ['Completed the runtime schema turn.'],
      before: (agent) => {
        configureForAgent(agent);
      },
    });

    assert.ok(result !== null && typeof result === 'object', 'runTask must return an object');
    assert.ok(Array.isArray(result.requests), 'runTask requests must be an array');
    assert.ok(result.requests.length >= 1, 'runTask must produce at least one request');
    const requestText = promptText(result.requests[0].messages);
    assert.ok(requestText.includes(promptId), 'fixed prompt missing from real agent request');
    assert.ok(requestText.includes(specId), 'fixed spec missing from real agent request');
    assert.ok(requestText.includes(HEADER_MARK), 'runtime schema context missing from real agent request');
    assert.ok(requestText.includes(fileId), 'workspace file name missing from real agent request');
    assert.ok(requestText.includes(columnId), 'workspace column name missing from real agent request');
    assert.ok(requestText.includes(typeId), 'workspace column type missing from real agent request');
  } finally {
    const cleaned = new Set();
    for (const sid of usedSessionIds) {
      if (cleaned.has(sid)) continue;
      cleaned.add(sid);
      service.clear(sid);
    }
    service.clear();
  }
}
