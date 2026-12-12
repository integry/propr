import React from 'react';
import { formatUsagePercent, getTextColor } from './agentTankMetrics';
import { LOGIN_EXPIRED_LABEL } from './AgentTankRowStatus';
import type { SummaryItem } from './agentTankSummaryItems';

// One line of percentages ("Claude 25% · Codex 7%"); stale entries are greyed.
export const UsageSummaryItems: React.FC<{ items: SummaryItem[]; waitingText?: string }> = ({ items, waitingText }) => {
  if (items.length === 0) return waitingText ? <span className="text-slate-400">{waitingText}</span> : null;
  return (
    <>
      {items.map((item, index) => (
        <React.Fragment key={item.name}>
          {index > 0 && <span className="text-slate-300" aria-hidden="true"> · </span>}
          <span className={item.staleTitle ? 'opacity-50 grayscale' : undefined} data-stale={item.staleTitle ? 'true' : undefined}>
            {item.name}{' '}
            {item.stateLabel ? <span className="text-slate-500">{item.stateLabel}</span> : item.authError || item.percent === undefined
              ? <span className="text-red-500">{LOGIN_EXPIRED_LABEL}</span>
              : <span className={getTextColor(item.percent)}>{formatUsagePercent(item.percent)}</span>}
          </span>
        </React.Fragment>
      ))}
    </>
  );
};
