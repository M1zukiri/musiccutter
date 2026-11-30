// 用法：以独立配置启动 Edge，开放 CDP 端口 9339，或用 TEMPOKIRI_CDP_PORT 指定。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Cdp } from './e2e_lib.mjs';

const port = Number(process.env.TEMPOKIRI_CDP_PORT || 9339);
const browser = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
assert.match(browser.Browser, /Edg\//);
console.log(browser.Browser);
const c = await Cdp.connect({port});
const q = JSON.stringify;
const js = s => c.evalJs(s);
const click = s => c.click(s);
const read = s => js(`Number(document.querySelector(${q(s)}).value)`);
async function input(selector, value) {
  await js(`(() => {const e=document.querySelector(${q(selector)}); if(!e || e.disabled) throw Error('不可编辑：'+${q(selector)}); e.value=${q(String(value))}; if(e.value!==${q(String(value))}) throw Error('无效输入：'+${q(selector)}); for (const type of ['input','change']) e.dispatchEvent(new Event(type,{bubbles:true}));})()`);
}
const url = pathToFileURL(path.resolve('dist/tempokiri-workstation.html')).href;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'tempokiri-music-'));
const wav = path.join(tmp,randomUUID()+'.wav');
fs.copyFileSync(path.resolve('examples/test_track.wav'),wav);
const key = path.basename(wav);
const state = `Object.entries(JSON.parse(localStorage.getItem('tempokiri.remix.settings.v1') || '{}')).find(([k])=>k.includes(${q(key)}))?.[1]?.sequence`;
const wait = (expr, label) => c.waitFor(expr,7000,label);
async function openAudio() {
  await c.navigate(url); await c.injectFile(wav);
  await wait(`!document.getElementById('controlBar').hidden`,'源素材已解码');
}
async function grid(bpm) {
  await click('#btnSettings');
  await input('.seg-bpm',bpm); await input('.seg-beats',6); await input('.seg-unit',8); await input('.seg-res',6); await input('#mOffset',0);
  await click('#mOk'); await wait(`document.getElementById('modalOverlay').hidden`,'网格确认');
}
async function download(tab,ext,config) {
  const dl=fs.mkdtempSync(path.join(tmp,'download-'));
  await c.prepareDownloads(dl); await click('#btnExport'); await click(`.exp-tab[data-tab="${tab}"]`); await config(); await c.trustedClick('#xOk');
  return fs.readFileSync(await c.waitForDownload(dl,'.'+ext,15000));
}
const host='#maRange';
const toggle = (base,mode)=>click(`${base} input[type="radio"][value="${mode}"]`);
const start=.100137,end=1.203491;
async function clip(expectedStart,expectedEnd,startMode,endMode) {
  const expected={startTime:expectedStart,endTime:expectedEnd,startMode,endMode};
  await wait(`Object.entries(${q(expected)}).every(([k,v])=>(${state})?.[0]?.[k]===v)`,JSON.stringify(expected));
  console.log('PASS 片段',expected);
}
try {
  await openAudio(); await grid(120);
  const data=JSON.parse(await download('data','json',()=>input('#dFormat','json')));
  assert.equal(data.segments[0].barDur,1.5); assert.equal(data.bars[0].endSec,1.5); assert.equal(data.beats[1].timeSec,.25);
  console.log('PASS 导出节拍 JSON：120 BPM、6/8，每小节 1.5 秒，每格 0.25 秒');
  await click('#btnManualAdd'); await toggle(host,'time'); await input(`${host} .ri-te`,end); await input(`${host} .ri-ts`,start);
  await toggle(host,'bars'); await toggle(host,'time'); assert.equal(await read(`${host} .ri-ts`),start); assert.equal(await read(`${host} .ri-te`),end);
  await toggle(host,'bars'); await click('#btnManualOk'); await clip(start,end,'time','time');
  await openAudio(); await wait(`document.querySelectorAll('.seq-card').length===1`,'片段恢复');
  const card='.seq-card'; await click(`${card} .seq-toggle`); await toggle(card,'time');
  assert.equal(await read(`${card} .ri-ts`),start); assert.equal(await read(`${card} .ri-te`),end);
  await toggle(card,'bars'); await input(`${card} .ri-sc`,2); await clip(.25,end,'bars','time');
  await grid(60); await clip(.5,end,'bars','time');
  await openAudio(); await wait(`document.querySelectorAll('.seq-card').length===1`,'混合片段恢复'); await grid(120); await clip(.25,end,'bars','time');
  await click('#btnSilentAdd'); await input('#silentBpm',120); await input('#silentMeter','6/8'); await input('#silentUnit','beat'); await input('#silentQty',3);
  assert.equal(await read('#silentQtySec'),.75); await click('#silentSec'); await click('#silentMus'); assert.equal(await read('#silentQty'),3);
  await click('#btnSilentOk'); await wait(`(${state})?.[1]?.durationSec===0.75`,'静音段落盘');
  assert.equal(await js(`(${state})[1].unit`),'beat');
  await openAudio(); await wait(`document.querySelectorAll('.seq-card').length===2`,'静音和片段恢复');
  const out=await download('audio','wav',async()=>{await input('#aFormat','wav');await input('#aBitDepth',16);await input('#aSampleRate','44100');});
  const chunks={}; for(let n=12;n+8<=out.length;){const size=out.readUInt32LE(n+4);chunks[out.toString('ascii',n,n+4)]=out.subarray(n+8,n+8+size);n+=8+size+(size&1);}
  const fmt=chunks['fmt '], pcm=chunks.data, sr=fmt.readUInt32LE(4), align=fmt.readUInt16LE(12);
  const clipFrames=Math.round(end*sr)-Math.round(.25*sr), silentFrames=.75*sr;
  const join=await js(`Number(document.querySelector('.exp-inherit-ms').textContent)`);
  const frames=clipFrames+silentFrames-Math.round(join*sr/1000);
  assert.equal(sr,44100);assert.equal(fmt.readUInt16LE(14),16);assert.equal(pcm.length/align,frames);
  assert(pcm.subarray(0,(clipFrames-2000)*align).some(v=>v),'非静音源不能全零');
  assert(pcm.subarray(clipFrames*align).every(v=>v===0),'尾部静音不能有非零样本');
  assert.deepEqual(await c.pageErrs(),[]);
  console.log(`PASS WAV：${frames} 帧，交叉淡化 ${join} ms，静音 ${silentFrames} 帧，恢复后导出，页面零异常`);
} finally {await c.close();}
