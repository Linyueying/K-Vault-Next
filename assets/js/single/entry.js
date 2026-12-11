// @ts-check
import { resolvePageRoute } from './routes.js';

/** Boot the current document only; never prefetch unrelated layouts or private APIs. */
async function start() {
  const route = resolvePageRoute(location.pathname);
  if (route?.kind === 'workspace') {
    const {startWorkspace} = await import('./workspace.js');
    return startWorkspace(route);
  }
  throw new Error('Unknown page');
}

start().catch(() => {
  // Do not display URLs, fragments, provider errors or private request details.
  const message = document.createElement('p');
  message.setAttribute('role', 'alert');
  message.textContent = '页面未能打开，请刷新重试。';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = '刷新';
  retry.addEventListener('click', () => location.reload());
  (document.getElementById('kv-entry') || document.body).replaceChildren(message, retry);
});
