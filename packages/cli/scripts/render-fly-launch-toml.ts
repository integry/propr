/**
 * Writes the fly.toml files a Fly dashboard launch reads (#3827) from the
 * builders `propr deploy fly` uses. Run from the repository root:
 *   npx tsx packages/cli/scripts/render-fly-launch-toml.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FLY_LAUNCH_CONFIG_PATHS, renderFlyLaunchToml } from '../src/commands/deploy/flyLaunchToml.ts';

const root = new URL('../../../', import.meta.url);
for (const path of FLY_LAUNCH_CONFIG_PATHS) {
  const target = fileURLToPath(new URL(path, root));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, renderFlyLaunchToml(path));
  console.log(`Wrote ${target}`);
}
