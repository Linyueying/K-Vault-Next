const existingScripts = [
  '/assets/js/theme.js', '/assets/js/product-corner-path.js', '/assets/js/branding.js',
  '/assets/js/app-core.js', '/assets/js/transfer-records.js', '/assets/js/transfer-center.js',
  '/assets/vendor/vue.global.prod.min.js'
];

function assetPath(url: string): string | null {
  const target = new URL(url, location.origin);
  if (target.origin !== location.origin || !/^\/assets\/(?:js|vendor|css)\/[\w./-]+$/.test(target.pathname)) return null;
  return target.pathname;
}

/** Mount the existing file manager without rebuilding its template or Vue app. */
export function createFilePanel(host: () => HTMLElement | null) {
  const scripts = new Map(existingScripts.map(path => [path, Promise.resolve()]));
  const styles = new Map<string, { element: HTMLLinkElement; ready: Promise<void> }>();
  let pane: HTMLElement | null = null;

  function activate(visible: boolean) {
    if (pane) pane.hidden = !visible;
    for (const { element } of styles.values()) {
      const media = visible ? 'all' : 'not all';
      if (element.media !== media) element.media = media;
    }
  }

  function loadScript(source: HTMLScriptElement): Promise<void> {
    const url = source.getAttribute('src');
    const path = url && assetPath(url);
    if (!url || !path) return Promise.resolve();
    const existing = scripts.get(path);
    if (existing) return existing;
    const ready = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      if (source.type === 'module') script.type = 'module';
      script.async = false;
      script.onload = () => resolve();
      script.onerror = () => { script.remove(); scripts.delete(path); reject(new Error('无法加载 ' + path)); };
      document.head.append(script);
    });
    scripts.set(path, ready);
    return ready;
  }

  function loadStyle(source: HTMLLinkElement): Promise<void> {
    const url = source.getAttribute('href');
    const path = url && assetPath(url);
    if (!url || !path || ['/assets/css/design-system.css', '/assets/css/theme.css'].includes(path)) return Promise.resolve();
    const existing = styles.get(path);
    if (existing) return existing.ready;
    const element = document.createElement('link');
    element.rel = 'stylesheet'; element.href = url; element.media = 'not all';
    const ready = new Promise<void>((resolve, reject) => {
      element.onload = () => resolve();
      element.onerror = () => { element.remove(); styles.delete(path); reject(new Error('无法加载 ' + path)); };
    });
    styles.set(path, { element, ready });
    const before = path.includes('/fontawesome/') || path.endsWith('/glass.css')
      ? '/assets/css/design-system.css' : '/assets/css/workbench.css';
    document.head.insertBefore(element, document.querySelector(`link[href="${before}"]`));
    return ready;
  }

  async function mount(ready: () => void): Promise<HTMLElement> {
    const target = host();
    if (!target) throw new Error('文件容器尚未就绪');
    const response = await fetch('/admin.html', { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`无法打开文件页（HTTP ${response.status}）`);
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (!doc.querySelector('#app [data-section="files"]')) throw new Error('文件界面内容无效');
    pane = document.createElement('div');
    pane.dataset.workbenchPanel = 'admin';
    pane.hidden = true;
    const css = [...doc.getElementsByTagName('link')].filter(link => link.rel === 'stylesheet').map(loadStyle);
    const code = [...doc.scripts];
    doc.querySelectorAll('script').forEach(script => script.remove());
    for (const el of [...doc.body.children]) if (el.tagName !== 'NOSCRIPT') pane.append(document.importNode(el, true));
    target.append(pane);
    try {
      await Promise.all(css);
      ready();
      for (const script of code) if (script.hasAttribute('src')) await loadScript(script);
      if (pane.querySelector('[v-cloak]')) throw new Error('分区脚本未能启动');
      return pane;
    } catch (error) {
      pane.remove();
      pane = null;
      throw error;
    }
  }

  function closeDialogs() {
    for (const dialog of pane?.querySelectorAll<HTMLDialogElement>('dialog[open]') ?? []) dialog.close();
  }

  return { mount, activate, closeDialogs, visible: () => pane?.hidden === false, mounted: () => pane !== null };
}
