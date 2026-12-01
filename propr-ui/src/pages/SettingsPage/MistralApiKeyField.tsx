import React from 'react';
import { ExternalLink } from 'lucide-react';
import SecretInput from './SecretInput';

interface MistralApiKeyFieldProps {
  value: string;
  onChange: (value: string) => void;
}

/** Mistral API key input shown for Vibe agents. */
const MistralApiKeyField: React.FC<MistralApiKeyFieldProps> = ({ value, onChange }) => {
  return (
    <div>
      <label className="block text-gray-700 mb-1.5 font-medium text-sm" htmlFor="mistralApiKey">
        Mistral API Key
      </label>
      <SecretInput
        id="mistralApiKey"
        label="API key"
        value={value}
        onChange={onChange}
        placeholder="Enter your Mistral API key"
        className="px-3 py-1.5 bg-gray-50 text-gray-900 border border-gray-300 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-primary-500 font-mono text-sm"
      />
      <p className="mt-1 text-xs text-gray-500 flex items-center gap-1">
        Get your API key from
        <a
          href="https://chat.mistral.ai/code/extensions"
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary-600 hover:text-primary-700 inline-flex items-center gap-0.5"
        >
          Mistral AI <ExternalLink className="w-3 h-3" />
        </a>
      </p>
    </div>
  );
};

export default MistralApiKeyField;
