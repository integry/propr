/**
 * Configuration functions for GitHub issue job.
 */

import { Redis } from 'ioredis';
import { loadPrimaryProcessingLabels, getDefaultModel } from '@propr/core';
export { getPrLabel } from '../prLabel.js';

export const redisClient = new Redis({
  host: process.env.REDIS_HOST || '127.0.0.1',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});

export const DEFAULT_MODEL_NAME: string | null = getDefaultModel() || null;

export { loadPrimaryProcessingLabels as getPrimaryProcessingLabels };
