import type { Redis } from 'ioredis';
import { agentIntakePausedMessage, agentIntakeSkipMessage, readAgentIntakeSkipBlocker, readAgentIntakeSkips } from '@propr/core';

export interface DashboardAgentIntake {
  message: string;
  skipped: string[];
}

export async function readDashboardAgentIntake(redis: Redis, repository: string): Promise<DashboardAgentIntake | undefined> {
  // Startup is not a pause: deliveries are queued until the worker is ready.
  const blocker = await readAgentIntakeSkipBlocker(redis);
  if (!blocker) return;
  const records = (await Promise.all([
    readAgentIntakeSkips(redis, 'issue', 100),
    readAgentIntakeSkips(redis, 'pr', 100),
  ])).flat();
  const skipped = records
    .filter(({ skip }) => repository === 'all' || skip.repository === repository.toLowerCase())
    .map(({ skip }) => agentIntakeSkipMessage(skip));
  return { message: agentIntakePausedMessage(blocker), skipped: [...new Set(skipped)].slice(0, 3) };
}
