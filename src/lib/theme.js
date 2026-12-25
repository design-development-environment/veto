export const THEME_STORAGE_KEY = 'veto:theme';
export const THEME_PREFS = ['light', 'dark', 'system'];
export const THEME_COLORS = {
  light: '#FFF7EE',
  dark: '#1A1715',
};

export function normalizeThemePref(value) {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

export function resolveEffectiveTheme(pref, isSystemDark = false) {
  const normalized = normalizeThemePref(pref);
  if (normalized === 'system') {
    return isSystemDark ? 'dark' : 'light';
  }
  return normalized;
}

export function getSystemPrefersDark(win = typeof window !== 'undefined' ? window : null) {
  try {
    return Boolean(win?.matchMedia?.('(prefers-color-scheme: dark)').matches);
  } catch {
    return false;
  }
}

export function getStoredThemePref(storage) {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    return normalizeThemePref(store?.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function applyTheme(pref, options = {}) {
  const normalized = normalizeThemePref(pref);
  const win = options.window ?? (typeof window !== 'undefined' ? window : null);
  const doc = options.document ?? (typeof document !== 'undefined' ? document : null);
  const storage = options.storage;
  const persist = options.persist !== false;

  const isSystemDark =
    typeof options.isSystemDark === 'boolean' ? options.isSystemDark : getSystemPrefersDark(win);
  const resolved = resolveEffectiveTheme(normalized, isSystemDark);

  if (persist) {
    try {
      const store = storage ?? win?.localStorage;
      store?.setItem(THEME_STORAGE_KEY, normalized);
    } catch {
      // Ignore blocked storage (private browsing).
    }
  }

  if (doc?.documentElement) {
    doc.documentElement.dataset.theme = resolved;
    doc.documentElement.dataset.themePref = normalized;
    doc.documentElement.style.colorScheme = resolved;
  }

  const meta = doc?.querySelector?.('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', THEME_COLORS[resolved] ?? THEME_COLORS.light);
  }

  return { pref: normalized, resolved };
}

export function initTheme(onSystemChange) {
  const pref = getStoredThemePref();
  const initial = applyTheme(pref, { persist: false });

  let cleanup = () => {};
  try {
    const mql = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (mql) {
      const handler = (event) => {
        const currentPref = getStoredThemePref();
        if (currentPref === 'system') {
          const updated = applyTheme('system', {
            persist: false,
            isSystemDark: Boolean(event.matches),
          });
          onSystemChange?.(updated);
        }
      };
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', handler);
        cleanup = () => mql.removeEventListener('change', handler);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(handler);
        cleanup = () => mql.removeListener(handler);
      }
    }
  } catch {
    // Ignore matchMedia errors in restricted environments.
  }

  return { ...initial, cleanup };
}
