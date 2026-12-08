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

/** Components deep in the tree (editor, result grid) read settings from here. */
export const SettingsContext = createContext<AppSettings>(DEFAULT_SETTINGS);

export const useAppSettings = () => useContext(SettingsContext);

/** List of added font files (re-renders when it changes). */
export const useCustomFonts = () =>
  useSyncExternalStore(customFontStore.subscribe, customFontStore.getSnapshot);

/**
 * Applies appearance settings to the document as CSS variables:
 * --app-font-* families and Tailwind `font-mono` (code blocks).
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
    style.setProperty('--app-grid-pad-y', `${results.padding.vertical}px`);
    style.setProperty('--app-grid-pad-x', `${results.padding.horizontal}px`);
    // Column headers keep a little more room than the rows.
    style.setProperty('--app-grid-head-pad-y', `${results.padding.vertical + 2}px`);
  }, [settings]);
}
