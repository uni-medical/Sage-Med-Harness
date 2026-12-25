// LOCKED: false
export const name = 'ctxmem-workspace';

export const inject = ['tools', 'systemPrompt'];

function uniqueId(prefix) {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

function cloneData(value) {
  return JSON.parse(JSON.stringify(value));
}

function getOwn(map, key) {
  if (!map || typeof map !== 'object') return undefined;
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

export function createWorkspace() {
  return { image: null, current: null, objects: {}, owners: {}, leaks: [] };
}

function cloneWorkspace(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return createWorkspace();
  const copy = cloneData(state);
  if (typeof copy.image !== 'string' && copy.image !== null) copy.image = null;
  if (!copy.objects || typeof copy.objects !== 'object' || Array.isArray(copy.objects)) copy.objects = {};
  if (!copy.owners || typeof copy.owners !== 'object' || Array.isArray(copy.owners)) copy.owners = {};
  if (!Array.isArray(copy.leaks)) copy.leaks = [];
  if (!copy.current || typeof copy.current !== 'object' || Array.isArray(copy.current)) copy.current = null;
  return copy;
}

function readOptionalString(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${field} must be a non-empty string`);
  return value;
}

function readOptionalLabel(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('label must be a string');
  return value;
}

function readOptionalBoolean(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
  return value;
}

function readPrompts(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('prompts must be an array');
  return cloneData(value);
}

function normalizeCells(raw) {
  if (!Array.isArray(raw)) throw new Error('cells must be an array');
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    let cell;
    if (typeof item === 'string' && item.trim().length > 0) cell = item;
    else if (typeof item === 'number' && Number.isFinite(item)) cell = String(item);
    else throw new Error('each cell must be a non-empty string or a finite number');
    if (!seen.has(cell)) {
      seen.add(cell);
      out.push(cell);
    }
  }
  return out;
}

function pruneLeaks(state) {
  state.leaks = state.leaks.filter((leak) => {
    if (!leak || !Array.isArray(leak.conflicts)) return false;
    return leak.conflicts.some((item) => getOwn(state.owners, item.cell) === item.ownerId && item.ownerId !== leak.objectId);
  });
}

function formatPrompts(prompts) {
  if (!Array.isArray(prompts) || prompts.length === 0) return '[]';
  return `[${prompts.map((item) => typeof item === 'string' ? item : JSON.stringify(item)).join('; ')}]`;
}

export function renderWorkspaceSummary(state) {
  if (!state || typeof state !== 'object') return '';
  const objects = state.objects && typeof state.objects === 'object' && !Array.isArray(state.objects) ? Object.keys(state.objects).map((id) => state.objects[id]) : [];
  const leaks = Array.isArray(state.leaks) ? state.leaks : [];
  const current = state.current && typeof state.current === 'object' && !Array.isArray(state.current) ? state.current : null;
  if (!state.image && !current && objects.length === 0 && leaks.length === 0) return '';
  const lines = ['[ctxmem-workspace]'];
  lines.push(`image: ${typeof state.image === 'string' && state.image.length > 0 ? state.image : 'unset'}`);
  if (current) {
    lines.push(`current: ${current.id} label=${JSON.stringify(current.label || '')} kind=${current.reopens ? 'reopened' : 'draft'} temporary=${current.temporary === true ? 'yes' : 'no'} prompts=${formatPrompts(current.prompts)}`);
  } else {
    lines.push('current: none');
  }
  lines.push(`committed objects (${objects.length}):`);
  if (objects.length === 0) lines.push('- none');
  for (const obj of objects) {
    lines.push(`- ${obj.id} label=${JSON.stringify(obj.label || '')} cells=${Array.isArray(obj.cells) ? obj.cells.length : 0} temporary=${obj.temporary === true ? 'yes' : 'no'} prompts=${formatPrompts(obj.prompts)}`);
  }
  lines.push(`leaks (${leaks.length}):`);
  if (leaks.length === 0) lines.push('- none');
  for (const leak of leaks) {
    const conflicts = Array.isArray(leak.conflicts) ? leak.conflicts : [];
    lines.push(`- ${leak.objectId} label=${JSON.stringify(leak.label || '')} overlaps ${conflicts.length} cell(s): ${conflicts.map((item) => `${item.cell}->${item.ownerId}`).join(', ')}`);
  }
  return lines.join('\n');
}

function findSession(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object') {
    if (typeof value.id === 'string' && value.id.length > 0) return value.id;
    if (typeof value.sessionId === 'string' && value.sessionId.length > 0) return value.sessionId;
  }
  return undefined;
}

export function resolveSessionId(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return 'default';
  const direct = findSession(assembleCtx.sessionId) || findSession(assembleCtx.session);
  if (direct) return direct;
  if (assembleCtx.agent && typeof assembleCtx.agent === 'object') {
    const viaAgent = findSession(assembleCtx.agent.sessionId) || findSession(assembleCtx.agent.session);
    if (viaAgent) return viaAgent;
  }
  return 'default';
}

export function resolveExecSessionId(exec) {
  if (!exec || typeof exec !== 'object') return 'default';
  if (exec.agent && typeof exec.agent === 'object') {
    const viaAgent = findSession(exec.agent.session) || findSession(exec.agent.sessionId);
    if (viaAgent) return viaAgent;
  }
  return 'default';
}

export function applyWorkspaceEvent(state, event) {
  const next = cloneWorkspace(state);
  const ev = event && typeof event === 'object' && !Array.isArray(event) ? event : {};
  const action = typeof ev.action === 'string' ? ev.action : '';

  if (action === 'open') {
    const image = readOptionalString(ev.image, 'image');
    if (image === undefined) throw new Error('image is required');
    if (next.image === null) {
      next.image = image;
      return { state: next, result: { ok: true, action: 'open', image: next.image } };
    }
    if (next.image === image) return { state: next, result: { ok: true, action: 'open', image: next.image } };
    return { state: next, result: { ok: false, reason: 'image_locked', image: next.image } };
  }

  if (action === 'edit') {
    const requestedId = readOptionalString(ev.objectId, 'objectId');
    const label = readOptionalLabel(ev.label);
    const temporary = readOptionalBoolean(ev.temporary, 'temporary');
    const additions = readPrompts(ev.prompts);
    let cur = next.current;
    if (cur && !Array.isArray(cur.prompts)) cur.prompts = [];
    if (cur) {
      if (requestedId !== undefined && requestedId !== cur.id) {
        if (getOwn(next.objects, requestedId)) return { state: next, result: { ok: false, reason: 'reopen_required', objectId: requestedId } };
        return { state: next, result: { ok: false, reason: 'object_not_current', objectId: requestedId, currentId: cur.id } };
      }
    } else if (requestedId !== undefined) {
      if (getOwn(next.objects, requestedId)) return { state: next, result: { ok: false, reason: 'reopen_required', objectId: requestedId } };
      cur = { id: requestedId, label: '', temporary: false, prompts: [], reopens: null };
    } else {
      cur = { id: uniqueId('ctxmem-object'), label: '', temporary: false, prompts: [], reopens: null };
    }
    if (label !== undefined) cur.label = label;
    if (temporary !== undefined) cur.temporary = temporary;
    if (additions.length > 0) cur.prompts = cur.prompts.concat(additions);
    next.current = cur;
    return { state: next, result: { ok: true, action: 'edit', current: cloneData(cur) } };
  }

  if (action === 'commit') {
    const requestedId = readOptionalString(ev.objectId, 'objectId');
    const label = readOptionalLabel(ev.label);
    const temporary = readOptionalBoolean(ev.temporary, 'temporary');
    const takeOver = readOptionalBoolean(ev.takeOver, 'takeOver');
    const additions = readPrompts(ev.prompts);
    let cur = next.current;
    if (cur && !Array.isArray(cur.prompts)) cur.prompts = [];
    let targetId;
    if (cur) {
      if (requestedId !== undefined && requestedId !== cur.id) {
        if (getOwn(next.objects, requestedId)) return { state: next, result: { ok: false, reason: 'reopen_required', objectId: requestedId } };
        return { state: next, result: { ok: false, reason: 'object_not_current', objectId: requestedId, currentId: cur.id } };
      }
      targetId = cur.id;
    } else if (requestedId !== undefined) {
      if (getOwn(next.objects, requestedId)) return { state: next, result: { ok: false, reason: 'reopen_required', objectId: requestedId } };
      targetId = requestedId;
    } else {
      targetId = uniqueId('ctxmem-object');
    }
    if (ev.cells === undefined) return { state: next, result: { ok: false, reason: 'cells_required', objectId: targetId } };
    const cells = normalizeCells(ev.cells);
    if (cells.length === 0) return { state: next, result: { ok: false, reason: 'cells_required', objectId: targetId } };

    const existing = getOwn(next.objects, targetId);
    const isRevision = Boolean(cur && cur.reopens === targetId && existing);
    if (existing && !isRevision) {
      return { state: next, result: { ok: false, reason: 'reopen_required', objectId: targetId } };
    }
    if (cur && cur.reopens === targetId && !existing) {
      return { state: next, result: { ok: false, reason: 'unknown_object', objectId: targetId } };
    }

    const candidateLabel = label !== undefined ? label : (cur ? (cur.label || '') : (existing ? (existing.label || '') : ''));
    const candidateTemporary = temporary !== undefined ? temporary : (cur ? cur.temporary === true : (existing ? existing.temporary === true : false));
    const basePrompts = cur ? cur.prompts : (existing && Array.isArray(existing.prompts) ? existing.prompts : []);
    const candidatePrompts = (Array.isArray(basePrompts) ? basePrompts : []).concat(additions);

    const conflicts = [];
    for (const cell of cells) {
      const ownerId = getOwn(next.owners, cell);
      if (ownerId !== undefined && ownerId !== targetId) conflicts.push({ cell, ownerId });
    }

    if (conflicts.length > 0 && takeOver !== true) {
      const kept = next.leaks.filter((leak) => leak.objectId !== targetId);
      kept.push({ id: uniqueId('ctxmem-leak'), objectId: targetId, label: candidateLabel, conflicts: cloneData(conflicts) });
      next.leaks = kept;
      pruneLeaks(next);
      return { state: next, result: { ok: false, reason: 'leak_reported', objectId: targetId, conflicts: cloneData(conflicts) } };
    }

    const takenOver = conflicts.map((item) => item.cell);
    for (const item of conflicts) {
      const ownerObj = getOwn(next.objects, item.ownerId);
      if (ownerObj && Array.isArray(ownerObj.cells)) {
        ownerObj.cells = ownerObj.cells.filter((cell) => cell !== item.cell);
      }
    }
    if (isRevision) {
      const oldCells = Array.isArray(existing.cells) ? existing.cells : [];
      const newSet = new Set(cells);
      for (const oldCell of oldCells) {
        if (!newSet.has(oldCell) && getOwn(next.owners, oldCell) === targetId) delete next.owners[oldCell];
      }
    }
    for (const cell of cells) next.owners[cell] = targetId;
    next.objects[targetId] = {
      id: targetId,
      label: candidateLabel,
      temporary: candidateTemporary,
      cells: cells.slice(),
      prompts: cloneData(candidatePrompts)
    };
    next.leaks = next.leaks.filter((leak) => leak.objectId !== targetId);
    pruneLeaks(next);
    next.current = null;
    return { state: next, result: { ok: true, action: 'committed', objectId: targetId, cells: cells.slice(), takenOver, temporary: candidateTemporary } };
  }

  if (action === 'reopen') {
    const objectId = readOptionalString(ev.objectId, 'objectId');
    if (objectId === undefined) return { state: next, result: { ok: false, reason: 'object_required' } };
    const obj = getOwn(next.objects, objectId);
    if (!obj) return { state: next, result: { ok: false, reason: 'unknown_object', objectId } };
    const cur = next.current;
    if (cur) {
      if (cur.id === objectId && cur.reopens === objectId) {
        return { state: next, result: { ok: true, action: 'reopen', current: cloneData(cur) } };
      }
      return { state: next, result: { ok: false, reason: 'current_object_present', currentId: cur.id } };
    }
    next.current = {
      id: objectId,
      label: obj.label || '',
      temporary: obj.temporary === true,
      prompts: cloneData(Array.isArray(obj.prompts) ? obj.prompts : []),
      reopens: objectId
    };
    return { state: next, result: { ok: true, action: 'reopen', current: cloneData(next.current) } };
  }

  if (action === 'delete') {
    const requestedId = readOptionalString(ev.objectId, 'objectId');
    const cur = next.current;
    const objectId = requestedId !== undefined ? requestedId : (cur ? cur.id : undefined);
    if (objectId === undefined) return { state: next, result: { ok: false, reason: 'object_required' } };
    const obj = getOwn(next.objects, objectId);
    if (obj) {
      if (obj.temporary !== true) return { state: next, result: { ok: false, reason: 'not_temporary', objectId } };
      for (const cell of Array.isArray(obj.cells) ? obj.cells : []) {
        if (getOwn(next.owners, cell) === objectId) delete next.owners[cell];
      }
      delete next.objects[objectId];
      if (cur && cur.id === objectId) next.current = null;
      next.leaks = next.leaks.filter((leak) => leak.objectId !== objectId);
      pruneLeaks(next);
      return { state: next, result: { ok: true, action: 'delete', objectId } };
    }
    if (cur && cur.id === objectId) {
      if (cur.temporary !== true) return { state: next, result: { ok: false, reason: 'not_temporary', objectId } };
      next.current = null;
      next.leaks = next.leaks.filter((leak) => leak.objectId !== objectId);
      pruneLeaks(next);
      return { state: next, result: { ok: true, action: 'delete', objectId } };
    }
    return { state: next, result: { ok: false, reason: 'unknown_object', objectId } };
  }

  if (action === 'view') {
    const cellId = ev.cellId === undefined ? undefined : readOptionalString(ev.cellId, 'cellId');
    const objects = Object.keys(next.objects).map((id) => {
      const obj = next.objects[id];
      return {
        id: obj.id || id,
        label: obj.label || '',
        temporary: obj.temporary === true,
        cells: Array.isArray(obj.cells) ? obj.cells.slice() : [],
        prompts: cloneData(Array.isArray(obj.prompts) ? obj.prompts : [])
      };
    });
    const result = {
      ok: true,
      action: 'view',
      image: next.image,
      current: next.current ? {
        id: next.current.id,
        label: next.current.label || '',
        temporary: next.current.temporary === true,
        prompts: cloneData(Array.isArray(next.current.prompts) ? next.current.prompts : []),
        reopens: next.current.reopens || null
      } : null,
      objects,
      leaks: cloneData(next.leaks),
      commitedCells: Object.keys(next.owners).length
    };
    if (cellId !== undefined) result.cell = { id: cellId, ownerId: getOwn(next.owners, cellId) || null };
    return { state: next, result };
  }

  if (action === 'stats') {
    const objectIds = Object.keys(next.objects);
    const objects = objectIds.map((id) => next.objects[id]);
    const leakeConflicts = next.leaks.reduce((sum, leak) => sum + (Array.isArray(leak.conflicts) ? leak.conflicts.length : 0), 0);
    return {
      state: next,
      result: {
        ok: true,
        action: 'stats',
        image: next.image,
        stats: {
          objects: objects.length,
          commitedCells: Object.keys(next.owners).length,
          temporaryObjects: objects.filter((obj) => obj.temporary === true).length,
          currentPrompts: next.current && Array.isArray(next.current.prompts) ? next.current.prompts.length : 0,
          leaks: next.leaks.length,
          leakeConflicts
        }
      }
    };
  }

  return { state: next, result: { ok: false, reason: 'unknown_action' } };
}

export function apply(ctx, config = {}) {
  const workspaces = new Map();
  ctx.effect(() => () => {
    workspaces.clear();
  });

  ctx.systemPrompt.section({
    name: 'ctxmem-workspace-summary',
    order: 500,
    text: (assembleCtx) => {
      const sid = resolveSessionId(assembleCtx);
      const state = workspaces.get(sid);
      return state ? renderWorkspaceSummary(state) : '';
    }
  });

  ctx.tools.register({
    name: 'ctxmem-workspace',
    description: 'Maintain the per-session context workspace: current object prompts, committed object instance map, cell ownership, explicit nested takeover, leak reports, reopened objects and temporary object deletion.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'edit', 'commit', 'reopen', 'delete', 'view', 'stats'] },
        image: { type: 'string' },
        objectId: { type: 'string' },
        label: { type: 'string' },
        prompts: { type: 'array', items: {} },
        cells: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
        takeOver: { type: 'boolean' },
        temporary: { type: 'boolean' },
        cellId: { type: 'string' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sid = resolveExecSessionId(exec);
      const previous = workspaces.get(sid) || createWorkspace();
      const step = applyWorkspaceEvent(previous, args);
      workspaces.set(sid, step.state);
      return step.result;
    }
  });
}
