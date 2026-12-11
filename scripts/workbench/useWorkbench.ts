import { onMounted, onUnmounted, ref, shallowRef } from 'vue';
import type { Ref } from 'vue';
import './legacyTypes';
import { localRoute, readRoute } from './routes';
import { createFilePanel } from './filePanel';

interface Status {
  text: string;
  link?: { href: string; text: string };
  guest?: boolean;
}

async function allowFiles(): Promise<boolean> {
  const response = await fetch('/api/auth/check', { credentials: 'same-origin', cache: 'no-store' });
  if (response.status === 401) return false;
  if (!response.ok) throw new Error('无法确认登录状态');
  const access: unknown = await response.json();
  if (typeof access !== 'object' || access === null ||
      !('authenticated' in access) || typeof access.authenticated !== 'boolean' ||
      !('authRequired' in access) || typeof access.authRequired !== 'boolean') {
    throw new Error('无法确认登录状态');
  }
  return access.authenticated || !access.authRequired;
}

export function useWorkbench(host: Ref<HTMLElement | null>) {
  const status = ref<Status | null>({ text: '正在打开工作台…' });
  const route = shallowRef(readRoute());
  const panel = createFilePanel(() => host.value);
  let pending: Promise<HTMLElement> | null = null;
  let epoch = 0;

  function navigate(href: string) {
    const target = localRoute(href);
    if (target === null) return;
    if (target !== location.pathname + location.search + location.hash) history.pushState(null, '', target);
    void render();
  }

  function tryOpenUpload() {
    if (!bridge.active() || !readRoute().upload) return;
    const app = window.kvApp;
    if (!app || app.fileWorkspaceAuth !== 'ready' || !app.folderListReady || !app.fileListReady) return;
    const url = new URL(location.href);
    url.searchParams.delete('upload');
    history.replaceState(history.state, '', url);
    app.openAdminUpload();
  }

  const bridge: NonNullable<Window['KVaultWorkbench']> = {
    active: () => readRoute().files && panel.visible(),
    navigate,
    filesReady: tryOpenUpload
  };

  async function render() {
    const run = ++epoch;
    route.value = readRoute();
    const wasVisible = panel.visible(), loaded = panel.mounted();
    if (!route.value.files) {
      window.KVaultQuickLook?.close();
      panel.closeDialogs();
      panel.activate(false);
      status.value = null;
      window.scrollTo(0, 0);
      return;
    }
    try {
      if (!wasVisible) {
        status.value = { text: '正在打开文件…' };
        const allowed = await allowFiles();
        if (run !== epoch) return;
        if (!allowed) {
          panel.activate(false);
          window.KVaultTransferCenter?.setHistoryEnabled(false);
          status.value = { text: '请登录后使用文件管理。', guest: true,
            link: { href: '/login.html?redirect=' + encodeURIComponent(location.pathname + location.search + location.hash), text: '登录' } };
          return;
        }
      }
      pending ??= panel.mount(() => { if (readRoute().files) panel.activate(true); });
      await pending;
      if (run !== epoch) return;
      panel.activate(true);
      status.value = null;
      if (loaded) window.kvApp?._popHandler?.({ state: history.state });
      tryOpenUpload();
      void window.applySiteBranding?.();
      if (!wasVisible) window.scrollTo(0, 0);
    } catch (error) {
      if (run !== epoch) return;
      panel.activate(false);
      status.value = { text: error instanceof Error ? error.message : '文件视图暂时无法打开。',
        link: { href: location.href, text: '重试' } };
    }
  }

  const pop = () => { void render(); };
  function click(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const a = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(a instanceof HTMLAnchorElement) || a.hasAttribute('download') || a.dataset.wbNavigation === 'external'
      || (a.target && a.target !== '_self')) return;
    const href = a.getAttribute('href');
    if (!href || localRoute(href) === null) return;
    event.preventDefault();
    navigate(href);
  }

  onMounted(() => {
    window.KVaultWorkbench = bridge;
    window.addEventListener('popstate', pop);
    document.addEventListener('click', click);
    void render();
    void window.applySiteBranding?.();
  });
  onUnmounted(() => {
    if (window.KVaultWorkbench === bridge) delete window.KVaultWorkbench;
    ++epoch;
    window.removeEventListener('popstate', pop);
    document.removeEventListener('click', click);
    panel.closeDialogs();
    panel.activate(false);
  });
  return { route, status };
}
