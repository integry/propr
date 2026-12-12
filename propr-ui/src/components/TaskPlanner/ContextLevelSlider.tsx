import React, { useCallback, useId } from 'react';
import { Layers } from 'lucide-react';
import { DEFAULT_MODEL_MAX_TOKENS, getContextTokenBudget } from '../../hooks/contextRefreshUtils';
import { formatTokenAmount } from './tokenFormat';

interface ContextLevelSliderProps {
  value: number;
  onChange: (level: number) => void;
  compress?: boolean;
  onCompressChange?: (compress: boolean) => void;
  hideCostLabels?: boolean;
  /** The planning model's context window, when the preview has reported it. */
  modelMaxTokens?: number;
  /** One settings-group row for phones: "Scope  100% (Full Scan)" over a thin slider, without the level shortcuts. */
  compact?: boolean;
}

// Level thresholds for determining which config to use
type LevelType = 'focused' | 'expanded' | 'fullscan';

// Get the level type from a value (0-100)
const getLevelType = (value: number): LevelType => {
  if (value <= 35) return 'focused';
  if (value <= 70) return 'expanded';
  return 'fullscan';
};

// Context level configuration: technical descriptors with approximate latency estimates.
// The token estimate is derived from the model's context window, as the preview's budget is.
interface ContextLevelConfig {
  label: string;
  subtitle: string;
  scanName: string;
  analysis: string;
  costLabel: string;
  latencyEstimate: string;
}

// The scan times are fixed typical ranges, not measurements of the selected repository.
const LATENCY_ESTIMATE_NOTE = 'Typical scan time for this scope; not measured for this repository';

const LEVEL_CONFIGS: Record<LevelType, ContextLevelConfig> = {
  focused: {
    label: 'Focused',
    subtitle: 'Analyzes only directly referenced files. Best for isolated bug fixes and simple tweaks.',
    scanName: 'Targeted File Scan',
    analysis: 'Direct References',
    costLabel: 'Lowest Cost',
    latencyEstimate: '<1m scan',
  },
  expanded: {
    label: 'Expanded',
    subtitle: 'Analyzes imports, dependencies, and related modules. Best for adding new features or updating logic.',
    scanName: 'Dependency Graph Scan',
    analysis: 'Imports & Related Modules',
    costLabel: 'Moderate Cost',
    latencyEstimate: '~1-2m scan',
  },
  fullscan: {
    label: 'Full Scan',
    subtitle: 'Scans the entire repository structure to catch edge cases. Essential for refactoring and architectural changes.',
    scanName: 'Full Repository Scan',
    analysis: 'Deep AST Analysis',
    costLabel: 'Higher Cost',
    latencyEstimate: '~3-5m scan',
  },
};

export const ContextLevelSlider: React.FC<ContextLevelSliderProps> = ({ value, onChange, hideCostLabels, modelMaxTokens, compact }) => {
  const rangeId = useId();
  // Get the current level type and config
  const levelType = getLevelType(value);
  const config = LEVEL_CONFIGS[levelType];
  const analysisDetail = hideCostLabels ? config.analysis : `${config.analysis} · ${config.costLabel}`;
  const tokenEstimate = `≤${formatTokenAmount(getContextTokenBudget(value, modelMaxTokens || DEFAULT_MODEL_MAX_TOKENS))} tokens`;
  const estimate = hideCostLabels ? config.latencyEstimate : `${tokenEstimate} · ${config.latencyEstimate}`;
  // The full header breaks between the token budget and the scan time first; each part wraps inside only when it
  // cannot fit the pane on its own (very large text in the narrow md column).
  const estimateParts = hideCostLabels ? [config.latencyEstimate] : [tokenEstimate, config.latencyEstimate];

  // Handle slider change - no snapping, moves at 10% increments
  const handleSliderChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const rawValue = Number(e.target.value);
    onChange(rawValue);
  }, [onChange]);

  // Handle direct label clicks (convenience shortcuts)
  const handleLabelClick = useCallback((targetValue: number) => {
    onChange(targetValue);
  }, [onChange]);

  if (compact) {
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={rangeId} className="text-xs text-slate-500">Scope</label>
          <span className="text-xs font-medium tabular-nums text-slate-800" data-testid="context-scope-descriptor">
            {value}% <span className="font-normal text-slate-500">({config.label})</span>
          </span>
        </div>
        <input
          id={rangeId}
          type="range"
          min={10}
          max={100}
          step={10}
          value={value}
          onChange={handleSliderChange}
          aria-valuetext={`${value}% (${config.label})`}
          className="context-slider w-full h-1.5 rounded-lg cursor-pointer"
        />
        <p className="text-[11px] font-mono text-slate-500" data-testid="context-scope-estimate" title={LATENCY_ESTIMATE_NOTE}>
          {config.scanName} · {estimate}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2 sm:space-y-3">
      {/* Header Row: Title on left, token / latency estimate on right. In a narrow pane (the 35% column
          at md widths) or with enlarged text the estimate wraps under the title instead of widening the canvas. */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
          <Layers className="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0 text-gray-500" />
          <label htmlFor={rangeId} className="text-xs font-medium text-slate-700 sm:text-sm">
            Context Scope
          </label>
          <span className="text-xs font-medium tabular-nums px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
            {value}%
          </span>
        </div>
        <span className="min-w-0 text-xs font-mono text-slate-500" data-testid="context-scope-estimate" title={LATENCY_ESTIMATE_NOTE}>
          {estimateParts.map((part, index) => (
            <React.Fragment key={part}>
              {index > 0 && ' '}
              <span className="inline-block">{index < estimateParts.length - 1 ? `${part}\u00a0·` : part}</span>
            </React.Fragment>
          ))}
        </span>
      </div>

      {/* Slider with Gradient Track */}
      <div className="space-y-1">
        <input
          id={rangeId}
          type="range"
          min={10}
          max={100}
          step={10}
          value={value}
          onChange={handleSliderChange}
          aria-valuetext={`${value}% (${config.label})`}
          className="context-slider w-full h-2 rounded-lg cursor-pointer"
        />
        {/* Enlarged text can make the three shortcuts wider than the pane; they wrap rather than run off its edge. */}
        <div className="flex flex-wrap justify-between gap-x-3 text-xs">
          <button
            type="button"
            aria-pressed={levelType === 'focused'}
            onClick={() => handleLabelClick(20)}
            className={`transition-colors text-left ${levelType === 'focused' ? 'text-teal-800 font-semibold' : 'text-slate-600 hover:text-teal-800'}`}
          >
            Focused
          </button>
          <button
            type="button"
            aria-pressed={levelType === 'expanded'}
            onClick={() => handleLabelClick(50)}
            className={`transition-colors text-center ${levelType === 'expanded' ? 'text-teal-800 font-semibold' : 'text-slate-600 hover:text-teal-800'}`}
          >
            Expanded
          </button>
          <button
            type="button"
            aria-pressed={levelType === 'fullscan'}
            onClick={() => handleLabelClick(90)}
            className={`transition-colors text-right ${levelType === 'fullscan' ? 'text-teal-800 font-semibold' : 'text-slate-600 hover:text-teal-800'}`}
          >
            Full Scan
          </button>
        </div>
      </div>

      {/* Scan descriptor and dynamic subtitle */}
      <div className="space-y-0.5">
        <p className="text-xs font-medium text-slate-700" data-testid="context-scope-descriptor">
          {config.scanName} <span className="font-normal text-slate-500">({analysisDetail})</span>
        </p>
        <p className="hidden sm:block text-xs text-slate-500">
          {config.subtitle}
        </p>
      </div>
    </div>
  );
};
