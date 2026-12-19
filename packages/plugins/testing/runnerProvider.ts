import {
  PluginDeliveryError,
  type PluginContext, type PluginHandler, type PluginHandlerInput, type PluginRunnerDestroyInput, type PluginRunnerListInput, type PluginRunnerListResult,
  type PluginRunnerMachineState, type PluginRunnerPriceInput, type PluginRunnerPriceResult, type PluginRunnerProviderMode, type PluginRunnerProvisionInput,
  type PluginRunnerProvisionResult, type PluginRunnerSettings, type PluginRunnerStatusInput, type PluginRunnerStatusResult,
} from '@propr/shared';

/**
 * Fakes for runner providers (`contributes.runnerProviders`):
 *
 * - envelope builders (`testRunnerProvisionInput` and the others) give the
 *   inputs ProPR core sends a provider's handlers, with a fake enrolment token
 *   and instance URL (and bootstrap code), so a provider plugin's handlers can be called in a unit
 *   test with `createTestPluginContext`;
 * - `createFakeRunnerProvider` is an in-memory machine service with provider
 *   handlers over it (idempotent by provisioning id, as a real provider must
 *   be), for testing what drives a provider without the service.
 */

export const TEST_ENROLMENT_TOKEN = 'prre_pm-test.fake-enrolment-token-0123456789';
export const TEST_INSTANCE_URL = 'https://propr.test.example';
export const TEST_INSTANCE_ID = 'test-instance';
/** The fake one-time bootstrap code of `testRunnerProvisionInput` (see `PluginRunnerProvisionInput.bootstrap`). */
export const TEST_BOOTSTRAP_CODE = 'prbc_fake-bootstrap-code-0123456789abcdefghijklmnopq';

export function testRunnerProvisionInput(overrides: Partial<PluginRunnerProvisionInput> = {}): PluginRunnerProvisionInput {
  const provisioningId = overrides.provisioningId ?? 'prv-00000000-0000-4000-8000-000000000001';
  const runner = overrides.runner ?? 'cloud';
  const mode: PluginRunnerProviderMode = overrides.mode ?? 'host';
  const enrolmentToken = overrides.enrolmentToken ?? TEST_ENROLMENT_TOKEN;
  const instanceUrl = overrides.instanceUrl ?? TEST_INSTANCE_URL;
  return {
    kind: 'runner_provision', provider: 'test', mode, provisioningId, runner, settings: {}, enrolmentToken, instanceUrl,
    environment: { PROPR_RUNNER_URL: instanceUrl, PROPR_RUNNER_TOKEN: enrolmentToken, ...(mode === 'ephemeral' ? { PROPR_RUNNER_EPHEMERAL: '1' } : {}) },
    tags: { 'propr-instance': TEST_INSTANCE_ID, 'propr-provisioning-id': provisioningId, 'propr-runner': runner }, attempt: 1,
    bootstrap: { url: `${instanceUrl}/api/runners/bootstrap`, code: TEST_BOOTSTRAP_CODE },
    ...overrides,
  };
}
export const testRunnerStatusInput = (overrides: Partial<PluginRunnerStatusInput> = {}): PluginRunnerStatusInput => ({
  kind: 'runner_status', provider: 'test', provisioningId: 'prv-00000000-0000-4000-8000-000000000001', machineId: 'm-1', settings: {}, ...overrides,
});
export const testRunnerDestroyInput = (overrides: Partial<PluginRunnerDestroyInput> = {}): PluginRunnerDestroyInput => ({
  kind: 'runner_destroy', provider: 'test', provisioningId: 'prv-00000000-0000-4000-8000-000000000001', machineId: 'm-1', settings: {}, attempt: 1, ...overrides,
});
export const testRunnerListInput = (overrides: Partial<PluginRunnerListInput> = {}): PluginRunnerListInput => ({
  kind: 'runner_list', provider: 'test', instance: TEST_INSTANCE_ID, settings: {}, ...overrides,
});
export const testRunnerPriceInput = (overrides: Partial<PluginRunnerPriceInput> = {}): PluginRunnerPriceInput => ({
  kind: 'runner_price', provider: 'test', size: 'small', ...overrides,
});

/** A machine on the fake service. */
export interface FakeRunnerMachine {
  machineId: string;
  tags: Record<string, string>;
  settings: PluginRunnerSettings;
  state: PluginRunnerMachineState;
  /** What the machine's boot environment received: the runner's join URL and token. */
  environment: Record<string, string>;
}

export type FakeRunnerProviderRole = 'provision' | 'status' | 'destroy' | 'list' | 'price';

export interface FakeRunnerProvider {
  /** Machines on the fake service, by machine id (destroyed ones are removed). */
  machines: Map<string, FakeRunnerMachine>;
  /** Every handler call, in order, with its input. */
  calls: { role: FakeRunnerProviderRole; input: PluginHandlerInput }[];
  /** The provider handlers, named as a manifest would name them (`provision`, `status`, `destroy`, `list`, `price`). */
  handlers: Record<FakeRunnerProviderRole, PluginHandler>;
  /** Make the next `count` calls of `role` fail (with `message`). */
  failNext(role: FakeRunnerProviderRole, count?: number, message?: string): void;
  /** Make every call of `role` fail until `recover(role)`. */
  fail(role: FakeRunnerProviderRole, message?: string): void;
  recover(role: FakeRunnerProviderRole): void;
  /** Make `provision` create the machine but fail its reply, as a lost response would. */
  loseNextProvisionReply(): void;
  /** Put a machine on the service that something else created (another instance, by hand). */
  addForeignMachine(machine: Partial<FakeRunnerMachine> & { machineId: string }): void;
  setState(machineId: string, state: PluginRunnerMachineState): void;
}

export interface FakeRunnerProviderOptions {
  /** The rate `price` returns for every size; null for none. */
  price?: PluginRunnerPriceResult | null;
  /** Machine ids are `<prefix><n>`. */
  machineIdPrefix?: string;
}

/** An in-memory machine service with runner provider handlers over it. */
export function createFakeRunnerProvider(options: FakeRunnerProviderOptions = {}): FakeRunnerProvider {
  const machines = new Map<string, FakeRunnerMachine>();
  const calls: FakeRunnerProvider['calls'] = [];
  const failures = new Map<FakeRunnerProviderRole, { count: number; message: string }>();
  let loseReply = false;
  let next = 1;
  const failIfAsked = (role: FakeRunnerProviderRole) => {
    const failure = failures.get(role);
    if (!failure || failure.count === 0) return;
    if (failure.count > 0) failure.count--;
    throw new PluginDeliveryError(failure.message);
  };
  const byProvisioningId = (id: string) => [...machines.values()].find(m => m.tags['propr-provisioning-id'] === id);
  const track = <I extends PluginHandlerInput, R>(role: FakeRunnerProviderRole, run: (input: I, ctx: PluginContext) => R | Promise<R>): PluginHandler =>
    (async (input: PluginHandlerInput, ctx: PluginContext) => {
      calls.push({ role, input: structuredClone(input) });
      failIfAsked(role);
      return run(input as I, ctx);
    }) as PluginHandler;

  const handlers: Record<FakeRunnerProviderRole, PluginHandler> = {
    provision: track<PluginRunnerProvisionInput, PluginRunnerProvisionResult>('provision', input => {
      // Idempotent by provisioning id: a retry returns the machine the first attempt created.
      const existing = byProvisioningId(input.provisioningId);
      if (existing) return { machineId: existing.machineId, state: 'starting' };
      const machineId = `${options.machineIdPrefix ?? 'm-'}${next++}`;
      machines.set(machineId, { machineId, tags: { ...input.tags }, settings: { ...input.settings }, state: 'starting', environment: { ...input.environment } });
      if (loseReply) { loseReply = false; throw new PluginDeliveryError('The service did not answer'); }
      return { machineId, state: 'starting' };
    }),
    status: track<PluginRunnerStatusInput, PluginRunnerStatusResult>('status', input => ({ state: machines.get(input.machineId)?.state ?? 'gone' })),
    destroy: track<PluginRunnerDestroyInput, void>('destroy', input => {
      const machine = input.machineId ? machines.get(input.machineId) : byProvisioningId(input.provisioningId);
      if (machine) machines.delete(machine.machineId);
    }),
    list: track<PluginRunnerListInput, PluginRunnerListResult>('list', input => ({
      machines: [...machines.values()].filter(m => m.tags['propr-instance'] === input.instance).map(m => ({ machineId: m.machineId, tags: { ...m.tags }, state: m.state })),
    })),
    price: track<PluginRunnerPriceInput, PluginRunnerPriceResult | null>('price', () => (options.price === undefined ? { perHourUsd: 0.1 } : options.price)),
  };
  return {
    machines, calls, handlers,
    failNext: (role, count = 1, message = `${role} failed`) => { failures.set(role, { count, message }); },
    fail: (role, message = `${role} failed`) => { failures.set(role, { count: -1, message }); },
    recover: role => { failures.delete(role); },
    loseNextProvisionReply: () => { loseReply = true; },
    addForeignMachine: machine => { machines.set(machine.machineId, { tags: {}, settings: {}, state: 'running', environment: {}, ...machine }); },
    setState: (machineId, state) => { const machine = machines.get(machineId); if (machine) machine.state = state; },
  };
}
