import { useState } from 'react';

export type DocumentView = 'table' | 'tree';

const STORAGE_KEY = 'tukaka.documentView';

function storedView(): DocumentView {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'tree' ? 'tree' : 'table';
  } catch {
    return 'table';
  }
}

/** Table or tree view of MongoDB documents; the last choice is remembered for new views. */
export function useDocumentView(): [DocumentView, (view: DocumentView) => void] {
  const [view, setView] = useState<DocumentView>(storedView);
  const change = (next: DocumentView) => {
    setView(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // The choice is only kept for this view.
    }
  };
  return [view, change];
}
