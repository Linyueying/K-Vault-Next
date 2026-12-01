(function () {
  "use strict";

  const storageKey = "theme";
  const legacyKeys = ["themeMode", "k-vault-share-theme"];
  const root = document.documentElement;
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  let preference = readPreference(true);

  function readPreference(migrate) {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved === "light" || saved === "dark") return saved;
      if (migrate) {
        for (const key of legacyKeys) {
          const legacy = localStorage.getItem(key);
          if (legacy === "light" || legacy === "dark") {
            localStorage.setItem(storageKey, legacy);
            return legacy;
          }
        }
      }
    } catch {}
    return null;
  }

  function getTheme() {
    return root.dataset.theme;
  }

  function updateToggle(button) {
    if (button.hasAttribute("data-theme-setting")) return;
    const toDark = getTheme() === "light";
    const label = toDark ? "切换到深色模式" : "切换到浅色模式";
    button.setAttribute("aria-label", label);
    button.title = label;
  }

  function applyTheme() {
    const theme = preference || (system.matches ? "dark" : "light");
    const changed = getTheme() !== theme;
    root.dataset.theme = theme;
    document.querySelectorAll("[data-theme-toggle]").forEach(updateToggle);
    if (changed) window.dispatchEvent(new CustomEvent("theme:change", { detail: { theme } }));
    return theme;
  }

  function setTheme(theme) {
    preference = theme === "dark" ? "dark" : "light";
    try { localStorage.setItem(storageKey, preference); } catch {}
    return applyTheme();
  }

  function toggleTheme() {
    return setTheme(getTheme() === "dark" ? "light" : "dark");
  }

  window.ThemeManager = { getTheme, setTheme, toggleTheme };
  applyTheme();

  document.addEventListener("click", (event) => {
    if (event.target.closest?.("[data-theme-toggle]")) toggleTheme();
  }, true);
  document.addEventListener("focusin", (event) => {
    if (event.target.matches("[data-theme-toggle]")) updateToggle(event.target);
  });
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("[data-theme-toggle]").forEach(updateToggle);
  }, { once: true });
  system.addEventListener("change", () => {
    if (!preference) applyTheme();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== storageKey && event.key !== null) return;
    preference = readPreference(false);
    applyTheme();
  });
})();
