import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSidebarUsageFit } from './useSidebarUsageFit';

function sized(sizes: Partial<Record<'scrollHeight' | 'clientHeight' | 'offsetHeight', number>>): HTMLElement {
  const element = document.createElement('div');
  for (const [key, value] of Object.entries(sizes)) {
    Object.defineProperty(element, key, { configurable: true, value });
  }
  return element;
}

/** An element whose measured sizes are read live, so they can follow the rendered layout. */
function layoutSized(sizes: Partial<Record<'scrollHeight' | 'clientHeight' | 'offsetHeight', () => number>>): HTMLElement {
  const element = document.createElement('div');
  for (const [key, get] of Object.entries(sizes)) {
    Object.defineProperty(element, key, { configurable: true, get });
  }
  return element;
}

/** A ResizeObserver stand-in that reports a resize of the elements it watches on demand. */
function installResizeObserver() {
  const observers = new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>();
  class FakeResizeObserver {
    private entry: { callback: ResizeObserverCallback; targets: Set<Element> };
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: new Set() };
      observers.add(this.entry);
    }
    observe(target: Element) { this.entry.targets.add(target); }
    unobserve(target: Element) { this.entry.targets.delete(target); }
    disconnect() { observers.delete(this.entry); }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  return (target: Element) => {
    for (const observer of Array.from(observers)) {
      if (observer.targets.has(target)) observer.callback([], observer as unknown as ResizeObserver);
    }
  };
}

describe('useSidebarUsageFit', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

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

  it('does not step down for a Usage block that has not loaded yet', () => {
    const { result } = renderHook(() => useSidebarUsageFit());
    act(() => {
      result.current.columnRef(sized({ clientHeight: 600 }));
      result.current.navRef(sized({ scrollHeight: 520, clientHeight: 400, offsetHeight: 400 }));
      result.current.bottomRef(sized({ offsetHeight: 60 }));
      // AgentTankSidebar renders nothing until the first /usage read returns.
      result.current.usageRef(sized({ offsetHeight: 0 }));
    });
    expect(result.current.usageLayout).toBe('panel');
  });

  /**
   * A sidebar whose sizes follow the layout the hook last rendered, as the real
   * DOM would: the navigation needs 500px, Usage is a heading plus one row per
   * provider (taller in the full panel), and the account block below it 50px.
   */
  function renderSidebar(initial: { window: number; providers: number }) {
    const reportResize = installResizeObserver();
    const state = { compact: false, window: initial.window, providers: initial.providers };
    const { result } = renderHook(() => {
      const fit = useSidebarUsageFit();
      state.compact = fit.compact;
      return fit;
    });
    const usageHeight = () => {
      if (state.providers === 0) return 0;
      return state.compact ? 20 + state.providers * 20 : 50 + state.providers * 60;
    };
    const visibleNav = () => Math.max(0, Math.min(500, state.window - usageHeight() - 50));
    const elements = {
      column: layoutSized({ clientHeight: () => state.window }),
      nav: layoutSized({ scrollHeight: () => 500, clientHeight: visibleNav, offsetHeight: visibleNav }),
      bottom: layoutSized({ offsetHeight: () => usageHeight() + 50 }),
      usage: layoutSized({ offsetHeight: usageHeight }),
    };
    act(() => {
      result.current.columnRef(elements.column);
      result.current.navRef(elements.nav);
      result.current.bottomRef(elements.bottom);
      result.current.usageRef(elements.usage);
    });
    const change = (next: Partial<Pick<typeof state, 'window' | 'providers'>>) => act(() => {
      Object.assign(state, next);
      if (next.window !== undefined) reportResize(elements.column);
      if (next.providers !== undefined) reportResize(elements.usage);
    });
    return { result, change };
  }

  it('shows the full panel in a tall window when usage arrives after the first layout', () => {
    // First layout: the column has not settled yet and the slow first /usage
    // read has not returned, so Usage renders nothing.
    const { result, change } = renderSidebar({ window: 400, providers: 0 });
    expect(result.current.usageLayout).toBe('panel');

    // The window is tall (1364x896); then usage arrives with three providers.
    change({ window: 800 });
    change({ providers: 3 });

    // The full navigation (500px), panel (230px) and account (50px) fit in 800px.
    expect(result.current.compact).toBe(false);
    expect(result.current.usageLayout).toBe('panel');
  });

  it('returns to the full panel when the Usage block changes size while compact and there is room', () => {
    // Three providers do not fit in a 700px column: compact rows.
    const { result, change } = renderSidebar({ window: 700, providers: 3 });
    expect(result.current.usageLayout).toBe('rows');
    // A taller window alone is still short of the three-provider panel.
    change({ window: 750 });
    expect(result.current.usageLayout).toBe('rows');

    // A provider drops out, so the panel measured earlier (280px) is stale.
    // The two-provider panel (220px) fits, and the hook re-evaluates on the
    // Usage block's own resize instead of staying folded.
    change({ providers: 2 });
    expect(result.current.compact).toBe(false);
    expect(result.current.usageLayout).toBe('panel');
  });

  it('settles on compact rows when usage changes and the full panel still does not fit', () => {
    const { result, change } = renderSidebar({ window: 700, providers: 3 });
    expect(result.current.usageLayout).toBe('rows');

    // The re-check tries the two-provider panel, measures it afresh, and
    // settles on compact rows rather than flipping back and forth.
    change({ providers: 2 });
    expect(result.current.usageLayout).toBe('rows');
    change({ window: 700 });
    expect(result.current.usageLayout).toBe('rows');
  });
});
