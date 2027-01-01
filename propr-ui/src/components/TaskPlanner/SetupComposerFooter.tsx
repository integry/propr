import React from 'react';
import { Download, Loader2 } from 'lucide-react';
import type { Granularity } from '../../api/proprApi';
import { GranularityPills } from './ComposerControls';

interface GenerateActionProps {
  onGenerate?: () => void;
  generateDisabled: boolean;
  generateLabel: React.ReactNode;
  generateTitle?: string;
}

interface SetupComposerFooterProps extends GenerateActionProps {
  /** Phone layout: one edge-to-edge settings list with a row per control; Generate lives in MobileGenerateDock. */
  stacked: boolean;
  importing?: boolean;
  /** Extra stacked-group rows (scope, context repos, cost) that the desktop shows in the context pane instead. */
  extraSettingsRows?: React.ReactNode[];
  granularity: Granularity;
  onGranularityChange: (granularity: Granularity) => void;
  modelSelector: React.ReactNode;
  peerReview: React.ReactNode;
  onExport: () => void;
  isExporting: boolean;
  exportDisabled: boolean;
}

/** A labelled row puts its control on the right; an unlabelled row lays out its own label and control. */
const SettingsRow: React.FC<{ label?: string; children: React.ReactNode }> = ({ label, children }) => (
  label ? (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3">
      <span className="flex-shrink-0 text-xs text-slate-500">{label}</span>
      <div className="flex min-w-0 justify-end">{children}</div>
    </div>
  ) : (
    <div className="min-w-0 px-4 py-3">{children}</div>
  )
);

const GenerateAction: React.FC<GenerateActionProps & { fullWidth?: boolean }> = ({ onGenerate, generateDisabled, generateLabel, generateTitle, fullWidth = false }) => (
  <button
    onClick={onGenerate}
    disabled={generateDisabled}
    title={generateTitle}
    className={`flex max-w-full items-center justify-center gap-1.5 text-center text-white font-medium bg-[rgb(29,138,138)] hover:bg-[rgb(24,118,118)] disabled:bg-gray-300 disabled:cursor-not-allowed transition-colors ${fullWidth ? 'w-full min-h-11 px-4 py-2 text-sm rounded-lg' : 'min-w-0 px-3 py-1.5 text-xs rounded-md'}`}
  >
    {generateLabel}
  </button>
);

/**
 * The phone's Generate button, docked under the scrolling form (and so just above the bottom
 * navigation) to stay in the thumb zone however far the settings scroll.
 */
export const MobileGenerateDock: React.FC<GenerateActionProps> = (props) => (
  <div data-testid="mobile-generate-dock" className="flex-shrink-0 border-t border-slate-200 bg-white/95 p-3 backdrop-blur">
    <GenerateAction {...props} fullWidth />
  </div>
);

/**
 * Plan shape, model and Generate. Desktop docks them in one row on the prompt box; on a phone they
 * join the scope slider and context repos as full-width rows of one hairline-divided list under the
 * prompt, and Generate moves to MobileGenerateDock.
 */
export const SetupComposerFooter: React.FC<SetupComposerFooterProps> = ({
  stacked, importing, extraSettingsRows = [], granularity, onGranularityChange, modelSelector, peerReview, onExport, isExporting, exportDisabled, ...generate
}) => {
  if (stacked) {
    return (
      <div data-testid="setup-settings-group" className="divide-y divide-slate-100 border-b border-slate-100 bg-white">
        {!importing && <SettingsRow label="Break into">
          <GranularityPills value={granularity} onChange={onGranularityChange} hideEstimate compact />
        </SettingsRow>}
        <div>
          <SettingsRow label="Model">
            <div className="flex w-56 min-w-0 max-w-full">{modelSelector}</div>
          </SettingsRow>
          <div className="flex flex-col gap-2 px-4 pb-3">{peerReview}</div>
        </div>
        {extraSettingsRows.filter(Boolean).map((row, index) => (
          <SettingsRow key={index}>{row}</SettingsRow>
        ))}
      </div>
    );
  }

  // The prompt box is the narrow 65% column at md widths, and enlarged text widens every control, so the three groups
  // wrap onto further lines rather than squeezing the model name to nothing or running Generate past the pane.
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
      {!importing && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <span className="text-xs text-gray-500 whitespace-nowrap">Break plan:</span>
        <GranularityPills value={granularity} onChange={onGranularityChange} hideEstimate compact />
      </div>}
      {modelSelector}
      <div className="ml-auto flex min-w-0 max-w-full items-center gap-1 sm:gap-2">
        {!importing && <button
          onClick={onExport}
          disabled={exportDisabled}
          className="hidden md:flex items-center p-1.5 text-gray-500 hover:text-gray-700 hover:bg-white rounded-md disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          title="Export context as XML"
          aria-label="Export Context"
        >
          {isExporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
        </button>}
        <GenerateAction {...generate} />
      </div>
      <div className="flex w-full min-w-0 flex-wrap gap-2 sm:gap-3">{peerReview}</div>
    </div>
  );
};

export default SetupComposerFooter;
