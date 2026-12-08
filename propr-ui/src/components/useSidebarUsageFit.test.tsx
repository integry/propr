import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useSidebarUsageFit } from './useSidebarUsageFit';

function sized(sizes: Partial<Record<'scrollHeight' | 'clientHeight' | 'offsetHeight', number>>): HTMLElement {
  const element = document.createElement('div');
  for (const [key, value] of Object.entries(sizes)) {
    Object.defineProperty(element, key, { configurable: true, value });
  }
  return element;
}

describe('useSidebarUsageFit', () => {
  it('steps a short window down to compact provider rows, never a single line', () => {
    const { result } = renderHook(() => useSidebarUsageFit());
    expect(result.current.usageLayout).toBe('panel');

    // The navigation overflows above a tall Usage panel (three providers).
    act(() => {
      result.current.columnRef(sized({ clientHeight: 600 }));
      result.current.navRef(sized({ scrollHeight: 520, clientHeight: 400, offsetHeight: 400 }));
      result.current.bottomRef(sized({ offsetHeight: 200 }));
      result.current.usageRef(sized({ offsetHeight: 150 }));
    });

    expect(result.current.compact).toBe(true);
    expect(result.current.usageLayout).toBe('rows');
    expect(result.current.usageLayout).not.toBe('line');
  });

  it('keeps the full panel when everything fits', () => {
    const { result } = renderHook(() => useSidebarUsageFit());
    act(() => {
      result.current.columnRef(sized({ clientHeight: 900 }));
      result.current.navRef(sized({ scrollHeight: 400, clientHeight: 400, offsetHeight: 400 }));
      result.current.bottomRef(sized({ offsetHeight: 200 }));
      result.current.usageRef(sized({ offsetHeight: 150 }));
    });
    expect(result.current.usageLayout).toBe('panel');
  });
});
