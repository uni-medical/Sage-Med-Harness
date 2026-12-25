// LOCKED: false
export const name = 'med-information-request-classification';
export const inject = ['tools', 'systemPrompt'];
export const TOOL_NAME = 'medInformationRequest_classify';
export const SECTION_NAME = 'medInformationRequestClassification.context';

const STOWORDS = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'case', 'could', 'do', 'does', 'for', 'from', 'give', 'had', 'has', 'have', 'i', 'in', 'info', 'information', 'is', 'it', 'item', 'me', 'my', 'of', 'on', 'or', 'please', 'provide', 'show', 'standardized', 'tell', 'that', 'the', 'their', 'this', 'to', 'was', 'we', 'were', 'what', 'which', 'who', 'with', 'would', 'you', 'your']);

function parseJsonArg(raw, field) {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new TypeError(field + ' must be valid JSON: ' + error.message);
    }
  }
  return raw;
}

function tokenize(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const cleaned = text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}_]+/gu, ' ');
  const tokens = cleaned.match(/[\p{L}\p{N}]+/gu);
  return tokens ? tokens : [];
}

export function normalizeAvailableItems(raw) {
  const data = parseJsonArg(raw, 'availableItems');
  if (!Array.isArray(data)) throw new TypeError('availableItems must be an array or JSON string of an array');
  const seen = new Set();
  const items = [];
  for (let index = 0; index < data.length; index += 1) {
    const entry = data[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError('availableItems[' + index + '] must be an object');
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id) throw new TypeError('availableItems[' + index + '].id must be a non-empty string');
    if (seen.has(id)) throw new TypeError('duplicate available item id: ' + id);
    seen.add(id);
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : id;
    const rawAltNames = entry.altNames;
    if (rawAltNames !== undefined && !Array.isArray(rawAltNames)) {
      throw new TypeError('availableItems[' + index + '].altNames must be an array of strings');
    }
    const altNames = [];
    if (Array.isArray(rawAltNames)) {
      for (const alt of rawAltNames) {
        if (typeof alt !== 'string' || alt.trim() === '') {
          throw new TypeError('availableItems[' + index + '].altNames must contain non-empty strings');
        }
        altNames.push(alt.trim());
      }
    }
    let availableFromRound = null;
    if (entry.availableFromRound !== undefined) {
      if (!Number.isInteger(entry.availableFromRound) || entry.availableFromRound < 1) {
        throw new TypeError('availableItems[' + index + '].availableFromRound must be an integer >= 1');
      }
      availableFromRound = entry.availableFromRound;
    }
    items.push({ id, label, altNames, availableFromRound });
  }
  return items;
}

export function normalizeRoundAvailability(raw) {
  const data = parseJsonArg(raw, 'roundAvailability');
  let currentRound;
  let rulesRaw = [];
  if (Number.isInteger(data)) {
    currentRound = data;
  } else if (data && typeof data === 'object' && !Array.isArray(data)) {
    currentRound = data.currentRound !== undefined ? data.currentRound : data.round;
    rulesRaw = data.rules === undefined ? [] : data.rules;
  } else {
    throw new TypeError('roundAvailability must be an object, an integer or valid JSON');
  }
  if (!Number.isInteger(currentRound) || currentRound < 1) {
    throw new TypeError('roundAvailability.currentRound must be an integer >= 1');
  }
  if (!Array.isArray(rulesRaw)) throw new TypeError('roundAvailability rules must be an array');
  const constraints = Object.create(null);
  for (const rule of rulesRaw) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      throw new TypeError('each round rule must be an object');
    }
    const itemId = typeof rule.itemId === 'string' ? rule.itemId : (typeof rule.id === 'string' ? rule.id : '');
    if (!itemId) throw new TypeError('each round rule needs a non-empty itemId');
    const from = rule.availableFromRound !== undefined ? rule.availableFromRound : rule.fromRound;
    if (!Number.isInteger(from) || from < 1) {
      throw new TypeError('each round rule needs an integer fromRound or availableFromRound >= 1');
    }
    const prior = constraints[itemId];
    if (prior === undefined || from > prior) constraints[itemId] = from;
  }
  return { currentRound, constraints };
}

function containsSequence(tokens, part) {
  if (part.length === 0 || part.length > tokens.length) return false;
  for (let index = 0; index <= tokens.length - part.length; index += 1) {
    let equal = true;
    for (let offset = 0; offset < part.length; offset += 1) {
      if (tokens[index + offset] !== part[offset]) {
        equal = false;
        break;
      }
    }
    if (equal) return true;
  }
  return false;
}

function itemForms(item) {
  const forms = [];
  const seen = new Set();
  const candidates = [item.id, item.label];
  for (const alt of item.altNames) candidates.push(alt);
  for (const candidate of candidates) {
    const form = tokenize(candidate);
    if (form.length === 0) continue;
    const key = form.join(' ');
    if (!seen.has(key)) {
      seen.add(key);
      forms.push(form);
    }
  }
  return forms;
}

function effectiveAvailability(item, roundCtx) {
  const fromItem = item.availableFromRound === null ? 1 : item.availableFromRound;
  const constrained = roundCtx.constraints[item.id];
  const fromRule = constrained === undefined ? 1 : constrained;
  const from = fromItem > fromRule ? fromItem : fromRule;
  return { available: roundCtx.currentRound >= from, fromRound: from };
}

function invalidMapping(reason, extra) {
  return {
    classification: 'invalid',
    valid: false,
    reason,
    matchedItemId: null,
    matchedItemIds: [],
    available: false,
    availableFromRound: null,
    similarItemId: null,
    similarItemIds: [],
    releasedItemId: null,
    alreadyReleased: false,
    redirectMessage: null,
    ...(extra || {})
  };
}

export function classifyInfoRequest(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const requestText = source.requestText;
  if (typeof requestText !== 'string' || requestText.trim() === '') {
    throw new TypeError('requestText must be a non-empty string');
  }
  const items = normalizeAvailableItems(source.availableItems);
  const roundCtx = normalizeRoundAvailability(source.roundAvailability);
  const released = source.releasedItems === undefined ? [] : source.releasedItems;
  if (!Array.isArray(released) || released.some((value) => typeof value !== 'string')) {
    throw new TypeError('releasedItems must be an array of strings');
  }
  const requestTokens = tokenize(requestText);
  const matches = [];
  for (const item of items) {
    const forms = itemForms(item);
    let bestLength = 0;
    for (const form of forms) {
      if (form.length > bestLength && containsSequence(requestTokens, form)) bestLength = form.length;
    }
    if (bestLength > 0) matches.push({ item, length: bestLength });
  }
  if (matches.length > 0) {
    let maxLength = 0;
    for (const match of matches) {
      if (match.length > maxLength) maxLength = match.length;
    }
    const top = matches.filter((match) => match.length === maxLength);
    if (top.length !== 1) {
      const ids = top.map((match) => match.item.id).sort();
      return invalidMapping('ambiguous_match', { matchedItemIds: ids });
    }
    const item = top[0].item;
    const availability = effectiveAvailability(item, roundCtx);
    if (!availability.available) {
      return invalidMapping('not_available', {
        matchedItemId: item.id,
        matchedItemIds: [item.id],
        availableFromRound: availability.fromRound
      });
    }
    return {
      classification: 'released',
      valid: true,
      reason: 'matched_available',
      matchedItemId: item.id,
      matchedItemIds: [item.id],
      available: true,
      availableFromRound: availability.fromRound,
      similarItemId: null,
      similarItemIds: [],
      releasedItemId: item.id,
      alreadyReleased: released.includes(item.id),
      redirectMessage: null
    };
  }
  const requestContent = new Set();
  for (const token of requestTokens) {
    if (!STOWORDS.has(token)) requestContent.add(token);
  }
  const similarItems = [];
  if (requestContent.size > 0) {
    for (const item of items) {
      const availability = effectiveAvailability(item, roundCtx);
      if (!availability.available) continue;
      const forms = itemForms(item);
      let shares = false;
      for (const form of forms) {
        for (const token of form) {
          if (!STOWORDS.has(token) && requestContent.has(token)) {
            shares = true;
            break;
          }
        }
        if (shares) break;
      }
      if (shares) similarItems.push(item);
    }
  }
  if (similarItems.length > 0) {
    similarItems.sort((left, right) => (left.id < right.id ? -1 : (left.id > right.id ? 1 : 0)));
    const ids = similarItems.map((item) => item.id);
    const listed = similarItems.map((item) => item.id + ' ("' + item.label + '")').join(', ');
    return {
      classification: 'redirect',
      valid: false,
      reason: 'similar_only',
      matchedItemId: null,
      matchedItemIds: [],
      available: false,
      availableFromRound: null,
      similarItemId: ids[0],
      similarItemIds: ids,
      releasedItemId: null,
      alreadyReleased: false,
      redirectMessage: 'No item was released. The request is similar only to standardized case information item(s): ' + listed + '. Rephrase the request using one exact item label or identifier.'
    };
  }
  return invalidMapping('no_match');
}

export function createRequestState() {
  return { releasedItems: [], redirectMessage: null };
}

export function applyParserGate(state, mapping, gateEnabled = true) {
  const releasedItems = state && Array.isArray(state.releasedItems) ? state.releasedItems.slice() : [];
  const priorMessage = state && typeof state.redirectMessage === 'string' ? state.redirectMessage : null;
  if (!gateEnabled) return { releasedItems, redirectMessage: priorMessage };
  if (mapping && mapping.classification === 'released' && typeof mapping.releasedItemId === 'string') {
    if (!releasedItems.includes(mapping.releasedItemId)) releasedItems.push(mapping.releasedItemId);
  }
  const redirectMessage = mapping && mapping.classification === 'redirect' && typeof mapping.redirectMessage === 'string'
    ? mapping.redirectMessage
    : null;
  return { releasedItems, redirectMessage };
}

function resolveSessionKey(source) {
  if (!source) return 'default';
  const sess = source.agent && source.agent.session ? source.agent.session : source.session;
  if (typeof sess === 'string' && sess) return 'session:' + sess;
  let id = null;
  if (sess && typeof sess === 'object') {
    id = sess.id !== undefined ? sess.id : (sess.sessionId !== undefined ? sess.sessionId : null);
  }
  if (id === null && source.sessionId !== undefined) id = source.sessionId;
  if (typeof id === 'string' && id) return 'session:' + id;
  return 'default';
}

function contextText(states, key) {
  const state = states.get(key);
  if (!state) return '';
  const lines = [];
  if (state.releasedItems.length > 0) {
    lines.push('Released standardized case information item IDs: ' + state.releasedItems.join(', '));
  }
  if (typeof state.redirectMessage === 'string' && state.redirectMessage !== '') {
    lines.push('Redirect guidance: ' + state.redirectMessage);
  }
  if (lines.length === 0) return '';
  lines.push('Only released items may be used as obtained case evidence; invalid or redirected requests release no item.');
  return ['[medInformationRequestClassification]'].concat(lines).join('\n');
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const requestedOrder = config && typeof config.sectionOrder === 'number' ? config.sectionOrder : null;
  const order = requestedOrder !== null && Number.isFinite(requestedOrder) ? requestedOrder : 760;
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Classify one free-text clinical case information request against standardized case items and round availability. Updates per-session released items and redirect guidance. Inputs: requestText; availableItems (array or JSON of {id, label, altNames?, availableFromRound?}); roundAvailability ({currentRound, rules} or currentRound integer; JSON accepted). Returns structured mapping, releasedItems and redirectMessage.',
    parameters: {
      type: 'object',
      properties: {
        requestText: {
          type: 'string',
          description: 'Free-text information request from the current turn.'
        },
        availableItems: {
          description: 'Standardized case information items, as an array or serialized JSON array.',
          anyOf: [
            {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  altNames: { type: 'array', items: { type: 'string' } },
                  availableFromRound: { type: 'integer', minimum: 1 }
                },
                required: ['id']
              }
            },
            { type: 'string' }
          ]
        },
        roundAvailability: {
          description: 'Current round and per-item availability rules, as an object, integer, or serialized JSON.',
          anyOf: [
            {
              type: 'object',
              properties: {
                currentRound: { type: 'integer', minimum: 1 },
                rules: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      itemId: { type: 'string' },
                      fromRound: { type: 'integer', minimum: 1 },
                      availableFromRound: { type: 'integer', minimum: 1 }
                    },
                    required: ['itemId']
                  }
                }
              }
            },
            { type: 'integer', minimum: 1 },
            { type: 'string' }
          ]
        }
      },
      required: ['requestText', 'availableItems', 'roundAvailability']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = resolveSessionKey(exec);
      const state = states.has(key) ? states.get(key) : createRequestState();
      const mapping = classifyInfoRequest({
        requestText: args.requestText,
        availableItems: args.availableItems,
        roundAvailability: args.roundAvailability,
        releasedItems: state.releasedItems
      });
      const next = applyParserGate(state, mapping, true);
      states.set(key, next);
      return { mapping, releasedItems: next.releasedItems, redirectMessage: next.redirectMessage };
    }
  });
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order,
    text: (assembleCtx) => contextText(states, resolveSessionKey(assembleCtx))
  });
  return;
}
