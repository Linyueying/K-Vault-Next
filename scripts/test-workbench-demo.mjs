import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const types = {'.html':'text/html; charset=utf-8','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.png':'image/png','.ico':'image/x-icon'};
const allowed = /^\/(?:index\.html|assets\/(?:css\/(?:design-system|workbench)\.css|img\/(?:logo-64\.png|favicon\.ico)|js\/(?:workbench\/\w+\.js|product-corner-path\.js|corner-geometry\.mjs)))$/;

test('index remains a small HTML shell with no inline code', async ()=>{
  const html=await readFile(resolve(root,'index.html'),'utf8');
  assert(html.trimEnd().split('\n').length<=40);
  assert.doesNotMatch(html,/<style\b|<script\b(?![^>]*\bsrc=)|\son\w+=/i);
});

test('workbench Chromium: mobile, desktop, both themes and no backend access', {skip:!process.env.KVAULT_FIRST_PAINT_BROWSER}, async t=>{
  const invalid=[];
  const server=createServer(async(req,res)=>{
    const p=new URL(req.url,'http://127.0.0.1').pathname;
    const file=p==='/'?'/index.html':p;
    if(req.method!=='GET'||!allowed.test(file)){invalid.push(req.method+' '+file);res.writeHead(404).end();return;}
    try{res.writeHead(200,{'content-type':types[extname(file)]});res.end(await readFile(resolve(root,'.'+file)));}
    catch(error){invalid.push(file);res.end();}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const {chromium}=await import(process.env.KVAULT_PLAYWRIGHT_MODULE||'playwright-core');
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
  const capture=process.env.KVAULT_DEMO_SCREENSHOTS;
  if(capture)await mkdir(capture,{recursive:true});
  try{
    for(const [width,height,scheme] of [[320,690,'light'],[390,820,'light'],[1100,890,'light'],[390,820,'dark']]){
      await t.test(width+'px / '+scheme,async()=>{
        const page=await browser.newPage({viewport:{width,height},colorScheme:scheme,deviceScaleFactor:2,
          isMobile:width<500,hasTouch:width<500,reducedMotion:'reduce'});
        const clientErrors=[];
        page.on('pageerror',e=>clientErrors.push(e.message));
        await page.route('**/*',async r=>{
          if(new URL(r.request().url()).origin!==origin){invalid.push(r.request().url());return r.abort();}
          await r.continue();
        });
        const nav=page.getByRole('navigation',{name:'主导航'});
        const dialog=page.getByRole('dialog');
        const capturePage=async name=>{
          assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
          if(capture&&width!==320){
            await page.evaluate(()=>document.fonts.ready);
            await page.screenshot({path:resolve(capture,`${name}-${width}-${scheme}.png`),animations:'disabled'});
          }
        };
        try{
          await page.goto(origin);
          assert.deepEqual(await nav.getByRole('link').allTextContents(),['首页','文件','设置']);
          await capturePage('home');
          await page.getByRole('link',{name:'分享与收件'}).click();
          await page.getByText('项目资料分享').waitFor();
          await page.getByRole('link',{name:'收件',exact:true}).click();
          await page.getByText('设计素材收件').waitFor();
          await nav.getByRole('link',{name:'首页'}).click();
          await page.getByRole('link',{name:'图片',exact:true}).click();
          await page.getByText('封面参考.webp').waitFor();
          assert.equal(await page.getByText('周末散步.mp4').count(),0);
          await page.goBack();
          await page.getByRole('heading',{name:'我的云盘'}).waitFor();
          await page.getByRole('searchbox').fill('会议纪要');
          await page.getByRole('button',{name:'搜索',exact:true}).click();
          await page.getByText('项目会议纪要.pdf').waitFor();
          await nav.getByRole('link',{name:'文件'}).click();
          await capturePage('files');
          await page.getByRole('link',{name:/项目资料/}).click();
          await page.getByRole('heading',{name:'项目资料'}).waitFor();
          await page.getByRole('button',{name:'上传',exact:true}).click();
          await dialog.getByText(/目标：项目资料/).waitFor();
          await page.locator('#picker').setInputFiles([{name:'演示附件.txt',mimeType:'text/plain',buffer:Buffer.from('fixture one')},{name:'第二份.txt',mimeType:'text/plain',buffer:Buffer.from('fixture two')}]);
          await dialog.getByRole('button',{name:'取消',exact:true}).first().click();
          await dialog.getByText(/已取消/).waitFor();
          await dialog.getByRole('button',{name:'关闭'}).click();
          await nav.getByRole('link',{name:'设置'}).click();
          await page.getByRole('heading',{name:'设置'}).waitFor();
          await capturePage('settings');
          await page.getByRole('button',{name:/^传输/}).click();
          await dialog.getByRole('link',{name:'在文件中查看'}).click();
          await page.locator('.wb-highlight').getByText('演示附件.txt').waitFor();
          assert.equal(await page.locator('#page').getByText('第二份.txt').count(),0);
          await page.getByRole('button',{name:'切换图标视图'}).click();
          assert.equal(await page.locator('.wb-grid').count(),1);
          await page.getByRole('button',{name:'更多：演示附件.txt'}).click();
          await dialog.getByRole('button',{name:'移到回收站'}).click();
          await page.getByRole('link',{name:'回收站'}).click();
          await page.getByRole('button',{name:'恢复演示附件.txt'}).click();
          assert.equal(await page.locator('#page').getByText('演示附件.txt').count(),0);
          await nav.getByRole('link',{name:'设置'}).click();
          await page.getByRole('button',{name:/网站与外观/}).click();
          await dialog.getByRole('combobox',{name:'主题'}).selectOption(scheme==='dark'?'light':'dark');
          await dialog.getByRole('button',{name:'应用到演示'}).click();
          assert.equal(await page.locator('html').getAttribute('data-theme'),scheme==='dark'?'light':'dark');
          await nav.getByRole('link',{name:'首页'}).click();
          await page.getByRole('button',{name:'上传',exact:true}).click();
          await dialog.getByRole('textbox',{name:'URL 转存（模拟）'}).fill('https://example.com/simulated.pdf');
          await dialog.getByRole('button',{name:'添加到队列'}).click();
          await dialog.getByText('simulated.pdf').waitFor();
          assert.deepEqual(clientErrors,[]);
        } finally {await page.close();}
      });
    }
    assert.deepEqual(invalid,[]);
  } finally {await browser.close();server.close();}
});
