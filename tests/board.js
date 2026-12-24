// Run with node tests/board.js
const assert = require('node:assert/strict');
const BV = require('../src/core');
const P = require('../src/pcbdoc');
const outer = [[0,0],[1000,0],[1000,700],[0,700]];
const inner = [[350,200],[650,200],[650,500],[350,500]];
const vertices = points => points.map(([x,y],i)=> '|VX'+i+'='+x+'mil|VY'+i+'='+y+'mil').join('');
const board = '|RECORD=Board'+vertices(outer);
const parts = ['C129A','c129b'].map((label,i)=>[
  '|RECORD=Component|SOURCEDESIGNATOR=C129|SOURCEUNIQUEID='+i,
  '|RECORD=Text|COMPONENT='+i+'|DESIGNATOR=TRUE|TEXT='+label,
  '|RECORD=Pad|COMPONENT='+i+'|X='+(150+i*700)+'mil|Y=350mil|XSIZE=45mil|YSIZE=45mil|NAME=1'
].join('\n')).join('\n');
const ascii = [board,parts,'|RECORD=Region|ISBOARDCUTOUT=TRUE|KIND=0'+vertices(inner),
  '|RECORD=Region|ISBOARDCUTOUT=FALSE|KIND=1'+vertices(inner)].join('\n');
const b = BV.build({pins:BV.parseAscii(ascii)});
assert.deepEqual(b.parts.map(p=>p.ref),['C129A','c129b']);
assert.equal(P.placedRef({SOURCEDESIGNATOR:'C129B'},'C129'),'C129B');
assert.equal(b.cutPaths.length,1);
assert.deepEqual(b.cutPaths[0][0],[360,210]);
assert.deepEqual(BV.readJson(BV.writeJson(b,'test')).cutPaths,b.cutPaths);
function tracks(points,n) {
  return points.slice(0,n).map(([x,y],i)=>{
    const [u,v]=points[(i+1)%points.length];
    return '|RECORD=Track|LAYER=MECHANICAL1|X1='+x+'|Y1='+y+'|X2='+u+'|Y2='+v;
  }).join('\n');
}
for (const n of [3,4]) {
  const data = [board,parts,tracks(outer,4),tracks(inner,n)].join('\n');
  assert.equal(BV.parseAscii(data).cutPaths.length,n===4?1:0);
}
module.exports = ascii;

// Native Altium streams, including two copies of the same schematic reference.
function u32(n) { const b=Buffer.alloc(4); b.writeUInt32LE(n); return b; }
function block(data) { return Buffer.concat([u32(data.length),data]); }
function pad(i) {
  const d=Buffer.alloc(110);
  d.writeUInt16LE(i,7);
  d.writeInt32LE((150+i*700)*10000,13); d.writeInt32LE(3500000,17);
  d.writeInt32LE(450000,21); d.writeInt32LE(450000,25);
  return Buffer.concat([Buffer.from([2]),block(Buffer.from([1,49])),Buffer.alloc(12),block(d),u32(0)]);
}
function text(i,label) {
  const d=Buffer.alloc(123);
  d.writeUInt16LE(i,7); d[41]=1;
  return Buffer.concat([Buffer.from([5]),block(d),block(Buffer.from(String.fromCharCode(label.length)+label))]);
}
function region(ext,kind) {
  const prop=block(Buffer.from('|KIND='+kind+'|ISBOARDCUTOUT=TRUE\0'));
  const points=(ext ? inner.concat([inner[0]]) : inner).map(([x,y])=>{
    const b=Buffer.alloc(ext?37:16);
    if(ext){ b.writeInt32LE(x*10000,1); b.writeInt32LE(y*10000,5); }
    else { b.writeDoubleLE(x*10000); b.writeDoubleLE(y*10000,8); }
    return b;
  });
  return Buffer.concat([Buffer.from([11]),block(Buffer.concat([Buffer.alloc(18),prop,u32(4),...points]))]);
}
const streams={
  'Components6/Data':()=>Buffer.concat([0,1].map(()=>block(Buffer.from('|SOURCEDESIGNATOR=C129|')))),
  'Pads6/Data':()=>Buffer.concat([pad(0),pad(1)]),
  'Texts6/Data':()=>Buffer.concat([text(0,'C129A'),text(1,'C129B')]),
  'Regions6/Data':()=>Buffer.concat([region(false,1),region(false,0)])
};
for(const ext of [false,true]){
  if(ext) streams['ShapeBasedRegions6/Data']=()=>region(true,0);
  const r=P.parseStreams(streams);
  assert.deepEqual(r.parts.map(p=>p.ref),['C129A','C129B']);
  assert.equal(r.regions.length,1);
  assert.deepEqual(r.regions[0].slice(0,4).map(v=>[v.x,v.y]),inner);
}

// Unicode properties win regardless of stream order or the machine's locale.
const mixed = 'Резистор 11 Ом / resistor — Ёж №1';
const codes = mixed.split('').map(c => c.charCodeAt(0)).join(',');
function description(fields) {
  const data = Buffer.from('|SOURCEDESIGNATOR=R1|'+fields+'|','latin1');
  return P.parseStreams({'Components6/Data':()=>block(data),'Pads6/Data':()=>pad(0)}).parts[0].desc;
}
const utf = '%UTF8%SOURCEDESCRIPTION='+Buffer.from(mixed).toString('latin1');
assert.equal(description('UNICODE__SOURCEDESCRIPTION='+codes+'|SOURCEDESCRIPTION=???'),mixed);
assert.equal(description(utf+'|SOURCEDESCRIPTION=???'),mixed);
assert.equal(description('SOURCEDESCRIPTION='+Buffer.from('d0e5e7e8f1f2eef0','hex').toString('latin1')),'Резистор');
assert.equal(description('SOURCEDESCRIPTION=Capacitor 1 µF|UNICODE__SOURCEDESCRIPTION=bad'),'Capacitor 1 µF');
assert.equal(BV.parseAscii(ascii.replace('SOURCEDESIGNATOR=C129','SOURCEDESIGNATOR=C129|UNICODE__SOURCEDESCRIPTION='+codes)).parts[0].desc,mixed);
