import React, { useState } from 'react';
import { Eye, EyeOff, ExternalLink } from 'lucide-react';

interface MistralApiKeyFieldProps {
  value: string;
  onChange: (value: string) => void;
}

/** Mistral API key input shown for Vibe agents. */
const MistralApiKeyField: React.FC<MistralApiKeyFieldProps> = ({ value, onChange }) => {
  const [showApiKey, setShowApiKey] = useState(false);

  return (
    <div>
      <label className="block text-gray-700 mb-1.5 font-medium text-sm" htmlFor="mistralApiKey">
        Mistral API Key
      </label>
      <div className="relative">
        <input
          type={showApiKey ? 'text' : 'password'}
          id="mistralApiKey"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Enter your Mistral API key"
          className="w-full px-3 py-1.5 pr-10 bg-gray-50 text-gray-900 border border-gray-300 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-primary-500 font-mono text-sm"
          autoComplete="off"
        />
        <button
          type="button"
          onClick={() => setShowApiKey(!showApiKey)}
          className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
          title={showApiKey ? 'Hide API key' : 'Show API key'}
        >
          {showApiKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
      </div>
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
