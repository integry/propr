import React from 'react';
import { ANTIGRAVITY_EXISTING_LOGIN_HINT, ANTIGRAVITY_MANAGED_LOGIN_HINT, isAgentLoginSupported } from '@propr/shared';
import {
  AGENT_DEFAULTS,
  type AgentType,
} from '../../config/modelDefinitions';
import { credentialSetupOptions, type CredentialSetup } from './agentCredentialSetupUtils';
import InlineCodeText from './InlineCodeText';

interface AgentCredentialSetupProps {
  isEditing: boolean;
  type: AgentType;
  configPath: string;
  credentialSetup: CredentialSetup;
  configPathError?: string;
  existingConfigRefusal?: string;
  onCredentialSetupChange: (value: CredentialSetup) => void;
  onConfigPathChange: (value: string) => void;
}

function setupVisibility(isEditing: boolean, supportsLogin: boolean, setup: CredentialSetup) {
  return { showOptions: !isEditing && supportsLogin, showLoginRepair: isEditing && supportsLogin && setup === 'login',
    showConfigPath: !supportsLogin || setup === 'existing' };
}

function ExistingConfigHelp({ isEditing, type, configPath, existingConfigRefusal, onCredentialSetupChange }: AgentCredentialSetupProps) {
  if ((!isEditing && type !== 'vibe') || configPath.trim() !== AGENT_DEFAULTS[type].configPath || !existingConfigRefusal) return null;
  return <div className="mt-1 space-y-1 text-xs text-slate-600">
    <p>{existingConfigRefusal}</p>
    {isAgentLoginSupported(type) && <button type="button" className="font-medium text-primary-700 underline"
      onClick={() => onCredentialSetupChange('login')}>Use managed login</button>}
  </div>;
}

const AgentCredentialSetup: React.FC<AgentCredentialSetupProps> = (props) => {
  const {
    isEditing, type, configPath, credentialSetup, configPathError, existingConfigRefusal,
    onCredentialSetupChange, onConfigPathChange,
  } = props;
  const supportsLogin = isAgentLoginSupported(type);
  const options = credentialSetupOptions(type);
  const refusalId = React.useId();
  const { showOptions, showLoginRepair, showConfigPath } = setupVisibility(isEditing, supportsLogin, credentialSetup);

  return (
    <>
      {showOptions && (
        <div>
          <span className="block text-gray-700 mb-1.5 font-medium text-sm">Credentials</span>
          <div className={`grid gap-2 ${options.length > 2 ? 'sm:grid-cols-3' : 'grid-cols-2'}`} role="group" aria-label="Credential setup">
            {options.map(option => (
              <button
                key={option.value}
                type="button"
                aria-pressed={credentialSetup === option.value}
                disabled={option.value === 'existing' && !!existingConfigRefusal}
                aria-describedby={option.value === 'existing' && existingConfigRefusal ? refusalId : undefined}
                onClick={() => onCredentialSetupChange(option.value)}
                className={`rounded-md border px-3 py-2 text-left text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  credentialSetup === option.value
                    ? 'border-primary-500 bg-primary-50 text-primary-700'
                    : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
          {existingConfigRefusal && <p id={refusalId} className="mt-1.5 text-xs text-slate-600">{existingConfigRefusal}</p>}
          {credentialSetup === 'login' && (
            <p className="mt-1.5 text-xs text-slate-600">
              Credentials are stored separately from your other accounts. After saving, ProPR opens the provider’s sign-in flow.
              {type === 'antigravity' && <> {ANTIGRAVITY_MANAGED_LOGIN_HINT}</>}
            </p>
          )}
          {credentialSetup === 'paste' && (
            <p className="mt-1.5 text-xs text-slate-600">
              ProPR stores this credential separately from your other accounts. No interactive sign-in is needed.
            </p>
          )}
        </div>
      )}

      {showLoginRepair && (
        <p className="text-xs text-slate-600">Save to open sign-in for this agent’s separate ProPR-managed config.</p>
      )}
      {showConfigPath && (
        <div>
          <label className="block text-gray-700 mb-1.5 font-medium text-sm" htmlFor="configPath">
            Config path
          </label>
          <input
            type="text"
            id="configPath"
            value={configPath}
            onChange={event => onConfigPathChange(event.target.value)}
            placeholder={AGENT_DEFAULTS[type].configPath}
            className={`w-full px-3 py-1.5 bg-gray-50 text-gray-900 border rounded-md focus:ring-2 focus:ring-primary-500 focus:border-primary-500 font-mono text-sm ${
              configPathError ? 'border-red-500' : 'border-gray-300'
            }`}
          />
          {configPathError && <p className="mt-1 text-xs text-red-600">{configPathError}</p>}
          <ExistingConfigHelp {...props} />
          {!isEditing && credentialSetup === 'existing' && (
            <p className="mt-1 text-xs text-gray-500">
              {type === 'pi'
                ? 'ProPR reads auth.json and settings from this directory and writes refreshed logins back to it.'
                : 'ProPR reads and updates the login files in this directory.'}
            </p>
          )}
          {credentialSetup === 'existing' && type === 'antigravity' && (
            <p className="mt-1 text-xs text-amber-800" data-testid="antigravity-keyring-hint">
              <InlineCodeText text={ANTIGRAVITY_EXISTING_LOGIN_HINT} />
            </p>
          )}
        </div>
      )}
    </>
  );
};

export default AgentCredentialSetup;
