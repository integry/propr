import React from 'react';
import { Bot } from 'lucide-react';

interface ProviderLogoProps {
  provider?: string;
  /** Prefer the catalog agent type over model identity and an arbitrary alias. */
  agentType?: string;
  modelId?: string | null;
  className?: string;
}

function DotLogo({ className }: { className: string }) {
  return (
    <svg data-testid="dot-provider-logo" className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M7.4 19.8a5.6 5.6 0 0 1-3.1-10.3 4.5 4.5 0 0 1 4.9-4A4.4 4.4 0 0 1 16 6.7a4.8 4.8 0 0 1 4.7 4.3 4.6 4.6 0 0 1-2.8 8.6c-3.2.7-6.7.7-10.5.2Z" fill="#cbc6dc" stroke="#9691a9" strokeWidth=".8" />
      <path d="M5.2 14.8c1.8 3.8 11.6 4.5 15.4 1.6-.6 2-1.6 2.8-3.8 3.1-3.7.5-6.7.4-9.6-.3-1.4-.3-2.6-1.7-2-4.4Z" fill="#a8a2bb" opacity=".48" />
      <path d="M5.5 10.1a5.2 5.2 0 0 1 4.4-3c1-.9 2.8-1.1 3.9-.3" fill="none" stroke="#f5f2fb" strokeWidth="1.25" strokeLinecap="round" />
      <ellipse cx="9.3" cy="12.25" rx="1.08" ry="1.55" fill="#3c354f" />
      <ellipse cx="14.8" cy="12.25" rx="1.08" ry="1.55" fill="#3c354f" />
    </svg>
  );
}

function usesDotLogo(provider: string, modelId?: string | null, agentType?: string) {
  if (agentType) return agentType === 'dot';
  if (modelId) return modelId.toLowerCase().startsWith('dot-');
  return provider === 'dot' || provider.startsWith('dot-gpt-');
}

export const ProviderLogo: React.FC<ProviderLogoProps> = ({ provider, modelId, agentType, className = "w-4 h-4" }) => {
  const normalized = provider?.toLowerCase() || '';
  if (usesDotLogo(normalized, modelId, agentType)) return <DotLogo className={className} />;

  if (/^grok(?:-|$)/.test(normalized)) {
    // Grok Icon
    return (
      <svg className={className} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" xmlns="http://www.w3.org/2000/svg" aria-label="Grok">
        <path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815" />
      </svg>
    );
  }

  // Pi agent type or alias (`pi`, `pi-work`). Pi model ids
  // (`pi-anthropic/...`) fall through to their model provider's logo.
  if (/^pi(?:-[^/]*)?$/.test(normalized)) {
    // Pi Icon (π glyph)
    return (
      <svg className={className} viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-label="Pi">
        <path d="M3 5.5A1.5 1.5 0 0 1 4.5 4h15a1.5 1.5 0 0 1 0 3H16v9.25c0 .69.56 1.25 1.25 1.25H19a1.5 1.5 0 0 1 0 3h-1.75A4.25 4.25 0 0 1 13 16.25V7h-3v5.6c0 3.3-1.2 6-3.42 7.9a1.5 1.5 0 1 1-1.95-2.28C6.24 16.84 7 14.98 7 12.6V7H4.5A1.5 1.5 0 0 1 3 5.5Z" />
      </svg>
    );
  }

  if (normalized.includes('claude') || normalized.includes('anthropic')) {
    // Claude Icon
    return (
      <svg className={className} viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
        <path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" />
      </svg>
    );
  }

  if (normalized.includes('antigravity')) {
    // Antigravity Icon (greyscale silhouette)
    return (
      <svg className={className} viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
        <path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z" />
      </svg>
    );
  }

  if (normalized.includes('gemini') || normalized.includes('google')) {
    // Gemini Icon
    return (
      <svg className={className} viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
        <path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" />
      </svg>
    );
  }

  if (normalized.includes('opencode')) {
    // OpenCode Icon
    return (
      <svg className={className} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" xmlns="http://www.w3.org/2000/svg">
        <path d="M16 6H8v12h8V6zm4 16H4V2h16v20z" />
      </svg>
    );
  }

  if (normalized.includes('codex') || normalized.includes('openai') || normalized.includes('gpt')) {
    // OpenAI Icon
    return (
      <svg className={className} viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
        <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" />
      </svg>
    );
  }

  if (normalized.includes('vibe') || normalized.includes('mistral') || normalized.startsWith('devstral') || normalized.startsWith('zai-glm-')) {
    // Mistral Vibe Icon (official logo)
    return (
      <svg className={className} viewBox="0 0 49 34" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
        <path d="M13.8133 0H6.90643V6.21621H13.8133V0Z" />
        <path d="M41.4411 0H34.5342V6.21621H41.4411V0Z" />
        <path d="M27.6272 20.7207H20.7203V26.9369H27.6272V20.7207Z" />
        <path d="M13.8133 20.7207H6.90643V26.9369H13.8133V20.7207Z" />
        <path d="M41.4411 20.7207H34.5342V26.9369H41.4411V20.7207Z" />
        <path d="M20.7202 6.90698H6.90643V13.1232H20.7202V6.90698Z" />
        <path d="M20.7208 27.6277H0V33.8439H20.7208V27.6277Z" />
        <path d="M48.3483 27.6277H27.6275V33.8439H48.3483V27.6277Z" />
        <path d="M41.4411 13.814H6.90643V20.0302H41.4411V13.814Z" />
        <path d="M41.4413 6.90698H27.6275V13.1232H41.4413V6.90698Z" />
      </svg>
    );
  }

  // Fallback
  return <Bot className={className} />;
};
