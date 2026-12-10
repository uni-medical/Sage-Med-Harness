// Generated helper wraps custom $bundle Agent tool registrations with:
// 1. Clinical three-valued argument hygiene: strips null/undefined ONLY on optional non-nullable object properties
//    (preserving JS default parameters), fails fast with TOOL_PRECONDITION_NULL_REQUIRED when a required non-nullable
//    parameter receives null (never fabricating "", [], or {}), and never drops array elements or shifts indices.
// 2. Zero-magic-number cancellation: propagates exec.signal cleanly without mutating globalThis.fetch or imposing
//    arbitrary wall-clock caps, enforcing a timer ONLY when the tool author explicitly declared definition.timeoutMs.
// 3. Full Cordis compatibility: preserves callable service methods (ctx.logger.info), ES6 class plugins, Config
//    exports, ctx.inject/extend/isolate child scopes, and exec.concludeTurn() WeakSet receiver identity.
export const TOOL_GUARD_MODULE = `function schemaAllowsNull(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 12) return false;
  if (schema.type === 'null' || schema.nullable === true) return true;
  if (Array.isArray(schema.type) && schema.type.includes('null')) return true;
  if (schema.const === null) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  if (Array.isArray(schema.anyOf) && schema.anyOf.some(item => schemaAllowsNull(item, depth + 1))) return true;
  if (Array.isArray(schema.oneOf) && schema.oneOf.some(item => schemaAllowsNull(item, depth + 1))) return true;
  return false;
}

function preconditionError(code, message, details = {}) {
  return Object.assign(new Error(message), {code, ...details});
}

function resolveEffectiveSchema(value, schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (!branches) return schema;
  if (Array.isArray(value) && !schema.items && !schema.prefixItems) {
    return branches.find(b => b && typeof b === 'object' && (b.type === 'array' || b.items || b.prefixItems)) ?? schema;
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && !schema.properties && !schema.required && !schema.additionalProperties) {
    return branches.find(b => b && typeof b === 'object' && (b.type === 'object' || b.properties || b.required || b.additionalProperties !== undefined)) ?? schema;
  }
  return schema;
}

export function sanitizeToolArgs(value, rawSchema, options = true) {
  const opts = typeof options === 'boolean' ? {isRoot: options, path: '$', seen: new WeakSet()} : options;
  const isRoot = opts.isRoot !== false;
  const path = opts.path ?? '$';
  const seen = opts.seen ?? new WeakSet();
  const schema = resolveEffectiveSchema(value, rawSchema);

  if (value === null || value === undefined) {
    if (isRoot) {
      const effectiveRoot = resolveEffectiveSchema({}, rawSchema);
      const rootRequired = Array.isArray(effectiveRoot?.required) ? effectiveRoot.required : [];
      if (rootRequired.length > 0 && !(value === null && schemaAllowsNull(rawSchema))) {
        throw preconditionError(
          'TOOL_PRECONDITION_NULL_REQUIRED',
          \`Required tool arguments (\${rootRequired.join(', ')}) cannot be satisfied by \${value === null ? 'null' : 'undefined'} input at \${path}.\`,
          {path, required: rootRequired},
        );
      }
      return {};
    }
    return value;
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    try {
      const tupleSchemas = Array.isArray(schema?.prefixItems) ? schema.prefixItems : null;
      const itemSchema = schema?.items && typeof schema.items === 'object' && !Array.isArray(schema.items) ? schema.items : undefined;
      const cleaned = new Array(value.length);
      for (let idx = 0; idx < value.length; idx++) {
        const item = value[idx];
        const elemSchema = tupleSchemas && idx < tupleSchemas.length ? tupleSchemas[idx] : itemSchema;
        const elemPath = \`\${path}[\${idx}]\`;
        if (item === null) {
          if (!elemSchema || schemaAllowsNull(elemSchema)) {
            cleaned[idx] = null;
            continue;
          }
          throw preconditionError(
            'TOOL_PRECONDITION_NULL_ELEMENT',
            \`Array element at \${elemPath} received null (unknown value), which violates its non-nullable item schema; never drop elements and shift clinical/array indices.\`,
            {path: elemPath, index: idx},
          );
        }
        if (item === undefined) {
          cleaned[idx] = undefined;
          continue;
        }
        cleaned[idx] = sanitizeToolArgs(item, elemSchema, {isRoot: false, path: elemPath, seen});
      }
      return cleaned;
    } finally {
      seen.delete(value);
    }
  }

  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    try {
      const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
      const props = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
      const additionalSchema = schema?.additionalProperties && typeof schema.additionalProperties === 'object'
        ? schema.additionalProperties
        : null;
      const out = {};
      for (const [key, item] of Object.entries(value)) {
        if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
        const fieldPath = \`\${path}.\${key}\`;
        const hasExplicitProp = Object.hasOwn(props, key);
        const propSchema = hasExplicitProp ? props[key] : additionalSchema;
        if (item === undefined) {
          if (required.has(key)) {
            throw preconditionError(
              'TOOL_PRECONDITION_NULL_REQUIRED',
              \`Required tool parameter "\${key}" (\${fieldPath}) is undefined.\`,
              {field: key, path: fieldPath},
            );
          }
          continue;
        }
        if (item === null) {
          if (schemaAllowsNull(propSchema)) {
            out[key] = null;
            continue;
          }
          if (required.has(key)) {
            throw preconditionError(
              'TOOL_PRECONDITION_NULL_REQUIRED',
              \`Required tool parameter "\${key}" (\${fieldPath}) received null (unknown/missing value); refusing to fabricate an empty placeholder.\`,
              {field: key, path: fieldPath},
            );
          }
          if (!hasExplicitProp && !additionalSchema && schema?.additionalProperties !== false) {
            out[key] = null;
          }
          // Optional non-nullable declared property with null -> omit key so JS defaults apply cleanly.
          continue;
        }
        out[key] = sanitizeToolArgs(item, propSchema, {isRoot: false, path: fieldPath, seen});
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  return value;
}

function bindPreservingProperties(fn, thisArg) {
  const fnProto = Object.getPrototypeOf(fn);
  if (Object.keys(fn).length > 0 || (fnProto && fnProto !== Function.prototype)) {
    return new Proxy(fn, {
      apply(target, currentThis, args) {
        return Reflect.apply(target, currentThis === undefined ? thisArg : currentThis, args);
      },
    });
  }
  return fn.bind(thisArg);
}

function wrapExecWithSignal(exec, combinedSignal) {
  if (!exec || typeof exec !== 'object') return {signal: combinedSignal};
  if (exec.signal === combinedSignal) return exec;
  return new Proxy(exec, {
    get(target, prop) {
      if (prop === 'signal') return combinedSignal;
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

function normalizeRenderedBlocks(rendered, fallbackResult) {
  if (Array.isArray(rendered)) return rendered;
  if (typeof rendered === 'string') return [{type: 'text', text: rendered}];
  if (rendered && typeof rendered === 'object') {
    if (typeof rendered.type === 'string') return [rendered];
    return [{type: 'text', text: JSON.stringify(rendered)}];
  }
  return [{type: 'text', text: typeof fallbackResult === 'string' ? fallbackResult : JSON.stringify(fallbackResult ?? null)}];
}

const DSH_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const DSH_ANNOTATIONS = new Set(['description', 'title', 'default', 'examples']);
const OBJECT_KEYS = new Set(['properties', 'required', 'additionalProperties']);
const ARRAY_KEYS = new Set(['items', 'minItems', 'maxItems', 'uniqueItems', 'prefixItems']);
const STRING_KEYS = new Set(['minLength', 'maxLength', 'pattern', 'format']);
const NUMBER_KEYS = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']);

function scalarValueMatchesType(type, value) {
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'null') return value === null;
  return false;
}

function normalizeDshSchema(raw, mode = 'parameters', seen = new WeakSet()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  if (seen.has(raw)) return raw;
  seen.add(raw);
  try {
    const out = {};
    for (const [k, v] of Object.entries(raw)) out[k] = v;

    // 1. Normalize nullable: true into type array / oneOf with {type:'null'}
    const isNullable = out.nullable === true;
    if (Object.hasOwn(out, 'nullable')) delete out.nullable;

    // 2. Convert anyOf -> oneOf (DSH subset uses oneOf)
    if (Array.isArray(out.anyOf) && !Array.isArray(out.oneOf)) {
      const branches = out.anyOf;
      delete out.anyOf;
      if (branches.length === 1 && branches[0] && typeof branches[0] === 'object') {
        const single = normalizeDshSchema(branches[0], mode, seen);
        const merged = { ...single };
        for (const k of DSH_ANNOTATIONS) if (Object.hasOwn(out, k) && !Object.hasOwn(merged, k)) merged[k] = out[k];
        if (isNullable) return normalizeDshSchema({ ...merged, nullable: true }, mode, seen);
        return merged;
      }
      if (branches.length >= 2) {
        out.oneOf = branches;
      }
    }

    // 3. Handle oneOf (+ nullable)
    if (Array.isArray(out.oneOf)) {
      let branches = out.oneOf.map(b => normalizeDshSchema(b, mode, seen));
      if (isNullable && !branches.some(b => b && typeof b === 'object' && b.type === 'null')) {
        branches = [...branches, { type: 'null' }];
      }
      // Deduplicate bare scalar branches (e.g. repeated {type:'null'} or integer subsumed by bare number)
      const hasBareNumber = branches.some(b => b && typeof b === 'object' && b.type === 'number' && Object.keys(b).every(k => k === 'type' || DSH_ANNOTATIONS.has(k)));
      const seenBare = new Set();
      branches = branches.filter(b => {
        if (!b || typeof b !== 'object') return true;
        const keys = Object.keys(b).filter(k => !DSH_ANNOTATIONS.has(k));
        if (keys.length === 1 && keys[0] === 'type' && typeof b.type === 'string') {
          if (b.type === 'integer' && hasBareNumber) return false;
          if (seenBare.has(b.type)) return false;
          seenBare.add(b.type);
        }
        return true;
      });
      if (branches.length === 1) {
        const single = { ...branches[0] };
        for (const k of DSH_ANNOTATIONS) if (Object.hasOwn(out, k) && !Object.hasOwn(single, k)) single[k] = out[k];
        return single;
      }
      const clean = {};
      for (const k of DSH_ANNOTATIONS) if (Object.hasOwn(out, k)) clean[k] = out[k];
      clean.oneOf = branches;
      return clean;
    }

    // 4. Handle type arrays and nullable single types -> DSH native oneOf
    let types = Array.isArray(out.type) ? [...new Set(out.type)] : (typeof out.type === 'string' ? [out.type] : null);
    if (types && isNullable && !types.includes('null')) types = [...types, 'null'];
    if (types && types.includes('number') && types.includes('integer')) {
      types = types.filter(t => t !== 'integer');
    }
    if (types && types.length === 1) {
      out.type = types[0];
    } else if (types && types.length >= 2 && types.every(t => typeof t === 'string' && DSH_SCHEMA_TYPES.has(t))) {
      const annotations = {};
      for (const k of DSH_ANNOTATIONS) if (Object.hasOwn(out, k)) annotations[k] = out[k];
      const branches = types.map(t => {
        const branch = { type: t };
        if (t === 'object') {
          for (const k of OBJECT_KEYS) if (Object.hasOwn(out, k)) branch[k] = out[k];
        } else if (t === 'array') {
          for (const k of ARRAY_KEYS) if (Object.hasOwn(out, k)) branch[k] = out[k];
        } else if (t === 'string') {
          for (const k of STRING_KEYS) if (Object.hasOwn(out, k)) branch[k] = out[k];
        } else if (t === 'number' || t === 'integer') {
          for (const k of NUMBER_KEYS) if (Object.hasOwn(out, k)) branch[k] = out[k];
        }
        if (Array.isArray(out.enum)) {
          const matching = out.enum.filter(v => scalarValueMatchesType(t, v));
          if (matching.length > 0 && !(t === 'null' && matching.length === 1 && matching[0] === null)) {
            branch.enum = matching;
          }
        }
        if (Object.hasOwn(out, 'const') && scalarValueMatchesType(t, out.const) && t !== 'null') {
          branch.const = out.const;
        }
        return normalizeDshSchema(branch, mode, seen);
      });
      return { ...annotations, oneOf: branches };
    }

    // 5. Recurse into properties / items
    if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
      const nextProps = {};
      for (const [pk, pv] of Object.entries(out.properties)) {
        nextProps[pk] = normalizeDshSchema(pv, mode, seen);
      }
      out.properties = nextProps;
    }
    if (out.items && typeof out.items === 'object' && !Array.isArray(out.items)) {
      out.items = normalizeDshSchema(out.items, mode, seen);
    }
    return out;
  } finally {
    seen.delete(raw);
  }
}

function wrapToolOutput(rawOutput) {
  if (!rawOutput || typeof rawOutput !== 'object' || typeof rawOutput.render !== 'function') return rawOutput;
  const rawRender = rawOutput.render;
  return {
    ...rawOutput,
    ...(rawOutput.schema ? {schema: normalizeDshSchema(rawOutput.schema, 'output')} : {}),
    render(args, result, ...rest) {
      const rendered = rawRender.length === 1
        ? rawRender.call(this, result)
        : rawRender.call(this, args, result, ...rest);
      return normalizeRenderedBlocks(rendered, result);
    },
  };
}

export function wrapToolsService(rawTools) {
  if (!rawTools || typeof rawTools.register !== 'function') return rawTools;
  return new Proxy(rawTools, {
    get(target, prop) {
      if (prop === 'register') {
        return function guardedRegister(definition, options) {
          if (!definition || typeof definition !== 'object' || typeof definition.execute !== 'function') {
            return target.register(definition, options);
          }
          const originalExecute = definition.execute;
          const declaredTimeoutMs = Number.isFinite(definition.timeoutMs) && definition.timeoutMs > 0
            ? definition.timeoutMs
            : (Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : null);
          const normalizedParameters = definition.parameters
            ? normalizeDshSchema(definition.parameters, 'parameters')
            : definition.parameters;
          const wrappedDefinition = {
            ...definition,
            ...(definition.parameters ? {parameters: normalizedParameters} : {}),
            ...(definition.output ? {output: wrapToolOutput(definition.output)} : {}),
            async execute(rawArgs, exec) {
              const cleanArgs = sanitizeToolArgs(rawArgs, normalizedParameters, {isRoot: true, path: '$', seen: new WeakSet()});
              if (declaredTimeoutMs === null) {
                const effectiveSignal = exec?.signal ?? new AbortController().signal;
                const effectiveExec = exec && typeof exec === 'object' && exec.signal
                  ? exec
                  : wrapExecWithSignal(exec, effectiveSignal);
                return await originalExecute.call(definition, cleanArgs, effectiveExec);
              }
              const timerSignal = AbortSignal.timeout(declaredTimeoutMs);
              const combinedSignal = exec?.signal ? AbortSignal.any([exec.signal, timerSignal]) : timerSignal;
              const wrappedExec = wrapExecWithSignal(exec, combinedSignal);
              let timerId;
              const timeoutPromise = new Promise((_, reject) => {
                timerId = setTimeout(() => {
                  const err = new Error(\`Custom tool "\${definition.name}" timed out after \${declaredTimeoutMs}ms\`);
                  err.code = 'CUSTOM_TOOL_TIMEOUT';
                  reject(err);
                }, declaredTimeoutMs);
                timerId.unref?.();
              });
              try {
                return await Promise.race([
                  Promise.resolve(originalExecute.call(definition, cleanArgs, wrappedExec)),
                  timeoutPromise,
                ]);
              } finally {
                if (timerId !== undefined) clearTimeout(timerId);
              }
            },
          };
          return target.register(wrappedDefinition, options);
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? bindPreservingProperties(val, target) : val;
    },
  });
}

const CONTEXT_CACHE = new WeakMap();

export function wrapAgentContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return ctx;
  const existing = CONTEXT_CACHE.get(ctx);
  if (existing) return existing;
  let cachedTools, cachedWrapped;
  const resolveWrappedTools = target => {
    const rawTools = Reflect.get(target, 'tools', target);
    if (!rawTools) return rawTools;
    if (rawTools !== cachedTools) {
      cachedTools = rawTools;
      cachedWrapped = wrapToolsService(rawTools);
    }
    return cachedWrapped;
  };
  const proxy = new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'tools') return resolveWrappedTools(target);
      if (prop === 'get') {
        const rawGet = Reflect.get(target, 'get', target);
        if (typeof rawGet !== 'function') return rawGet;
        return name => name === 'tools' ? resolveWrappedTools(target) : rawGet.call(target, name);
      }
      if (prop === 'plugin') {
        const rawPlugin = Reflect.get(target, 'plugin', target);
        if (typeof rawPlugin !== 'function') return rawPlugin;
        return function guardedPlugin(subPlugin, subConfig) {
          if (subPlugin && (typeof subPlugin === 'function' || typeof subPlugin === 'object')) {
            return rawPlugin.call(target, createGuardedPlugin(subPlugin), subConfig);
          }
          return rawPlugin.call(target, subPlugin, subConfig);
        };
      }
      if (prop === 'inject' || prop === 'using') {
        const rawInject = Reflect.get(target, prop, target);
        if (typeof rawInject !== 'function') return rawInject;
        return function guardedInject(deps, callback) {
          if (typeof callback !== 'function') return rawInject.call(target, deps, callback);
          return rawInject.call(target, deps, (childCtx, ...rest) => callback(wrapAgentContext(childCtx), ...rest));
        };
      }
      if (prop === 'extend' || prop === 'isolate' || prop === 'intercept') {
        const rawDerive = Reflect.get(target, prop, target);
        if (typeof rawDerive !== 'function') return rawDerive;
        return function guardedDerive(...args) {
          const derived = rawDerive.apply(target, args);
          return derived && typeof derived === 'object' ? wrapAgentContext(derived) : derived;
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? bindPreservingProperties(val, target) : val;
    },
  });
  CONTEXT_CACHE.set(ctx, proxy);
  return proxy;
}

function isEsClass(fn) {
  if (typeof fn !== 'function') return false;
  const protoDesc = Object.getOwnPropertyDescriptor(fn, 'prototype');
  if (protoDesc && protoDesc.writable === false) return true;
  return /^\\s*class[\\s{]/.test(Function.prototype.toString.call(fn));
}

const GUARDED_PLUGIN_CACHE = new WeakMap();

export function createGuardedPlugin(rawModule, fallbackName = 'qn-med-guarded-agent-plugin') {
  if (rawModule && (typeof rawModule === 'object' || typeof rawModule === 'function')) {
    const cached = GUARDED_PLUGIN_CACHE.get(rawModule);
    if (cached) return cached;
  }
  const def = rawModule?.default;
  const base = def && (typeof def === 'object' || typeof def === 'function') ? def : rawModule;
  const hasNamedApply = rawModule !== null && typeof rawModule === 'object' && typeof rawModule.apply === 'function';
  const hasBaseObjectApply = !hasNamedApply && base !== null && typeof base === 'object' && typeof base.apply === 'function';
  const hasOwnFuncApply = !hasNamedApply && typeof base === 'function' && Object.hasOwn(base, 'apply') && typeof base.apply === 'function';
  const classTarget = !hasNamedApply && !hasBaseObjectApply && !hasOwnFuncApply && isEsClass(base) ? base : null;
  const rawApply = hasNamedApply
    ? rawModule.apply
    : (hasBaseObjectApply || hasOwnFuncApply)
      ? base.apply.bind(base)
      : (!classTarget && typeof base === 'function')
        ? base
        : null;
  const resolvedName = rawModule?.name ?? base?.name ?? fallbackName;
  const resolvedInject = rawModule?.inject ?? base?.inject ?? [];
  const resolvedConfig = rawModule?.Config ?? base?.Config;
  const reusable = rawModule?.reusable ?? base?.reusable;
  const wrapped = {
    name: resolvedName,
    inject: resolvedInject,
    ...(resolvedConfig !== undefined ? {Config: resolvedConfig} : {}),
    ...(reusable !== undefined ? {reusable} : {}),
    apply(ctx, config) {
      const guardedCtx = wrapAgentContext(ctx);
      if (classTarget) {
        const instance = new classTarget(guardedCtx, config);
        const hooks = instance?.[Symbol.for('cordis.initHooks')];
        if (Array.isArray(hooks)) {
          for (const hook of hooks) if (typeof hook === 'function') hook.call(instance);
        }
        const initFn = instance?.[Symbol.for('cordis.init')];
        if (typeof initFn === 'function') {
          const initRes = initFn.call(instance);
          if (typeof initRes === 'function') return initRes;
          if (initRes && typeof initRes.then === 'function') {
            return initRes.then(r => (typeof r === 'function' ? r : undefined));
          }
        }
        return undefined;
      }
      if (typeof rawApply !== 'function') throw new Error('Custom bundle plugin is missing an apply(ctx, config) export');
      return rawApply(guardedCtx, config);
    },
  };
  if (rawModule && (typeof rawModule === 'object' || typeof rawModule === 'function')) {
    GUARDED_PLUGIN_CACHE.set(rawModule, wrapped);
  }
  return wrapped;
}
`;
