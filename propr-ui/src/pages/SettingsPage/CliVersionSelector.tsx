import { RuntimeCapabilityNote } from '../../components/AgentExecutionRuntime';
import { formatDate } from '../../utils/dateFormat';
import React, { useId } from 'react';
import { CliVersionType } from '../../api/proprApi';
import { AgentType, AGENT_DEFAULTS } from '../../config/modelDefinitions';
import { AvailableVersionsResponse } from '../../api/agentVersionApi';

interface CliVersionSelectorProps {
  agentType: AgentType;
  cliVersionType: CliVersionType;
  restriction?: string;
  refusal?: string;
  pinnedVersion?: string;
  cliVersion?: string;
  cliVersionResolved?: string;
  versionData: AvailableVersionsResponse | null;
  versionLoading: boolean;
  onVersionTypeChange: (type: CliVersionType) => void;
  onVersionChange: (version: string) => void;
}

function CliVersionRestriction({ restriction, refusal, pinnedVersion }: Pick<CliVersionSelectorProps, 'restriction' | 'refusal' | 'pinnedVersion'>) {
  if (!restriction) return null;
  return <RuntimeCapabilityNote>{refusal ?? `${restriction}${pinnedVersion ? ` (${pinnedVersion})` : ''}.`}</RuntimeCapabilityNote>;
}

function CliVersionOverride({
  agentType, cliVersionType, cliVersion, cliVersionResolved, versionData, versionLoading, onVersionChange,
}: Omit<CliVersionSelectorProps, 'restriction' | 'refusal' | 'pinnedVersion' | 'onVersionTypeChange'>) {
  return (
    <>
      {cliVersionType === 'tag' && (
        <div>
          <select
            aria-label="npm tag"
            value={cliVersion || ''}
            onChange={(e) => onVersionChange(e.target.value)}
            className="w-full px-3 py-1.5 bg-gray-50 text-gray-900 border border-gray-300 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-primary-500 text-sm"
            disabled={versionLoading}
          >
            <option value="">Select a tag...</option>
            {versionData?.availableTags.map(tag => (
              <option key={tag.tag} value={tag.tag}>
                {tag.tag} ({tag.version})
              </option>
            ))}
          </select>
          {versionLoading && <p className="text-xs text-gray-500 mt-1">Loading tags...</p>}
        </div>
      )}

      {cliVersionType === 'specific' && (
        <div>
          <select
            aria-label="Published version"
            value={cliVersion || ''}
            onChange={(e) => onVersionChange(e.target.value)}
            className="w-full px-3 py-1.5 bg-gray-50 text-gray-900 border border-gray-300 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-primary-500 text-sm"
            disabled={versionLoading}
          >
            <option value="">Select a version...</option>
            {versionData?.recentVersions.map(v => (
              <option key={v.version} value={v.version}>
                {v.version} ({formatDate(v.publishedAt)})
              </option>
            ))}
          </select>
          {versionLoading && <p className="text-xs text-gray-500 mt-1">Loading versions...</p>}
        </div>
      )}

      {cliVersionType === 'custom' && (
        <div>
          <input
            type="text"
            aria-label="Custom CLI version"
            value={cliVersion || ''}
            onChange={(e) => onVersionChange(e.target.value)}
            placeholder="e.g., 2.1.77"
            className="w-full px-3 py-1.5 bg-gray-50 text-gray-900 border border-gray-300 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-primary-500 font-mono text-sm"
          />
          <p className="mt-1 text-xs text-gray-500">
            Enter a specific semver version.{' '}
            <a
              href={`https://www.npmjs.com/package/${AGENT_DEFAULTS[agentType].npmPackage}?activeTab=versions`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary-600 hover:text-primary-800 underline"
            >
              View all versions on npm
            </a>
          </p>
        </div>
      )}

      {cliVersionResolved && cliVersionType !== 'default' && (
        <p className="mt-1.5 text-xs text-green-600">
          Resolved: <code className="bg-green-50 px-1.5 py-0.5 rounded">{cliVersionResolved}</code>
        </p>
      )}
    </>
  );
}

const CliVersionSelector: React.FC<CliVersionSelectorProps> = ({
  agentType, cliVersionType, cliVersion, cliVersionResolved, restriction, refusal, pinnedVersion,
  versionData, versionLoading, onVersionTypeChange, onVersionChange
}) => {
  const selectorId = useId();
  const version = pinnedVersion || (restriction ? undefined : AGENT_DEFAULTS[agentType].defaultCliVersion);
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={selectorId} className="block text-gray-700 font-medium text-sm">CLI Version</label>
      <select
        id={selectorId}
        value={restriction ? 'default' : cliVersionType}
        disabled={!!restriction}
        onChange={event => onVersionTypeChange(event.target.value as CliVersionType)}
        className="w-full rounded-md border border-gray-300 bg-gray-50 px-3 py-1.5 text-sm text-gray-900 focus:border-primary-500 focus:ring-2 focus:ring-primary-500 disabled:opacity-70"
      >
        <option value="default">{version ? `Default (${version})` : 'Runtime-provided version'}</option>
        <option value="tag">npm tag…</option>
        <option value="specific">Published version…</option>
        <option value="custom">Other version…</option>
      </select>

      <CliVersionRestriction restriction={restriction} refusal={refusal} pinnedVersion={pinnedVersion} />

      {restriction && cliVersionType !== 'default' && (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-slate-600">
          <span>
            Configured override: <code className="break-all font-mono">{cliVersion || (cliVersionType === 'tag' ? 'npm tag' : 'custom version')}</code>
          </span>
          <button
            type="button"
            onClick={() => onVersionTypeChange('default')}
            className="rounded font-medium text-primary-700 underline underline-offset-2 focus:ring-1 focus:ring-primary-500"
          >
            Use runtime default
          </button>
        </div>
      )}

      {!restriction && (
        <CliVersionOverride {...{
          agentType, cliVersionType, cliVersion, cliVersionResolved, versionData, versionLoading, onVersionChange,
        }} />
      )}
    </div>
  );
};

export default CliVersionSelector;
