// LOCKED: false
export const name = 'qachev-feedback';
export const inject = ['tools', 'systemPrompt'];

const CHECKLIST = Object.freeze([
  { id: 'data-disclosure', category: 'critical', title: '数据来源与获取条件披露', keywords: ['data', 'dataset', 'acquisition', 'channel'] },
  { id: 'software-version', category: 'critical', title: '软件与工具版本披露', keywords: ['version', 'fiji', 'imagej', 'software', 'pipeline'] },
  { id: 'parameters-report', category: 'critical', title: '关键参数与阈值披露', keywords: ['threshold', 'param', 'parameter', 'size', 'setting'] },
  { id: 'figure-preparation', category: 'recommended', title: '图像处理与图像制备选择说明', keywords: ['figure', 'brightness', 'contrast', 'scale bar', 'reproduction'] },
  { id: 'analysis-report', category: 'recommended', title: '分析步骤与统计报告完整', keywords: ['analysis', 'statistic', 'result', 'workflow'] },
  { id: 'ideal-reaction-reproduction', category: 'ideal', title: '可复现脚本与自动流程记录', keywords: ['script', 'reproduce', 'recipe', 'notebook'] },
]);

function detecArtifactKind(filePath) {
  const lower = String(filePath ?? '').toLowerCase();
  const ext = lower.includes('.') ? lower.split('.').pop() : '';
  if (['mjs', 'cjs', 'js', 'py', 'groovy', 'sh', 'ijm'].includes(ext)) return 'script';
  if (['tsv', 'csv', 'tsb', 'xlxs', 'xlsx', 'jsonfn'].includes(ext)) return 'table';
  if (['png', 'jpg', 'jpeg', 'tif', 'tiff', 'svg', 'eps', 'pdf'].includes(ext)) return 'figure';
  if (['md', 'txt', 'rst', 'tex', 'docx', 'doc', 'pdf'].includes(ext)) return 'document';
  return 'other';
}

function normalizePath(filePath) {
  let p = String(filePath ?? '').split(String.fromCharCode(92)).join('/');
  while (p.startsWith('/')) p = p.slice(1);
  return p;
}

function isUnderRoot(filePath, root) {
  const p = normalizePath(filePath);
  let r = normalizePath(root ?? '');
  while (r.endsWith('/')) r = r.slice(0, -1);
  if (!r) return p.length > 0;
  return p === r || p.startsWith(r + '/');
}

function scanArtifacts(entries, root = '') {
  const result = [];
  const seen = new Set();
  for (const entry of entries ?? []) {
    const raw = typeof entry === 'string' ? { path: entry } : (entry ?? {});
    const filePath = normalizePath(raw.path ?? raw.filePath ?? raw.filename);
    if (!filePath) continue;
    const bn = filePath.split('/').pop() ?? '';
    if (bn.toLowerCase() === 'qa checklist report.md') continue;
    if (!isUnderRoot(filePath, root)) continue;
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    result.push({
      path: filePath,
      kind: detecArtifactKind(filePath),
      text: String(raw.text ?? raw.content ?? ''),
    });
  }
  return result;
}

function gradeArtifact(artifact, checklist = CHECKLIST) {
  const text = String(artifact?.text ?? '');
  const lowerText = text.toLowerCase();
  const haystack = (String(artifact?.path ?? '') + ' ' + lowerText).toLowerCase();
  const findKind = artifact?.kind ?? detecArtifactKind(artifact?.path);
  const relevant = checklist.filter((item) => {
    const kw = item.keywords.some((k) => haystack.includes(k));
    return kw || (item.category === 'ideal' && findKind === 'script');
  });
  const rationale = [];
  let failCount = 0;
  let partialCount = 0;
  for (const item of relevant) {
    const hit = item.keywords.filter((k) => haystack.includes(k));
    if (hit.length >= 2) {
      rationale.push(`${item.id}: pass (${hit.join(',')})`);
    } else if (hit.length === 1) {
      rationale.push(`${item.id}: partial (${hit[0]})`);
      partialCount++;
    } else {
      rationale.push(`${item.id}: fail (未发现 ${item.title})`);
      failCount++;
    }
  }
  let grade = 'pass';
  if (failCount > 0) grade = 'fail';
  else if (partialCount > 0 || relevant.length === 0) grade = 'partial';
  if (lowerText.trim() === '') {
    grade = 'partial';
    if (rationale.length === 0) rationale.push('无文本内容可核验，无法确认合规');
  }
  return { path: artifact.path, kind: findKind, grade, rationale };
}

function buildPriorityTodo(items, checklist = CHECKLIST) {
  const buckets = { critical: [], recommended: [], ideal: [] };
  for (const it of items) {
    if (it.grade === 'pass') continue;
    const matched = checklist.find((c) => it.rationale.some((r) => r.startsWith(c.id + ': fail') || r.startsWith(c.id + ': partial')));
    const cat = matched ? matched.category : 'recommended';
    const action = it.grade === 'fail' ? '补齐' : '完善';
    const target = matched ? matched.title : '合规依据';
    const line = `- [${it.grade}] ${it.path} → ${action}：${target}`;
    if (cat === 'critical') buckets.critical.push(line);
    else if (cat === 'recommended') buckets.recommended.push(line);
    else buckets.ideal.push(line);
  }
  return buckets;
}

function renderReport(projectId, items, todo, generatedAt) {
  const lines = [];
  lines.push('# QA Checklist Report');
  lines.push('');
  lines.push(`- 项目: ${projectId ?? '(未命名)'}`);
  lines.push(`- 生成时间: ${generatedAt}`);
  lines.push('- 约束: 只读审计，未修改任何被审产物');
  lines.push('');
  lines.push('## 逐项评级');
  if (items.length === 0) lines.push('- （无产物）');
  for (const it of items) {
    lines.push(`- [${it.grade}] ${it.path} (${it.kind})`);
    for (const r of it.rationale) lines.push(`  - ${r}`);
  }
  lines.push('');
  lines.push('## 优先待办清单');
  lines.push('### 关键失败');
  for (const l of todo.critical) lines.push(l);
  if (todo.critical.length === 0) lines.push('- 无');
  lines.push('### 建议改进');
  for (const l of todo.recommended) lines.push(l);
  if (todo.recommended.length === 0) lines.push('- 无');
  lines.push('### 理想增强');
  for (const l of todo.ideal) lines.push(l);
  if (todo.ideal.length === 0) lines.push('- 无');
  lines.push('');
  return lines.join('\n');
}

function constranctReportPath(root, projectId) {
  const base = normalizePath(root ?? '');
  const file = 'QA Checklist Report.md';
  return base ? base + '/' + file : file;
}

function auditProject({ projectId, root = '', entries = [], checklist = CHECKLIST, generatedAt = new Date().toISOString() }) {
  const artfacts = scanArtifacts(entries, root);
  const items = artfacts.map((a) => gradeArtifact(a, checklist));
  const todo = buildPriorityTodo(items, checklist);
  const reportPath = constranctReportPath(root, projectId);
  const report = renderReport(projectId, items, todo, generatedAt);
  const summary = {
    projectId: projectId ?? null,
    root: root ?? '',
    reportPath,
    gradeCounts: {
      pass: items.filter((i) => i.grade === 'pass').length,
      partial: items.filter((i) => i.grade === 'partial').length,
      fail: items.filter((i) => i.grade === 'fail').length,
    },
    items,
    todo,
    generatedAt,
    auditOnly: true,
  };
  return { reportPath, report, summary, artfacts };
}

function resolveActiveTurn(session) {
  try {
    const events = session?.events ?? [];
    const activeTools = new Map();
    if (!Array.isArray(events) || events.length === 0) return { idle: true, activeTools };
    for (const ev of events) {
      const t = ev?.type;
      const data = ev?.data ?? {};
      const msg = data.message && typeof data.message === 'object' ? data.message : {};
      if (t === 'tool/call') activeTools.set(data.callId ?? data.id ?? msg.callId, true);
      else if (t === 'tool/result') activeTools.delete(data.toolCallId ?? data.callId ?? data.id ?? msg.toolCallId ?? msg.callId);
    }
    if (activeTools.size > 0) return { idle: false, activeTools };
    let last = null;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'tool/result' || ev?.type === 'step/end' || ev?.type === 'assistent/message') {
        last = ev;
        break;
      }
    }
    if (!last) return { idle: false, activeTools };
    return { idle: true, lastEvent: last, activeTools };
  } catch { return { idle: false }; }
}

function collectSessionEntries(events = []) {
  const entries = [];
  for (const ev of events) {
    const t = ev?.type;
    const data = ev?.data ?? {};
    const msg = data.message && typeof data.message === 'object' ? data.message : {};
    if (t !== 'tool/call') continue;
    const args = data.arguments ?? data.args ?? msg.arguments ?? msg.args ?? {};
    const name = String(data.toolName ?? data.name ?? msg.toolName ?? msg.name ?? '').toLowerCase();
    const isWrite = /(write|edit|create|save|putfile|mkfile|filewrite|appendfile|patch)/.test(name);
    if (!isWrite) continue;
    const p = args.path ?? args.filePath ?? args.targetPath ?? args.filename;
    if (typeof p === 'string' && p.length > 0) entries.push({ path: p, text: typeof args.content === 'string' ? args.content : '' });
    else if (typeof args.content === 'string') entries.push({ path: '(inline)', text: args.content });
  }
  return entries;
}

function isWriteToolName(name) {
  return /(write|edit|create|save|putfile|mkfile|filewrite|appendfile|patch)/.test(String(name ?? '').toLowerCase());
}

export function apply(ctx, config = {}) {
  const enabled = config?.enabled ?? true;
  const stateBySession = new Map();
  const entriesByProject = new Map();
  const latestByProject = new Map();

  const getState = (sid) => {
    let st = stateBySession.get(sid);
    if (!st) {
      st = { auditedKey: null, artfacts: [], lastReport: null, items: [], activeTools: new Map(), pendingEntries: [] };
      stateBySession.set(sid, st);
    }
    return st;
  };

  const runAudit = (session, projectId, root, entries, generatedAt) => {
    const pid = String(projectId ?? session?.id ?? 'bare');
    const sid = session?.id ?? pid;
    const previous = entriesByProject.get(pid) ?? [];
    const result = auditProject({ projectId: pid, root: root ?? '', entries: [...previous, ...(entries ?? [])], generatedAt });
    entriesByProject.set(pid, result.artfacts);
    const st = getState(sid);
    st.artfacts = result.artfacts;
    st.items = result.summary.items;
    st.lastReport = { ...result.summary, report: result.report, reportPath: result.reportPath, trail: result.artfacts };
    latestByProject.set(pid, st.lastReport);
    return result;
  };

  ctx.provide('qachev', {
    auditProject: (args) => auditProject(args),
    getLatest: (sid) => {
      const key = typeof sid === 'string' ? sid : (sid?.projectId ?? '');
      return latestByProject.get(key) ?? null;
    },
    checkList: CHECKLIST,
  });

  ctx.tools.register({
    name: 'qachev_audit_qache',
    description: '对指定项目根目录的产物清单执行只读合规审计并生成 QA Checklist Report.md（用户显式调用入口）。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目标识' },
        root: { type: 'string', description: '项目根目录（相对）' },
        entries: { type: 'array', items: { type: 'object' }, description: '产物清单，每项含 path 与可选 text' },
        entriesJson: { type: 'string', description: '字符串形式的 entries JSON' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const a = args ?? {};
      let entries = a.entries;
      if (a.entriesJson !== undefined && a.entriesJson !== null) {
        try { entries = JSON.parse(a.entriesJson); }
        catch { throw new Error('entriesJson 必须是合法 JSON 数组'); }
      }
      if (entries !== undefined && entries !== null && !Array.isArray(entries)) throw new Error('entries 必须是数组');
      const session = exec?.agent?.session ?? exec?.session ?? null;
      const result = runAudit(session, a.projectId, a.root ?? '', entries ?? [], new Date().toISOString());
      return { ok: true, ...result.summary, report: result.report };
    },
  });

  if (enabled) {
    ctx.on('session/event', (session, event) => {
      try {
        const st = getState(session?.id ?? 'bare');
        const t = event?.type;
        const data = event?.data ?? {};
        const msg = data.message && typeof data.message === 'object' ? data.message : {};
        const callId = data.callId ?? data.id ?? msg.callId ?? msg.id;
        if (t === 'tool/call') {
          const toolName = String(data.toolName ?? data.name ?? msg.toolName ?? msg.name ?? '').toLowerCase();
          const callKey = callId ?? (toolName + '#' + st.activeTools.size);
          st.activeTools.set(callKey, toolName);
          const evArgs = data.arguments ?? data.args ?? msg.arguments ?? msg.args ?? {};
          if (isWriteToolName(toolName)) {
            const p = evArgs.path ?? evArgs.filePath ?? evArgs.targetPath ?? evArgs.filename;
            if (typeof p === 'string' && p) {
              const entry = { path: normalizePath(p) };
              if (typeof evArgs.content === 'string') entry.text = evArgs.content;
              else if (typeof evArgs.text === 'string') entry.text = evArgs.text;
              st.pendingEntries.push(entry);
            }
          }
          return;
        }
        if (t === 'tool/result') {
          const rid = data.toolCallId ?? data.callId ?? data.id ?? msg.toolCallId ?? msg.callId ?? msg.id;
          if (rid !== undefined) st.activeTools.delete(rid);
          else if (st.activeTools.size === 1) st.activeTools.delete(Array.from(st.activeTools.keys())[0]);
          if (st.activeTools.size === 0) {
            const key = 'result:' + (event?.seq ?? event?.id ?? rid ?? st.pendingEntries.length);
            if (st.auditedKey !== key) {
              st.auditedKey = key;
              const entries = st.pendingEntries.splice(0);
              runAudit(session, config?.projectId ?? session?.id ?? 'project', config?.root ?? '', entries, new Date().toISOString());
            }
          }
          return;
        }
        if (t === 'step/end' || t === 'turn/end') {
          if (st.activeTools.size > 0) return;
          const key = 'end:' + (event?.seq ?? event?.id ?? t);
          if (st.auditedKey === key) return;
          st.auditedKey = key;
          const entries = st.pendingEntries.splice(0);
          runAudit(session, config?.projectId ?? session?.id ?? 'project', config?.root ?? '', entries, new Date().toISOString());
        }
      } catch { /* 审计失败不阻断流程 */ }
    });
  }

  const qachevFeedbackSectionText = (assembly) => {
      const sess = assembly?.session ?? assembly?.agent?.session ?? null;
      const sid = (typeof sess === 'string' ? sess : sess?.id) ?? assembly?.sessId ?? assembly?.sessionId ?? null;
      let latest = sid ? (stateBySession.get(sid)?.lastReport ?? null) : null;
      if (!latest && sid) latest = latestByProject.get(String(sid)) ?? null;
      if (!latest && assembly?.projectId) latest = latestByProject.get(String(assembly.projectId)) ?? null;
      if (!latest) return '';
      const todo = latest.todo ?? { critical: [], recommended: [], ideal: [] };
      const lines = ['[QA 只读审计反馈]', `报告位置: ${latest.reportPath}`];
      if (todo.critical.length) lines.push('必须修正的关键失败:', ...todo.critical);
      else lines.push('关键失败: 无');
      if (todo.recommended.length) lines.push('建议改进:', ...todo.recommended);
      if (todo.ideal.length) lines.push('理想增强:', ...todo.ideal);
      return lines.join('\n');
  };

  ctx.systemPrompt.section({
    name: 'qachev-feedback:todo',
    order: 40,
    text: qachevFeedbackSectionText,
    content: qachevFeedbackSectionText,
    render: qachevFeedbackSectionText,
  });

  ctx.effect(() => () => {
    stateBySession.clear();
    entriesByProject.clear();
    latestByProject.clear();
  });
}

export {
  CHECKLIST, detecArtifactKind, normalizePath, isUnderRoot, scanArtifacts,
  gradeArtifact, buildPriorityTodo, renderReport, constranctReportPath, auditProject,
  resolveActiveTurn, collectSessionEntries, isWriteToolName,
};
