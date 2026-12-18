import { dirname, join, resolve } from 'node:path';

// The existing SQLite data mount is durable in native, launcher and Compose runs.
// Do not import the DB connection: resolving paths must not open/migrate a database.
export function instanceDataDirectory(environment: NodeJS.ProcessEnv, feature: string): string {
  if (environment.DB_FILENAME === ':memory:' || environment.DB_FILENAME?.startsWith('file:')) {
    throw new Error(`${feature} requires a durable data directory`);
  }
  return environment.DB_FILENAME
    ? dirname(resolve(environment.DB_FILENAME))
    : environment.DATA_DIR ?? join(process.cwd(), 'data');
}
