import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SIDEBAR_DENSE_ROW_SAVING_REM, SIDEBAR_ROW_ATTRIBUTE } from './SidebarNavigation';

/** Rounding slack, so a sub-pixel difference never flips the layout back and forth. */
const SLACK_PX = 1;

/**
 * The desktop Usage block's layouts, largest first. The smallest is one
 * collapsed row per provider; the desktop sidebar never folds every provider
 * into a single line (that summary is only for the mobile menu).
 */
export type SidebarUsageLayout = 'panel' | 'rows';

export interface SidebarUsageFit {
  /** Whether Usage shows compact provider rows (and the navigation dense rows) to give the navigation room. */
  compact: boolean;
  /** The AgentTankSidebar layout to render: the full panel, or one collapsed row per provider. */
  usageLayout: SidebarUsageLayout;
  /** The sidebar column, the navigation scroller and the usage block, for measuring. */
  columnRef: (element: HTMLElement | null) => void;
  navRef: (element: HTMLElement | null) => void;
  bottomRef: (element: HTMLElement | null) => void;
  usageRef: (element: HTMLElement | null) => void;
}

/**
 * Every sidebar item stays on screen: when the navigation does not fit above
 * the Usage block (a 720px or 768px tall window), Usage steps down to one
 * collapsed row per provider and the navigation rows tighten. That is the
 * furthest it goes: providers are never folded into one line. Both return once
 * the column has room for them, so a taller window shows the full block.
 * Whatever still does not fit scrolls, with a visible scrollbar (see
 * SidebarNavigation).
 */
export function useSidebarUsageFit(): SidebarUsageFit {
  const [compact, setCompact] = useState(false);
  const compactRef = useRef(compact);
  const elements = useRef<{ column: HTMLElement | null; nav: HTMLElement | null; bottom: HTMLElement | null; usage: HTMLElement | null }>({
    column: null, nav: null, bottom: null, usage: null,
  });
  // The whole bottom block's height (Usage plus the account and footer gaps that
  // tighten with it), measured while the full layout showed, so the full layout
  // only returns when all of it fits. Null when it is unknown or stale.
  const fullBottomHeight = useRef<number | null>(null);
  // The Usage block's own height the first time it was measured in the compact
  // layout. If it changes afterwards (usage data arrived, providers were added or
  // removed), the full-layout measurement no longer describes today's panel.
  const compactUsageHeight = useRef<number | null>(null);
  const [observed, setObserved] = useState(0);

  const evaluate = useCallback(() => {
    const { column, nav, bottom, usage } = elements.current;
    if (!column || !nav || !bottom) return;
    const overflowing = nav.scrollHeight > nav.clientHeight + SLACK_PX;
    const usageHeight = usage?.offsetHeight ?? 0;
    if (!compactRef.current) {
      // Usage mounts late (the first read can take seconds) and renders
      // nothing until then; an empty block is not what crowds the navigation.
      if (!usage || usageHeight === 0 || !overflowing) return;
      fullBottomHeight.current = bottom.offsetHeight;
      compactUsageHeight.current = null;
      compactRef.current = true;
      setCompact(true);
      return;
    }
    if (compactUsageHeight.current === null) {
      compactUsageHeight.current = usageHeight;
    } else if (Math.abs(usageHeight - compactUsageHeight.current) > SLACK_PX) {
      // The Usage block changed size on its own while compact, so the full
      // panel's measured height is stale: try the full panel again once there
      // is room, and measure it afresh if it still does not fit.
      fullBottomHeight.current = null;
      compactUsageHeight.current = usageHeight;
    }
    if (overflowing) return;
    const free = column.clientHeight - nav.offsetHeight - bottom.offsetHeight;
    // The bottom block is compared whole, so its margins count as well as Usage,
    // and every navigation row grows back by the same rem-based amount (larger
    // with enlarged text); with both budgeted, expanding cannot overflow again.
    const rows = nav.querySelectorAll(`[${SIDEBAR_ROW_ATTRIBUTE}]`).length;
    const remPx = parseFloat(getComputedStyle(nav.ownerDocument.documentElement).fontSize) || 16;
    const panelGrowth = fullBottomHeight.current === null ? 0 : fullBottomHeight.current - bottom.offsetHeight;
    const growth = panelGrowth + rows * SIDEBAR_DENSE_ROW_SAVING_REM * remPx;
    if (free >= growth + SLACK_PX) {
      compactRef.current = false;
      setCompact(false);
    }
  }, []);

  const bind = useCallback((name: keyof typeof elements.current) => (element: HTMLElement | null) => {
    if (elements.current[name] === element) return;
    elements.current[name] = element;
    setObserved(count => count + 1);
  }, []);
  const refs = useMemo(() => ({
    columnRef: bind('column'), navRef: bind('nav'), bottomRef: bind('bottom'), usageRef: bind('usage'),
  }), [bind]);

  useLayoutEffect(() => {
    evaluate();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => evaluate());
    const { column, nav, bottom, usage } = elements.current;
    for (const element of [column, bottom, usage, nav]) if (element) observer.observe(element);
    // The navigation's own size is clipped; its contents grow when a group opens.
    for (const child of Array.from(nav?.children ?? [])) observer.observe(child);
    return () => observer.disconnect();
  }, [evaluate, observed, compact]);

  return { compact, usageLayout: compact ? 'rows' : 'panel', ...refs };
}
