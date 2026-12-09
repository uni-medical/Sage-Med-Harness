// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const PREFIX = 'virtualLabMeeting';
const SERVICE = `${PREFIX}Orchestrator`;
const TOOL = PREFIX;
const PROTOCOL = PREFIX;
const SUMMARY_SECTIONS = ['Team Member Input', 'Recommendation', 'Answers', 'Next Steps'];
const SECTION_ORDER = ['Agenda', ...SUMMARY_SECTIONS];
const MAX_ROUNDS = 20;
const MAX_MEMBERS = 32;
const MAX_PARALLEL = 16;

export const SERVICE_NAME = SERVICE;
export const TOOL_NAME = TOOL;

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function assertPositiveInt(value, label, max) {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  if (max !== undefined && value > max) {
    throw new RangeError(`${label} must be <= ${max}`);
  }
  return value;
}

function assertStringArray(value, label, { min = 1, max = MAX_MEMBERS } = {}) {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array`);
  }
  if (value.length < min || value.length > max) {
    throw new RangeError(`${label} length must be between ${min} and ${max}`);
  }
  const names = value.map((item) => assertNonEmptyString(item, `${label} entry`));
  const seen = new Set();
  for (const name of names) {
    if (seen.has(name)) {
      throw new Error(`${label} contains duplicate entry: ${name}`);
    }
    seen.add(name);
  }
  return names;
}

/**
 * Build a deterministic team-meeting schedule.
 * Round 0 is the lead's opening; each round r in 1..rounds is
 * [member1, member2, ..., memberN, leadSynthesis]; the lead summary closes the meeting.
 */
export function buildTeamSchedule({ teamLead, members, rounds }) {
  const lead = assertNonEmptyString(teamLead, 'teamLead');
  const list = assertStringArray(members, 'members');
  const count = assertPositiveInt(rounds, 'rounds', MAX_ROUNDS);
  if (list.includes(lead)) {
    throw new Error('teamLead must not appear in members');
  }
  const steps = [{ round: 0, speaker: lead, kind: 'lead-open' }];
  for (let r = 1; r <= count; r += 1) {
    for (const member of list) {
      steps.push({ round: r, speaker: member, kind: 'member-response' });
    }
    steps.push({ round: r, speaker: lead, kind: 'lead-synthesis' });
  }
  steps.push({ round: count, speaker: lead, kind: 'lead-summary' });
  return steps;
}

/**
 * Build a deterministic individual-meeting schedule:
 * agent answer, critic critique, repeated `rounds` times.
 */
export function buildIndividualSchedule({ agent, critic, rounds }) {
  const responder = assertNonEmptyString(agent, 'agent');
  const reviewer = assertNonEmptyString(critic, 'critic');
  const count = assertPositiveInt(rounds, 'rounds', MAX_ROUNDS);
  if (responder === reviewer) {
    throw new Error('agent and critic must differ');
  }
  const steps = [];
  for (let r = 1; r <= count; r += 1) {
    steps.push({ round: r, speaker: responder, kind: 'agent-response' });
    steps.push({ round: r, speaker: reviewer, kind: 'critic-response' });
  }
  return steps;
}

/**
 * Validate a team-meeting summary against the fixed five-section format.
 * Only real markdown headings count, so bare section names are rejected.
 * Returns { ok, missing, order, sections } without throwing on content problems.
 */
export function validateTeamSummary(text) {
  if (typeof text !== 'string') {
    throw new TypeError('summary text must be a string');
  }
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const heading = match[1].trim();
    if (SECTION_ORDER.includes(heading) && !found.includes(heading)) found.push(heading);
  }
  const missing = SECTION_ORDER.filter((section) => !found.includes(section));
  let order = true;
  for (let i = 1; i < found.length; i += 1) {
    if (SECTION_ORDER.indexOf(found[i - 1]) >= SECTION_ORDER.indexOf(found[i])) order = false;
  }
  return { ok: missing.length === 0 && order, missing, order, sections: found.slice() };
}

function formatSummaryProblem(format) {
  const parts = [];
  if (format.missing.length) parts.push(`missing sections: ${format.missing.join(', ')}`);
  if (!format.order) parts.push('sections are out of order');
  return parts.join('; ');
}

/**
 * Merge parallel meeting summaries by majority vote over a discrete choice.
 * Each summary must expose a `choice` string; ties are reported, not broken silently.
 */
export function mergeParallelChoices(summaries) {
  if (!Array.isArray(summaries) || summaries.length === 0) {
    throw new TypeError('summaries must be a non-empty array');
  }
  if (summaries.length > MAX_PARALLEL) {
    throw new RangeError(`summaries length must be <= ${MAX_PARALLEL}`);
  }
  const counts = new Map();
  for (const summary of summaries) {
    if (!summary || typeof summary !== 'object') throw new TypeError('each summary must be an object');
    const choice = assertNonEmptyString(summary.choice, 'summary.choice');
    counts.set(choice, (counts.get(choice) || 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = ranked[0][1];
  const winners = ranked.filter(([, count]) => count === top).map(([choice]) => choice);
  return { choice: winners[0], winners, tie: winners.length > 1, counts: Object.fromEntries(ranked) };
}

/**
 * Create a meeting state machine. Pure in-memory; no model calls.
 */
export function createMeeting({ kind, teamLead, members, agent, critic, rounds, agenda }) {
  const agendaText = assertNonEmptyString(agenda, 'agenda');
  if (kind !== 'team' && kind !== 'individual') {
    throw new Error(`unknown meeting kind: ${kind}`);
  }
  const schedule = kind === 'team'
    ? buildTeamSchedule({ teamLead, members, rounds })
    : buildIndividualSchedule({ agent, critic, rounds });
  return {
    id: randomUUID(),
    kind,
    agenda: agendaText,
    rounds,
    schedule,
    cursor: 0,
    transcript: [],
    done: false,
    summary: null,
    summaryFormat: null,
    passes: 0,
    perSpeaker: {},
  };
}

/**
 * Advance the meeting by one step. `content` may be 'pass' for member responses.
 * Every scheduled turn needs substantive content; the lead summary must satisfy the
 * fixed five-section format. Rejections leave the meeting state untouched.
 * Returns the step that was just consumed.
 */
export function advanceMeeting(meeting, content) {
  if (!meeting || typeof meeting !== 'object') throw new TypeError('meeting must be an object');
  if (meeting.done) {
    throw new Error(`meeting ${meeting.id} is already finished; advancing it would record an extra turn`);
  }
  const step = meeting.schedule[meeting.cursor];
  if (!step) {
    throw new Error(`meeting ${meeting.id} has no scheduled step at cursor ${meeting.cursor}`);
  }
  const text = content === undefined || content === null ? '' : String(content).trim();
  if (text === '') {
    throw new Error(`${step.speaker} (${step.kind}) turn requires content; empty replies are rejected`);
  }
  let format;
  if (step.kind === 'lead-summary') {
    format = validateTeamSummary(text);
    if (!format.ok) {
      throw new Error(`lead summary rejected: ${formatSummaryProblem(format)}; required headings in order: ${SECTION_ORDER.join(', ')}`);
    }
  }
  meeting.transcript.push({ ...step, content: text });
  meeting.cursor += 1;
  if (meeting.cursor >= meeting.schedule.length) meeting.done = true;
  meeting.perSpeaker[step.speaker] = (meeting.perSpeaker[step.speaker] || 0) + 1;
  if (step.kind === 'member-response' && text.toLowerCase() === 'pass') meeting.passes += 1;
  if (step.kind === 'lead-summary') {
    meeting.summary = text;
    meeting.summaryFormat = format;
  }
  return { ...step, content: text };
}

/**
 * Summarize a meeting: consumed turns, pass count, per-speaker contributions,
 * and whether the lead summary satisfies the fixed format.
 */
export function summarizeMeeting(meeting) {
  if (!meeting || typeof meeting !== 'object') throw new TypeError('meeting must be an object');
  return {
    id: meeting.id,
    kind: meeting.kind,
    done: meeting.done,
    cursor: meeting.cursor,
    steps: meeting.transcript.length,
    passes: meeting.passes,
    perSpeaker: { ...meeting.perSpeaker },
    summary: meeting.summary,
    summaryFormat: meeting.summaryFormat
      ? { ok: meeting.summaryFormat.ok, missing: meeting.summaryFormat.missing.slice(), order: meeting.summaryFormat.order }
      : { ok: false, missing: SECTION_ORDER.slice(), order: false },
  };
}

function plainStep(step) {
  return step ? { round: step.round, speaker: step.speaker, kind: step.kind } : null;
}

function sessionIdOf(exec) {
  const agent = exec && exec.agent;
  if (!agent) return '';
  const id = agent.session && agent.session.id ? agent.session.id : agent.id;
  return typeof id === 'string' ? id : '';
}

/**
 * The model-visible entry point. The tool is the only path that decides the next
 * speaker or whether the meeting is finished; it shares one state machine with the
 * deterministic service, and it binds a started meeting to the calling Agent session
 * so later calls may omit meetingId.
 */
export function createMeetingTool({ service, meetings, activeBySession }) {
  const parameters = {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['start', 'advance', 'merge'],
        description: 'start a meeting, advance the current scheduled speaker, or merge parallel meeting recommendations',
      },
      kind: { type: 'string', enum: ['team', 'individual'], description: 'team meeting or individual agent/critic meeting' },
      teamLead: { type: 'string', description: 'team lead name for a team meeting' },
      members: { type: 'array', items: { type: 'string' }, description: 'team member names in speaking order' },
      agent: { type: 'string', description: 'answering agent name for an individual meeting' },
      critic: { type: 'string', description: 'critic name for an individual meeting' },
      rounds: { type: 'integer', minimum: 1, maximum: MAX_ROUNDS, description: 'number of meeting rounds' },
      agenda: { type: 'string', description: 'the meeting agenda' },
      meetingId: { type: 'string', description: 'meeting to advance; defaults to the meeting bound to the calling Agent session' },
      content: { type: 'string', description: 'the turn content supplied by the current speaker; members may answer "pass"' },
      summaries: {
        type: 'array',
        items: {
          type: 'object',
          properties: { choice: { type: 'string' } },
          required: ['choice'],
          additionalProperties: true,
        },
        description: 'parallel meeting summaries, each exposing the chosen alternative',
      },
    },
    required: ['action'],
    additionalProperties: false,
  };

  return {
    name: TOOL,
    description: 'Drive a Virtual Lab meeting (会议) with the deterministic protocol: start a team or individual meeting, advance the next scheduled speaker, then merge parallel meeting recommendations. The tool decides who speaks next and when the meeting is finished.',
    parameters,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (!args || typeof args !== 'object') {
        throw new TypeError('virtualLabMeeting requires an arguments object with an action');
      }
      const action = typeof args.action === 'string' ? args.action.trim() : '';
      const sessionId = sessionIdOf(exec);

      if (action === 'start') {
        let meeting;
        if (args.kind === 'team') {
          meeting = service.createTeamMeeting({ teamLead: args.teamLead, members: args.members, rounds: args.rounds, agenda: args.agenda });
        } else if (args.kind === 'individual') {
          meeting = service.createIndividualMeeting({ agent: args.agent, critic: args.critic, rounds: args.rounds, agenda: args.agenda });
        } else {
          throw new TypeError('virtualLabMeeting start requires kind "team" or "individual"');
        }
        if (sessionId) activeBySession.set(sessionId, meeting.id);
        return {
          protocol: PROTOCOL,
          action: 'start',
          meetingId: meeting.id,
          kind: meeting.kind,
          agenda: meeting.agenda,
          rounds: meeting.rounds,
          done: false,
          cursor: 0,
          step: null,
          next: plainStep(meeting.schedule[0]),
          schedule: meeting.schedule.map(plainStep),
        };
      }

      if (action === 'advance') {
        const explicit = typeof args.meetingId === 'string' && args.meetingId.trim() !== '' ? args.meetingId.trim() : '';
        const meetingId = explicit || (sessionId ? activeBySession.get(sessionId) || '' : '');
        if (!meetingId) {
          throw new Error('virtualLabMeeting advance requires a meetingId, or an active meeting bound to the calling Agent session');
        }
        const step = service.advance(meetingId, args.content);
        const meeting = meetings.get(meetingId);
        return {
          protocol: PROTOCOL,
          action: 'advance',
          meetingId,
          kind: meeting.kind,
          done: meeting.done,
          cursor: meeting.cursor,
          step: plainStep(step),
          next: meeting.done ? null : plainStep(meeting.schedule[meeting.cursor]),
        };
      }

      if (action === 'merge') {
        const merged = service.mergeParallel(args.summaries);
        return {
          protocol: PROTOCOL,
          action: 'merge',
          choice: merged.choice,
          winners: merged.winners,
          tie: merged.tie,
          counts: merged.counts,
        };
      }

      throw new TypeError(`unknown action: ${String(args.action)}; expected start, advance, or merge`);
    },
  };
}

export const name = `${PREFIX}-orchestrator`;
export const inject = ['tools'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('ctx.tools.register is required: the meeting protocol must be model-visible');
  }
  const defaultRounds = config.defaultRounds === undefined
    ? 3
    : assertPositiveInt(config.defaultRounds, 'config.defaultRounds', MAX_ROUNDS);
  const meetings = new Map();
  const activeBySession = new Map();

  const requireMeeting = (id) => {
    const meeting = meetings.get(id);
    if (!meeting) throw new Error(`unknown meeting id: ${id}`);
    return meeting;
  };

  const service = {
    createTeamMeeting({ teamLead, members, rounds = defaultRounds, agenda }) {
      const meeting = createMeeting({ kind: 'team', teamLead, members, rounds, agenda });
      meetings.set(meeting.id, meeting);
      return meeting;
    },
    createIndividualMeeting({ agent, critic, rounds = defaultRounds, agenda }) {
      const meeting = createMeeting({ kind: 'individual', agent, critic, rounds, agenda });
      meetings.set(meeting.id, meeting);
      return meeting;
    },
    advance(id, content) {
      return advanceMeeting(requireMeeting(id), content);
    },
    summarize(id) {
      return summarizeMeeting(requireMeeting(id));
    },
    mergeParallel(summaries) {
      return mergeParallelChoices(summaries);
    },
    validateSummary(text) {
      return validateTeamSummary(text);
    },
    list() {
      return [...meetings.values()].map((meeting) => ({
        id: meeting.id,
        kind: meeting.kind,
        done: meeting.done,
        cursor: meeting.cursor,
      }));
    },
  };

  ctx.provide(SERVICE, service);
  ctx.tools.register(createMeetingTool({ service, meetings, activeBySession }));
  if (ctx.effect) {
    ctx.effect(() => () => {
      meetings.clear();
      activeBySession.clear();
    });
  }
  return service;
}