// Cold paired lab runs on two mutually exclusive, disposable Pages bindings.
// Screen-specific readiness is navigation-to-visible first functional upload action,
// not the earlier visual placeholder. Do not use this as a production latency claim.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';
const [baselineArg,candidateArg='.']=process.argv.slice(2);
assert.ok(baselineArg,'native-stage2-performance.mjs BASELINE [CANDIDATE]');
const base=resolve(baselineArg), candidate=resolve(candidateArg);
const n=Number(process.env.KVAULT_NATIVE_PAIRS||16);
assert.ok(Number.isInteger(n)&&n>=8&&n<=80&&n%2===0,'use an even paired sample count');
const profiles=[[1100,'light'],[360,'dark'],[1100,'dark'],[360,'light']];
const beforeSelector='#workspaceMain #quickDropZone';
const afterSelector='[data-native-upload-ready]';

async function sample(browser, env, cookies, width, theme, selector) {
  const context=await browser.newContext({baseURL:env.origin,viewport:{width,height:800},colorScheme:theme,
    storageState:{cookies,origins:[{origin:env.origin,localStorage:[{name:'theme',value:theme}]}]}});
  try {
    const page=await context.newPage();
    await page.addInitScript(selector=>{
      let lcp=0;
      new PerformanceObserver(list=>{
        lcp=list.getEntries().at(-1)?.startTime||0;
      }).observe({type:'largest-contentful-paint',buffered:true});
      const check=()=>{
        const el=document.querySelector(selector);
        if(el?.getClientRects().length&&!el.closest('[hidden],[inert],[aria-hidden="true"]')&&
          el.getAttribute('aria-disabled')!=='true'&&!el.disabled&&getComputedStyle(el).visibility==='visible') {
          performance.mark('kvault-usable-upload');
        } else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
      window.nativePhaseTiming=()=>({
        fcp:Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime||0),
        lcp:Math.round(lcp),
        ready:Math.round(performance.getEntriesByName('kvault-usable-upload')[0]?.startTime||0),
        resourceBytes:performance.getEntriesByType('resource').reduce((sum,r)=>sum+r.transferSize,0),
      });
    },selector);
    const requests=[];
    page.on('request',r=>{const u=new URL(r.url());if(u.origin===env.origin)requests.push(u.pathname);});
    await page.goto(env.origin+'/',{waitUntil:'commit'});
    await page.waitForFunction(()=>performance.getEntriesByName('kvault-usable-upload').length>0,undefined,{timeout:15000});
    await page.waitForLoadState('networkidle',{timeout:15000});
    const metrics=await page.evaluate(()=>window.nativePhaseTiming());
    assert.ok(metrics.fcp&&metrics.lcp&&metrics.ready,'one timing source is missing');
    assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
    return {...metrics,requests:requests.length,apis:requests.filter(name=>name.startsWith('/api/'))};
  } finally {await context.close();}
}
const median=items=>{const sorted=items.toSorted((a,b)=>a-b), mid=Math.floor(items.length/2);return items.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2;};
const stats=pairs=>Object.fromEntries(['fcp','lcp','ready','resourceBytes','requests'].map(k=>{
  const diffs=pairs.map(o=>o.after[k]-o.before[k]);
  let state=0x5321faf2;
  const pick=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return diffs[Math.floor((state/4294967296)*diffs.length)];};
  const ci=Array.from({length:10000},()=>median(diffs.map(pick))).sort((a,b)=>a-b);
  return [k,{before:median(pairs.map(p=>p.before[k])),after:median(pairs.map(p=>p.after[k])),
    pairedMedian:median(diffs),pairedBootstrap95:[ci[250],ci[9749]],slower:diffs.filter(x=>x>0).length}];
}));
await withNavigationFixture(base,first=>withNavigationFixture(candidate,second=>
  first.withPages(before=>second.withPages(async after=>{
    await before.activateD1();
    await after.activateD1();
    const prior=await before.adminContext.cookies();
    const next=await after.adminContext.cookies();
    for(const [width,theme] of profiles){
      const runBefore=()=>sample(before.browser,before,prior,width,theme,beforeSelector);
      const runAfter=()=>sample(before.browser,after,next,width,theme,afterSelector);
      await runBefore();await runAfter();
      const pairs=[];
      for(let i=0;i<n;i++){
        const pair={order:i%2===0?'AB':'BA'};
        if(i%2===0){pair.before=await runBefore();pair.after=await runAfter();}
        else {pair.after=await runAfter();pair.before=await runBefore();}
        pairs.push(pair);
      }
      console.log(JSON.stringify({width,theme,n,stats:stats(pairs),pairs}));
    }
  }))));
