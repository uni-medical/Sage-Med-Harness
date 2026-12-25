// LOCKED: false
export const name = 'agent3-routing-control';
export const inject = [];

const SERVICE_NAME = 'medAgent3RoutingControl';
const SLOT_EVENT = 'medAgent3RoutingControl/slot';

function requireBoolean(value, label) {
  if (typeof value !== 'boolean') throw new TypeError(label + ' must be a boolean');
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(label + ' must be a non-empty string');
}

export function resolveSentenceRoute(event, enabled) {
  requireBoolean(enabled, 'enabled');
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    throw new TypeError('event must be an object');
  }
  requireText(event.sentenceId, 'event.sentenceId');
  if (event.stage !== 'initial' && event.stage !== 'secondary') {
    throw new TypeError("event.stage must be 'initial' or 'secondary'");
  }
  if (event.stage === 'secondary') {
    requireText(event.secondaryClassification, 'event.secondaryClassification');
    const mustReview = event.secondaryClassification === 'unclassified' || event.secondaryClassification === 'Other';
    if (!enabled) {
      return { nextSlot: mustReview ? 'terminal' : 'anatomical', reason: 'control-disabled' };
    }
    if (!mustReview) {
      return { nextSlot: 'anatomical', reason: 'secondary-classified' };
    }
    return {
      nextSlot: 'review',
      reason: event.secondaryClassification === 'Other' ? 'secondary-other-review' : 'secondary-unclassified-review'
    };
  }
  requireBoolean(event.deviceRelated, 'event.deviceRelated');
  requireBoolean(event.duplicate, 'event.duplicate');
  if (event.initialClassification !== 'classified' && event.initialClassification !== 'unclassified') {
    throw new TypeError("event.initialClassification must be 'classified' or 'unclassified'");
  }
  if (!enabled) {
    return {
      nextSlot: event.initialClassification === 'unclassified' ? 'secondary' : 'anatomical',
      reason: 'control-disabled'
    };
  }
  if (event.deviceRelated) {
    return { nextSlot: 'review', reason: 'device-related' };
  }
  if (event.duplicate && event.initialClassification === 'unclassified') {
    return { nextSlot: 'review', reason: 'duplicate-unclassified' };
  }
  if (event.initialClassification === 'unclassified') {
    return { nextSlot: 'secondary', reason: 'unclassified-to-secondary' };
  }
  return { nextSlot: 'anatomical', reason: 'classified-anatomical' };
}

export function apply(ctx, config = {}) {
  let enabled = config?.enabled ?? true;
  requireBoolean(enabled, 'config.enabled');
  const adapter = config?.fromSessionEvent ?? null;
  if (adapter !== null && typeof adapter !== 'function') {
    throw new TypeError('config.fromSessionEvent must be a function when provided');
  }

  const service = {
    routeSentence(input) {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new TypeError('event must be an object');
      }
      const decision = resolveSentenceRoute(input, enabled);
      const routed = { sentenceId: input.sentenceId, nextSlot: decision.nextSlot, reason: decision.reason };
      ctx.emit(SLOT_EVENT, routed);
      return routed;
    },
    isEnabled() {
      return enabled;
    },
    setEnabled(next) {
      requireBoolean(next, 'enabled');
      enabled = next;
    }
  };

  ctx.provide(SERVICE_NAME, service);
  ctx.on('session/event', (session, event) => {
    if (adapter === null) return;
    const input = adapter(session, event);
    if (input === null || input === undefined) return;
    service.routeSentence(input);
  }, { global: true });
}
