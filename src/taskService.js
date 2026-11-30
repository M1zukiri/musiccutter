/**
 * taskService.js — 分析任务契约（阶段 3：「任务契约 + 分析迁 Worker」）。
 *
 * 一次分析 = 一个任务 {id, generation, kind, payload, snapshot}：
 *   id          单调递增的任务编号（一次回复只归属原任务，编号不符即丢弃）
 *   generation  文件代次（切文件/重新导入自增；代次不符的回复一律丢弃）
 *   kind        任务类型（bpm = 自动 BPM 分析；autocut = 自动剪辑分析）
 *   payload     计算输入（PCM 副本 + 参数；提交后与界面状态无关）
 *   snapshot    完整参数快照（提交时刻的参数留档，冻结后不受界面再改参数影响）
 *
 * 状态机 pending → running → done | failed，终态不回退，也不造百分比；
 * 取消与过期走 cancelled（不当作失败、也不回退同步路径）。
 *
 * 失效来源：同类型新任务提交、切文件（代次变）、关闭识别/自动剪辑弹窗、
 * 用户取消 —— 旧结果一律丢弃：不写界面、不触发下载、不覆盖当前输入。
 *
 * 回退：只有「Worker 基础设施不可用 / 初始化失败」才按同一快照同步回退，
 * 每个任务最多一次；任务内业务错误走失败路径，取消/过期绝不回退。
 *
 * 资源：任务结束（完成/失败/失效）后清定时器、挂起请求与 payload 引用；
 * Worker 句柄与 Blob URL 在队列排空时释放，dispose 可重复调用（幂等）。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    global.MC = global.MC || {};
    global.MC.taskService = factory(); // 命名空间挂载：MC.taskService.createService(...)
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * 打包产物内嵌的 Worker 源码（analysis.js + autoCut.js + analysisWorker.js 拼接）。
   * 由 build.py 替换为字符串字面量；开发页面保持占位符 → 退回 src/analysisWorker.js。
   */
  const ANALYSIS_WORKER_SOURCE = '__ANALYSIS_WORKER__';
  const ANALYSIS_DEV_WORKER_URL = 'src/analysisWorker.js';

  const TERMINAL = { done: 1, failed: 1, cancelled: 1, stale: 1 };
  const DEFAULT_TIMEOUT_MS = 120000;

  function isPlaceholder(source) {
    return typeof source === 'string' && source.charAt(0) === '_';
  }

  /** 用内嵌源码起 Worker（Blob URL，file:// 下同样可用）；未打包时用 devUrl 源文件。 */
  function createWorkerFromSource(source, devUrl) {
    if (typeof Worker === 'undefined') throw new Error('Worker 不可用');
    if (isPlaceholder(source)) {
      // 开发页面：Worker 脚本自行 importScripts 相邻源文件
      return { worker: new Worker(devUrl) };
    }
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) {
      throw new Error('Blob URL 不可用');
    }
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try {
      return { worker: new Worker(url), release: () => URL.revokeObjectURL(url) };
    } catch (e) {
      URL.revokeObjectURL(url);
      throw e;
    }
  }

  function createAnalysisWorker() {
    return createWorkerFromSource(ANALYSIS_WORKER_SOURCE, ANALYSIS_DEV_WORKER_URL);
  }

  function normalizeError(e) {
    if (!e) return { message: '未知错误' };
    if (typeof e === 'string') return { message: e };
    return { message: String(e.message || e), name: e.name || null };
  }

  /** 参数快照：JSON 复制后深冻结 —— 提交后界面再改参数不影响已提交任务。 */
  function freezeSnapshot(snapshot) {
    if (snapshot == null) return null;
    let copy;
    try {
      copy = JSON.parse(JSON.stringify(snapshot));
    } catch (e) {
      return null; // 快照不可序列化：视为无快照，不阻塞任务
    }
    const walk = (v) => {
      if (!v || typeof v !== 'object' || Object.isFrozen(v)) return v;
      for (const k of Object.keys(v)) walk(v[k]);
      return Object.freeze(v);
    };
    return walk(copy);
  }

  /**
   * @param {object} [options]
   * @param {() => {worker: Worker, release?: () => void}} [options.createWorker] 起 Worker（默认用 workerSource）
   * @param {string} [options.workerSource] 打包内嵌的 Worker 源码（占位符则退回 devWorkerUrl）
   * @param {string} [options.devWorkerUrl] 开发期 Worker 脚本地址
   * @param {(kind: string, payload: object, snapshot: object) => any} [options.runFallback] 同步回退实现
   * @param {number} [options.timeoutMs] 单任务超时（到点走失败路径，不回退）
   * @param {number} [options.generation] 初始文件代次
   */
  function createService(options) {
    const opts = options || {};
    const workerSource = typeof opts.workerSource === 'string' ? opts.workerSource : ANALYSIS_WORKER_SOURCE;
    const devWorkerUrl = typeof opts.devWorkerUrl === 'string' ? opts.devWorkerUrl : ANALYSIS_DEV_WORKER_URL;
    const createWorker = typeof opts.createWorker === 'function'
      ? opts.createWorker
      : () => createWorkerFromSource(workerSource, devWorkerUrl);
    const runFallback = typeof opts.runFallback === 'function' ? opts.runFallback : null;
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;

    let nextId = 0;
    let fileGeneration = Number.isFinite(opts.generation) ? opts.generation : 0;
    let disposed = false;
    const records = new Map(); // id → 待办/在途任务（终态即删）
    const currentByKind = new Map(); // kind → 当前任务 id（同类型新任务使其失效）
    const queue = []; // 待派发任务 id
    let inflight = null; // 在 Worker 里跑的任务 id
    let handle = null; // {worker, release}
    let workerState = 'none'; // none | starting | ready
    let infraDead = false; // 基础设施已判不可用（本服务不再重试起 Worker）
    let pumpSuspended = false; // 批量失效期间不派发（避免把已作废的队列任务又拉起来）
    const counter = {
      submitted: 0, completed: 0, failed: 0, cancelled: 0, stale: 0,
      fallbacks: 0, timeouts: 0, workersCreated: 0, workersReleased: 0,
    };

    function makeResult(status, rec, extra) {
      return Object.assign({
        status,
        id: rec.id,
        kind: rec.kind,
        generation: rec.generation,
      }, extra || {});
    }

    function releaseWorker() {
      const prev = handle;
      handle = null;
      workerState = 'none';
      if (!prev) return; // 幂等：已释放
      try { if (prev.worker) prev.worker.terminate(); } catch (e) { /* 已终止 */ }
      try { if (typeof prev.release === 'function') prev.release(); } catch (e) { /* 已回收 */ }
      counter.workersReleased++;
    }

    /** 结束任务：清定时器与引用、移出索引，解析调用方拿到的 Promise（终态不回退）。 */
    function settle(rec, status, extra) {
      if (!rec || TERMINAL[rec.state]) return;
      rec.state = status;
      if (rec.timer) {
        clearTimeout(rec.timer);
        rec.timer = null;
      }
      records.delete(rec.id);
      if (currentByKind.get(rec.kind) === rec.id) currentByKind.delete(rec.kind);
      if (inflight === rec.id) inflight = null;
      rec.payload = null;
      rec.snapshot = null;
      if (status === 'done') counter.completed++;
      else if (status === 'failed') counter.failed++;
      else if (status === 'cancelled') counter.cancelled++;
      else counter.stale++;
      const resolve = rec.resolve;
      rec.resolve = null;
      if (resolve) resolve(makeResult(status, rec, extra));
    }

    function ensureWorker() {
      if (handle) return true;
      if (infraDead) return false; // 基础设施已判不可用：本服务不再重试
      let created;
      try {
        created = createWorker();
      } catch (e) {
        infraDead = true;
        return false;
      }
      if (!created || !created.worker || typeof created.worker.postMessage !== 'function') {
        infraDead = true;
        return false;
      }
      handle = created;
      workerState = 'starting';
      counter.workersCreated++;
      created.worker.onmessage = (e) => onWorkerMessage(e && e.data);
      created.worker.onerror = () => onWorkerError();
      created.worker.onmessageerror = () => onWorkerError();
      return true;
    }

    function onWorkerError() {
      if (workerState === 'starting') {
        // 初始化失败：判定基础设施不可用，按同一快照同步回退（每个任务最多一次）
        releaseWorker();
        infraDead = true;
        const waiting = inflight !== null ? records.get(inflight) : null;
        inflight = null;
        if (waiting && waiting.state === 'pending') runSyncFallback(waiting);
        else pump();
        return;
      }
      // 就绪后崩溃：业务失败路径，不回退
      const rec = inflight !== null ? records.get(inflight) : null;
      releaseWorker();
      if (rec) settle(rec, 'failed', { error: { message: 'Worker 异常终止' } });
      afterSettle();
    }

    function onWorkerMessage(data) {
      if (!data || typeof data !== 'object') return;
      if (data.type === 'ready') {
        if (workerState === 'starting') {
          workerState = 'ready';
          const rec = inflight !== null ? records.get(inflight) : null;
          if (rec && rec.state === 'pending') startTask(rec);
          else pump();
        }
        return;
      }
      // 编号错配/迟到回复：找不到记录或不在运行态 → 丢弃（不解析、不回写）
      const rec = records.get(data.id);
      if (!rec || rec.state !== 'running') return;
      if (data.type === 'done') settle(rec, 'done', { value: data.value });
      else if (data.type === 'error') settle(rec, 'failed', { error: normalizeError(data.error) });
      else return;
      afterSettle();
    }

    /** 队列空 → 释放 Worker 句柄与 Blob URL；否则继续派发。 */
    function afterSettle() {
      if (disposed) {
        releaseWorker();
        return;
      }
      if (records.size === 0) {
        releaseWorker();
        return;
      }
      pump();
    }

    function startTask(rec) {
      rec.state = 'running';
      rec.timer = setTimeout(() => {
        rec.timer = null;
        if (rec.state !== 'running') return;
        counter.timeouts++;
        settle(rec, 'failed', { error: { message: '任务超时（' + timeoutMs + 'ms）', timeout: true } });
        releaseWorker(); // 跑僵的 Worker 无法打断，只能终止
        afterSettle();
      }, timeoutMs);
      try {
        handle.worker.postMessage({ type: 'run', id: rec.id, kind: rec.kind, payload: rec.payload });
      } catch (e) {
        settle(rec, 'failed', { error: normalizeError(e) });
        releaseWorker();
        afterSettle();
      }
    }

    /** 仅基础设施不可用时使用：同一快照同步算一次。 */
    function runSyncFallback(rec) {
      if (!runFallback) {
        settle(rec, 'failed', { error: { message: 'Worker 不可用，且未提供同步回退' } });
        afterSettle();
        return;
      }
      counter.fallbacks++;
      rec.state = 'running';
      try {
        const value = runFallback(rec.kind, rec.payload, rec.snapshot);
        settle(rec, 'done', { value, fallback: true });
      } catch (e) {
        settle(rec, 'failed', { error: normalizeError(e) });
      }
      afterSettle();
    }

    function pump() {
      if (disposed || pumpSuspended || inflight !== null) return;
      let rec = null;
      while (queue.length) {
        const candidate = records.get(queue.shift());
        if (candidate && candidate.state === 'pending') {
          rec = candidate;
          break;
        }
      }
      if (!rec) return;
      inflight = rec.id;
      if (!ensureWorker()) {
        // 基础设施不可用：不进 Worker，按同一快照同步回退一次
        runSyncFallback(rec);
        return;
      }
      if (workerState === 'ready') startTask(rec);
      // 其余情况等 ready 事件（onWorkerMessage 里续派）
    }

    function cancel(id, status, reason) {
      const rec = records.get(id);
      if (!rec || TERMINAL[rec.state]) return false;
      const wasRunning = rec.state === 'running';
      const idx = queue.indexOf(id);
      if (idx >= 0) queue.splice(idx, 1);
      settle(rec, status || 'cancelled', { reason: reason || 'cancelled' });
      // 正在 Worker 里计算的任务无法打断，只能终止 Worker（下次任务重建）
      if (wasRunning) releaseWorker();
      pump();
      return true;
    }

    function handleOf(rec, promise) {
      return {
        id: rec.id,
        kind: rec.kind,
        get generation() { return rec.generation; },
        get state() { return rec.state; },
        promise,
        cancel: (reason) => cancel(rec.id, 'cancelled', reason),
      };
    }

    function submit(request) {
      const req = request || {};
      const kind = String(req.kind || '');
      if (!kind) throw new Error('任务缺少 kind');
      const gen = Number.isFinite(req.generation) ? req.generation : fileGeneration;
      const payload = req.payload || null;
      const snapshot = freezeSnapshot(req.snapshot);
      let resolveFn = null;
      const promise = new Promise((r) => { resolveFn = r; });
      const rec = {
        id: 0, kind, generation: gen, payload, snapshot,
        state: 'pending', resolve: resolveFn, timer: null,
      };
      if (disposed) {
        rec.state = 'cancelled';
        resolveFn(makeResult('cancelled', rec, { reason: 'disposed' }));
        return handleOf(rec, promise);
      }
      // 同类型新任务提交 → 前一个同类型任务立即失效（旧结果不得回写）
      const prev = currentByKind.get(kind);
      if (prev != null) cancel(prev, 'cancelled', 'superseded');
      rec.id = ++nextId;
      counter.submitted++;
      if (gen !== fileGeneration) {
        // 提交时已过期（切文件后旧调用的迟到提交）：直接判过期，不入队
        rec.state = 'stale';
        counter.stale++;
        resolveFn(makeResult('stale', rec, { reason: 'generation' }));
        return handleOf(rec, promise);
      }
      records.set(rec.id, rec);
      currentByKind.set(kind, rec.id);
      queue.push(rec.id);
      pump();
      return handleOf(rec, promise);
    }

    /** 切文件（重新导入）：代次变 → 所有非当前代次任务过期。 */
    function setGeneration(generation) {
      if (!Number.isFinite(generation) || generation === fileGeneration) return;
      fileGeneration = generation;
      const staleIds = [];
      for (const rec of records.values()) if (rec.generation !== generation) staleIds.push(rec.id);
      for (const id of staleIds) cancel(id, 'stale', 'generation');
    }

    function cancelKind(kind, reason) {
      const id = currentByKind.get(kind);
      if (id == null) return false;
      return cancel(id, 'cancelled', reason || 'kind');
    }

    function cancelAll(reason) {
      const ids = Array.from(records.keys());
      pumpSuspended = true; // 批量失效期间不派发：否则队列里的下一个任务会被立刻拉起再取消
      try {
        for (const id of ids) cancel(id, 'cancelled', reason || 'all');
      } finally {
        pumpSuspended = false;
      }
      pump();
    }

    /** 释放全部资源；可重复调用（幂等）。 */
    function dispose() {
      if (disposed) return;
      cancelAll('dispose');
      disposed = true;
      queue.length = 0;
      inflight = null;
      releaseWorker();
    }

    function stats() {
      return Object.assign({}, counter, {
        live: records.size,
        queued: queue.length,
        inflight,
        workerState: infraDead ? 'dead' : workerState,
        generation: fileGeneration,
        disposed,
      });
    }

    return {
      submit,
      cancel,
      cancelKind,
      cancelAll,
      setGeneration,
      dispose,
      stats,
      generation: () => fileGeneration,
    };
  }

  return {
    createService,
    createAnalysisWorker,
    createWorkerFromSource,
    freezeSnapshot,
    ANALYSIS_WORKER_SOURCE,
  };
});
