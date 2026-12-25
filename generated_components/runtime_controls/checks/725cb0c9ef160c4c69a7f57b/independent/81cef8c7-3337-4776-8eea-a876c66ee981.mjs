function containsText(root, targetText) {
  const stack = [root];
  const seen = new Set();
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === 'string') {
      if (item.includes(targetText)) return true;
    } else if (item && typeof item === 'object' && !seen.has(item)) {
      seen.add(item);
      if (Array.isArray(item)) {
        for (let index = 0; index < item.length; index += 1) stack.push(item[index]);
      } else {
        for (const key of Object.keys(item)) stack.push(item[key]);
      }
    }
  }
  return false;
}

function addScopeFromValue(value, scopes) {
  if (typeof value === 'string' && value.length > 0) {
    scopes.push(value);
    return;
  }
  if (value && typeof value === 'object' && typeof value.id === 'string' && value.id.length > 0) {
    scopes.push(value.id);
  }
}

function scopesFromAgent(agent) {
  const scopes = [];
  if (!agent || typeof agent !== 'object') return scopes;
  addScopeFromValue(agent.sessionId, scopes);
  addScopeFromValue(agent.session, scopes);
  if (agent.agent && typeof agent.agent === 'object') {
    addScopeFromValue(agent.agent.sessionId, scopes);
    addScopeFromValue(agent.agent.session, scopes);
  }
  return scopes;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const store = ctx.reflect.get('medCtxMemSymbolBindingStore');
    assert.ok(store, 'medCtxMemSymbolBindingStore service must be registered');

    const scope = '__default__';
    const tag = globalThis.crypto.randomUUID();
    const symbol = '@case.rt_' + tag;
    const marker = '/artifacts/rt/' + tag + '/recon.nii';
    const previous = store.getBindings(scope);

    try {
      store.setBindings(scope, { [symbol]: marker, '@runtime.retry_count': 2 });

      const snapshot = store.getBindings(scope);
      assert.equal(snapshot[symbol], marker, 'binding snapshot should contain the registered concrete artifact path');
      snapshot[symbol] = '/mutated/snapshot';
      assert.equal(store.getBindings(scope)[symbol], marker, 'returned binding snapshot must be isolated from the store');

      const args = {
        exactBinding: symbol,
        embeddedBinding: 'pre/' + symbol + '/post',
        listBinding: [symbol],
        typedBinding: '@runtime.retry_count',
        unboundBinding: '@case.missing_' + tag,
      };
      const resolved = store.resolveArguments(scope, args);

      assert.equal(resolved.exactBinding, marker, 'exact symbol should resolve to the bound artifact path');
      assert.equal(resolved.embeddedBinding, 'pre/' + marker + '/post', 'embedded symbol should expand inside a string');
      assert.equal(resolved.listBinding[0], marker, 'symbol inside a list should resolve');
      assert.equal(resolved.typedBinding, 2, 'bound non-string value should preserve its numeric type');
      assert.equal(resolved.unboundBinding, '@case.missing_' + tag, 'unbound symbol should remain raw');
      assert.equal(args.exactBinding, symbol, 'resolveArguments must not mutate the input object');

      const withBinding = await ctx.systemPrompt.assemble({});
      assert.equal(containsText(withBinding, marker), true, 'assembled prompt context should expose the resolved binding value');
      assert.equal(containsText(withBinding, symbol), true, 'assembled prompt context should list the binding symbol');

      let rejected = false;
      try {
        store.setBindings(scope, { ['@node.' + tag]: '/invalid' });
      } catch (error) {
        rejected = true;
      }
      assert.equal(rejected, true, 'node symbol with fewer than three segments must be rejected');
      assert.equal(store.getBindings(scope)[symbol], marker, 'rejected bindings must not corrupt existing state');

      rejected = false;
      try {
        const invalidEntries = {};
        invalidEntries['@case.invalid_' + tag] = undefined;
        store.setBindings(scope, invalidEntries);
      } catch (error) {
        rejected = true;
      }
      assert.equal(rejected, true, 'non-JSON-serializable binding value must be rejected');

      rejected = false;
      try {
        store.getBindings('');
      } catch (error) {
        rejected = true;
      }
      assert.equal(rejected, true, 'empty binding scope must be rejected');

      store.clearBindings(scope);
      const withoutBinding = await ctx.systemPrompt.assemble({});
      assert.equal(containsText(withoutBinding, marker), false, 'cleared binding should no longer appear in prompt context');
    } finally {
      store.clearBindings(scope);
      if (Object.keys(previous).length > 0) store.setBindings(scope, previous);
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const store = ctx.reflect.get('medCtxMemSymbolBindingStore');
    assert.ok(store, 'medCtxMemSymbolBindingStore service must be registered');

    const tag = globalThis.crypto.randomUUID();
    const symbol = '@case.int_' + tag;
    const marker = '/artifacts/int/' + tag + '/report.json';
    const applied = [];

    const bindScope = (scope) => {
      if (typeof scope !== 'string' || scope.length === 0) return;
      if (applied.some((entry) => entry.scope === scope)) return;
      const previous = store.getBindings(scope);
      store.setBindings(scope, { [symbol]: marker });
      applied.push({ scope, previous });
    };

    bindScope('__default__');

    try {
      const result = await runTask({
        prompt: '请简要确认当前任务已经完成。',
        responses: ['完成确认'],
        before: async (agent) => {
          const scopes = scopesFromAgent(agent);
          for (const scope of scopes) bindScope(scope);
        },
      });

      assert.ok(result, 'runTask should return a result');
      assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'runTask should produce at least one request');
      assert.equal(containsText(result.requests[0].messages, marker), true, 'real agent request should expose the resolved binding marker');
      assert.equal(containsText(result.requests[0].messages, symbol), true, 'real agent request should include the binding symbol entry');
    } finally {
      for (let index = applied.length - 1; index >= 0; index -= 1) {
        const entry = applied[index];
        store.clearBindings(entry.scope);
        if (Object.keys(entry.previous).length > 0) store.setBindings(entry.scope, entry.previous);
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
