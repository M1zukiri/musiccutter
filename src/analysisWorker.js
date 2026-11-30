/**
 * analysisWorker.js — 分析 Worker 入口（阶段 3a）：自动 BPM 分析与自动剪辑分析的纯计算。
 *
 * 两种加载方式：
 *   1. 打包产物：build.py 把 analysis.js + autoCut.js + 本文件拼成一个字符串，由
 *      src/taskService.js 以 Blob URL 起 Worker —— 单文件离线、file:// 可用、零外部请求；
 *   2. 开发页面：new Worker('src/analysisWorker.js')，由本文件 importScripts 相邻模块。
 *
 * 算法不在 Worker 里重写：一律调用 MC.analyze / MC.autoCut.buildPlan，产物字段与
 * 主线程同步路径完全一致。
 *
 * 消息协议（与 taskService 的约定）：
 *   收到 {type:'run', id, kind, payload} → {type:'done', id, value}
 *                                        | {type:'error', id, error:{message, name}}
 *   就绪后主动发 {type:'ready'}（taskService 收到才派发任务）。
 */
if (typeof MC === 'undefined' || !MC.analyze || !MC.autoCut) {
  importScripts('musicTime.js', 'analysis.js', 'autoCut.js');
}

var KINDS = {
  /** 自动 BPM 分析：与主线程 analyzeWindow 的调用形态一致。 */
  bpm: function (payload) {
    return MC.analyze(payload.pcm, payload.opts);
  },
  /** 自动剪辑分析：与主线程 autoCut.buildPlan 的调用形态一致。 */
  autocut: function (payload) {
    return MC.autoCut.buildPlan(payload.pcm, payload.opts);
  },
};

self.onmessage = function (e) {
  var msg = e && e.data;
  if (!msg || msg.type !== 'run') return;
  var run = KINDS[msg.kind];
  try {
    if (typeof run !== 'function') throw new Error('未知分析任务类型：' + msg.kind);
    var value = run(msg.payload || {});
    self.postMessage({ type: 'done', id: msg.id, value: value });
  } catch (err) {
    self.postMessage({
      type: 'error',
      id: msg.id,
      error: { message: String((err && err.message) || err), name: (err && err.name) || null },
    });
  }
};

self.postMessage({ type: 'ready' });
