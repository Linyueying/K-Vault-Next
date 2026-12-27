// Matched cold-start check for the same administrator home / public promo, not
// a comparison of the old gate, new skeleton, and full legacy settings.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [baselineArg, candidateArg = '.'] = process.argv.slice(2);
assert.ok(baselineArg, 'node scripts/verify/phase2-performance.mjs BASELINE_CHECKOUT [CANDIDATE_CHECKOUT]');
const baseline = resolve(baselineArg), candidate = resolve(candidateArg);
const runner = process.env.KVAULT_PHASE0_FIXTURE
  ? pathToFileURL(process.env.KVAULT_PHASE0_FIXTURE).href : './navigation-pages-fixture.mjs';
const { withNavigationFixture } = await import(runner);
const profiles = [[1100,'light'],[360,'dark'],[1100,'dark'],[360,'light']];
const samples = 3;

async function collect(f, source, kind, width, colorScheme) {
  return f.withPages(async ({origin,browser,adminContext}) => {
    const cookies = await adminContext.cookies();
    const rows = [];
    for (const view of ['home','promo']) for (let i=0;i<samples;i++) {
      const context = await browser.newContext({baseURL:origin,viewport:{width,height:800},colorScheme,
        storageState:{cookies:view === 'home' ? cookies : [],origins:[{origin,localStorage:[{name:'theme',value:colorScheme}]}]}});
      try {
        const page = await context.newPage();
        await page.addInitScript(() => {
          let lastLcp = 0;
          let sameScopeReady = 0;
          const watch = () => {
            const target = document.getElementById('workspaceMain') || document.querySelector('.hero__buttons');
            if (target && target.getBoundingClientRect().height > 0 && !target.hidden) {
              sameScopeReady = performance.now();
            } else requestAnimationFrame(watch);
          };
          requestAnimationFrame(watch);
          new PerformanceObserver(list => { lastLcp = list.getEntries().at(-1).startTime; })
            .observe({type:'largest-contentful-paint',buffered:true});
          window.readComparison = () => ({
            fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime,
            lcp:lastLcp,
            scopeReady:sameScopeReady,
            transferBytes:performance.getEntriesByType('resource').reduce((total,e)=>total+e.transferSize,0),
          });
        });
        const requests = [];
        page.on('request',request => {
          const url = new URL(request.url());
          if (url.origin === origin) requests.push(url.pathname);
        });
        await page.goto(view === 'home' ? '/' : '/promo.html', {waitUntil:'networkidle'});
        if (view === 'home') await page.locator('#workspaceMain').waitFor();
        else await page.locator('.hero__buttons').waitFor();
        const metrics = await page.evaluate(() => window.readComparison());
        assert.ok(metrics.fcp > 0 && metrics.lcp > 0 && metrics.scopeReady > 0, 'no rendered content timing');
        assert.equal(await page.locator('html').getAttribute('data-theme'),colorScheme);
        rows.push({kind,view,width,colorScheme,sample:i+1,...metrics,requests:requests.length,
          apis:requests.filter(s=>s.startsWith('/api/'))});
      } finally { await context.close(); }
    }
    return rows;
  }, {source, state:join(f.dir,kind)});
}

// Alternate base/candidate order per viewport/theme pair. Both use the same
// Chromium, test workspace, samples and matching local binding profile.
const rows = await withNavigationFixture(candidate, async f => {
  const results = [];
  for (const [[width,colorScheme], i] of profiles.map((pair,i)=>[pair,i])) {
    const ordered = i % 2 ? [['candidate',candidate],['base',baseline]] : [['base',baseline],['candidate',candidate]];
    for (const [kind, source] of ordered) {
      results.push(...await collect(f,source,kind,width,colorScheme));
    }
  }
  return results;
});
const median = values => [...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
const summary = [];
for(const [width,colorScheme] of profiles) for(const view of ['home','promo']) {
  const group = ['base','candidate'].map(kind=>rows.filter(x=>x.kind===kind&&x.view===view&&
    x.width===width&&x.colorScheme===colorScheme));
  const stats = group.map(values=>Object.fromEntries(['fcp','lcp','scopeReady','requests','transferBytes']
    .map(key=>[key,Math.round(median(values.map(row=>row[key])))])));
  // A deliberately local diagnostic threshold, not a production SLA. A cold
  // shell can paint "loading" earlier, so guard actionable readiness separately.
  const [before, after] = stats;
  const scopeAllowanceMs = Math.max(125, before.scopeReady * .25);
  summary.push({width,colorScheme,view,before,after,scopeAllowanceMs,
    withinScopeBudget: after.scopeReady <= before.scopeReady + scopeAllowanceMs});
}
console.log(JSON.stringify({samples,rows,summary},null,2));
if(summary.some(row=>!row.withinScopeBudget)) process.exitCode=1;
