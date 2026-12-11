// Historical filename retained for local QA commands. The upload tool no longer owns
// a primary dock or draggable indicator: exercise its replacement controls in a real document.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {withNavigationFixture} from './navigation-pages-fixture.mjs';
const repo=resolve(process.argv[2] || '.');
await withNavigationFixture(repo, fixture => fixture.withPages(async ({origin,adminContext})=>{
  const page=await adminContext.newPage();
  await adminContext.addInitScript(()=>localStorage.setItem('kvChunkLaunchSeen:v1','1'));
  try {
    for(const [width,theme] of [[1100,'light'],[360,'dark'],[320,'light']]) {
      await page.setViewportSize({width,height:800});
      await page.addInitScript(theme=>localStorage.setItem('theme',theme),theme);
      await page.goto(origin+'/upload?from=files');
      await page.locator('.upload-destination').waitFor();
      assert.equal(await page.locator('.kv-bottom-dock').count(),0);
      assert.equal(await page.locator('[data-upload-return]').getAttribute('href'),'/admin/files');
      const tools=page.getByRole('group',{name:'队列工具'});
      assert.equal(await tools.getByRole('link',{name:'查看传输'}).getAttribute('target'),'_blank');
      for(const [key,tab] of [['options','存储节点'],['history','本地历史'],['menu','更多工具']]) {
        const button=tools.locator('[data-upload-tool="'+key+'"]');
        assert.ok((await button.boundingBox()).height>=44);
        await button.focus(); await button.press('Enter');
        const drawer=page.getByRole('dialog',{name:'上传台菜单'});
        await drawer.waitFor();
        assert.equal(await drawer.getByRole('button',{name:tab,exact:true}).getAttribute('aria-pressed'),'true');
        await page.keyboard.press('Escape'); await drawer.waitFor({state:'hidden'});
        assert.equal(await button.evaluate(el=>el===document.activeElement),true);
      }
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      console.log('PASS task tools:',width,theme);
    }
  } finally {await page.close();}
}));
