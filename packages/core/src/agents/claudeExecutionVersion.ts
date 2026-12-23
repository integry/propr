import { claude56MinimumVersion, configuredClaudeCliVersion, meetsClaudeCliMinimum } from '@propr/shared';
import { verifiedLocalCliVersion } from './localCatalogImage.js';
import type { AgentConfig } from './types.js';

/** Reject a known-incompatible 5.6 selection; only an inspected execution image is evidence for its larger window. */
export async function verifiedClaudeExecutionVersion(config: AgentConfig, model?: string): Promise<string | undefined> {
    const minimum = claude56MinimumVersion(model);
    if (!minimum) return;
    const requireMinimum = (version: string | undefined) => {
        if (meetsClaudeCliMinimum(version, minimum) === false) {
            throw new Error(`Claude Opus and Sonnet 5.6 require Claude Code ${minimum} or newer; this agent is configured for or running ${version}. Upgrade its CLI/image or select a 5.5 model.`);
        }
    };
    // A saved explicit choice remains intact, including after a downgrade, but
    // never launch it on a known-incompatible pin or an older active image.
    requireMinimum(configuredClaudeCliVersion(config));
    const active = await verifiedLocalCliVersion(config);
    requireMinimum(active);
    return active;
}
