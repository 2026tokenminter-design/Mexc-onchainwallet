(function () {
  const THEME_STORAGE_KEY = 'mexc_theme';

  function getSavedTheme() {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      return saved === 'light' || saved === 'dark' ? saved : 'dark';
    } catch {
      return 'dark';
    }
  }

  function updateToggleButtons(theme) {
    const buttons = document.querySelectorAll(
      '[data-theme-toggle], #theme-toggle, #themeToggle, #btn-theme-toggle, .theme-toggle-btn'
    );
    buttons.forEach((btn) => {
      btn.setAttribute('aria-pressed', theme === 'light' ? 'true' : 'false');
      btn.setAttribute('title', theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode');
      const icon = btn.querySelector('i');
      if (icon) {
        icon.className =
          theme === 'light'
            ? 'fa-solid fa-moon text-slate-800 text-sm'
            : 'fa-solid fa-sun text-amber-400 text-sm';
      }
    });
  }

  function applyTheme(theme) {
    const mode = theme === 'light' ? 'light' : 'dark';
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(mode);
    root.setAttribute('data-theme', mode);

    if (document.body) {
      document.body.classList.remove('dark', 'light');
      document.body.classList.add(mode);
      document.body.setAttribute('data-theme', mode);
    }

    try {
      localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {}

    updateToggleButtons(mode);
    return mode;
  }

  function toggleTheme() {
    const next = getSavedTheme() === 'light' ? 'dark' : 'light';
    return applyTheme(next);
  }

  // Apply immediately before paint so every page keeps the selected theme
  applyTheme(getSavedTheme());

  window.MEXCTheme = {
    get: getSavedTheme,
    apply: applyTheme,
    toggle: toggleTheme
  };
  window.toggleTheme = toggleTheme;

  document.addEventListener('DOMContentLoaded', () => {
    const current = getSavedTheme();
    applyTheme(current);

    // Bind explicit toggle buttons
    const explicitBtns = document.querySelectorAll(
      '[data-theme-toggle], #theme-toggle, #themeToggle, #btn-theme-toggle, .theme-toggle-btn'
    );
    explicitBtns.forEach((btn) => {
      if (!btn.dataset.mexcThemeBound) {
        btn.dataset.mexcThemeBound = '1';
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          toggleTheme();
        });
      }
    });

    // Also auto-bind any header button containing a sun/moon icon that isn't bound yet
    document.querySelectorAll('button').forEach((btn) => {
      if (btn.dataset.mexcThemeBound) return;
      const hasThemeIcon = btn.querySelector('.fa-sun, .fa-moon');
      if (hasThemeIcon) {
        btn.dataset.mexcThemeBound = '1';
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          toggleTheme();
        });
      }
    });
  });

  // Sync across open tabs/pages immediately
  window.addEventListener('storage', (e) => {
    if (e.key === THEME_STORAGE_KEY && (e.newValue === 'light' || e.newValue === 'dark')) {
      applyTheme(e.newValue);
    }
  });
})();
