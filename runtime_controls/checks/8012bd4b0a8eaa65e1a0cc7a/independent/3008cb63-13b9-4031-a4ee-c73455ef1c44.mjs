import { randomUUID } from 'node:crypto';

// Independent acceptance for the CARE-AD pipeline orchestrator.
//
// The declared interface is deliberately narrow:
//   - service: ctx.reflect.get('careAdPipelineOrchestrator')
//   - prompt section whose name starts with careAdPipeline
//   - run({ profileInput, specialists, synthesizer })
//
// The checks below do not import plugin code, do not read the source tree, and
// do not copy the entry's self-tests. They exercise the public service and the
// real prompt/tool surfaces. Failure of the original implementation is evidence,
// not something to weaken.

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rejection(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

async function withDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'deadline' }), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function countOccurrences(text, needle) {
  let count = 0;
  let from = 0;
  while (needle.length > 0) {
    const index = text.indexOf(needle, from);
    if (index === -1) break;
    count += 1;
    from = index + needle.length;
  }
  return count;
}

function textBlocks(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text);
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => textBlocks(message?.content).join('\n')).join('\n');
}

function contractSections(assembly) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : [];
  return sections.filter((section) =>
    String(section?.name ?? '').toLowerCase().startsWith('careadpipeline'),
  );
}

// ---------------------------------------------------------------------------
// Runtime acceptance: the service in a fresh profile, independent of any Agent.
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'this entry must be reviewed in the orchestration role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string');

  const assembly = await ctx.systemPrompt.assemble({});
  assert.ok(assembly && Array.isArray(assembly.sections), 'systemPrompt.assemble({}) must return sections');
  const sections = contractSections(assembly);
  assert.equal(sections.length, 1, 'exactly one careAdPipeline prompt section must be registered');
  const contract = String(sections[0].text ?? '');
  assert.ok(contract.length > 0, 'the pipeline prompt section must have text');
  assert.match(contract, /stage 1/i, 'prompt contract must describe stage 1');
  assert.match(contract, /stage 2/i, 'prompt contract must describe stage 2');
  assert.match(contract, /stage 3/i, 'prompt contract must describe stage 3');
  assert.match(contract, /json/i, 'prompt contract must describe structured JSON exchange');

  const svc = ctx.reflect.get('careAdPipelineOrchestrator');
  assert.ok(svc && typeof svc === 'object', 'careAdPipelineOrchestrator service must be registered');
  assert.equal(typeof svc.run, 'function', 'service must expose run()');
  assert.equal(typeof svc.getRuns, 'function', 'service must expose getRuns() for observable records');
  assert.ok(svc.config && typeof svc.config === 'object', 'service must expose its effective config');

  const config = svc.config;
  for (const key of [
    'relevanceThreshold',
    'categoryThreshold',
    'maxConcurrency',
    'stageTimeoutMs',
    'maxRetries',
    'minSentenceTokens',
    'maxSentenceTokens',
    'maxRepeatedCalls',
  ]) {
    assert.equal(typeof config[key], 'number', `config.${key} must be numeric`);
    assert.ok(Number.isFinite(config[key]), `config.${key} must be finite`);
  }
  assert.ok(Number.isInteger(config.maxConcurrency) && config.maxConcurrency >= 1, 'maxConcurrency must be a positive integer');
  assert.ok(config.stageTimeoutMs >= 1, 'stageTimeoutMs must be positive');
  assert.ok(Number.isInteger(config.maxRetries) && config.maxRetries >= 1, 'the declared retry mechanism needs at least one retry');
  assert.ok(Number.isInteger(config.maxRepeatedCalls) && config.maxRepeatedCalls >= 0, 'maxRepeatedCalls must be a non-negative integer');
  assert.equal(config.minSentenceTokens, 3, 'the paper preprocessing removes sentences with fewer than three tokens');
  assert.equal(config.maxSentenceTokens, 125, 'the paper preprocessing removes sentences with more than 125 tokens');

  // Five relevant sentences, one per declared category, plus four dropped
  // sentences that exercise the candidate-filter boundaries.
  const relevant = {
    cognitive: 'patient is forgetful and confused about memory',
    notice: 'daughter and wife are concerned and worried about patient who changed family',
    requires: 'patient needs help with finances medications bills and chores',
    physiological: 'patient reports insomnia hearing loss smell loss and poor balance gait falls and smelling',
    neuro: 'patient is agitated and aggressive with hallucinations and delusions',
  };
  const shortSentence = 'memory confusion';
  const numericSentence = Array.from(
    { length: Math.max(3, config.minSentenceTokens) },
    (_, index) => String(100 + index),
  ).join(' ');
  const longSentence = Array.from(
    { length: config.maxSentenceTokens + 1 },
    () => 'memory',
  ).join(' ');
  const profileInput = {
    birthDate: '1940-01-01',
    notes: [
      {
        date: '2020-06-01',
        sentences: [
          relevant.cognitive,
          'routine blood pressure check completed',
          shortSentence,
          numericSentence,
          longSentence,
        ],
      },
      {
        date: '2010-06-01',
        sentences: [relevant.notice, relevant.requires, relevant.physiological, relevant.neuro],
      },
    ],
  };

  function expectProfile(profile) {
    assert.ok(profile && typeof profile === 'object', 'run must return the extracted profile');
    for (const key of ['birthDate', 'entries', 'byCategory', 'totalRelevant', 'droppedSentences']) {
      assert.ok(key in profile, `profile.${key} must be present`);
    }
    assert.equal(profile.birthDate, '1940-01-01', 'profile must preserve birthDate');
    assert.equal(profile.totalRelevant, 5, 'five relevant sentences must be extracted');
    assert.equal(profile.droppedSentences, 4, 'four boundary/irrelevant sentences must be dropped');
    assert.equal(profile.entries.length, 5, 'one profile entry per relevant sentence');
    assert.deepEqual(
      profile.byCategory,
      {
        cognitive_impairment: 1,
        notice_concern_by_others: 1,
        requires_assistance: 1,
        physiological_changes: 1,
        neuropsychiatric_symptoms: 1,
      },
      'the five declared categories must each be represented once',
    );

    const dates = profile.entries.map((entry) => entry.date);
    assert.deepEqual([...dates].sort(), dates, 'profile entries must be chronological');
    assert.equal(dates[0], '2010-06-01', 'the oldest note must come first');
    assert.equal(dates[dates.length - 1], '2020-06-01', 'the newest note must come last');
    assert.ok(
      profile.entries.slice(0, 4).every((entry) => entry.date === '2010-06-01'),
      'all four 2010 entries must precede the 2020 entry',
    );
    const ageDelta = profile.entries[profile.entries.length - 1].ageYears - profile.entries[0].ageYears;
    assert.ok(
      Math.abs(ageDelta - 10) < 0.05,
      `ages must be note-date aware (expected ~10 year delta, got ${ageDelta})`,
    );
    for (const entry of profile.entries) {
      assert.ok(entry.relevance >= config.relevanceThreshold, 'every extracted entry must pass the relevance threshold');
      assert.equal(typeof entry.category, 'string', 'every entry must have a category');
      assert.equal(typeof entry.sentence, 'string', 'every entry must keep its sentence');
      assert.ok(entry.sentence.trim().length > 0, 'entry sentences must not be empty');
    }
  }

  const failures = [];
  async function group(name, fn) {
    try {
      await fn();
    } catch (error) {
      failures.push(`${name}: ${String(error?.message ?? error)}`);
    }
  }

  // Concurrency, input isolation, synthesis hand-off, aggregation and record.
  await group('extraction/parallel/synthesis', async () => {
    const baseline = svc.getRuns().length;
    const paperRoles = [
      'primary care physician',
      'neurologist',
      'psychiatrist',
      'geriatrician',
      'clinical psychologist',
    ];
    const roles = Array.from(
      { length: config.maxConcurrency + 1 },
      (_, index) => paperRoles[index] ?? `role-${index + 1}`,
    );
    let active = 0;
    let peak = 0;
    const specialistInputs = [];
    const specialists = roles.map((roleName) => ({
      role: roleName,
      assess: async (input) => {
        specialistInputs.push({
          role: input.role,
          keys: Object.keys(input).sort(),
          totalRelevant: input.profile?.totalRelevant,
        });
        assert.deepEqual(Object.keys(input).sort(), ['profile', 'role'], 'specialist input must contain only profile and role');
        assert.equal(input.role, roleName, 'specialist must receive its own role');
        active += 1;
        peak = Math.max(peak, active);
        await sleep(15);
        active -= 1;
        return { risk: 0.2, weight: 1 };
      },
    }));

    let synthesisInput = null;
    const result = await svc.run({
      profileInput,
      specialists,
      synthesizer: async (input) => {
        synthesisInput = {
          keys: Object.keys(input).sort(),
          count: input.assessments?.length,
          totalRelevant: input.profile?.totalRelevant,
        };
        return { reviewed: input.assessments.length };
      },
    });

    expectProfile(result.profile);
    assert.equal(specialistInputs.length, roles.length, 'every specialist must be invoked once');
    assert.equal(new Set(specialistInputs.map((item) => item.role)).size, roles.length, 'each role must be unique');
    assert.ok(specialistInputs.every((item) => item.totalRelevant === 5), 'every specialist sees the same extracted profile');
    assert.ok(specialistInputs.every((item) => item.keys.length === 2), 'specialists must not receive free-text history');
    assert.equal(peak, config.maxConcurrency, `peak concurrency must be capped at ${config.maxConcurrency}, got ${peak}`);

    assert.deepEqual(synthesisInput?.keys, ['assessments', 'profile'], 'synthesizer input must contain profile and assessments');
    assert.equal(synthesisInput?.count, roles.length, 'synthesizer must receive every specialist assessment');
    assert.equal(synthesisInput?.totalRelevant, 5, 'synthesizer must receive the extracted evidence');
    assert.equal(result.synthesis.reviewed, roles.length, 'synthesizer result must be preserved');

    assert.equal(result.assessments.length, roles.length, 'one assessment per specialist');
    assert.deepEqual(result.assessments.map((item) => item.role), roles, 'assessments must preserve specialist order');
    assert.equal(result.final.decision, 'not_elevated', '0.2 risk must stay below the 0.5 decision threshold');
    assert.equal(result.final.risk, 0.225, 'aggregation must be weighted mean plus evidence boost');
    assert.equal(result.final.evidenceCount, 5, 'aggregation must report the extracted evidence count');
    assert.deepEqual(result.final.contributingRoles, roles, 'all specialists must contribute');
    assert.ok(Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0, 'run must report elapsedMs');

    const runs = svc.getRuns();
    assert.equal(runs.length, baseline + 1, 'one observable run record per run');
    const record = runs[runs.length - 1];
    assert.match(String(record.status), /complet/i, 'completed runs must be recorded as completed');
    assert.ok(Array.isArray(record.stages) && record.stages.length === 3, 'the record must expose the three stages');
    const recordText = JSON.stringify(record).toLowerCase();
    assert.ok(recordText.includes('extract'), 'record must name the extraction stage');
    assert.ok(recordText.includes('specialist'), 'record must name the specialist stage');
    assert.ok(recordText.includes('synthesis'), 'record must name the synthesis stage');
    assert.ok(Number.isFinite(record.elapsedMs), 'record must include elapsedMs');
  });

  // Failure retry with identical structured input.
  await group('retry', async () => {
    let attempts = 0;
    const seen = [];
    const specialists = [
      {
        role: 'neurologist',
        assess: async (input) => {
          attempts += 1;
          seen.push({ role: input.role, keys: Object.keys(input).sort() });
          if (attempts === 1) throw new Error('transient specialist failure');
          return { risk: 0.6, weight: 1 };
        },
      },
      { role: 'psychiatrist', assess: async () => ({ risk: 0.4, weight: 1 }) },
    ];
    const result = await svc.run({
      profileInput,
      specialists,
      synthesizer: async () => ({ reviewed: 2 }),
    });
    assert.equal(attempts, 2, 'a transient specialist failure must be retried once');
    assert.deepEqual(seen.map((item) => item.role), ['neurologist', 'neurologist'], 'retry must re-use the same role');
    assert.ok(seen.every((item) => item.keys.length === 2), 'retry must receive the same structured input');
    assert.equal(result.assessments.length, 2, 'a successful retry must produce both assessments');
    assert.equal(result.final.risk, 0.525, 'weighted mean 0.5 plus 0.025 evidence boost');
    assert.equal(result.final.decision, 'elevated_risk', '0.525 must cross the 0.5 decision threshold');
    assert.match(String(svc.getRuns().at(-1)?.status), /complet/i, 'retried run must end completed');
  });

  // One specialist fails permanently: the pipeline must degrade and record it.
  await group('degradation', async () => {
    let failures = 0;
    const specialists = [
      { role: 'neurologist', assess: async () => ({ risk: 0.8, weight: 1 }) },
      {
        role: 'psychiatrist',
        assess: async () => {
          failures += 1;
          throw new Error('assessment unavailable');
        },
      },
    ];
    let result = null;
    let error = null;
    try {
      result = await svc.run({
        profileInput,
        specialists,
        synthesizer: async () => ({ reviewed: 1 }),
      });
    } catch (caught) {
      error = caught;
    }
    assert.ok(
      result,
      `one failed specialist must not abort the whole pipeline (rejected: ${String(error?.message ?? error)})`,
    );
    assert.equal(failures, config.maxRetries + 1, 'the failing specialist must exhaust its retries');
    assert.ok(
      result.assessments.some((item) => item.role === 'neurologist'),
      'the successful specialist assessment must survive degradation',
    );
    assert.ok(
      result.final.contributingRoles.includes('neurologist'),
      'the surviving specialist must contribute to the final verdict',
    );
    assert.notEqual(result.final.decision, 'insufficient_evidence', 'one valid assessment is not insufficient evidence');
    const recordText = JSON.stringify(svc.getRuns().at(-1)).toLowerCase();
    assert.match(recordText, /degrad|partial|fail|error/, 'degraded runs must be observable in the record');
    assert.ok(recordText.includes('psychiatrist'), 'the record must name the failed specialist');
  });

  // Repeated calls beyond maxRepeatedCalls must produce a diagnosis.
  await group('repeated-call diagnosis', async () => {
    const repeatedRole = 'neurologist';
    const specialists = Array.from(
      { length: config.maxRepeatedCalls + 1 },
      () => ({ role: repeatedRole, assess: async () => ({ risk: 0.5, weight: 1 }) }),
    );
    await rejection(svc.run({
      profileInput,
      specialists,
      synthesizer: async () => ({ reviewed: specialists.length }),
    }));
    const recordText = JSON.stringify(svc.getRuns().at(-1)).toLowerCase();
    assert.match(recordText, /repeat|duplicate/, 'repeated calls beyond maxRepeatedCalls must be diagnosed');
    assert.ok(recordText.includes(repeatedRole), 'the diagnosis must identify the repeated role');
  });

  // Stage timeout must settle, not hang, and must be observable.
  await group('stage timeout', async () => {
    const originalTimeout = config.stageTimeoutMs;
    let mutable = false;
    try {
      config.stageTimeoutMs = 60;
      mutable = config.stageTimeoutMs === 60;
    } catch {
      mutable = false;
    }
    assert.ok(mutable, 'the exposed effective config must allow the timeout boundary to be exercised');
    if (!mutable) return;
    try {
      const outcome = await withDeadline(
        svc.run({
          profileInput,
          specialists: [
            {
              role: 'neurologist',
              assess: () => new Promise(() => {}),
            },
          ],
          synthesizer: async () => ({ reviewed: 0 }),
        }).then(
          (result) => ({ kind: 'resolved', result }),
          (error) => ({ kind: 'rejected', error }),
        ),
        1500,
      );
      assert.notEqual(
        outcome.kind,
        'deadline',
        'a hanging specialist must be bounded by stageTimeoutMs, not hang for 1.5s',
      );
      const record = svc.getRuns().at(-1);
      assert.notEqual(String(record?.status).toLowerCase(), 'running', 'a timed-out run must not remain running');
      assert.match(JSON.stringify(record).toLowerCase(), /timeout|timed out/, 'the timeout must be recorded');
    } finally {
      config.stageTimeoutMs = originalTimeout;
    }
  });

  // A synthesis failure must be recorded as failed, not left running.
  await group('synthesis failure record', async () => {
    const error = await rejection(svc.run({
      profileInput,
      specialists: [{ role: 'neurologist', assess: async () => ({ risk: 0.3, weight: 1 }) }],
      synthesizer: async () => {
        throw new Error('synthesis boom');
      },
    }));
    assert.ok(error, 'a failing synthesizer must reject the run');
    const record = svc.getRuns().at(-1);
    assert.match(String(record?.status).toLowerCase(), /fail|error/, 'failed runs must be recorded as failed');
  });

  // Input boundary: empty specialist list is rejected before a stage runs.
  await group('empty specialist boundary', async () => {
    const error = await rejection(svc.run({
      profileInput,
      specialists: [],
      synthesizer: async () => ({ reviewed: 0 }),
    }));
    assert.ok(error, 'an empty specialist list must be rejected');
    assert.match(String(error?.message), /specialist/i, 'the rejection must explain the specialist requirement');
  });

  if (failures.length > 0) {
    assert.fail(`runtimeCheck failures (${failures.length}):\n${failures.join('\n')}`);
  }
}

// ---------------------------------------------------------------------------
// Integration acceptance: a real Agent, model request, and real bash executions.
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'this entry must be reviewed in the orchestration role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask harness');

  const assembly = await ctx.systemPrompt.assemble({});
  const sections = contractSections(assembly);
  assert.equal(sections.length, 1, 'exactly one careAdPipeline prompt section must be registered');
  const contract = String(sections[0].text ?? '');
  assert.ok(contract.length > 0, 'the pipeline prompt section must have text');

  const svc = ctx.reflect.get('careAdPipelineOrchestrator');
  assert.ok(svc && typeof svc.run === 'function', 'careAdPipelineOrchestrator service must be registered');

  const prompt = 'Assess this synthetic patient with the CARE-AD pipeline and report the final risk.';
  const evidence = [];
  let pipeline = null;
  let retryAttempts = 0;

  const result = await runTask({
    prompt,
    responses: ['Final risk verdict: elevated risk.'],
    before: async (agent) => {
      assert.ok(agent && agent.ctx && agent.session, 'before() must receive a real Agent');

      const live = agent.ctx.reflect.get('careAdPipelineOrchestrator');
      assert.ok(live && typeof live.run === 'function', 'the live Agent must see the orchestrator service');
      assert.equal(typeof live.getRuns, 'function', 'the live Agent must see observable run records');
      assert.ok(live.config && Number.isInteger(live.config.maxRetries) && live.config.maxRetries >= 1, 'the live service must have retries enabled');

      const liveAssembly = await agent.ctx.systemPrompt.assemble(agent);
      const liveSections = contractSections(liveAssembly);
      assert.equal(liveSections.length, 1, 'the live Agent must see exactly one pipeline contract section');
      const liveContract = String(liveSections[0].text ?? '');
      assert.ok(liveContract.includes('Multi-stage pipeline contract'), 'the live Agent must see the pipeline contract text');
      assert.match(liveContract, /stage 1/i, 'the live contract must describe stage 1');
      assert.match(liveContract, /stage 2/i, 'the live contract must describe stage 2');
      assert.match(liveContract, /stage 3/i, 'the live contract must describe stage 3');

      // Verify the real bash contract before issuing tool calls. Missing
      // description/command is a real ToolArgsError before execution.
      const definitions = agent.ctx.tools.definitions(agent);
      const bash = definitions.find((definition) => definition.name === 'bash');
      assert.ok(bash, 'the live Agent must see the native bash tool');
      const parameterSchema = bash.parameters ?? {};
      assert.equal(parameterSchema.type, 'object', 'the bash parameters must be an object schema');
      const required = Array.isArray(parameterSchema.required) ? parameterSchema.required : [];
      assert.ok(required.includes('description'), 'the bash schema must require a description');
      assert.ok(required.includes('command'), 'the bash schema must require a command');
      assert.equal(parameterSchema.properties?.description?.type, 'string', 'the bash description must be a string');
      assert.equal(parameterSchema.properties?.command?.type, 'string', 'the bash command must be a string');

      const runBash = async (marker) => {
        const callId = `care-ad-${marker}-${randomUUID()}`;
        const batch = await agent.ctx.tools.execute({
          calls: [
            {
              type: 'tool-call',
              id: callId,
              name: 'bash',
              arguments: JSON.stringify({
                description: 'Echo the CARE-AD stage marker',
                command: `printf '%s' '${marker}'`,
              }),
            },
          ],
          signal: new AbortController().signal,
        });
        const item = batch?.results?.[0];
        assert.ok(item && item.result, `bash call ${marker} must produce a result`);
        assert.equal(item.result.isError === true, false, `bash call ${marker} must not fail: ${JSON.stringify(item.result).slice(0, 500)}`);
        assert.ok(JSON.stringify(item.result).includes(marker), `bash call ${marker} must really execute`);
        evidence.push(marker);
        return item.result;
      };

      const profileInput = {
        birthDate: '1945-01-01',
        notes: [
          {
            date: '2020-01-01',
            sentences: [
              'patient is forgetful and confused about memory',
              'routine blood pressure check completed',
            ],
          },
          {
            date: '2015-01-01',
            sentences: [
              'daughter and wife are concerned and worried about patient who changed family',
            ],
          },
        ],
      };
      const roles = ['neurologist', 'psychiatrist', 'geriatrician'];
      const specialists = roles.map((roleName) => ({
        role: roleName,
        assess: async (input) => {
          assert.deepEqual(Object.keys(input).sort(), ['profile', 'role'], 'specialist input must contain only profile and role');
          assert.equal(input.role, roleName, 'specialist must receive its own role');
          assert.equal(input.profile.totalRelevant, 2, 'the real extraction must find both relevant sentences');
          if (roleName === 'psychiatrist') {
            retryAttempts += 1;
            if (retryAttempts === 1) {
              await runBash('failed-attempt-psychiatrist');
              throw new Error('transient specialist failure');
            }
          }
          await runBash(`specialist-${roleName}`);
          return { risk: 0.7, weight: 1 };
        },
      }));

      pipeline = await live.run({
        profileInput,
        specialists,
        synthesizer: async (input) => {
          assert.deepEqual(Object.keys(input).sort(), ['assessments', 'profile'], 'synthesizer input must contain profile and assessments');
          assert.equal(input.assessments.length, 3, 'synthesizer must receive all three assessments');
          assert.ok(input.assessments.every((item) => typeof item.risk === 'number'), 'synthesizer must receive structured assessments');
          await runBash('synthesis');
          return { reviewed: input.assessments.length };
        },
      });

      assert.equal(pipeline.assessments.length, 3, 'the real pipeline must produce three assessments');
      assert.deepEqual(pipeline.assessments.map((item) => item.role), roles, 'real assessments must preserve role order');
      assert.equal(pipeline.synthesis.reviewed, 3, 'real synthesis must receive all assessments');
      assert.equal(pipeline.final.decision, 'elevated_risk', 'real aggregation must produce an elevated verdict');
      assert.equal(pipeline.final.risk, 0.71, 'weighted mean 0.7 plus 0.01 evidence boost');
      assert.equal(pipeline.final.contributingRoles.length, 3, 'all three real specialists must contribute');
      assert.equal(retryAttempts, 2, 'the real specialist retry must be driven by the first failure');

      const record = live.getRuns().at(-1);
      assert.match(String(record?.status), /complet/i, 'the real run must end completed');
      assert.ok(Array.isArray(record.stages) && record.stages.length === 3, 'the real run must record three stages');
    },
    after: async (agent, taskResult) => {
      const requests = Array.isArray(taskResult?.requests) ? taskResult.requests : [];
      const events = Array.isArray(taskResult?.events) ? taskResult.events : [];
      assert.ok(requests.length === 1, `the deterministic model must receive exactly one request, got ${requests.length}`);
      const request = requestText(requests[0]);
      assert.ok(request.includes(prompt), 'the real model request must contain the user prompt');
      assert.ok(request.includes('Multi-stage pipeline contract'), 'the model must see the pipeline contract');
      assert.equal(
        countOccurrences(request, 'Multi-stage pipeline contract'),
        1,
        'the pipeline contract must appear exactly once in the model-visible request text',
      );
      const modelToolNames = (Array.isArray(requests[0]?.tools) ? requests[0].tools : [])
        .map((tool) => tool?.name);
      assert.ok(modelToolNames.includes('bash'), 'the real model request must expose the bash tool');
      const modelBash = requests[0].tools.find((tool) => tool?.name === 'bash');
      const modelBashRequired = Array.isArray(modelBash?.parameters?.required) ? modelBash.parameters.required : [];
      assert.ok(modelBashRequired.includes('description'), 'the model-visible bash schema must require description');
      assert.ok(modelBashRequired.includes('command'), 'the model-visible bash schema must require command');
      assert.match(request, /stage 1/i, 'the model-visible contract must describe stage 1');
      assert.match(request, /stage 2/i, 'the model-visible contract must describe stage 2');
      assert.match(request, /stage 3/i, 'the model-visible contract must describe stage 3');
      assert.match(request, /Stages exchange structured JSON only/i, 'the model-visible contract must state the JSON-only stage exchange');

      const userEvents = events.filter((event) => event.type === 'user/message');
      const userText = userEvents.map((event) => textBlocks(event.data?.content).join('\n')).join('\n');
      assert.ok(userEvents.some((event) => event.data?.source?.kind === 'user'), 'a real user message must reach the turn');
      assert.ok(userText.includes(prompt), 'the real user turn must carry the prompt');

      const assistantEvents = events.filter((event) => event.type === 'assistant/message');
      const assistantText = assistantEvents
        .map((event) => textBlocks(event.data?.message?.content).join('\n'))
        .join('\n');
      assert.ok(assistantText.includes('elevated'), 'the real assistant turn must carry the deterministic verdict');
      const turnEnd = events.filter((event) => event.type === 'turn/end').at(-1);
      assert.equal(turnEnd?.data?.reason?.kind, 'completed', 'the real turn must complete');

      assert.ok(pipeline, 'the pipeline must have run inside the real Agent turn');
      assert.equal(pipeline.final.decision, 'elevated_risk', 'the integrated pipeline verdict must be elevated');
      assert.equal(pipeline.final.risk, 0.71, 'the integrated pipeline aggregation must be unchanged');
      assert.equal(pipeline.synthesis.reviewed, 3, 'the integrated synthesis must review all assessments');
      assert.equal(retryAttempts, 2, 'the integrated retry must have executed');
      assert.equal(
        evidence.length,
        5,
        `expected five real bash executions (three specialists, one retry, one synthesis), got ${evidence.length}: ${evidence.join(', ')}`,
      );
      for (const marker of [
        'specialist-neurologist',
        'specialist-psychiatrist',
        'specialist-geriatrician',
        'failed-attempt-psychiatrist',
        'synthesis',
      ]) {
        assert.ok(evidence.includes(marker), `missing real tool execution marker: ${marker}`);
      }
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return requests and events');
}