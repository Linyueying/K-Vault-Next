// @ts-check
/**
 * branding.js —— 站点品牌动态注入（轻量、无依赖）
 *
 * 从公开接口 /api/site-branding 读取管理员在后台设置的
 * 「网站名字 siteName」与「网站标题 siteTitle」，替换页面里硬编码的旧名字。
 *
 * 适用点：
 *   · document.title                       → siteTitle
 *   · 所有 [data-brand-name] 元素文本       → siteName（首页品牌 <h1> 等）
 *   · meta[property="og:title"]            → siteTitle
 *   · meta[name="description"] 的品牌前缀   → siteName
 *
 * 设计要点：
 *   · 纯原生 JS，依赖度为 0，任何页面 <script defer> 引入即可用。
 *   · 结果按 URL 缓存在模块级变量里，同一页面多次调用只发一次请求。
 *   · 接口读取失败或返回空 → 不改动页面（保持原硬编码值），绝不抛错中断渲染。
 *   · 用 ?force 或 window.__brandForce 可跳过缓存（调试用）。
 */

/**
 * 站点品牌（/api/site-branding 的返回；未配置的字段缺省）。
 * @typedef {{siteName?: string, siteTitle?: string}} SiteBranding
 */

(function () {
  'use strict';

  /** @type {SiteBranding|null} */
  var cache = null; // { siteName, siteTitle }
  /** @type {Promise<SiteBranding|null>|null} */
  var pending = null;

  /**
   * 把品牌配置应用到当前页面（只改已配置的字段）。
   * @param {SiteBranding|null} data - 品牌配置；为空时不改动页面
   * @returns {void}
   */
  function applyBranding(data) {
    if (!data) return;
    var name = (data.siteName || '').trim();
    var title = (data.siteTitle || '').trim();
    if (!name && !title) return; // 没配置就别动，保留原值

    try {
      if (title && document.title) {
        var titleTag = document.querySelector('title');
        var prefix = titleTag && titleTag.getAttribute('data-brand-title-prefix');
        document.title = (prefix || '') + title;
      }
    } catch (e) { /* ignore */ }

    if (name) {
      var nodes = document.querySelectorAll('[data-brand-name]');
      for (var i = 0; i < nodes.length; i++) {
        nodes[i].textContent = name;
      }
    }

    try {
      var og = document.querySelector('meta[property="og:title"]');
      if (og && title) og.setAttribute('content', title);

      var desc = document.querySelector('meta[name="description"]');
      if (desc && name) {
        var cur = desc.getAttribute('content') || '';
        // 把开头的「旧品牌名 · 」替换成新名字；无分隔符则整体前置
        var next = cur.replace(/^[^·]+ · /, name + ' · ');
        if (next === cur && cur.indexOf(' · ') === -1) next = name + ' · ' + cur;
        desc.setAttribute('content', next);
      }
    } catch (e) { /* ignore */ }
  }

  /**
   * 拉取品牌配置（命中缓存时不发请求；失败返回 null，不抛错）。
   * @param {boolean} [force] - 为真时跳过缓存重新拉取
   * @returns {Promise<SiteBranding|null>} 品牌配置；失败或未配置时为 null
   */
  function loadBranding(force) {
    if (cache && !force) {
      applyBranding(cache);
      return Promise.resolve(cache);
    }
    if (pending && !force) return pending;
    return pending = fetch('/api/site-branding', { headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (data && (data.siteName || data.siteTitle)) {
          cache = data;
          applyBranding(data);
        }
        return data;
      })
      .catch(function () { return null; })
      .finally(function () { pending = null; });
  }

  // 暴露给需要手动触发的场景（如 SPA 路由切换后）
  (/** @type {Window & {applySiteBranding?: (force?: boolean) => Promise<SiteBranding|null>}} */ (window)).applySiteBranding = function (force) { return loadBranding(!!force); };

  // 自动应用：DOM 就绪即拉取；若 Vue 还没挂载（defer 顺序原因），
  // 等 DOMContentLoaded 再补一次，确保 [data-brand-name] 已存在。
  function auto() { loadBranding(false); }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', auto);
  } else {
    auto();
  }
})();
