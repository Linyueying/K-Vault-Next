// @ts-check
(function () {
  "use strict";

  /* 与各页既有实现共用同一个存储键。
     历史上这里用 "themeMode"，而 index.html / admin.html 自带的切换逻辑用 "theme"，
     两套键并存会导致主题偏好互相覆盖、刷新后回退。统一到 "theme"。 */
  var STORAGE_KEY = "theme";
  var LEGACY_KEY = "themeMode";
  var THEME_ATTR = "data-theme";
  /** @type {Record<string, boolean>} */
  var VALID = { light: true, dark: true };
  var root = document.documentElement;

  /**
   * 主题切换的对外接口（各页的切换按钮与外部调用方使用）。
   * @typedef {{
   *   getTheme: () => string,
   *   setTheme: (theme: string) => string,
   *   toggleTheme: () => string,
   *   bindControls: () => void,
   *   refreshDefault: () => void
   * }} ThemeManagerApi
   */

  /**
   * 归一化主题名（非 light/dark 一律回落 light）。
   * @param {string} theme - 候选主题名
   * @returns {string} "light" 或 "dark"
   */
  function normalizeTheme(theme) {
    return VALID[theme] ? theme : "light";
  }

  /**
   * 读已保存的主题偏好（无保存值时默认 light；旧键迁移一次）。
   * @returns {string} "light" 或 "dark"
   */
  function getStoredTheme() {
    try {
      var value = localStorage.getItem(STORAGE_KEY);
      if (!value) {
        // 兼容旧键：迁移一次，避免老用户偏好丢失
        var legacy = localStorage.getItem(LEGACY_KEY);
        if (legacy && VALID[legacy]) {
          localStorage.setItem(STORAGE_KEY, legacy);
          value = legacy;
        }
      }
      if (!value && root.hasAttribute("data-default-system-theme") && window.matchMedia?.("(prefers-color-scheme: dark)").matches) return "dark";
      return normalizeTheme(value);
    } catch (e) {
      return "light";
    }
  }

  /**
   * 读当前生效的主题（根元素 data-theme 属性）。
   * @returns {string} "light" 或 "dark"
   */
  function getCurrentTheme() {
    return normalizeTheme(root.getAttribute(THEME_ATTR));
  }

  /**
   * 按主题更新一个切换按钮的图标、文案与无障碍标签。
   * @param {Element} button - 主题切换按钮
   * @param {string} theme - 当前主题
   * @returns {void}
   */
  function updateToggleVisual(button, theme) {
    var normalized = normalizeTheme(theme);
    var icon = button.querySelector("[data-theme-icon]");
    var label = button.querySelector("[data-theme-label]");
    var toDark = normalized !== "dark";

    button.setAttribute(
      "aria-label",
      toDark ? "切换到夜间模式" : "切换到亮色模式"
    );
    button.setAttribute(
      "title",
      toDark ? "切换到夜间模式" : "切换到亮色模式"
    );

    if (icon && root.hasAttribute("data-product-corners") && icon.namespaceURI === "http://www.w3.org/2000/svg") {
      icon.innerHTML = toDark
        ? '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'
        : '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>';
    } else if (icon) {
      // 上一分支已处理 SVG 图标；到这里图标是字体图标 <i> 元素，按实际类型转换。
      /** @type {HTMLElement} */ (icon).className = toDark ? "fas fa-moon" : "fas fa-sun";
    }
    if (label) {
      label.textContent = toDark ? "夜间" : "亮色";
    }
  }

  /**
   * 更新页面上全部切换按钮的显示。
   * @param {string} theme - 当前主题
   * @returns {void}
   */
  function updateAllToggles(theme) {
    var toggles = document.querySelectorAll("[data-theme-toggle]");
    for (var i = 0; i < toggles.length; i++) {
      updateToggleVisual(toggles[i], theme);
    }
  }

  /**
   * 应用主题（写根元素属性、同步各切换按钮；可选持久化与广播）。
   * @param {string} theme - 目标主题
   * @param {{persist?: boolean, broadcast?: boolean}} [options] - 持久化/广播开关，默认都开
   * @returns {string} 生效后的主题
   */
  function applyTheme(theme, options) {
    var opts = options || {};
    var persist = opts.persist !== false;
    var broadcast = opts.broadcast !== false;
    var normalized = normalizeTheme(theme);

    root.setAttribute(THEME_ATTR, normalized);
    root.style.colorScheme = normalized;
    updateAllToggles(normalized);

    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEY, normalized);
      } catch (e) {}
    }

    if (broadcast) {
      try {
        window.dispatchEvent(
          new CustomEvent("theme:change", { detail: { theme: normalized } })
        );
      } catch (e) {}
    }

    return normalized;
  }

  /**
   * 给一个切换按钮绑定点击处理（重复绑定只做一次）。
   * @param {HTMLElement} button - 主题切换按钮
   * @returns {void}
   */
  function bindToggle(button) {
    if (!button || button.dataset.themeBound === "1") return;
    button.dataset.themeBound = "1";
    button.addEventListener("click", function () {
      ThemeManager.toggleTheme();
    });
    updateToggleVisual(button, getCurrentTheme());
  }

  /**
   * 新建一个浮动主题切换按钮（页面无自带切换入口时用）。
   * @param {string} className - 按钮的 class
   * @returns {HTMLButtonElement} 新建的按钮（未挂载）
   */
  function createToggleButton(className) {
    var button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.setAttribute("data-theme-toggle", "");
    button.innerHTML = (root.hasAttribute("data-product-corners")
      ? '<svg class="lucide-ico lucide-ico--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-theme-icon></svg>'
      : '<i class="fas fa-moon" data-theme-icon></i>') + '<span data-theme-label>夜间</span>';
    return button;
  }

  /* 页面若已自带主题切换按钮（例如 index.html 的 toggleLiquidTheme、admin.html 的
     toggleTheme），就不要凭空再造一个浮动按钮 —— 那会出现两个切换入口，观感与
     行为都不对。
     注意：这里刻意用一个**独立属性名** `data-own-theme-toggle`，而不是复用
     `data-theme-toggle`。后者会被 initDom() 的 querySelectorAll('[data-theme-toggle]')
     扫到并绑定点击处理器；若挂在 <body> 上，body 就会变成第二个切换按钮，
     导致同一次点击被处理两次、主题来回抵消。 */
  /**
   * 页面是否自带主题切换按钮（data-own-theme-toggle 标记）。
   * @returns {boolean}
   */
  function pageHasOwnToggle() {
    return document.documentElement.hasAttribute("data-own-theme-toggle");
  }

  /**
   * 页面既无切换按钮、又未声明自带切换入口时，补一个浮动切换按钮。
   * @returns {void}
   */
  function ensureAutoToggle() {
    if (document.querySelector("[data-theme-toggle]")) return;
    if (pageHasOwnToggle()) return;

    /* 这里原本还有两条「插入到页头」的分支：
         document.querySelector(".header .nav-links")
         document.querySelector(".header-content .actions")
       但本仓库 8 个页面里**都不存在** .header / .nav-links / .header-content，
       两个选择器永远匹配不到，属历史遗留的死分支（伴随一整层对应的死 CSS）。
       已删除。现在只有下面这条浮动按钮路径会生效 —— 它正是实际一直在跑的那条，
       也是 paste / share / preview / login 四页看到浮动开关的原因。 */

    if (document.body && document.body.dataset.disableThemeToggle === "true") {
      return;
    }

    var floatingBtn = createToggleButton("theme-floating-toggle");
    document.body.appendChild(floatingBtn);
    bindToggle(floatingBtn);
  }

  /**
   * 绑定页面上已有的切换按钮，并按需补浮动按钮、同步全部按钮显示。
   * @returns {void}
   */
  function initDom() {
    var toggles = document.querySelectorAll("[data-theme-toggle]");
    for (var i = 0; i < toggles.length; i++) {
      // 切换入口均为 <button>（自带按钮与新建的浮动按钮），按实际类型转换。
      bindToggle(/** @type {HTMLElement} */ (toggles[i]));
    }
    ensureAutoToggle();
    updateAllToggles(getCurrentTheme());
  }

  /** @type {ThemeManagerApi} */
  var ThemeManager = {
    getTheme: getCurrentTheme,
    bindControls: initDom,
    refreshDefault: function () {
      const theme = getStoredTheme();
      if (getCurrentTheme() !== theme) applyTheme(theme, {persist:false});
    },
    setTheme: function (theme) {
      return applyTheme(theme, { persist: true, broadcast: true });
    },
    toggleTheme: function () {
      var next = getCurrentTheme() === "dark" ? "light" : "dark";
      return applyTheme(next, { persist: true, broadcast: true });
    },
  };

  (/** @type {Window & {ThemeManager?: ThemeManagerApi}} */ (window)).ThemeManager = ThemeManager;

  // Admin historically follows the OS until the person chooses a theme; other pages keep their light default.
  if (root.hasAttribute("data-default-system-theme") || root.hasAttribute("data-workspace")) {
    window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", function () {
      const theme = getStoredTheme();
      if (getCurrentTheme() !== theme) applyTheme(theme, { persist: false });
    });
  }
  applyTheme(getStoredTheme(), { persist: false, broadcast: false });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initDom, { once: true });
  } else {
    initDom();
  }

  window.addEventListener("storage", function (event) {
    if (event.key !== STORAGE_KEY) return;
    applyTheme(getStoredTheme(), { persist: false, broadcast: false });
  });
})();
