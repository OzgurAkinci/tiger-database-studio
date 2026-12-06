import type { KeyboardEvent, PointerEvent } from 'react';

interface ResizeHandleProps {
  /** vertical: vertical bar dragged left/right; horizontal: up/down. */
  orientation: 'vertical' | 'horizontal';
  label: string;
  /** Pointer position while dragging (clientX or clientY). */
  onResize: (position: number) => void;
  /** Step for arrow keys (px; direction: + right/down). */
  onStep: (delta: number) => void;
  /** Double-click: default size. */
  onReset: () => void;
  className?: string;
}

/** Draggable splitter between panels. */
export default function ResizeHandle({
  orientation,
  label,
  onResize,
  onStep,
  onReset,
  className = '',
}: ResizeHandleProps) {
  const vertical = orientation === 'vertical';

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    // Prevent text selection while dragging and keep the cursor consistent.
    document.body.style.cursor = vertical ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';

    const move = (moveEvent: globalThis.PointerEvent) =>
      onResize(vertical ? moveEvent.clientX : moveEvent.clientY);
    const stop = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', stop);
      target.removeEventListener('pointercancel', stop);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', stop);
    target.addEventListener('pointercancel', stop);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 50 : 10;
    const keys: Record<string, number> = vertical
      ? { ArrowLeft: -step, ArrowRight: step }
      : { ArrowUp: -step, ArrowDown: step };
    if (event.key in keys) {
      event.preventDefault();
      onStep(keys[event.key]);
    }
  };

  return (
    <div
      role="separator"
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={label}
      tabIndex={0}
      title={`${label} — drag to resize, double-click to reset`}
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
      className={`group relative z-10 shrink-0 outline-none ${
        vertical ? '-mx-[3px] w-[7px] cursor-col-resize' : '-my-[3px] h-[7px] cursor-row-resize'
      } ${className}`}
    >
      <div
        className={`absolute bg-transparent transition-colors group-hover:bg-blue-500/60 group-focus-visible:bg-blue-500 group-active:bg-blue-500 ${
          vertical ? 'inset-y-0 left-[3px] w-px' : 'inset-x-0 top-[3px] h-px'
        }`}
      />
    </div>
  );
}
