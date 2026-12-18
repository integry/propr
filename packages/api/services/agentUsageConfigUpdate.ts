import * as configManager from '@propr/core';
import type { AgentConfig } from '@propr/core';

export function publishUsageAccountConfigChanged(before: AgentConfig[], after: AgentConfig[]): void {
  if (!configManager.usageAccountConfigurationChanged?.(before, after)) return;
  try {
    void configManager.getEventPublisher().publishUsageUpdate({ accountChanged: true }).catch(() => undefined);
  } catch { /* The configuration already committed. */ }
}
