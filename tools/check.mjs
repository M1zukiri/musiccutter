import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { run, withBrowser } from './check_browser.mjs';
import { wavInfo } from './e2e_lib.mjs';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const stageArg = args.find(a => a.startsWith('--stage='));
const invalidArg = args.some(a => a !== '--all' && !/^--stage=(?:[124]|3[ab]?)$/.test(a));
const stage = args.includes('--all') ? 'all' : (stageArg ? stageArg.split('=')[1] : '1');

async function stage1() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tempokiri-check-'));
  const fixture = path.join(out, 'test_track.wav');
  const fixture2 = path.join(out, 'repeat.wav');
  const fixture48 = path.join(out, 'test_track_48k.wav');
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', TEMPOKIRI_TEST_TRACK: fixture, TEMPOKIRI_E2E_OUT: out };
  console.log('[REC] 本轮证据与素材目录：' + out);
  try {
    const tests = fs.readdirSync('tests').filter(f => /^test_.*\.js$/.test(f)).sort().map(f => 'tests/' + f);
    await run(process.execPath, ['--test', ...tests], { env });
    await run(process.env.TEMPOKIRI_PYTHON || 'python', ['build.py'], { env });
    await run(process.execPath, ['examples/make_test_track.js', fixture], { env });
    await run(process.execPath, ['examples/make_test_track.js', fixture2], { env });
    await run(process.execPath, ['examples/make_test_track.js', fixture48, '48000'], { env });
    const digest = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    assert.equal(digest(fixture), digest(fixture2), '确定性素材两次生成摘要');
    console.log('[PASS] 素材 SHA-256 = ' + digest(fixture));
    assert.equal(wavInfo(fs.readFileSync(fixture48)).sr, 48000, '48 kHz 素材采样率');
    console.log('[PASS] 48 kHz 素材采样率 = 48000');
    await withBrowser(async browserEnv => {
      const e = { ...browserEnv, ...env, TEMPOKIRI_CDP_PORT: browserEnv.TEMPOKIRI_CDP_PORT };
      await run(process.execPath, ['tools/e2e_user.mjs', 'core', 'video', 'crossfade', 'ui', 'perf', 'autocut'], { env: e, timeout: 480000 });
      await run(process.execPath, ['tools/verify_audio_content.mjs'], { env: e });
      await run(process.execPath, ['tools/verify_audio_content.mjs'], { env: { ...e, TEMPOKIRI_TEST_TRACK: fixture48, TEMPOKIRI_E2E_OUT: path.join(out, 'sr48') } });
      console.log('[PASS] 48 kHz 源：WAV／ZIP／MP3 产物采样率跟随源、逐样本对照');
      for (const fault of ['--inject-assertion-failure', '--inject-page-error', 'toString', 'constructor']) {
        const code = await run(process.execPath, ['tools/e2e_user.mjs', fault], { env: e, expectedFailure: true, timeout: 30000 });
        assert.equal(code, 1, '故障必须通过断言汇总自然退出，而非信号退出');
        console.log('[PASS] 故障注入自然非零退出：' + fault);
      }
    });
    console.log('[PASS] 阶段 1 本地累计门禁');
  } catch (error) { console.error('[FAIL]', error.stack); process.exitCode = 1; }
}

async function stage2() {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8' };
  try {
    const tests = fs.readdirSync('tests').filter(f => /^test_.*\.js$/.test(f)).sort().map(f => 'tests/' + f);
    await run(process.execPath, ['--test', ...tests], { env });
    const started = Date.now();
    await run(process.env.TEMPOKIRI_PYTHON || 'python', ['build.py'], { env });
    const dist = path.resolve('dist/tempokiri-workstation.html');
    assert.ok(fs.existsSync(dist), '阶段 2：构建产物不存在');
    const stat = fs.statSync(dist);
    assert.ok(stat.size > 0, '阶段 2：构建产物为空');
    assert.ok(stat.mtimeMs >= started - 1000, '阶段 2：构建产物未在本次构建中更新');
    console.log('[PASS] 构建产物 = ' + path.relative(process.cwd(), dist) + ' (' + stat.size + 'B)');
    await run(process.execPath, ['tools/bench_render_mix.mjs', '--gate'], { env });
    console.log('[PASS] 阶段 2 门禁');
  } catch (error) { console.error('[FAIL]', error.stack); process.exitCode = 1; }
}

/** 阶段 3a：任务契约 + 分析迁 Worker（单测全量 + 构建 + file:// 真实浏览器 Worker 链路）。 */
async function stage3a() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tempokiri-check-3a-'));
  const fixture = path.join(out, 'test_track.wav');
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', TEMPOKIRI_TEST_TRACK: fixture, TEMPOKIRI_E2E_OUT: out };
  console.log('[REC] 本轮证据与素材目录：' + out);
  try {
    const tests = fs.readdirSync('tests').filter(f => /^test_.*\.js$/.test(f)).sort().map(f => 'tests/' + f);
    await run(process.execPath, ['--test', ...tests], { env });
    await run(process.env.TEMPOKIRI_PYTHON || 'python', ['build.py'], { env });
    const dist = path.resolve('dist/tempokiri-workstation.html');
    assert.ok(fs.existsSync(dist), '阶段 3a：构建产物不存在');
    const html = fs.readFileSync(dist, 'utf8');
    assert.ok(!html.includes("'__ANALYSIS_WORKER__'"), '阶段 3a：Worker 源码占位符未被注入');
    assert.ok(html.includes('分析 Worker 入口（阶段 3a）'), '阶段 3a：产物中缺少内嵌 Worker 源码标记');
    assert.ok(!/<script[^>]+src=/i.test(html), '阶段 3a：产物仍引用外部脚本');
    console.log('[PASS] Worker 源码内嵌（产物命中标记串、无外部 <script src>）');
    await run(process.execPath, ['examples/make_test_track.js', fixture], { env });
    await withBrowser(async browserEnv => {
      const e = { ...browserEnv, ...env, TEMPOKIRI_CDP_PORT: browserEnv.TEMPOKIRI_CDP_PORT };
      await run(process.execPath, ['tools/verify_s3a_worker.mjs'], { env: e, timeout: 600000 });
      // 过期防护 :798/:799 与切文件代次接线 :363 的反向覆盖（脚本内每个场景各 reload 一次）
      await run(process.execPath, ['tools/verify_s3a_guards.mjs'], { env: e, timeout: 600000 });
      // bench 自身对心跳分辨力有硬断言；门禁再独立复核落盘的原始数字，
      // 让「指标失去分辨力」以单独一项失败（bench 非零退出时仍先报这一项）
      let benchError = null;
      try {
        await run(process.execPath, ['tools/bench_s3a_worker.mjs'], { env: e, timeout: 900000 });
      } catch (error) {
        benchError = error;
      }
      const benchPath = path.join(out, 's3a_bench.json');
      assert.ok(fs.existsSync(benchPath), '阶段 3a 心跳分辨力：bench 未落盘 s3a_bench.json');
      const bench = JSON.parse(fs.readFileSync(benchPath, 'utf8'));
      const workerHb = bench.hbWorkerMax;
      const fallbackHb = bench.hbFallbackMax;
      const resolved = Number.isFinite(workerHb) && Number.isFinite(fallbackHb)
        && fallbackHb >= workerHb * 3 && fallbackHb >= 100;
      console.log(
        '[' + (resolved ? 'PASS' : 'FAIL') + '] 心跳分辨力：Worker 段 ' + workerHb + 'ms / 强制回退段 ' + fallbackHb +
        'ms（' + bench.hbRatio + '×，要求回退 ≥3×Worker 且 ≥100ms）'
      );
      assert.ok(resolved, '阶段 3a 心跳分辨力：Worker ' + workerHb + 'ms / 回退 ' + fallbackHb + 'ms 未达 ≥3×Worker 且 ≥100ms');
      if (benchError) throw benchError;
      await run(process.execPath, ['tools/verify_s3a_devpage.mjs'], { env: e, timeout: 600000 });
    });
    console.log('[PASS] 阶段 3a 门禁');
  } catch (error) { console.error('[FAIL]', error.stack); process.exitCode = 1; }
}

/** 阶段 3b：音频导出迁 Worker（单测全量 + 构建 + file:// 真实浏览器 Worker 链路与响应性）。 */
async function stage3b() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tempokiri-check-3b-'));
  const fixture = path.join(out, 'test_track.wav');
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', TEMPOKIRI_TEST_TRACK: fixture, TEMPOKIRI_E2E_OUT: out };
  console.log('[REC] 本轮证据与素材目录：' + out);
  try {
    const tests = fs.readdirSync('tests').filter(f => /^test_.*\.js$/.test(f)).sort().map(f => 'tests/' + f);
    await run(process.execPath, ['--test', ...tests], { env });
    await run(process.env.TEMPOKIRI_PYTHON || 'python', ['build.py'], { env });
    const dist = path.resolve('dist/tempokiri-workstation.html');
    assert.ok(fs.existsSync(dist), '阶段 3b：构建产物不存在');
    const html = fs.readFileSync(dist, 'utf8');
    assert.ok(!html.includes("'__AUDIO_WORKER__'"), '阶段 3b：导出 Worker 源码占位符未被注入');
    assert.ok(html.includes('音频 Worker 入口（阶段 3b）'), '阶段 3b：产物中缺少内嵌导出 Worker 源码标记');
    assert.ok(html.includes('function lamejs()'), '阶段 3b：产物中缺少内嵌 lamejs');
    assert.ok(!/<script[^>]+src=/i.test(html), '阶段 3b：产物仍引用外部脚本');
    console.log('[PASS] 导出 Worker 源码内嵌（产物命中标记串、内嵌 lamejs、无外部 <script src>）');
    await run(process.execPath, ['examples/make_test_track.js', fixture], { env });
    await withBrowser(async browserEnv => {
      const e = { ...browserEnv, ...env, TEMPOKIRI_CDP_PORT: browserEnv.TEMPOKIRI_CDP_PORT };
      await run(process.execPath, ['tools/verify_s3b_worker.mjs'], { env: e, timeout: 600000 });
      // bench 自身对心跳有硬断言；门禁再独立复核落盘原始数字，避免「指标失去分辨力」时
      // 只靠一个进程的退出码（bench 非零退出时仍先报独立判定）
      let benchError = null;
      try {
        await run(process.execPath, ['tools/bench_s3b_export.mjs'], { env: e, timeout: 900000 });
      } catch (error) {
        benchError = error;
      }
      const benchPath = path.join(out, 's3b_bench.json');
      assert.ok(fs.existsSync(benchPath), '阶段 3b：bench 未落盘 s3b_bench.json');
      const bench = JSON.parse(fs.readFileSync(benchPath, 'utf8'));
      const rows = (bench.rows || []).filter(r => !r.warmup);
      assert.equal(rows.length, 3, '阶段 3b：预热后应有 3 次测量');
      assert.ok(rows.every(r => r.status === 'done' && !r.fallback), '阶段 3b：基准任务必须由 Worker 完成');
      assert.ok(rows.every(r => r.fallbacks === 0), '阶段 3b：基准期间零同步回退');
      assert.ok(rows[rows.length - 1].workersCreated >= 2, '阶段 3b：未观察到导出 Worker 被创建');
      assert.ok(rows.every(r => r.hb50Max <= 250 && r.hb10Max <= 250), '阶段 3b：主线程心跳超过 250ms');
      assert.equal(new Set(rows.map(r => r.hash)).size, 1, '阶段 3b：三次产物不一致');
      assert.ok(bench.control && bench.control.fallback && bench.control.hash === rows[0].hash, '阶段 3b：强制回退产物与 Worker 不一致');
      assert.ok(Number.isFinite(bench.median) && Number.isFinite(bench.cloneMs), '阶段 3b：性能原始数字缺失');
      console.log('[PASS] 基准复核：3 次总耗时 ' + rows.map(r => r.totalMs + 'ms').join(' / ') +
        '，中位 ' + bench.median + 'ms；心跳 10ms ' + Math.max(...rows.map(r => r.hb10Max)) + 'ms / 50ms ' +
        Math.max(...rows.map(r => r.hb50Max)) + 'ms（≤250ms）；postMessage 复制 30s ' + bench.cloneMs +
        'ms / 60s ' + bench.cloneMs60 + 'ms');
      if (benchError) throw benchError;
      // 既有导出内容门禁在 Worker 化后重跑：逐样本对照 WAV/ZIP/MP3
      await run(process.execPath, ['tools/verify_audio_content.mjs'], { env: e, timeout: 600000 });
    });
    console.log('[PASS] 阶段 3b 门禁');
  } catch (error) { console.error('[FAIL]', error.stack); process.exitCode = 1; }
}

/** 阶段 4：播放控制器与 DOM 装配拆分（单测全量 + 构建自包含 + 全量 e2e + 播放专项 Live）。 */
async function stage4() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tempokiri-check-4-'));
  const fixture = path.join(out, 'test_track.wav');
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', TEMPOKIRI_TEST_TRACK: fixture, TEMPOKIRI_E2E_OUT: out };
  console.log('[REC] 本轮证据与素材目录：' + out);
  try {
    const tests = fs.readdirSync('tests').filter(f => /^test_.*\.js$/.test(f)).sort().map(f => 'tests/' + f);
    await run(process.execPath, ['--test', ...tests], { env });
    await run(process.env.TEMPOKIRI_PYTHON || 'python', ['build.py'], { env });
    const dist = path.resolve('dist/tempokiri-workstation.html');
    assert.ok(fs.existsSync(dist), '阶段 4：构建产物不存在');
    const html = fs.readFileSync(dist, 'utf8');
    assert.ok(!/<script[^>]+src=/i.test(html), '阶段 4：产物仍引用外部脚本');
    // 内联完整性：① player.js 的定义必须已打包（缺文件/改名 → 红）；② 定义早于 main.js 的装配调用（脚本顺序错 → 红）。
    const playerDef = html.indexOf('function createPlayer(deps)');
    const playerUse = html.indexOf('const player = MC.player.createPlayer(');
    assert.ok(html.includes('function mixToOriginalTime(mt)'), '阶段 4：产物缺少内联的 mixToOriginalTime（player.js 核心时间映射未打包）');
    assert.ok(playerDef !== -1, '阶段 4：产物缺少内联的 createPlayer 定义（player.js 未打包）');
    assert.ok(playerUse !== -1 && playerDef < playerUse, '阶段 4：createPlayer 定义必须早于 main.js 装配段（脚本顺序错或 player.js 内联缺失）');
    console.log('[PASS] 产物自包含（无外部 <script src>；player.js 已内联且位于 main.js 装配段之前）');
    await run(process.execPath, ['examples/make_test_track.js', fixture], { env });
    await withBrowser(async browserEnv => {
      const e = { ...browserEnv, ...env, TEMPOKIRI_CDP_PORT: browserEnv.TEMPOKIRI_CDP_PORT };
      await run(process.execPath, ['tools/e2e_user.mjs', 'core', 'video', 'crossfade', 'ui', 'perf', 'autocut'], { env: e, timeout: 480000 });
      await run(process.execPath, ['tools/verify_s4_player.mjs'], { env: e, timeout: 300000 });
    });
    console.log('[PASS] 阶段 4 门禁');
  } catch (error) { console.error('[FAIL]', error.stack); process.exitCode = 1; }
}

if (invalidArg) {
  console.error('[FAIL] 仅支持 --stage=1、--stage=2、--stage=3a、--stage=3b、--stage=3、--stage=4 或 --all。');
  process.exitCode = 1;
} else if (stage === '1') {
  await stage1();
} else if (stage === '2') {
  await stage2();
} else if (stage === '3a') {
  await stage3a();
} else if (stage === '3b') {
  await stage3b();
} else if (stage === '3') {
  await stage3a();
  await stage3b();
} else if (stage === '4') {
  await stage4();
} else {
  await stage1();
  await stage2();
  await stage3a();
  await stage3b();
  await stage4();
}
