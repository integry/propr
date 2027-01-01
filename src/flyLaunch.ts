/**
 * Entry of a Fly dashboard launch ("Launch an App → From GitHub", #3827),
 * started by scripts/fly-launch-entrypoint.sh as the committed fly.toml says.
 * `propr deploy fly` Machines run `node dist/src/allInOne.js` directly and
 * never reach this file, so they boot exactly as before.
 *
 * On every boot, before anything opens SQLite or Redis:
 *   1. Secrets `propr deploy fly` would generate are taken from the
 *      environment (Fly secrets win), else from the volume, else generated
 *      once and stored there with mode 0600 (flyLaunch/bootSecrets.ts).
 *   2. While the instance is unconfigured, the first-visit setup wizard runs
 *      on the API port, bound to a one-time setup code printed to the logs
 *      and reprinted every minute until claimed (flyLaunch/setupWizard.ts,
 *      flyLaunch/setupCodeAnnouncer.ts).
 *   3. What the wizard saved, and the env `propr deploy fly` derives from the
 *      app name, fill the variables the environment leaves unset.
 *   4. The control plane starts in this process (allInOne.ts); migrations run
 *      there, as on every other deploy, then the repositories selected in
 *      the wizard are registered before the API or event intake starts.
 *
 * Only names are logged, never secret values. The setup code is the one
 * value printed on purpose: reading it from the logs proves Fly access.
 * On Hosted Lite, PROPR_FLY_SETUP_CODE_SHA256 replaces the printed code
 * (flyLaunch/setupAccess.ts).
 */
import { existsSync } from 'node:fs';
import { FLY_LAUNCH_ENV } from '@propr/shared';
import { createFlySetupSession, type FlySetupSession } from '../packages/api/flySetupSession.js';
import { ensureBootSecrets, flyLaunchEnablesMcp } from './flyLaunch/bootSecrets.js';
import { applyLaunchEnv, launchPublicUrl, readLaunchConfig, setupRequired, writeLaunchConfig } from './flyLaunch/launchConfig.js';
import { createLaunchStore, launchStoreDir } from './flyLaunch/launchStore.js';
import { createSetupAccess, issuedSetupCodeDigest } from './flyLaunch/setupAccess.js';
import { announceIssuedSetupCode, announceSetupCode, reportClaims } from './flyLaunch/setupCodeAnnouncer.js';
import { runSetupWizard } from './flyLaunch/setupWizard.js';

const log = (message: string): void => console.log(message);

export async function prepareFlyLaunch(env: NodeJS.ProcessEnv = process.env, dashboardSession?: FlySetupSession): Promise<() => Promise<void>> {
    const startEnv = { ...env };
    const store = createLaunchStore(launchStoreDir(env));
    // Decided before the MCP defaults are applied: an operator MCP setting turns them off.
    const mcp = flyLaunchEnablesMcp(startEnv);
    const secrets = ensureBootSecrets(env, store);
    log(`fly-launch: secrets from Fly: [${secrets.fromEnvironment.join(', ')}], from the volume: [${secrets.fromVolume.join(', ')}], generated now: [${secrets.generated.join(', ')}]`);

    let config = readLaunchConfig(store);
    if (setupRequired(config, startEnv)) {
        const publicUrl = launchPublicUrl(env);
        // Hosted Lite: ProPR hosting issued the code and shows it only to the owner.
        const issuedCodeSha256 = issuedSetupCodeDigest(env);
        const access = createSetupAccess(store, issuedCodeSha256 ? { issuedCodeSha256 } : {});
        // Otherwise reprinted every minute until claimed, so it stays near the end of Fly's Live Logs.
        const announcer = issuedCodeSha256
            ? announceIssuedSetupCode({ access, publicUrl, log })
            : announceSetupCode({ access, publicUrl, log });
        try {
            config = await runSetupWizard({
                // A claim stops the reprints at once and is reported a single time.
                store, access: reportClaims(access, announcer), publicUrl, dashboardSession,
                ...(issuedCodeSha256 ? { issuedSetupCode: true } : {}),
                controlPlaneApp: env.FLY_APP_NAME?.trim(),
                hostedGates: { proof: env.PROPR_FLY_CONNECT_ORIGIN_PROOF, enroll: env.PROPR_FLY_CONNECT_ENROLLMENT,
                    signIn: env.PROPR_FLY_CONNECT_SIGN_IN, connectUrl: env.PROPR_CONNECT_URL, installation: env.GH_INSTALLATION_ID,
                    apiUrl: env.API_PUBLIC_URL, frontendUrl: env.FRONTEND_URL, callbackUrl: env.GH_OAUTH_CALLBACK_URL, cookieDomain: env.COOKIE_DOMAIN,
                    authMode: env.GH_AUTH_MODE, browserMode: env.PROPR_WEB_AUTH_MODE, registration: env.PROPR_FLY_CONNECT_REGISTRATION },
                // As the control plane will see them: a Fly secret wins over the derived PROPR_INSTANCE_ID.
                ...(env.PROPR_INSTANCE_ID?.trim() ? { instanceId: env.PROPR_INSTANCE_ID.trim() } : {}),
                ...(env.DATA_DIR?.trim() ? { dataDir: env.DATA_DIR.trim() } : {}),
                // A Fly secret PROPR_GH_RELAY_URL wins on boot, so the relay token must come from that relay.
                ...(env.PROPR_GH_RELAY_URL?.trim() ? { relayUrl: env.PROPR_GH_RELAY_URL.trim() } : {}),
                // The App behind that relay, for enrollment and administrator device sign-in.
                ...(env.PROPR_GH_DEVICE_CLIENT_ID?.trim() ? { deviceClientId: env.PROPR_GH_DEVICE_CLIENT_ID.trim() } : {}),
                host: env.DASHBOARD_API_HOST?.trim() || '::',
                port: Number(env.DASHBOARD_API_PORT || 4000),
            });
        } finally {
            announcer.stop();
        }
    }
    const applied = applyLaunchEnv(env, store, config, { mcp, keyExists: existsSync });
    // A Fly secret can replace the installation or relay the wizard verified.
    if (['GH_INSTALLATION_ID', 'PROPR_GH_RELAY_TOKEN', 'PROPR_GH_RELAY_URL', 'GH_AUTH_MODE', 'PROPR_WEB_AUTH_MODE', 'PROPR_FLY_CONNECT_REGISTRATION']
        .some(key => applied.overridden.includes(key) && env[key] !== config.env[key])) dashboardSession?.clear();
    log(`fly-launch: setup values applied: [${applied.applied.join(', ')}]${applied.overridden.length ? `, overridden by Fly secrets: [${applied.overridden.join(', ')}]` : ''}`);

    // Finish is durable before startup. Retry this import after a failed boot,
    // and honor any later changes to the list through the Repositories page.
    return async () => {
        if (!config.completedAt || config.repositoriesRegistered) return;
        if (config.selectedRepositories !== undefined) {
            const { loadMonitoredReposStrict, saveMonitoredRepos } = await import('@propr/core');
            const { normalizeRepoConfig } = await import('../packages/api/routes/configRepoValidation.js');
            const { appendMissingRepos } = await import('../packages/api/routes/configRoutesRepos.js');
            const candidates = config.selectedRepositories.map(name => {
                const result = normalizeRepoConfig({ name, enabled: true });
                if (!result.ok) throw new Error(result.error);
                return result.value;
            });
            const previous = await loadMonitoredReposStrict();
            const repos = appendMissingRepos(previous, candidates);
            if (repos !== previous || repos.length === 0) await saveMonitoredRepos(repos);
        }
        writeLaunchConfig(store, { ...config, repositoriesRegistered: true });
    };
}

if (import.meta.url === `file://${process.argv[1]}`) {
    if (process.env[FLY_LAUNCH_ENV] !== '1') {
        console.error(`fly-launch: ${FLY_LAUNCH_ENV}=1 is not set; this entry is for a Fly dashboard launch (fly.toml). Use node dist/src/allInOne.js otherwise.`);
        process.exit(1);
    }
    const flySetupSession = createFlySetupSession();
    prepareFlyLaunch(process.env, flySetupSession)
        .then(async afterMigrations => (await import('./allInOne.js')).startAllInOne({ afterMigrations, flySetupSession }))
        .catch(error => {
            console.error(`fly-launch: startup failed: ${(error as Error)?.message ?? error}`);
            process.exit(1);
        });
}
