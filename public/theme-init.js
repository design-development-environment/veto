/* Flash-free theme initialization (CSP-safe external script, script-src 'self') */
(function () {
  var KEY = 'veto:theme';
  var COLORS = { light: '#FFF7EE', dark: '#1A1715' };
  var pref = 'system';
  try {
    var stored = window.localStorage && window.localStorage.getItem(KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      pref = stored;
    }
  } catch (e) {
    pref = 'system';
  }
  var isDark = false;
  try {
    isDark = Boolean(
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    );
  } catch (e) {
    isDark = false;
  }
  var resolved = pref === 'system' ? (isDark ? 'dark' : 'light') : pref;
  var root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themePref = pref;
  root.style.colorScheme = resolved;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', COLORS[resolved] || COLORS.light);
  }
})();
