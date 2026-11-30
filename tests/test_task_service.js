/**
 * test_task_service.js — 分析任务契约单元测试（node --test，假 Worker 模拟消息通道）。
 *
 * 覆盖 SPEC 第 104 行要求的失效场景：编号错配、过期回复、切文件、关闭识别弹窗、
 * 新旧任务交错、初始化失败、运行错误、超时、重复清理。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const TS = require('../src/taskService.js');

/** 假 Worker：测试手动驱动 ready / done / error / 崩溃。 */
function makeFake() {
  const fake = {
    posted: [],
    terminated: 0,
    released: 0,
    onmessage: null,
    onerror: null,
    postMessage(msg) { fake.posted.push(msg); },
    terminate() { fake.terminated++; },
    ready() { fake.onmessage({ data: { type: 'ready' } }); },
    done(id, value) { fake.onmessage({ data: { type: 'done', id, value } }); },
    fail(id, message) { fake.onmessage({ data: { type: 'error', id, error: { message } } }); },
    crash() { fake.onerror({ message: 'boom' }); },
  };
  return fake;
}

function makeService(extra) {
  const fake = makeFake();
  const fallbackCalls = [];
  const service = TS.createService(Object.assign({
    createWorker: () => ({ worker: fake, release: () => { fake.released++; } }),
    runFallback: (kind, payload, snapshot) => {
      fallbackCalls.push({ kind, payload, snapshot });
      return { fromFallback: true, kind };
    },
    timeoutMs: 400,
  }, extra || {}));
  return { service, fake, fallbackCalls };
}

test('正常路径：pending → running → done，回传产物与任务编号一一对应', async () => {
  const { service, fake } = makeService();
  const handle = service.submit({ kind: 'bpm', payload: { pcm: new Float32Array(4) }, snapshot: { minBpm: 60 } });
  assert.equal(handle.id, 1, '首个任务编号从 1 开始');
  assert.equal(handle.state, 'pending');
  fake.ready();
  assert.equal(handle.state, 'running');
  assert.equal(fake.posted.length, 1);
  assert.deepEqual(Object.keys(fake.posted[0]).sort(), ['id', 'kind', 'payload', 'type']);
  fake.done(handle.id, { bpm: 128, bpmCandidates: [{ bpm: 64 }] });
  const res = await handle.promise;
  assert.equal(res.status, 'done');
  assert.equal(res.id, 1);
  assert.equal(res.kind, 'bpm');
  assert.deepEqual(res.value, { bpm: 128, bpmCandidates: [{ bpm: 64 }] });
  assert.equal(res.percent, undefined, '不造虚假百分比');
  assert.equal(res.progress, undefined);
  const second = service.submit({ kind: 'bpm', payload: {}, snapshot: {} });
  assert.equal(second.id, 2, '任务编号单调递增');
  service.dispose();
});

test('编号错配：回复编号与在途任务不符时丢弃，正确编号到达才解析', async () => {
  const { service, fake } = makeService();
  const handle = service.submit({ kind: 'bpm', payload: {}, snapshot: {} });
  fake.ready();
  fake.done(handle.id + 1, { bpm: 999 }); // 错配编号
  assert.equal(handle.state, 'running', '错配回复不得改变任务状态');
  let settled = false;
  handle.promise.then(() => { settled = true; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(settled, false, '错配回复不得解析任务');
  fake.done(handle.id, { bpm: 174 });
  const res = await handle.promise;
  assert.deepEqual(res.value, { bpm: 174 });
  service.dispose();
});

test('过期回复：取消后的迟到 done 被丢弃，结果只解析一次', async () => {
  const { service, fake } = makeService();
  const handle = service.submit({ kind: 'bpm', payload: {}, snapshot: {} });
  fake.ready();
  service.cancel(handle.id, 'cancelled', 'user');
  const res = await handle.promise;
  assert.equal(res.status, 'cancelled');
  assert.equal(res.reason, 'user');
  let settled = 0;
  handle.promise.then(() => settled++);
  fake.done(handle.id, { bpm: 200 }); // 迟到回复
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(settled, 1, '迟到回复不得二次解析');
  assert.equal(fake.terminated, 1, '取消在途任务终止 Worker（计算无法打断）');
  assert.equal(service.stats().completed, 0);
  service.dispose();
});

test('切文件：代次变使在途任务过期；旧代次提交直接判过期不入队', async () => {
  const { service, fake, fallbackCalls } = makeService({ generation: 1 });
  const handle = service.submit({ kind: 'bpm', generation: 1, payload: {}, snapshot: {} });
  fake.ready();
  service.setGeneration(2);
  const res = await handle.promise;
  assert.equal(res.status, 'stale');
  assert.equal(res.reason, 'generation');
  assert.equal(fake.posted.length, 1, '在途任务已经派发过；过期后不再派发新计算');
  const late = service.submit({ kind: 'bpm', generation: 1, payload: {}, snapshot: {} });
  assert.equal((await late.promise).status, 'stale');
  assert.equal(fake.posted.length, 1, '过期提交不进 Worker');
  assert.equal(fallbackCalls.length, 0, '过期绝不回退同步路径');
  service.dispose();
});

test('关闭识别弹窗：cancelKind 只作废该类型任务，不触发回退', async () => {
  const { service, fake, fallbackCalls } = makeService();
  const bpm = service.submit({ kind: 'bpm', payload: {}, snapshot: {} });
  fake.ready();
  assert.equal(service.cancelKind('bpm', 'modal-closed'), true);
  const res = await bpm.promise;
  assert.equal(res.status, 'cancelled');
  assert.equal(res.reason, 'modal-closed');
  assert.equal(service.cancelKind('bpm'), false, '无在途任务时幂等');
  assert.equal(fallbackCalls.length, 0);
  service.dispose();
});

test('新旧任务交错：同类型新任务使旧任务失效，旧回复不得回写新界面', async () => {
  const { service, fake } = makeService();
  const first = service.submit({ kind: 'bpm', payload: { tag: 'old' }, snapshot: {} });
  fake.ready();
  const second = service.submit({ kind: 'bpm', payload: { tag: 'new' }, snapshot: {} });
  assert.equal((await first.promise).status, 'cancelled');
  assert.equal(first.state, 'cancelled');
  fake.ready(); // 新 Worker 就绪（旧 Worker 已被终止）
  const runMsg = fake.posted[fake.posted.length - 1];
  assert.equal(runMsg.id, second.id);
  fake.done(first.id, { bpm: 111 }); // 旧任务迟到回复
  fake.done(second.id, { bpm: 222 });
  const res = await second.promise;
  assert.equal(res.status, 'done');
  assert.deepEqual(res.value, { bpm: 222 });
  assert.equal(service.stats().cancelled, 1);
  assert.equal(service.stats().completed, 1);
  service.dispose();
});

test('初始化失败：按同一快照同步回退一次，后续任务不再重试 Worker', async () => {
  const fallbackCalls = [];
  let createAttempts = 0;
  const service = TS.createService({
    createWorker: () => { createAttempts++; throw new Error('Worker 不可用'); },
    runFallback: (kind, payload, snapshot) => {
      fallbackCalls.push({ kind, payload, snapshot });
      return { bpm: 120 };
    },
    timeoutMs: 400,
  });
  const snapshot = { minBpm: 60, maxBpm: 200, window: { startSec: 0, endSec: 12 } };
  const h1 = service.submit({ kind: 'bpm', payload: { pcm: 1 }, snapshot });
  const r1 = await h1.promise;
  const h2 = service.submit({ kind: 'bpm', payload: { pcm: 2 }, snapshot });
  const r2 = await h2.promise;
  assert.equal(r1.status, 'done');
  assert.equal(r1.fallback, true, '回退结果需标记来源');
  assert.deepEqual(r1.value, { bpm: 120 });
  assert.equal(r2.status, 'done');
  assert.equal(fallbackCalls.length, 2, '每个任务各自回退一次（不是每服务一次）');
  assert.equal(createAttempts, 1, '基础设施判死之后不再重复创建 Worker');
  assert.deepEqual(fallbackCalls[0].snapshot, snapshot, '回退使用同一快照');
  assert.equal(service.stats().fallbacks, 2);
  assert.equal(service.stats().workersCreated, 0);
  service.dispose();
});

test('运行错误：Worker 回 error 走失败路径，不回退同步计算', async () => {
  const { service, fake, fallbackCalls } = makeService();
  const handle = service.submit({ kind: 'autocut', payload: {}, snapshot: {} });
  fake.ready();
  fake.fail(handle.id, '算法内部错误');
  const res = await handle.promise;
  assert.equal(res.status, 'failed');
  assert.equal(res.error.message, '算法内部错误');
  assert.equal(fallbackCalls.length, 0, '业务错误不得回退');
  assert.equal(service.stats().failed, 1);
  service.dispose();
});

test('超时：不回消息走失败路径并终止 Worker，不回退', async () => {
  const { service, fake, fallbackCalls } = makeService({ timeoutMs: 40 });
  const handle = service.submit({ kind: 'bpm', payload: {}, snapshot: {} });
  fake.ready();
  const res = await handle.promise;
  assert.equal(res.status, 'failed');
  assert.equal(res.error.timeout, true);
  assert.equal(service.stats().timeouts, 1);
  assert.equal(fake.terminated, 1, '超时任务占着 Worker，必须终止');
  assert.equal(fallbackCalls.length, 0, '超时不回退');
  service.dispose();
});

test('Worker 就绪后崩溃：失败路径且不回退（只有初始化失败才回退）', async () => {
  const { service, fake, fallbackCalls } = makeService();
  const handle = service.submit({ kind: 'bpm', payload: {}, snapshot: {} });
  fake.ready();
  fake.crash();
  const res = await handle.promise;
  assert.equal(res.status, 'failed');
  assert.equal(fallbackCalls.length, 0);
  service.dispose();
});

test('初始化阶段崩溃：按同一快照回退一次', async () => {
  const { service, fake, fallbackCalls } = makeService({ runFallback: (kind, payload, snapshot) => {
    fallbackCalls.push({ kind, payload, snapshot });
    return { bpm: 90 };
  } });
  const handle = service.submit({ kind: 'bpm', payload: { pcm: 3 }, snapshot: { minBpm: 40 } });
  fake.crash(); // ready 之前崩溃
  const res = await handle.promise;
  assert.equal(res.status, 'done');
  assert.equal(res.fallback, true);
  assert.deepEqual(res.value, { bpm: 90 });
  assert.equal(fallbackCalls.length, 1, '同一快照只回退一次');
  service.dispose();
});

test('重复清理：dispose 幂等，Worker 只终止一次、在途任务只取消一次', async () => {
  const { service, fake } = makeService();
  const a = service.submit({ kind: 'bpm', payload: {}, snapshot: {} });
  fake.ready();
  const b = service.submit({ kind: 'autocut', payload: {}, snapshot: {} });
  service.dispose();
  service.dispose();
  service.dispose();
  assert.equal((await a.promise).status, 'cancelled');
  assert.equal((await b.promise).status, 'cancelled');
  assert.equal(fake.terminated, 1, 'terminate 只调用一次');
  assert.equal(fake.released, 1, 'Blob URL 只回收一次');
  assert.equal(service.stats().live, 0);
  assert.equal(service.stats().disposed, true);
  assert.equal(service.stats().cancelled, 2);
});

test('队列排空后释放 Worker 句柄与 Blob URL', async () => {
  const { service, fake } = makeService();
  const handle = service.submit({ kind: 'bpm', payload: {}, snapshot: {} });
  fake.ready();
  assert.equal(service.stats().workerState, 'ready');
  fake.done(handle.id, { bpm: 100 });
  await handle.promise;
  assert.equal(fake.terminated, 1, '任务完成后终止 Worker');
  assert.equal(fake.released, 1, '任务完成后回收 Blob URL');
  assert.equal(service.stats().live, 0);
  assert.equal(service.stats().inflight, null);
  assert.equal(service.stats().workerState, 'none');
  service.dispose();
});

test('参数快照：提交后修改原参数对象不影响已提交任务', async () => {
  const { service, fake, fallbackCalls } = makeService({
    createWorker: () => { throw new Error('no worker'); },
    runFallback: (kind, payload, snapshot) => { fallbackCalls.push(snapshot); return null; },
  });
  const snapshot = { minBpm: 60, window: { startSec: 0, endSec: 8 } };
  const handle = service.submit({ kind: 'bpm', payload: {}, snapshot });
  snapshot.minBpm = 300;
  snapshot.window.endSec = 999;
  await handle.promise;
  assert.equal(fallbackCalls[0].minBpm, 60, '快照在提交时冻结');
  assert.equal(fallbackCalls[0].window.endSec, 8);
  assert.equal(Object.isFrozen(fallbackCalls[0]), true);
  service.dispose();
});
