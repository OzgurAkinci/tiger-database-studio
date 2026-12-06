import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore } from 'react';

import { customFontStore, fontStack, loadCustomFonts } from '../lib/fonts';
import { DEFAULT_SETTINGS, normalizeSettings, type AppSettings } from '../lib/settings';
import { readStorage, writeStorage } from '../lib/storage';

export type { AppSettings } from '../lib/settings';
export { DEFAULT_SETTINGS } from '../lib/settings';

const STORAGE_KEY = 'tukaka.settings';

export function useSettings() {
  const [settings, setSettings] = useState<AppSettings>(() =>
    normalizeSettings(readStorage<unknown>(STORAGE_KEY, {})),
  );

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((previous) => {
      const next = normalizeSettings({ ...previous, ...patch });
      writeStorage(STORAGE_KEY, next);
      return next;
    });
  }, []);

  return { settings, updateSettings };
}

/** Ayarlar ağacın derinindeki bileşenlere (editör, sonuç tablosu) buradan ulaşır. */
export const SettingsContext = createContext<AppSettings>(DEFAULT_SETTINGS);

export const useAppSettings = () => useContext(SettingsContext);

/** Eklenen font dosyalarının listesi (değişince yeniden çizer). */
export const useCustomFonts = () =>
  useSyncExternalStore(customFontStore.subscribe, customFontStore.getSnapshot);

const GRID_PADDING: Record<AppSettings['results']['density'], string> = {
  compact: '0.3rem',
  normal: '0.625rem',
  comfortable: '0.9rem',
};

/**
 * Görünüm ayarlarını belgeye CSS değişkenleri olarak uygular:
 * --app-font-* aileler ve Tailwind `font-mono` (kod blokları).
 */
export function useApplyAppearance(settings: AppSettings) {
  useEffect(() => {
    void loadCustomFonts();
  }, []);

  useEffect(() => {
    const style = document.documentElement.style;
    const { fonts, editor, results } = settings;

    style.setProperty('--app-font-ui', fontStack(fonts.ui, 'ui'));
    style.setProperty('--app-font-editor', fontStack(fonts.editor, 'editor'));
    style.setProperty('--app-font-grid', fontStack(fonts.grid, 'grid'));
    style.setProperty('--font-mono', fontStack(fonts.code, 'code'));
    style.setProperty('--app-editor-font-size', `${editor.fontSize}px`);
    style.setProperty('--app-editor-line-height', String(editor.lineHeight));
    style.setProperty('--app-editor-ligatures', editor.ligatures ? 'normal' : 'none');
    style.setProperty('--app-grid-font-size', `${results.fontSize}px`);
    style.setProperty('--app-grid-pad-y', GRID_PADDING[results.density]);
  }, [settings]);
}
