import { PLUGIN_DESTINATION_LIMITS, validPluginDestinationLimit, type PluginDestinationLimitKey } from '@propr/shared';
import { ConfigRouteError } from './configHelpers.js';

export function validatePluginDestinationLimits(settings: Record<string, unknown>) {
  for (const key of Object.keys(PLUGIN_DESTINATION_LIMITS) as PluginDestinationLimitKey[]) {
    if (Object.hasOwn(settings, key) && !validPluginDestinationLimit(key, settings[key])) {
      throw new ConfigRouteError(400, { error: `${key} must be a whole number between 1 and ${PLUGIN_DESTINATION_LIMITS[key].max}` });
    }
  }
}
