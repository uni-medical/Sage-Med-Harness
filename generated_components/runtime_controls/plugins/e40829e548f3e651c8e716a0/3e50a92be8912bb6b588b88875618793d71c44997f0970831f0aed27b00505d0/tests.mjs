// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyEvent,
  serializeEntry,
  sessionLogFilename,
  handleSessionEvent,
} from './index.mjs';

const assertEqual = (a, b, msg) => assert.equal(a, b, msg ?? `${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
const deepEq = (a, b, msg) => assert.deepEqual(a, b, msg ?? `${JSON.stringify(a)} !== ${JSON.stringify(b)}`);

// ---------- 本地纯逻辑单元测试 ----------
test('classify-tool-call-is-action', () => {
  deepEq(classifyEvent({ type: 'tool/call' }), { kind: 'action', phase: 'tool-call' });
  deepEq(classifyEvent({ type: 'tool/result' }), { kind: 'event', phase: 'tool-result' });
  deepEq(classifyEvent({ type: 'reasoning/delta' }), { kind: 'midstep', phase: 'reasoning-trace' });
});

test('classify-unknown-fallback', () => {
  assertEqual(classifyEvent({ type: 'wibble/thing' }).kind, 'event');
  assertEqual(classifyEvent(undefined).phase, 'other');
});

test('serialize-entry-fields', () => {
  const line = serializeEntry('s1', { type: 'tool/call', timestamp: 123, tool: 'x' }, 7);
  const obj = JSON.parse(line);
  assertEqual(obj.seq, 7);
  assertEqual(obj.sessionId, 's1');
  assertEqual(obj.kind, 'action');
  assertEqual(obj.eventType, 'tool/call');
  assertEqual(obj.timestamp, 123);
  assertEqual(obj.event.tool, 'x');
});

test('filename-sanitize', () => {
  assertEqual(sessionLogFilename('abc-123_X'), 'trace-abc-123_X.ndjson');
  assertEqual(sessionLogFilename(''), 'trace-unknown.ndjson');
  assertEqual(sessionLogFilename(null), 'trace-unknown.ndjson');
});

test('state-transition-revents', () => {
  const s0 = { seq: 0, buffer: [], rolledCount: 0 };
  const r1 = handleSessionEvent(s0, 's2', { type: 'turn/start' }, { maxLines: 5 });
  assertEqual(r1.state.seq, 1);
  assertEqual(r1.state.buffer.length, 1);
  assertEqual(r1.shouldFlush, false);
  const r2 = handleSessionEvent(r1.state, 's2', { type: 'tool/call' }, { maxLines: 5 });
  assertEqual(r2.state.buffer.length, 2);
  const r3 = handleSessionEvent(r2.state, 's2', { type: 'turn/end' }, { maxLines: 5, flushOnTurnEnd: true });
  assertEqual(r3.state.buffer.length, 3);
  assertEqual(r3.shouldFlush, true);
  const r4 = handleSessionEvent(r3.state, 's2', { type: 'tool/call' }, { maxLines: 3 });
  assertEqual(r4.shouldRoll, true);
});

// ---------- 正反例：机制触发与未触发的实际差异 ----------
test('positive', () => {
  // 机制触发：带 tool/call 与 reasoning 的事件序列应产生完整、有序、可对应条目，turn/end 触发刷盘
  let st = { seq: 0, buffer: [], rolledCount: 0 };
  const evs = [
    { type: 'turn/start', timestamp: 1 },
    { type: 'reasoning/delta', timestamp: 2, text: 'think' },
    { type: 'tool/call', timestamp: 3, tool: 'search' },
    { type: 'tool/result', timestamp: 4, ok: true },
    { type: 'turn/end', timestamp: 5 },
  ];
  let last = null;
  for (const ev of evs) {
    last = handleSessionEvent(st, 'sess-pos', ev, { maxLines: 500, flushOnTurnEnd: true });
    st = last.state;
  }
  assertEqual(st.buffer.length, evs.length);
  const kinds = st.buffer.map((l) => JSON.parse(l).kind);
  deepEq(kinds, ['action', 'midstep', 'action', 'event', 'event']);
  assertEqual(last.shouldFlush, true);
  assertEqual(last.shouldRoll, false);
});

test('negative', () => {
  // 不触发刷盘与滚动：事件序列缺少 turn/end 且未达 maxLines 时不应触发落盘
  let st = { seq: 0, buffer: [], rolledCount: 0 };
  const evs = [
    { type: 'turn/start', timestamp: 1 },
    { type: 'tool/call', timestamp: 2 },
  ];
  let last = null;
  for (const ev of evs) {
    last = handleSessionEvent(st, 'sess-neg', ev, { maxLines: 500, flushOnTurnEnd: true });
    st = last.state;
  }
  assertEqual(last.shouldFlush, false);
  assertEqual(last.shouldRoll, false);
  assertEqual(st.buffer.length, evs.length);
});

// ---------- 真实宿主探测 ----------
export async function runtimeCheck(ctx, assert) {
  const assertOk = (v, m) => assert.ok(v, m);
  const assertEq = (a, b, m) => assert.equal(a, b, m ?? `${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  const uniqueSid = `probe-${globalThis.crypto.randomUUID()}`;

  const service = ctx.reflect.get('agentTraceLogger');
  assertOk(service, '插件应已挂载并提供 agentTraceLogger 只读诊断服务');
  assertEq(service.isSubscribed, true, '插件应通过 ctx.on 订阅 session/event');
  assertOk(typeof service.outDir === 'string' && service.outDir.length > 0, '轨迹输出目录应已解析');
  assertOk(typeof service.maxLines === 'number' && service.maxLines > 0, 'maxLines 应为正数');

  const snap = service.snapshot(uniqueSid);
  assertEq(snap.seq, 0, '新会话在无事件时 seq 应为 0');
  assertEq(snap.bufferLen, 0, '新会话在无事件时缓冲条数应为 0');
  assertEq(snap.rolledCount, 0, '新会话在无事件时写入轮次应为 0');
  const ids = service.sessionIds();
  assertOk(Array.isArray(ids), 'sessionIds 应返回数组');
  assertEq(ids.includes(uniqueSid), false, '新会话不应被预创建在状态表中');
}
