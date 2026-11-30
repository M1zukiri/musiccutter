const test = require('node:test');
const assert = require('node:assert/strict');

test('本地门禁：成功、失败与预期故障使用真实退出码', async () => {
  const { run } = await import('../tools/check_browser.mjs');
  assert.equal(await run(process.execPath, ['-e', 'process.exitCode=0']), 0);
  await assert.rejects(run(process.execPath, ['-e', 'process.exitCode=1']), /退出码不符/);
  assert.equal(await run(process.execPath, ['-e', 'process.exitCode=1'], { expectedFailure: true }), 1);
  await assert.rejects(run(process.execPath, ['-e', 'process.exitCode=0'], { expectedFailure: true }), /退出码不符/);
});

test('本地门禁：守护超时不能冒充正常的预期失败', async () => {
  const { run } = await import('../tools/check_browser.mjs');
  await assert.rejects(run(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeout: 100, expectedFailure: true }), /子进程超时/);
});

test('本地门禁：启动错误可报告且不留下定时器', async () => {
  const { run } = await import('../tools/check_browser.mjs');
  await assert.rejects(run('tempokiri-command-that-does-not-exist', []), /ENOENT/);
});
