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
  onCredentialSetupChange: (value: CredentialSetup) => void;
  onConfigPathChange: (value: string) => void;
}

const AgentCredentialSetup: React.FC<AgentCredentialSetupProps> = ({
  isEditing,
  type,
  configPath,
  credentialSetup,
  configPathError,
  onCredentialSetupChange,
  onConfigPathChange,
}) => {
  const supportsLogin = isAgentLoginSupported(type);
  const options = credentialSetupOptions(type);

  return (
    <>
      {!isEditing && supportsLogin && (
        <div>
          <span className="block text-gray-700 mb-1.5 font-medium text-sm">Credentials</span>
          <div className={`grid gap-2 ${options.length > 2 ? 'sm:grid-cols-3' : 'grid-cols-2'}`} role="group" aria-label="Credential setup">
            {options.map(option => (
              <button
                key={option.value}
                type="button"
                aria-pressed={credentialSetup === option.value}
                onClick={() => onCredentialSetupChange(option.value)}
                className={`rounded-md border px-3 py-2 text-left text-sm font-medium transition-colors ${
                  credentialSetup === option.value
                    ? 'border-primary-500 bg-primary-50 text-primary-700'
                    : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
          {credentialSetup === 'login' && (
            <p className="mt-1.5 text-xs text-slate-600">
              Credentials are stored separately from your other accounts. After saving, ProPR opens the provider’s sign-in flow.
              {type === 'antigravity' && <> {ANTIGRAVITY_MANAGED_LOGIN_HINT}</>}
            </p>
          )}
          {credentialSetup === 'paste' && (
            <p className="mt-1.5 text-xs text-slate-600">
              ProPR stores this credential separately from your other accounts. No interactive sign-in is needed, and it
              works on every runner.
            </p>
          )}
        </div>
      )}

      {isEditing && supportsLogin && (
        <p className="rounded-md border border-cyan-200 bg-cyan-50 px-3 py-2 text-xs text-cyan-900" data-testid="agent-edit-login-hint">
          To sign in again or to another account, choose <strong>Log in</strong> in this agent&apos;s menu (⋯) on its card.
        </p>
      )}

      {(isEditing || !supportsLogin || credentialSetup === 'existing') && (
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
