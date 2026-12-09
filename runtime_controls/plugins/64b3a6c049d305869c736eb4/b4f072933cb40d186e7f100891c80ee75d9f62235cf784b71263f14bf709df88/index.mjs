// LOCKED: false
// LOCKED: false
// AutoZyme task memory (contextMemory extension).
// File-backed, versioned per-task memory: the deterministic zyme bookkeeping
// (task directory, frozen metadata/gates, scripts, benchmarks, accept/reject/
// rollback trajectory, audit provenance) lives on disk, and each optimization
// round re-reads it into the dynamic system prompt instead of relying on
// conversation history. The extension does not drive the agent loop.
import { mkdir, readFile, writeFile, appendFile, readdir, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

export const name = 'autozyme-task-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'autozyme-task-memory';
const TASK_DIR = '.zyme';
const REVISION_LOG = 'revisions.jsonl';
const AUDIT_LOG = 'audit.jsonl';
const META_FILE = 'task.json';
const MAX_RECENT = 5;
const MAX_CANDIDATES = 3;
const MAX_BENCHMARKS = 3;

// ---------- pure logic ----------

export function normalizeTaskId(taskId) {
  if (typeof taskId !== 'string') throw new TypeError('taskId must be a string');
  const trimmed = taskId.trim();
  if (trimmed.length === 0) throw new Error('taskId must be non-empty');
  if (trimmed.length > 128) throw new Error('taskId too long');
  // Path-segment checks run before the character class so that '.' and '..'
  // are reported as traversal attempts rather than generic format failures.
  if (trimmed === '.' || trimmed === '..') throw new Error('taskId must not be a path segment');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)) {
    throw new Error('taskId must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/');
  }
  return trimmed;
}

export function taskLayout(rootDir, taskId) {
  const id = normalizeTaskId(taskId);
  if (typeof rootDir !== 'string' || rootDir.length === 0) throw new TypeError('rootDir must be a non-empty string');
  const base = resolve(rootDir, TASK_DIR, id);
  return {
    taskId: id,
    base,
    meta: join(base, META_FILE),
    revisions: join(base, REVISION_LOG),
    audit: join(base, AUDIT_LOG),
    scripts: join(base, 'scripts'),
    benchmarks: join(base, 'benchmarks'),
    candidates: join(base, 'candidates'),
  };
}

export function assertInside(base, target) {
  const b = resolve(base);
  const t = resolve(target);
  if (t !== b && !t.startsWith(b + sep)) throw new Error('path escapes task directory: ' + t);
  return t;
}

export function makeRevision({ round, action, hypothesis, metrics, note } = {}) {
  if (!Number.isInteger(round) || round < 0) throw new TypeError('round must be a non-negative integer');
  if (!['accept', 'reject', 'rollback'].includes(action)) throw new Error('action must be accept|reject|rollback');
  if (hypothesis !== undefined && typeof hypothesis !== 'string') throw new TypeError('hypothesis must be a string');
  if (metrics !== undefined && (metrics === null || typeof metrics !== 'object' || Array.isArray(metrics))) {
    throw new TypeError('metrics must be a plain object');
  }
  if (note !== undefined && typeof note !== 'string') throw new TypeError('note must be a string');
  return {
    round,
    action,
    hypothesis: hypothesis ?? '',
    metrics: metrics ?? {},
    note: note ?? '',
    at: new Date().toISOString(),
  };
}

export function parseJsonl(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const out = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (s.length === 0) continue;
    out.push(JSON.parse(s));
  }
  return out;
}

export function serializeJsonl(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  return records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
}

// Replay revisions to determine which rounds are currently accepted. Rejected
// rounds stay in the trajectory but never enter the accepted set.
export function acceptedRounds(revisions) {
  if (!Array.isArray(revisions)) throw new TypeError('revisions must be an array');
  const accepted = new Set();
  for (const r of revisions) {
    if (!r || typeof r !== 'object') throw new TypeError('revision must be an object');
    if (r.action === 'accept') accepted.add(r.round);
    else if (r.action === 'rollback') accepted.delete(r.round);
  }
  return [...accepted].sort((a, b) => a - b);
}

export function latestRound(revisions) {
  if (!Array.isArray(revisions)) throw new TypeError('revisions must be an array');
  let max = -1;
  for (const r of revisions) {
    if (r && Number.isInteger(r.round) && r.round > max) max = r.round;
  }
  return max;
}

export function recentRevisions(revisions, limit = MAX_RECENT) {
  if (!Array.isArray(revisions)) throw new TypeError('revisions must be an array');
  if (!Number.isInteger(limit) || limit < 0) throw new TypeError('limit must be a non-negative integer');
  return revisions.slice(Math.max(0, revisions.length - limit));
}

export function makeAuditFinding({ severity, mechanism, detail } = {}) {
  if (!['high', 'medium', 'low'].includes(severity)) throw new Error('severity must be high|medium|low');
  if (typeof mechanism !== 'string' || mechanism.length === 0) throw new TypeError('mechanism must be a non-empty string');
  if (detail !== undefined && typeof detail !== 'string') throw new TypeError('detail must be a string');
  return { severity, mechanism, detail: detail ?? '', at: new Date().toISOString() };
}

function mapRecord(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.name !== 'string' || entry.name.length === 0) return null;
  return entry;
}

// Render the model-visible task memory. Every round re-reads meta, frozen
// gates, frozen scripts, recent benchmark results, the replayed trajectory,
// the audit summary and the current candidate suggestions.
export function renderContext({ taskId, meta, revisions, audit, candidates, scripts, benchmarks } = {}) {
  const id = normalizeTaskId(taskId);
  const lines = [];
  lines.push('Task memory for ' + id + ' (file-backed, versioned).');
  if (meta && typeof meta === 'object') {
    lines.push('Target function: ' + String(meta.targetFunction ?? 'unknown'));
    if (meta.gates && typeof meta.gates === 'object') {
      lines.push('Frozen gates: ' + JSON.stringify(meta.gates));
    }
  }
  const scriptList = (Array.isArray(scripts) ? scripts : []).filter((s) => typeof s === 'string' && s.length > 0);
  if (scriptList.length) {
    lines.push('Frozen scripts: ' + scriptList.join(', '));
  }
  const benchList = (Array.isArray(benchmarks) ? benchmarks : []).map(mapRecord).filter(Boolean);
  if (benchList.length) {
    lines.push('Recent benchmarks:');
    for (const entry of benchList.slice(-MAX_BENCHMARKS)) {
      let summary;
      try {
        summary = JSON.stringify(entry.result ?? null);
      } catch {
        summary = 'unserializable';
      }
      lines.push('  - ' + entry.name + ': ' + summary);
    }
  }
  const revs = Array.isArray(revisions) ? revisions : [];
  const acc = acceptedRounds(revs);
  lines.push('Accepted rounds: ' + (acc.length ? acc.join(', ') : 'none'));
  const recent = recentRevisions(revs, MAX_RECENT);
  if (recent.length) {
    lines.push('Recent rounds:');
    for (const r of recent) {
      lines.push('  - round ' + r.round + ' ' + r.action + (r.hypothesis ? ': ' + r.hypothesis : ''));
    }
  }
  const findings = Array.isArray(audit) ? audit : [];
  const high = findings.filter((f) => f && f.severity === 'high').length;
  lines.push('Audit findings: ' + findings.length + ' total, ' + high + ' high severity.');
  const cands = (Array.isArray(candidates) ? candidates : []).filter((c) => typeof c === 'string' && c.length > 0);
  if (cands.length) {
    lines.push('Candidate modifications:');
    for (const c of cands.slice(0, MAX_CANDIDATES)) lines.push('  - ' + c);
  }
  return lines.join('\n');
}

// ---------- plugin ----------

/** 数据：真实 DSH ctx 与任务配置；算法：在 .zyme/<taskId> 建立文件化任务目录并注册服务与动态 prompt section。 */
export function apply(ctx, config = {}) {
  const configuredRoot = typeof config.rootDir === 'string' && config.rootDir.length > 0 ? config.rootDir : undefined;
  const rootDir = configuredRoot ?? process.cwd();
  const taskId = normalizeTaskId(config.taskId ?? 'default-task');
  const layout = taskLayout(rootDir, taskId);
  const state = { meta: null, revisions: [], audit: [], candidates: [], scripts: [], benchmarks: [], loadError: null };
  let ready = null;

  async function ensureDirs() {
    for (const d of [layout.base, layout.scripts, layout.benchmarks, layout.candidates]) {
      await mkdir(d, { recursive: true });
    }
  }

  async function readJsonl(path) {
    try {
      return parseJsonl(await readFile(path, 'utf8'));
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
  }

  async function listFiles(dir, prefix = '') {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
    const out = [];
    for (const entry of entries) {
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) out.push(...(await listFiles(join(dir, entry.name), rel)));
      else if (entry.isFile()) out.push(rel);
    }
    return out.sort();
  }

  async function loadBenchmarks() {
    const names = (await listFiles(layout.benchmarks)).filter((n) => n.endsWith('.json'));
    const out = [];
    for (const rel of names) {
      const raw = await readFile(join(layout.benchmarks, rel), 'utf8');
      out.push({ name: rel.slice(0, -'.json'.length), result: JSON.parse(raw) });
    }
    return out;
  }

  async function load() {
    await ensureDirs();
    try {
      state.meta = JSON.parse(await readFile(layout.meta, 'utf8'));
    } catch (err) {
      if (err && err.code === 'ENOENT') state.meta = null;
      else throw err;
    }
    state.revisions = await readJsonl(layout.revisions);
    state.audit = await readJsonl(layout.audit);
    state.candidates = await listFiles(layout.candidates);
    state.scripts = await listFiles(layout.scripts);
    state.benchmarks = await loadBenchmarks();
  }

  // A single read of the task directory; every mutation waits for it so an
  // in-flight load can never overwrite freshly recorded state.
  function ensureLoaded() {
    if (!ready) {
      ready = load().catch((err) => {
        state.loadError = String(err && err.message ? err.message : err);
      });
    }
    return ready;
  }

  function trackScript(relPath) {
    if (!state.scripts.includes(relPath)) state.scripts = [...state.scripts, relPath].sort();
  }

  function trackBenchmark(benchName, result) {
    const others = state.benchmarks.filter((b) => b.name !== benchName);
    state.benchmarks = [...others, { name: benchName, result }];
  }

  const service = {
    taskId,
    layout,
    async init(meta = {}) {
      await ensureLoaded();
      const payload = { taskId, ...meta, createdAt: new Date().toISOString() };
      await ensureDirs();
      await writeFile(layout.meta, JSON.stringify(payload) + '\n', 'utf8');
      state.meta = payload;
      return payload;
    },
    async recordRevision(input) {
      const rev = makeRevision(input);
      await ensureLoaded();
      await ensureDirs();
      await appendFile(layout.revisions, JSON.stringify(rev) + '\n', 'utf8');
      state.revisions.push(rev);
      return rev;
    },
    async recordAudit(input) {
      const finding = makeAuditFinding(input);
      await ensureLoaded();
      await ensureDirs();
      await appendFile(layout.audit, JSON.stringify(finding) + '\n', 'utf8');
      state.audit.push(finding);
      return finding;
    },
    async writeScript(relPath, content) {
      if (typeof relPath !== 'string' || relPath.length === 0) throw new TypeError('relPath must be a non-empty string');
      if (typeof content !== 'string') throw new TypeError('content must be a string');
      const target = assertInside(layout.scripts, join(layout.scripts, relPath));
      await ensureLoaded();
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, content, 'utf8');
      trackScript(relPath);
      return target;
    },
    async readScript(relPath) {
      if (typeof relPath !== 'string' || relPath.length === 0) throw new TypeError('relPath must be a non-empty string');
      const target = assertInside(layout.scripts, join(layout.scripts, relPath));
      await ensureLoaded();
      return readFile(target, 'utf8');
    },
    async recordBenchmark(benchName, result) {
      if (typeof benchName !== 'string' || benchName.length === 0) throw new TypeError('name must be a non-empty string');
      if (result === null || typeof result !== 'object') throw new TypeError('result must be an object');
      const target = assertInside(layout.benchmarks, join(layout.benchmarks, benchName + '.json'));
      await ensureLoaded();
      await mkdir(layout.benchmarks, { recursive: true });
      await writeFile(target, JSON.stringify(result, null, 2) + '\n', 'utf8');
      trackBenchmark(benchName, result);
      return target;
    },
    async addCandidate(candidateName, content) {
      if (typeof candidateName !== 'string' || candidateName.length === 0) throw new TypeError('name must be a non-empty string');
      if (typeof content !== 'string') throw new TypeError('content must be a string');
      const target = assertInside(layout.candidates, join(layout.candidates, candidateName));
      await ensureLoaded();
      await mkdir(layout.candidates, { recursive: true });
      await writeFile(target, content, 'utf8');
      if (!state.candidates.includes(candidateName)) state.candidates = [...state.candidates, candidateName].sort();
      return target;
    },
    async dropCandidate(candidateName) {
      if (typeof candidateName !== 'string' || candidateName.length === 0) throw new TypeError('name must be a non-empty string');
      const target = assertInside(layout.candidates, join(layout.candidates, candidateName));
      await ensureLoaded();
      await rm(target, { force: true });
      state.candidates = state.candidates.filter((c) => c !== candidateName);
    },
    snapshot() {
      return {
        taskId,
        meta: state.meta,
        revisions: state.revisions.slice(),
        audit: state.audit.slice(),
        candidates: state.candidates.slice(),
        scripts: state.scripts.slice(),
        benchmarks: state.benchmarks.slice(),
        accepted: acceptedRounds(state.revisions),
        loadError: state.loadError,
      };
    },
    render() {
      return renderContext({
        taskId,
        meta: state.meta,
        revisions: state.revisions,
        audit: state.audit,
        candidates: state.candidates,
        scripts: state.scripts,
        benchmarks: state.benchmarks,
      });
    },
  };

  ctx.provide(PREFIX + '.taskMemory', service);

  ctx.systemPrompt.section({
    name: PREFIX + '.task-state',
    order: 40,
    text: () => service.render(),
  });

  ctx.effect(() => {
    void ensureLoaded();
    return () => {};
  });

  return service;
}