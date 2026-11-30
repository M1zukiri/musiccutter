'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const s = require('../src/sequence.js');
const {create} = require('../src/rangeInput.js');
const {buildGrid} = require('../src/analysis.js');
const {fmtTime} = require('../src/ui.js');
test('时标先取整再进位，负号只应用于完整时刻', () => {
  assert.equal(fmtTime(59.96), '1:00.0');
  assert.equal(fmtTime(-0.1), '-0:00.1');
  assert.equal(fmtTime(-59.96), '-1:00.0');
  assert.equal(fmtTime(-0.001), '0:00.0');
});
const grid = bpm => buildGrid({duration:10,segments:[{bpm, beatsPerBar:4, beatUnit:4, bars:3, resolution:4}]});
class Element {
  constructor() { this.children=[]; this.handlers={}; this.classList={toggle(){}}; }
  appendChild(e){ this.children.push(e); return e; }
  replaceChildren(e){this.children=[e];}
  setAttribute(){}
  addEventListener(k,f){this.handlers[k]=f;}
  get valueAsNumber(){return parseFloat(this.value);}
  all(){return [this,...this.children.flatMap(e=>e.all())];}
}
function fixture(t, value) {
  const prev=global.document; global.document={createElement:()=>new Element()};t.after(()=>{global.document=prev;});
  let g=grid(120), changes=[];
  const comp=create(new Element(),{value,getGrid:()=>g,onChange:v=>changes.push(v)});
  const find=cls=>comp.el.all().find(e=>(e.className||'').split(' ').includes(cls));
  const view=mode=>comp.el.all().find(e=>e.type==='radio' && e.value===mode).handlers.change();
  return {comp,find,view,changes,regrid:b=>{g=grid(b);comp.refresh();}};
}

test('只切换编辑单位不提交、不量化；保存恢复保留原始秒和样本', t=>{
  const x=fixture(t,{mode:'time',startTime:0.10000713,endTime:0.20000421});
  const original=x.comp.getSpec();x.view('bars');x.view('time');x.view('bars');
  assert.deepEqual(x.comp.getSpec(),original);assert.equal(x.changes.length,0);
  x.comp.setValue(JSON.parse(JSON.stringify(original)));
  assert.deepEqual(s.itemToPart(x.comp.getSpec(),192000),s.itemToPart(original,192000));
});
test('改起点仅移动起点；固定终点后按网格随动；负数和外部秒有效',t=>{
  const x=fixture(t,{mode:'time',startTime:-0.1234567,endTime:1.708495});
  x.view('bars');x.find('ri-sb').value='1';x.find('ri-sb').handlers.change();
  assert.equal(x.changes[0].mode,'mixed');assert.equal(x.changes[0].startTime,0);assert.equal(x.changes[0].endTime,1.708495);
  x.regrid(60);assert.equal(x.comp.getSpec().endTime,1.708495);
  x.find('ri-fix-end').handlers.click();assert.equal(x.comp.getSpec().endTime,2);
  x.regrid(120);assert.equal(x.comp.getSpec().endTime,1);
});
test('已精确对齐仍可显式按格固定；另一端不随 BPM 改变',t=>{
  const x=fixture(t,{mode:'time',startTime:0.5,endTime:2.134567});
  x.find('ri-fix-start').handlers.click();const frozen=JSON.parse(JSON.stringify(x.comp.getSpec()));
  x.comp.setValue(frozen);x.regrid(60);
  assert.equal(x.comp.getSpec().startTime,1);assert.equal(x.comp.getSpec().endTime,2.134567);
  assert.equal(x.comp.getSpec().startMode,'bars');assert.equal(x.comp.getSpec().endMode,'time');
});
