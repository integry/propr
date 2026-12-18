import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import {
  db, providerInstanceUrl, publishRunnerUpdate, RemoteRunnerError, RemoteRunnerService, RunnerBootstrapHandoffs, runnerAtLimitAlertSeconds, runnerJoinInstructions,
  type RunnerStatusService,
} from '@propr/core';
import type { AddRemoteRunnerResponse, RotateRunnerEnrolmentTokenResponse, RunnersStatusResponse, RunnerUpdateChange } from '@propr/shared';
import { sharedRunnerOperations } from '../services/runnerOperations.js';
import type { FlatRequest } from '../requestTypes.js';
import type { GitHubUser } from '../authTypes.js';

interface RunnerRoutesDeps {
    database?: Knex;
    service?: RemoteRunnerService;
    /** The runners read model and operator actions; defaults to this process's shared one. */
    operations?: RunnerStatusService;
    environment?: NodeJS.ProcessEnv;
    handoffs?: RunnerBootstrapHandoffs;
}

function requestActor(req: Request, res: Response): GitHubUser | null {
    if (!req.user) {
        res.status(401).json({ error: 'Authentication required' });
        return null;
    }
    return req.user;
}

function sendRunnerError(error: unknown, res: Response, fallback: string): void {
    if (error instanceof RemoteRunnerError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
    }
    console.error(`${fallback}:`, error);
    res.status(500).json({ error: fallback });
}

/** `expiresInSeconds` from a request body, as milliseconds; undefined for the default. */
function tokenTtl(body: unknown): number | undefined | null {
    const value = (body as { expiresInSeconds?: unknown } | undefined)?.expiresInSeconds;
    if (value === undefined || value === null) return undefined;
    return typeof value === 'number' && Number.isFinite(value) ? value * 1000 : null;
}

const INVALID_TTL = { error: 'expiresInSeconds must be a number of seconds', code: 'INVALID_ENROLMENT_TOKEN_TTL' };

/**
 * Remote runner administration (create, list, rotate the enrolment token,
 * revoke, delete) and the runner's own enrolment exchange.
 */
export function createRunnerRoutes({ database = db, service, operations: given, environment = process.env, handoffs }: RunnerRoutesDeps = {}) {
    const runners = service ?? new RemoteRunnerService({ database, environment });
    const operations = () => given ?? sharedRunnerOperations(database);
    const announce = (runnerId: string, change: RunnerUpdateChange) => { void publishRunnerUpdate({ runnerId, change }); };
    const bootstrapHandoffs = handoffs ?? new RunnerBootstrapHandoffs({ database });

    async function list(_req: Request, res: Response): Promise<void> {
        try {
            res.json({ runners: await runners.listRunners() });
        } catch (error) {
            sendRunnerError(error, res, 'Could not list runners');
        }
    }

    async function create(req: Request, res: Response): Promise<void> {
        const actor = requestActor(req, res);
        if (!actor) return;
        const body = (req.body ?? {}) as Record<string, unknown>;
        const ttl = tokenTtl(body);
        if (ttl === null) {
            res.status(400).json(INVALID_TTL);
            return;
        }
        try {
            const result = await runners.createRunner(actor, {
                name: typeof body.name === 'string' ? body.name : '',
                id: body.id as string | undefined,
                kind: body.kind as string | undefined,
                labels: body.labels as string[] | undefined,
                tokenTtlMs: ttl
            });
            res.status(201).json(result);
        } catch (error) {
            sendRunnerError(error, res, 'Could not create the runner');
        }
    }

    async function rotateEnrolmentToken(req: FlatRequest, res: Response): Promise<void> {
        const actor = requestActor(req, res);
        if (!actor) return;
        const ttl = tokenTtl(req.body);
        if (ttl === null) {
            res.status(400).json(INVALID_TTL);
            return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        try {
            const rotated = await runners.rotateEnrolmentToken(actor, req.params.runnerId, { tokenTtlMs: ttl });
            // The recovery path for a lost or expired join token: the same join
            // command and SSH form adding the runner printed, with the new token.
            const instanceUrl = (typeof body.instanceUrl === 'string' && body.instanceUrl.trim()) || providerInstanceUrl(environment);
            const response: RotateRunnerEnrolmentTokenResponse = instanceUrl
                ? { ...rotated, join: runnerJoinInstructions(rotated.enrolment.token, rotated.enrolment.expiresAt, instanceUrl, typeof body.sshTarget === 'string' ? body.sshTarget : undefined) }
                : rotated;
            res.json(response);
        } catch (error) {
            sendRunnerError(error, res, 'Could not rotate the enrolment token');
        }
    }

    async function revoke(req: FlatRequest, res: Response): Promise<void> {
        const actor = requestActor(req, res);
        if (!actor) return;
        try {
            res.json(await runners.revokeRunner(actor, req.params.runnerId));
            announce(req.params.runnerId, 'revoked');
        } catch (error) {
            sendRunnerError(error, res, 'Could not revoke the runner');
        }
    }

    async function releaseRuns(req: FlatRequest, res: Response): Promise<void> {
        const actor = requestActor(req, res);
        if (!actor) return;
        try {
            res.json(await runners.releaseRevokedRunnerRuns(actor, req.params.runnerId));
        } catch (error) {
            sendRunnerError(error, res, 'Could not release the runner\'s run slots');
        }
    }

    async function remove(req: FlatRequest, res: Response): Promise<void> {
        const actor = requestActor(req, res);
        if (!actor) return;
        try {
            await runners.deleteRunner(actor, req.params.runnerId);
            res.status(204).end();
        } catch (error) {
            sendRunnerError(error, res, 'Could not delete the runner');
        }
    }

    /** Unauthenticated: the one-time enrolment token in the body is the credential. */
    async function enrol(req: Request, res: Response): Promise<void> {
        const body = (req.body ?? {}) as Record<string, unknown>;
        try {
            res.json(await runners.enrol({ token: body.token, publicKey: body.publicKey, ephemeral: body.ephemeral === true }));
        } catch (error) {
            sendRunnerError(error, res, 'Runner enrolment failed');
        }
    }

    /** Every runner with its state, limits, counts, rate and packages, and the provider types an administrator can add. */
    async function status(_req: Request, res: Response): Promise<void> {
        try {
            const [list, providerTypes] = await Promise.all([operations().list(), operations().providerTypes()]);
            const body: RunnersStatusResponse = { asOf: new Date().toISOString(), runners: list, providerTypes, atLimitAlertSeconds: runnerAtLimitAlertSeconds(environment) };
            res.json(body);
        } catch (error) {
            sendRunnerError(error, res, 'Could not read the runners');
        }
    }

    /**
     * Add a remote runner: the pending enrolled runner, the runner definition
     * agents name it by, and the join command (and its SSH form) with the
     * one-time token.
     */
    async function addRemote(req: Request, res: Response): Promise<void> {
        const actor = requestActor(req, res);
        if (!actor) return;
        const body = (req.body ?? {}) as Record<string, unknown>;
        const ttl = tokenTtl(body);
        if (ttl === null) {
            res.status(400).json(INVALID_TTL);
            return;
        }
        const instanceUrl = (typeof body.instanceUrl === 'string' && body.instanceUrl.trim()) || providerInstanceUrl(environment);
        if (!instanceUrl) {
            res.status(409).json({ error: 'Set API_PUBLIC_URL (or PROPR_RUNNER_INSTANCE_URL) to the URL runners reach this instance at, then add the runner', code: 'RUNNER_INSTANCE_URL_UNSET' });
            return;
        }
        try {
            const created = await runners.createRunner(actor, {
                name: typeof body.name === 'string' ? body.name : '',
                id: await operations().idForRemoteAdd(body.id),
                kind: body.kind === 'ephemeral' ? 'ephemeral' : 'remote',
                labels: body.labels as string[] | undefined,
                tokenTtlMs: ttl,
            });
            await operations().defineRemoteRunner(created.runner);
            announce(created.runner.id, 'created');
            const response: AddRemoteRunnerResponse = {
                runner: await operations().get(created.runner.id),
                join: runnerJoinInstructions(created.enrolment.token, created.enrolment.expiresAt, instanceUrl, typeof body.sshTarget === 'string' ? body.sshTarget : undefined),
            };
            res.status(201).json(response);
        } catch (error) {
            sendRunnerError(error, res, 'Could not add the runner');
        }
    }

    /** Add a runner of an installed provider plugin's type, with its scaling limits. */
    async function addProvider(req: Request, res: Response): Promise<void> {
        if (!requestActor(req, res)) return;
        try {
            const runner = await operations().addProviderRunner((req.body ?? {}) as Record<string, unknown>);
            if (runner) announce(runner.id, 'created');
            res.status(201).json({ runner });
        } catch (error) {
            sendRunnerError(error, res, 'Could not add the runner');
        }
    }

    async function setLimit(req: FlatRequest, res: Response): Promise<void> {
        if (!requestActor(req, res)) return;
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (!('limit' in body)) {
            res.status(400).json({ error: 'limit is required (a positive whole number, or null to clear it)', code: 'INVALID_RUNNER_LIMIT' });
            return;
        }
        try {
            const runner = await operations().setLimit(req.params.runnerId, body.limit);
            announce(req.params.runnerId, 'limit_changed');
            res.json({ runner });
        } catch (error) {
            sendRunnerError(error, res, 'Could not set the runner limit');
        }
    }

    async function setRate(req: FlatRequest, res: Response): Promise<void> {
        if (!requestActor(req, res)) return;
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (!('rate' in body)) {
            res.status(400).json({ error: 'rate is required (an object of rates, or null to clear it)', code: 'INVALID_RUNNER_RATE' });
            return;
        }
        try {
            const runner = await operations().setRate(req.params.runnerId, body.rate);
            announce(req.params.runnerId, 'rate_changed');
            res.json({ runner });
        } catch (error) {
            sendRunnerError(error, res, 'Could not set the runner rate');
        }
    }

    /**
     * Replace a provider-backed runner's settings (scaling limits and provider
     * settings), validated as adding it validates them. Machines started with
     * other provider settings finish their runs and are then retired.
     */
    async function setSettings(req: FlatRequest, res: Response): Promise<void> {
        const actor = requestActor(req, res);
        if (!actor) return;
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            res.status(400).json({ error: 'The body must be the runner settings: maxMachines, minWarm, runsPerMachine, idleSeconds, joinTimeoutSeconds and settings', code: 'INVALID_RUNNER_SETTINGS' });
            return;
        }
        try {
            const result = await operations().setProviderSettings(req.params.runnerId, body as Record<string, unknown>, actor);
            if (result.changed) announce(req.params.runnerId, 'settings_changed');
            res.json(result);
        } catch (error) {
            sendRunnerError(error, res, 'Could not change the runner settings');
        }
    }

    function setEnabled(enabled: boolean) {
        return async (req: FlatRequest, res: Response): Promise<void> => {
            if (!requestActor(req, res)) return;
            try {
                const runner = await operations().setEnabled(req.params.runnerId, enabled);
                announce(req.params.runnerId, enabled ? 'enabled' : 'disabled');
                res.json({ runner });
            } catch (error) {
                sendRunnerError(error, res, enabled ? 'Could not enable the runner' : 'Could not disable the runner');
            }
        };
    }

    async function test(req: FlatRequest, res: Response): Promise<void> {
        if (!requestActor(req, res)) return;
        try {
            res.json(await operations().testConnection(req.params.runnerId));
        } catch (error) {
            sendRunnerError(error, res, 'Could not test the runner');
        }
    }

    /**
     * Unauthenticated: a provisioned machine's one-time bootstrap code is the
     * credential. Answers the enrolment token once; the code is spent by it.
     * Neither the code nor the token is logged.
     */
    async function bootstrap(req: Request, res: Response): Promise<void> {
        const body = (req.body ?? {}) as Record<string, unknown>;
        res.setHeader('Cache-Control', 'no-store');
        try {
            const token = await bootstrapHandoffs.redeem(body.code);
            if (!token) {
                res.status(401).json({ error: 'The bootstrap code is unknown, already used or expired', code: 'BOOTSTRAP_CODE_INVALID' });
                return;
            }
            res.json({ token });
        } catch {
            console.error('Runner bootstrap handoff failed');
            res.status(500).json({ error: 'Runner bootstrap handoff failed' });
        }
    }

    return {
        list, create, rotateEnrolmentToken, revoke, releaseRuns, remove, enrol, bootstrap,
        status, addRemote, addProvider, setLimit, setRate, setSettings, enable: setEnabled(true), disable: setEnabled(false), test,
    };
}
