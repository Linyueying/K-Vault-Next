// @ts-check
const scripts = new Map([
  ['/assets/js/theme.js', Promise.resolve()],
  ['/assets/js/product-corner-path.js', Promise.resolve()],
  ['/assets/js/branding.js', Promise.resolve()],
  ['/assets/js/app-core.js', Promise.resolve()],
  ['/assets/js/transfer-records.js', Promise.resolve()],
  ['/assets/js/transfer-center.js', Promise.resolve()]
]);
const styles = new Map();
const panes = new Map();

/** @param {string} url @returns {string|null} */
function assetPath(url) {
  const target=new URL(url,location.origin);
  if(target.origin!==location.origin||!/^\/assets\/(?:js|vendor|css)\/[\w./-]+$/.test(target.pathname))return null;
  return target.pathname;
}

/** @param {HTMLScriptElement} script @returns {Promise<unknown>} */
function loadScript(script) {
  const url=script.getAttribute('src');
  const path=url&&assetPath(url);
  if(!path)return Promise.resolve();
  if(!scripts.has(path)){
    scripts.set(path,new Promise((resolve,reject)=>{
      const node=document.createElement('script');
      node.src=url;
      if(script.type==='module')node.type='module';
      node.async=false;
      node.onload=()=>resolve(undefined);
      node.onerror=()=>{node.remove();scripts.delete(path);reject(new Error('无法加载 '+path));};
      document.head.append(node);
    }));
  }
  return scripts.get(path);
}

/** @param {HTMLLinkElement} link @param {string} panel */
function loadStyle(link,panel) {
  const url=link.getAttribute('href');
  const path=url&&assetPath(url);
  if(!path||path==='/assets/css/design-system.css'||path==='/assets/css/theme.css')return Promise.resolve();
  const key=panel+':'+path;
  if(!styles.has(key)){
    const node=document.createElement('link');
    node.rel='stylesheet';node.href=url;node.media='not all';
    const ready=new Promise((resolve,reject)=>{
      node.onload=()=>resolve(undefined);
      node.onerror=()=>{node.remove();styles.delete(key);reject(new Error('无法加载 '+path));};
    });
    styles.set(key,{node,ready,panel});
    const before=path.includes('/fontawesome/')||path.endsWith('/glass.css')?'/assets/css/design-system.css':'/assets/css/workbench.css';
    document.head.insertBefore(node,document.querySelector(`link[href="${before}"]`));
  }
  return styles.get(key).ready;
}

/** @param {string} panel */
export function activate(panel) {
  for(const [name,pane] of panes) if(pane.hidden===(name===panel))pane.hidden=name!==panel;
  for(const entry of styles.values()) {
    const media=entry.panel===panel?'all':'not all';
    if(entry.node.media!==media)entry.node.media=media;
  }
}

/** @param {string} panel @returns {HTMLElement|null} */
export function getPane(panel) { return panes.get(panel)||null; }

/** @param {string} panel @param {(pane:HTMLElement)=>void} prepare @param {()=>void} ready @returns {Promise<HTMLElement>} */
export async function mountPanel(panel,prepare,ready) {
  if(panes.has(panel))return panes.get(panel);
  if(panel!=='admin')throw new Error('未知工作台分区');
  const response=await fetch('/admin.html',{credentials:'same-origin'});
  if(!response.ok)throw new Error('无法打开此分区（HTTP '+response.status+'）');
  const doc=new DOMParser().parseFromString(await response.text(),'text/html');
  const source=doc.getElementById('app');
  if(!source?.querySelector('[data-section="files"]'))throw new Error('文件界面内容无效');
  const pane=document.createElement('div');
  pane.dataset.workbenchPanel=panel;pane.hidden=true;
  const css=[...doc.getElementsByTagName('link')].filter(link=>link.rel==='stylesheet').map(link=>loadStyle(link,panel));
  const code=[...doc.scripts];
  doc.querySelectorAll('script').forEach(el=>el.remove());
  for(const el of [...doc.body.children]) if(el.tagName!=='NOSCRIPT')pane.append(document.importNode(el,true));
  document.getElementById('workbench-panels').append(pane);
  panes.set(panel,pane);
  try {
    prepare(pane);
    await Promise.all(css);
    ready();
    for(const script of code)if(script.hasAttribute('src'))await loadScript(script);
    if(pane.querySelector('[v-cloak]'))throw new Error('分区脚本未能启动');
    return pane;
  } catch(error) {
    panes.delete(panel);pane.remove();
    throw error;
  }
}
