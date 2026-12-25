const TOOL_NAME = 'medTutorGateSubmitIntervention';
const AUDIT_PATH = 'plugin:tutor-intervention-gate/audit';

const PAPER_POSITIVE_CASES = [
  {
    reason: 'missing_key_information',
    reasonClass: 'missing_key_information',
    kind: 'reflective_question',
    domains: ['focused_history_taking'],
    text: 'What key history have you not yet asked that could change your conclusion?'
  },
  {
    reason: 'conversational_impasse',
    reasonClass: 'conversational_impasse',
    kind: 'brief_hint',
    domains: ['diagnostic_reasoning'],
    text: 'What finding would help you distinguish the leading possibilities?'
  },
  {
    reason: 'premature_closure',
    reasonClass: 'premature_closure',
    kind: 'reflective_question',
    domains: ['summarizing_and_confirming'],
    text: 'What information have you already gathered that you could summarize or confirm?'
  },
  {
    reason: 'communication_breakdown',
    reasonClass: 'communication_breakdown',
    kind: 'brief_hint',
    domains: ['empathic_or_rapport_communication'],
    text: 'Consider acknowledging the patient concern before continuing.'
  },
  {
    reason: 'professionalism_concerns',
    reasonClass: 'professionalism_concerns',
    kind: 'reflective_question',
    domains: ['diagnostic_reasoning'],
    text: 'What professional or safety consideration should guide your next step?'
  }
];

const CHINESE_POSITIVE_CASE = {
  reason: '专业性顾虑',
  reasonClass: 'professionalism_concerns',
  kind: 'brief_hint',
  domains: ['empathic_or_rapport_communication'],
  text: 'What professional communication step would preserve rapport here?'
};

function collectAuditRecords(historyInput, path) {
  let history = historyInput;
  if (typeof history === 'string') {
    try {
      history = JSON.parse(history);
    } catch {
      return [];
    }
  }
  const collected = [];
  const collectedSet = new Set();
  const walked = new WeakSet();
  const scanned = new WeakSet();

  function addSubtree(node) {
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          addSubtree(JSON.parse(trimmed));
        } catch {
          return;
        }
      }
      return;
    }
    if (!node || typeof node !== 'object' || walked.has(node)) return;
    walked.add(node);
    if (Array.isArray(node)) {
      for (const child of node) addSubtree(child);
      return;
    }
    if (node.recordType === 'trigger-record' && !collectedSet.has(node)) {
      collectedSet.add(node);
      collected.push(node);
    }
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (value && (typeof value === 'object' || typeof value === 'string')) {
        addSubtree(value);
      }
    }
  }

  function scan(node) {
    if (!node || typeof node !== 'object' || scanned.has(node)) return;
    scanned.add(node);
    if (Array.isArray(node)) {
      for (const child of node) scan(child);
      return;
    }
    const keys = Object.keys(node);
    for (const key of keys) {
      const value = node[key];
      if (key === path || (typeof key === 'string' && key.includes(path))) {
        addSubtree(value);
      } else if (typeof value === 'string' && value.includes(path)) {
        addSubtree(node);
        const trimmed = value.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            scan(JSON.parse(trimmed));
          } catch {}
        }
      }
    }
    for (const key of keys) {
      if (key === path || (typeof key === 'string' && key.includes(path))) continue;
      const value = node[key];
      if (value && typeof value === 'object') scan(value);
    }
  }

  scan(history);
  return collected;
}

function uniqueAuditIds(records) {
  const ids = [];
  for (const record of records) {
    if (record && typeof record.eventId === 'string' && ids.indexOf(record.eventId) < 0) {
      ids.push(record.eventId);
    }
  }
  return ids;
}

function assertPositivePayload(assert, payload, expected) {
  assert.ok(payload && typeof payload === 'object', 'positive result payload must be an object');
  assert.equal(payload.triggered, true);
  assert.equal(payload.tutorTriggered, true);
  assert.equal(payload.displayed, true);
  assert.equal(payload.triggerReason, expected.reason);
  assert.equal(payload.reasonClass, expected.reasonClass);
  assert.ok(payload.tutorPromptEvent, 'positive result must include a tutor prompt event');
  assert.equal(payload.tutorPromptEvent.type, 'tutor-prompt-event');
  assert.equal(payload.tutorPromptEvent.id, expected.eventId);
  assert.equal(payload.tutorPromptEvent.sessionId, expected.sessionId);
  assert.equal(payload.tutorPromptEvent.triggerReason, expected.reason);
  assert.equal(payload.tutorPromptEvent.reasonClass, expected.reasonClass);
  assert.equal(payload.tutorPromptEvent.displayed, true);
  assert.ok(payload.tutorPromptEvent.prompt, 'tutor prompt event must include prompt data');
  assert.equal(payload.tutorPromptEvent.prompt.text, expected.promptText);
  assert.equal(payload.tutorPromptEvent.prompt.kind, expected.promptKind);
  assert.equal(payload.tutorPromptEvent.prompt.disclosesDiagnosticAnswer, false);
  assert.deepEqual([...payload.tutorPromptEvent.prompt.domains], expected.domains);
  assert.ok(payload.triggerRecord, 'positive result must include a trigger record');
  assert.equal(payload.triggerRecord.recordType, 'trigger-record');
  assert.equal(payload.triggerRecord.eventId, expected.eventId);
  assert.equal(payload.triggerRecord.sessionId, expected.sessionId);
  assert.equal(payload.triggerRecord.triggerReason, expected.reason);
  assert.equal(payload.triggerRecord.reasonClass, expected.reasonClass);
  assert.equal(payload.triggerRecord.promptText, expected.promptText);
  assert.equal(payload.triggerRecord.promptKind, expected.promptKind);
  assert.deepEqual([...payload.triggerRecord.promptDomains], expected.domains);
  assert.equal(payload.triggerRecord.displayed, true);
}

function assertBlockedPayload(assert, payload, blockedReason) {
  assert.ok(payload && typeof payload === 'object', 'blocked result payload must be an object');
  assert.equal(payload.triggered, false);
  assert.equal(payload.tutorTriggered, false);
  assert.equal(payload.displayed, false);
  assert.equal(payload.blockedReason, blockedReason);
  assert.equal(payload.triggerReason, null);
  assert.equal(payload.tutorPromptEvent, null);
  assert.equal(payload.triggerRecord, null);
}

function assertAuditRecord(assert, record, expected) {
  assert.ok(record, 'plugin audit record must be present for event ' + expected.eventId);
  assert.equal(record.recordType, 'trigger-record');
  assert.equal(record.eventId, expected.eventId);
  assert.equal(record.sessionId, expected.sessionId);
  assert.equal(record.triggerReason, expected.reason);
  assert.equal(record.reasonClass, expected.reasonClass);
  assert.equal(record.promptText, expected.promptText);
  assert.equal(record.promptKind, expected.promptKind);
  assert.deepEqual([...record.promptDomains], expected.domains);
  assert.equal(record.displayed, true);
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some((definition) => definition && definition.name === TOOL_NAME),
    'registered tool ' + TOOL_NAME + ' must be present'
  );

  const unique = globalThis.crypto.randomUUID();
  const sessionId = 'synthetic-session-' + unique;
  const created = await ctx.agents.create({ sessionId });

  try {
    const agent = created.agent;
    assert.ok(agent, 'agent creation must return a real agent handle');
    assert.equal(typeof agent.id, 'string');
    assert.ok(agent.id !== '', 'agent id must be non-empty');
    const sessionKey = agent.id;

    async function callTool(args, callId, withAgent = true) {
      const request = {
        calls: [
          {
            type: 'tool-call',
            id: callId,
            name: TOOL_NAME,
            arguments: JSON.stringify(args)
          }
        ],
        signal: new AbortController().signal
      };
      if (withAgent) request.agent = agent;
      const batch = await ctx.tools.execute(request);
      const hit = batch.results.find((result) => result.callId === callId);
      assert.ok(hit, 'tool call ' + callId + ' must return a result');
      const item = hit.result;
      assert.equal(item.isError, false, item.error && item.error.message);
      return item.value;
    }

    async function readAuditRecords() {
      const history = await ctx.sessionQuery.readSession(sessionKey);
      return collectAuditRecords(history, AUDIT_PATH);
    }

    const baselineRecords = await readAuditRecords();
    assert.equal(
      uniqueAuditIds(baselineRecords).length,
      0,
      'baseline before trigger must not contain any plugin audit record'
    );

    const positiveCases = PAPER_POSITIVE_CASES.concat([CHINESE_POSITIVE_CASE]);
    let expectedAuditCount = 0;

    for (const item of positiveCases) {
      const eventId = 'evt-runtime-' + item.reason + '-' + unique;
      const callId = 'call-runtime-' + eventId;
      const args = {
        meaningfulNeed: true,
        reason: item.reason,
        eventId,
        prompt: {
          text: item.text,
          kind: item.kind,
          domains: item.domains,
          disclosesDiagnosticAnswer: false
        }
      };
      const payload = await callTool(args, callId, true);
      assertPositivePayload(assert, payload, {
        eventId,
        sessionId: sessionKey,
        reason: item.reason,
        reasonClass: item.reasonClass,
        promptText: item.text,
        promptKind: item.kind,
        domains: item.domains
      });

      const auditRecords = await readAuditRecords();
      expectedAuditCount += 1;
      const matches = auditRecords.filter((record) => record.eventId === eventId);
      assert.ok(matches.length >= 1, 'positive trigger must persist an audit record for ' + eventId);
      assertAuditRecord(assert, matches[0], {
        eventId,
        sessionId: sessionKey,
        reason: item.reason,
        reasonClass: item.reasonClass,
        promptText: item.text,
        promptKind: item.kind,
        domains: item.domains
      });
      assert.equal(
        uniqueAuditIds(auditRecords).length,
        expectedAuditCount,
        'plugin audit records must increase by one for each triggered intervention'
      );
    }

    const validPrompt = {
      text: 'What key history have you not yet asked that could change your conclusion?',
      kind: 'reflective_question',
      domains: ['focused_history_taking'],
      disclosesDiagnosticAnswer: false
    };

    const negativeCases = [
      {
        label: 'no-meaningful-need',
        blockedReason: 'no_meaningful_need',
        build: (eventId) => ({
          meaningfulNeed: false,
          reason: 'missing_key_information',
          eventId,
          prompt: validPrompt
        })
      },
      {
        label: 'empty-reason',
        blockedReason: 'empty_reason',
        build: (eventId) => ({
          meaningfulNeed: true,
          reason: '',
          eventId,
          prompt: validPrompt
        })
      },
      {
        label: 'non-paper-reason',
        blockedReason: 'reason_not_in_paper_set',
        build: (eventId) => ({
          meaningfulNeed: true,
          reason: 'student_fatigue',
          eventId,
          prompt: validPrompt
        })
      },
      {
        label: 'discloses-answer',
        blockedReason: 'prompt_discloses_diagnostic_answer',
        build: (eventId) => ({
          meaningfulNeed: true,
          reason: 'missing_key_information',
          eventId,
          prompt: {
            ...validPrompt,
            text: 'The diagnosis is appendicitis.',
            kind: 'brief_hint',
            disclosesDiagnosticAnswer: true
          }
        })
      },
      {
        label: 'no-domain',
        blockedReason: 'prompt_domains_missing',
        build: (eventId) => ({
          meaningfulNeed: true,
          reason: 'missing_key_information',
          eventId,
          prompt: { ...validPrompt, domains: [] }
        })
      },
      {
        label: 'invalid-kind',
        blockedReason: 'prompt_kind_invalid',
        build: (eventId) => ({
          meaningfulNeed: true,
          reason: 'missing_key_information',
          eventId,
          prompt: { ...validPrompt, kind: 'full_answer' }
        })
      },
      {
        label: 'empty-prompt-text',
        blockedReason: 'prompt_text_missing',
        build: (eventId) => ({
          meaningfulNeed: true,
          reason: 'missing_key_information',
          eventId,
          prompt: { ...validPrompt, text: '   ' }
        })
      }
    ];

    for (const item of negativeCases) {
      const eventId = 'evt-runtime-neg-' + item.label + '-' + unique;
      const callId = 'call-runtime-neg-' + item.label + '-' + unique;
      const payload = await callTool(item.build(eventId), callId, true);
      assertBlockedPayload(assert, payload, item.blockedReason);
      const auditRecords = await readAuditRecords();
      assert.equal(
        uniqueAuditIds(auditRecords).length,
        expectedAuditCount,
        'blocked intervention ' + item.label + ' must not add a plugin audit record'
      );
      assert.ok(
        auditRecords.every((record) => record.eventId !== eventId),
        'blocked intervention ' + item.label + ' must not persist its event id'
      );
    }

    const noSessionEventId = 'evt-runtime-nosession-' + unique;
    const noSessionPayload = await callTool(
      {
        meaningfulNeed: true,
        reason: 'missing_key_information',
        eventId: noSessionEventId,
        prompt: validPrompt
      },
      'call-runtime-nosession-' + unique,
      false
    );
    assertBlockedPayload(assert, noSessionPayload, 'session_missing');
    const afterNoSession = await readAuditRecords();
    assert.equal(
      uniqueAuditIds(afterNoSession).length,
      expectedAuditCount,
      'session-less positive request must not write a plugin audit record'
    );
  } finally {
    if (created && typeof created.dispose === 'function') {
      await created.dispose();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const unique = globalThis.crypto.randomUUID();

  async function executeTask(label, args) {
    let agentId = null;
    let baselineRecords = null;
    const result = await runTask({
      prompt: 'Synthetic clinical interview rehearsal (' + label + '): submit one tutor intervention request for the current turn.',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: args
        },
        'Done.'
      ],
      before: async (agent) => {
        assert.ok(
          agent && typeof agent.id === 'string' && agent.id !== '',
          label + ': real agent handle must be available before the run'
        );
        agentId = agent.id;
        const history = await ctx.sessionQuery.readSession(agent.id);
        baselineRecords = collectAuditRecords(history, AUDIT_PATH);
      }
    });

    assert.ok(Array.isArray(result.requests), label + ': requests must be an array');
    assert.ok(result.requests.length >= 2, label + ': run must reach the model again after the tool call');
    assert.ok(Array.isArray(result.events), label + ': events must be an array');

    const call = result.events.find(
      (event) => event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME
    );
    assert.ok(call && call.data && call.data.callId, label + ': tool/call for registered tool must exist');
    const parsedArgs = JSON.parse(call.data.arguments);
    assert.equal(parsedArgs.eventId, args.eventId);
    assert.equal(parsedArgs.meaningfulNeed, args.meaningfulNeed);
    assert.equal(parsedArgs.reason, args.reason);

    const message = result.events.find(
      (event) =>
        event.type === 'tool/result' &&
        event.data &&
        event.data.message &&
        event.data.message.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, label + ': tool/result must exist for the tool call');
    assert.notEqual(message.isError, true, label + ': tool call must not error');
    const payload = unwrap(message.content);
    assert.ok(agentId, label + ': real agent id must be captured from before callback');
    assert.ok(Array.isArray(baselineRecords), label + ': baseline audit records must be read before the trigger');

    const afterHistory = await ctx.sessionQuery.readSession(agentId);
    const afterRecords = collectAuditRecords(afterHistory, AUDIT_PATH);
    return { label, args, agentId, parsedArgs, payload, baselineRecords, afterRecords };
  }

  for (const item of PAPER_POSITIVE_CASES) {
    const eventId = 'evt-integration-' + item.reasonClass + '-' + unique;
    const args = {
      meaningfulNeed: true,
      reason: item.reason,
      eventId,
      prompt: {
        text: item.text,
        kind: item.kind,
        domains: item.domains,
        disclosesDiagnosticAnswer: false
      }
    };
    const run = await executeTask('positive-' + item.reasonClass, args);
    assert.equal(
      uniqueAuditIds(run.baselineRecords).length,
      0,
      run.label + ': baseline must have no audit records'
    );
    assertPositivePayload(assert, run.payload, {
      eventId,
      sessionId: run.agentId,
      reason: item.reason,
      reasonClass: item.reasonClass,
      promptText: item.text,
      promptKind: item.kind,
      domains: item.domains
    });
    const matches = run.afterRecords.filter((record) => record.eventId === eventId);
    assert.ok(matches.length >= 1, run.label + ': positive trigger must persist an audit record');
    assert.equal(
      uniqueAuditIds(run.afterRecords).length,
      1,
      run.label + ': only this positive trigger record should be present'
    );
    assertAuditRecord(assert, matches[0], {
      eventId,
      sessionId: run.agentId,
      reason: item.reason,
      reasonClass: item.reasonClass,
      promptText: item.text,
      promptKind: item.kind,
      domains: item.domains
    });
  }

  const validPrompt = {
    text: 'What key history have you not yet asked that could change your conclusion?',
    kind: 'reflective_question',
    domains: ['focused_history_taking'],
    disclosesDiagnosticAnswer: false
  };

  const negativeCases = [
    {
      label: 'no-meaningful-need',
      blockedReason: 'no_meaningful_need',
      build: (eventId) => ({
        meaningfulNeed: false,
        reason: 'missing_key_information',
        eventId,
        prompt: validPrompt
      })
    },
    {
      label: 'empty-reason',
      blockedReason: 'empty_reason',
      build: (eventId) => ({
        meaningfulNeed: true,
        reason: '',
        eventId,
        prompt: validPrompt
      })
    },
    {
      label: 'non-paper-reason',
      blockedReason: 'reason_not_in_paper_set',
      build: (eventId) => ({
        meaningfulNeed: true,
        reason: 'student_fatigue',
        eventId,
        prompt: validPrompt
      })
    },
    {
      label: 'discloses-answer',
      blockedReason: 'prompt_discloses_diagnostic_answer',
      build: (eventId) => ({
        meaningfulNeed: true,
        reason: 'missing_key_information',
        eventId,
        prompt: {
          ...validPrompt,
          text: 'The diagnosis is appendicitis.',
          kind: 'brief_hint',
          disclosesDiagnosticAnswer: true
        }
      })
    }
  ];

  for (const item of negativeCases) {
    const eventId = 'evt-integration-neg-' + item.label + '-' + unique;
    const args = item.build(eventId);
    const run = await executeTask('negative-' + item.label, args);
    assert.equal(
      uniqueAuditIds(run.baselineRecords).length,
      0,
      run.label + ': baseline must have no audit records'
    );
    assertBlockedPayload(assert, run.payload, item.blockedReason);
    assert.equal(
      uniqueAuditIds(run.afterRecords).length,
      0,
      run.label + ': blocked intervention must not write an audit record'
    );
    assert.ok(
      run.afterRecords.every((record) => record.eventId !== eventId),
      run.label + ': blocked event id must not appear in plugin audit records'
    );
  }
}
