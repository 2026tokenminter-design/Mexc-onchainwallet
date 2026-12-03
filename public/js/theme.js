(function () {
  const THEME_KEY = 'mexc_theme';

  function getSavedTheme() {
    try {
      const v = localStorage.getItem(THEME_KEY);
      return v === 'light' || v === 'dark' ? v : 'dark';
    } catch {
      return 'dark';
    }
  }

  function renderToggleButtons(theme) {
    const btns = document.querySelectorAll(
      '[data-theme-toggle], #theme-toggle, #themeToggle, #btn-theme-toggle, .theme-toggle-btn'
    );
    btns.forEach((btn) => {
      btn.setAttribute('aria-pressed', theme === 'light' ? 'true' : 'false');
      btn.setAttribute('title', theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode');
      if (theme === 'light') {
        btn.className =
          'w-9 h-9 rounded-xl bg-slate-900 text-white border border-slate-700 flex items-center justify-center shadow-sm hover:opacity-90 transition shrink-0';
        btn.innerHTML = '<i class="fa-solid fa-moon text-amber-300 text-sm"></i>';
      } else {
        btn.className =
          'w-9 h-9 rounded-xl bg-white text-slate-900 border border-slate-200 flex items-center justify-center shadow-sm hover:opacity-90 transition shrink-0';
        btn.innerHTML = '<i class="fa-solid fa-moon text-slate-900 text-sm"></i>';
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
      localStorage.setItem(THEME_KEY, mode);
    } catch {}

    renderToggleButtons(mode);
    return mode;
  }

  function toggleTheme() {
    return applyTheme(getSavedTheme() === 'light' ? 'dark' : 'light');
  }

  applyTheme(getSavedTheme());

  window.MEXCTheme = { get: getSavedTheme, apply: applyTheme, toggle: toggleTheme };
  window.toggleTheme = toggleTheme;

  document.addEventListener('DOMContentLoaded', () => {
    applyTheme(getSavedTheme());
    document
      .querySelectorAll('[data-theme-toggle], #theme-toggle, #themeToggle, #btn-theme-toggle, .theme-toggle-btn')
      .forEach((btn) => {
        if (!btn.dataset.mexcThemeBound) {
          btn.dataset.mexcThemeBound = '1';
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleTheme();
          });
        }
      });
  });

  window.addEventListener('storage', (e) => {
    if (e.key === THEME_KEY && (e.newValue === 'light' || e.newValue === 'dark')) {
      applyTheme(e.newValue);
    }
  });
})();
