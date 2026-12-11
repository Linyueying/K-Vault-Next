import assert from 'node:assert/strict';
import test from 'node:test';
import { createSvgBorderImage } from '../assets/js/product-corner-path.js';
import { DEFAULT_CORNER_SMOOTHING, getContinuousSvgPath as shape } from '../assets/js/corner-geometry.mjs';

const sub = ([a,b], [c,d]) => [a-c,b-d];
const cross = ([x,y], [a,b]) => x*b-y*a;
const dot = ([x,y], [a,b]) => x*a+y*b;
const norm = v => Math.hypot(...v);
const rot = ([x,y]) => [-y,x];
const close = (a,b,epsilon=1e-8) => assert.ok(Math.abs(a-b)<epsilon, a+' != '+b);
function sameDirection(a,b) {
  assert.ok(dot(a,b)>0, 'direction does not reverse');
  close(cross(a,b)/(norm(a)*norm(b)),0);
}
function parse(d) {
  const parts = d.split(' ');
  const lengths = {M:2,L:2,A:7,C:6,Z:0};
  let prev = [0,0], first, i=0;
  const segs=[];
  while (i<parts.length) {
    const kind=parts[i++];
    assert.ok(kind in lengths, 'known, absolute command');
    const a=parts.slice(i,i+=lengths[kind]).map(Number);
    assert.ok(a.every(Number.isFinite));
    const end=kind==='Z'?first:a.slice(-2);
    if (kind==='M') first=end;
    segs.push({kind,a,prev,end});
    prev=end;
  }
  return segs;
}
// Independent differential check using the control polygon of the emitted path.
function cubic({prev,a}, t) {
  const p=[prev,a.slice(0,2),a.slice(2,4),a.slice(4)];
  const v=p.slice(1).map((x,i)=>sub(x,p[i]));
  const v1=[0,1].map(i=>3*((1-t)**2*v[0][i]+2*t*(1-t)*v[1][i]+t*t*v[2][i]));
  const v2=[0,1].map(i=>6*((1-t)*(v[1][i]-v[0][i])+t*(v[2][i]-v[1][i])));
  assert.ok(norm(v1)>0);
  return {v:v1,k:cross(v1,v2)/norm(v1)**3};
}
function continuous(d) {
  const parts=parse(d);
  for (const [i,arc] of parts.entries()) {
    if(arc.kind!=='A')continue;
    const r=arc.a[0],chord=sub(arc.end,arc.prev),chordLen=norm(chord);
    close(r,arc.a[1]);
    assert.deepEqual(arc.a.slice(2,5),[0,0,1]);
    // Small clockwise arc's center, recovered from chord and radius, not from implementation data.
    const off=Math.sqrt(r*r-(chordLen/2)**2)/chordLen, perpendicular=rot(chord);
    const center=[0,1].map(a=>(arc.prev[a]+arc.end[a])/2+off*perpendicular[a]);
    const before=cubic(parts[i-1],1),after=cubic(parts[i+1],0);
    sameDirection(before.v,rot(sub(arc.prev,center)));
    sameDirection(after.v,rot(sub(arc.end,center)));
    close(before.k*r,1);close(after.k*r,1);
    close(cubic(parts[i-1],0).k,0);
    close(cubic(parts[i+1],1).k,0);
    for (const c of [parts[i-1],parts[i+1]]) {
      const displacement=sub(c.end,c.prev);
      for(let k=0;k<=32;k++) {
        const point=cubic(c,k/32);
        assert.ok(point.k>=-1e-9,'convex');
        assert.ok(point.v.every((v,j)=>v*displacement[j]>=-1e-9),'monotone position');
      }
    }
  }
  return parts;
}

for(const [name,opts,arcs] of [
  ['standard',{width:240,height:128,cornerRadius:20},4],
  ['tight',{width:100,height:40,cornerRadius:15},4],
  ['mixed and zero',{width:320,height:146,topLeftCornerRadius:20,bottomRightCornerRadius:12,bottomLeftCornerRadius:31},3],
  ['fractional stroke centerline',{width:137.75,height:51.5,cornerRadius:11.125},4],
])test(name+': tangent, curvature, convexity, endpoints and bounds',()=>{
  const parts=continuous(shape(opts));
  assert.equal(parts.filter(s=>s.kind==='A').length,arcs);
  for(const {end:[x,y]} of parts)assert.ok(x>=0&&x<=opts.width&&y>=0&&y<=opts.height);
  assert.equal(parts.at(-1).kind,'Z');
});

test('default keeps 1.6R footprint; tight neighbors share space without shrinking radii',()=>{
  assert.equal(DEFAULT_CORNER_SMOOTHING,.6);
  let parts=parse(shape({width:240,height:128,cornerRadius:20}));
  assert.deepEqual(parts[0].end,[208,0]);
  // Equal radii evenly divide a tight 60 px edge. On a 42 px edge with
  // 10/20 radii, the extra 12 px splits proportionally (4 and 8).
  parts=parse(shape({width:60,height:130,topLeftCornerRadius:20,topRightCornerRadius:20,bottomLeftCornerRadius:8,bottomRightCornerRadius:8}));
  assert.deepEqual(parts[0].end,[30,0]);
  assert.deepEqual(parts.filter(s=>s.kind==='A').map(a=>a.a[0]),[20,8,8,20]);
  const uneven=parse(shape({width:42,height:100,topLeftCornerRadius:10,topRightCornerRadius:20}));
  assert.deepEqual(uneven[0].end,[14,0]);
});

test('smoothing one meets at the diagonal with matching G2; no degenerate SVG arc',()=>{
  const parts=parse(shape({width:100,height:100,cornerRadius:12,cornerSmoothing:1}));
  assert.equal(parts.filter(s=>s.kind==='A').length,0);
  for(let i=0;i<parts.length-1;i++)if(parts[i].kind==='C'&&parts[i+1].kind==='C') {
    const a=cubic(parts[i],1),b=cubic(parts[i+1],0);
    sameDirection(a.v,b.v);close(a.k*12,1);close(b.k*12,1);
  }
});

test('invalid, square, saturated or negligible corners use CSS',()=>{
  for (const opts of [{},{width:NaN},{width:Infinity},{height:0},{cornerRadius:-1},{cornerRadius:22},
    {cornerRadius:0},{cornerRadius:9999},{cornerSmoothing:0},{cornerSmoothing:1.01},{cornerSmoothing:NaN},
    {width:0.3,height:0.1,cornerRadius:0.00001}]) {
    const o=Object.keys(opts).length?{width:82,height:44,cornerRadius:20,...opts}:{};
    assert.equal(shape(o),'');
  }
});

test('unequal radii across box sizes never extend a segment past an adjacent corner',()=>{
  let state=31;
  const rand=()=>((state=(Math.imul(state,1664525)+1013904223)>>>0)/4294967296);
  for(let i=0;i<128;i++){
    const w=40+Math.floor(rand()*400),h=40+Math.floor(rand()*300);
    const r=Array.from({length:4},()=>rand()<.12?0:1+Math.floor(rand()*(Math.min(w,h)/2-2)));
    if(r.every(x=>!x))continue;
    const d=shape({width:w,height:h,topLeftCornerRadius:r[0],topRightCornerRadius:r[1],bottomRightCornerRadius:r[2],bottomLeftCornerRadius:r[3]});
    assert.ok(d);
    const lines=parse(d).filter(seg=>['L','Z'].includes(seg.kind));
    assert.equal(lines.length,4);
    const dir=[[0,1],[-1,0],[0,-1],[1,0]];
    lines.forEach((seg,j)=>{
      const delta=sub(seg.end,seg.prev);
      assert.ok(dot(delta,dir[j])>=-1e-9,'no edge backtracks');
      close(cross(delta,dir[j]),0);
    });
  }
});

test('SVG and native paint share one centerline, including fractional stroke alignment',()=>{
  const w=137.75,h=51.5,b=1.25;
  const d=shape({width:w-b,height:h-b,cornerRadius:12-b/2});
  const svg=createSvgBorderImage({d,w,h,b},'rgba(255, 255, 255, .9)','rgb(0, 12, 34)');
  const raw=decodeURIComponent(svg.slice('url("data:image/svg+xml,'.length,-2));
  assert.ok(raw.includes('viewBox="0 0 137.75 51.5"'));
  assert.ok(raw.includes('transform="translate(0.625 0.625)"'));
  assert.ok(raw.includes('stroke-width="1.25"'));
  assert.equal(/ d="([^"]+)"/.exec(raw)[1],d);
});
