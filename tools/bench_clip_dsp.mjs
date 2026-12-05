// 创建时间：2026-12-05 13:45:40 +08:00
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const out = path.join(root, 'dist/dsp-ab');
fs.mkdirSync(out, { recursive: true });
const hash = b => createHash('sha256').update(b).digest('hex');
const baseline = execFileSync('git', ['show','ce5f849:src/clipDsp.js'], { cwd: root });
const oldModule = { exports: {} };
vm.runInNewContext(baseline.toString(), { module: oldModule, Float32Array, Float64Array });
const old = oldModule.exports;
const newPath = path.join(root, 'src/clipDsp.js');
const currentHash = hash(fs.readFileSync(newPath));
const tLoad = performance.now();
const fresh = require(newPath);
const loadMs = performance.now() - tLoad;
if (!fresh.processClipChannels) throw Error('新版 DSP 未就绪');

// 读取 PCM16 WAV，不隐式重采样或降混。
function readWav(file) {
  const b = fs.readFileSync(file); let sr, channels, bits, fmt, data;
  for (let p = 12; p + 8 <= b.length;) {
    const tag = b.toString('ascii', p, p + 4), size = b.readUInt32LE(p + 4), q = p + 8;
    if (tag === 'fmt ') { fmt = b.readUInt16LE(q); channels = b.readUInt16LE(q+2); sr = b.readUInt32LE(q+4); bits = b.readUInt16LE(q+14); }
    if (tag === 'data') data = b.subarray(q,q+size);
    p = q + size + (size & 1);
  }
  if (fmt !== 1 || bits !== 16 || !data || ![1,2].includes(channels)) throw Error('需要单声道或立体声 PCM16 WAV');
  const n = data.length / (2 * channels);
  return { sr, pcm: Array.from({ length: channels }, (_, c) => Float32Array.from({length:n}, (_,i) => data.readInt16LE((i*channels+c)*2)/32768)) };
}
function writeWav(name, pcm, sr, scale=1) {
  const n = pcm[0].length, c = pcm.length, b = Buffer.alloc(44+n*c*2);
  b.write('RIFF',0); b.writeUInt32LE(b.length-8,4); b.write('WAVEfmt ',8); b.writeUInt32LE(16,16);
  b.writeUInt16LE(1,20); b.writeUInt16LE(c,22); b.writeUInt32LE(sr,24); b.writeUInt32LE(sr*c*2,28);
  b.writeUInt16LE(c*2,32); b.writeUInt16LE(16,34); b.write('data',36); b.writeUInt32LE(n*c*2,40);
  for (let i=0;i<n;i++) for(let j=0;j<c;j++) b.writeInt16LE(Math.max(-32768, Math.min(32767,Math.round(pcm[j][i]*scale*32768))),44+(i*c+j)*2);
  fs.writeFileSync(path.join(out,name+'.wav'),b);
}
function stats(pcm) {
  let peak=0, sum=0, bad=0, clips=0, count=0;
  for(const ch of pcm) for(const v of ch) { count++; if(!Number.isFinite(v)){bad++;continue;} peak=Math.max(peak,Math.abs(v)); sum+=v*v; if(Math.abs(v)>1) clips++; }
  return {frames:pcm[0].length,channels:pcm.length,peak,rms:Math.sqrt(sum/count),bad,clips};
}
const sourceFile=path.join(out,'nutcracker.wav');
const {sr,pcm}=readWav(sourceFile);
const sourceMeta={title:'Dance of the Sugar Plum Fairy',attribution:'P.I. Tchaikovsky (composer), Kevin MacLeod (arranger)',license:'CC-BY-4.0',licenseUrl:'https://creativecommons.org/licenses/by/4.0/',source:'https://freemusicarchive.org/music/Kevin_MacLeod/Classical_Sampler/Dance_of_the_Sugar_Plum_Fairy',download:'https://librosa.org/data/audio/Kevin_MacLeod_-_P_I_Tchaikovsky_Dance_of_the_Sugar_Plum_Fairy.hq.ogg',changes:'librosa HQ excerpt 前12秒，解码并转 PCM16；A/B 施加变调或变速',sha256:hash(fs.readFileSync(sourceFile))};
const cases=[{semitones:0,speed:1},{semitones:0.01,speed:1},{semitones:0.1,speed:1},{semitones:2,speed:1},{semitones:-2,speed:1},{semitones:12,speed:1},{semitones:-12,speed:1},{semitones:0,speed:.5},{semitones:0,speed:2},{semitones:3.25,speed:1.5}];
const renderOld=o=>pcm.map(ch=>old.processClip(ch,sr,o));
const renderNew=o=>fresh.processClipChannels(pcm,sr,o);
const coldStart=performance.now(); renderNew({semitones:2,speed:1}); const coldMs=performance.now()-coldStart;
const report={date:new Date().toISOString(),node:process.version,cpu:os.cpus()[0].model,platform:os.platform(),source:sourceMeta,sampleRate:sr,sourceStats:stats(pcm),baseline:'ce5f849:src/clipDsp.js',baselineHash:hash(baseline),currentHash,currentBytes:fs.statSync(newPath).size,baselineBytes:baseline.length,wasmBundleBytes:fs.statSync(path.join(root,'lib/signalsmithStretch.js')).size,loadMs,coldMs,sourceSeconds:pcm[0].length/sr,repeats:3,cases:[]};
const save=()=>fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2));
for(const o of cases) {
  const key=`pitch_${o.semitones}_speed_${o.speed}`;
  const compatible=o.speed===1 && Number.isInteger(o.semitones);
  const comparable=o.speed===1;
  const runs={old:[],new:[]}; let a,b;
  for(let r=0;r<3;r++) for(const version of (r%2?['new','old']:['old','new'])) {
    if(version==='old'&&!comparable) continue;
    const t=performance.now(); const result=version==='old'?renderOld(o):renderNew(o); runs[version].push(performance.now()-t);
    if(version==='old') a=result; else b=result;
  }
  const median=x=>x.length?[...x].sort((a,b)=>a-b)[Math.floor(x.length/2)]:null;
  const expected=Math.round(pcm[0].length/o.speed), sb=stats(b), sa=a?stats(a):null;
  if(sb.bad||sb.frames!==expected||sb.channels!==pcm.length) throw Error(`新版输出无效 ${key}`);
  const scale=Math.min(1,.98/Math.max(sb.peak,sa?.peak||0,report.sourceStats.peak));
  writeWav(key+'_new',b,sr,scale); if(a)writeWav(key+'_old',a,sr,scale);
  const oldMs=median(runs.old),newMs=median(runs.new);
  report.cases.push({...o,key,compatible,oldEffectiveSemitones:comparable?Math.round(o.semitones):null,expected,old:sa,new:sb,runs,oldMs,newMs,newRealtime:expected/sr*1000/newMs,oldRealtime:oldMs?pcm[0].length/sr*1000/oldMs:null,scale});
  save(); console.log(key,oldMs,newMs);
}
writeWav('original',pcm,sr);
const fmt=n=>n===null?'—':n.toFixed(2);
const rows=report.cases.map(c=>`| ${c.semitones} | ${c.speed} | ${fmt(c.oldMs)} | ${fmt(c.newMs)} | ${fmt(c.newRealtime)} | ${c.new.frames} | ${c.oldEffectiveSemitones??'不支持'} |`).join('\n');
fs.writeFileSync(path.join(out,'report.md'),`# DSP A/B 测量\n\n素材：${sourceMeta.title}，${sourceMeta.attribution}。授权： [CC-BY-4.0](${sourceMeta.licenseUrl})。 [来源](${sourceMeta.source})；[下载](${sourceMeta.download})。${sourceMeta.changes}。\n\n环境：${report.cpu}，${report.node}，${sr} Hz，${pcm.length} 声道，${report.sourceSeconds} 秒。\n\n- 旧基线 SHA-256：${report.baselineHash}\n- 新 DSP SHA-256：${currentHash}\n- 模块加载 ${fmt(loadMs)} ms；首次新 DSP 调用 ${fmt(coldMs)} ms（不计加载）。\n- 旧/new DSP 源文件 ${report.baselineBytes}/${report.currentBytes} 字节，WASM 包 ${report.wasmBundleBytes} 字节。\n\n| 半音 | 倍速 | 旧中位 ms | 新中位 ms | 新输出实时倍率 | 输出帧数 | 旧实际半音 |\n|---:|---:|---:|---:|---:|---:|---:|\n${rows}\n\n每项 3 次交替测量，排除 WAV 写入，未扣除 GC。旧引擎不支持变速，小数半音取整，不视为等效对比。每组 WAV 使用共同防削波系数，详细浮点峰值、RMS、削波计数及耗时样本见 report.json。客观检查不代表主观音质，用户需试听。\n`);
console.log('报告：',out);
