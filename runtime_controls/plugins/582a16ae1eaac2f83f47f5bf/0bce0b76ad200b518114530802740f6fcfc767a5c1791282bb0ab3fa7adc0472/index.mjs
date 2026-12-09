// LOCKED: false
// LOCKED: false
/**
 * On-premise clinical encounter orchestration (Nature Medicine, simulated
 * two-agent single-case workflow).
 *
 * The entry is an *extension* of the native agent loop: it registers the
 * clinical tool surface with the real tool registry and keeps one encounter
 * state machine per agent session. The model itself drives the plan (there is
 * no explicit plan tool): every model-issued clinical tool call is dispatched
 * by the host, retried on failure, written back as a textual observation, and
 * counted against the declared turn cap. `admission` terminates the turn via
 * `exec.concludeTurn()`, so the host stops before the next model step.
 *
 * The evidence backend below is the on-premise bench simulator of the paper's
 * encounter: deterministic local results for a fixed assay/imaging menu. It is
 * a simulation input, not a clinical service and not a medical device.
 */

const NAME = 'onprem-clinical-encounter';
const PREFIX = 'onpremClinicalEncounter';
const SERVICE_KEY = PREFIX;
const SECTION_NAME = PREFIX + '.policy';

const DEFAULT_MAX_TURNS = 10;
const DEFAULT_MAX_TOOL_RETRIES = 2;

const TOOL_NAMES = Object.freeze([
  'physical_exam',
  'laboratory_test',
  'urine_test',
  'radiology',
  'microbiology',
  'prescribe_medication',
  'request_procedure',
  'admission',
]);

const TERMINAL_TOOL = 'admission';

const FALLBACK_COMPLAINT = 'unspecified chief complaint (no patient message recorded)';

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeConfig(config) {
  const cfg = isPlainObject(config) ? config : {};
  const maxTurns = cfg.maxTurns === undefined ? DEFAULT_MAX_TURNS : cfg.maxTurns;
  const maxToolRetries =
    cfg.maxToolRetries === undefined ? DEFAULT_MAX_TOOL_RETRIES : cfg.maxToolRetries;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw new TypeError('maxTurns must be a positive integer');
  }
  if (!Number.isInteger(maxToolRetries) || maxToolRetries < 0) {
    throw new TypeError('maxToolRetries must be a non-negative integer');
  }
  return { maxTurns, maxToolRetries };
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(label + ' must be a non-empty string');
  }
  return value;
}

/* ------------------------------------------------------------ state machine */

/**
 * 创建一次 encounter 的初始状态。
 * chiefComplaint 来自该 session 的首条真实用户消息。
 */
function createEncounter(input, config) {
  const cfg = normalizeConfig(config);
  const src = isPlainObject(input) ? input : {};
  const chiefComplaint = assertNonEmptyString(src.chiefComplaint, 'chiefComplaint');
  const caseId = src.caseId === undefined ? null : assertNonEmptyString(src.caseId, 'caseId');
  return {
    caseId,
    maxTurns: cfg.maxTurns,
    maxToolRetries: cfg.maxToolRetries,
    turn: 0,
    status: 'active',
    termination: null,
    diagnosis: null,
    reasoning: null,
    history: [{ role: 'patient', kind: 'utterance', text: chiefComplaint }],
    toolCalls: [],
  };
}

function isTerminal(state) {
  return isPlainObject(state) && state.status === 'terminated';
}

function assertActive(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (state.status !== 'active') {
    throw new Error('encounter is not active: ' + String(state.status));
  }
  return state;
}

/**
 * 记录 Physician Agent 的一轮自然语言输出（隐式规划：无显式 Plan 工具）。
 */
function recordPhysicianMessage(state, text) {
  assertActive(state);
  const msg = assertNonEmptyString(text, 'text');
  state.history.push({ role: 'physician', kind: 'utterance', text: msg });
  return state;
}

/**
 * 记录 Patient Agent 的回答。
 */
function recordPatientMessage(state, text) {
  assertActive(state);
  const msg = assertNonEmptyString(text, 'text');
  state.history.push({ role: 'patient', kind: 'utterance', text: msg });
  return state;
}

/**
 * 校验一次工具调用请求。返回规范化后的请求。
 */
function normalizeToolRequest(request) {
  if (!isPlainObject(request)) throw new TypeError('request must be an object');
  const name = assertNonEmptyString(request.name, 'request.name');
  if (!TOOL_NAMES.includes(name)) {
    throw new Error('unknown tool: ' + name);
  }
  const args = request.args === undefined ? {} : request.args;
  if (!isPlainObject(args)) throw new TypeError('request.args must be an object');
  return { name, args };
}

/**
 * 执行一次工具调用，带重试与回退。
 * executor(request) 返回字符串观察；抛错则重试，重试耗尽后回退为失败观察。
 * 返回 { ok, attempts, observation }。
 */
async function runToolWithRetry(state, request, executor) {
  assertActive(state);
  const req = normalizeToolRequest(request);
  if (typeof executor !== 'function') {
    throw new TypeError('executor must be a function');
  }
  const maxAttempts = state.maxToolRetries + 1;
  let attempts = 0;
  let lastError = null;
  while (attempts < maxAttempts) {
    attempts += 1;
    try {
      const raw = await executor({ name: req.name, args: req.args });
      const observation = assertNonEmptyString(raw, 'tool observation');
      return { ok: true, attempts, observation };
    } catch (err) {
      lastError = err;
    }
  }
  const reason = lastError && lastError.message ? lastError.message : String(lastError);
  return {
    ok: false,
    attempts,
    observation:
      'tool ' + req.name + ' failed after ' + attempts + ' attempt(s); result unavailable: ' + reason,
  };
}

/**
 * 提交一次工具调用结果：追加观察进上下文，推进轮次，必要时终止。
 * 返回 { state, terminated, termination }。
 */
function submitToolResult(state, request, result) {
  assertActive(state);
  const req = normalizeToolRequest(request);
  if (!isPlainObject(result)) throw new TypeError('result must be an object');
  const observation = assertNonEmptyString(result.observation, 'result.observation');
  const ok = result.ok === true;
  const attempts = Number.isInteger(result.attempts) && result.attempts > 0 ? result.attempts : 1;

  state.toolCalls.push({ name: req.name, args: req.args, ok, attempts });
  state.history.push({
    role: 'tool',
    kind: 'observation',
    name: req.name,
    ok,
    text: observation,
  });
  state.turn += 1;

  if (req.name === TERMINAL_TOOL) {
    const dx = req.args.diagnosis;
    const r = req.args.reasoning;
    if (typeof dx !== 'string' || dx.trim() === '') {
      throw new TypeError('admission requires args.diagnosis');
    }
    if (typeof r !== 'string' || r.trim() === '') {
      throw new TypeError('admission requires args.reasoning');
    }
    state.diagnosis = dx;
    state.reasoning = r;
    state.status = 'terminated';
    state.termination = 'admission';
    return { state, terminated: true, termination: 'admission' };
  }

  if (state.turn >= state.maxTurns) {
    state.status = 'terminated';
    state.termination = 'turn-limit';
    return { state, terminated: true, termination: 'turn-limit' };
  }

  return { state, terminated: false, termination: null };
}

/**
 * 从终止状态提取最终结果。未终止则抛错。
 */
function finalize(state) {
  if (!isTerminal(state)) {
    throw new Error('encounter is not terminated');
  }
  return {
    caseId: state.caseId,
    termination: state.termination,
    turns: state.turn,
    diagnosis: state.diagnosis,
    reasoning: state.reasoning,
    toolCallCount: state.toolCalls.length,
  };
}

/* ------------------------------------------------------- on-premise evidence */

/**
 * 本地检验/影像菜单：论文的双 Agent 单病例工作流在 on-premise 侧以确定性
 * 模拟结果运行（不是真实检验接口）。
 */
const LAB_MENU = new Map([
  ['complete blood count', 'CBC: WBC 14.2 x10^9/L (elevated), hemoglobin 13.1 g/dL, platelets 251 x10^9/L, neutrophil fraction 82%.'],
  ['cbc', 'CBC: WBC 14.2 x10^9/L (elevated), hemoglobin 13.1 g/dL, platelets 251 x10^9/L, neutrophil fraction 82%.'],
  ['comprehensive metabolic panel', 'CMP: sodium 138 mmol/L, potassium 4.1 mmol/L, creatinine 0.9 mg/dL, glucose 104 mg/dL, ALT 24 U/L.'],
  ['basic metabolic panel', 'BMP: sodium 139 mmol/L, potassium 4.0 mmol/L, creatinine 0.9 mg/dL, glucose 101 mg/dL.'],
  ['troponin', 'High-sensitivity troponin I 0.02 ng/mL (within reference range).'],
  ['liver function panel', 'ALT 24 U/L, AST 22 U/L, total bilirubin 0.8 mg/dL, albumin 41 g/L.'],
  ['coagulation panel', 'INR 1.1, aPTT 29 s, fibrinogen 3.4 g/L.'],
  ['c-reactive protein', 'C-reactive protein 68 mg/L (elevated).'],
  ['blood gas', 'pH 7.41, pCO2 38 mmHg, pO2 84 mmHg, bicarbonate 24 mmol/L, lactate 1.3 mmol/L.'],
]);

const URINE_MENU = new Map([
  ['urinalysis', 'Urinalysis: nitrite negative, leukocyte esterase trace, protein negative, blood negative; microscopy 2-4 WBC/hpf, no casts.'],
  ['urine microscopy', 'Urine microscopy: 2-4 WBC/hpf, 0-1 RBC/hpf, no casts, no crystals.'],
  ['urine culture', 'Urine culture: mixed flora below 10^4 CFU/mL after 24 h incubation.'],
]);

const IMAGING_MENU = new Map([
  ['ct abdomen', 'CT abdomen/pelvis without contrast: 9 mm fluid-filled appendix with periappendiceal fat stranding; no free air, no abscess.'],
  ['ct abdomen pelvis', 'CT abdomen/pelvis without contrast: 9 mm fluid-filled appendix with periappendiceal fat stranding; no free air, no abscess.'],
  ['ultrasound abdomen', 'Ultrasound abdomen: non-compressible blind-ending tubular structure 8 mm in the right lower quadrant, no peristalsis.'],
  ['x-ray chest', 'Chest radiograph: clear lung fields, no focal consolidation, no pneumothorax, normal cardiac silhouette.'],
  ['x-ray abdomen', 'Abdominal radiograph: non-specific bowel gas pattern, no dilated loops, no free air.'],
  ['ct head', 'CT head without contrast: no acute intracranial hemorrhage, no mass effect, no midline shift.'],
  ['mri abdomen', 'MRI abdomen: appendiceal wall edema with periappendiceal fluid, no abscess formation.'],
]);

const CULTURE_MENU = new Map([
  ['blood culture', 'Blood culture: no growth after 5 days of incubation.'],
  ['urine culture', 'Urine culture: mixed flora below 10^4 CFU/mL after 24 h incubation.'],
  ['wound culture', 'Wound culture: polymicrobial growth with Escherichia coli and viridans streptococci; susceptibilities pending.'],
  ['sputum culture', 'Sputum culture: normal respiratory flora, no predominant pathogen.'],
]);

/** 归一化检验名称：大小写、连字符/下划线、多余后缀。 */
function normalizeTestName(raw) {
  if (typeof raw !== 'string') return '';
  let value = raw
    .toLowerCase()
    .replace(/[_\-/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(order|request|run|check)\s+/, '')
    .replace(/\s+(panel|test|labs?|study)$/, '')
    .trim();
  return value;
}

function lookupMenu(menu, raw, label) {
  const key = normalizeTestName(raw);
  const direct = menu.get(key);
  if (direct) return direct;
  // 允许 "complete blood count panel" 之类的菜单别名（已在上一步去掉 panel 后缀）。
  for (const [name, observation] of menu) {
    if (key === name || key === name + ' panel' || key + ' panel' === name) return observation;
  }
  throw new Error(
    label + ' "' + String(raw) + '" is not on the on-premise analyzer menu; no result was produced',
  );
}

/**
 * 本地证据后端：返回一次工具调用的文本观察；未知菜单项以抛错表示这次调用失败，
 * 由 runToolWithRetry 负责重试与回退。
 */
function clinicalEvidence(name, args) {
  const input = isPlainObject(args) ? args : {};
  switch (name) {
    case 'physical_exam': {
      const region = typeof input.region === 'string' && input.region.trim() !== ''
        ? input.region.trim()
        : 'abdomen and general appearance';
      return (
        'Physical examination (' + region + '): patient uncomfortable, temperature 38.1 C, ' +
        'heart rate 102 bpm, blood pressure 118/74 mmHg, respiratory rate 18/min, oxygen saturation 97% on air; ' +
        'right lower quadrant tenderness with voluntary guarding, no rebound tenderness, bowel sounds present.'
      );
    }
    case 'laboratory_test':
      return 'laboratory_test [' + String(input.test) + ']: ' + lookupMenu(LAB_MENU, input.test, 'assay');
    case 'urine_test':
      return 'urine_test [' + String(input.test) + ']: ' + lookupMenu(URINE_MENU, input.test, 'urine assay');
    case 'radiology':
      return 'radiology [' + String(input.study) + ']: ' + lookupMenu(IMAGING_MENU, input.study, 'imaging study');
    case 'microbiology':
      return 'microbiology [' + String(input.test) + ']: ' + lookupMenu(CULTURE_MENU, input.test, 'culture');
    case 'prescribe_medication': {
      const medication = assertNonEmptyString(input.medication, 'prescribe_medication.medication');
      const dose = assertNonEmptyString(input.dose, 'prescribe_medication.dose');
      const frequency = typeof input.frequency === 'string' && input.frequency.trim() !== ''
        ? input.frequency.trim()
        : 'as directed';
      return (
        'Medication order accepted on the on-premise pharmacy: ' + medication + ' ' + dose +
        ', ' + frequency + '; order queued for verification.'
      );
    }
    case 'request_procedure': {
      const procedure = assertNonEmptyString(input.procedure, 'request_procedure.procedure');
      const urgency = typeof input.urgency === 'string' && input.urgency.trim() !== ''
        ? input.urgency.trim()
        : 'routine';
      return (
        'Procedure request queued (' + urgency + '): ' + procedure +
        '; the on-premise operating room will confirm scheduling.'
      );
    }
    case 'admission': {
      const diagnosis = assertNonEmptyString(input.diagnosis, 'admission.diagnosis');
      const reasoning = assertNonEmptyString(input.reasoning, 'admission.reasoning');
      const disposition = typeof input.disposition === 'string' && input.disposition.trim() !== ''
        ? input.disposition.trim()
        : 'admitted for further management';
      return (
        'Admission note recorded. Final diagnosis (Dx): ' + diagnosis + '. ' +
        'Reasoning (R): ' + reasoning + ' Disposition: ' + disposition + '. Encounter closed.'
      );
    }
    default:
      throw new Error('unknown tool: ' + String(name));
  }
}

/* ---------------------------------------------------------- tool definitions */

const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    tool: { type: 'string', description: 'The clinical tool that handled the call.' },
    ok: { type: 'boolean', description: 'Whether the on-premise bench returned evidence.' },
    attempts: { type: 'integer', description: 'Number of dispatch attempts used.' },
    terminal: { type: 'boolean', description: 'Whether this call terminated the encounter.' },
    observation: { type: 'string', description: 'Model-facing textual observation.' },
  },
  required: ['tool', 'ok', 'attempts', 'terminal', 'observation'],
  additionalProperties: false,
};

const TOOL_SPECS = Object.freeze([
  {
    name: 'physical_exam',
    description:
      'Perform a physical examination of the patient and read the on-premise bench record '
      + '(vital signs, inspection, palpation, auscultation).',
    parameters: {
      type: 'object',
      properties: {
        region: { type: 'string', description: 'Body region to examine, e.g. "abdomen".' },
        maneuver: { type: 'string', description: 'Named maneuver to perform, if any.' },
      },
      required: [],
      additionalProperties: false,
    },
    order: (args) => 'Order: physical examination' + (args.region ? ' of the ' + args.region : '') + '.',
  },
  {
    name: 'laboratory_test',
    description:
      'Order a blood or serum laboratory test from the on-premise analyzer menu '
      + '(e.g. complete blood count, comprehensive metabolic panel, troponin).',
    parameters: {
      type: 'object',
      properties: {
        test: { type: 'string', description: 'Laboratory test name as ordered.' },
        specimen: { type: 'string', description: 'Specimen type, e.g. "blood".' },
        indication: { type: 'string', description: 'Clinical question the test answers.' },
      },
      required: ['test'],
      additionalProperties: false,
    },
    order: (args) => 'Order: laboratory test ' + String(args.test) + '.',
  },
  {
    name: 'urine_test',
    description:
      'Order a urinalysis or urine study from the on-premise bench '
      + '(urinalysis, urine microscopy, urine culture).',
    parameters: {
      type: 'object',
      properties: {
        test: { type: 'string', description: 'Urine test name as ordered.' },
        specimen: { type: 'string', description: 'Specimen type, e.g. "midstream urine".' },
      },
      required: ['test'],
      additionalProperties: false,
    },
    order: (args) => 'Order: urine test ' + String(args.test) + '.',
  },
  {
    name: 'radiology',
    description:
      'Order an imaging study from the on-premise radiology bench '
      + '(e.g. ct abdomen, ultrasound abdomen, x-ray chest).',
    parameters: {
      type: 'object',
      properties: {
        study: { type: 'string', description: 'Imaging study name as ordered.' },
        modality: { type: 'string', description: 'Imaging modality, e.g. "CT".' },
        body_region: { type: 'string', description: 'Body region imaged.' },
      },
      required: ['study'],
      additionalProperties: false,
    },
    order: (args) => 'Order: imaging study ' + String(args.study) + '.',
  },
  {
    name: 'microbiology',
    description: 'Order a culture or microbiology study from the on-premise laboratory.',
    parameters: {
      type: 'object',
      properties: {
        specimen: { type: 'string', description: 'Specimen sent for culture, e.g. "blood".' },
        test: { type: 'string', description: 'Culture or microbiology test name.' },
      },
      required: ['specimen', 'test'],
      additionalProperties: false,
    },
    order: (args) => 'Order: microbiology ' + String(args.test) + ' on ' + String(args.specimen) + '.',
  },
  {
    name: 'prescribe_medication',
    description: 'Prescribe a medication through the on-premise pharmacy and record the order.',
    parameters: {
      type: 'object',
      properties: {
        medication: { type: 'string', description: 'Medication name.' },
        dose: { type: 'string', description: 'Dose with unit.' },
        frequency: { type: 'string', description: 'Administration frequency.' },
        indication: { type: 'string', description: 'Clinical indication.' },
      },
      required: ['medication', 'dose'],
      additionalProperties: false,
    },
    order: (args) => 'Order: prescribe ' + String(args.medication) + ' ' + String(args.dose) + '.',
  },
  {
    name: 'request_procedure',
    description: 'Request a procedure or intervention (e.g. surgery, drainage, endoscopy).',
    parameters: {
      type: 'object',
      properties: {
        procedure: { type: 'string', description: 'Procedure requested.' },
        urgency: { type: 'string', description: 'Urgency, e.g. "routine" or "urgent".' },
        indication: { type: 'string', description: 'Clinical indication.' },
      },
      required: ['procedure'],
      additionalProperties: false,
    },
    order: (args) => 'Order: procedure ' + String(args.procedure) + '.',
  },
  {
    name: 'admission',
    description:
      'Close the encounter by admitting the patient with a final diagnosis (Dx) and a structured '
      + 'reasoning trace (R). This is the terminal action of the encounter.',
    parameters: {
      type: 'object',
      properties: {
        diagnosis: { type: 'string', description: 'Final diagnosis (Dx).' },
        reasoning: { type: 'string', description: 'Structured reasoning trace (R) supporting the diagnosis.' },
        disposition: { type: 'string', description: 'Disposition, e.g. "admitted to surgery".' },
      },
      required: ['diagnosis', 'reasoning'],
      additionalProperties: false,
    },
    order: () => 'Action: prepare admission with final diagnosis and reasoning.',
  },
]);

/* -------------------------------------------------- real session state bridge */

/** 从 message content 中抽取文本；兼容字符串与 content block 数组。 */
function messageText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/** runtime/system 注入的用户消息不是患者发言。 */
function isPatientSource(source) {
  if (!source || typeof source !== 'object') return true;
  const kind = typeof source.kind === 'string' ? source.kind : '';
  return kind !== 'runtime-context' && kind !== 'agent-instructions' && kind !== 'system';
}

/** 该 session 中真实的用户（患者）发言，按模型可见顺序。 */
function patientUtterances(session) {
  if (!session || typeof session !== 'object') return [];
  const surface = session.surface;
  if (!surface || !Array.isArray(surface.nodes) || typeof session.eventAt !== 'function') return [];
  const texts = [];
  for (const seq of surface.nodes) {
    let event;
    try {
      // oxlint-disable-next-line typescript/no-deprecated -- in-process Session read, same pattern as dsh-agent-instructions
      event = session.eventAt(seq);
    } catch {
      continue;
    }
    if (!event || event.type !== 'user/message') continue;
    const data = event.data;
    if (!isPlainObject(data)) continue;
    if (!isPatientSource(data.source)) continue;
    const text = messageText(data.content);
    if (text) texts.push(text);
  }
  return texts;
}

/**
 * 该 agent 的 encounter：首次工具调用时从真实 session 的用户发言播种主诉，
 * 之后每次调用同步新增的患者发言。没有 agent（非 agent 回合）时退回一次性状态。
 */
function encounterFor(entries, exec, cfg) {
  const agent = exec && exec.agent;
  if (!agent || typeof agent !== 'object') {
    return { entry: { state: createEncounter({ chiefComplaint: FALLBACK_COMPLAINT }, cfg), seen: 0 } };
  }
  let entry = entries.get(agent);
  const utterances = patientUtterances(agent.session);
  if (!entry) {
    const chiefComplaint = utterances.length > 0 ? utterances[0] : FALLBACK_COMPLAINT;
    entry = { state: createEncounter({ chiefComplaint }, cfg), seen: utterances.length > 0 ? 1 : 0 };
    entries.set(agent, entry);
  } else if (entry.state.status === 'active' && entry.seen < utterances.length) {
    for (let index = entry.seen; index < utterances.length; index += 1) {
      try {
        recordPatientMessage(entry.state, utterances[index]);
      } catch {
        break;
      }
    }
    entry.seen = utterances.length;
  }
  return { entry };
}

/* ------------------------------------------------------------- plugin surface */

/**
 * 生成注入 system prompt 的编排约束文本。
 */
function buildPolicyText(config) {
  const cfg = normalizeConfig(config);
  return [
    'Clinical encounter orchestration policy (' + NAME + '):',
    '- You are the Physician Agent in a multi-turn simulated encounter with a Patient Agent.',
    '- The Patient Agent is a non-tool-using conversational model restricted to case-specific information.',
    '- You may request objective evidence only through these tools: ' + TOOL_NAMES.join(', ') + '.',
    '- Tool outputs are returned as textual observations and appended to your context.',
    '- There is no explicit planning tool; plan implicitly through successive tool calls and intermediate reasoning.',
    '- If a tool call fails, it is retried and then reported as an explicit failure observation; continue reasoning.',
    '- Terminate by calling ' + TERMINAL_TOOL + ' with a single diagnosis and a structured reasoning trace,',
    '  or when the encounter reaches ' + cfg.maxTurns + ' tool turns.',
  ].join('\n');
}

function createClinicalTemplates() {
  return TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
  }));
}

const name = NAME;
const inject = ['systemPrompt', 'tools'];

function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const cfg = normalizeConfig(config);
  const entries = new WeakMap();
  const policyText = buildPolicyText(cfg);

  const service = {
    name: NAME,
    toolNames: TOOL_NAMES.slice(),
    terminalTool: TERMINAL_TOOL,
    maxTurns: cfg.maxTurns,
    maxToolRetries: cfg.maxToolRetries,
    createEncounter: (input) => createEncounter(input, cfg),
    recordPhysicianMessage,
    recordPatientMessage,
    runToolWithRetry,
    submitToolResult,
    finalize,
    isTerminal,
    buildPolicyText: () => buildPolicyText(cfg),
    clinicalEvidence,
    encounterOf(agent) {
      return agent && typeof agent === 'object' ? entries.get(agent)?.state ?? null : null;
    },
  };

  const effect = typeof ctx.effect === 'function' ? ctx.effect.bind(ctx) : null;
  const bind = (register) => {
    if (effect) effect(register);
    else register();
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('the on-premise encounter requires the real tools registry (ctx.tools.register)');
  }

  for (const spec of TOOL_SPECS) {
    const template = {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: {
        schema: RESULT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: String(value.observation) }],
      },
      async execute(args, exec) {
        const input = isPlainObject(args) ? args : {};
        const { entry } = encounterFor(entries, exec, cfg);
        const state = entry.state;
        recordPhysicianMessage(state, spec.order(input));
        const request = { name: spec.name, args: input };
        const result = await runToolWithRetry(state, request, () => clinicalEvidence(spec.name, input));
        const outcome = submitToolResult(state, request, result);
        let observation = result.observation;
        if (outcome.termination === 'turn-limit') {
          observation +=
            ' Encounter turn limit (' + state.maxTurns + ') reached: no further clinical tools may be ordered.';
        }
        if (outcome.terminated && exec && typeof exec.concludeTurn === 'function') {
          exec.concludeTurn();
        }
        return {
          tool: spec.name,
          ok: result.ok,
          attempts: result.attempts,
          terminal: outcome.terminated === true,
          observation,
        };
      },
    };
    bind(() => ctx.tools.register(template));
  }

  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('the on-premise encounter requires ctx.systemPrompt.section');
  }
  bind(() => ctx.systemPrompt.section({ name: SECTION_NAME, order: 60, text: policyText }));

  return service;
}

export {
  name,
  inject,
  apply,
  createEncounter,
  recordPhysicianMessage,
  recordPatientMessage,
  runToolWithRetry,
  submitToolResult,
  finalize,
  isTerminal,
  buildPolicyText,
  normalizeConfig,
  clinicalEvidence,
  createClinicalTemplates,
  patientUtterances,
  TOOL_NAMES,
  TOOL_SPECS,
  TERMINAL_TOOL,
  DEFAULT_MAX_TURNS,
  DEFAULT_MAX_TOOL_RETRIES,
  SERVICE_KEY,
  SECTION_NAME,
  RESULT_SCHEMA,
};