export const CONFIG_EVENT_CHANNEL = 'system:config:events';

interface RedisSubscriber {
  on(event: 'error', listener: (error: Error) => void): unknown;
  connect(): Promise<unknown>;
  subscribe(channel: string, listener: (message: string) => void): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  quit(): Promise<unknown>;
}

interface DuplicableRedisClient {
  duplicate(): RedisSubscriber;
}

interface SubscriptionLogger {
  error(message: string, error: unknown): void;
}

export interface ConfigReloadSubscription {
  reload(): Promise<void>;
  close(): Promise<void>;
}

const RELOADABLE_SUBTYPES = [
  'settings_update',
  'repos_update',
  'mcp_settings_update',
  'followup_keywords_update',
  'primary_processing_labels_update',
  'ai_primary_tag_update',
  'agent_runtime_update',
];

function parseConfigUpdateSubtype(message: string): string | undefined {
  const event = JSON.parse(message) as { type?: unknown; subtype?: unknown };
  return event.type === 'config_update' && typeof event.subtype === 'string'
    ? event.subtype
    : undefined;
}

/**
 * Keep the API's in-memory settings and monitored repositories synchronized
 * with persisted configuration. Reloads are serialized so a slower earlier
 * read cannot overwrite the result of a later notification.
 */
export async function startConfigReloadSubscription(
  redisClient: DuplicableRedisClient,
  reloadConfig: (subtype?: string) => Promise<void>,
  logger: SubscriptionLogger = console,
  onConfigUpdate?: (subtype: string) => void,
): Promise<ConfigReloadSubscription> {
  const subscriber = redisClient.duplicate();
  let closed = false;
  let reloadQueue = Promise.resolve();
  const enqueueReload = (subtype?: string): Promise<void> => {
    reloadQueue = reloadQueue
      .then(() => reloadConfig(subtype))
      .catch(error => logger.error('Failed to reload API settings:', error));
    return reloadQueue;
  };

  subscriber.on('error', error => {
    logger.error('API config reload subscriber error:', error);
  });
  try {
    await subscriber.connect();
    await subscriber.subscribe(CONFIG_EVENT_CHANNEL, message => {
      if (closed) return;
      let subtype: string | undefined;
      try {
        subtype = parseConfigUpdateSubtype(message);
      } catch (error) {
        logger.error('Failed to parse API config update event:', error);
        return;
      }
      if (!subtype) return;
      onConfigUpdate?.(subtype);
      if (!RELOADABLE_SUBTYPES.includes(subtype)) return;
      void enqueueReload(subtype);
    });
  } catch (error) {
    await subscriber.quit().catch(() => undefined);
    throw error;
  }

  return {
    reload: enqueueReload,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await subscriber.unsubscribe(CONFIG_EVENT_CHANNEL);
        await reloadQueue;
      } finally {
        await subscriber.quit();
      }
    },
  };
}
