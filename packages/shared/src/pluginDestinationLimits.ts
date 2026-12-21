// Admission limits are operator policy, not storage or dispatch truncation thresholds.
export const PLUGIN_DESTINATION_LIMITS = {
  plugin_outbound_endpoint_limit: { default: 8, max: 16 },
  plugin_chat_destination_limit: { default: 25, max: 64 },
} as const;
export type PluginDestinationLimitKey = keyof typeof PLUGIN_DESTINATION_LIMITS;
export function validPluginDestinationLimit(key: PluginDestinationLimitKey, value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= PLUGIN_DESTINATION_LIMITS[key].max;
}
