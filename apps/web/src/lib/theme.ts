import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';

export type ThemePreference = 'dark' | 'dimmed' | 'tiger' | 'light' | 'system';
export type ResolvedTheme = 'dark' | 'dimmed' | 'tiger' | 'light';

/** Every theme but Light is dark: dark scrollbars, form controls and window controls. */
export const isDarkTheme = (theme: ResolvedTheme) => theme !== 'light';

const query = '(prefers-color-scheme: dark)';

function subscribe(onChange: () => void) {
  const media = window.matchMedia(query);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

const systemTheme = (): ResolvedTheme =>
  window.matchMedia(query).matches ? 'dark' : 'light';

/**
 * Resolves the preference (including system) and updates the `<html data-theme>` attribute.
 */
export function useResolvedTheme(preference: ThemePreference): ResolvedTheme {
  const system = useSyncExternalStore(subscribe, systemTheme, () => 'dark' as const);
  const resolved = preference === 'system' ? system : preference;

  useEffect(() => {
    document.documentElement.dataset.theme = resolved;
  }, [resolved]);

  return resolved;
}

export const ThemeContext = createContext<ResolvedTheme>('dark');

export const useTheme = () => useContext(ThemeContext);
