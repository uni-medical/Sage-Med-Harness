// LOCKED: false
const NAME = 'tiered-skill-disclosure';
const RESIDENT = 'tiered-skill-disclosure.resident';

/** 仅含停用词，确定性预处理 */
export const FUNCTION_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'when', 'are', 'was', 'were', 'been',
  'have', 'has', 'had', 'not', 'but', 'can', 'will', 'use', 'used', 'using', 'your', 'you', 'they', 'their',
  'any', 'all', 'each', 'its', 'per', 'via', 'also', 'only', 'then', 'than', 'such', 'there', 'which', 'what',
  'who', 'how', 'why', 'where', 'would', 'should', 'could', 'may', 'might', 'must', 'about', 'after', 'before',
  'over', 'under', 'more', 'most', 'some', 'other', 'this', 'these', 'those', 'same', 'does', 'did', 'done'
]);

/** 词法化：小写字母数字，长度>=3，去停用词，保序去重 */
export function tokenise(text) {
  const out = [];
  for (const raw of String(text ?? '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || FUNCTION_WORDS.has(raw)) continue;
    out.push(raw);
  }
  return out;
}

/** 词集 */
export function frequencyMap(text) {
  const f = new Set();
  for (const t of tokenise(text)) f.add(t);
  return f;
}

/** 词法相似度：定理往下的交集项目数 / 请求去重词项数 */
export function similarity(requestText, descriptionText) {
  const req = tokenise(requestText);
  const desc = frequencyMap(descriptionText);
  if (req.length === 0) return 0;
  let hit = 0;
  for (const t of req) if (desc.has(t)) hit += 1;
  return hit / req.length;
}

/** 为每个技能计算评分，按评分降序，只保留达到阈值的；
 * 共享描述词按出现该词的描述数量降权，避免所有技能描述共有的标识词把无关技能抬过阈值。 */
export function selectSkills(requestText, skills, threshold) {
  const all = skills ?? [];
  const req = tokenise(requestText);
  if (req.length === 0) return [];
  const docFreq = new Map();
  for (const s of all) {
    for (const t of frequencyMap(s.description)) {
      docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
    }
  }
  const weight = (t) => {
    const d = docFreq.get(t) ?? 0;
    return d <= 1 ? 1 : 1 / d;
  };
  let total = 0;
  for (const t of req) total += weight(t);
  const scored = [];
  for (const s of all) {
    const desc = frequencyMap(s.description);
    let hit = 0;
    for (const t of req) if (desc.has(t)) hit += weight(t);
    const score = total > 0 ? hit / total : 0;
    if (score >= threshold) scored.push({ name: s.name, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : 1));
  return scored;
}

/** 从正文中找出指向的参考文档引用 */
export function findReferenses(body, referencePaths) {
  const text = String(body ?? '');
  const found = [];
  for (const rp of referencePaths) {
    const path = String(rp);
    if (!text.includes(path)) continue;
    const base = path.split('/').pop();
    if (base && base !== path && !text.includes(base)) continue;
    found.push(path);
  }
  return found;
}

/** 常驻条目渲染：仅 name 与 description，附 config 提供的交叉引用提示 */
export function renderResidentEntry(skill, crossRefs) {
  const refs = crossRefs?.[skill.name] ?? skill.crossRefs ?? [];
  const lines = [`- **${skill.name}**: ${skill.description}`];
  for (const r of refs) lines.push(`  - When this may fit, prefer **${r.with}**: ${r.when}`);
  return lines.join('\n');
}
export function renderResident(skils, crossRefs) {
  if (!skils || skils.length === 0) return 'No skills installed.';
  return skils.map(s => renderResidentEntry(s, crossRefs)).join('\n');
}

export const name = NAME;
export const inject = ['systemPrompt', 'tools'];

export function apply(ctx, config = {}) {
  const threshold = Number(config?.threshold ?? 0.5);
  const crossRefs = config?.crossRefs ?? {};
  let skils = Array.isArray(config?.skils) ? config.skils : [];
  let residentText = renderResident(skils, crossRefs);
  const readedBody = new Set();
  const readedReferens = new Set();

  const readSills = () => {
    const list = [];
    for (const s of skils ?? []) list.push({
      name: String(s.name), description: String(s.description ?? ''),
      body: String(s.body ?? ''), describes: Array.isArray(s.describes) ? s.describes : [],
      references: Array.isArray(s.references) ? s.references : []
    });
    return list;
  };

  ctx.systemPrompt.section({
    name: RESIDENT,
    order: 100,
    text: () => residentText
  });

  ctx.tools.register({
    name: `${NAME}.index`,
    description: 'List all installed skills with only their name and description (resident tier); use it to decide which skill applies before reading any instruction body.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async () => ({ skils: skils.map(s => ({ name: s.name, description: s.description })) })
  });

  const activate = (requestText, options = {}) => {
    const list = readSills();
    const hits = selectSkills(requestText, list, threshold);
    const activated = [];
    for (const h of hits) {
      const s = list.find(x => x.name === h.name);
      if (!s) continue;
      readedBody.add(s.name);
      const refs = findReferenses(s.body, s.references.length > 0 ? s.references : s.describes);
      const loaded = [];
      for (const rp of refs) {
        readedReferens.add(`${s.name}::${rp}`);
        loaded.push({ path: rp, text: String(options.referenceTexts?.[rp] ?? '') });
      }
      activated.push({ name: s.name, score: h.score, body: s.body, references: loaded });
    }
    return { activated, readedBody: [...readedBody], readedReferens: [...readedReferens] };
  };

  const refresh = (next) => {
    if (Array.isArray(next)) skils = next;
    residentText = renderResident(skils, crossRefs);
    return skils;
  };

  const api = { plugin: NAME, threshold, refresh, activate, residentText: () => residentText, getSkils: () => skils, readed: () => ({ body: [...readedBody], refs: [...readedReferens] }) };
  if (typeof ctx.provide === 'function') ctx.provide(NAME, api);
  if (typeof ctx.on === 'function') ctx.on('skils/changed', () => refresh());
  return undefined;
}
