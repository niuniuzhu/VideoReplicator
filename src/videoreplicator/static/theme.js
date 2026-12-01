// Apply before the stylesheet is painted to avoid a flash of the wrong theme.
// Dark is the default working theme; an explicit choice is remembered.
(() => {
  let preference;
  try { preference = localStorage.getItem('vr-theme'); } catch {}
  if (!['dark', 'light'].includes(preference)) preference = null;
  function apply(theme) {
    document.documentElement.dataset.theme = theme;
    const button = document.getElementById('theme-toggle');
    if (button) {
      button.setAttribute('aria-label', '切换主题');
      button.setAttribute('aria-pressed', String(theme === 'dark'));
      button.title = theme === 'dark' ? '切换为浅色主题' : '切换为深色主题';
    }
  }
  apply(preference || 'dark');
  document.addEventListener('DOMContentLoaded', () => {
    apply(document.documentElement.dataset.theme);
    document.getElementById('theme-toggle').addEventListener('click', () => {
      preference = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('vr-theme', preference); } catch {}
      apply(preference);
    });
  });
  window.addEventListener('storage', event => {
    if (event.key !== 'vr-theme' && event.key !== null) return;
    preference = ['light', 'dark'].includes(event.newValue) ? event.newValue : null;
    apply(preference || 'dark');
  });
})();
