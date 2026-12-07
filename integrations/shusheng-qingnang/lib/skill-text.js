/** Catalog display help; Agent guidance belongs to the scoped Creator preset. */
export const SKILL_SECTION_NAME = 'dsh-med:medical-catalog'
export function skillText(cfg) {
  return ['## DSH-Med 医学组件',
    '医学创造通过 med_cli 复用现有 CLI，不另外注册目录检索工具。',
    'search → inspect interfaces/materials → 按需 neighbors → metaharness install --dry-run → install。',
    '缺少能力时使用 create draft。复现论文方法可提供本地文件或使用 --search-papers，并按 create 的审阅和验收流程继续。',
    'skillBinding/mcpBinding 进入 preset spec，启动后核对加载及实际调用。',
    '静态分、Judge 评级、文件准备、运行时加载、业务返回与任务验收分别记录。',
    '目录引擎：DSH-Med CLI（'+cfg.catalogDir+'）。'].join('\n')
}
export function personaText(persona, linked) {
  return [persona || '你是一名医学研究助手。',
    ...(linked?.length ? ['以下目录条目是来源记录，其本身不授予可执行能力：', ...linked.map(l => '- '+l.id+' — '+(l.note || l.name || ''))] : []),
    '根据当前实际挂载工具执行任务，缺少能力时如实说明。'].join('\n')
}
