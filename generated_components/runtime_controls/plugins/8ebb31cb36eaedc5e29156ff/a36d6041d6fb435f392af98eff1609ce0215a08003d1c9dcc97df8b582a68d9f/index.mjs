// LOCKED: false
export const name = 'cross-day-record-persistence';
export const inject = ['systemPrompt', 'tools'];
import { randomUUID } from 'node:crypto';

export const CONDITIONS = ['daily-reset', 'record-only', 'record-review-plan', 'record-plan-feedback'];
export const Conditions = CONDITIONS;
export const isValidCondition = (c) => CONDITIONS.includes(c);

const clone = (o) => JSON.parse(JSON.stringify(o));

function normalizeStore(raw) {
  if (!raw || typeof raw !== 'object') return { personalRecord: {}, plan: null, feedback: null };
  return {
    personalRecord: raw.personalRecord && typeof raw.personalRecord === 'object' ? clone(raw.personalRecord) : {},
    plan: typeof raw.plan === 'string' && raw.plan.trim() ? raw.plan : null,
    feedback: typeof raw.feedback === 'string' && raw.feedback.trim() ? raw.feedback : null
  };
}

export function injectRecord(store, condition) {
  const s = normalizeStore(store);
  if (!isValidCondition(condition) || condition === 'daily-reset') return { active: false, condition };
  const dayKeys = Object.keys(s.personalRecord).sort();
  const parts = [];
  if (dayKeys.length) parts.push('Personal record notes: ' + dayKeys.map((d) => d + ': ' + s.personalRecord[d]).join('; '));
  if (condition === 'record-only') {
    return { active: true, condition, text: parts.join('\n'), hasPlan: false, hasFeedback: false };
  }
  if (s.plan) parts.push('Plan for subsequent control: ' + s.plan);
  if (condition === 'record-review-plan') {
    return { active: true, condition, text: parts.join('\n'), hasPlan: !!s.plan, hasFeedback: false };
  }
  if (s.feedback) parts.push('Execution feedback on previous plans: ' + s.feedback);
  return { active: true, condition, text: parts.join('\n'), hasPlan: !!s.plan, hasFeedback: !!s.feedback };
}

export function appendNote(store, day, note) {
  const s = normalizeStore(store);
  const d = String(day);
  const n = String(note).trim();
  if (!n) return s;
  s.personalRecord[d] = s.personalRecord[d] ? s.personalRecord[d] + ' ' + n : n;
  return s;
}

export function closeDay(store, day, condition, input) {
  const s = normalizeStore(store);
  const inp = input || {};
  if (!isValidCondition(condition) || condition === 'daily-reset') {
    s.personalRecord = {};
    s.plan = null;
    s.feedback = null;
    return s;
  }
  if (typeof inp.plan === 'string' && inp.plan.trim()) s.plan = inp.plan.trim();
  if (typeof inp.feedback === 'string' && inp.feedback.trim()) s.feedback = inp.feedback.trim();
  return s;
}

export function apply(ctx, config = {}) {
  const condition = config?.condition ?? 'record-only';
  const stateKey = config?.storeKey ?? name;
  const keyOf = (a) => a.session?.id ?? a.id ?? 'default';
  if (typeof ctx.provide === 'function') ctx.provide(stateKey, normalizeStore(ctx.reflect?.get?.(stateKey)));
  const store = () => normalizeStore(ctx.reflect?.get?.(stateKey));
  const save = (s) => {
    if (ctx.reflect?.set) ctx.reflect.set(stateKey, s);
    else if (typeof ctx.provide === 'function') ctx.provide(stateKey, s);
    else ctx[stateKey] = s;
  };
  ctx.systemPrompt.section({
    name: 'crd-record-section',
    order: config?.order ?? 10,
    text: () => {
      const snap = ctx.reflect?.get?.(stateKey);
      const r = injectRecord(snap, condition);
      return r.active && r.text ? whiteHead(condition, r) : 'Personal record disabled.';
    }
  });
  ctx.tools.register({
    name: 'record_note',
    description: 'Append the personal record note for a day.',
    parameters: { type: 'object', properties: { day: { type: 'string' }, note: { type: 'string' } }, required: ['day', 'note'] },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: (args, exec) => {
      if (!args || typeof args.day !== 'string' || typeof args.note !== 'string') throw new Error('record_note requires string day and note');
      const s = appendNote(store(), args.day, args.note);
      save(s);
      return { stored: true, day: args.day, record: s.personalRecord };
    }
  });
  ctx.tools.register({
    name: 'record_day_review',
    description: 'Close the day: review responses and store plan/execution feedback.',
    parameters: { type: 'object', properties: { day: { type: 'string' }, plan: { type: 'string' }, feedback: { type: 'string' } }, required: ['day'] },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: (args) => {
      const s = closeDay(store(), args.day, condition, args);
      save(s);
      return { condition, plan: s.plan, feedback: s.feedback, record: s.personalRecord };
    }
  });
}

function whiteHead(condition, r) {
  return 'Cross-day personal record (' + condition + '):\n' + r.text;
}
