/* public/js/theme.js */
(function () {
  const THEME_KEY = "mexc_onchain_theme";
  const root = document.documentElement;

  const SUN_SVG = `
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4"></circle>
      <path d="M12 2v2"></path>
      <path d="M12 20v2"></path>
      <path d="m4.93 4.93 1.41 1.41"></path>
      <path d="m17.66 17.66 1.41 1.41"></path>
      <path d="M2 12h2"></path>
      <path d="M20 12h2"></path>
      <path d="m6.34 17.66-1.41 1.41"></path>
      <path d="m19.07 4.93-1.41 1.41"></path>
    </svg>
  `;

  const MOON_SVG = `
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"></path>
    </svg>
  `;

  function getSavedTheme() {
    try {
      return localStorage.getItem(THEME_KEY) || "dark";
    } catch (_) {
      return "dark";
    }
  }

  function updateButtons(isLight) {
    const buttons = document.querySelectorAll("[data-theme-toggle], #themeToggleBtn");
    buttons.forEach(function (btn) {
      btn.innerHTML = isLight ? MOON_SVG : SUN_SVG;
      const label = isLight ? "Switch to dark mode" : "Switch to light theme";
      btn.setAttribute("aria-label", label);
      btn.setAttribute("title", label);
    });
  }

  function applyTheme(mode, persist) {
    const isLight = mode === "light";
    root.classList.toggle("light-theme", isLight);
    root.setAttribute("data-theme", isLight ? "light" : "dark");

    if (persist) {
      try {
        localStorage.setItem(THEME_KEY, isLight ? "light" : "dark");
      } catch (_) {}
    }

    updateButtons(isLight);
    window.dispatchEvent(
      new CustomEvent("mexc:themechange", { detail: { theme: isLight ? "light" : "dark" } })
    );
  }

  function toggleTheme() {
    const next = root.classList.contains("light-theme") ? "dark" : "light";
    applyTheme(next, true);
  }

  // Apply immediately in <head> before body renders to prevent flash
  applyTheme(getSavedTheme(), false);

  document.addEventListener("DOMContentLoaded", function () {
    updateButtons(root.classList.contains("light-theme"));

    document.addEventListener("click", function (e) {
      const btn = e.target.closest("[data-theme-toggle], #themeToggleBtn");
      if (btn) {
        toggleTheme();
      }
    });
  });

  // Sync theme live across multiple open tabs/windows
  window.addEventListener("storage", function (e) {
    if (e.key === THEME_KEY && e.newValue) {
      applyTheme(e.newValue, false);
    }
  });

  window.MexcTheme = {
    get: getSavedTheme,
    set: function (mode) {
      applyTheme(mode, true);
    },
    toggle: toggleTheme,
  };
})();