import { createElement, memo, useLayoutEffect, useRef, useState, type ComponentType } from 'react';

type Callback = (...args: never[]) => unknown;

/**
 * Returns the props with every function replaced by a stable wrapper that
 * calls the latest version. Lets memoized children skip re-rendering when a
 * parent passes new inline callbacks on every render; data props keep their
 * identity and still trigger a re-render when they change.
 */
export function useLatestCallbacks<P extends object>(props: P): P {
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  const [wrappers] = useState(() => new Map<string, Callback>());
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(props)) {
    if (typeof value !== 'function') {
      result[key] = value;
      continue;
    }
    let wrapper = wrappers.get(key);
    if (!wrapper) {
      wrapper = (...args: never[]) =>
        (latest.current as Record<string, Callback | undefined>)[key]?.(...args);
      // The ref is read when the wrapper is called (an event), not during render.
      // eslint-disable-next-line react-hooks/refs
      wrappers.set(key, wrapper);
    }
    result[key] = wrapper;
  }

  return result as P;
}

/**
 * Memoized version of a component whose function props may be new on every
 * render: it re-renders only when a data prop changes (by identity).
 */
export function stableComponent<P extends object>(component: ComponentType<P>): ComponentType<P> {
  const Memoized = memo(component) as unknown as ComponentType<P>;
  function Stable(props: P) {
    return createElement(Memoized, useLatestCallbacks(props));
  }
  Stable.displayName = `Stable(${component.displayName ?? component.name})`;
  return Stable;
}
