const { test } = require('node:test');
const assert = require('node:assert/strict');
const { listenWindow, musicalLength } = require('../src/autoCutModal.js');
const { buildGrid } = require('../src/analysis.js');
const g = buildGrid({segments: [{bpm:120, beatsPerBar:4, bars:2}, {bpm:120, beatsPerBar:4, beatUnit:8, bars:4}], duration:8});
test('试听从切点向两侧按各自速度走 1.5 小节', () => {
  assert.deepEqual(listenWindow(4,g), {start:1,end:5.5});
  assert.deepEqual(listenWindow(4.5,g), {start:2,end:6});
  assert.deepEqual(listenWindow(7.5,g,7.9), {start:6,end:7.9});
  assert.deepEqual(listenWindow(0,null,1), {start:0,end:1});
});
test('区间按锚点计小节，不把余格或跨段长度取整', () => {
  assert.equal(musicalLength(g,4,6),2);
  assert.equal(musicalLength(g,3.5,4.5),.75);
  assert.equal(musicalLength(g,-1,1),null);
  assert.equal(musicalLength(g,7,9),null);
});
