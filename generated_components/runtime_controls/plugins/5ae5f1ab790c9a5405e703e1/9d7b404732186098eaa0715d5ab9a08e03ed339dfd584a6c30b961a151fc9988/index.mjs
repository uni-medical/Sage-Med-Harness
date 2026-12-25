// LOCKED: false
export const name = 'history-rank-refresh';
export const inject = ['systemPrompt'];
const SERVICE_NAME = 'historyRankRefresh';
const SECTION_NAME = 'history-rank-refresh:history';
const SECTION_MARKER = '<<history-rank-refresh:ranked-history>>';
const NL = String.fromCharCode(10);
export function sortByQuality(candidates, scores) {
  if (!Array.isArray(candidates)) {
    throw new Error('historyRankRefresh candidates must be an array of strings');
  }
  if (!Array.isArray(scores)) {
    throw new Error('historyRankRefresh scores must be an array of finite numbers');
  }
  if (candidates.length !== scores.length) {
    throw new Error('historyRankRefresh candidates and scores length must match');
  }
  const indexed = candidates.map((text, index) => {
    if (typeof text !== 'string') {
      throw new Error('historyRankRefresh candidates must contain only strings');
    }
    const score = scores[index];
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      throw new Error('historyRankRefresh scores must contain only finite numbers');
    }
    return { text, score, originalIndex: index };
  });
  indexed.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.originalIndex - b.originalIndex;
  });
  return indexed;
}
export function buildHistoryState(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('historyRankRefresh requires an input object');
  }
  if (typeof input.isEnabled !== 'boolean') {
    throw new Error('historyRankRefresh requires boolean isEnabled');
  }
  if (!input.isEnabled) {
    return { isEnabled: false, history: [] };
  }
  if (input.candidates === undefined) {
    throw new Error('historyRankRefresh missing required input: candidates');
  }
  if (input.scores === undefined) {
    throw new Error('historyRankRefresh missing required input: scores');
  }
  return { isEnabled: true, history: sortByQuality(input.candidates, input.scores) };
}
export function formatHistoryContext(history) {
  if (!Array.isArray(history) || history.length === 0) return '';
  const lines = history.map((item, index) => `${index + 1}. ${item.text}`);
  return SECTION_MARKER + NL + lines.join(NL);
}
export function apply(ctx, config = {}) {
  let state = { isEnabled: false, history: [] };
  ctx.provide(SERVICE_NAME, {
    refresh(input) {
      state = buildHistoryState(input);
      return { isEnabled: state.isEnabled, history: state.history.map(item => item.text) };
    }
  });
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 600,
    text: () => formatHistoryContext(state.history)
  });
}