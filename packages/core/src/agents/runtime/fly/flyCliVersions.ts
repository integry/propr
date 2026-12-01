import type { AgentConfig } from '../../types.js';

export function flyCliVersionRefusal(config?: Pick<AgentConfig, 'cliVersionType'> | null): string | undefined {
    if (config?.cliVersionType && config.cliVersionType !== 'default') return 'Fly Machines uses the CLI version in PROPR_FLY_IMAGE';
}
