/**
 * The Fly wizard's ProPR App routes (#3827). Enrollment exchanges a GitHub
 * user token for a relay token and verifies the proposed administrator.
 * A separate device sign-in can verify a different administrator.
 *
 *   POST /setup/connect/device         start a device sign-in
 *   GET  /setup/connect/device         the code page; checks GitHub on each refresh
 *   POST /setup/connect/device/cancel  drop it and return to the GitHub step
 *   POST /setup/connect/enroll         a pasted token, or the pick between
 *                                      installations after either
 *
 *   POST /setup/admin/device           start administrator sign-in
 *   GET  /setup/admin/device           check GitHub and verify the administrator
 *   POST /setup/admin/device/cancel    drop the administrator sign-in
 *
 * The user token is never written to the volume, logged or rendered.
 */
import { DEFAULT_PROPR_GH_DEVICE_CLIENT_ID } from '@propr/shared';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fetchDeviceUserProfile, userCanAccessRelayInstallation } from '../../packages/api/deviceAuth.js';
import { DEFAULT_PROPR_GH_RELAY_URL, enrollConnect, parseUserToken, relayTokenLabel, storeConnectEnrollment } from './connectSetup.js';
import { createDeviceEnrollment } from './deviceEnrollment.js';
import { DeviceFlowDisabledError } from './deviceFlow.js';
import { GithubSetupError } from './githubSetup.js';
import { readLaunchConfig, type LaunchConfig } from './launchConfig.js';
import type { LaunchStore } from './launchStore.js';
import { readForm } from './setupHttp.js';
import { deviceCodePage, githubPage, type DeviceSignIn, type GithubPageOptions, type InstanceInfo, type SetupStep } from './setupPages.js';
import { currentSetupStep } from './setupSteps.js';

export interface ConnectRouteDeps {
    store: LaunchStore;
    instance: InstanceInfo;
    publicUrl: string;
    appName: string;
    relayUrl: string;
    /** PROPR_GH_DEVICE_CLIENT_ID; the shared ProPR App's with the hosted relay. */
    deviceClientId?: string;
    labelHost?: string;
    fetcher?: typeof fetch;
    now?: () => number;
    keyExists: () => boolean;
    commitConfig: (update: (latest: LaunchConfig) => LaunchConfig) => Promise<LaunchConfig>;
    send: (response: ServerResponse, status: number, html: string) => void;
    redirect: (response: ServerResponse, location: string) => void;
    log: (message: string) => void;
}

interface ConnectRouteContext {
    request: IncomingMessage;
    config: LaunchConfig;
    response: ServerResponse;
    step: Exclude<SetupStep, 'claim'>;
}
type ConnectRoute = (context: ConnectRouteContext) => Promise<void> | void;

export function createConnectRoutes(deps: ConnectRouteDeps) {
    const { instance, publicUrl, relayUrl, send, redirect, log } = deps;
    // A custom relay needs its App's client ID for device sign-in.
    const clientId = deps.deviceClientId ?? (relayUrl.replace(/\/+$/, '') === DEFAULT_PROPR_GH_RELAY_URL ? DEFAULT_PROPR_GH_DEVICE_CLIENT_ID : undefined);
    const device = createDeviceEnrollment({ clientId, fetcher: deps.fetcher, now: deps.now });
    const adminDevice = createDeviceEnrollment({ clientId, fetcher: deps.fetcher, now: deps.now });
    let deviceAttempt: LaunchConfig | undefined;
    const deviceSignIn = (): DeviceSignIn => (!clientId ? 'off' : device.available() ? 'available' : 'disabled');
    const cancelEnrollment = (): void => device.cancel();
    const clearAdminAttempt = (): void => {
        deviceAttempt = undefined;
        adminDevice.cancel();
    };

    const verifyAdministrator = async (accessToken: string, installationId: string | undefined): Promise<NonNullable<LaunchConfig['admin']>> => {
        const fetchImpl = deps.fetcher ?? fetch;
        try {
            const { login, id } = await fetchDeviceUserProfile(fetchImpl, accessToken);
            const allowed = await userCanAccessRelayInstallation({
                accessToken, installationId, fetchImpl,
                relayInstallationToken: async () => { throw new Error('Missing enrolled installation'); },
            });
            if (!allowed) throw new GithubSetupError('This GitHub account cannot access the enrolled ProPR App installation.');
            return { login, id };
        } catch (error) {
            if (error instanceof GithubSetupError) throw error;
            throw new GithubSetupError('GitHub could not verify this administrator. Sign in again.');
        }
    };

    const onGithubStep = (config: LaunchConfig): boolean => !config.completedAt && currentSetupStep(config, deps.keyExists()) === 'github';
    const latestOnGithubStep = (): boolean => onGithubStep(readLaunchConfig(deps.store));

    /** Enroll with a one-time GitHub user token; it is dropped afterwards. */
    const enrollWith = async (response: ServerResponse, userToken: string, installationId: string | undefined, generation?: number): Promise<void> => {
        const sameSignIn = (): boolean => generation === undefined || generation === device.generation;
        const checkEnrollment = (): void => {
            if (!latestOnGithubStep()) throw new GithubSetupError('Another setup step finished while this instance was being connected. Continue from here.');
            if (!sameSignIn()) throw new GithubSetupError('The GitHub sign-in changed. Start again to connect this instance.');
        };
        const label = relayTokenLabel(deps.appName, deps.labelHost);
        const result = await enrollConnect({ userToken, installationId, label, relayUrl, fetcher: deps.fetcher, checkEnrollment });
        if (result.kind === 'pick') {
            checkEnrollment();
            // Only a device sign-in's token is kept for the pick (in memory, briefly); a pasted one is asked for again.
            if (generation !== undefined) device.hold(userToken);
            const page: GithubPageOptions = { installations: result.installations, heldToken: generation !== undefined, device: deviceSignIn() };
            return send(response, 200, githubPage(instance, publicUrl, page));
        }
        const { enrollment } = result;
        try {
            checkEnrollment();
            // A pasted token may enroll through Connect without access to the
            // App's /user/installations API. Keep the separate sign-in available.
            const admin = await verifyAdministrator(userToken, enrollment.installationId).catch(() => undefined);
            await deps.commitConfig(latest => {
                if (!sameSignIn()) throw new GithubSetupError('The GitHub sign-in changed. Start again to connect this instance.');
                if (!onGithubStep(latest)) throw new GithubSetupError('Another setup step finished while this instance was being connected. Continue from here.');
                const connected = storeConnectEnrollment(deps.store, latest, enrollment);
                return { ...connected, ...(admin ? { admin } : {}) };
            });
        } catch (error) {
            // The relay token was issued for a result that is not kept; it must not stay valid.
            await result.revoke();
            throw error;
        }
        cancelEnrollment();
        log(`fly-launch: connected to the ProPR App (installation ${enrollment.installationId}, ${enrollment.repositories.length} repositories${generation !== undefined ? ', GitHub device sign-in' : ''}); relay token ${enrollment.tokenPrefix || enrollment.tokenId} labelled ${enrollment.label} stored on the volume`);
        redirect(response, '/setup');
    };

    const enrollInstance: ConnectRoute = async ({ request, response, step }) => {
        if (step !== 'github') return redirect(response, '/setup');
        const generation = device.generation;
        const form = await readForm(request);
        if (!latestOnGithubStep()) return redirect(response, '/setup');
        const held = form.has('githubToken') || generation !== device.generation ? undefined : device.takeHeld();
        if (!held && !form.has('githubToken') && form.has('installation')) {
            throw new GithubSetupError('The GitHub sign-in for this choice has expired. Sign in with GitHub again.');
        }
        await enrollWith(response, held ?? parseUserToken(form.get('githubToken')), form.get('installation') ?? undefined, held ? generation : undefined);
    };

    const startDeviceSignIn: ConnectRoute = async ({ response, step }) => {
        if (step !== 'github') return redirect(response, '/setup');
        try {
            if (!(await device.start()) || !latestOnGithubStep()) return redirect(response, '/setup');
        } catch (error) {
            // Not an error to show: the step offers the pasted token, with a note why.
            if (!latestOnGithubStep()) return redirect(response, '/setup');
            if (error instanceof DeviceFlowDisabledError) return send(response, 200, githubPage(instance, publicUrl, { device: deviceSignIn() }));
            throw error;
        }
        log('fly-launch: GitHub device sign-in started for relay enrollment');
        redirect(response, '/setup/connect/device');
    };

    const deviceSignInProgress: ConnectRoute = async ({ response, step }) => {
        if (step !== 'github') return redirect(response, '/setup');
        const generation = device.generation;
        const progress = await device.poll();
        if (!latestOnGithubStep() || generation !== device.generation || progress.kind === 'none') return redirect(response, '/setup');
        if (progress.kind === 'waiting') return send(response, 200, deviceCodePage(instance, progress));
        await enrollWith(response, progress.token, undefined, generation);
    };

    const cancelDeviceSignIn: ConnectRoute = ({ response }) => {
        device.cancel();
        redirect(response, '/setup');
    };

    const onAdminStep = (config: LaunchConfig): boolean =>
        !config.completedAt && Boolean(config.connect) && currentSetupStep(config, deps.keyExists()) === 'admin';

    const saveAdministrator = (config: LaunchConfig, admin: NonNullable<LaunchConfig['admin']>): LaunchConfig =>
        ({ ...config, admin, env: { ...config.env, PROPR_ADMIN_USERS: admin.login } });

    const confirmAdministrator: ConnectRoute = async ({ response, config }) => {
        if (!onAdminStep(config) || !config.admin) return redirect(response, '/setup');
        const { admin } = config;
        await deps.commitConfig(latest => {
            if (!onAdminStep(latest) || latest.admin?.id !== admin.id
                || latest.connect?.tokenId !== config.connect?.tokenId) {
                throw new GithubSetupError('The sign-in step changed. Continue from here.');
            }
            return saveAdministrator(latest, admin);
        });
        clearAdminAttempt();
        log(`fly-launch: first administrator is ${admin.login}`);
        redirect(response, '/setup');
    };

    const ownsDeviceAttempt = (attempt: LaunchConfig, latest: LaunchConfig): boolean =>
        deviceAttempt === attempt && onAdminStep(latest)
        && latest.env.GH_INSTALLATION_ID === attempt.env.GH_INSTALLATION_ID
        && latest.env.PROPR_GH_RELAY_TOKEN === attempt.env.PROPR_GH_RELAY_TOKEN
        && latest.env.PROPR_GH_RELAY_URL === attempt.env.PROPR_GH_RELAY_URL;

    const startAdminDevice: ConnectRoute = async ({ response, config }) => {
        if (!onAdminStep(config)) return redirect(response, '/setup');
        if (!clientId) throw new GithubSetupError('Set PROPR_GH_DEVICE_CLIENT_ID to the relay’s GitHub App client ID and restart the Machine.');
        deviceAttempt = config;
        if (!(await adminDevice.start()) || !ownsDeviceAttempt(config, readLaunchConfig(deps.store))) return redirect(response, '/setup');
        redirect(response, '/setup/admin/device');
    };

    const adminDeviceProgress: ConnectRoute = async ({ response, config }) => {
        const attempt = deviceAttempt;
        if (!attempt || !ownsDeviceAttempt(attempt, config)) return redirect(response, '/setup');
        const progress = await adminDevice.poll();
        const stillCurrent = (): boolean => ownsDeviceAttempt(attempt, readLaunchConfig(deps.store));
        if (!stillCurrent() || progress.kind === 'none') return redirect(response, '/setup');
        if (progress.kind === 'waiting') return send(response, 200, deviceCodePage(instance, progress, 'admin'));

        let admin: NonNullable<LaunchConfig['admin']>;
        try {
            admin = await verifyAdministrator(progress.token, attempt.env.GH_INSTALLATION_ID);
        } catch (error) {
            if (!stillCurrent()) return redirect(response, '/setup');
            throw error;
        }
        if (!stillCurrent()) return redirect(response, '/setup');
        await deps.commitConfig(latest => {
            if (!ownsDeviceAttempt(attempt, latest)) throw new GithubSetupError('The sign-in step changed. Continue from here.');
            return saveAdministrator(latest, admin);
        });
        clearAdminAttempt();
        log(`fly-launch: first administrator is ${admin.login}`);
        redirect(response, '/setup');
    };

    const cancelAdminDevice: ConnectRoute = ({ response }) => {
        clearAdminAttempt();
        redirect(response, '/setup');
    };

    return {
        deviceSignIn, cancelEnrollment, enrollInstance, startDeviceSignIn, deviceSignInProgress, cancelDeviceSignIn,
        confirmAdministrator, startAdminDevice, adminDeviceProgress, cancelAdminDevice,
    };
}
