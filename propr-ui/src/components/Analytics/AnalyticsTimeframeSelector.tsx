/**
 * The one timeframe control for the Analytics page.
 *
 * From `sm` up it is a compact segmented control, like the dashboard's stats
 * period toggle. On phones six buttons would overflow a 320px header, so it
 * becomes a native select with the full labels instead.
 */

import React from 'react';
import { PeriodButton } from '../Dashboard/sectionPrimitives';
import {
  ANALYTICS_TIMEFRAMES,
  ANALYTICS_TIMEFRAME_LABELS,
  ANALYTICS_TIMEFRAME_SHORT_LABELS,
  parseAnalyticsTimeframe,
  type AnalyticsTimeframe,
} from '@propr/shared';

interface AnalyticsTimeframeSelectorProps {
  value: AnalyticsTimeframe;
  onChange: (timeframe: AnalyticsTimeframe) => void;
}

const AnalyticsTimeframeSelector: React.FC<AnalyticsTimeframeSelectorProps> = ({ value, onChange }) => (
  <div className="col-start-2 row-start-1 sm:row-span-2">
    <div className="hidden gap-1 border-b border-hairline sm:inline-flex" role="group" aria-label="Analytics timeframe">
      {ANALYTICS_TIMEFRAMES.map(option => (
        <PeriodButton
          key={option}
          aria-pressed={value === option}
          aria-label={ANALYTICS_TIMEFRAME_LABELS[option]}
          title={ANALYTICS_TIMEFRAME_LABELS[option]}
          onClick={() => onChange(option)}
        >
          {ANALYTICS_TIMEFRAME_SHORT_LABELS[option]}
        </PeriodButton>
      ))}
    </div>
    <select
      aria-label="Analytics timeframe"
      value={value}
      onChange={event => onChange(parseAnalyticsTimeframe(event.target.value))}
      className="min-h-10 rounded-lg border border-hairline bg-white px-2 py-1.5 text-sm text-slate-700 focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500 sm:hidden"
    >
      {ANALYTICS_TIMEFRAMES.map(option => (
        <option key={option} value={option}>{ANALYTICS_TIMEFRAME_LABELS[option]}</option>
      ))}
    </select>
  </div>
);

export default AnalyticsTimeframeSelector;
