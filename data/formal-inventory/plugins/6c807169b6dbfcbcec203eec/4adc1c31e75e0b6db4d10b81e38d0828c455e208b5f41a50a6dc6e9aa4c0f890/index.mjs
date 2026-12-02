// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'autoba-acr-feedback';
export const inject = ['systemPrompt'];

const PREFIX = 'autobaAcr';
const SERVICE_KEY = 'autobaAcrFeedback';
const SECTION_NAME = 'autoba-acr-feedback';
const CONTEXT_NAME = 'autoba-acr-feedback-context';

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_REPEATED_SIGNATURES = 2;
const MAX_CAPTURED_TEXT = 4000;
const MAX_PENDING_CALLS = 128;

const ERROR_RULES = [
  { code: 'command-not-found', pattern: /command not found|: not found\b|No such file or directory: '?[^\s']*'?:?\s*not found/i },
  { code: 'permission-denied', pattern: /permission denied|access denied|EACCES|operation not permitted/i },
  { code: 'missing-file', pattern: /no such file or directory|cannot open|cannot stat|file not found/i },
  { code: 'syntax-error', pattern: /syntax error|unexpected token|parse error|invalid syntax/i },
  { code: 'dependency-error', pattern: /conda|pip install|PackagesNotFoundError|ResolvePackageNotFound|ModuleNotFoundError|ImportError|UnsatisfiableError/i },
  { code: 'argument-error', pattern: /invalid argument|unrecognized argument|unknown option|usage:|missing required/i },
  { code: 'timeout', pattern: /timed out|timeout|killed after/i },
  { code: 'out-of-memory', pattern: /out of memory|oom-kill|Cannot allocate memory/i },
];

/**
 * Rendered trailing markers produced by the native execution tools (see the
 * bash/pwsh result renderer). Only markers at the very end of a result are
 * stripped; the rest stays as stdout/stderr text.
 */
const TRAILING_MARKERS = [
  { kind: 'exitCode', pattern: /^\[exit code: (-?\d+)\]$/ },
  { kind: 'timedOut', pattern: /^\[timed out after \d+ms\]$/ },
  { kind: 'stopped', pattern: /^\[stopped: [^\]]*\]$/ },
  { kind: 'signal', pattern: /^\[killed by signal: [^\]]+\]$/ },
  { kind: 'sandboxDenied', pattern: /^\[sandbox: .*\]$/ },
  { kind: 'stillRunning', pattern: /^\[still running after \d+ms;.*\]$/ },
  { kind: 'truncated', pattern: /^\[output truncated; full output: .*\]$/ },
  { kind: 'droppedOutput', pattern: /^\[some output was dropped.*\]$/ },
];

/** Tool names whose results carry process execution evidence. */
const EXECUTION_TOOL_PATTERN =
  /(^|[-_])(bash|sh|shell|zsh|pwsh|powershell|terminal|exec|execute|run|runner|command|process|python|node)([-_]|$)/i;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function clampText(value) {
  if (!isNonEmptyString(value)) return '';
  const text = value.trim();
  return text.length > MAX_CAPTURED_TEXT ? text.slice(0, MAX_CAPTURED_TEXT) : text;
}

function normalizePositiveInt(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const int = Math.floor(value);
  return int > 0 ? int : fallback;
}

function firstMeaningfulLine(text) {
  if (!isNonEmptyString(text)) return '';
  const line = text.split('\n').find((item) => item.trim().length > 0);
  return line ? line.trim() : '';
}

function appendLine(text, line) {
  if (!isNonEmptyString(text)) return line;
  return `${text}\n${line}`;
}

/**
 * Deterministic error detection over captured process output.
 * Returns { hasError, code, matchedText }.
 */
export function detectError(output) {
  if (output === null || output === undefined) {
    return { hasError: false, code: 'none', matchedText: '' };
  }
  if (typeof output !== 'string') {
    throw new TypeError('detectError expects a string, null or undefined');
  }
  const text = output;
  if (text.trim().length === 0) {
    return { hasError: false, code: 'none', matchedText: '' };
  }
  for (const rule of ERROR_RULES) {
    const match = rule.pattern.exec(text);
    if (match) {
      return { hasError: true, code: rule.code, matchedText: clampText(match[0]) };
    }
  }
  return { hasError: false, code: 'none', matchedText: '' };
}

/**
 * Combine stderr and stdout into a single classification result.
 * stderr takes precedence; stdout is only consulted when stderr is clean.
 * A tool result the host marks as errored (or a termination marker) is a
 * failure even when no known error text matches: it classifies as "unknown".
 */
export function classifyExecution({ stderr, stdout, exitCode, isError } = {}) {
  if (stderr !== undefined && stderr !== null && typeof stderr !== 'string') {
    throw new TypeError('stderr must be a string when provided');
  }
  if (stdout !== undefined && stdout !== null && typeof stdout !== 'string') {
    throw new TypeError('stdout must be a string when provided');
  }
  if (exitCode !== undefined && exitCode !== null && typeof exitCode !== 'number') {
    throw new TypeError('exitCode must be a number when provided');
  }
  if (isError !== undefined && isError !== null && typeof isError !== 'boolean') {
    throw new TypeError('isError must be a boolean when provided');
  }

  const stderrResult = detectError(stderr);
  const stdoutResult = detectError(stdout);
  const failedExit = typeof exitCode === 'number' && exitCode !== 0;

  if (stderrResult.hasError) {
    return { failed: true, code: stderrResult.code, source: 'stderr', matchedText: stderrResult.matchedText };
  }
  if (stdoutResult.hasError) {
    return { failed: true, code: stdoutResult.code, source: 'stdout', matchedText: stdoutResult.matchedText };
  }
  if (failedExit) {
    return { failed: true, code: 'nonzero-exit', source: 'exitCode', matchedText: `exit code ${exitCode}` };
  }
  if (isError === true) {
    const matchedText = firstMeaningfulLine(stderr) || firstMeaningfulLine(stdout);
    return { failed: true, code: 'unknown', source: 'isError', matchedText: clampText(matchedText) };
  }
  return { failed: false, code: 'none', source: 'none', matchedText: '' };
}

/**
 * Parse the model-facing text of one native tool result into the execution
 * evidence the ACR loop needs. The native bash/pwsh renderer emits stdout,
 * then an optional "[stderr]" section, then trailing status markers such as
 * "[exit code: N]"; the observer must not assume those fields exist on the
 * session event itself.
 */
export function parseToolResultText(text, isError = false) {
  if (text !== undefined && text !== null && typeof text !== 'string') {
    throw new TypeError('parseToolResultText expects a string, null or undefined');
  }
  const raw = typeof text === 'string' ? text : '';
  const lines = raw.length > 0 ? raw.split('\n') : [];
  const markers = [];
  while (lines.length > 0) {
    const last = lines[lines.length - 1];
    let matched = null;
    for (const marker of TRAILING_MARKERS) {
      const match = marker.pattern.exec(last);
      if (match) {
        matched = {
          kind: marker.kind,
          line: last,
          exitCode: marker.kind === 'exitCode' ? Number(match[1]) : undefined,
        };
        break;
      }
    }
    if (!matched) break;
    markers.unshift(matched);
    lines.pop();
  }

  const stderrIndex = lines.indexOf('[stderr]');
  let stdout = lines.join('\n');
  let stderr = '';
  if (stderrIndex >= 0) {
    stdout = lines.slice(0, stderrIndex).join('\n');
    stderr = lines.slice(stderrIndex + 1).join('\n');
  }

  let exitCode;
  let forcedFailure = isError === true;
  for (const marker of markers) {
    if (marker.kind === 'exitCode') {
      exitCode = marker.exitCode;
    } else if (
      marker.kind === 'timedOut' ||
      marker.kind === 'sandboxDenied' ||
      marker.kind === 'signal' ||
      marker.kind === 'stopped'
    ) {
      forcedFailure = true;
      stderr = appendLine(stderr, marker.line);
    }
  }

  // An infrastructure/tool error with only body text still carries failure
  // evidence; keep it as stderr so classification sees it.
  if (!stderr && forcedFailure && stdout) {
    stderr = stdout;
    stdout = '';
  }

  return {
    stdout: clampText(stdout),
    stderr: clampText(stderr),
    exitCode,
    isError: forcedFailure,
    hasProcessSignal: markers.length > 0 || stderrIndex >= 0,
  };
}

/** Model-visible text of one tool result message (text blocks only). */
function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function isExecutionTool(toolName) {
  if (!isNonEmptyString(toolName)) return false;
  return EXECUTION_TOOL_PATTERN.test(toolName);
}

/** Recover the command/code a tool call ran, plus a human task label. */
function describeToolCall(call) {
  let args = {};
  if (isNonEmptyString(call.arguments)) {
    try {
      const parsed = JSON.parse(call.arguments);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
    } catch {
      // Raw non-JSON arguments stay usable as the code text below.
    }
  }
  const candidates = [args.command, args.script, args.code, args.cmd, args.input, call.arguments];
  const code = candidates.find((value) => isNonEmptyString(value)) || '';
  const description = [args.description, args.task].find((value) => isNonEmptyString(value)) || '';
  const task = description || (isNonEmptyString(call.name) ? `execute ${call.name}` : 'bioinformatics sub-task');
  return { code: clampText(code), task };
}

/**
 * Stable signature for an error so repeated identical failures can be detected.
 */
export function errorSignature(classification) {
  if (!classification || typeof classification !== 'object') {
    throw new TypeError('errorSignature expects a classification object');
  }
  if (!classification.failed) return '';
  const code = typeof classification.code === 'string' ? classification.code : 'unknown';
  const matched = typeof classification.matchedText === 'string' ? classification.matchedText : '';
  return createHash('sha256').update(`${code}\u0000${matched}`).digest('hex').slice(0, 16);
}

/**
 * Pure repair-loop state machine. Given the previous state and a new
 * classification, decide whether to retry, stop, or mark success.
 */
export function nextRepairState(previousState, classification, options = {}) {
  const maxAttempts = normalizePositiveInt(options.maxAttempts, DEFAULT_MAX_ATTEMPTS);
  const maxRepeatedSignatures = normalizePositiveInt(
    options.maxRepeatedSignatures,
    DEFAULT_MAX_REPEATED_SIGNATURES,
  );

  const state = previousState && typeof previousState === 'object'
    ? {
        attempts: Number.isInteger(previousState.attempts) && previousState.attempts >= 0 ? previousState.attempts : 0,
        consecutiveFailures:
          Number.isInteger(previousState.consecutiveFailures) && previousState.consecutiveFailures >= 0
            ? previousState.consecutiveFailures
            : 0,
        signatureCounts:
          previousState.signatureCounts && typeof previousState.signatureCounts === 'object'
            ? { ...previousState.signatureCounts }
            : {},
        lastCode: typeof previousState.lastCode === 'string' ? previousState.lastCode : 'none',
        status: typeof previousState.status === 'string' ? previousState.status : 'pending',
      }
    : { attempts: 0, consecutiveFailures: 0, signatureCounts: {}, lastCode: 'none', status: 'pending' };

  if (!classification || typeof classification !== 'object') {
    throw new TypeError('nextRepairState expects a classification object');
  }

  if (!classification.failed) {
    return {
      ...state,
      attempts: state.attempts + 1,
      consecutiveFailures: 0,
      lastCode: 'none',
      status: 'succeeded',
      action: 'stop',
      reason: 'execution-succeeded',
    };
  }

  const signature = errorSignature(classification);
  const signatureCounts = { ...state.signatureCounts };
  signatureCounts[signature] = (signatureCounts[signature] || 0) + 1;
  const attempts = state.attempts + 1;
  const consecutiveFailures = state.consecutiveFailures + 1;
  const repeated = signatureCounts[signature] >= maxRepeatedSignatures;

  let status = 'retrying';
  let action = 'retry';
  let reason = 'new-error';

  if (repeated) {
    status = 'escalated';
    action = 'stop';
    reason = 'repeated-error-signature';
  } else if (attempts >= maxAttempts) {
    status = 'exhausted';
    action = 'stop';
    reason = 'max-attempts-reached';
  }

  return {
    attempts,
    consecutiveFailures,
    signatureCounts,
    lastCode: typeof classification.code === 'string' ? classification.code : 'unknown',
    status,
    action,
    reason,
  };
}

/**
 * Build the repair prompt fragment that would be appended to a code
 * regeneration prompt. Deterministic string assembly only.
 */
export function buildRepairPrompt({ task, code, classification, attempt } = {}) {
  if (!isNonEmptyString(task)) {
    throw new TypeError('buildRepairPrompt requires a non-empty task string');
  }
  if (!classification || typeof classification !== 'object' || !classification.failed) {
    throw new TypeError('buildRepairPrompt requires a failed classification');
  }
  const attemptNumber = Number.isInteger(attempt) && attempt > 0 ? attempt : 1;
  const codeText = isNonEmptyString(code) ? clampText(code) : '(no code captured)';
  const errorText = isNonEmptyString(classification.matchedText) ? classification.matchedText : '(no matched text)';
  const codeLabel = typeof classification.code === 'string' ? classification.code : 'unknown';
  return [
    `Repair attempt ${attemptNumber} for task: ${task.trim()}`,
    `Detected error class: ${codeLabel}`,
    `Detected error text: ${errorText}`,
    'Previous code:',
    codeText,
    'Regenerate the code so that it executes without errors.',
  ].join('\n');
}

function extractOutputText(payload) {
  if (!payload || typeof payload !== 'object') {
    return { stderr: '', stdout: '', exitCode: undefined, isError: false };
  }
  const stderr = typeof payload.stderr === 'string' ? payload.stderr : '';
  const stdout = typeof payload.stdout === 'string' ? payload.stdout : '';
  const exitCode = typeof payload.exitCode === 'number' ? payload.exitCode : undefined;
  const isError = payload.isError === true;
  return { stderr, stdout, exitCode, isError };
}

function summarizeSession(record) {
  if (!record) return null;
  return {
    sessionId: record.sessionId,
    attempts: record.state.attempts,
    consecutiveFailures: record.state.consecutiveFailures,
    status: record.state.status,
    lastCode: record.state.lastCode,
    lastReason: record.lastReason,
    lastSignature: record.lastSignature,
    repairPrompt: record.lastRepairPrompt,
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply requires a DSH plugin context');
  }
  const options = config && typeof config === 'object' ? config : {};
  const maxAttempts = normalizePositiveInt(options.maxAttempts, DEFAULT_MAX_ATTEMPTS);
  const maxRepeatedSignatures = normalizePositiveInt(
    options.maxRepeatedSignatures,
    DEFAULT_MAX_REPEATED_SIGNATURES,
  );

  const records = new Map();
  const pendingCalls = new Map();

  function getRecord(sessionId) {
    let record = records.get(sessionId);
    if (!record) {
      record = {
        sessionId,
        state: { attempts: 0, consecutiveFailures: 0, signatureCounts: {}, lastCode: 'none', status: 'pending' },
        lastReason: 'initialized',
        lastSignature: '',
        lastRepairPrompt: '',
      };
      records.set(sessionId, record);
    }
    return record;
  }

  function recordExecution(sessionId, payload) {
    if (!isNonEmptyString(sessionId)) {
      throw new TypeError('recordExecution requires a sessionId');
    }
    const { stderr, stdout, exitCode, isError } = extractOutputText(payload);
    const classification = classifyExecution({ stderr, stdout, exitCode, isError });
    const record = getRecord(sessionId);
    const next = nextRepairState(record.state, classification, { maxAttempts, maxRepeatedSignatures });
    record.state = {
      attempts: next.attempts,
      consecutiveFailures: next.consecutiveFailures,
      signatureCounts: next.signatureCounts,
      lastCode: next.lastCode,
      status: next.status,
    };
    record.lastReason = next.reason;
    record.lastSignature = classification.failed ? errorSignature(classification) : '';
    if (classification.failed) {
      const task = isNonEmptyString(payload && payload.task) ? payload.task : 'bioinformatics sub-task';
      const code = isNonEmptyString(payload && payload.code) ? payload.code : '';
      record.lastRepairPrompt = buildRepairPrompt({
        task,
        code,
        classification,
        attempt: next.attempts,
      });
    } else {
      record.lastRepairPrompt = '';
    }
    return {
      classification,
      action: next.action,
      reason: next.reason,
      summary: summarizeSession(record),
    };
  }

  const service = {
    recordExecution,
    getSummary(sessionId) {
      if (!isNonEmptyString(sessionId)) return null;
      return summarizeSession(records.get(sessionId));
    },
    listSummaries() {
      return Array.from(records.values()).map(summarizeSession);
    },
    classifyExecution,
    detectError,
    buildRepairPrompt,
    reset(sessionId) {
      if (!isNonEmptyString(sessionId)) return false;
      return records.delete(sessionId);
    },
  };

  ctx.provide(SERVICE_KEY, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      text: () => {
        const summaries = service.listSummaries();
        if (summaries.length === 0) {
          return `${SECTION_NAME}: no execution attempts recorded yet.`;
        }
        const lines = summaries.map((s) => {
          const parts = [
            `session=${s.sessionId}`,
            `attempts=${s.attempts}`,
            `status=${s.status}`,
            `lastCode=${s.lastCode}`,
            `reason=${s.lastReason}`,
          ];
          if (s.repairPrompt) {
            parts.push(`repairPrompt=${JSON.stringify(s.repairPrompt)}`);
          }
          return `- ${parts.join(' ')}`;
        });
        return [`${SECTION_NAME} (deterministic, output-stream based):`, ...lines].join('\n');
      },
    });
  }

  // Per-session correlation between a tool call and its result. Session
  // events are the only real execution evidence available to the plugin.
  function rememberToolCall(sessionId, data) {
    if (!data || typeof data !== 'object') return;
    const callId = typeof data.callId === 'string' ? data.callId : '';
    if (!callId) return;
    let calls = pendingCalls.get(sessionId);
    if (!calls) {
      calls = new Map();
      pendingCalls.set(sessionId, calls);
    }
    calls.set(callId, {
      name: typeof data.name === 'string' ? data.name : '',
      arguments: typeof data.arguments === 'string' ? data.arguments : '',
    });
    while (calls.size > MAX_PENDING_CALLS) {
      const oldest = calls.keys().next().value;
      calls.delete(oldest);
    }
  }

  function observeToolResult(sessionId, data) {
    if (!data || typeof data !== 'object') return;
    const message = data.message;
    if (!message || typeof message !== 'object') return;
    const callId = typeof message.toolCallId === 'string'
      ? message.toolCallId
      : message.source && typeof message.source.callId === 'string'
        ? message.source.callId
        : '';
    const calls = pendingCalls.get(sessionId);
    const call = callId && calls ? calls.get(callId) : undefined;
    if (callId && calls) calls.delete(callId);

    const parsed = parseToolResultText(messageText(message), message.isError === true);
    const toolName = call ? call.name : '';
    if (!isExecutionTool(toolName) && !parsed.hasProcessSignal) return;

    const evidence = {
      stderr: parsed.stderr,
      stdout: parsed.stdout,
      exitCode: parsed.exitCode,
      isError: parsed.isError,
    };
    if (call) {
      const described = describeToolCall(call);
      if (described.code) evidence.code = described.code;
      if (described.task) evidence.task = described.task;
    }
    recordExecution(sessionId, evidence);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!session || !event || typeof event !== 'object') return;
      const sessionId = session.id || (session.header && session.header.id);
      if (!isNonEmptyString(sessionId)) return;
      try {
        if (event.type === 'tool/call') rememberToolCall(sessionId, event.data);
        else if (event.type === 'tool/result') observeToolResult(sessionId, event.data);
      } catch {
        // Observation must never break the host session.
      }
    });
  }
}